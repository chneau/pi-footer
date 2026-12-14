/**
 * pi-footer — a clean, standalone custom footer for the Pi coding agent.
 *
 * Layout:
 *   [mode] ~/cwd (branch markers) │ model · thinking [used/total · pct%]
 *   ... right side: ↑in ↓out · $cost · 84 t/s · ttft 1.2s · statuses · clock
 *
 * Features:
 * - cwd (home shortened) + git branch and dirty/ahead/behind markers
 * - model, thinking level, context usage with thresholds
 * - session tokens and cost (provider billed vs catalog estimate marked with ~)
 * - live TPS during streaming, kept for a hold period then dimmed and hidden
 * - optional TTFT (time to first token)
 * - extension statuses from ctx.ui.setStatus()
 * - configurable segments via ~/.pi/agent/pi-footer.json and `/footer reload`
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AssistantMessage,
  AssistantMessageEvent,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  computeSessionTotals,
  computeTps,
  emptyTotals,
  fmtCost,
  fmtTokenCount,
  formatCwd,
  modelLabel,
  parseGitStatus,
  thinkingAbbr,
  type GitStatus,
  type SessionTotals,
} from "./format.ts";

const PAD = 1;
const GIT_POLL_MS = 2000;
const TPS_TICK_MS = 200;
const MAX_OUTPUT_ESTIMATE_FROM_CHARS = 10_000_000;

// ─── Config ──────────────────────────────────────────────────────────

export interface FooterSegments {
  cwd: boolean;
  git: boolean;
  model: boolean;
  thinking: boolean;
  context: boolean;
  tokens: boolean;
  cost: boolean;
  tps: boolean;
  ttft: boolean;
  statuses: boolean;
  clock: boolean;
}

export interface FooterConfig {
  segments: FooterSegments;
  /** How long TPS/TTFT stays bright after a turn ends. */
  holdMs: number;
  /** Total time before TPS/TTFT is hidden (dimmed between holdMs and fadeMs). */
  fadeMs: number;
  wrap: boolean;
}

const DEFAULT_SEGMENTS: FooterSegments = {
  cwd: true,
  git: true,
  model: true,
  thinking: true,
  context: true,
  tokens: true,
  cost: true,
  tps: true,
  ttft: false,
  statuses: true,
  clock: false,
};

const DEFAULT_CONFIG: FooterConfig = {
  segments: DEFAULT_SEGMENTS,
  holdMs: 4000,
  fadeMs: 8000,
  wrap: false,
};

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function msValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

export function parseConfig(raw: unknown): FooterConfig {
  const object =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawSegments =
    object.segments && typeof object.segments === "object"
      ? (object.segments as Record<string, unknown>)
      : {};
  const segments = { ...DEFAULT_SEGMENTS };
  for (const key of Object.keys(DEFAULT_SEGMENTS) as (keyof FooterSegments)[]) {
    segments[key] = boolValue(rawSegments[key], DEFAULT_SEGMENTS[key]);
  }
  const holdMs = msValue(object.holdMs, DEFAULT_CONFIG.holdMs);
  const fadeMs = Math.max(
    holdMs,
    msValue(object.fadeMs, Math.max(holdMs, DEFAULT_CONFIG.fadeMs)),
  );
  return {
    segments,
    holdMs,
    fadeMs,
    wrap: boolValue(object.wrap, DEFAULT_CONFIG.wrap),
  };
}

export function footerConfigPath(): string {
  return (
    process.env.PI_FOOTER_CONFIG ||
    join(homedir(), ".pi", "agent", "pi-footer.json")
  );
}

export function loadConfig(path = footerConfigPath()): FooterConfig {
  try {
    return parseConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return parseConfig(undefined);
  }
}

// ─── Git ─────────────────────────────────────────────────────────────

function readGitStatus(cwd: string): Promise<GitStatus | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["status", "--porcelain=v1", "--branch", "--untracked-files=normal"],
      { cwd, timeout: 2500, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        if (error || typeof stdout !== "string") {
          resolve(null);
          return;
        }
        resolve(parseGitStatus(stdout));
      },
    );
  });
}

// ─── TPS tracking ────────────────────────────────────────────────────

interface StreamState {
  startAt: number;
  firstTokenAt?: number;
  output: number;
  chars: number;
}

type TpsState = "on" | "dim" | "off";

