# The delivery address was refused

Signs: an error that names shipTo, address, city or postalCode, usually with HTTP 400 from the courier.

The courier needs a city and a 4-digit Philippine postal code. Usual reasons: the customer left something out, typed a province in the city field, or a shop's field mapping fills the wrong field.

What to do:
1. Compare the address in the message with what the customer gave.
2. Ask the brand to confirm the right address. Do not guess a postal code.
3. An engineer edits the payload and replays it.
4. If many orders from one shop fail like this, check its field mapping instead of fixing them one by one.
