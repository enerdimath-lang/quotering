# Messaging: what the product enforces

This page describes what QuoteRing does when it sends text messages for a business. It is a description of product
behaviour, written so that a business and its adviser can judge it. It is not legal advice, and QuoteRing does not
claim that using it makes a business compliant with any law. Each business is responsible for the rules that apply
to it: for example the TCPA and carrier registration (A2P 10DLC) in the United States, CASL in Canada, PECR and UK
GDPR in the United Kingdom, the Spam Act in Australia, and the TRAI rules in India.

## The send gate

Every outbound text or WhatsApp message passes one function, `sendGate` in `packages/core/src/messaging/messages.ts`,
twice: when the message is created, and again immediately before it is handed to the provider. Replies in a website
chat do not pass it: they go only to the person in that chat, who started it, and reach no phone. A refused message is stored with the
reason and is not sent later, with one exception: a missed-call reply held back by quiet hours waits and goes out when
they end, after the second pass below. The checks, in order:

| Check       | Rule                                                                                                                                                                                                                                                                                                                                        | Recorded reason       |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Number      | The business number must have been approved by the platform.                                                                                                                                                                                                                                                                                | `number_not_approved` |
| Active      | A suspended business sends nothing, except the confirmation of an opt-out.                                                                                                                                                                                                                                                                  | `tenant_suspended`    |
| Switched on | Missed-call replies are off until the business turns them on.                                                                                                                                                                                                                                                                               | `recovery_disabled`   |
| Test mode   | A business that is not live reaches only the test numbers it listed (at most five).                                                                                                                                                                                                                                                         | `test_mode`           |
| Plan        | A business that has sent its plan's messages for the calendar month sends no more until the next one (opt-out confirmations and the safety advice still go). Checked when the message is created.                                                                                                                                           | `plan_limit`          |
| Channel     | The channel must be on for the number, allowed for the business's country, and enabled on the platform.                                                                                                                                                                                                                                     | `channel_disabled`    |
| Opt-out     | An address with an active opt-out gets nothing except the single confirmation of that opt-out.                                                                                                                                                                                                                                              | `suppressed`          |
| Consent     | Marketing always needs recorded marketing consent. A missed-call reply needs contact consent in countries marked so.                                                                                                                                                                                                                        | `no_consent`          |
| Quiet hours | Campaigns are always held back during the country's quiet hours, in the business's time zone, and refused outright when sent then. Missed-call replies and the assistant's follow-up are held back too unless the business switches "respect quiet hours" off. With no time zone set, quiet hours cannot be worked out and are not applied. | `quiet_hours`         |
| Frequency   | At most three automated messages in one conversation (one business number and one customer number) in 24 hours, and one missed-call reply per 30 minutes. A business with several numbers can reach the same customer from each.                                                                                                            | `rate_limited`        |

Texts about a visit (the confirmation, a change, a cancellation and reminders) use the purpose
`appointment_reminder`. They always need recorded contact consent, in every country. Staff record that consent when
booking, by ticking that the customer agreed to texts about the visit; without it nothing is sent. A reminder is
checked again when it is due, so it is not sent for a visit that was moved, cancelled or closed, or to a customer who
opted out in the meantime.

The second pass repeats the checks except the plan, quiet hours and frequency. It exists for the case where a customer
opts out, or the business is suspended, between the message being queued and being sent. A missed-call reply that waited
for the morning is also dropped when a person or the assistant has written to the customer meanwhile (`superseded`).

## Agreement to be contacted

A customer who calls or texts first has not agreed to texts about quotes, visits or payments: QuoteRing does not infer
it. On the lead, a team member who may change contacts records what the customer said and how (on the phone, in person or
in writing). The answer is stored with its wording, author and time, and the latest answer counts. It never covers
marketing, and never undoes a STOP.

## Reported danger

Every customer message is checked for danger words, whether or not the assistant is on. A match sends the fixed safety
advice (at most once an hour per conversation), marks the conversation for a person, and emails the owners. When the
business has switched emergencies on, its emergency contacts are texted in order, twice through the list, until one
replies OK or someone deals with the conversation in the inbox. If nobody responds the worker logs a warning. In test
mode contacts are texted only if they are listed as test numbers. Texts to staff carry the customer's name and a link,
not what the customer wrote.

## Opt-out and opt-in

- A message that consists only of STOP, STOPALL, UNSUBSCRIBE, CANCEL, END or QUIT (any letter case) opts that number
  out for that business and channel. One confirmation is sent. A repeated STOP sends nothing.
- START, UNSTOP or YES opts the number back in and is confirmed once. HELP or INFO gets a short answer.
- The words are matched against the whole message. "Please stop the leak" is an ordinary message.
- An opt-out the customer made cannot be removed by the business. A STOP sent while a manual opt-out is in place turns
  it into the customer's own. A team member can add an opt-out by hand, and can
  remove only one that was added by hand.
