/**
 * pi-footer — a full-featured, standalone custom footer and telemetry meter for
 * the Pi coding agent.
 *
 * Layout (wraps by default so every enabled segment stays visible):
 *   [mode] ~/cwd (branch markers) │ provider/model · thinking [ctx] ████░░░░
 *   ↑in ↓out │ cache 72% R12k W3k │ $cost │ price $0.27/$1.10
 *   84 t/s │ ttft 1.2s │ avg 76 μ 72 p95 88 │ ▁▄▇▅▂▁▇█ │ elapsed 2.4s
 *   last 450 out · $0.001 · no stalls │ statuses │ 14:05
 *
 * No info disappears after a hold period: TPS, TTFT, elapsed, and last-request
 * metrics stay visible until the next request replaces them.
 */

import { execFile } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
  speedTier,
  thinkingAbbr,
  type GitStatus,
  type ModelPrice,
  type RequestGap,
  type RequestMetrics,
  type RequestTimelineBucket,
  type SessionTotals,
  type TpsThresholds,
  type UsageLike,
} from "./format.ts";

const PAD = 1;
const GIT_POLL_MS = 2000;
const MAX_OUTPUT_ESTIMATE_FROM_CHARS = 10_000_000;
const TIMELINE_BUCKET_MS = 200;

// ─── Config ──────────────────────────────────────────────────────────

export interface FooterSegments {
  cwd: boolean;
  git: boolean;
  model: boolean;
  provider: boolean;
  thinking: boolean;
  context: boolean;
  contextBar: boolean;
  tokens: boolean;
  cache: boolean;
  cacheSavings: boolean;
  cost: boolean;
  price: boolean;
  score: boolean;
  tps: boolean;
  ttft: boolean;
  tpsStats: boolean;
  sparkline: boolean;
  elapsed: boolean;
  lastRequest: boolean;
  quota: boolean;
  statuses: boolean;
  clock: boolean;
}

export type ColorRole =
  | "input"
  | "output"
  | "cacheGood"
  | "cacheWarn"
  | "cacheBad"
  | "costBilled"
  | "costEstimate"
  | "costOverBudget"
  | "fast"
  | "medium"
  | "slow"
  | "latencyGood"
  | "latencyWarn"
  | "latencyBad"
  | "durationGood"
  | "durationWarn"
  | "durationBad"
  | "stall"
  | "stallNone";

export type ColorOverrides = Partial<Record<ColorRole, string>>;

export interface FooterConfig {
  segments: FooterSegments;
  wrap: boolean;
  fullPath: boolean;
  tpsWindowSec: number;
  tpsUpdateMs: number;
  tpsMinElapsedSec: number;
  finalMinElapsedSec: number;
  tpsSmoothing: boolean;
  tpsEmaAlpha: number;
  tpsThresholds: TpsThresholds;
  contextThresholds: { warning: number; error: number };
  statsWindowSec: number;
  sparklinePoints: number;
  stallThresholdMs: number;
  maxHistory: number;
  notifyOnTurn: boolean;
  persistHistory: boolean;
  historyPath: string;
  budgetLimitUsd: number;
  contextAlerts: boolean;
  quotaPollMs: number;
  colors: ColorOverrides;
  statsScope: "all" | "session";
  separator: string;
  benchmarks: Record<string, number>;
  stallAlertMs: number;
}

const DEFAULT_SEGMENTS: FooterSegments = {
  cwd: true,
  git: true,
  model: true,
  provider: true,
  thinking: true,
  context: true,
  contextBar: true,
  tokens: true,
  cache: true,
  cacheSavings: true,
  cost: true,
  price: true,
  score: true,
  tps: true,
  ttft: true,
  tpsStats: true,
  sparkline: true,
  elapsed: true,
  lastRequest: true,
  quota: true,
  statuses: true,
  clock: true,
};

const DEFAULT_CONFIG: FooterConfig = {
  segments: DEFAULT_SEGMENTS,
  wrap: true,
  fullPath: false,
  tpsWindowSec: 1,
  tpsUpdateMs: 200,
  tpsMinElapsedSec: 1,
  finalMinElapsedSec: 0.1,
  tpsSmoothing: true,
  tpsEmaAlpha: 0.35,
  tpsThresholds: { fast: 50, slow: 20 },
  contextThresholds: { warning: 60, error: 85 },
  statsWindowSec: 60,
  sparklinePoints: 12,
  stallThresholdMs: 500,
  maxHistory: 500,
  notifyOnTurn: false,
  persistHistory: true,
  historyPath: "",
  budgetLimitUsd: 0,
  contextAlerts: true,
  quotaPollMs: 60_000,
  colors: {},
  statsScope: "all",
  separator: " │ ",
  benchmarks: {},
  stallAlertMs: 5000,
};

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function numValue(
  value: unknown,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value))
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

  const rawTpsThresholds =
    object.tpsThresholds && typeof object.tpsThresholds === "object"
      ? (object.tpsThresholds as Record<string, unknown>)
      : {};
  const slow = numValue(
    rawTpsThresholds.slow,
    DEFAULT_CONFIG.tpsThresholds.slow,
    0,
  );
  const fast = Math.max(
    slow,
    numValue(rawTpsThresholds.fast, DEFAULT_CONFIG.tpsThresholds.fast, 0),
  );

  const rawContextThresholds =
    object.contextThresholds && typeof object.contextThresholds === "object"
      ? (object.contextThresholds as Record<string, unknown>)
      : {};
  const warning = numValue(
    rawContextThresholds.warning,
    DEFAULT_CONFIG.contextThresholds.warning,
    0,
    100,
  );
  const error = Math.max(
    warning,
    numValue(
      rawContextThresholds.error,
      DEFAULT_CONFIG.contextThresholds.error,
      0,
      100,
    ),
  );

  const colorRoles: ColorRole[] = [
    "input",
    "output",
    "cacheGood",
    "cacheWarn",
    "cacheBad",
    "costBilled",
    "costEstimate",
    "costOverBudget",
    "fast",
    "medium",
    "slow",
    "latencyGood",
    "latencyWarn",
    "latencyBad",
    "durationGood",
    "durationWarn",
    "durationBad",
    "stall",
    "stallNone",
  ];
  const rawColors =
    object.colors && typeof object.colors === "object"
      ? (object.colors as Record<string, unknown>)
      : {};
  const colors: ColorOverrides = {};
  for (const role of colorRoles) {
    if (typeof rawColors[role] === "string" && rawColors[role]) {
      colors[role] = rawColors[role] as string;
    }
  }
  const rawBenchmarks =
    object.benchmarks && typeof object.benchmarks === "object"
      ? (object.benchmarks as Record<string, unknown>)
      : {};
  const benchmarks: Record<string, number> = {};
  for (const [key, value] of Object.entries(rawBenchmarks)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      benchmarks[key] = value;
    }
  }

  return {
    segments,
    wrap: boolValue(object.wrap, DEFAULT_CONFIG.wrap),
    fullPath: boolValue(object.fullPath, DEFAULT_CONFIG.fullPath),
    tpsWindowSec: numValue(
      object.tpsWindowSec,
      DEFAULT_CONFIG.tpsWindowSec,
      0.1,
      60,
    ),
    tpsUpdateMs: numValue(
      object.tpsUpdateMs,
      DEFAULT_CONFIG.tpsUpdateMs,
      50,
      5000,
    ),
    tpsMinElapsedSec: numValue(
      object.tpsMinElapsedSec,
      DEFAULT_CONFIG.tpsMinElapsedSec,
      0.1,
      10,
    ),
    finalMinElapsedSec: numValue(
      object.finalMinElapsedSec,
      DEFAULT_CONFIG.finalMinElapsedSec,
      0.01,
      10,
    ),
    tpsSmoothing: boolValue(object.tpsSmoothing, DEFAULT_CONFIG.tpsSmoothing),
    tpsEmaAlpha: numValue(
      object.tpsEmaAlpha,
      DEFAULT_CONFIG.tpsEmaAlpha,
      0.01,
      1,
    ),
    tpsThresholds: { fast, slow },
    contextThresholds: { warning, error },
    statsWindowSec: numValue(
      object.statsWindowSec,
      DEFAULT_CONFIG.statsWindowSec,
      1,
      3600,
    ),
    sparklinePoints: Math.round(
      numValue(object.sparklinePoints, DEFAULT_CONFIG.sparklinePoints, 1, 100),
    ),
    stallThresholdMs: numValue(
      object.stallThresholdMs,
      DEFAULT_CONFIG.stallThresholdMs,
      50,
      60_000,
    ),
    maxHistory: Math.round(
      numValue(object.maxHistory, DEFAULT_CONFIG.maxHistory, 1, 5000),
    ),
    notifyOnTurn: boolValue(object.notifyOnTurn, DEFAULT_CONFIG.notifyOnTurn),
    persistHistory: boolValue(
      object.persistHistory,
      DEFAULT_CONFIG.persistHistory,
    ),
    historyPath:
      typeof object.historyPath === "string"
        ? object.historyPath
        : DEFAULT_CONFIG.historyPath,
    budgetLimitUsd: numValue(
      object.budgetLimitUsd,
      DEFAULT_CONFIG.budgetLimitUsd,
      0,
      1_000_000,
    ),
    contextAlerts: boolValue(
      object.contextAlerts,
      DEFAULT_CONFIG.contextAlerts,
    ),
    quotaPollMs: numValue(
      object.quotaPollMs,
      DEFAULT_CONFIG.quotaPollMs,
      5_000,
      3_600_000,
    ),
    colors,
    statsScope: object.statsScope === "session" ? "session" : "all",
    separator:
      typeof object.separator === "string" && object.separator.length > 0
        ? object.separator
        : DEFAULT_CONFIG.separator,
    benchmarks,
    stallAlertMs: numValue(
      object.stallAlertMs,
      DEFAULT_CONFIG.stallAlertMs,
      500,
      600_000,
    ),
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

export function saveConfig(
  config: FooterConfig,
  path = footerConfigPath(),
): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  } catch {
    // Config persistence is best-effort; the in-memory setting still applies.
  }
}

