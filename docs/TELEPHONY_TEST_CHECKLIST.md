# Telephony: manual test checklist

The automated tests drive the webhook routes with signed requests and a mock sender. Nothing in the repository has
been run against a real Twilio account. This checklist is what to do, with two real phones, before trusting it.

## Set-up

1. Create a Twilio account and buy one number with voice and SMS. Use a trial or test sub-account.
2. Expose the API on a public https address (a tunnel is fine for a test).
3. In the API and worker environment set:
   - `CHANNEL_PROVIDER=twilio`
   - `PUBLIC_API_URL` to the public address, exactly as Twilio will call it, with no trailing slash
   - `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`
4. Start the API and the worker. The worker log must say `Message sender ready` with provider `twilio`.
5. In QuoteRing, open Setup, Phone and text replies. Add the Twilio number and enter your own mobile under
   "Ring this phone". Open "Addresses to enter at your telephone provider".
6. In the Twilio console, on the number:
   - "A call comes in": webhook, POST, the first address
   - "Call status changes": POST, the second address
   - "A message comes in": webhook, POST, the third address
7. Set the business country and time zone in Business details. Switch "Text the caller when a call is missed" on.
   While the business is in test mode, add the second phone as a test number.

If a provider request is answered 403, the signature did not match: `PUBLIC_API_URL` differs from the address in the
Twilio console, a proxy changed the path, or the auth token belongs to another account.

## Checks

| #   | Do this                                                                  | Expect                                                                                                                                                                                     |
| --- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Call the number from the second phone, answer on your mobile and press 1 | You hear "Press 1 to take the call", then the caller. Call listed as Answered. No lead, no text.                                                                                           |
| 2   | Call and let it ring out                                                 | Caller hears a short goodbye. Call listed as Missed. One lead. One text on the second phone.                                                                                               |
| 3   | Call and hang up after two rings                                         | Same as 2.                                                                                                                                                                                 |
| 4   | Call again within 30 minutes and let it ring out                         | A second call, the same lead, no second text. Reply column says too many messages recently.                                                                                                |
| 5   | Reply to the text with an ordinary sentence                              | The message appears on the lead's history. No automatic answer.                                                                                                                            |
| 6   | Text STOP                                                                | One confirmation. The number appears under "Customers who opted out" as Texted STOP.                                                                                                       |
| 7   | Text STOP again                                                          | Nothing is sent.                                                                                                                                                                           |
| 8   | Call and let it ring out                                                 | Call and lead recorded. No text. Reply column says the customer asked not to be messaged.                                                                                                  |
| 9   | Text START                                                               | One confirmation. The opt-out is gone from the list.                                                                                                                                       |
| 10  | Remove the second phone from the test numbers, call and let it ring out  | No text. Reply column says the business is in test mode.                                                                                                                                   |
| 11  | Switch texts off on the number, call and let it ring out                 | No text. Reply column says the channel is not available.                                                                                                                                   |
| 12  | Call with caller id withheld and let it ring out                         | Call listed with a hidden number. No lead, no text.                                                                                                                                        |
| 13  | Wait for the delivery report after check 2                               | Reply column changes from sent to delivered.                                                                                                                                               |
| 14  | In the Twilio console, replay a webhook request from check 2             | Nothing new: still one call, one lead, one text.                                                                                                                                           |
| 15  | Send any of the webhook addresses a POST without a signature             | 403.                                                                                                                                                                                       |
| 16  | Stop the worker, miss a call, start the worker                           | The lead and the text appear after the worker starts. One text.                                                                                                                            |
| 17  | Call and let your mobile's voicemail pick up                             | The caller does not hear your voicemail. Call listed as Missed, one lead, one text. Twilio's documentation does not say what it reports after a declined screening, so this check decides. |
| 18  | Call, answer on your mobile and press nothing                            | Same as 17.                                                                                                                                                                                |
| 19  | With an emergency contact set, text "I smell gas" from the second phone  | Safety advice on the second phone, an email to the owner, a text to the contact. After the contact replies OK, no further texts.                                                           |
| 20  | Miss a call after 21:00                                                  | No text at night. One text after 8:00.                                                                                                                                                     |

Record for each check: date, who ran it, pass or fail, and the call id from the Calls page.

## Using a number the business already has

A business that wants to keep its published number has to make calls reach the QuoteRing number. Two ways, both
arranged with its carrier and not by QuoteRing:

- Conditional call forwarding ("forward when unanswered or busy") from the existing line to the QuoteRing number.
  Then leave "Ring this phone" empty in QuoteRing, so the call is treated as missed on arrival. The code to dial
  differs by carrier and country.
- Porting the number to the telephone provider.

With conditional forwarding the caller id normally passes through, but some carriers replace it with the forwarding
line's number. Check 2 shows which: the text must arrive on the phone that called.

## Not covered

- WhatsApp. It is off (`WHATSAPP_ENABLED=false`) and has not been tried against a real sender.
- Voicemail and call recording. Not built.
- Load. No measurement of how many simultaneous calls or messages are handled has been made.
