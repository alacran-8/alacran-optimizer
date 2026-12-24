// Typed wrappers over the Tauri commands. Interfaces mirror the Rust serde
// output (snake_case field names, as serialized).
import { Channel, invoke } from "@tauri-apps/api/core";

export type Lang = "tr" | "en";
export type Hive = "hklm" | "hkcu";
export type Risk = "safe" | "caution";
export type Reboot = "none" | "recommended" | "required";
export type Vendor = "nvidia" | "amd" | "intel";
export type DeviceClass = "usb" | "net" | "display";
export type CleanupTarget =
  | "user_temp"
  | "windows_temp"
  | "update_download"
  | "thumb_cache"
  | "recycle_bin";
export type TweakState = "applied" | "partial" | "not_applied" | "unknown";

export type RegData =
  | { type: "dword"; value: number }
  | { type: "qword"; value: number }
  | { type: "sz"; value: string }
  | { type: "expand_sz"; value: string }
  | { type: "multi_sz"; value: string[] }
  | { type: "binary"; value: string };

export type Op =
  | { op: "reg_set"; hive: Hive; path: string; name: string; data: RegData }
  | { op: "reg_delete_value"; hive: Hive; path: string; name: string }
  | { op: "service_start"; name: string; start: number }
  | { op: "task_disable"; path: string }
  | {
      op: "power_value";
      subgroup: string;
      setting: string;
      ac: number | null;
      dc: number | null;
    }
  | { op: "power_scheme_duplicate_activate"; source: string }
  | { op: "bcd_set"; name: string; value: string }
  | { op: "bcd_delete"; name: string }
  | { op: "appx_remove"; pattern: string }
  | { op: "cleanup"; target: CleanupTarget }
  | {
      op: "device_reg";
      class: DeviceClass;
      suffix: string;
      name: string;
      data: RegData;
    }
  | { op: "nic_property"; keyword: string; value: string }
  | { op: "dx_global_setting"; key: string; value: string }
  | { op: "windows_feature"; name: string; enabled: boolean }
  | { op: "app_uninstall"; app: "edge" | "one_drive" }
  | {
      op: "reg_set_each";
      parent: string;
      suffix: string;
      name: string;
      data: RegData;
      create: boolean;
      except_net: boolean;
    };

export interface Text {
  tr: string;
  en: string;
}

export interface TweakOption {
  id: string;
  label: Text;
  ops: Op[];
}

export interface Tweak {
  id: string;
  category: string;
  title: Text;
  description: Text;
  risk: Risk;
  in_one_click: boolean;
  new: boolean;
  reboot: Reboot;
  one_way: boolean;
  min_build: number;
  max_build: number | null;
  vendor: Vendor | null;
  laptop: boolean | null;
  caution_note: Text | null;
  ops: Op[];
  options: TweakOption[];
  default_option: string | null;
  auto_option: string | null;
}

/** Tweak plus live state; `available` = passes the build/vendor filter. */
export interface TweakView extends Tweak {
  state: TweakState;
  available: boolean;
  /** Checkable values already at the target / all checkable values. */
  matched: number;
  total: number;
  /** The option in place now; null when none is. */
  active_option: string | null;
  /** A backup of this program can put the tweak back. */
  undoable: boolean;
}

export interface SystemInfo {
  build: number;
  /** Monthly updates raise only this number. */
  revision: number;
  display_version: string;
  edition: string;
  gpu_vendors: Vendor[];
  ram_gb: number;
  is_laptop: boolean;
  interactive_sid: string;
  /** A browser other than Edge and Internet Explorer is installed. */
  other_browser: boolean;
}

export interface Selection {
  tweak_id: string;
  /** Omit/null = the tweak's default option. */
  option_id?: string | null;
}

export interface ApplyReport {
  session_id: string;
  applied: number;
  skipped: number;
  /** [tweak id, error] */
  failed: [string, string][];
  /** [tweak id, scheduled task] Windows does not let anyone change; the rest was applied. */
  blocked: [string, string][];
  one_way: number;
  reboot: Reboot;
  bytes_freed: number;
}

export interface RevertReport {
  reverted: number;
  skipped_newer: string[];
  /** [target, error] */
  failed: [string, string][];
  /** Target -> tweak id for the targets above. */
  tweaks: Record<string, string>;
}

export interface SessionSummary {
  id: string;
  created: string;
  count: number;
  /** Ids of the settings that were changed, in order. */
  tweaks: string[];
  reverted: boolean;
  /** Only the restore point frequency setting (the app's own hidden tweak). */
  internal: boolean;
}

export interface SessionList {
  sessions: SessionSummary[];
  /** [file name, error] of unreadable backup files. */
  broken: [string, string][];
}

