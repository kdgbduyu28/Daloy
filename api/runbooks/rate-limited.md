# We sent requests too fast

Signs: HTTP 429, or a code such as rate_limited, too_many_requests or throttled.

Daloy keeps to each partner's published limit and waits between retries, so a message ends here only when the limit lasted through every retry. Usual reasons: another system is using the same account, a large backlog was replayed at once, or the partner lowered its limit.

What to do:
1. Wait a few minutes.
2. Check on the Connections page that other calls to the partner get through.
3. Replay. For a large backlog, replay one partner at a time.

If it keeps happening, ask the partner what limit applies and who else uses the account.
