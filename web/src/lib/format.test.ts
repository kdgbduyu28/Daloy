import { describe, expect, it } from "vitest";
import { label } from "./format";

describe("label", () => {
  it("turns codes into words, keeping acronyms", () => {
    expect(label("wms_rejected:unknown_sku")).toBe("WMS rejected: unknown SKU");
    expect(label("wms_accepted")).toBe("WMS accepted");
    expect(label("insufficient_stock")).toBe("Insufficient stock");
    expect(label("channel.inventory")).toBe("Channel inventory");
  });
});
