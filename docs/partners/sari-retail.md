# Sari Retail Group (simulated B2B, SOAP 1.1)

A retail chain that buys wholesale from Pantalan's brands. Both directions are SOAP 1.1 over
HTTP with namespace `urn:sari:b2b:v1` (prefix `sari`).

## Purchase orders (Sari → Daloy)

Sari POSTs `SubmitPurchaseOrder` to the brand account's webhook URL with
`Content-Type: text/xml; charset=utf-8`, `SOAPAction: "urn:sari:SubmitPurchaseOrder"` and the
`X-Sim-Signature` / `X-Sim-Timestamp` headers (see [README](README.md)).

```xml
<sari:SubmitPurchaseOrder>
  <sari:PONumber>SRG-PO-000123</sari:PONumber>
  <sari:OrderDate>2026-12-05</sari:OrderDate>
  <sari:ShipTo><sari:Name/><sari:Address1/><sari:City/><sari:Province/><sari:PostalCode/></sari:ShipTo>
  <sari:Lines>
    <sari:Line><sari:LineNo>1</sari:LineNo><sari:BuyerItemCode>BH-BASKET-SM</sari:BuyerItemCode>
      <sari:Description/><sari:Qty>12</sari:Qty><sari:UnitCost>336.00</sari:UnitCost></sari:Line>
  </sari:Lines>
</sari:SubmitPurchaseOrder>
```

`BuyerItemCode` is the brand's channel SKU. Quantities are in units; costs are wholesale PHP.
A non-2xx answer makes Sari resend (same PO number), so treat PO numbers as idempotency keys.

## Ship notices (Daloy → Sari)

`POST {PUBLIC_BASE_URL}/sim/retailer/soap` with HTTP Basic auth (the account's username and
password), `SOAPAction: "urn:sari:SubmitShipNotice"`:

```xml
<sari:SubmitShipNotice>
  <sari:PONumber>SRG-PO-000123</sari:PONumber>
  <sari:ShipDate>2026-12-05</sari:ShipDate>
  <sari:Carrier>Bilis Express</sari:Carrier>
  <sari:TrackingNumber>BX0123456789</sari:TrackingNumber>
  <sari:Lines><sari:Line><sari:LineNo>1</sari:LineNo><sari:QtyShipped>12</sari:QtyShipped></sari:Line></sari:Lines>
</sari:SubmitShipNotice>
```

Success: `SubmitShipNoticeResponse { Accepted: true, NoticeId }`. Several notices may cover one
PO (partial shipments); the total per line may not exceed the ordered quantity.

## Errors are SOAP faults

Every error is **HTTP 500** with a `soap:Fault`, including bad credentials (no 401):

| faultstring | Cause |
|---|---|
| `Authentication failed` | Wrong Basic credentials |
| `Unknown SOAPAction "…"` | Missing or wrong SOAPAction header |
| `Malformed XML` | Body is not well-formed XML |
| `Unknown PONumber …` / `Unknown LineNo …` | Not one of this account's POs or lines |
| `QtyShipped exceeds ordered quantity on line N` | Over-shipping; nothing is recorded |

`faultcode` is `soap:Client` for all of these: fix the request, do not retry it as is.
