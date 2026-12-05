import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, errorMessage, isWaking } from "./client";

afterEach(() => vi.unstubAllGlobals());

describe("api client", () => {
  it("treats a network failure and gateway errors as the API waking up", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(api("/x")).rejects.toSatisfy(isWaking);
    for (const status of [502, 503, 504]) expect(new ApiError(status, "x").waking).toBe(true);
    expect(new ApiError(500, "x").waking).toBe(false);
  });

  it("carries the API's error code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "edit_requires_engineer" }), { status: 403 })));
    const err = await api("/x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(errorMessage(err)).toBe("edit requires engineer");
  });
});