export type ToolId =
  | "sfc"
  | "dism"
  | "dns_flush"
  | "winsock_reset"
  | "perf_counters"
  | "one_drive_uninstall"
  | "defrag_gui"
  | "perf_options_gui"
  | "mouse_cpl"
  | "keyboard_cpl"
  | "system_restore_gui";

export interface Settings {
  lang: Lang;
  /** Closing the window keeps the program running next to the clock. */
  tray: boolean;
}

// ---- Scan contract (matches Rust serde 1:1, snake_case) --------------------

export type CheckId =
  | "disk_free"
  | "disk_health"
  | "startup_apps"
  | "memory"
  | "cpu_background"
  | "refresh_rate"
  | "power_plan"
  | "pending_reboot"
  | "uptime"
  | "device_errors"
  | "gpu_driver"
  | "memory_speed";

export type CheckStatus = "ok" | "warn" | "bad" | "unmeasured";

export type FixTarget =
  | "startup_apps"
  | "display"
  | "storage"
  | "power"
  | "windows_update"
  | "device_manager"
  | "task_manager"
  | "network"
  | "driver_nvidia"
  | "driver_amd"
  | "driver_intel";

export interface CheckResult {
  id: CheckId;
  status: CheckStatus;
  /** Integer; 0 for ok and unmeasured. */
  penalty: number;
  /** Placeholders used in localised copy. */
  values: Record<string, number | string>;
  /** Related item names (e.g. startup apps), max 20. */
  items: string[];
  fix: FixTarget | null;
}

export type BenchId =
  | "cpu_single"
  | "cpu_multi"
  | "memory"
  | "disk_read"
  | "disk_write";

export interface BenchResult {
  id: BenchId;
  score: number | null;
  value: number | null;
  unit: string;
}

export interface Hardware {
  cpu: string;
  cores: number;
  threads: number;
  ram_gb: number;
  gpus: string[];
  system_disk: string;
}

export interface ScanReport {
  /** 0-100; null when fewer than 6 of 10 checks could be measured. */
  health: number | null;
  /** 0-100; null when any of the 5 benchmarks could not be measured. */
  power: number | null;
  /** Fixed order, always 10 entries. */
  checks: CheckResult[];
  /** Fixed order, always 5 entries. */
  bench: BenchResult[];
  hardware: Hardware;
  /** Benchmark ran on battery power. */
  on_battery: boolean;
  /** CPU load exceeded 30% when benchmark started. */
  busy: boolean;
  /** ISO UTC timestamp. */
  finished: string;
}

export type ScanProgress = {
  phase: "check" | "bench";
  id: CheckId | BenchId;
  done: number;
  total: number;
};

export type CommandErrorCode =
  | "system_protection_off"
  | "restore_point_failed"
  | "link_not_allowed"
  | "backup_failed"
  | "scan_running"
  | "scan_cancelled"
  | "internal";

/** Every rejected command promise carries this shape. */
export interface CommandError {
  code: CommandErrorCode | (string & {});
  message: string;
}

export function isCommandError(e: unknown): e is CommandError {
  return (
    typeof e === "object" &&
    e !== null &&
    typeof (e as CommandError).code === "string" &&
    typeof (e as CommandError).message === "string"
  );
}

export const isDryRun = () => invoke<boolean>("is_dry_run");
export const getSystemInfo = () => invoke<SystemInfo>("get_system_info");
export const getCatalog = () => invoke<TweakView[]>("get_catalog");
/** The tweak being written now, and how many changes are behind it. */
export interface ApplyProgress {
  tweak_id: string;
  done: number;
  total: number;
}
/** `force` continues without a restore point. */
export const applyTweaks = (
  selections: Selection[],
  force: boolean,
  onProgress: (p: ApplyProgress) => void,
) => {
  const channel = new Channel<ApplyProgress>();
  channel.onmessage = onProgress;
  return invoke<ApplyReport>(force ? "apply_tweaks_force" : "apply_tweaks", {
    selections,
    onProgress: channel,
  });
};
export const enableProtection = () => invoke<void>("enable_protection");
/** Settings this program turned on that are no longer on. Reads only. */
export const checkDrift = () => invoke<Selection[]>("check_drift");
export const listSessions = () => invoke<SessionList>("list_sessions");
/** An undo that waits for its progress listener. */
export type Revert = (onProgress: (p: ApplyProgress) => void) => Promise<RevertReport>;
const undo =
  (cmd: string, args: Record<string, unknown> = {}): Revert =>
  (onProgress) => {
    const channel = new Channel<ApplyProgress>();
    channel.onmessage = onProgress;
    return invoke<RevertReport>(cmd, { ...args, onProgress: channel });
  };
