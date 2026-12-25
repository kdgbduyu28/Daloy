# Daloy may have a fault

Signs: "Cannot read properties of", "is not a function", a partner calling our request malformed or its action unknown, or an error from a Shopify query.

Usual reasons: a case the code does not handle, often a field that is missing from one order, or a partner changed its API.

What to do:
1. Give an engineer the dead letter's number and the time.
2. Compare the message with one of the same type that worked.
3. Leave the dead letter open until there is a fix, then replay it.

An order that cannot wait can be handled by hand at the partner. Record that in the discard reason.