export function resolveFooterPath(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

export function historyFilePath(config: FooterConfig): string {
  return resolveFooterPath(
    config.historyPath,
    join(homedir(), ".pi", "agent", "pi-footer-history.jsonl"),
  );
}

function loadHistoryFile(path: string, max: number): RequestMetrics[] {
  try {
    const lines = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    const rows: RequestMetrics[] = [];
    for (const line of lines) {
      try {
        const row = JSON.parse(line) as Partial<RequestMetrics>;
        if (
          typeof row.index !== "number" ||
          typeof row.endedAt !== "number" ||
          typeof row.output !== "number"
        ) {
          continue;
        }
        rows.push({
          index: row.index,
          sessionId: row.sessionId,
          startedAt: row.startedAt ?? row.endedAt,
          endedAt: row.endedAt,
          durationMs: row.durationMs ?? 0,
          generationMs: row.generationMs ?? row.durationMs ?? 0,
          ttftMs: row.ttftMs ?? null,
          input: row.input ?? 0,
          output: row.output,
          cacheRead: row.cacheRead ?? 0,
          cacheWrite: row.cacheWrite ?? 0,
          cost: row.cost ?? 0,
          billed: row.billed ?? true,
          model: row.model ?? "?",
          provider: row.provider ?? "",
          thinking: row.thinking ?? "",
          tps: row.tps ?? null,
          chars: row.chars ?? 0,
          deltas: row.deltas ?? 0,
          gaps: Array.isArray(row.gaps) ? row.gaps : [],
          maxGapMs: row.maxGapMs ?? 0,
          stallCount: row.stallCount ?? 0,
          timeline: Array.isArray(row.timeline) ? row.timeline : [],
          stopReason: row.stopReason,
          error: row.error,
        });
      } catch {
        // Skip malformed lines.
      }
    }
    return rows.slice(-Math.max(1, max));
  } catch {
    return [];
  }
}

function appendHistoryFile(path: string, metrics: RequestMetrics): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${serializeMetrics(metrics)}\n`, "utf8");
  } catch {
    // History persistence is best-effort.
  }
}

function rewriteHistoryFile(
  path: string,
  history: readonly RequestMetrics[],
): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const payload = history.map((row) => serializeMetrics(row)).join("\n");
    writeFileSync(path, payload ? `${payload}\n` : "", "utf8");
  } catch {
    // History persistence is best-effort.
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

// ─── Model catalog (cached models.dev / models-store data) ───────────

interface CatalogEntry {
  cost?: ModelPrice;
  benchmark?: number;
}

const catalogCache = new Map<string, CatalogEntry>();
let catalogLoaded = false;

function normalizeModelPrice(raw: unknown): ModelPrice | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const price: ModelPrice = {};
  const pairs: Array<[keyof ModelPrice, string[]]> = [
    ["input", ["input"]],
    ["output", ["output"]],
    ["cacheRead", ["cacheRead", "cache_read"]],
    ["cacheWrite", ["cacheWrite", "cache_write"]],
  ];
  for (const [key, names] of pairs) {
    for (const name of names) {
      const value = obj[name];
      if (typeof value === "number" && Number.isFinite(value)) {
        price[key] = value;
        break;
      }
    }
  }
  return Object.keys(price).length > 0 ? price : undefined;
}

function normalizeBenchmark(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  for (const key of ["overallScore", "overall", "score", "best"]) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function walkCatalog(
  node: unknown,
  providerHint: string | undefined,
  entries: Map<string, CatalogEntry>,
): void {
  if (Array.isArray(node)) {
    for (const item of node) walkCatalog(item, providerHint, entries);
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id : undefined;
  const provider =
    typeof obj.provider === "string" ? obj.provider : providerHint;
  const cost = normalizeModelPrice(obj.cost);
  const benchmark = normalizeBenchmark(obj.benchmark);
  if (id && (cost || benchmark !== undefined)) {
    const entry: CatalogEntry = { cost, benchmark };
    if (provider) entries.set(`${provider}/${id}`, entry);
    if (!entries.has(id)) entries.set(id, entry);
  }
  for (const [key, value] of Object.entries(obj)) {
    if (key === "cost" || key === "benchmark") continue;
    if (!value || typeof value !== "object") continue;
    const nextHint =
      key === "models" || Array.isArray(value) ? provider : (provider ?? key);
    walkCatalog(value, nextHint, entries);
  }
}

function loadModelCatalog(): void {
  if (catalogLoaded) return;
  catalogLoaded = true;
  const paths = [
    join(homedir(), ".cache", "pi", "models-dev.json"),
    join(homedir(), ".cache", "pi", "models.dev.json"),
    join(homedir(), ".pi", "agent", "models-dev.json"),
    join(homedir(), ".pi", "agent", "models-store.json"),
  ];
  for (const path of paths) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      walkCatalog(parsed, undefined, catalogCache);
    } catch {
      // Optional cache; ignore missing or malformed files.
    }
  }
}

let catalogRefreshStarted = false;

async function refreshModelCatalog(): Promise<boolean> {
  if (catalogRefreshStarted) return false;
  catalogRefreshStarted = true;
  const path = join(homedir(), ".cache", "pi", "models-dev.json");
  try {
    const stats = statSync(path);
    if (Date.now() - stats.mtimeMs < 24 * 60 * 60 * 1000) return false;
  } catch {
    // Missing cache; fetch below.
  }
  try {
    const response = await fetch("https://models.dev/api.json", {
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return false;
    const text = await response.text();
    if (text.length < 100) return false;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
    catalogCache.clear();
    catalogLoaded = false;
    loadModelCatalog();
    return true;
  } catch {
    return false;
  }
}

function catalogLookup(
  provider: string | undefined,
  id: string | undefined,
): CatalogEntry | undefined {
  if (!id) return undefined;
  loadModelCatalog();
  if (provider) {
    const byProvider = catalogCache.get(`${provider}/${id}`);
    if (byProvider) return byProvider;
  }
  return catalogCache.get(id);
}

function resolveModelPrice(
  model: ExtensionContext["model"] | undefined,
): ModelPrice | undefined {
  const direct = normalizeModelPrice(model?.cost);
  if (direct) return direct;
  return catalogLookup(model?.provider, model?.id)?.cost;
}

function resolveBenchmark(
  model: ExtensionContext["model"] | undefined,
  config?: FooterConfig,
): number | undefined {
  const provider = model?.provider ?? "";
  const id = model?.id ?? "";
  if (config) {
    for (const key of [`${provider}/${id}`, id, modelLabel(model)]) {
      const value = config.benchmarks[key];
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
  }
  return catalogLookup(model?.provider, model?.id)?.benchmark;
}

// ─── Quota polling ───────────────────────────────────────────────────

interface QuotaStatus {
  provider: string;
  ok: boolean;
  percent: number | null;
  used?: number;
  limit?: number;
  remaining?: number;
  balance?: number;
  currency?: string;
  reset?: string;
  error?: string;
}

const PROVIDER_ENV_KEYS: Record<string, string> = {
  openrouter: "OPENROUTER_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
};

function readAuthFile(): Record<string, unknown> {
  try {
    return JSON.parse(
      readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8"),
    ) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function entryToken(entry: unknown): string | undefined {
  if (typeof entry === "string" && entry) return entry;
  if (entry && typeof entry === "object") {
    const obj = entry as Record<string, unknown>;
    for (const key of ["key", "access", "access_token", "token"]) {
      if (typeof obj[key] === "string" && obj[key]) return obj[key];
    }
  }
  return undefined;
}

function readAuthKeys(): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const [provider, envKey] of Object.entries(PROVIDER_ENV_KEYS)) {
    const value = process.env[envKey];
    if (value) keys[provider] = value;
  }
  const auth = readAuthFile();
  for (const [provider, entry] of Object.entries(auth)) {
    if (provider in PROVIDER_ENV_KEYS && !keys[provider]) {
      const token = entryToken(entry);
      if (token) keys[provider] = token;
    }
  }
  return keys;
}

async function fetchJsonWithHeaders(
  url: string,
  headers: Record<string, string>,
): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function fetchJson(url: string, key: string): Promise<unknown> {
  return fetchJsonWithHeaders(url, { Authorization: `Bearer ${key}` });
}

function findNumericField(
  node: unknown,
  names: string[],
  depth = 0,
): number | undefined {
  if (depth > 6 || !node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findNumericField(item, names, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const obj = node as Record<string, unknown>;
  for (const name of names) {
    const value = obj[name];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === "object") {
      const found = findNumericField(value, names, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

async function fetchOpenRouterQuota(key: string): Promise<QuotaStatus> {
  try {
    const json = (await fetchJson("https://openrouter.ai/api/v1/key", key)) as {
      data?: Record<string, unknown>;
    };
    const data = json.data ?? (json as Record<string, unknown>);
    const limit =
      typeof data.limit === "number" && data.limit > 0 ? data.limit : undefined;
    const used = typeof data.usage === "number" ? data.usage : 0;
    const remaining =
      typeof data.limit_remaining === "number"
        ? data.limit_remaining
        : limit !== undefined
          ? Math.max(0, limit - used)
          : undefined;
    const percent =
      limit !== undefined
        ? Math.min(100, Math.max(0, (used / limit) * 100))
        : null;
    return {
      provider: "openrouter",
      ok: true,
      percent,
      used,
      limit,
      remaining,
      reset:
        typeof data.limit_reset === "string" ? data.limit_reset : undefined,
    };
  } catch (error) {
    return {
      provider: "openrouter",
      ok: false,
      percent: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function fetchDeepSeekQuota(key: string): Promise<QuotaStatus> {
  try {
    const json = (await fetchJson(
      "https://api.deepseek.com/user/balance",
      key,
    )) as { balance_infos?: Array<Record<string, unknown>> };
    const info = json.balance_infos?.[0];
    const balance = info ? Number(info.total_balance) : Number.NaN;
    if (!Number.isFinite(balance)) {
      return {
        provider: "deepseek",
        ok: false,
        percent: null,
        error: "no balance",
      };
    }
    return {
      provider: "deepseek",
      ok: true,
      percent: null,
      balance,
      currency: typeof info?.currency === "string" ? info.currency : "USD",
    };
  } catch (error) {
    return {
      provider: "deepseek",
      ok: false,
      percent: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function extractChatGptAccountId(token: string): string | undefined {
  try {
    const payload = token.split(".")[1];
    if (!payload) return undefined;
    const decoded = JSON.parse(
      atob(payload.replaceAll("-", "+").replaceAll("_", "/")),
    ) as Record<string, unknown>;
    const claim = decoded["https://api.openai.com/auth"] as
      Record<string, unknown> | undefined;
    const accountId = claim?.chatgpt_account_id;
    return typeof accountId === "string" ? accountId : undefined;
  } catch {
    return undefined;
  }
}

async function fetchCodexQuota(token: string): Promise<QuotaStatus> {
  try {
    const accountId = extractChatGptAccountId(token);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (accountId) headers["chatgpt-account-id"] = accountId;
    const json = await fetchJsonWithHeaders(
      "https://chatgpt.com/backend-api/wham/usage",
      headers,
    );
    const raw = findNumericField(json, [
      "used_percent",
      "usedPercent",
      "percent",
      "utilization",
    ]);
    if (raw === undefined) {
      return {
        provider: "codex",
        ok: false,
        percent: null,
        error: "no usage data",
      };
    }
    const percent = Math.min(100, Math.max(0, raw <= 1 ? raw * 100 : raw));
    const resetSeconds = findNumericField(json, [
      "resets_in_seconds",
      "resetsInSeconds",
    ]);
    return {
      provider: "codex",
      ok: true,
      percent,
      reset:
        resetSeconds !== undefined
          ? fmtDuration(resetSeconds * 1000)
          : undefined,
    };
  } catch (error) {
    return {
      provider: "codex",
      ok: false,
      percent: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function fetchClaudeQuota(token: string): Promise<QuotaStatus> {
  try {
    const json = await fetchJsonWithHeaders(
      "https://api.anthropic.com/api/oauth/usage",
      {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
      },
    );
    const raw = findNumericField(json, [
      "utilization",
      "used_percent",
      "usedPercent",
      "percent",
    ]);
    if (raw === undefined) {
      return {
        provider: "claude",
        ok: false,
        percent: null,
        error: "no usage data",
      };
    }
    const percent = Math.min(100, Math.max(0, raw <= 1 ? raw * 100 : raw));
    return {
      provider: "claude",
      ok: true,
      percent,
      reset: undefined,
    };
  } catch (error) {
    return {
      provider: "claude",
      ok: false,
      percent: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ─── Telemetry tracking ──────────────────────────────────────────────

interface OutputSample {
  at: number;
  output: number;
}

interface StreamState {
  key: string;
  startAt: number;
  firstTokenAt?: number;
  lastDeltaAt: number;
  stallAlerted: boolean;
  lastTokenAt: number;
  output: number;
  chars: number;
  deltas: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  model: string;
  provider: string;
  thinking: string;
  gaps: RequestGap[];
  maxGapMs: number;
  timeline: RequestTimelineBucket[];
  lastTimelineAt: number;
  samples: OutputSample[];
}

function serializeMetrics(metrics: RequestMetrics): string {
  return JSON.stringify({
    ...metrics,
    timeline: metrics.timeline.slice(-50),
  });
}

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

function pushTimeline(stream: StreamState, chars: number, now: number): void {
  if (chars <= 0) return;
  const atMs = now - stream.startAt;
  const bucketStart =
    Math.floor(atMs / TIMELINE_BUCKET_MS) * TIMELINE_BUCKET_MS;
  if (stream.lastTimelineAt === bucketStart && stream.timeline.length > 0) {
    const bucket = stream.timeline[stream.timeline.length - 1];
    if (bucket) bucket.chars += chars;
    return;
  }
  stream.lastTimelineAt = bucketStart;
  stream.timeline.push({ atMs: bucketStart, chars });
  if (stream.timeline.length > 500) stream.timeline.shift();
}

function pushSample(stream: StreamState, now: number, windowMs: number): void {
  const last = stream.samples[stream.samples.length - 1];
  if (last && last.at === now && last.output === stream.output) return;
  stream.samples.push({ at: now, output: stream.output });
  const cutoff = now - Math.max(windowMs * 2, 2000);
  while (stream.samples.length > 2 && (stream.samples[0]?.at ?? now) < cutoff) {
    stream.samples.shift();
  }
  if (stream.samples.length > 2000) stream.samples.shift();
}

function streamLiveTps(
  stream: StreamState,
  now: number,
  config: FooterConfig,
): number | null {
  if (stream.output <= 0) return null;
  const windowMs = config.tpsWindowSec * 1000;
  const recent = stream.samples.filter((sample) => sample.at >= now - windowMs);
  const baseline = recent[0];
  if (!baseline) return null;
  const elapsedSec = (now - baseline.at) / 1000;
  const delta = stream.output - baseline.output;
  const tokens = delta > 0 ? delta : stream.output;
  return computeTps(tokens, elapsedSec, config.tpsMinElapsedSec, true);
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
  config: FooterConfig,
): string {
  const contextWindow = usage?.contextWindow ?? 0;
  const hasPercent = usage?.percent != null;
  const rawPct = hasPercent ? (usage?.percent ?? 0) : 0;
  const pct = Math.max(0, Math.min(100, Math.round(rawPct)));
  const used =
    typeof usage?.tokens === "number"
      ? usage.tokens
      : hasPercent && contextWindow > 0
        ? Math.round((rawPct / 100) * contextWindow)
        : 0;
  const pctColor =
    pct >= config.contextThresholds.error
      ? "error"
      : pct >= config.contextThresholds.warning
        ? "warning"
        : "success";
  return (
    theme.fg("muted", "[") +
    theme.fg("accent", fmtTokenCount(used)) +
    theme.fg("muted", `/${fmtTokenCount(contextWindow)} · `) +
    theme.fg(pctColor, `${pct}%`) +
    theme.fg("muted", "]")
  );
}

function renderContextBar(
  usage: { percent?: number | null } | undefined,
  theme: Theme,
  config: FooterConfig,
): string {
  const rawPercent = usage?.percent ?? 0;
  const bar = contextBar(rawPercent, 8);
  const pct = Math.max(0, Math.min(100, rawPercent));
  const color =
    pct >= config.contextThresholds.error
      ? "error"
      : pct >= config.contextThresholds.warning
        ? "warning"
        : "success";
  return theme.fg(color, bar);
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
  providerEnabled: boolean,
  thinking: string,
  theme: Theme,
  config: FooterConfig,
  context: string,
  bar: string,
): string {
  const parts: string[] = [];
  const label = modelLabel(
    model as { id?: string; name?: string; provider?: string },
  );
  if (config.segments.model) {
    if (providerEnabled && model?.provider) {
      parts.push(
        theme.fg("muted", `${model.provider}/`) + theme.fg("accent", label),
      );
    } else {
      parts.push(theme.fg("accent", label));
    }
  } else if (config.segments.provider && model?.provider) {
    parts.push(theme.fg("muted", model.provider));
  }
  if (config.segments.thinking && thinking) {
    parts.push(renderThinking(theme, thinking));
  }
  const head = parts.join(theme.fg("muted", " · "));
  const contextParts = [context, bar].filter(Boolean).join(" ");
  if (contextParts) return head ? `${head} ${contextParts}` : contextParts;
  return head;
}

function renderTokens(
  totals: SessionTotals,
  theme: Theme,
  config: FooterConfig,
): string {
  return (
    theme.fg(
      roleColor(config, "input", "accent"),
      `↑${fmtTokenCount(totals.input)}`,
    ) +
    theme.fg("muted", " ") +
    theme.fg(
      roleColor(config, "output", "success"),
      `↓${fmtTokenCount(totals.output)}`,
    )
  );
}

function renderCache(
  totals: SessionTotals,
  theme: Theme,
  config: FooterConfig,
): string {
  const rate = cacheHitRate(totals);
  const pieces = [
    theme.fg("muted", "cache ") +
      theme.fg(cacheColor(rate, config), `${Math.round(rate ?? 0)}%`),
  ];
  if (totals.cacheRead > 0 || totals.cacheWrite > 0) {
    pieces.push(
      theme.fg("success", `R${fmtTokenCount(totals.cacheRead)}`) +
        theme.fg("muted", " ") +
        theme.fg("warning", `W${fmtTokenCount(totals.cacheWrite)}`),
    );
  }
  return pieces.join(theme.fg("muted", " "));
}

function renderCacheSavings(
  totals: SessionTotals,
  model: ExtensionContext["model"] | undefined,
  theme: Theme,
): string {
  const saved = cacheSavings(totals, resolveModelPrice(model));
  return (
    theme.fg("muted", "saved ") +
    theme.fg(
      saved > 0 ? "success" : "dim",
      `$${saved.toFixed(saved >= 10 ? 2 : 3)}`,
    )
  );
}

function renderCost(
  totals: SessionTotals,
  theme: Theme,
  config: FooterConfig,
): string {
  return theme.fg(
    costColor(totals.cost, totals.billed, config),
    fmtCost(totals.cost, totals.billed) || "$0.000",
  );
}

function renderPrice(
  model: ExtensionContext["model"] | undefined,
  theme: Theme,
): string {
  const price = fmtPrice(resolveModelPrice(model));
  if (!price) {
    return theme.fg("muted", "price ") + theme.fg("dim", "unknown");
  }
  const [inputPrice = "", outputPrice = ""] = price.split("/");
  return (
    theme.fg("muted", "price ") +
    theme.fg("success", inputPrice) +
    theme.fg("muted", "/") +
    theme.fg("warning", outputPrice)
  );
}

function renderScore(
  model: ExtensionContext["model"] | undefined,
  theme: Theme,
  config: FooterConfig,
): string {
  const score = resolveBenchmark(model, config);
  if (score === undefined) return "";
  const color = score >= 80 ? "success" : score >= 60 ? "warning" : "error";
  return theme.fg("muted", "score ") + theme.fg(color, `${Math.round(score)}`);
}

function renderQuota(quotas: readonly QuotaStatus[], theme: Theme): string {
  if (quotas.length === 0) return "";
  const sep = theme.fg("muted", " · ");
  const parts = quotas.map((quota) => {
    if (!quota.ok) {
      return (
        theme.fg("muted", `${quota.provider} `) +
        theme.fg("error", "unavailable")
      );
    }
    if (quota.percent !== null) {
      const pct = Math.round(quota.percent);
      const color: StatColor =
        pct >= 85 ? "error" : pct >= 60 ? "warning" : "success";
      const remaining =
        quota.remaining !== undefined
          ? theme.fg("muted", ` ($${quota.remaining.toFixed(2)} left)`)
          : "";
      return (
        theme.fg("muted", `${quota.provider} `) +
        theme.fg(color, `${pct}%`) +
        theme.fg(color, ` ${contextBar(quota.percent, 4)}`) +
        remaining
      );
    }
    if (quota.balance !== undefined) {
      const symbol = quota.currency === "USD" || !quota.currency ? "$" : "";
      const color: StatColor = quota.balance > 0 ? "success" : "error";
      return (
        theme.fg("muted", `${quota.provider} `) +
        theme.fg(
          color,
          `${symbol}${quota.balance.toFixed(2)}${symbol ? "" : ` ${quota.currency ?? ""}`}`,
        )
      );
    }
    if (quota.used !== undefined) {
      return (
        theme.fg("muted", `${quota.provider} `) +
        theme.fg("accent", `$${quota.used.toFixed(2)} used`)
      );
    }
    return theme.fg("muted", quota.provider);
  });
  return theme.fg("muted", "quota ") + parts.join(sep);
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

function roundOr(value: number | null | undefined, fallback = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return `${Math.round(fallback)}`;
  }
  return `${Math.round(value)}`;
}

type StatColor = "success" | "warning" | "error" | "dim" | "accent" | "muted";

function roleColor(
  config: FooterConfig,
  role: ColorRole,
  fallback: StatColor,
): StatColor {
  return (config.colors[role] as StatColor | undefined) ?? fallback;
}

function tpsColor(
  tps: number | null | undefined,
  config: FooterConfig,
): StatColor {
  if (!tps || tps <= 0) return "dim";
  const tier = speedTier(tps, config.tpsThresholds);
  return tier === "fast"
    ? roleColor(config, "fast", "success")
    : tier === "medium"
      ? roleColor(config, "medium", "warning")
      : tier === "slow"
        ? roleColor(config, "slow", "error")
        : "dim";
}

function latencyColor(
  ms: number | null | undefined,
  config: FooterConfig,
): StatColor {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "dim";
  if (ms <= 1000) return roleColor(config, "latencyGood", "success");
  if (ms <= 3000) return roleColor(config, "latencyWarn", "warning");
  return roleColor(config, "latencyBad", "error");
}

function durationColor(
  ms: number | null | undefined,
  config: FooterConfig,
): StatColor {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "dim";
  if (ms <= 3000) return roleColor(config, "durationGood", "success");
  if (ms <= 15_000) return roleColor(config, "durationWarn", "warning");
  return roleColor(config, "durationBad", "error");
}

function cacheColor(
  rate: number | null | undefined,
  config: FooterConfig,
): StatColor {
  if (rate === null || rate === undefined || !Number.isFinite(rate))
    return "dim";
  if (rate >= 70) return roleColor(config, "cacheGood", "success");
  if (rate >= 30) return roleColor(config, "cacheWarn", "warning");
  if (rate > 0) return roleColor(config, "cacheBad", "error");
  return "dim";
}

function costColor(
  cost: number,
  billed: boolean,
  config?: FooterConfig,
): StatColor {
  if (!Number.isFinite(cost) || cost <= 0) return "dim";
  if (config && config.budgetLimitUsd > 0 && cost >= config.budgetLimitUsd) {
    return roleColor(config, "costOverBudget", "error");
  }
  if (!config) return billed ? "accent" : "warning";
  return billed
    ? roleColor(config, "costBilled", "accent")
    : roleColor(config, "costEstimate", "warning");
}

function renderTps(
  tps: number | null,
  theme: Theme,
  config: FooterConfig,
): string {
  const value = tps ?? 0;
  return (
    theme.fg(tpsColor(value, config), `${value}`) + theme.fg("muted", " t/s")
  );
}

function renderLastRequest(
  request: RequestMetrics | null,
  theme: Theme,
  config: FooterConfig,
): string {
  const sep = theme.fg("muted", " · ");
  if (!request) {
    return (
      theme.fg("muted", "last ") +
      theme.fg("dim", "0 out") +
      sep +
      theme.fg("dim", "$0.000") +
      sep +
      theme.fg("dim", "no stalls")
    );
  }
  const costText = fmtCost(request.cost, request.billed) || "$0.000";
  const errorText =
    request.error ??
    (request.stopReason === "error" || request.stopReason === "aborted"
      ? request.stopReason
      : undefined);
  const statusText = errorText
    ? `error${errorText === "error" || errorText === "aborted" ? "" : `: ${errorText}`}`
    : request.stallCount > 0
      ? `${request.stallCount} stall${request.stallCount === 1 ? "" : "s"} (${fmtDuration(request.maxGapMs)})`
      : "no stalls";
  return (
    theme.fg("muted", "last ") +
    theme.fg(
      roleColor(config, "output", "accent"),
      `${fmtTokenCount(request.output)} out`,
    ) +
    sep +
    theme.fg(costColor(request.cost, request.billed, config), costText) +
    sep +
    theme.fg(
      errorText
        ? "error"
        : request.stallCount > 0
          ? roleColor(config, "stall", "error")
          : roleColor(config, "stallNone", "success"),
      statusText,
    )
  );
}

interface ModelBreakdownRow {
  key: string;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

function computeModelBreakdown(
  entries: readonly unknown[],
): ModelBreakdownRow[] {
  const rows = new Map<string, ModelBreakdownRow>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as {
      type?: string;
      message?: {
        role?: string;
        provider?: string;
        model?: string;
        usage?: UsageLike;
      };
      provider?: string;
      model?: string;
      usage?: UsageLike;
    };
    let provider: string | undefined;
    let model: string | undefined;
    let usage: UsageLike | undefined;
    if (entry.type === "usage" && entry.usage) {
      provider = entry.provider;
      model = entry.model;
      usage = entry.usage;
    } else if (
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      entry.message.usage
    ) {
      provider = entry.message.provider;
      model = entry.message.model;
      usage = entry.message.usage;
    }
    if (!usage) continue;
    const key = `${provider ?? "?"}/${model ?? "?"}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        requests: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
      };
      rows.set(key, row);
    }
    row.requests += 1;
    row.input += usage.input ?? 0;
    row.output += usage.output ?? 0;
    row.cacheRead += usage.cacheRead ?? 0;
    row.cacheWrite += usage.cacheWrite ?? 0;
    row.cost += usage.cost?.total ?? 0;
  }
  return [...rows.values()].sort(
    (a, b) => b.input + b.output - (a.input + a.output),
  );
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

  // Telemetry state.
  const activeStreams = new Map<string, StreamState>();
  const history: RequestMetrics[] = [];
  let lastRequest: RequestMetrics | null = null;
  let turnRequestStart = 0;
  let nextRequestIndex = 1;
  let tpsTicker: ReturnType<typeof setInterval> | null = null;
  let liveTps: number | null = null;
  let liveTtftMs: number | null = null;
  let liveElapsedMs: number | null = null;
  let smoothedLiveTps: number | null = null;
  let quotas: QuotaStatus[] = [];
  let quotaTimer: ReturnType<typeof setInterval> | null = null;
  let quotaPending = false;
  let alertedContext: "none" | "warning" | "error" = "none";
  let alertedBudget = false;
  let currentSessionId = "";
  let sessionStartIndex = 0;
  let latestCtx: ExtensionContext | null = null;
  const toolStartTimes = new Map<string, number>();
  const toolTimings: Array<{ tool: string; durationMs: number; at: number }> =
    [];

  const clearGitTimer = () => {
    if (gitTimer) {
      clearInterval(gitTimer);
      gitTimer = null;
    }
  };

  const clearQuotaTimer = () => {
    if (quotaTimer) {
      clearInterval(quotaTimer);
      quotaTimer = null;
    }
  };

  const refreshQuotas = async () => {
    if (quotaPending) return;
    quotaPending = true;
    try {
      const keys = readAuthKeys();
      const auth = readAuthFile();
      const tasks: Promise<QuotaStatus>[] = [];
      if (keys.openrouter) tasks.push(fetchOpenRouterQuota(keys.openrouter));
      if (keys.deepseek) tasks.push(fetchDeepSeekQuota(keys.deepseek));
      const codexToken = entryToken(auth["openai-codex"]);
      if (codexToken) tasks.push(fetchCodexQuota(codexToken));
      const claudeEntry = auth.anthropic;
      const claudeType =
        claudeEntry && typeof claudeEntry === "object"
          ? (claudeEntry as { type?: unknown }).type
          : undefined;
      const claudeToken =
        claudeType !== "api_key" ? entryToken(claudeEntry) : undefined;
      if (claudeToken) tasks.push(fetchClaudeQuota(claudeToken));
      quotas = tasks.length > 0 ? await Promise.all(tasks) : [];
    } finally {
      quotaPending = false;
      requestRender?.();
    }
  };

  const stopTpsTicker = () => {
    if (tpsTicker) {
      clearInterval(tpsTicker);
      tpsTicker = null;
    }
  };

  const startTpsTicker = () => {
    if (!tpsTicker) {
      tpsTicker = setInterval(recomputeLive, config.tpsUpdateMs);
    }
  };

  const recomputeLive = () => {
    if (activeStreams.size === 0) return;
    const now = Date.now();
    const windowMs = config.tpsWindowSec * 1000;

    let sumTps = 0;
    let anyTps = false;
    let earliestStart = Infinity;
    let ttft: number | null = null;

    for (const stream of activeStreams.values()) {
      pushSample(stream, now, windowMs);
      const tps = streamLiveTps(stream, now, config);
      if (tps !== null) {
        sumTps += tps;
        anyTps = true;
      }
      if (stream.startAt < earliestStart) earliestStart = stream.startAt;
      if (stream.firstTokenAt !== undefined && ttft === null) {
        ttft = stream.firstTokenAt - stream.startAt;
      }
      if (
        stream.firstTokenAt !== undefined &&
        !stream.stallAlerted &&
        now - stream.lastDeltaAt >= config.stallAlertMs
      ) {
        stream.stallAlerted = true;
        latestCtx?.ui.notify(
          `pi-footer: stream stalled ${fmtDuration(now - stream.lastDeltaAt)}`,
          "warning",
        );
      }
    }

    if (anyTps) {
      smoothedLiveTps = config.tpsSmoothing
        ? exponentialAverage(smoothedLiveTps, sumTps, config.tpsEmaAlpha)
        : sumTps;
      liveTps = Math.round(smoothedLiveTps);
    } else {
      smoothedLiveTps = null;
      liveTps = null;
    }
    liveTtftMs = ttft;
    liveElapsedMs = earliestStart === Infinity ? null : now - earliestStart;
    requestRender?.();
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

  const getSessionHistory = (): RequestMetrics[] =>
    history.filter((row, index) =>
      row.sessionId
        ? row.sessionId === currentSessionId
        : index >= sessionStartIndex,
    );

  const refreshGit = async (cwd: string) => {
    if (!cwd) return;
    const next = await readGitStatus(cwd);
    if (JSON.stringify(next) !== JSON.stringify(gitStatus)) {
      gitStatus = next;
      requestRender?.();
    }
  };

  const newStream = (
    key: string,
    message: AssistantMessage | undefined,
    ctx: ExtensionContext,
    now: number,
  ): StreamState => {
    const usage = message?.usage;
    return {
      key,
      startAt: now,
      lastDeltaAt: now,
      stallAlerted: false,
      lastTokenAt: now,
      output: usage?.output ?? 0,
      chars: 0,
      deltas: 0,
      input: usage?.input ?? 0,
      cacheRead: usage?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? 0,
      model: message?.model ?? ctx.model?.id ?? "?",
      provider: message?.provider ?? ctx.model?.provider ?? "",
      thinking: message?.thinkingLevel ?? pi.getThinkingLevel?.() ?? "",
      gaps: [],
      maxGapMs: 0,
      timeline: [],
      lastTimelineAt: -1,
      samples: [{ at: now, output: usage?.output ?? 0 }],
    };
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
            const sep = theme.fg("muted", config.separator);
            const innerWidth = Math.max(0, width - 2 * PAD);
            const now = Date.now();
            const active = activeStreams.size > 0;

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

            const sessionName = ctx.sessionManager.getSessionName();
            const rawCwd = config.fullPath
              ? ctx.cwd
              : formatCwd(ctx.cwd, process.env.HOME || homedir());
            const cwd = config.segments.cwd
              ? theme.fg(
                  "accent",
                  rawCwd + (sessionName ? ` • ${sessionName}` : ""),
                )
              : sessionName
                ? theme.fg("muted", `• ${sessionName}`)
                : "";
            const location = cwd + (config.segments.git ? branchSeg : "");

            const contextUsage = ctx.getContextUsage();
            const context = config.segments.context
              ? renderContext(contextUsage, theme, config)
              : "";
            const bar = config.segments.contextBar
              ? renderContextBar(contextUsage, theme, config)
              : "";
            const model = renderModel(
              ctx.model,
              config.segments.provider,
              pi.getThinkingLevel?.() ?? "",
              theme,
              config,
              context,
              bar,
            );

            const left = [
              config.segments.statuses ? modePart : "",
              location,
              config.segments.git ? markersSeg : "",
              model,
            ]
              .filter(Boolean)
              .join(sep);

            const lastTps = lastRequest?.tps ?? 0;
            const currentTps = active
              ? (liveTps ?? lastRequest?.tps ?? 0)
              : lastTps;
            const currentTtft = active
              ? (liveTtftMs ?? lastRequest?.ttftMs ?? 0)
              : (lastRequest?.ttftMs ?? 0);
            const currentElapsed = active
              ? (liveElapsedMs ?? lastRequest?.durationMs ?? 0)
              : (lastRequest?.durationMs ?? 0);
            const scopeHistory =
              config.statsScope === "session" ? getSessionHistory() : history;
            const stats = computeTelemetryStats(
              scopeHistory,
              now,
              config.statsWindowSec * 1000,
              config.sparklinePoints,
            );

            const statPart = (
              label: string,
              value: number | null,
              fallback: number,
            ): string =>
              theme.fg("muted", label) +
              theme.fg(
                tpsColor(value ?? fallback, config),
                roundOr(value, fallback),
              );
            const statsParts = config.segments.tpsStats
              ? [
                  statPart("avg ", stats.windowAvg, lastTps),
                  statPart("μ ", stats.mean, lastTps),
                  statPart("p95 ", stats.p95, lastTps),
                ].join(theme.fg("muted", " · "))
              : "";

            const rightParts: string[] = [];
            if (config.segments.tokens) {
              rightParts.push(renderTokens(totals, theme, config));
            }
            if (config.segments.cache) {
              rightParts.push(renderCache(totals, theme, config));
            }
            if (config.segments.cacheSavings) {
              rightParts.push(renderCacheSavings(totals, ctx.model, theme));
            }
            if (config.segments.cost) {
              rightParts.push(renderCost(totals, theme, config));
            }
            if (config.segments.price) {
              rightParts.push(renderPrice(ctx.model, theme));
            }
            if (config.segments.score) {
              rightParts.push(renderScore(ctx.model, theme, config));
            }
            if (config.segments.quota) {
              rightParts.push(renderQuota(quotas, theme));
            }
            if (config.segments.tps) {
              rightParts.push(renderTps(currentTps, theme, config));
            }
            if (config.segments.ttft) {
              rightParts.push(
                theme.fg("muted", "ttft ") +
                  theme.fg(
                    latencyColor(currentTtft, config),
                    fmtDuration(currentTtft),
                  ),
              );
            }
            if (statsParts) rightParts.push(statsParts);
            if (config.segments.sparkline) {
              rightParts.push(
                theme.fg(tpsColor(currentTps, config), stats.sparkline || "▄"),
              );
            }
            if (config.segments.elapsed) {
              rightParts.push(
                theme.fg("muted", "elapsed ") +
                  theme.fg(
                    active ? "accent" : durationColor(currentElapsed, config),
                    fmtDuration(currentElapsed),
                  ),
              );
            }
            if (config.segments.lastRequest) {
              rightParts.push(renderLastRequest(lastRequest, theme, config));
            }
            if (otherPart) rightParts.push(otherPart);
            if (config.segments.clock) {
              rightParts.push(renderClock(new Date(now), theme));
            }

            const right = rightParts.filter(Boolean).join(sep);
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

  const showDetails = async (
    ctx: ExtensionContext,
    title: string,
    lines: string[],
  ): Promise<void> => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify([title, ...lines].join("\n"), "info");
      return;
    }
    await ctx.ui.custom<void>(
      (tui, theme, keybindings, done) => {
        let offset = 0;
        const maxVisible = 18;
        const maxOffset = () => Math.max(0, lines.length - maxVisible);
        return {
          render(width: number): string[] {
            offset = Math.max(0, Math.min(offset, maxOffset()));
            const visible = lines.slice(offset, offset + maxVisible);
            const footer =
              lines.length > maxVisible
                ? `Lines ${offset + 1}-${Math.min(lines.length, offset + maxVisible)} of ${lines.length} · ↑/↓ scroll · any other key closes`
                : "Press any key to close";
            const rows = [
              theme.fg("accent", title),
              ...visible,
              theme.fg("dim", footer),
            ];
            return rows.map((row) => truncateToWidth(row, width));
          },
          invalidate() {},
          handleInput(data: string) {
            if (keybindings.matches(data, "tui.select.up")) {
              offset = Math.max(0, offset - 1);
              tui.requestRender();
              return;
            }
            if (keybindings.matches(data, "tui.select.down")) {
              offset = Math.min(maxOffset(), offset + 1);
              tui.requestRender();
              return;
            }
            if (data === "\x1b[5~" || data === "\x1b[6~") {
              offset = Math.max(
                0,
                Math.min(
                  maxOffset(),
                  offset + (data === "\x1b[5~" ? -maxVisible : maxVisible),
                ),
              );
              tui.requestRender();
              return;
            }
            done(undefined);
          },
        };
      },
      {
        overlay: true,
        overlayOptions: {
          anchor: "center",
          width: "80%",
          maxHeight: "80%",
          margin: 2,
        },
      },
    );
  };

  const isErrorRequest = (request: RequestMetrics): boolean =>
    Boolean(request.error) ||
    request.stopReason === "error" ||
    request.stopReason === "aborted";

  const statsLines = (ctx: ExtensionContext, trace: boolean): string[] => {
    const totals = getTotals(ctx);
    const now = Date.now();
    const sessionHistory = getSessionHistory();
    const allStats = computeTelemetryStats(
      history,
      now,
      config.statsWindowSec * 1000,
      config.sparklinePoints,
    );
    const sessionStats = computeTelemetryStats(
      sessionHistory,
      now,
      config.statsWindowSec * 1000,
      config.sparklinePoints,
    );
    const usage = ctx.getContextUsage();
    const lines: string[] = [];
    const active = activeStreams.size > 0;
    const lastTps = lastRequest?.tps ?? 0;
    const currentTps = active ? (liveTps ?? lastRequest?.tps ?? 0) : lastTps;
    const currentTtft = active
      ? (liveTtftMs ?? lastRequest?.ttftMs ?? 0)
      : (lastRequest?.ttftMs ?? 0);
    const currentElapsed = active
      ? (liveElapsedMs ?? lastRequest?.durationMs ?? 0)
      : (lastRequest?.durationMs ?? 0);
    lines.push(
      `TPS: ${currentTps} t/s${active ? " (live)" : ""} · TTFT: ${fmtDuration(currentTtft)} · elapsed: ${fmtDuration(currentElapsed)}`,
    );
    lines.push(
      `This session: ${sessionStats.count} requests · avg(${config.statsWindowSec}s) ${roundOr(sessionStats.windowAvg, lastTps)} · mean ${roundOr(sessionStats.mean, lastTps)} · p95 ${roundOr(sessionStats.p95, lastTps)} · ${sessionStats.sparkline || "▄"}`,
    );
    lines.push(
      `All-time: ${allStats.count} requests · avg(${config.statsWindowSec}s) ${roundOr(allStats.windowAvg, lastTps)} · mean ${roundOr(allStats.mean, lastTps)} · p95 ${roundOr(allStats.p95, lastTps)} · ${allStats.sparkline || "▄"}`,
    );
    const errors = history.filter(isErrorRequest).length;
    const sessionErrors = sessionHistory.filter(isErrorRequest).length;
    lines.push(
      `Errors: ${sessionErrors}/${sessionHistory.length} this session · ${errors}/${history.length} all-time${lastRequest?.error ? ` · last: ${lastRequest.error}` : ""}`,
    );
    lines.push(
      `Context: ${fmtTokenCount(usage?.tokens ?? 0)}/${fmtTokenCount(usage?.contextWindow ?? 0)} (${Math.round(usage?.percent ?? 0)}%)`,
    );
    const saved = cacheSavings(totals, resolveModelPrice(ctx.model));
    lines.push(
      `Session usage: ↑${fmtTokenCount(totals.input)} ↓${fmtTokenCount(totals.output)} · cache ${Math.round(cacheHitRate(totals) ?? 0)}% · saved $${saved.toFixed(saved >= 10 ? 2 : 3)} · cost ${fmtCost(totals.cost, totals.billed) || "$0.000"}`,
    );
    if (lastRequest) {
      lines.push(
        `Last request: #${lastRequest.index} · ${lastRequest.provider}/${lastRequest.model} · thinking ${lastRequest.thinking || "off"} · ${fmtTokenCount(lastRequest.output)} out · ${fmtDuration(lastRequest.generationMs)} generation · ${fmtCost(lastRequest.cost, lastRequest.billed) || "$0.000"} · ${lastRequest.stallCount} stall(s)${isErrorRequest(lastRequest) ? ` · ${lastRequest.stopReason ?? "error"}${lastRequest.error ? `: ${lastRequest.error}` : ""}` : ""}`,
      );
    }
    if (toolTimings.length > 0) {
      lines.push("");
      lines.push("Slowest tools:");
      for (const tool of [...toolTimings]
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 5)) {
        lines.push(`  ${tool.tool} · ${fmtDuration(tool.durationMs)}`);
      }
    }
    const groups = new Map<string, RequestMetrics[]>();
    for (const request of history) {
      const key = `${request.provider}/${request.model}`;
      const bucket = groups.get(key);
      if (bucket) bucket.push(request);
      else groups.set(key, [request]);
    }
    if (groups.size > 0) {
      lines.push("");
      lines.push("TPS by model (all-time):");
      for (const [key, requests] of [...groups.entries()].sort(
        (a, b) => b[1].length - a[1].length,
      )) {
        const groupStats = computeTelemetryStats(
          requests,
          now,
          config.statsWindowSec * 1000,
          config.sparklinePoints,
        );
        lines.push(
          `  ${key} · ${requests.length} req · avg ${roundOr(groupStats.windowAvg, 0)} · mean ${roundOr(groupStats.mean, 0)} · p95 ${roundOr(groupStats.p95, 0)} · last ${requests[requests.length - 1]?.tps ?? 0} t/s`,
        );
      }
    }
    if (trace) {
      if (lastRequest) {
        lines.push("");
        lines.push(...renderWaterfall(lastRequest, 48));
      } else {
        lines.push("No request trace yet.");
      }
    } else if (history.length > 0) {
      lines.push("");
      lines.push(`Recent requests (${history.length} total):`);
      for (const request of history.slice(-100)) {
        lines.push(
          `  #${request.index} ${request.provider}/${request.model} · ${request.tps ?? 0} t/s · ttft ${fmtDuration(request.ttftMs ?? request.durationMs)} · ${fmtTokenCount(request.output)} out · ${fmtDuration(request.durationMs)} · ${fmtCost(request.cost, request.billed) || "$0.000"}${request.stallCount > 0 ? ` · ${request.stallCount} stall(s)` : ""}${isErrorRequest(request) ? ` · ERROR ${request.stopReason ?? ""}${request.error ? `: ${request.error}` : ""}` : ""}`,
        );
      }
    }
    return lines;
  };

  const usageLines = (ctx: ExtensionContext): string[] => {
    const totals = getTotals(ctx);
    const usage = ctx.getContextUsage();
    const rate = cacheHitRate(totals);
    const price = resolveModelPrice(ctx.model);
    const saved = cacheSavings(totals, price);
    const benchmark = resolveBenchmark(ctx.model, config);
    const sessionHistory = getSessionHistory();
    const lines = [
      `Model: ${ctx.model ? `${ctx.model.provider}/${modelLabel(ctx.model)}` : "unknown"} · thinking ${pi.getThinkingLevel?.() ?? "off"}${benchmark === undefined ? "" : ` · score ${Math.round(benchmark)}`}`,
      `Price: ${fmtPrice(price) || "unknown"} (USD per 1M input/output tokens)`,
      `Context: ${fmtTokenCount(usage?.tokens ?? 0)}/${fmtTokenCount(usage?.contextWindow ?? 0)} (${Math.round(usage?.percent ?? 0)}%)`,
      `Tokens: ↑${fmtTokenCount(totals.input)} ↓${fmtTokenCount(totals.output)} · cache read ${fmtTokenCount(totals.cacheRead)} · cache write ${fmtTokenCount(totals.cacheWrite)} · hit ${Math.round(rate ?? 0)}%`,
      `Cache savings: $${saved.toFixed(saved >= 10 ? 2 : 3)}`,
      `Cost: ${fmtCost(totals.cost, totals.billed) || "$0.000"}${totals.billed ? " (provider billed/zero)" : " (~ includes catalog estimates)"}`,
      `Requests tracked: ${history.length}`,
    ];
    if (quotas.length > 0) {
      lines.push("");
      lines.push("Quota:");
      for (const quota of quotas) {
        if (!quota.ok) {
          lines.push(
            `  ${quota.provider}: unavailable (${quota.error ?? "error"})`,
          );
        } else if (quota.percent !== null) {
          lines.push(
            `  ${quota.provider}: ${Math.round(quota.percent)}% used${quota.used !== undefined ? ` · $${quota.used.toFixed(2)} used` : ""}${quota.limit !== undefined ? ` · limit $${quota.limit.toFixed(2)}` : ""}${quota.remaining !== undefined ? ` · $${quota.remaining.toFixed(2)} left` : ""}${quota.reset ? ` · reset ${quota.reset}` : ""}`,
          );
        } else if (quota.balance !== undefined) {
          lines.push(
            `  ${quota.provider}: ${quota.currency === "USD" || !quota.currency ? "$" : ""}${quota.balance.toFixed(2)} ${quota.currency ?? ""}`,
          );
        } else if (quota.used !== undefined) {
          lines.push(`  ${quota.provider}: $${quota.used.toFixed(2)} used`);
        }
      }
    }
    const breakdown = computeModelBreakdown(ctx.sessionManager.getEntries());
    if (breakdown.length > 0) {
      lines.push("");
      lines.push("By model:");
      for (const row of breakdown) {
        lines.push(
          `  ${row.key} · ${row.requests} req · ↑${fmtTokenCount(row.input)} ↓${fmtTokenCount(row.output)} · cache R${fmtTokenCount(row.cacheRead)} W${fmtTokenCount(row.cacheWrite)} · ${fmtCost(row.cost, true) || "$0.000"}`,
        );
      }
    }
    lines.push("");
    const now = Date.now();
    const allStats = computeTelemetryStats(
      history,
      now,
      config.statsWindowSec * 1000,
      config.sparklinePoints,
    );
    const sessionStats = computeTelemetryStats(
      sessionHistory,
      now,
      config.statsWindowSec * 1000,
      config.sparklinePoints,
    );
    lines.push(
      `TPS stats: session ${sessionStats.count} tracked · ${sessionStats.sparkline || "▄"} · all-time ${allStats.count} tracked · ${allStats.sparkline || "▄"} · current ${liveTps ?? lastRequest?.tps ?? 0} t/s`,
    );
    return lines;
  };

  // ── Event handlers ─────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    currentCwd = ctx.cwd;
    latestCtx = ctx;
    currentSessionId = ctx.sessionManager.getSessionId();
    config = loadConfig();
    invalidateTotals();
    gitStatus = null;
    history.length = 0;
    if (config.persistHistory) {
      history.push(
        ...loadHistoryFile(historyFilePath(config), config.maxHistory),
      );
    }
    sessionStartIndex = history.length;
    lastRequest = history[history.length - 1] ?? null;
    turnRequestStart = history.length;
    nextRequestIndex = lastRequest ? lastRequest.index + 1 : 1;
    liveTps = lastRequest?.tps ?? null;
    liveTtftMs = lastRequest?.ttftMs ?? null;
    liveElapsedMs = lastRequest?.durationMs ?? null;
    smoothedLiveTps = null;
    quotas = [];
    alertedContext = "none";
    alertedBudget = false;
    activeStreams.clear();
    toolStartTimes.clear();
    toolTimings.length = 0;
    stopTpsTicker();
    void refreshGit(currentCwd);
    void refreshModelCatalog().then((updated: boolean) => {
      if (updated) requestRender?.();
    });

    clearGitTimer();
    gitTimer = setInterval(() => {
      if (currentCwd) void refreshGit(currentCwd);
      requestRender?.();
    }, GIT_POLL_MS);

    clearQuotaTimer();
    if (config.segments.quota) {
      void refreshQuotas();
      quotaTimer = setInterval(() => {
        void refreshQuotas();
      }, config.quotaPollMs);
    }

    if (enabled) installFooter(ctx);
  });

  pi.on("session_tree", (_event, _ctx) => {
    invalidateTotals();
    requestRender?.();
  });

  pi.on("agent_start", () => {
    turnRequestStart = history.length;
  });

  pi.on("message_start", (event, ctx) => {
    latestCtx = ctx;
    if (event.message.role !== "assistant") return;
    const now = Date.now();
    const key = messageKey(event.message);
    if (activeStreams.size === 0) {
      liveTps = null;
      liveTtftMs = null;
      liveElapsedMs = 0;
      smoothedLiveTps = null;
    }
    activeStreams.set(key, newStream(key, event.message, ctx, now));
    startTpsTicker();
    requestRender?.();
  });

  pi.on("message_update", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    const now = Date.now();
    const key = messageKey(event.message);
    let stream = activeStreams.get(key);
    if (!stream) {
      stream = newStream(key, event.message, ctx, now);
      activeStreams.set(key, stream);
      startTpsTicker();
    }
    const length = deltaLength(event.assistantMessageEvent);
    if (length > 0) {
      stream.chars += length;
      stream.deltas += 1;
      pushTimeline(stream, length, now);
      if (stream.firstTokenAt === undefined) {
        stream.firstTokenAt = now;
      } else {
        const gapMs = now - stream.lastDeltaAt;
        if (gapMs >= config.stallThresholdMs) {
          stream.gaps.push({
            atMs: Math.max(0, now - stream.startAt),
            ms: gapMs,
          });
          if (gapMs > stream.maxGapMs) stream.maxGapMs = gapMs;
        }
      }
      stream.lastDeltaAt = now;
      stream.lastTokenAt = now;
      stream.stallAlerted = false;
    }
    const providerOutput = partialOutput(
      event.assistantMessageEvent,
      event.message,
    );
    if (providerOutput > stream.output) {
      stream.output = providerOutput;
      if (stream.firstTokenAt === undefined && providerOutput > 0) {
        stream.firstTokenAt = now;
      }
    }
    const estimate = Math.min(MAX_OUTPUT_ESTIMATE_FROM_CHARS, stream.chars / 4);
    if (estimate > stream.output) {
      stream.output = estimate;
      if (stream.firstTokenAt === undefined && estimate > 0) {
        stream.firstTokenAt = now;
      }
    }
  });

  pi.on("message_end", (event, ctx) => {
    latestCtx = ctx;
    if (event.message.role !== "assistant") return;
    const now = Date.now();
    const key = messageKey(event.message);
    const message = event.message as AssistantMessage;
    const stream = activeStreams.get(key);
    const usage = message.usage;

    const startedAt = stream?.startAt ?? message.timestamp ?? now;
    const firstTokenAt = stream?.firstTokenAt;
    // Prefer the provider's authoritative output count; fall back to our
    // chars/4 estimate only when the provider did not report any output.
    const providerOutput = usage?.output;
    const output =
      providerOutput !== undefined && providerOutput > 0
        ? providerOutput
        : Math.max(stream?.output ?? 0, stream ? stream.chars / 4 : 0);
    const durationMs = Math.max(0, now - startedAt);
    const generationMs =
      firstTokenAt !== undefined ? Math.max(0, now - firstTokenAt) : durationMs;
    const ttftMs =
      firstTokenAt !== undefined ? Math.max(0, firstTokenAt - startedAt) : null;
    const tps = computeTps(
      output,
      generationMs / 1000,
      config.finalMinElapsedSec,
      true,
    );
    const cost = usage?.cost?.total ?? 0;
    const billed = cost === 0 || Boolean(usage?.cost?.totalFromProvider);
    const metrics: RequestMetrics = {
      index: nextRequestIndex++,
      sessionId: ctx.sessionManager.getSessionId(),
      startedAt,
      endedAt: now,
      durationMs,
      generationMs,
      ttftMs,
      input: usage?.input ?? stream?.input ?? 0,
      output,
      cacheRead: usage?.cacheRead ?? stream?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? stream?.cacheWrite ?? 0,
      cost,
      billed,
      model: message.model ?? stream?.model ?? ctx.model?.id ?? "?",
      provider:
        message.provider ?? stream?.provider ?? ctx.model?.provider ?? "",
      thinking:
        message.thinkingLevel ??
        stream?.thinking ??
        pi.getThinkingLevel?.() ??
        "",
      tps,
      chars: stream?.chars ?? 0,
      deltas: stream?.deltas ?? 0,
      gaps: stream?.gaps ?? [],
      maxGapMs: stream?.maxGapMs ?? 0,
      stallCount: stream?.gaps.length ?? 0,
      timeline: stream?.timeline ?? [],
      stopReason: message.stopReason,
      error: message.errorMessage,
    };

    activeStreams.delete(key);
    history.push(metrics);
    let trimmed = false;
    if (history.length > config.maxHistory) {
      history.splice(0, history.length - config.maxHistory);
      trimmed = true;
    }
    if (config.persistHistory) {
      const path = historyFilePath(config);
      if (trimmed) rewriteHistoryFile(path, history);
      else appendHistoryFile(path, metrics);
    }
    lastRequest = metrics;
    liveTps = metrics.tps;
    liveTtftMs = metrics.ttftMs;
    liveElapsedMs = metrics.durationMs;
    smoothedLiveTps = null;
    if (activeStreams.size === 0) stopTpsTicker();
    invalidateTotals();
    requestRender?.();
  });

  pi.on("agent_end", (_event, ctx) => {
    latestCtx = ctx;
    stopTpsTicker();
    activeStreams.clear();
    invalidateTotals();
    if (liveTps === null && lastRequest) liveTps = lastRequest.tps;
    if (liveTtftMs === null && lastRequest) liveTtftMs = lastRequest.ttftMs;
    if (liveElapsedMs === null && lastRequest) {
      liveElapsedMs = lastRequest.durationMs;
    }
    if (config.notifyOnTurn) {
      const turnRequests = history.slice(turnRequestStart);
      if (turnRequests.length > 0) {
        const input = turnRequests.reduce((sum, r) => sum + r.input, 0);
        const output = turnRequests.reduce((sum, r) => sum + r.output, 0);
        const cost = turnRequests.reduce((sum, r) => sum + r.cost, 0);
        const billed = turnRequests.every((r) => r.billed);
        const elapsed = turnRequests.reduce((sum, r) => sum + r.durationMs, 0);
        const generation = turnRequests.reduce(
          (sum, r) => sum + r.generationMs,
          0,
        );
        const ttft = turnRequests[0]?.ttftMs ?? null;
        const tps = computeTps(
          output,
          generation / 1000,
          config.finalMinElapsedSec,
          true,
        );
        const last = turnRequests[turnRequests.length - 1];
        const stalls = turnRequests.reduce((sum, r) => sum + r.stallCount, 0);
        const lastModel = last
          ? modelLabel({ id: last.model, provider: last.provider })
          : "";
        const theme = ctx.ui.theme;
        const sep = theme.fg("muted", " · ");
        const stallText = stalls > 0 ? `${stalls} stall(s)` : "no stalls";
        const notifyParts = [
          theme.fg(
            roleColor(config, "input", "accent"),
            `↑${fmtTokenCount(input)}`,
          ),
          theme.fg(
            roleColor(config, "output", "success"),
            `↓${fmtTokenCount(output)}`,
          ),
          theme.fg(tpsColor(tps ?? 0, config), `${tps ?? 0} t/s`),
          theme.fg("muted", "ttft ") +
            theme.fg(latencyColor(ttft, config), fmtDuration(ttft ?? 0)),
          theme.fg("muted", "elapsed ") +
            theme.fg(durationColor(elapsed, config), fmtDuration(elapsed)),
          theme.fg(
            costColor(cost, billed, config),
            fmtCost(cost, billed) || "$0.000",
          ),
          theme.fg(
            stalls > 0
              ? roleColor(config, "stall", "error")
              : roleColor(config, "stallNone", "success"),
            stallText,
          ),
          theme.fg("muted", last?.provider ?? "") +
            (lastModel
              ? theme.fg("muted", " ") + theme.fg("accent", lastModel)
              : ""),
          theme.fg("muted", "thinking ") +
            renderThinking(theme, last?.thinking || "off"),
        ];
        ctx.ui.notify(notifyParts.join(sep), "info");
      }
    }
    if (config.contextAlerts) {
      const usage = ctx.getContextUsage();
      const pct = usage?.percent;
      if (pct !== null && pct !== undefined) {
        if (pct >= config.contextThresholds.error) {
          if (alertedContext !== "error") {
            ctx.ui.notify(
              `pi-footer: context ${Math.round(pct)}% (>= ${config.contextThresholds.error}%)`,
              "warning",
            );
            alertedContext = "error";
          }
        } else if (pct >= config.contextThresholds.warning) {
          if (alertedContext === "none") {
            ctx.ui.notify(
              `pi-footer: context ${Math.round(pct)}% (>= ${config.contextThresholds.warning}%)`,
              "warning",
            );
            alertedContext = "warning";
          }
        } else {
          alertedContext = "none";
        }
      }
    }
    if (config.budgetLimitUsd > 0) {
      const totals = getTotals(ctx);
      if (totals.cost >= config.budgetLimitUsd && !alertedBudget) {
        const costText =
          fmtCost(totals.cost, totals.billed) || `$${totals.cost.toFixed(2)}`;
        ctx.ui.notify(
          `pi-footer: session cost ${costText} reached budget $${config.budgetLimitUsd.toFixed(2)}`,
          "warning",
        );
        alertedBudget = true;
      }
    }
    requestRender?.();
  });

  pi.on("tool_execution_start", (event) => {
    toolStartTimes.set(event.toolCallId, Date.now());
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    latestCtx = ctx;
    const started = toolStartTimes.get(event.toolCallId);
    toolStartTimes.delete(event.toolCallId);
    const durationMs =
      event.durationMs ??
      (started !== undefined ? Math.max(0, Date.now() - started) : undefined);
    if (durationMs !== undefined && Number.isFinite(durationMs)) {
      toolTimings.push({
        tool: event.toolName,
        durationMs,
        at: Date.now(),
      });
      if (toolTimings.length > 200) toolTimings.shift();
    }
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
    clearGitTimer();
    clearQuotaTimer();
    stopTpsTicker();
    activeStreams.clear();
    requestRender = null;
  });

  // ── Commands ───────────────────────────────────────────────────

  const restartQuotaTimer = () => {
    clearQuotaTimer();
    if (config.segments.quota) {
      void refreshQuotas();
      quotaTimer = setInterval(() => {
        void refreshQuotas();
      }, config.quotaPollMs);
    }
  };

  const openSettings = async (ctx: ExtensionContext): Promise<void> => {
    if (!ctx.hasUI) {
      ctx.ui.notify(
        "pi-footer settings need interactive mode; edit ~/.pi/agent/pi-footer.json or use /footer reload.",
        "info",
      );
      return;
    }
    const segmentKeys = Object.keys(
      DEFAULT_SEGMENTS,
    ) as (keyof FooterSegments)[];
    while (true) {
      const options = [
        ...segmentKeys.map(
          (key) => `${config.segments[key] ? "[x]" : "[ ]"} ${key}`,
        ),
        `${config.wrap ? "[x]" : "[ ]"} wrap`,
        `${config.fullPath ? "[x]" : "[ ]"} fullPath`,
        `${config.notifyOnTurn ? "[x]" : "[ ]"} notifyOnTurn`,
        `${config.persistHistory ? "[x]" : "[ ]"} persistHistory`,
        `${config.tpsSmoothing ? "[x]" : "[ ]"} tpsSmoothing`,
        `${config.contextAlerts ? "[x]" : "[ ]"} contextAlerts`,
        `${config.statsScope === "session" ? "[x]" : "[ ]"} statsScope(session)`,
        "reload config",
        "done",
      ];
      const choice = await ctx.ui.select("pi-footer settings", options);
      if (!choice || choice === "done") return;
      if (choice === "reload config") {
        config = loadConfig();
        invalidateTotals();
        restartQuotaTimer();
        requestRender?.();
        continue;
      }
      const label = choice.slice(4).trim();
      if (label === "wrap") config.wrap = !config.wrap;
      else if (label === "fullPath") config.fullPath = !config.fullPath;
      else if (label === "notifyOnTurn")
        config.notifyOnTurn = !config.notifyOnTurn;
      else if (label === "persistHistory")
        config.persistHistory = !config.persistHistory;
      else if (label === "tpsSmoothing")
        config.tpsSmoothing = !config.tpsSmoothing;
      else if (label === "contextAlerts")
        config.contextAlerts = !config.contextAlerts;
      else if (label.startsWith("statsScope"))
        config.statsScope = config.statsScope === "session" ? "all" : "session";
      else {
        const key = label as keyof FooterSegments;
        if (key in config.segments) {
          config.segments[key] = !config.segments[key];
        }
      }
      saveConfig(config);
      invalidateTotals();
      requestRender?.();
    }
  };

  const historyLines = (limit: number): string[] => {
    const rows = history.slice(-Math.max(1, limit));
    if (rows.length === 0) return ["No requests tracked yet."];
    return [
      `Showing last ${rows.length} of ${history.length} requests:`,
      ...rows.map((request) => {
        const status = isErrorRequest(request)
          ? `ERROR ${request.stopReason ?? ""}${request.error ? `: ${request.error}` : ""}`
          : (request.stopReason ?? "ok");
        return `  #${request.index} ${request.provider}/${request.model} · ${request.tps ?? 0} t/s · ttft ${fmtDuration(request.ttftMs ?? request.durationMs)} · ${fmtTokenCount(request.output)} out · ${fmtDuration(request.durationMs)} · ${fmtCost(request.cost, request.billed) || "$0.000"} · ${request.stallCount} stall(s) · ${status}${request.sessionId ? ` · ${request.sessionId}` : ""}`;
      }),
    ];
  };

  const csvCell = (value: unknown): string => {
    const text = value === null || value === undefined ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };

  const exportTelemetry = (
    format: "jsonl" | "csv" | "md",
    target: string,
  ): number => {
    let payload: string;
    if (format === "jsonl") {
      payload = history.map((row) => serializeMetrics(row)).join("\n");
      if (payload) payload += "\n";
    } else if (format === "csv") {
      const columns: Array<keyof RequestMetrics> = [
        "index",
        "sessionId",
        "startedAt",
        "endedAt",
        "durationMs",
        "generationMs",
        "ttftMs",
        "provider",
        "model",
        "thinking",
        "input",
        "output",
        "cacheRead",
        "cacheWrite",
        "cost",
        "billed",
        "tps",
        "stallCount",
        "maxGapMs",
        "stopReason",
        "error",
      ];
      const rows = [
        columns.join(","),
        ...history.map((request) =>
          columns.map((column) => csvCell(request[column])).join(","),
        ),
      ];
      payload = `${rows.join("\n")}\n`;
    } else {
      const rows = [
        "| # | Time | Provider/Model | TPS | TTFT | Elapsed | Out | Cost | Stalls | Status |",
        "|---:|---|---|---:|---:|---:|---:|---:|---:|---|",
        ...history.map((request) => {
          const status = isErrorRequest(request)
            ? `ERROR ${request.stopReason ?? ""}${request.error ? `: ${request.error}` : ""}`
            : (request.stopReason ?? "ok");
          return `| ${request.index} | ${new Date(request.endedAt).toISOString()} | ${request.provider}/${request.model} | ${request.tps ?? 0} | ${fmtDuration(request.ttftMs ?? request.durationMs)} | ${fmtDuration(request.durationMs)} | ${fmtTokenCount(request.output)} | ${fmtCost(request.cost, request.billed) || "$0.000"} | ${request.stallCount} | ${status.replaceAll("|", "\\|")} |`;
        }),
      ];
      payload = `${rows.join("\n")}\n`;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, payload, "utf8");
    return history.length;
  };

  const installedVersion = (): string => {
    try {
      const raw = readFileSync(
        new URL("../package.json", import.meta.url),
        "utf8",
      );
      const parsed = JSON.parse(raw) as { version?: string };
      return parsed.version ?? "unknown";
    } catch {
      return "unknown";
    }
  };

  const applyPreset = (name: string): string[] | null => {
    const presets: Record<string, (keyof FooterSegments)[]> = {
      minimal: ["model", "thinking", "context"],
      compact: ["model", "context", "cost", "tps", "quota"],
      standard: Object.keys(DEFAULT_SEGMENTS) as (keyof FooterSegments)[],
      verbose: Object.keys(DEFAULT_SEGMENTS) as (keyof FooterSegments)[],
      performance: [
        "model",
        "provider",
        "thinking",
        "context",
        "contextBar",
        "tokens",
        "cache",
        "cacheSavings",
        "cost",
        "score",
        "tps",
        "ttft",
        "tpsStats",
        "sparkline",
        "elapsed",
        "lastRequest",
        "quota",
      ],
    };
    const selected = presets[name];
    if (!selected) return null;
    for (const key of Object.keys(
      config.segments,
    ) as (keyof FooterSegments)[]) {
      config.segments[key] = selected.includes(key);
    }
    return selected;
  };

  pi.registerCommand("footer", {
    description:
      "Configure pi-footer: settings menu, toggle, reload, path, or presets",
    handler: async (args, ctx) => {
      const trimmed = (args || "").trim();
      const [action = "", ...rest] = trimmed.split(/\s+/);
      const arg = rest.join(" ").trim();

      if (!action || action === "settings" || action === "menu") {
        await openSettings(ctx);
        return;
      }
      if (action === "reload") {
        config = loadConfig();
        invalidateTotals();
        restartQuotaTimer();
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
      if (action === "path") {
        config.fullPath = !config.fullPath;
        saveConfig(config);
        requestRender?.();
        ctx.ui.notify(
          `pi-footer path: ${config.fullPath ? "full path" : "home shortened"}`,
          "info",
        );
        return;
      }
      if (action === "preset") {
        const selected = applyPreset(arg.toLowerCase());
        if (!selected) {
          ctx.ui.notify(
            "Usage: /footer preset minimal|compact|standard|verbose|performance",
            "warning",
          );
          return;
        }
        saveConfig(config);
        requestRender?.();
        ctx.ui.notify(`pi-footer preset applied: ${arg.toLowerCase()}`, "info");
        return;
      }
      if (action === "history") {
        const limit = Math.max(1, Math.min(500, Number(arg) || 50));
        await showDetails(ctx, "pi-footer history", historyLines(limit));
        return;
      }
      if (action === "clear-history") {
        history.length = 0;
        lastRequest = null;
        nextRequestIndex = 1;
        sessionStartIndex = 0;
        turnRequestStart = 0;
        liveTps = null;
        liveTtftMs = null;
        liveElapsedMs = null;
        if (config.persistHistory) {
          rewriteHistoryFile(historyFilePath(config), []);
        }
        requestRender?.();
        ctx.ui.notify("pi-footer history cleared", "info");
        return;
      }
      if (action === "version") {
        const local = installedVersion();
        let latest = "unknown";
        try {
          const response = await fetch(
            "https://registry.npmjs.org/@chneau/pi-footer/latest",
            { signal: AbortSignal.timeout(5000) },
          );
          if (response.ok) {
            const data = (await response.json()) as { version?: string };
            latest = data.version ?? "unknown";
          }
        } catch {
          // Offline or registry unavailable.
        }
        await showDetails(ctx, "pi-footer version", [
          `Installed: ${local}`,
          `Latest on npm: ${latest}`,
          local === latest
            ? "Up to date."
            : "Update with: pi update npm:@chneau/pi-footer",
        ]);
        return;
      }
      ctx.ui.notify(
        "Usage: /footer [menu|toggle|reload|path|preset minimal|compact|standard|verbose|performance|history [n]|clear-history|version]",
        "info",
      );
    },
  });

  pi.registerCommand("tps", {
    description:
      "Show TPS, TTFT, stall stats, and request history (or /tps trace)",
    handler: async (args, ctx) => {
      const trace = (args || "").trim().toLowerCase() === "trace";
      await showDetails(
        ctx,
        trace ? "pi-footer TPS trace" : "pi-footer TPS stats",
        statsLines(ctx, trace),
      );
    },
  });

  pi.registerCommand("tps-export", {
    description:
      "Export request telemetry as JSONL, CSV, or Markdown (default jsonl)",
    handler: async (args, ctx) => {
      const trimmed = (args || "").trim();
      const [first = "", ...rest] = trimmed.split(/\s+/);
      const lower = first.toLowerCase();
      const format: "jsonl" | "csv" | "md" =
        lower === "csv" || lower === "md" || lower === "markdown"
          ? lower === "csv"
            ? "csv"
            : "md"
          : "jsonl";
      const explicitPath =
        format === "jsonl" && (first === "jsonl" || lower === "jsonl")
          ? rest.join(" ").trim()
          : format === "jsonl"
            ? trimmed
            : rest.join(" ").trim();
      const extension = format === "md" ? "md" : format;
      const target =
        explicitPath ||
        join(homedir(), ".pi", "agent", `pi-footer-requests.${extension}`);
      try {
        const count = exportTelemetry(format, target);
        ctx.ui.notify(
          `Exported ${count} request(s) as ${format.toUpperCase()} to ${target}`,
          "info",
        );
      } catch (error) {
        ctx.ui.notify(
          `Failed to export telemetry: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("usage", {
    description: "Show session token, cache, cost, model, and telemetry usage",
    handler: async (_args, ctx) => {
      await showDetails(ctx, "pi-footer usage", usageLines(ctx));
    },
  });
}

export * from "./format.ts";
