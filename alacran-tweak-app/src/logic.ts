// Pure screen logic (no DOM, no backend): unit-tested in logic.test.ts.
import type {
  BenchId,
  BenchResult,
  CheckId,
  CheckResult,
  CheckStatus,
  DnsResult,
  MapNode,
  NetReport,
  ScanProgress,
  ScanReport,
  Selection,
  SessionSummary,
  SystemInfo,
  Tweak,
  TweakView,
} from "./api";

/** Every category id, in sidebar order. */
export const CATEGORY_IDS = [
  "network",
  "power",
  "cpu",
  "gpu",
  "game",
  "input",
  "visual",
  "performance",
  "storage",
  "usb",
  "services",
  "privacy",
  "cleanup",
] as const;
export type CategoryId = (typeof CATEGORY_IDS)[number];

export const isCategoryId = (s: string): s is CategoryId =>
  (CATEGORY_IDS as readonly string[]).includes(s);

/** Categories that contain at least one tweak, in sidebar order. */
export function categoriesWithTweaks(views: TweakView[]): CategoryId[] {
  const present = new Set(views.map((v) => v.category));
  return CATEGORY_IDS.filter((c) => present.has(c));
}

/** The settings menu: one entry per group, its categories are tabs on the page. */
export const CATEGORY_GROUPS: readonly { id: string; members: readonly CategoryId[] }[] = [
  { id: "speed", members: ["performance", "power", "cpu", "gpu"] },
  { id: "game", members: ["game", "input", "usb"] },
  { id: "network", members: ["network"] },
  { id: "visual", members: ["visual"] },
  { id: "privacy", members: ["privacy", "services"] },
  { id: "disk", members: ["storage", "cleanup"] },
];

export const groupOf = (category: string) =>
  CATEGORY_GROUPS.find((g) => (g.members as readonly string[]).includes(category));

/** Tweaks shown on a category page; GPU tweaks of absent vendors are hidden. */
export function visibleTweaks(
  views: TweakView[],
  category: string,
  info: SystemInfo,
): TweakView[] {
  return views.filter(
    (v) =>
      v.category === category &&
      (v.vendor === null || info.gpu_vendors.includes(v.vendor)),
  );
}

/** Same rule as the engine's one_click_selection. */
export function oneClickTweaks(views: TweakView[], info: SystemInfo): TweakView[] {
  return views.filter(
    (v) =>
      v.in_one_click && v.available && !(v.laptop === false && info.is_laptop),
  );
}

function firstNumber(s: string): number | null {
  const m = /\d+/.exec(s);
  return m ? Number(m[0]) : null;
}

/**
 * `auto_option: "ram_gb"`: option ids carry a GB number (e.g. "16gb"); picks the
 * smallest one not below the installed RAM, else the largest (svchost splits only
 * when RAM is above the threshold, so the threshold must be >= RAM).
 * `auto_option: "laptop"`: picks the "laptop" or "desktop" option.
 */
function autoOptionId(t: Tweak, info: SystemInfo): string | null {
  if (t.auto_option === "laptop") return info.is_laptop ? "laptop" : "desktop";
  if (t.auto_option !== "ram_gb") return null;
  const sized = t.options
    .map((o) => ({ id: o.id, gb: firstNumber(o.id) }))
    .filter((o): o is { id: string; gb: number } => o.gb !== null)
    .sort((a, b) => a.gb - b.gb);
  if (!sized.length) return null;
  const fit = sized.find((o) => o.gb >= info.ram_gb);
  return (fit ?? sized[sized.length - 1]).id;
}

/** Option preselected in the row / sent by one-click; null = no options. */
export function chosenOptionId(t: Tweak, info: SystemInfo): string | null {
  if (!t.options.length) return null;
  return autoOptionId(t, info) ?? t.default_option ?? t.options[0].id;
}

export const toSelection = (t: Tweak, info: SystemInfo): Selection => ({
  tweak_id: t.id,
  option_id: chosenOptionId(t, info),
});