- Opt-outs are kept as history when lifted.
- Every first automated message ends with "Reply STOP to opt out."
- An opt-out applies to one business. The same person may still hear from another business they contacted.

Telephone providers and carriers also keep their own opt-out lists. Those are not read by QuoteRing; a carrier-level
block shows up as a failed delivery.

## Country profiles

`COUNTRY_PROFILES` in `packages/shared/src/messaging.ts` holds conservative defaults per country: which channels may
carry automated messages, the quiet hours, and whether a reply to a missed call needs prior consent. A business whose
country is not set, or not in the list, gets no automated messages at all. The defaults are product choices to be
reviewed with counsel for each market before launch there; they are not statements of what the law requires.

| Country | Channels      | Quiet hours   | Missed-call reply needs prior consent |
| ------- | ------------- | ------------- | ------------------------------------- |
| US, CA  | SMS           | 21:00 – 08:00 | No                                    |
| GB, AU  | SMS, WhatsApp | 21:00 – 08:00 | No                                    |
| IN      | WhatsApp      | 21:00 – 09:00 | Yes                                   |
| other   | none          | 21:00 – 08:00 | Yes                                   |

Known gaps in this model:

- Quiet hours use the business's time zone, because the customer's is not known. A caller in another time zone may be
  texted during their night.
- The reply to a missed call relies on the caller having just called the business. Whether that is a sufficient
  basis for a text is a legal question per market, and the business can switch replies off.
- Except for missed-call replies, a message held back by quiet hours is not sent later.
- WhatsApp is disabled platform-wide (`WHATSAPP_ENABLED=false`) until a sender and message templates are approved.
  Outside the 24-hour session window WhatsApp accepts only approved templates; template sending is not built.

## Records kept

- Each call, message, delivery report and opt-out is stored per business under row-level security.
- A blocked message keeps its text and the reason, so the business can see what was not sent and why.
- Provider events are stored by id only, to make repeats harmless. Raw provider payloads are not stored.
- Message text and phone numbers are not written to application logs or to the audit log.
- Calls are not recorded and voicemail is not taken. Recording needs its own notice and consent rules and is not built.

## Before going live with a real provider

1. Register the business's sender with the provider and carriers as the market requires (in the US: brand and
   campaign registration for A2P 10DLC, or a verified toll-free number).
2. Have counsel review the default message wording, the consent basis and the country profile for the market.
3. Publish a privacy notice and messaging terms that match what the business sends.
4. Run the checklist in `docs/TELEPHONY_TEST_CHECKLIST.md` with real phones.

## Campaigns, review requests and payment requests

These pass the same send gate as every other message. What each needs before it is sent:

| Message         | Purpose           | Needs                                                           | Extra rules                                                                                                                                    |
| --------------- | ----------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Campaign        | `marketing`       | Recorded agreement to marketing (the latest answer must be yes) | Quiet hours always apply. At most one campaign message per customer in 30 days. Ends with "Reply STOP to opt out." At most 2,000 per campaign. |
| Review request  | `review_request`  | Recorded agreement to be contacted                              | Only after a visit marked completed, only when the business switched requests on, at most once per customer in 90 days.                        |
| Payment request | `payment_request` | Recorded agreement to be contacted                              | Only for a quote the customer accepted.                                                                                                        |

- A campaign's audience is worked out when it is sent: customers who opted out, did not agree to marketing, have no
  phone number, or heard from a campaign in the last 30 days are left out and counted by reason on screen. The gate
  checks again for each message.
- Leads made in test mode never enter an audience, and a business that is not live reaches only its test numbers.
- **Review requests do not depend on what the customer thinks.** Every customer with a completed visit is asked in the
  same words. The message also links to a short feedback form; its answers are shown to staff only and are never used to
  decide who is asked for a public review, and the review link is offered on the feedback page whatever rating is given.
  This follows platform rules against selective solicitation ("review gating"). Reviews are not bought, written or
  posted by QuoteRing.
- Campaign results count replies, bookings and payments by timing after sending. They are attribution, not proof of
  effect, and the page says so.

## Payments

- Each business connects its own Stripe account with a restricted key and its own webhook signing secret. Money goes to
  that account; QuoteRing never holds funds or sees card details.
- A payment is marked paid only from a Stripe notification whose signature matches the business's secret, is less than
  five minutes old, names a Checkout page QuoteRing made for that business, and reports the same amount and currency.
  A customer returning from the payment page changes nothing. Each notification is handled once.
- Keys and secrets are stored encrypted and never shown again; the page shows only the key's kind and last four
  characters.
