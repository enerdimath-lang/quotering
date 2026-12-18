# Metrics

Every figure on the Reports page, in an export or in the PDF summary is defined here. The code is in
`packages/shared/src/analytics.ts`, one function per figure, and each has a unit test from fixture data in
`packages/shared/test/analytics.test.ts`. If this page and the code disagree, that is a bug.

## Rules for every figure

- **The period** is a span of whole days on the business's own calendar (its time zone), both ends included, at most
  366 days. A business with no time zone set is reported in UTC.
- **Test data is left out.** Leads and calls recorded while the business was in test mode, and quotes and visits of
  those leads, are not counted.
- **No data is not zero.** A rate with nothing to divide by is shown as "No data yet". A period in which nothing was
  recorded shows an empty state, not a page of zeros.
- **Rates** are a share between 0 and 1, rounded to four decimals, shown as a percentage.
- **Money is never added up.** See "Money" below.
- Figures are worked out when the page is opened, from at most 50,000 rows per kind. Nothing is pre-computed.

## Calls

A call counts in the period of the moment it started.

| Figure                   | Definition                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Calls                    | All calls to the business's numbers.                                                                                                                                            |
| Answered                 | Calls somebody at the business picked up.                                                                                                                                       |
| Missed                   | Calls that rang out, were busy, were hung up before an answer, or had no phone to ring.                                                                                         |
| Missed calls texted back | Missed calls for which a text reply went out (status sent or delivered). A reply the send rules held back does not count.                                                       |
| Missed calls recovered   | Missed calls after which, within seven days, the caller wrote to the business or was answered on a later call, or for whose lead a visit was booked at any time after the call. |
| Recovery rate            | Missed calls recovered ÷ missed calls.                                                                                                                                          |
| Ended in a visit         | Missed calls for whose lead a visit was booked after the call (scheduled, completed or no-show; not cancelled, not waiting for approval).                                       |

"Recovered" means the customer was reached again. It does not mean a job was won or money was earned.

## Leads

A lead counts in the period of the moment it arrived. All lead figures are about the leads that arrived in the period,
as they stand now.

| Figure                        | Definition                                                                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New leads                     | Leads that arrived in the period.                                                                                                                                                  |
| Qualified or further          | Of those, the leads whose status is now qualified, booked or won.                                                                                                                  |
| Qualification rate            | Qualified or further ÷ new leads.                                                                                                                                                  |
| With a visit                  | Of the new leads, those with a visit that is scheduled, completed or was a no-show.                                                                                                |
| Booking rate                  | With a visit ÷ new leads.                                                                                                                                                          |
| Got a reply                   | New leads whose customer was sent at least one message (by the assistant, a person or an automatic reply) after the lead arrived.                                                  |
| Typical time to first reply   | The median, over leads that got a reply, of the time from the lead arriving to the first message that went out to the customer.                                                    |
| Nine in ten within            | The 90th percentile of the same times (nearest rank).                                                                                                                              |
| Where leads came from         | New leads per source, with how many of them have a visit.                                                                                                                          |
| Campaigns and tracked numbers | New leads per campaign: the `utm_campaign` a web form carried, or the label of the business number a caller rang or texted. Leads with neither are left out.                       |
| Why leads were lost           | New leads that are now lost, grouped by the reason staff typed. Reasons are compared without case and surrounding spaces. A lost lead without a reason is under "No reason given". |

Known limits: a lead that was qualified and later lost counts as lost, not as qualified, because only the current
status is used. A phone call that was answered is not a "reply"; only messages are.

## Quotes

A quote counts in the period in which it was sent. Drafts are not counted.

| Figure                    | Definition                                               |
| ------------------------- | -------------------------------------------------------- |
| Sent                      | Quotes sent to a customer in the period.                 |
| Accepted                  | Of those, the quotes the customer has accepted.          |
| Acceptance rate           | Accepted ÷ sent.                                         |
| Declined                  | Of those, the quotes the customer has declined.          |
| Expired without an answer | Of those, the quotes past their date with no answer.     |
| Still waiting             | Of those, the quotes with no answer that are still open. |

## Money

Four separate figures. Each answers a different question, one quote can be in more than one of them, and they are
never added together: not on screen, not in an export, not in the API. The API contract refuses a response that carries
any field beside the four. Amounts are a quote's total including tax, in the business's currency.

| Figure                | Definition                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Waiting for an answer | The totals of quotes sent in the period that have no answer and are still open. This is not income and most of it may never become income. |
| Accepted              | The totals of quotes customers accepted in the period (by the date of acceptance).                                                         |
| Work completed        | The totals of accepted quotes for whose lead a visit was completed in the period (by the end time of the first completed visit).           |
| Paid                  | Payments a payment provider confirmed in the period.                                                                                       |

"Paid" counts payments Stripe confirmed in the period, for quotes of real (not test) leads, by the time Stripe confirmed them. It is shown as "Not known yet" until the business connects Stripe. Unknown is not zero. No figure is
called revenue, and nothing is described as recovered revenue, because nothing here is verified income.

## Visits

A visit counts in the period of its start time.

| Figure               | Definition                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------- |
| Visits               | All visits starting in the period, whatever became of them.                                        |
| Completed            | Visits recorded as completed.                                                                      |
| Nobody home          | Visits recorded as a no-show.                                                                      |
| No-show rate         | Nobody home ÷ (completed + nobody home): of the visits that were due and had an outcome.           |
| Cancelled            | Visits that were cancelled.                                                                        |
| Visits by technician | The same counts per technician, with visits still to come. Visits with no technician are left out. |

These are counts of visits, not a judgement of a person: a technician does not choose their no-shows.

## Assistant

A turn counts in the period in which the customer's message was read.

| Figure                             | Definition                                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------------- |
| Customer messages read             | Turns: customer messages the assistant was asked to read.                                     |
| Acted on                           | Turns whose reading passed validation and was applied.                                        |
| Share acted on                     | Acted on ÷ turns.                                                                             |
| Safety stops                       | Turns stopped by a danger word before any model was called.                                   |
| Readings that could not be used    | Turns whose output did not fit the schema after one retry.                                    |
| Provider errors                    | Turns in which the model could not be reached.                                                |
| Dropped because a person took over | Turns whose answer was discarded because a person had taken over in the meantime.             |
| Conversations qualified            | Conversations whose qualification was last updated in the period and stands at "qualified".   |
| Handed to a person                 | Conversations whose qualification was last updated in the period and stands at "handed over". |

These count what the assistant did. They do not measure whether its reading of a customer was right; that needs an
evaluation set of real conversations.

## Exports

Leads, calls, quotes and visits can be downloaded as CSV for the chosen period, and the summary as a PDF. An export
needs the `reports:export` permission and is written to the activity log with who took it, which list and which days.
Files hold customer names but no phone numbers or email addresses. A file holds at most 20,000 rows and says so when it
was cut. A cell that a spreadsheet would run as a formula (it starts with `=`, `+`, `-`, `@`, a tab or a line break) is
written with a leading apostrophe.