export type Tag = "optional" | "caution" | "one_way" | "reboot";

/** ÖNERİLEN = part of the one-click set and usable on this system. */
export const isRecommended = (v: TweakView, isLaptop = false): boolean =>
  v.in_one_click && v.available && !(v.laptop === false && isLaptop);

/** Only what sets a setting apart: most are recommended, so the others carry the tag. */
export function tagsFor(v: TweakView, isLaptop = false): Tag[] {
  const tags: Tag[] = [];
  if (v.available && !isRecommended(v, isLaptop)) tags.push("optional");
  if (v.risk === "caution") tags.push("caution");
  if (v.one_way) tags.push("one_way");
  if (v.reboot !== "none") tags.push("reboot");
  return tags;
}

/** "Kısmen uygulandı (x/y)": x of y checkable values already match; null unless partial. */
export function partialInfo(v: TweakView): { x: number; y: number; rest: number } | null {
  if (v.state !== "partial" || v.total <= 0) return null;
  return { x: v.matched, y: v.total, rest: v.total - v.matched };
}

/** The apps this would remove are not installed, so there is nothing to do. */
export const isGone = (v: TweakView): boolean => v.one_way && v.state === "applied";

/** Left out by "Yalnız önerilenler": not recommended, and nothing of it is on. */
export const isExtra = (v: TweakView, isLaptop: boolean): boolean =>
  !isRecommended(v, isLaptop) && (isGone(v) || (v.state !== "applied" && v.state !== "partial"));

/** What turning a tweak on must warn about first, or null when no confirm is needed. */
export function turnOnWarning(t: Tweak): { caution: boolean; oneWay: boolean } | null {
  const caution = t.risk === "caution";
  return caution || t.one_way ? { caution, oneWay: t.one_way } : null;
}

export interface RowChoice {
  id: string;
  /** Toggle state when the page was rendered (on = already applied). */
  initialOn: boolean;
  on: boolean;
  initialOpt: string | null;
  opt: string | null;
}

/** Rows to apply: newly switched on, or applied rows with another option. */
export function pendingSelections(rows: RowChoice[]): Selection[] {
  return rows
    .filter((r) => r.on && (!r.initialOn || r.opt !== r.initialOpt))
    .map((r) => ({ tweak_id: r.id, option_id: r.opt }));
}

export function formatMB(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb === 0) return "0";
  return mb < 10 ? String(Math.round(mb * 10) / 10) : String(Math.round(mb));
}

export function windowsLabel(info: SystemInfo): string {
  const name = info.build >= 22000 ? "Windows 11" : "Windows 10";
  return info.display_version ? `${name} · ${info.display_version}` : name;
}

// ---- Scan pure logic -------------------------------------------------------

export const CHECK_IDS: readonly CheckId[] = [
  "disk_free",
  "disk_health",
  "startup_apps",
  "memory",
  "cpu_background",
  "refresh_rate",
  "power_plan",
  "pending_reboot",
  "uptime",
  "device_errors",
  "gpu_driver",
  "memory_speed",
];

export const BENCH_IDS: readonly BenchId[] = [
  "cpu_single",
  "cpu_multi",
  "memory",
  "disk_read",
  "disk_write",
];

export interface ScanStepDef {
  phase: "check" | "bench";
  id: CheckId | BenchId;
}

export const SCAN_STEPS: readonly ScanStepDef[] = [
  ...CHECK_IDS.map((id) => ({ phase: "check" as const, id })),
  ...BENCH_IDS.map((id) => ({ phase: "bench" as const, id })),
];

export type StepState = "done" | "active" | "pending";

/** State of each of the 15 scan steps given the latest progress event. */
export function scanStepStates(progress: ScanProgress | null): StepState[] {
  const done = Math.max(0, Math.min(SCAN_STEPS.length, progress?.done ?? 0));
  return SCAN_STEPS.map((_, idx) => {
    if (idx < done) return "done";
    if (idx === done) return "active";
    return "pending";
  });
}

