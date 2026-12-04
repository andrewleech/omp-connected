import { describe, expect, test } from "bun:test";
import {
  COLLAB_NAME_KEY,
  ensureCollabName,
  normalizeCollabName,
  storedCollabName,
} from "../../src/webui/lib/collab-name";

describe("collab display name", () => {
  test("trims and caps at the host limit, blank is null", () => {
    expect(normalizeCollabName("  Ada  ")).toBe("Ada");
    expect(normalizeCollabName("   ")).toBeNull();
    expect(normalizeCollabName("x".repeat(100))).toBe("x".repeat(64));
  });

  test("stored name is read from the guest's key", () => {
    const storage = {
      getItem: (k: string) => (k === COLLAB_NAME_KEY ? " Bob " : null),
    };
    expect(storedCollabName(storage)).toBe("Bob");
    expect(storedCollabName({ getItem: () => null })).toBeNull();
  });

  test("the guest's own default is not a chosen name", () => {
    expect(storedCollabName({ getItem: () => "guest" })).toBeNull();
    expect(storedCollabName({ getItem: () => " Guest " })).toBeNull();
  });

  test("no prompt when a name is already stored", async () => {
    const storage = { getItem: () => "Ada", setItem: () => {} };
    await ensureCollabName(storage);
  });
});
