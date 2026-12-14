/**
 * Pure formatting and parsing helpers for pi-footer.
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
  return { input: 0, output: 0, cacheRead: 0, cost: 0, billed: true };
}

function addUsage(totals: SessionTotals, usage: UsageLike | undefined): void {
  if (!usage) return;
  totals.input += usage.input ?? 0;
  totals.output += usage.output ?? 0;
  totals.cacheRead += usage.cacheRead ?? 0;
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

/**
 * Tokens-per-second. Live TPS uses the default 1s floor so provider usage lumps
 * (e.g. reasoning tokens) do not produce wild spikes. Final TPS for quick
 * responses can pass a shorter floor.
 */
export function computeTps(
  totalOutput: number,
  elapsedSec: number,
  minElapsed = 1,
): number | null {
  if (!Number.isFinite(totalOutput) || totalOutput <= 0) return null;
  if (!Number.isFinite(elapsedSec) || elapsedSec < minElapsed) return null;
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
