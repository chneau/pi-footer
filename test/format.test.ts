import { describe, expect, test } from "bun:test";
import {
  cacheHitRate,
  cacheSavings,
  computeSessionTotals,
  computeTelemetryStats,
  computeTps,
  contextBar,
  emptyTotals,
  exponentialAverage,
  fmtCost,
  fmtDuration,
  fmtPrice,
  fmtTokenCount,
  formatCwd,
  modelLabel,
  parseGitStatus,
  renderWaterfall,
  sparkline,
  speedTier,
  thinkingAbbr,
  type RequestMetrics,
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

describe("fmtPrice", () => {
  test("formats input/output USD per million tokens", () => {
    expect(fmtPrice(undefined)).toBe("");
    expect(fmtPrice({})).toBe("");
    expect(fmtPrice({ input: 0.27, output: 1.1 })).toBe("$0.27/$1.10");
    expect(fmtPrice({ input: 0, output: 0.005 })).toBe("$0/$0.005");
  });
});

describe("fmtDuration", () => {
  test("formats milliseconds, seconds, and minutes", () => {
    expect(fmtDuration(null)).toBe("—");
    expect(fmtDuration(850)).toBe("850ms");
    expect(fmtDuration(2345)).toBe("2.3s");
    expect(fmtDuration(65_000)).toBe("1m05s");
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

  test("clamps very short elapsed windows instead of returning null", () => {
    expect(computeTps(30, 0.1, 0.25, true)).toBe(120);
    expect(computeTps(11, 0.078, 0.1, true)).toBe(110);
    expect(computeTps(50, 0.5, 1, true)).toBe(50);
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
            cacheWrite: 5,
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
    expect(totals.cacheWrite).toBe(5);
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

describe("cacheHitRate", () => {
  test("computes cache read percentage of prompt tokens", () => {
    const totals = { ...emptyTotals(), input: 25, cacheRead: 75 };
    expect(cacheHitRate(totals)).toBe(75);
    expect(cacheHitRate(emptyTotals())).toBeNull();
  });
});

describe("cacheSavings", () => {
  test("estimates savings from cheaper cache reads", () => {
    const totals = { ...emptyTotals(), cacheRead: 1_000_000 };
    expect(cacheSavings(totals, { input: 1, cacheRead: 0.1 })).toBeCloseTo(0.9);
    expect(cacheSavings(totals, { input: 1 })).toBe(0);
    expect(cacheSavings(totals, undefined)).toBe(0);
  });
});

describe("exponentialAverage", () => {
  test("starts at next value and smooths afterwards", () => {
    expect(exponentialAverage(null, 80, 0.5)).toBe(80);
    expect(exponentialAverage(80, 100, 0.5)).toBe(90);
    expect(exponentialAverage(80, 100, 0)).toBe(80);
    expect(exponentialAverage(80, 100, 1)).toBe(100);
  });
});

describe("contextBar", () => {
  test("renders filled and empty cells", () => {
    expect(contextBar(50, 8)).toBe("████░░░░");
    expect(contextBar(100, 4)).toBe("████");
    expect(contextBar(0, 4)).toBe("░░░░");
    expect(contextBar(null)).toBe("");
  });
});

describe("speedTier", () => {
  test("classifies fast, medium, slow, and none", () => {
    const thresholds = { fast: 50, slow: 20 };
    expect(speedTier(60, thresholds)).toBe("fast");
    expect(speedTier(25, thresholds)).toBe("medium");
    expect(speedTier(10, thresholds)).toBe("slow");
    expect(speedTier(null, thresholds)).toBe("none");
  });
});

describe("sparkline", () => {
  test("renders unicode sparkline", () => {
    expect(sparkline([])).toBe("");
    expect(sparkline([5, 5, 5])).toBe("▄▄▄");
    expect(sparkline([0, 10]).length).toBe(2);
    expect(sparkline([0, 10])[0]).toBe("▁");
    expect(sparkline([0, 10])[1]).toBe("█");
  });
});

function makeRequest(
  index: number,
  tps: number,
  endedAt: number,
  extra: Partial<RequestMetrics> = {},
): RequestMetrics {
  return {
    index,
    startedAt: endedAt - 2000,
    endedAt,
    durationMs: 2000,
    generationMs: 1000,
    ttftMs: 500,
    input: 100,
    output: 50,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.001,
    billed: true,
    model: "m",
    provider: "p",
    thinking: "low",
    tps,
    chars: 200,
    deltas: 20,
    gaps: [],
    maxGapMs: 0,
    stallCount: 0,
    timeline: [{ atMs: 0, chars: 100 }],
    ...extra,
  };
}

describe("computeTelemetryStats", () => {
  test("computes window average, mean, p95, and sparkline", () => {
    const now = 100_000;
    const history = [
      makeRequest(1, 10, now - 120_000),
      makeRequest(2, 20, now - 30_000),
      makeRequest(3, 30, now - 10_000),
      makeRequest(4, 40, now - 1_000),
    ];
    const stats = computeTelemetryStats(history, now, 60_000, 12);
    expect(stats.count).toBe(4);
    expect(stats.windowAvg).toBeCloseTo(30);
    expect(stats.mean).toBeCloseTo(25);
    expect(stats.p95).toBe(40);
    expect(stats.sparkline.length).toBe(4);
  });
});

describe("renderWaterfall", () => {
  test("renders timeline and stalls", () => {
    const request = makeRequest(1, 40, 10_000, {
      gaps: [{ atMs: 1000, ms: 700 }],
      maxGapMs: 700,
      stallCount: 1,
      timeline: [
        { atMs: 0, chars: 100 },
        { atMs: 1000, chars: 200 },
      ],
    });
    const lines = renderWaterfall(request, 20);
    expect(lines[0]).toContain("timeline");
    expect(lines[1]).toContain("stalls (1");
    expect(lines[2]).toContain("gap 700ms");
  });
});
