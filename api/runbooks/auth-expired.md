# A partner refused our credentials

Signs: HTTP 401 or 403, or a code such as unauthorized, token_expired, invalid_access_token, invalid_refresh_token or invalid_sign. Sari Retail says "Authentication failed" in a fault.

Usual reasons: a key or password was changed at the partner, a token expired and could not be refreshed, or an app lost a permission. Every message to that partner fails the same way until it is fixed. Palengke refresh tokens work once, so a second system using the same shop's tokens breaks ours. For invalid_timestamp, our clock and the partner's differ by more than five minutes.

What to do:
1. An engineer uses Test connection on the Connections page.
2. If it fails, get new credentials from the partner and save them with Update credentials.
3. Test again, then replay the dead letters for that partner together.

Do not keep replaying before the test passes. Never put a key or password in a note.
