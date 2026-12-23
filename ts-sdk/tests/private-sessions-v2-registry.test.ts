/**
 * The v2 red batch — the registry pins the owner ruled (RED on the
 * current code): the registry serves exactly one codec, v2; the v1
 * decoder is dropped (an explicit UnsupportedVersion refusal, never a
 * decode); `versions()` walks exactly [2].
 *
 * This file touches only symbols that exist today so the red is a clean
 * assertion list. The new-API v2 surface (the epoch keypair, the signed
 * records, the golden v2 vectors) is pinned separately in
 * `private-sessions-v2.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { getCodec, UnsupportedVersionError, versions } from "../src/private/record.js";

describe("the v2-only record registry", () => {
  it("serves exactly the v2 codec", () => {
    expect(versions()).toEqual([2]);
    expect(getCodec(2).version).toBe(2);
  });

  it("drops the v1 decoder entirely", () => {
    expect(() => getCodec(1)).toThrow(UnsupportedVersionError);
    expect(() => getCodec(1)).toThrow("unsupported encryption version 1");
  });
});