/** True once the scan has reached the benchmark phase. */
export function isBenchPhase(progress: ScanProgress | null): boolean {
  if (!progress) return false;
  return progress.phase === "bench" || progress.done >= CHECK_IDS.length;
}

/** Usual length of each scan step in seconds, in SCAN_STEPS order. */
const STEP_SECONDS = [0.05, 0.05, 0.05, 0.05, 3, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 3.4, 1.7, 1.6, 1.5, 1.5];
const SCAN_SECONDS = STEP_SECONDS.reduce((a, b) => a + b, 0);

/**
 * How full the scan is, 0..1, after `seconds` in the current step. Rises at a
 * steady pace; a step that takes longer than usual slows down short of its end.
 */
export function scanFill(done: number, seconds: number): number {
  const before = STEP_SECONDS.slice(0, done).reduce((a, b) => a + b, 0);
  const step = STEP_SECONDS[done] ?? 0;
  const x = step ? Math.max(0, seconds) / step : 0;
  const part = x < 0.8 ? x : 1 - 0.2 * Math.exp((0.8 - x) / 0.2);
  return (before + step * part) / SCAN_SECONDS;
}

/**
 * Steps that measure CPU load or speed. CSS animations and transitions stop
 * during them; the liquid keeps moving, which costs at most a point of Power.
 */
export function isQuietStep(progress: ScanProgress | null): boolean {
  return isBenchPhase(progress) || SCAN_STEPS[progress?.done ?? 0]?.id === "cpu_background";
}

export interface PartitionedChecks {
  /** Checks with penalty > 0, sorted by penalty descending (stable on ties). */
  issues: CheckResult[];
  /** Checks with status === "ok" (and any non-unmeasured zero-penalty checks). */
  ok: CheckResult[];
  /** Checks with status === "unmeasured". */
  unmeasured: CheckResult[];
}

/** Split checks into penalty-sorted issues, healthy checks, and unmeasured checks. */
export function partitionChecks(checks: readonly CheckResult[]): PartitionedChecks {
  const issues: CheckResult[] = [];
  const ok: CheckResult[] = [];
  const unmeasured: CheckResult[] = [];
  for (const c of checks) {
    if (c.status === "unmeasured") {
      unmeasured.push(c);
    } else if (c.penalty > 0) {
      issues.push(c);
    } else {
      ok.push(c);
    }
  }
  issues.sort((a, b) => b.penalty - a.penalty);
  return { issues, ok, unmeasured };
}

/** Highest-penalty issue, or null if there are none. */
export function topIssue(checks: readonly CheckResult[]): CheckResult | null {
  const { issues } = partitionChecks(checks);
  return issues[0] ?? null;
}

/** Projected Health score if a single issue's penalty is removed. */
export function projectedHealthAfterFix(
  health: number,
  checks: readonly CheckResult[],
  issueId: CheckId,
): number {
  const totalPenalty = checks.reduce((s, c) => s + Math.max(0, c.penalty), 0);
  const target = checks.find((c) => c.id === issueId);
  if (!target || target.penalty <= 0) return Math.max(0, Math.min(100, Math.round(health)));
  const remaining = Math.max(0, totalPenalty - target.penalty);
  // If raw penalties were capped at 100 (health === 0), recompute from remaining penalties
  // so removing a 15-pt penalty from 110 total yields 5, not 15.
  if (totalPenalty > 100 && health === 0) {
    return Math.max(0, Math.min(100, 100 - remaining));
  }
  return Math.max(0, Math.min(100, Math.round(health + target.penalty)));
}

export interface StripSegment {
  id: CheckId;
  penalty: number;
  slots: number;
  status: CheckStatus;
}

export interface HealthStrip {
  healthy: number;
  segments: StripSegment[];
}

/**
 * Build the 100-slot Health strip: `healthy` green/warm slots on the left,
 * followed by per-issue penalty groups on the right. Total slots always = 100,
 * even when raw penalties sum past 100.
 */
