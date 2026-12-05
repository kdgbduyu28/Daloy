<?xml version="1.0" encoding="utf-8"?>
<!-- Sari Retail SubmitPurchaseOrder (SOAP 1.1) → Daloy's intermediate order XML.
     Engineers can change this per brand without a deploy (spec §8.2, Mappings). -->
<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform" xmlns:sari="urn:sari:b2b:v1">
  <xsl:output method="xml" encoding="utf-8"/>
  <xsl:template match="/">
    <xsl:for-each select="//sari:SubmitPurchaseOrder">
      <order>
        <poNumber><xsl:value-of select="sari:PONumber"/></poNumber>
        <orderDate><xsl:value-of select="sari:OrderDate"/></orderDate>
        <shipTo>
          <name><xsl:value-of select="sari:ShipTo/sari:Name"/></name>
          <line1><xsl:value-of select="sari:ShipTo/sari:Address1"/></line1>
          <city><xsl:value-of select="sari:ShipTo/sari:City"/></city>
          <province><xsl:value-of select="sari:ShipTo/sari:Province"/></province>
          <postalCode><xsl:value-of select="sari:ShipTo/sari:PostalCode"/></postalCode>
        </shipTo>
        <lines>
          <xsl:for-each select="sari:Lines/sari:Line">
            <line>
              <lineNo><xsl:value-of select="sari:LineNo"/></lineNo>
              <sku><xsl:value-of select="sari:BuyerItemCode"/></sku>
              <title><xsl:value-of select="sari:Description"/></title>
              <qty><xsl:value-of select="sari:Qty"/></qty>
              <unitCost><xsl:value-of select="sari:UnitCost"/></unitCost>
            </line>
          </xsl:for-each>
        </lines>
      </order>
    </xsl:for-each>
  </xsl:template>
</xsl:stylesheet>
