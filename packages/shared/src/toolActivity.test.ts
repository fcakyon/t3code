import { describe, expect, it } from "vite-plus/test";

import { classifyToolActivity, mergeToolActivityData } from "./toolActivity.ts";

describe("toolActivity", () => {
  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("keeps a located diff patch when a later update resends that diff without one", () => {
    const resent = { type: "diff", path: "src/a.ts", oldText: "a\n", newText: "b\n" };
    const merge = (patch: unknown, content: unknown = [resent, { ...resent, path: "src/b.ts" }]) =>
      mergeToolActivityData({ content: [{ ...resent, patch }] }, { content })?.content;
    const located = { text: "@@ -9,1 +9,1 @@\n-a\n+b\n" };
    expect(merge(located)).toEqual([
      { ...resent, patch: located },
      { ...resent, path: "src/b.ts" },
    ]);
    // An update that empties content keeps the located diff, and null still clears it.
    expect(merge(located, [])).toEqual([{ ...resent, patch: located }]);
    expect(merge(located, null)).toBeUndefined();
    for (const patch of [{ format: "snippet", text: located.text }, { format: "omitted" }]) {
      expect(merge(patch)).toEqual([resent, { ...resent, path: "src/b.ts" }]);
      expect(merge(patch, [])).toEqual([]);
    }
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });
});