export function buildHealthStrip(
  health: number,
  checks: readonly CheckResult[],
): HealthStrip {
  const clamped = Math.max(0, Math.min(100, Math.round(health)));
  const { issues } = partitionChecks(checks);
  const lostBudget = 100 - clamped;

  if (lostBudget === 0 || issues.length === 0) {
    return { healthy: 100, segments: [] };
  }

  const totalPenalty = issues.reduce((sum, c) => sum + c.penalty, 0);
  if (totalPenalty <= 0) {
    return { healthy: 100, segments: [] };
  }

  // Exact fit when penalties do not exceed the lost budget.
  if (totalPenalty <= lostBudget) {
    return {
      healthy: 100 - totalPenalty,
      segments: issues.map((c) => ({
        id: c.id,
        penalty: c.penalty,
        slots: c.penalty,
        status: c.status,
      })),
    };
  }

  // Penalties exceed lostBudget (e.g. sum > 100): allocate lostBudget slots
  // proportionally with largest-remainder rounding, guaranteeing at least 1
  // slot per issue when lostBudget >= issues.length.
  const exact = issues.map((c) => (c.penalty / totalPenalty) * lostBudget);
  const baseSlots = exact.map((v) =>
    lostBudget >= issues.length ? Math.max(1, Math.floor(v)) : Math.floor(v),
  );
  let assigned = baseSlots.reduce((a, b) => a + b, 0);

  // If min-1 clamping pushed assigned above lostBudget, trim from largest slots.
  while (assigned > lostBudget) {
    let maxIdx = 0;
    for (let i = 1; i < baseSlots.length; i++) {
      if (baseSlots[i] > baseSlots[maxIdx]) maxIdx = i;
    }
    baseSlots[maxIdx]--;
    assigned--;
  }

  // Distribute remaining slots by largest fractional remainder.
  const remainders = exact.map((v, idx) => ({ idx, rem: v - Math.floor(v) }));
  remainders.sort((a, b) => b.rem - a.rem || a.idx - b.idx);
  let remPtr = 0;
  while (assigned < lostBudget && remPtr < remainders.length) {
    baseSlots[remainders[remPtr].idx]++;
    assigned++;
    remPtr++;
  }

  const segments: StripSegment[] = [];
  issues.forEach((c, idx) => {
    if (baseSlots[idx] > 0) {
      segments.push({
        id: c.id,
        penalty: c.penalty,
        slots: baseSlots[idx],
        status: c.status,
      });
    }
  });

  return { healthy: clamped, segments };
}

export type ScoreBand = "high" | "mid" | "low";

export function scoreBand(score: number): ScoreBand {
  if (score >= 80) return "high";
  if (score >= 55) return "mid";
  return "low";
}

// ---- Persisted scan history & diff logic -----------------------------------

export const SCAN_STORAGE_KEY = "alacran.scan.v1";
export const MAX_SCAN_HISTORY = 30;

export interface ScanHistoryEntry {
  at: string;
  health: number | null;
  power: number | null;
}

export interface StoredScanData {
  report: ScanReport;
  at: string;
  history: ScanHistoryEntry[];
  dirty: boolean;
  /** The scan before the last changes, for the before / after view. */
  before: ScanReport | null;
}

