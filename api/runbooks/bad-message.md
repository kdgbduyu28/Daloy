# The message cannot be used as it is

Signs: unparseable, "body is not valid JSON", "not well-formed XML", "must not carry a DTD", "command payload is missing", or a validation error with HTTP 400 or 422.

Usual reasons: a partner sent a body that was cut off or in a new format, or an edited payload lost a field. Daloy does not retry these, because the same message would fail the same way.

What to do:
1. Look at the message for what is missing.
2. If it came from a partner, ask them to send it again. Then discard this one.
3. If only one value is wrong, an engineer edits the payload and replays it.
4. If a new format is arriving, tell an engineer before more orders are missed.
