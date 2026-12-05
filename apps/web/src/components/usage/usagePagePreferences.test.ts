import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
  validateUsagePageSearch,
} from "./usagePagePreferences";

let values: Map<string, string>;
let storage: Pick<Storage, "getItem" | "setItem">;

beforeEach(() => {
  values = new Map();
  storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
  vi.stubGlobal("window", { localStorage: storage });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Usage page preferences", () => {
  it("validates linked environment and provider filters", () => {
    expect(
      validateUsagePageSearch({
        environmentId: "m5max",
        provider: "claude",
        metric: "limits",
        token: "ignored",
      }),
    ).toEqual({ environmentId: "m5max", provider: "claude", metric: "limits" });
    expect(
      validateUsagePageSearch({ environmentId: "", provider: "not-a-provider", metric: "unknown" }),
    ).toEqual({});
  });
  it("opens a linked provider's limits without changing saved filters", () => {
    const saved = { metric: "cost", windowDays: 7, hiddenProviders: ["claude"] } as const;
    saveUsagePagePreferences(saved);
    const linked = readUsagePagePreferences({ provider: "claude", metric: "limits" });
    expect(linked.metric).toBe("limits");
    expect(linked.windowDays).toBe(7);
    expect(linked.hiddenProviders).not.toContain("claude");
    expect(linked.hiddenProviders).toContain("codex");
    expect(linked.hiddenProviders).toContain("antigravity");
    expect(readUsagePagePreferences()).toEqual(saved);
  });
});