const VALID_STATUSES: readonly CheckStatus[] = ["ok", "warn", "bad", "unmeasured"];
const VALID_FIX_TARGETS = new Set([
  "startup_apps",
  "display",
  "storage",
  "power",
  "windows_update",
  "device_manager",
  "task_manager",
  "network",
  "driver_nvidia",
  "driver_amd",
  "driver_intel",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidIso(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && !Number.isNaN(Date.parse(v));
}

function isNullableScore(v: unknown): v is number | null {
  return v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}

function isValidCheckResult(v: unknown): v is CheckResult {
  if (!isRecord(v)) return false;
  if (typeof v.id !== "string" || !(CHECK_IDS as readonly string[]).includes(v.id)) return false;
  if (typeof v.status !== "string" || !(VALID_STATUSES as readonly string[]).includes(v.status)) return false;
  if (typeof v.penalty !== "number" || !Number.isFinite(v.penalty) || v.penalty < 0) return false;
  if (!isRecord(v.values)) return false;
  for (const val of Object.values(v.values)) {
    if (typeof val !== "string" && !(typeof val === "number" && Number.isFinite(val))) {
      return false;
    }
  }
  if (!isStringArray(v.items)) return false;
  if (v.fix !== null && (typeof v.fix !== "string" || !VALID_FIX_TARGETS.has(v.fix))) return false;
  return true;
}

function isValidBenchResult(v: unknown): v is BenchResult {
  if (!isRecord(v)) return false;
  if (typeof v.id !== "string" || !(BENCH_IDS as readonly string[]).includes(v.id)) return false;
  if (v.score !== null && !(typeof v.score === "number" && Number.isFinite(v.score))) return false;
  if (v.value !== null && !(typeof v.value === "number" && Number.isFinite(v.value))) return false;
  if (typeof v.unit !== "string") return false;
  return true;
}

function isValidScanReport(v: unknown): v is ScanReport {
  if (!isRecord(v)) return false;
  if (!isNullableScore(v.health) || !isNullableScore(v.power)) return false;
  if (!Array.isArray(v.checks) || !v.checks.every(isValidCheckResult)) return false;
  if (!Array.isArray(v.bench) || !v.bench.every(isValidBenchResult)) return false;
  if (!isRecord(v.hardware)) return false;
  const hw = v.hardware;
  if (
    typeof hw.cpu !== "string" ||
    typeof hw.cores !== "number" ||
    !Number.isFinite(hw.cores) ||
    typeof hw.threads !== "number" ||
    !Number.isFinite(hw.threads) ||
    typeof hw.ram_gb !== "number" ||
    !Number.isFinite(hw.ram_gb) ||
    !isStringArray(hw.gpus) ||
    typeof hw.system_disk !== "string"
  ) {
    return false;
  }
  if (typeof v.on_battery !== "boolean" || typeof v.busy !== "boolean") return false;
  if (!isValidIso(v.finished)) return false;
  return true;
}

function isValidHistoryEntry(v: unknown): v is ScanHistoryEntry {
  if (!isRecord(v)) return false;
  return isValidIso(v.at) && isNullableScore(v.health) && isNullableScore(v.power);
}

/**
 * Validate and parse stored scan JSON from localStorage.
 * Returns null silently for corrupt, incomplete, or legacy data.
 */
export function parseStoredScan(raw: string | null): StoredScanData | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (!isValidIso(parsed.at)) return null;
  if (typeof parsed.dirty !== "boolean") return null;
  if (!isValidScanReport(parsed.report)) return null;
  if (!Array.isArray(parsed.history) || !parsed.history.every(isValidHistoryEntry)) return null;
  return {
    report: parsed.report,
    at: parsed.at,
    history: parsed.history.slice(0, MAX_SCAN_HISTORY),
    dirty: parsed.dirty,
    // Missing in data stored by older versions.
    before: isValidScanReport(parsed.before) ? parsed.before : null,
  };
}

/** Prepend a scan entry and cap history to `limit` items (newest first). */
export function appendScanHistory(
  history: readonly ScanHistoryEntry[],
  entry: ScanHistoryEntry,
  limit = MAX_SCAN_HISTORY,
): ScanHistoryEntry[] {
  return [entry, ...history].slice(0, limit);
}

/** Chart points in percent of the box, oldest scan first; an unmeasured scan breaks the line. */
export function scoreLine(values: readonly (number | null)[]): { x: number; y: number }[][] {
  const parts: { x: number; y: number }[][] = [[]];
  values.forEach((v, i) => {
    if (v === null) parts.push([]);
    else parts[parts.length - 1].push({ x: (i / Math.max(1, values.length - 1)) * 100, y: 100 - v });
  });
  return parts.filter((p) => p.length > 0);
}

/** Difference between two measured scores, or null if either is unmeasured. */
export function scoreDelta(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null) return null;
  return current - previous;
}

