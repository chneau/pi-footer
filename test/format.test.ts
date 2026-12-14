import { describe, expect, test } from "bun:test";
import {
  computeSessionTotals,
  computeTps,
  fmtCost,
  fmtTokenCount,
  formatCwd,
  modelLabel,
  parseGitStatus,
  thinkingAbbr,
} from "../src/format.ts";

describe("fmtTokenCount", () => {
  test("formats compact token counts", () => {
    expect(fmtTokenCount(0)).toBe("0");
    expect(fmtTokenCount(999)).toBe("999");
    expect(fmtTokenCount(1500)).toBe("1.5k");
    expect(fmtTokenCount(12_345)).toBe("12k");
    expect(fmtTokenCount(1_250_000)).toBe("1.3M");
    expect(fmtTokenCount(12_000_000)).toBe("12M");
  });
});

describe("fmtCost", () => {
  test("marks catalog estimates with ~", () => {
    expect(fmtCost(0, true)).toBe("");
    expect(fmtCost(0.0312, true)).toBe("$0.031");
    expect(fmtCost(0.0312, false)).toBe("$~0.031");
    expect(fmtCost(12.345, true)).toBe("$12.35");
  });
});

describe("computeTps", () => {
  test("needs at least one second and positive output", () => {
    expect(computeTps(0, 5)).toBeNull();
    expect(computeTps(50, 0.5)).toBeNull();
    expect(computeTps(50, 1)).toBe(50);
    expect(computeTps(120, 2.5)).toBe(48);
  });

  test("allows a shorter floor for final rate on quick responses", () => {
    expect(computeTps(30, 0.5, 0.25)).toBe(60);
    expect(computeTps(30, 0.1, 0.25)).toBeNull();
  });
});

describe("computeSessionTotals", () => {
  test("sums assistant, tool result, usage entries and marks estimates", () => {
    const totals = computeSessionTotals([
      {
        type: "message",
        message: {
          role: "assistant",
          usage: {
            input: 100,
            output: 50,
            cacheRead: 10,
            cost: { total: 0.01, totalFromProvider: true },
          },
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          usage: { input: 5, output: 5, cost: { total: 0.002 } },
        },
      },
      {
        type: "usage",
        usage: {
          input: 20,
          output: 0,
          cost: { total: 0, totalFromProvider: false },
        },
      },
      {
        type: "message",
        message: { role: "user", usage: { input: 999 } },
      },
    ]);

    expect(totals.input).toBe(125);
    expect(totals.output).toBe(55);
    expect(totals.cacheRead).toBe(10);
    expect(totals.cost).toBeCloseTo(0.012);
    expect(totals.billed).toBe(false);
  });

  test("zero-cost catalog entries stay exact", () => {
    const totals = computeSessionTotals([
      {
        type: "message",
        message: {
          role: "assistant",
          usage: {
            input: 10,
            output: 5,
            cost: { total: 0, totalFromProvider: false },
          },
        },
      },
    ]);
    expect(totals.billed).toBe(true);
  });
});

describe("parseGitStatus", () => {
  test("parses branch markers and counters", () => {
    const status = parseGitStatus(
      [
        "## main...origin/main [ahead 2, behind 1]",
        "M  staged.ts",
        " M unstaged.ts",
        "?? new.ts",
        "MM both.ts",
      ].join("\n"),
    );
    expect(status).toEqual({
      dirty: true,
      staged: 2,
      unstaged: 2,
      untracked: 1,
      ahead: 2,
      behind: 1,
    });
  });

  test("parses behind-only header", () => {
    const status = parseGitStatus("## main...origin/main [behind 3]\n");
    expect(status?.ahead).toBe(0);
    expect(status?.behind).toBe(3);
    expect(status?.dirty).toBe(false);
  });

  test("returns null for empty output", () => {
    expect(parseGitStatus("")).toBeNull();
  });
});

describe("formatCwd", () => {
  test("shortens home directory", () => {
    expect(formatCwd("/home/c/src/pi-footer", "/home/c")).toBe(
      "~/src/pi-footer",
    );
    expect(formatCwd("/home/c", "/home/c")).toBe("~");
    expect(formatCwd("/tmp/other", "/home/c")).toBe("/tmp/other");
  });
});

describe("modelLabel", () => {
  test("strips only matching provider prefix", () => {
    expect(
      modelLabel({ id: "openrouter/anthropic/claude", provider: "openrouter" }),
    ).toBe("anthropic/claude");
    expect(
      modelLabel({ id: "meta/muse-ember-1.1:free", provider: "openrouter" }),
    ).toBe("meta/muse-ember-1.1:free");
  });
});

describe("thinkingAbbr", () => {
  test("abbreviates levels", () => {
    expect(thinkingAbbr("minimal")).toBe("min");
    expect(thinkingAbbr("medium")).toBe("med");
    expect(thinkingAbbr("")).toBe("");
  });
});