function messageKey(message: unknown): string {
  const m = message as { id?: unknown; timestamp?: unknown };
  if (typeof m?.id === "string" && m.id) return m.id;
  if (typeof m?.timestamp === "number") return String(m.timestamp);
  return "assistant";
}

function deltaLength(event: AssistantMessageEvent): number {
  if (
    event.type === "text_delta" ||
    event.type === "thinking_delta" ||
    event.type === "toolcall_delta"
  ) {
    return event.delta.length;
  }
  return 0;
}

function partialOutput(
  event: AssistantMessageEvent,
  message: AssistantMessage,
): number {
  const partial = (event as { partial?: { usage?: { output?: number } } })
    .partial;
  return partial?.usage?.output ?? message.usage?.output ?? 0;
}

// ─── Rendering helpers ───────────────────────────────────────────────

function renderContext(
  usage:
    | {
        tokens?: number | null;
        contextWindow?: number;
        percent?: number | null;
      }
    | undefined,
  theme: Theme,
): string {
  if (!usage || usage.percent == null || !usage.contextWindow) return "";
  const pct = Math.max(0, Math.min(100, Math.round(usage.percent)));
  const used =
    typeof usage.tokens === "number"
      ? usage.tokens
      : Math.round((usage.percent / 100) * usage.contextWindow);
  const pctColor = pct >= 85 ? "error" : pct >= 60 ? "warning" : "success";
  return (
    theme.fg("muted", "[") +
    theme.fg("success", fmtTokenCount(used)) +
    theme.fg("muted", `/${fmtTokenCount(usage.contextWindow)} · `) +
    theme.fg(pctColor, `${pct}%`) +
    theme.fg("muted", "]")
  );
}

function renderThinking(theme: Theme, level: string): string {
  if (!level) return "";
  const abbr = thinkingAbbr(level);
  if (
    abbr === level &&
    !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level)
  ) {
    return theme.fg("dim", level);
  }
  return theme.getThinkingBorderColor(
    level as Parameters<Theme["getThinkingBorderColor"]>[0],
  )(abbr);
}

function renderBranch(
  branch: string | null,
  status: GitStatus | null,
  theme: Theme,
): { branchSeg: string; markersSeg: string } {
  if (!branch) return { branchSeg: "", markersSeg: "" };
  const dirty = status?.dirty ? theme.fg("error", "*") : "";
  const branchSeg = ` ${theme.fg("dim", branch)}${dirty}`;
  const markers: string[] = [];
  if (status) {
    if (status.staged > 0)
      markers.push(theme.fg("success", `+${status.staged}`));
    if (status.unstaged > 0)
      markers.push(theme.fg("error", `~${status.unstaged}`));
    if (status.untracked > 0)
      markers.push(theme.fg("warning", `?${status.untracked}`));
    if (status.ahead > 0) markers.push(theme.fg("accent", `↑${status.ahead}`));
    if (status.behind > 0)
      markers.push(theme.fg("accent", `↓${status.behind}`));
  }
  return { branchSeg, markersSeg: markers.join(" ") };
}

function renderModel(
  model: ExtensionContext["model"] | undefined,
  thinking: string,
  theme: Theme,
  config: FooterConfig,
  context: string,
): string {
  const parts: string[] = [];
  if (config.segments.model) {
    parts.push(
      theme.fg(
        "accent",
        modelLabel(model as { id?: string; name?: string; provider?: string }),
      ),
    );
  }
  if (config.segments.thinking && thinking) {
    parts.push(renderThinking(theme, thinking));
  }
  const head = parts.join(theme.fg("muted", " · "));
  if (context) return head ? `${head} ${context}` : context;
  return head;
}

function renderTokens(
  totals: SessionTotals,
  theme: Theme,
  config: FooterConfig,
): string {
  const pieces: string[] = [];
  if (config.segments.tokens) {
    pieces.push(
      `↑${fmtTokenCount(totals.input)} ↓${fmtTokenCount(totals.output)}`,
    );
  }
  if (config.segments.cost) {
    const cost = fmtCost(totals.cost, totals.billed);
    if (cost) pieces.push(cost);
  }
  return pieces.length ? theme.fg("dim", pieces.join(" · ")) : "";
}

function renderClock(now: Date, theme: Theme): string {
  const hhmm = now.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return theme.fg("muted", hhmm);
}

