# A SKU or field does not match

Signs: unknown_sku, item_not_found, duplicate_sku, "no PO line number", "Unknown LineNo", "the saved field mapping is not valid", or an order that "does not fit the canonical shape".

Usual reasons: a brand added a product that has no SKU mapping, the warehouse does not know the SKU yet, or a field mapping or purchase-order XSLT was changed. Retrying cannot help until the mapping is right.

What to do:
1. Find the SKU or field in the message.
2. For a SKU, check the SKU mappings page and ask the warehouse whether it has that SKU.
3. For an incoming order, an engineer checks the connection's field mapping or XSLT.
4. Fix it, then replay. If the wrong value is already in the message, an engineer edits the payload first.
