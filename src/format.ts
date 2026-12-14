/**
 * Pure formatting, parsing, and telemetry helpers for pi-footer.
 * Kept dependency-free so they can be unit tested without Pi installed.
 */

export interface UsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: {
    total?: number;
    totalFromProvider?: boolean;
  };
}

export interface SessionTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** True when every non-zero cost came from provider billing, not a catalog estimate. */
  billed: boolean;
}

interface EntryLike {
  type?: string;
  message?: {
    role?: string;
    usage?: UsageLike;
  };
  usage?: UsageLike;
}

export function emptyTotals(): SessionTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    billed: true,
  };
}

function addUsage(totals: SessionTotals, usage: UsageLike | undefined): void {
  if (!usage) return;
  totals.input += usage.input ?? 0;
  totals.output += usage.output ?? 0;
  totals.cacheRead += usage.cacheRead ?? 0;
  totals.cacheWrite += usage.cacheWrite ?? 0;
  const cost = usage.cost?.total ?? 0;
  totals.cost += cost;
  if (cost > 0 && !usage.cost?.totalFromProvider) totals.billed = false;
}

/**
 * Sum usage across session entries, including `usage` entries (sub-agent spend),
 * assistant messages, tool results with usage, and compaction/branch summaries.
 */
export function computeSessionTotals(
  entries: Iterable<EntryLike>,
): SessionTotals {
  const totals = emptyTotals();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "usage" && entry.usage) {
      addUsage(totals, entry.usage);
      continue;
    }
    if (entry.type === "message") {
      const message = entry.message;
      if (!message?.usage) continue;
      if (message.role === "assistant" || message.role === "toolResult") {
        addUsage(totals, message.usage);
      }
      continue;
    }
    if (
      (entry.type === "compaction" || entry.type === "branch_summary") &&
      entry.usage
    ) {
      addUsage(totals, entry.usage);
    }
  }
  return totals;
}

/** Compact token count, matching Pi's footer style. */
export function fmtTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count < 1000) return `${Math.round(count)}`;
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

export function fmtCost(cost: number, billed: boolean): string {
  if (!Number.isFinite(cost) || cost <= 0) return "";
  const digits = cost < 10 ? 3 : 2;
  return `$${billed ? "" : "~"}${cost.toFixed(digits)}`;
}

function fmtRate(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "-";
  if (value === 0) return "0";
  if (value < 0.01) return value.toFixed(3);
  return value.toFixed(2);
}