export const revertSession = (id: string) => undo("revert_session", { id });
export const revertAll = undo("revert_all");
export const revertCategory = (category: string) => undo("revert_category", { category });
export const revertTweak = (id: string) => undo("revert_tweak", { id });
export const saveCard = (png: ArrayBuffer) => invoke<void>("save_card", png);
export const runTool = (id: ToolId) => invoke<void>("run_tool", { id });
export const openLink = (url: string) => invoke<void>("open_link", { url });
export const getSettings = () => invoke<Settings>("get_settings");
export const setSettings = (settings: Settings) =>
  invoke<void>("set_settings", { settings });

export const runScan = (onProgress: (p: ScanProgress) => void) => {
  const channel = new Channel<ScanProgress>();
  channel.onmessage = onProgress;
  return invoke<ScanReport>("run_scan", { onProgress: channel });
};
export const cancelScan = () => invoke<null>("cancel_scan");
export const openFix = (target: FixTarget) =>
  invoke<null>("open_fix", { target });

// ---- startup programs, profiles, game mode, temperature, network, disk ------

export interface StartupItem {
  id: string;
  name: string;
  /** What the program calls itself. */
  label: string;
  publisher: string | null;
  command: string;
  enabled: boolean;
  all_users: boolean;
  /** Part of Windows security; never turned off here. */
  locked: boolean;
}

export type Profile = "game" | "battery" | "quiet";

export interface GameConfig {
  enabled: boolean;
  /** Executable names to close, e.g. `Discord.exe`. */
  close: string[];
  /** Full paths of games outside the known library folders. */
  games: string[];
}

export interface GameStatus {
  config: GameConfig;
  playing: string | null;
  closed: string[];
}

export interface RunningApp {
  name: string;
  path: string;
  ram_mb: number;
  has_window: boolean;
  closable: boolean;
}

export interface Thermal {
  cpu_c: number | null;
  gpus: { name: string; celsius: number }[];
  /** Percent of the processor's base speed. */
  cpu_speed: number | null;
  limited: boolean;
}

export interface LoadSample {
  second: number;
  total: number;
  /** Percent of the fastest second so far. */
  speed: number;
  /** Raw work of this second, comparable only within one test. */
  work: number;
  cpu_c: number | null;
}

export interface LoadResult {
  drop: number;
  start_c: number | null;
  max_c: number | null;
}

export interface PingStats {
  ms: number | null;
  jitter: number | null;
  loss: number;
}

export interface DnsResult {
  /** Empty for a server that is not one of the well-known ones. */
  name: string;
  address: string;
  ms: number | null;
  current: boolean;
}

export interface NetReport {
  connection: { name: string; wifi: boolean; gateway: string | null; dns: string[] } | null;
  router: PingStats | null;
  internet: PingStats;
  dns: DnsResult[];
}

export interface Drive {
  letter: string;
  total: number;
  free: number;
}

export interface MapNode {
  name: string;
  size: number;
  is_file: boolean;
  children: MapNode[];
}

export interface DiskMap {
  root: MapNode;
  games: { name: string; path: string; size: number }[];
  old: { name: string; path: string; size: number; days: number }[];
  /** False: `days` only counts changes, not opening. */
  tracks_opening: boolean;
  skipped: number;
}

/** Capacity in mWh. */
export interface Battery {
  design: number;
  full: number;
}

export interface Stop {
  at: string;
  /** Blue screen code, 0 for a sudden power off. */
  code: number;
}

export interface AppCrash {
  name: string;
  crashes: number;
  hangs: number;
  last: string;
}

function channel<T>(cb: (v: T) => void): Channel<T> {
  const c = new Channel<T>();
  c.onmessage = cb;
  return c;
}

export const listStartup = () => invoke<StartupItem[]>("list_startup");
export const setStartup = (id: string, enabled: boolean) =>
  invoke<ApplyReport>("set_startup", { id, enabled });
export const getProfile = () => invoke<Profile | null>("get_profile");
export const setProfile = (profile: Profile | null) => invoke<void>("set_profile", { profile });
export const getGameMode = () => invoke<GameStatus>("get_game_mode");
export const setGameMode = (config: GameConfig) => invoke<void>("set_game_mode", { config });
export const listRunningApps = () => invoke<RunningApp[]>("list_running_apps");
export const readBattery = () => invoke<Battery | null>("read_battery");
export const readCrashes = () => invoke<{ stops: Stop[]; apps: AppCrash[] }>("read_crashes");
export const readThermal = () => invoke<Thermal>("read_thermal");
export const runLoadTest = (cb: (s: LoadSample) => void) =>
  invoke<LoadResult>("run_load_test", { onProgress: channel(cb) });
export const runNetTest = (cb: (percent: number) => void) =>
  invoke<NetReport>("run_net_test", { onProgress: channel(cb) });
export const listDrives = () => invoke<Drive[]>("list_drives");
export const mapDisk = (letter: string, cb: (bytes: number) => void) =>
  invoke<DiskMap>("map_disk", { letter, onProgress: channel(cb) });
export const revealPath = (path: string) => invoke<void>("reveal_path", { path });