function sanitizeStatus(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").trim();
}

function renderStatuses(
  statuses: ReadonlyMap<string, string>,
  config: FooterConfig,
  theme: Theme,
): { modePart: string; otherPart: string } {
  if (!config.segments.statuses) return { modePart: "", otherPart: "" };
  const modeKey = statuses.has("plan")
    ? "plan"
    : statuses.has("phase")
      ? "phase"
      : undefined;
  const modePart = modeKey ? sanitizeStatus(statuses.get(modeKey) ?? "") : "";
  const others: string[] = [];
  for (const [key, value] of statuses) {
    if (key === modeKey || !value) continue;
    const clean = sanitizeStatus(value);
    if (clean) others.push(clean);
  }
  return {
    modePart,
    otherPart: others.length ? others.join(theme.fg("muted", " · ")) : "",
  };
}

// ─── Extension ───────────────────────────────────────────────────────

export default function piFooter(pi: ExtensionAPI): void {
  let config: FooterConfig = loadConfig();
  let enabled = true;
  let requestRender: (() => void) | null = null;
  let currentCwd = "";
  let gitStatus: GitStatus | null = null;
  let gitTimer: ReturnType<typeof setInterval> | null = null;

  // Session totals are cached by entry count/session id and invalidated on events.
  let totalsCache: {
    sessionId: string;
    count: number;
    totals: SessionTotals;
  } | null = null;

  // TPS / TTFT state.
  const activeStreams = new Map<string, StreamState>();
  let tpsTicker: ReturnType<typeof setInterval> | null = null;
  let tpsTimer: ReturnType<typeof setTimeout> | null = null;
  let tpsState: TpsState = "off";
  let liveTps: number | null = null;
  let lastTtftMs: number | null = null;

  const clearTpsTimer = () => {
    if (tpsTimer) {
      clearTimeout(tpsTimer);
      tpsTimer = null;
    }
  };

  const stopTpsTicker = () => {
    if (tpsTicker) {
      clearInterval(tpsTicker);
      tpsTicker = null;
    }
  };

  const startTpsTicker = () => {
    if (!tpsTicker) tpsTicker = setInterval(recomputeLiveTps, TPS_TICK_MS);
  };

  const recomputeLiveTps = () => {
    let totalOutput = 0;
    let earliestStart = Infinity;
    let earliestFirst = Infinity;
    for (const stream of activeStreams.values()) {
      totalOutput += stream.output;
      if (stream.startAt < earliestStart) earliestStart = stream.startAt;
      const first = stream.firstTokenAt;
      if (first !== undefined && first < earliestFirst) earliestFirst = first;
    }
    if (earliestStart === Infinity) return;

    const previousTps = liveTps;
    const previousTtft = lastTtftMs;

    if (earliestFirst !== Infinity) {
      liveTps = computeTps(totalOutput, (Date.now() - earliestFirst) / 1000);
      if (activeStreams.size === 1) {
        const stream = activeStreams.values().next().value as StreamState;
        if (stream.firstTokenAt !== undefined)
          lastTtftMs = stream.firstTokenAt - stream.startAt;
      }
    }

    if (liveTps !== previousTps || lastTtftMs !== previousTtft)
      requestRender?.();
  };

  const scheduleTpsDecay = () => {
    clearTpsTimer();
    const dimDelay = config.holdMs;
    const hideDelay = Math.max(0, config.fadeMs - config.holdMs);
    tpsTimer = setTimeout(() => {
      tpsState = "dim";
      requestRender?.();
      tpsTimer = setTimeout(() => {
        tpsState = "off";
        liveTps = null;
        lastTtftMs = null;
        tpsTimer = null;
        requestRender?.();
      }, hideDelay);
    }, dimDelay);
  };

  const invalidateTotals = () => {
    totalsCache = null;
  };

  const getTotals = (ctx: ExtensionContext): SessionTotals => {
    try {
      const entries = ctx.sessionManager.getEntries();
      const sessionId = ctx.sessionManager.getSessionId();
      if (
        totalsCache &&
        totalsCache.sessionId === sessionId &&
        totalsCache.count === entries.length
      ) {
        return totalsCache.totals;
      }
      const totals = entries.length
        ? computeSessionTotals(entries as never[])
        : emptyTotals();
      totalsCache = { sessionId, count: entries.length, totals };
      return totals;
    } catch {
      return emptyTotals();
    }
  };

  const refreshGit = async (cwd: string) => {
    if (!cwd) return;
    const next = await readGitStatus(cwd);
    if (JSON.stringify(next) !== JSON.stringify(gitStatus)) {
      gitStatus = next;
      requestRender?.();
    }
  };

  const installFooter = (ctx: ExtensionContext) => {
    ctx.ui.setFooter(
      (tui, theme: Theme, footerData: ReadonlyFooterDataProvider) => {
        const render = () => tui.requestRender();
        requestRender = render;

        const unsubscribeBranch = footerData.onBranchChange(() => {
          if (currentCwd) void refreshGit(currentCwd);
          render();
        });

        return {
          dispose() {
            unsubscribeBranch();
            if (requestRender === render) requestRender = null;
          },
          invalidate() {},
          render(width: number): string[] {
            if (width < 1) return [];
            const sep = theme.fg("muted", " │ ");
            const innerWidth = Math.max(0, width - 2 * PAD);

            const totals = getTotals(ctx);
            const statuses = footerData.getExtensionStatuses();
            const { modePart, otherPart } = renderStatuses(
              statuses,
              config,
              theme,
            );

            const branch = footerData.getGitBranch();
            const { branchSeg, markersSeg } = renderBranch(
              branch,
              gitStatus,
              theme,
            );

            const cwd = config.segments.cwd
              ? theme.fg(
                  "accent",
                  formatCwd(ctx.cwd, process.env.HOME || homedir()),
                )
              : "";
            const location = cwd + (config.segments.git ? branchSeg : "");

            const context = config.segments.context
              ? renderContext(ctx.getContextUsage(), theme)
              : "";
            const model = renderModel(
              ctx.model,
              pi.getThinkingLevel?.() ?? "",
              theme,
              config,
              context,
            );

            const left = [
              config.segments.statuses ? modePart : "",
              location,
              config.segments.git ? markersSeg : "",
              model,
            ]
              .filter(Boolean)
              .join(sep);

            // TPS / TTFT block.
            const tpsPieces: string[] = [];
            if (config.segments.tps && tpsState !== "off") {
              const color = tpsState === "dim" ? "muted" : "dim";
              tpsPieces.push(
                theme.fg(color, liveTps === null ? "— t/s" : `${liveTps} t/s`),
              );
            }
            if (
              config.segments.ttft &&
              tpsState !== "off" &&
              lastTtftMs !== null
            ) {
              const color = tpsState === "dim" ? "muted" : "dim";
              tpsPieces.push(
                theme.fg(color, `ttft ${(lastTtftMs / 1000).toFixed(1)}s`),
              );
            }
            const tpsBlock = tpsPieces.join(theme.fg("muted", " · "));

            const right = [
              renderTokens(totals, theme, config),
              tpsBlock,
              otherPart,
              config.segments.clock ? renderClock(new Date(), theme) : "",
            ]
              .filter(Boolean)
              .join(sep);

            const line = [left, right].filter(Boolean).join(sep);
            if (!line) return [];

            const gap = innerWidth - visibleWidth(left) - visibleWidth(right);
            let lines: string[];
            if (left && right && gap >= 3) {
              lines = [left + " ".repeat(gap) + right];
            } else if (config.wrap) {
              lines = wrapTextWithAnsi(line, innerWidth);
            } else {
              lines = [truncateToWidth(line, innerWidth)];
            }

            const pad = " ".repeat(PAD);
            return lines.map((row) => pad + row + pad);
          },
        };
      },
    );
  };

  // ── Event handlers ─────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    currentCwd = ctx.cwd;
    config = loadConfig();
    invalidateTotals();
    gitStatus = null;
    void refreshGit(currentCwd);

    if (gitTimer) clearInterval(gitTimer);
    gitTimer = setInterval(() => {
      if (currentCwd) void refreshGit(currentCwd);
      requestRender?.();
    }, GIT_POLL_MS);

    if (enabled) installFooter(ctx);
  });

  pi.on("session_tree", (_event, _ctx) => {
    invalidateTotals();
    requestRender?.();
  });

  pi.on("message_start", (event) => {
    if (event.message.role !== "assistant") return;
    const key = messageKey(event.message);
    if (activeStreams.size === 0) {
      liveTps = null;
      lastTtftMs = null;
    }
    activeStreams.set(key, {
      startAt: Date.now(),
      output: event.message.usage?.output ?? 0,
      chars: 0,
    });
    clearTpsTimer();
    tpsState = "on";
    startTpsTicker();
    requestRender?.();
  });

  pi.on("message_update", (event) => {
    if (event.message.role !== "assistant") return;
    const key = messageKey(event.message);
    let stream = activeStreams.get(key);
    if (!stream) {
      stream = {
        startAt: Date.now(),
        output: event.message.usage?.output ?? 0,
        chars: 0,
      };
      activeStreams.set(key, stream);
    }
    const length = deltaLength(event.assistantMessageEvent);
    if (length > 0) {
      stream.chars += length;
      if (stream.firstTokenAt === undefined) stream.firstTokenAt = Date.now();
    }
    const providerOutput = partialOutput(
      event.assistantMessageEvent,
      event.message,
    );
    if (providerOutput > stream.output) {
      stream.output = providerOutput;
      if (stream.firstTokenAt === undefined && providerOutput > 0) {
        stream.firstTokenAt = Date.now();
      }
    }
    const estimate = Math.min(MAX_OUTPUT_ESTIMATE_FROM_CHARS, stream.chars / 4);
    if (estimate > stream.output) {
      stream.output = estimate;
      if (stream.firstTokenAt === undefined && estimate > 0) {
        stream.firstTokenAt = Date.now();
      }
    }
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    const key = messageKey(event.message);
    const stream = activeStreams.get(key);
    const message = event.message as AssistantMessage;
    const finalOutput = message.usage?.output ?? 0;
    if (stream) {
      if (finalOutput > stream.output) stream.output = finalOutput;
      if (finalOutput === 0 && stream.chars > 0)
        stream.output = stream.chars / 4;
      const endAt = Date.now();
      const first = stream.firstTokenAt ?? stream.startAt;
      // Final rate may be computed from shorter windows than live TPS; the
      // 0.25s floor still avoids dividing by a near-zero duration. Live TPS
      // keeps the 1s floor to avoid provider usage-lump spikes.
      const elapsedSec = (endAt - first) / 1000;
      const rate = computeTps(stream.output, elapsedSec, 0.25);
      if (rate !== null) liveTps = rate;
      if (stream.firstTokenAt !== undefined)
        lastTtftMs = stream.firstTokenAt - stream.startAt;
      activeStreams.delete(key);
    }
    if (activeStreams.size === 0) {
      stopTpsTicker();
      scheduleTpsDecay();
    }
    invalidateTotals();
    requestRender?.();
  });

  pi.on("agent_end", () => {
    stopTpsTicker();
    activeStreams.clear();
    invalidateTotals();
    if (tpsState !== "off") scheduleTpsDecay();
    requestRender?.();
  });

  pi.on("tool_execution_end", async (_event, ctx) => {
    invalidateTotals();
    await refreshGit(ctx.cwd);
    requestRender?.();
  });

  pi.on("model_select", () => {
    requestRender?.();
  });

  pi.on("thinking_level_select", () => {
    requestRender?.();
  });

  pi.on("session_shutdown", () => {
    if (gitTimer) {
      clearInterval(gitTimer);
      gitTimer = null;
    }
    clearTpsTimer();
    stopTpsTicker();
    activeStreams.clear();
    requestRender = null;
  });

  // ── Commands ───────────────────────────────────────────────────

  pi.registerCommand("footer", {
    description:
      "Control pi-footer: toggle the custom footer or reload its config",
    handler: async (args, ctx) => {
      const action = (args || "").trim().toLowerCase();
      if (action === "reload") {
        config = loadConfig();
        invalidateTotals();
        requestRender?.();
        ctx.ui.notify(
          `pi-footer config reloaded from ${footerConfigPath()}`,
          "info",
        );
        return;
      }
      if (action === "toggle") {
        enabled = !enabled;
        if (enabled) {
          installFooter(ctx);
        } else {
          ctx.ui.setFooter(undefined);
        }
        ctx.ui.notify(`pi-footer ${enabled ? "enabled" : "disabled"}`, "info");
        return;
      }
      ctx.ui.notify("Usage: /footer toggle | /footer reload", "info");
    },
  });
}

export * from "./format.ts";