/** Deltas of the latest scan against the immediately preceding scan in history. */
export function previousScanDeltas(
  history: readonly ScanHistoryEntry[],
): { health: number | null; power: number | null } {
  if (history.length < 2) return { health: null, power: null };
  return {
    health: scoreDelta(history[0].health, history[1].health),
    power: scoreDelta(history[0].power, history[1].power),
  };
}

/** Newest non-reverted, non-internal session, or null if none exist. */
export function latestActiveSession(
  sessions: readonly SessionSummary[],
): SessionSummary | null {
  const active = sessions.filter((s) => !s.reverted && !s.internal);
  if (!active.length) return null;
  active.sort((a, b) => b.id.localeCompare(a.id));
  return active[0];
}

// ---- before / after ---------------------------------------------------------

/** Checks that read differently in two scans, biggest improvement first. */
export function changedChecks(
  before: ScanReport,
  after: ScanReport,
): { before: CheckResult; after: CheckResult }[] {
  const num = (c: CheckResult, key: string) => Number(c.values[key] ?? 0);
  return after.checks
    .flatMap((a) => {
      const b = before.checks.find((c) => c.id === a.id);
      if (!b || a.status === "unmeasured" || b.status === "unmeasured") return [];
      const moved =
        a.penalty !== b.penalty ||
        (a.id === "startup_apps" && num(a, "count") !== num(b, "count")) ||
        (a.id === "disk_free" && Math.abs(num(a, "free_gb") - num(b, "free_gb")) >= 1);
      return moved ? [{ before: b, after: a }] : [];
    })
    .sort((x, y) => y.before.penalty - y.after.penalty - (x.before.penalty - x.after.penalty));
}

// ---- temperature ------------------------------------------------------------

/** Processors and graphics cards are built to run this warm only under load. */
export function tempBand(c: number): "normal" | "warm" | "hot" {
  return c < 80 ? "normal" : c < 95 ? "warm" : "hot";
}

/** A new battery can hold a little more than its label says. */
export function batteryLeft(b: { design: number; full: number }): number {
  return Math.min(100, Math.round((b.full / b.design) * 100));
}

/** How a speed drop (percent) under a long full load reads. */
export function dropBand(drop: number): "good" | "normal" | "bad" {
  return drop < 10 ? "good" : drop <= 25 ? "normal" : "bad";
}

/** Each second as a percent of the fastest one of the whole test. */
export function relativeSpeed(work: readonly number[]): number[] {
  const best = Math.max(0, ...work);
  return work.map((w) => (best > 0 ? (w / best) * 100 : 0));
}

/** Which of the last 30 days had a stop, oldest first; the last one is today. */
export function stopDays(dates: readonly string[], now: Date): boolean[] {
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
  const days = Array<boolean>(30).fill(false);
  for (const at of dates) {
    const ago = day(now) - day(new Date(at));
    if (ago >= 0 && ago < 30) days[29 - ago] = true;
  }
  return days;
}

/** Steady speed at a very high temperature is not "cooling is fine". */
export function loadAdvice(r: { drop: number; max_c: number | null }): "good" | "hot" | "normal" | "bad" {
  const band = dropBand(r.drop);
  return band === "good" && r.max_c !== null && tempBand(r.max_c) === "hot" ? "hot" : band;
}

// ---- internet test ----------------------------------------------------------

export type NetVerdict = "offline" | "router" | "loss" | "jitter" | "slow" | "good";

/** The one thing to tell the user first; the home network is checked before the line. */
export function netVerdict(r: Pick<NetReport, "router" | "internet">): NetVerdict {
  const { internet, router } = r;
  if (internet.ms === null) return "offline";
  // Many routers answer pings late, rarely or never, so theirs count only when the line shows it too.
  if (
    router &&
    router.ms !== null &&
    ((router.loss >= 2 && internet.loss >= 2) || (router.ms > 15 && internet.ms >= router.ms))
  )
    return "router";
  if (internet.loss >= 2) return "loss";
  if ((internet.jitter ?? 0) > 10) return "jitter";
  return internet.ms > 80 ? "slow" : "good";
}

