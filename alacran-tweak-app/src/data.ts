// Shared screen state: cached catalog/system info, the "operation running"
// lock, restore point status, and persistent scan state across navigation.
import {
  cancelScan,
  getCatalog,
  getSystemInfo,
  isCommandError,
  runScan,
  type ScanProgress,
  type ScanReport,
  type SystemInfo,
  type TweakView,
} from "./api";
import { toast } from "./components/toast";
import { t } from "./i18n";
import {
  appendScanHistory,
  isQuietStep,
  parseStoredScan,
  SCAN_STORAGE_KEY,
  type ScanHistoryEntry,
  type StoredScanData,
} from "./logic";

let catalog: TweakView[] | null = null;
let info: SystemInfo | null = null;
let dryRun = false;

export const setDryRun = (v: boolean): void => {
  dryRun = v;
};
export const isDryRunMode = (): boolean => dryRun;

export async function systemInfo(): Promise<SystemInfo> {
  info ??= await getSystemInfo();
  return info;
}

/**
 * Cached catalog. `force` re-fetches the live state, but never while an
 * apply/revert runs (the backend holds its lock for the whole operation).
 */
export async function catalogViews(force = false): Promise<TweakView[]> {
  if (catalog && (!force || busy)) return catalog;
  catalog = await getCatalog();
  return catalog;
}

// ---- busy lock -------------------------------------------------------------

let busy = false;
const idleWaiters: (() => void)[] = [];

export const isBusy = (): boolean => busy;

/** Mark a button as one that must be disabled while an operation runs. */
export function lockWhileBusy(btn: HTMLButtonElement): HTMLButtonElement {
  btn.dataset.busyLock = "";
  btn.disabled = busy || btn.dataset.blocked === "1";
  return btn;
}

/** Own (non-busy) disabled condition of a lockable button. */
export function setBlocked(btn: HTMLButtonElement, blocked: boolean): void {
  btn.dataset.blocked = blocked ? "1" : "";
  btn.disabled = busy || blocked;
}

function syncLocked(): void {
  document
    .querySelectorAll<HTMLButtonElement>("[data-busy-lock]")
    .forEach((b) => (b.disabled = busy || b.dataset.blocked === "1"));
  document.body.classList.toggle("is-busy", busy);
}

export function setBusy(v: boolean): void {
  busy = v;
  syncLocked();
  if (!v) idleWaiters.splice(0).forEach((cb) => cb());
}

/** Run `cb` now if idle, otherwise once the running operation finishes. */
export function whenIdle(cb: () => void): void {
  if (busy) idleWaiters.push(cb);
  else cb();
}

// ---- restore point status --------------------------------------------------

/** ready = will be created before the first change of this run. */
export type RestorePointStatus = "ready" | "creating" | "created" | "failed";
let rpStatus: RestorePointStatus = "ready";
export const restorePointStatus = (): RestorePointStatus => rpStatus;
export const setRestorePointStatus = (s: RestorePointStatus): void => {
  rpStatus = s;
};

// ---- scan state (survives route changes and restarts) ----------------------

export type ScanState =
  | { kind: "idle"; error: string | null }
  | { kind: "running"; progress: ScanProgress | null; cancelling: boolean }
  | {
      kind: "done";
      report: ScanReport;
      at: string;
      history: ScanHistoryEntry[];
      dirty: boolean;
      before: ScanReport | null;
    };

function loadStoredScan(): StoredScanData | null {
  try {
    return parseStoredScan(window.localStorage.getItem(SCAN_STORAGE_KEY));
  } catch {
    return null;
  }
}

function saveStoredScan(data: StoredScanData): void {
  try {
    window.localStorage.setItem(SCAN_STORAGE_KEY, JSON.stringify(data));
  } catch (e) {
    console.warn("[scan] storage write failed", e);
  }
}

/** The last finished scan, as stored. */
let stored: StoredScanData | null = loadStoredScan();

const finishedState = (error: string | null = null): ScanState =>
  stored && error === null ? { kind: "done", ...stored } : { kind: "idle", error };

let scanState: ScanState = finishedState();

const scanListeners = new Set<(s: ScanState) => void>();

export const getScanState = (): ScanState => scanState;

export function onScanChange(cb: (s: ScanState) => void): () => void {
  scanListeners.add(cb);
  return () => scanListeners.delete(cb);
}

function emitScan(next: ScanState): void {
  scanState = next;
  document.body.classList.toggle(
    "quiet",
    next.kind === "running" && isQuietStep(next.progress),
  );
  scanListeners.forEach((cb) => cb(next));
}

/**
 * Mark the last scan as outdated after tweaks are applied or reverted.
 * Ignored in dry-run mode because nothing actually changed on the system.
 */
export function markScanStale(): void {
  if (dryRun || !stored || stored.dirty) return;
  stored = { ...stored, dirty: true };
  saveStoredScan(stored);
  if (scanState.kind === "done") emitScan(finishedState());
}

/** True when there is an earlier scan to compare a new one with. */
export const hasScan = (): boolean => stored !== null;

/** `compare` keeps the last scan as "before"; after a settings change it always is. */
export async function startScan(compare = false): Promise<void> {
  if (busy || scanState.kind === "running") return;
  setBusy(true); // applying tweaks mid-scan would skew the measurements
  emitScan({ kind: "running", progress: null, cancelling: false });
  try {
    const report = await runScan((progress) => {
      if (scanState.kind === "running") {
        emitScan({
          kind: "running",
          progress,
          cancelling: scanState.cancelling,
        });
      }
    });
    const at = report.finished || new Date().toISOString();
    stored = {
      report,
      at,
      history: appendScanHistory(stored?.history ?? [], {
        at,
        health: report.health,
        power: report.power,
      }),
      dirty: false,
      before: stored && (compare || stored.dirty) ? stored.report : null,
    };
    saveStoredScan(stored);
    emitScan(finishedState());
    // The user may be on another page by now.
    toast(
      report.health === null ? t("scan.finished") : t("scan.finishedScore", { score: report.health }),
    );
  } catch (e) {
    const cancelled = isCommandError(e) && e.code === "scan_cancelled";
    emitScan(cancelled ? finishedState() : finishedState(messageOf(e)));
  } finally {
    setBusy(false);
  }
}

const messageOf = (e: unknown): string =>
  isCommandError(e) || e instanceof Error ? e.message : String(e);

export async function stopScan(): Promise<void> {
  if (scanState.kind !== "running" || scanState.cancelling) return;
  emitScan({ ...scanState, cancelling: true });
  try {
    await cancelScan();
  } catch (e) {
    console.warn("[scan] cancel failed", e);
  }
}

// ---- long read-only jobs of one page (internet, temperature, disk map) ------

/**
 * Runs `job` with the busy lock held. Leaving the page (`host` out of the
 * document) stops it at the next progress report. Null = stopped.
 */
export async function pageJob<P, R>(
  host: HTMLElement,
  job: (onProgress: (p: P) => void) => Promise<R>,
  onProgress: (p: P) => void,
): Promise<R | null> {
  setBusy(true);
  let left = false;
  try {
    return await job((p) => {
      if (host.isConnected) onProgress(p);
      else if (!left) {
        left = true;
        void stopJob();
      }
    });
  } catch (e) {
    if (isCommandError(e) && e.code === "scan_cancelled") return null;
    throw e;
  } finally {
    setBusy(false);
  }
}

export async function stopJob(): Promise<void> {
  try {
    await cancelScan();
  } catch (e) {
    console.warn("[job] cancel failed", e);
  }
}
