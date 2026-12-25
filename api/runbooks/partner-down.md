# The partner is down or too slow

Signs: HTTP 500, 502, 503 or 504, a gateway timeout, "no answer within", a refused or reset connection, or an unreadable body. Usually many messages to the same partner fail at about the same time.

Nothing is wrong with the message. Daloy retried it several times over more than an hour before stopping.

What to do:
1. See on the Connections page when the partner last answered.
2. If it is still failing, tell the partner, with the time it began.
3. Once it answers, replay its dead letters together from the Dead letters page.

A request that timed out may still have been carried out. Daloy sends the same reference again, and the warehouse and the courier answer with what they already have, so a replay does not create a second order or label there.