/** What to say about the DNS servers, with the one to switch to when there is a reason to. */
export function dnsAdvice(dns: readonly DnsResult[]): {
  note: "better" | "silent" | "dnsFine" | "dnsNone" | "dnsUnknown";
  server: DnsResult | null;
} {
  const fastest = (list: DnsResult[]) =>
    list.filter((d) => d.ms !== null).sort((a, b) => a.ms! - b.ms!)[0] as DnsResult | undefined;
  const now = fastest(dns.filter((d) => d.current));
  const best = fastest(dns.filter((d) => !d.current));
  if (!now && !best) return { note: "dnsNone", server: null };
  if (!dns.some((d) => d.current)) return { note: "dnsUnknown", server: null };
  if (!now) return { note: "silent", server: best ?? null };
  return best && now.ms! - best.ms! >= 5 && best.ms! <= now.ms! * 0.8
    ? { note: "better", server: best }
    : { note: "dnsFine", server: null };
}

// ---- disk map ---------------------------------------------------------------

export function formatSize(bytes: number, lang: "tr" | "en"): string {
  const gb = bytes / 1024 ** 3;
  const [v, unit] = gb >= 1 ? [gb, "GB"] : [bytes / 1024 ** 2, "MB"];
  const digits = gb >= 1 && v < 100 ? 1 : 0;
  return `${v.toLocaleString(lang === "tr" ? "tr-TR" : "en-GB", { maximumFractionDigits: digits })} ${unit}`;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Squarified treemap: one rectangle per size (largest first), filling `w` x `h`. */
export function squarify(sizes: readonly number[], w: number, h: number): Rect[] {
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= 0) return [];
  const areas = sizes.map((s) => (s / total) * w * h);
  const out: Rect[] = [];
  let [x, y, i] = [0, 0, 0];
  const worst = (row: number[], side: number) => {
    const sum = row.reduce((a, b) => a + b, 0);
    return Math.max(...row.map((a) => Math.max((side * side * a) / sum ** 2, sum ** 2 / (side * side * a))));
  };
  while (i < areas.length) {
    const side = Math.min(w - x, h - y);
    const row = [areas[i]];
    while (
      i + row.length < areas.length &&
      worst([...row, areas[i + row.length]], side) <= worst(row, side)
    ) {
      row.push(areas[i + row.length]);
    }
    const thick = row.reduce((a, b) => a + b, 0) / side;
    const wide = w - x >= h - y;
    let at = 0;
    for (const a of row) {
      const len = a / thick;
      out.push(wide ? { x, y: y + at, w: thick, h: len } : { x: x + at, y, w: len, h: thick });
      at += len;
    }
    if (wide) x += thick;
    else y += thick;
    i += row.length;
  }
  return out;
}

/** What fills a box on the disk map, in legend order. */
export const DISK_KINDS = ["game", "app", "media", "windows", "other"] as const;
export type DiskKind = (typeof DISK_KINDS)[number];

// Folder and file names in lower case. The deepest name that matches decides.
const KIND_RULES: [DiskKind, RegExp][] = [
  ["game", /^(steamapps|steamlibrary|steam|epic games|riot games|ubisoft|ubisoft game launcher|ea games|gog galaxy|gog games|xboxgames|rockstar games|roblox|\.minecraft|games|oyunlar)$/],
  ["windows", /^(windows|windows\.old|\$recycle\.bin|\$windows\.~\w+|system volume information|recovery|pagefile\.sys|hiberfil\.sys|swapfile\.sys)$/],
  ["media", /^(videos|videolar|pictures|resimler|music|müzik|dcim)$|\.(mp4|mkv|mov|avi|webm|wmv|jpe?g|png|heic|psd|mp3|wav|flac)$/],
  ["app", /^(program files|program files \(x86\)|programdata|appdata|node_modules)$|\.(exe|msi|dll)$/],
];