export interface ModelPrice {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Input/output model price in USD per million tokens: `$0.27/$1.10`. */
export function fmtPrice(price: ModelPrice | undefined | null): string {
  if (!price || (price.input === undefined && price.output === undefined)) {
    return "";
  }
  return `$${fmtRate(price.input)}/$${fmtRate(price.output)}`;
}

/** Money saved by cache reads versus paying full input price. */
export function cacheSavings(
  totals: SessionTotals,
  price: ModelPrice | undefined | null,
): number {
  if (!price || !Number.isFinite(price.input) || (price.input ?? 0) <= 0) {
    return 0;
  }
  if (totals.cacheRead <= 0) return 0;
  const inputRate = price.input ?? 0;
  const cacheRate = price.cacheRead ?? inputRate;
  const saved = (totals.cacheRead * (inputRate - cacheRate)) / 1_000_000;
  return Math.max(0, saved);
}

/** Exponential moving average; starts from `next` when no previous value exists. */
export function exponentialAverage(
  previous: number | null,
  next: number,
  alpha: number,
): number {
  const clamped = Math.max(0, Math.min(1, alpha));
  if (previous === null || !Number.isFinite(previous)) return next;
  return previous + clamped * (next - previous);
}

/** Human duration: `850ms`, `2.3s`, `1m05s`. */
export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

/**
 * Tokens-per-second. Live TPS uses the default 1s floor so provider usage lumps
 * (e.g. reasoning tokens) do not produce wild spikes. Final TPS for quick
 * responses can pass a shorter floor.
 */
export function computeTps(
  totalOutput: number,
  elapsedSec: number,
  minElapsed = 1,
  clampToMin = false,
): number | null {
  if (!Number.isFinite(totalOutput) || totalOutput <= 0) return null;
  if (!Number.isFinite(elapsedSec) || elapsedSec < 0) return null;
  if (elapsedSec < minElapsed) {
    if (!clampToMin) return null;
    return Math.round(totalOutput / Math.max(minElapsed, 0.001));
  }
  return Math.round(totalOutput / elapsedSec);
}

export interface GitStatus {
  dirty: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  ahead: number;
  behind: number;
}

/** Parse `git status --porcelain=v1 --branch` output. Null when not a repo/empty. */
export function parseGitStatus(stdout: string): GitStatus | null {
  if (!stdout) return null;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let ahead = 0;
  let behind = 0;
  let sawLine = false;

  for (const line of stdout.split("\n")) {
    if (!line) continue;
    sawLine = true;
    if (line.startsWith("## ")) {
      const match = line.match(
        /\[ahead (\d+)(?:, behind (\d+))?\]|\[behind (\d+)\]/,
      );
      if (match) {
        if (match[1]) ahead = parseInt(match[1], 10);
        if (match[2]) behind = parseInt(match[2], 10);
        if (match[3]) behind = parseInt(match[3], 10);
      }
      continue;
    }
    if (line.startsWith("??")) {
      untracked += 1;
      continue;
    }
    const index = line[0];
    const worktree = line[1];
    if (index && index !== " " && index !== "?") staged += 1;
    if (worktree && worktree !== " " && worktree !== "?") unstaged += 1;
  }

  if (!sawLine) return null;
  return {
    dirty: staged + unstaged + untracked > 0,
    staged,
    unstaged,
    untracked,
    ahead,
    behind,
  };
}

/** Replace the home directory prefix with `~`. */
export function formatCwd(cwd: string, home = ""): string {
  if (!cwd) return "";
  if (!home) return cwd;
  const normalizedHome = home.replace(/\/+$/, "");
  if (cwd === normalizedHome) return "~";
  if (cwd.startsWith(normalizedHome + "/"))
    return "~" + cwd.slice(normalizedHome.length);
  return cwd;
}

/**
 * Model id for display. Strips a `provider/` prefix only when it matches the
 * message's provider, so `openrouter` + `meta/muse...` keeps `meta/`.
 */
export function modelLabel(
  model: { id?: string; name?: string; provider?: string } | undefined,
): string {
  const id = model?.id ?? model?.name ?? "?";
  if (model?.provider && id.startsWith(`${model.provider}/`)) {
    return id.slice(model.provider.length + 1);
  }
  return id;
}

const THINKING_ABBR: Record<string, string> = {
  off: "off",
  minimal: "min",
  low: "low",
  medium: "med",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

export function thinkingAbbr(level: string): string {
  if (!level) return "";
  return THINKING_ABBR[level] ?? level.slice(0, 3);
}

/** Cache hit rate as a percentage of prompt tokens, or null when unknown. */
export function cacheHitRate(totals: SessionTotals): number | null {
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  if (prompt <= 0) return null;
  return (totals.cacheRead / prompt) * 100;
}

/** Context usage bar, e.g. `█████░░░`. */
export function contextBar(percent: number | null, width = 8): string {
  if (percent === null || !Number.isFinite(percent)) return "";
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(Math.max(0, width - filled));
}

export interface TpsThresholds {
  fast: number;
  slow: number;
}

export type SpeedTier = "fast" | "medium" | "slow" | "none";

export function speedTier(
  tps: number | null,
  thresholds: TpsThresholds,
): SpeedTier {
  if (tps === null || !Number.isFinite(tps)) return "none";
  if (tps >= thresholds.fast) return "fast";
  if (tps >= thresholds.slow) return "medium";
  return "slow";
}

const SPARKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

/** Unicode sparkline for a list of values. */
export function sparkline(values: readonly number[]): string {
  const nums = values.filter(
    (value) => typeof value === "number" && Number.isFinite(value),
  );
  if (nums.length === 0) return "";
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  return nums
    .map((value) => {
      if (max === min) return "▄";
      const index = Math.round(((value - min) / (max - min)) * 7);
      return SPARKS[Math.max(0, Math.min(7, index))] ?? "▄";
    })
    .join("");
}

export function mean(values: readonly number[]): number | null {
  const nums = values.filter((value) => Number.isFinite(value));
  if (nums.length === 0) return null;
  return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}

/** Nearest-rank percentile, e.g. `percentile(values, 95)`. */
export function percentile(
  values: readonly number[],
  p: number,
): number | null {
  const nums = values
    .filter((value) => Number.isFinite(value))
    .slice()
    .sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const rank = Math.ceil((Math.max(0, Math.min(100, p)) / 100) * nums.length);
  const index = Math.max(0, Math.min(nums.length - 1, rank - 1));
  return nums[index] ?? null;
}

export interface RequestGap {
  /** Milliseconds after the request started. */
  atMs: number;
  ms: number;
}

export interface RequestTimelineBucket {
  /** Milliseconds after the request started. */
  atMs: number;
  chars: number;
}

export interface RequestMetrics {
  index: number;
  sessionId?: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  generationMs: number;
  ttftMs: number | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  billed: boolean;
  model: string;
  provider: string;
  thinking: string;
  tps: number | null;
  chars: number;
  deltas: number;
  gaps: RequestGap[];
  maxGapMs: number;
  stallCount: number;
  timeline: RequestTimelineBucket[];
  stopReason?: string;
  error?: string;
}

export interface TelemetryStats {
  count: number;
  windowAvg: number | null;
  mean: number | null;
  p95: number | null;
  sparkline: string;
  samples: number[];
}

/** Aggregate TPS stats across completed requests. */
export function computeTelemetryStats(
  history: readonly RequestMetrics[],
  now: number,
  windowMs: number,
  sparklinePoints = 12,
): TelemetryStats {
  const all = history
    .map((request) => request.tps)
    .filter((tps): tps is number => tps !== null && Number.isFinite(tps));
  const windowValues = history
    .filter((request) => request.endedAt >= now - windowMs)
    .map((request) => request.tps)
    .filter((tps): tps is number => tps !== null && Number.isFinite(tps));
  const recent = all.slice(-Math.max(1, sparklinePoints));
  return {
    count: history.length,
    windowAvg: mean(windowValues),
    mean: mean(all),
    p95: percentile(all, 95),
    sparkline: sparkline(recent),
    samples: all,
  };
}

/** Render a compact ASCII waterfall of the last request timeline. */
export function renderWaterfall(request: RequestMetrics, width = 40): string[] {
  const lines: string[] = [];
  const duration = Math.max(1, request.durationMs);
  const buckets = Math.max(4, width);
  const counts = Array.from({ length: buckets }, () => 0);
  for (const point of request.timeline) {
    const bucket = Math.max(
      0,
      Math.min(buckets - 1, Math.floor((point.atMs / duration) * buckets)),
    );
    counts[bucket] = (counts[bucket] ?? 0) + point.chars;
  }
  const max = Math.max(1, ...counts);
  const bars = counts
    .map((count) => {
      if (count <= 0) return "·";
      const index = Math.max(0, Math.min(7, Math.round((count / max) * 7)));
      return SPARKS[index] ?? "▁";
    })
    .join("");
  lines.push(`timeline ${fmtDuration(request.durationMs)} (${bars})`);
  if (request.gaps.length > 0) {
    lines.push(
      `stalls (${request.gaps.length}, max ${fmtDuration(request.maxGapMs)}):`,
    );
    for (const gap of request.gaps) {
      lines.push(`  +${fmtDuration(gap.atMs)} gap ${fmtDuration(gap.ms)}`);
    }
  } else {
    lines.push("stalls: none");
  }
  return lines;
}
