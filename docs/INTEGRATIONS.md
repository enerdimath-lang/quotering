# Integrations

How a business connects QuoteRing to the systems it already uses. Owners and office managers set these up on the
Integrations page (`integrations:manage`); nobody else can see them.

Three rules hold throughout:

- **A credential is never shown again once saved.** Jobber tokens and webhook secrets are stored encrypted with
  `CREDENTIALS_ENCRYPTION_KEY`; API keys are stored as a SHA-256 hash. A webhook secret and an API key are shown once,
  when they are made.
- **Whatever leaves QuoteRing is recorded with its outcome**, so a failure is visible with a reason and can be sent again.
- **Sending again never makes a second copy** on the other side.

## Jobber

New leads are copied to Jobber as a client and a request for work. What is sent, field by field, is fixed in code
(`FIELD_MAPPINGS` in `packages/shared/src/integrations.ts`) and shown on the page before connecting:

| From QuoteRing                         | To Jobber              |
| -------------------------------------- | ---------------------- |
| Customer name (first word)             | Client first name      |
| Customer name (the rest)               | Client last name       |
| Customer phone number                  | Client phone (primary) |
| Customer email address                 | Client email (primary) |
| Service of the lead                    | Request title          |
| The customer's message and postal code | Request details        |

- Leads made in test mode are not copied. QuoteRing never reads clients or jobs out of Jobber.
- A customer's client is created once. Its Jobber id is stored on its own record, so the next lead from the same
  customer is added to the same client, and sending a failed lead again changes that client instead of creating another.
- Each lead's request id is stored as soon as Jobber returns it. A lead that has one is never sent again.
- A failure that may pass (Jobber busy or unreachable, `THROTTLED`, 429, 5xx, a timeout) is retried up to five times with
  growing pauses. One that will not pass (a field Jobber refuses) is marked failed at once with the field's name.
- Jobber replaces the refresh token each time it is used (refresh token rotation). QuoteRing stores the new one in the
  same step, and a business's tokens are locked while they are refreshed, so two jobs cannot spend the same token.
  A refused refresh marks the connection broken; the page says so and asks for a new connection.
- Every request carries the `X-JOBBER-GRAPHQL-VERSION` header (`JOBBER_API_VERSION` in
  `packages/core/src/integrations/crm.ts`). Jobber supports a version for at least twelve months; move it forward
  before then.

**Not verified with a real Jobber account.** The adapter was tested against recorded responses. Before use: create the
app in Jobber's Developer Center with refresh token rotation on, register the callback
`PUBLIC_API_URL/api/v1/integrations/jobber/callback`, set `JOBBER_CLIENT_ID` and `JOBBER_CLIENT_SECRET`, connect, add a
lead, and check the client and request in Jobber, including a phone number and an email address.

## Notifications to a business's own systems (webhooks)

A business adds up to five https addresses and chooses which events each receives:

| Event                | Sent when                     | `data`                                                  |
| -------------------- | ----------------------------- | ------------------------------------------------------- |
| `lead.created`       | A lead arrives, by any route  | `leadId`, `source`, `status`, `test`                    |
| `quote.accepted`     | A customer accepts a quote    | `quoteId`, `leadId`, `number`, `totalCents`, `currency` |
| `quote.rejected`     | A customer declines a quote   | `quoteId`, `leadId`, `number`, `totalCents`, `currency` |
| `appointment.booked` | A visit is booked or approved | `appointmentId`, `leadId`, `startsAt`, `isEmergency`    |
| `payment.received`   | Stripe confirms a payment     | `paymentId`, `quoteId`, `amountCents`, `currency`       |

The body is JSON: `{ "id": "<event id>", "type": "<event>", "createdAt": "<ISO time>", "data": { ... } }`. It holds ids
and values like these only, never a name, phone number, email or message. Look a lead up through the public API.

Headers:

- `quotering-signature: t=<unix seconds>,v1=<hex>`, where `<hex>` is HMAC-SHA256 of `<unix seconds>.<raw body>` with
  the address's secret.
- `quotering-event`: the event type.
- `quotering-delivery`: the delivery id. It stays the same on every retry, so a receiver can drop repeats.

To check a notification: read `t` and `v1`, refuse it if `t` is more than five minutes away from your clock, compute the
HMAC over `t + "." + body` exactly as received, and compare it with `v1` in constant time.

Delivery: events are handed on within about a minute. Anything other than a 2xx answer is retried, six times with
growing pauses; then the delivery is marked failed and can be sent again from the page. Redirects are not followed and
the answer's body is not read. An address whose host resolves to a private, loopback or link-local address is never
contacted. Addresses written as IP numbers, `localhost`, `.local` and `.internal` hosts, and addresses with a user name
or password are refused when added.

## Stripe

Each business connects its own Stripe account, so customers pay into it directly. On the Integrations page an owner or
office manager enters:

- a **restricted key** with write access to Checkout Sessions only (a secret key also works but gives more than is
  needed), and
- the **signing secret** of a webhook endpoint created in Stripe at PUBLIC_API_URL/webhooks/stripe/<business id> (the
  page shows the exact address) for checkout.session.completed, checkout.session.async_payment_succeeded and
  checkout.session.expired.

Both are stored encrypted and never shown again. On an accepted quote, "Ask for payment" creates a Stripe Checkout page
for the quote's total (valid 23 hours, created with an idempotency key so a retry makes one page) and texts the link
when the send rules allow. A payment is marked paid only from a notification signed with that business's secret, at
most five minutes old, for a page QuoteRing created for that business, with the same amount and currency. Each
notification is recorded once; a repeat changes nothing. The page a customer returns to confirms nothing. Paid payments
appear in the Reports "Paid" figure, which stays "not known" until Stripe is connected.

**Not verified with a real Stripe account.** Before use: create a restricted key and the webhook endpoint in test mode,
connect, accept a quote, pay with a test card, and check the payment turns paid and the report counts it.

## Public API

A business's own servers can read and add leads at `/api/v1/ext`, with a key made on the Integrations page:

```
Authorization: Bearer qr_live_...
```

| Request                  | Scope         | What it does                                                                                              |
| ------------------------ | ------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/ext/leads`  | `leads:read`  | Leads, newest first, test leads left out. `limit` (1–100, default 50) and `cursor` from `nextCursor`.     |
| `POST /api/v1/ext/leads` | `leads:write` | Adds a lead. Body: `name`, `phone` and/or `email`, `serviceId`, `message`, `postalCode`, `consent: true`. |

- `consent: true` is the caller's statement that the customer agreed to be contacted. It is recorded as given through
  the API. Without it the lead is refused.
- An `Idempotency-Key` header (8 to 100 characters) makes a repeated `POST` return the first lead (200) instead of
  creating another (201).
- Leads read through the API carry the customer's name but no phone number or email address.
- A key works only for its own business, stops at once when revoked or when the business is suspended, and is limited
  to 120 requests a minute. Keys are for servers: the API does not accept them from a browser on another site.
- Errors use the same shape as the rest of the API: `{ "error": { "code", "message", "requestId" } }`.