/** The kind that most of `node` has. `path` holds the names from the drive down to and with the node. */
export function diskKind(node: MapNode, path: string[], games: string[][] = []): DiskKind {
  const known = games.map((g) => g.join("\\").toLowerCase());
  const kindAt = (at: string[], above: DiskKind): DiskKind =>
    known.includes(at.join("\\"))
      ? "game"
      : (KIND_RULES.find(([, rule]) => rule.test(at[at.length - 1]))?.[0] ?? above);
  const sizes = new Map<DiskKind, number>();
  const add = (n: MapNode, at: string[], above: DiskKind) => {
    const kind = kindAt(at, above);
    let own = n.size;
    for (const c of n.children) {
      own -= c.size;
      add(c, [...at, c.name.toLowerCase()], kind);
    }
    sizes.set(kind, (sizes.get(kind) ?? 0) + Math.max(0, own));
  };
  const lower = path.map((s) => s.toLowerCase());
  let above: DiskKind = "other";
  for (let i = 1; i < lower.length; i++) above = kindAt(lower.slice(0, i), above);
  add(node, lower, above);
  return [...sizes].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
}

/** Lower case without accents, so "guc" finds "Güç" and "ışık" finds "IŞIK". */
export const fold = (s: string): string =>
  s.toLocaleLowerCase("tr").normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i");

/** Text to search, most important field first. */
export interface Findable {
  fields: string[];
}

/** Items in which every typed word starts some word, best field first. */
export function rankMatches<T extends Findable>(items: T[], query: string): T[] {
  const words = fold(query).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return [];
  return items
    .map((item) => {
      const fields = item.fields.map((f) => fold(f).split(/[^\p{L}\p{N}]+/u));
      const places = words.map((w) => fields.findIndex((f) => f.some((x) => x.startsWith(w))));
      return { item, score: places.includes(-1) ? Infinity : places.reduce((a, b) => a + b, 0) };
    })
    .filter((x) => x.score < Infinity)
    .sort((a, b) => a.score - b.score)
    .map((x) => x.item);
}

export function batteryBand(left: number): "good" | "normal" | "bad" {
  return left >= 80 ? "good" : left >= 60 ? "normal" : "bad";
}

export type StopKind = "power" | "gpu" | "driver" | "memory" | "disk" | "hardware" | "other";

/** What a blue screen code usually points to. */
export function stopKind(code: number): StopKind {
  if (code === 0) return "power";
  if ([0x113, 0x116, 0x117, 0x119].includes(code)) return "gpu";
  if ([0x0a, 0x9f, 0xc4, 0xd1, 0x133].includes(code)) return "driver";
  if ([0x1a, 0x50].includes(code)) return "memory";
  if ([0x24, 0x77, 0x7a, 0x7b].includes(code)) return "disk";
  if ([0x9c, 0x101, 0x124].includes(code)) return "hardware";
  return "other";
}

export type ErrorKind = "denied" | "missing" | "otherUser" | "noUser" | "backup" | "boot" | "inUse" | "full";

/** Which plain sentence explains a technical error; null when none is certain. */
export function errorKind(text: string): ErrorKind | null {
  const rules: [ErrorKind, RegExp][] = [
    ["otherUser", /farklı bir kullanıcıya ait/],
    ["noUser", /kullanıcı oturumu bulunamadı/],
    ["full", /os error 112\b|0x80070070/i],
    ["denied", /os error 5\b|0x80070005|access denied/i],
    ["inUse", /os error 3[23]\b|0x80070020/i],
    ["missing", /(service|task|power setting) not found:/i],
    ["boot", /bcdedit|\bBCD\b/],
    ["backup", /corrupt backup|unsupported schema|could not save the backup/i],
  ];
  return rules.find(([, re]) => re.test(text))?.[0] ?? null;
}
