// DEV ONLY: fake backend for previewing the UI in a plain browser (no Tauri).
// main.ts imports this only when import.meta.env.DEV is true, so production
// builds never contain it. Nothing here touches the system.
//
// URL flags: ?mockErr=system_protection_off | restore_point_failed | internal
// (first apply fails with that code), ?mockLaptop=1, ?mockLang=en,
// ?mockScan=good | bad | partial | error.
import type { Channel } from "@tauri-apps/api/core";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type {
  ApplyReport,
  BenchResult,
  CheckResult,
  DiskMap,
  GameConfig,
  Hardware,
  MapNode,
  RevertReport,
  ScanProgress,
  ScanReport,
  Selection,
  SessionSummary,
  Settings,
  StartupItem,
  SystemInfo,
  Tweak,
  TweakView,
} from "../api";
import { SCAN_STEPS } from "../logic";
import realCatalog from "../../catalog/new.json";

const params = new URLSearchParams(location.search);

const info: SystemInfo = {
  build: 26100,
  revision: 7462,
  display_version: "24H2",
  edition: "Professional",
  gpu_vendors: ["nvidia"],
  ram_gb: 16,
  is_laptop: params.get("mockLaptop") === "1",
  interactive_sid: "S-1-5-21-MOCK",
  other_browser: params.get("mockOnlyEdge") !== "1",
};

const txt = (tr: string, en: string) => ({ tr, en });

function base(t: Partial<Tweak> & Pick<Tweak, "id" | "category" | "title" | "description">): Tweak {
  return {
    risk: "safe",
    in_one_click: true,
    new: false,
    reboot: "none",
    one_way: false,
    min_build: 19044,
    max_build: null,
    vendor: null,
    laptop: null,
    caution_note: null,
    ops: [],
    options: [],
    default_option: null,
    auto_option: null,
    ...t,
  };
}

/** Extra demo rows so every tag / control kind is visible (mock-only ids). */
const demo: Tweak[] = [
  base({
    id: "mock_demo_nagle",
    category: "network",
    title: txt("Nagle algoritmasını kapat", "Disable Nagle's algorithm"),
    description: txt(
      "Küçük paketler beklemeden gönderilir, oyunlarda ping dalgalanması azalır.",
      "Small packets are sent without waiting, so ping jitter drops in games.",
    ),
  }),
  base({
    id: "mock_demo_ipv6",
    category: "network",
    risk: "caution",
    in_one_click: false,
    reboot: "required",
    title: txt("IPv6'yı kapat", "Disable IPv6"),
    description: txt(
      "Bazı ağlarda faydalı, bazılarında internet bağlantısını bozabilir.",
      "Helps on some networks, can break the connection on others.",
    ),
    caution_note: txt(
      "IPv6 gerektiren ağlarda (bazı fiber ve mobil bağlantılar) internet çalışmayabilir.",
      "On networks that need IPv6 (some fibre and mobile links) the internet may stop working.",
    ),
  }),
  base({
    id: "mock_demo_svchost",
    category: "performance",
    title: txt("Svchost bölme eşiği", "Svchost split threshold"),
    description: txt(
      "Servislerin RAM miktarına göre gruplanmasını ayarlar; işlem sayısını azaltır.",
      "Groups services by installed RAM to cut the number of processes.",
    ),
    auto_option: "ram_gb",
    default_option: "8gb",
    options: ["4gb", "8gb", "16gb", "32gb"].map((id) => ({
      id,
      label: txt(id.toUpperCase(), id.toUpperCase()),
      ops: [],
    })),
  }),
  base({
    id: "mock_demo_nv",
    category: "gpu",
    vendor: "nvidia",
    title: txt("NVIDIA telemetrisini kapat", "Disable NVIDIA telemetry"),
    description: txt("NVIDIA sürücüsünün veri toplama görevlerini kapatır.", "Turns off the NVIDIA driver telemetry tasks."),
  }),
  base({
    id: "mock_demo_amd",
    category: "gpu",
    vendor: "amd",
    title: txt("AMD ULPS kapat", "Disable AMD ULPS"),
    description: txt("Gizli (AMD yok).", "Hidden (no AMD GPU)."),
  }),
  base({
    id: "mock_demo_temp",
    category: "cleanup",
    one_way: true,
    title: txt("Geçici dosyaları temizle", "Clean temporary files"),
    description: txt(
      "Kullanıcı ve Windows geçici klasörlerini boşaltır.",
      "Empties the user and Windows temp folders.",
    ),
  }),
  base({
    id: "mock_demo_sticky",
    category: "input",
    title: txt("Yapışkan tuş kısayollarını kapat", "Disable sticky keys shortcuts"),
    description: txt(
      "Oyunda Shift'e 5 kez basınca çıkan pencereyi engeller.",
      "Stops the window that pops up after pressing Shift 5 times in a game.",
    ),
  }),
  base({
    id: "mock_demo_mouse",
    category: "input",
    reboot: "recommended",
    title: txt("Fare veri kuyruğu", "Mouse data queue size"),
    description: txt("Fare girişinin arabellek boyutu.", "Buffer size of mouse input."),
    in_one_click: false,
    default_option: "16",
    options: ["14", "16", "20"].map((id) => ({ id, label: txt(id, id), ops: [] })),
  }),
];

/** Demo states: one applied row and one partly applied row (1 of 3 values). */
function mockState(id: string): Pick<TweakView, "state" | "matched" | "total" | "undoable" | "active_option"> {
  if (id === "mock_demo_nagle") return { state: "applied", matched: 2, total: 2, undoable: true, active_option: null };
  if (id === "mock_demo_sticky") return { state: "partial", matched: 1, total: 3, undoable: false, active_option: null };
  return { state: "not_applied", matched: 0, total: 1, undoable: false, active_option: null };
}

let views: TweakView[] = [
  ...(realCatalog.tweaks as unknown as Partial<Tweak>[]).map((t) =>
    base(t as Tweak),
  ),
  ...demo,
].map((t) => ({
  ...t,
  ...mockState(t.id),
  available:
    info.build >= t.min_build &&
    (t.max_build === null || info.build <= t.max_build) &&
    (t.vendor === null || info.gpu_vendors.includes(t.vendor)),
}));

interface MockSession extends Omit<SessionSummary, "tweaks"> {
  ids: string[];
}
const sessions: MockSession[] = [
  {
    id: "20261116-201500",
    created: "2026-11-16T20:15:00Z",
    count: 1,
    reverted: false,
    internal: false,
    ids: ["mock_demo_nagle"],
  },
  {
    id: "20261116-201459",
    created: "2026-11-16T20:14:59Z",
    count: 1,
    reverted: false,
    internal: true,
    ids: [],
  },
  { id: "20261110-093000", created: "2026-11-10T09:30:00Z", count: 4, reverted: true, internal: false, ids: [] },
];
let settings: Settings = {
  lang: params.get("mockLang") === "en" ? "en" : "tr",
  tray: false,
};
let pendingError = params.get("mockErr");
/** ?mockFail=1: some changes of an apply or undo fail. */
const mockFail = params.has("mockFail");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function stamp(): { id: string; created: string } {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return {
    id: `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`,
    created: d.toISOString(),
  };
}

async function apply(sel: Selection[], force: boolean, channel: unknown): Promise<ApplyReport> {
  await wait(1600);
  if (pendingError && !(force && pendingError === "restore_point_failed")) {
    const code = pendingError;
    if (code !== "system_protection_off") pendingError = null;
    throw { code, message: `mock ${code}` };
  }
  await steps(channel, sel.length, (i) => ({ tweak_id: sel[i - 1].tweak_id, done: i - 1, total: sel.length }));
  const picked = views.filter((v) => sel.some((s) => s.tweak_id === v.id));
  const ok = picked.filter((v) => v.available);
  views = views.map((v) =>
    ok.includes(v)
      ? {
          ...v,
          state: "applied",
          matched: v.total,
          undoable: true,
          active_option: sel.find((x) => x.tweak_id === v.id)?.option_id ?? null,
        }
      : v,
  );
  const s = stamp();
  sessions.unshift({
    ...s,
    count: ok.length,
    reverted: false,
    internal: false,
    ids: ok.map((v) => v.id),
  });
  return {
    session_id: s.id,
    applied: ok.length,
    skipped: picked.length - ok.length,
    failed: mockFail
      ? ok.slice(0, 2).flatMap((v, i): [string, string][] =>
          i
            ? [[v.id, "svc:Demo: service not found: Demo"]]
            : ["a", "b"].map((n) => [
                v.id,
                `reg:HKLM\\SOFTWARE\\Demo\\${n}: cannot create/open HKLM\\SOFTWARE\\Demo: Erişim engellendi. (os error 5)`,
              ]),
        )
      : [],
    blocked: ok
      .filter((v) => v.id === "mock_demo_svchost")
      .map((v) => [v.id, "task:\\Microsoft\\Windows\\PI\\Sqm-Tasks"]),
    one_way: ok.filter((v) => v.one_way).length,
    reboot: ok.some((v) => v.reboot === "required")
      ? "required"
      : ok.some((v) => v.reboot === "recommended")
        ? "recommended"
        : "none",
    bytes_freed: ok.some((v) => v.category === "cleanup") ? 734_003_200 : 0,
  };
}

async function revert(filter: (id: string) => boolean, channel: unknown): Promise<RevertReport> {
  const ids = sessions.filter((s) => !s.reverted).flatMap((s) => s.ids.filter(filter));
  await steps(channel, ids.length, (i) => ({ tweak_id: ids[i - 1], done: i - 1, total: ids.length }));
  let reverted = 0;
  for (const s of sessions) {
    if (s.reverted) continue;
    const hit = s.ids.filter(filter);
    reverted += hit.length;
    s.ids = s.ids.filter((id) => !filter(id));
    views = views.map((v) =>
      hit.includes(v.id) ? { ...v, state: "not_applied", matched: 0, undoable: false, active_option: null } : v,
    );
    if (!s.ids.length) s.reverted = true;
  }
  if (!mockFail) return { reverted, skipped_newer: [], failed: [], tweaks: {} };
  const [a, b] = views.map((v) => v.id);
  return {
    reverted,
    skipped_newer: ["reg:HKCU\\Software\\Demo\\x"],
    failed: [["power:demo/sub/set", "something unexpected"]],
    tweaks: { "reg:HKCU\\Software\\Demo\\x": a, "power:demo/sub/set": b },
  };
}

// ---- Mock scan -------------------------------------------------------------

const mockHardware: Hardware = {
  cpu: "AMD Ryzen 7 7800X3D",
  cores: 8,
  threads: 16,
  ram_gb: 32,
  gpus: ["NVIDIA GeForce RTX 4070 Ti"],
  system_disk: "Samsung SSD 990 PRO 1TB",
};

function mockReport(mode: string): ScanReport {
  const finished = new Date().toISOString();

  if (mode === "good") {
    const checks: CheckResult[] = [
      { id: "disk_free", status: "ok", penalty: 0, values: { free_gb: 312, total_gb: 931, free_pct: 34 }, items: [], fix: null },
      { id: "disk_health", status: "ok", penalty: 0, values: { disk: "Samsung SSD 990 PRO 1TB", state: "healthy" }, items: [], fix: null },
      { id: "startup_apps", status: "ok", penalty: 0, values: { count: 3 }, items: ["Discord", "Steam", "NVIDIA App"], fix: null },
      { id: "memory", status: "ok", penalty: 0, values: { used_pct: 32, total_gb: 32, top_name: "chrome.exe", top_mb: 1420 }, items: [], fix: null },
      { id: "cpu_background", status: "ok", penalty: 0, values: { load_pct: 4, top_name: "System", top_pct: 1 }, items: [], fix: null },
      { id: "refresh_rate", status: "ok", penalty: 0, values: { current: 240, max: 240 }, items: [], fix: null },
      { id: "power_plan", status: "ok", penalty: 0, values: { plan: "high" }, items: [], fix: null },
      { id: "pending_reboot", status: "ok", penalty: 0, values: { pending: 0 }, items: [], fix: null },
      { id: "uptime", status: "ok", penalty: 0, values: { days: 1 }, items: [], fix: null },
      { id: "device_errors", status: "ok", penalty: 0, values: { count: 0 }, items: [], fix: null },
      { id: "gpu_driver", status: "ok", penalty: 0, values: { months: 2, date: "2026-10-20" }, items: [], fix: null },
      { id: "memory_speed", status: "ok", penalty: 0, values: { current: 6000, max: 6000 }, items: [], fix: null },
    ];
    const bench: BenchResult[] = [
      { id: "cpu_single", score: 92, value: 2180, unit: "pt" },
      { id: "cpu_multi", score: 88, value: 16420, unit: "pt" },
      { id: "memory", score: 84, value: 54.2, unit: "GB/s" },
      { id: "disk_read", score: 95, value: 6820, unit: "MB/s" },
      { id: "disk_write", score: 91, value: 5940, unit: "MB/s" },
    ];
    return {
      health: 100,
      power: 90,
      checks,
      bench,
      hardware: mockHardware,
      on_battery: false,
      busy: false,
      finished,
    };
  }

  if (mode === "partial") {
    const checks: CheckResult[] = [
      { id: "disk_free", status: "warn", penalty: 6, values: { free_gb: 42, total_gb: 500, free_pct: 8 }, items: [], fix: "storage" },
      { id: "disk_health", status: "unmeasured", penalty: 0, values: {}, items: [], fix: null },
      { id: "startup_apps", status: "bad", penalty: 10, values: { count: 14 }, items: ["Spotify", "Steam", "Discord", "Epic Games", "OneDrive", "Adobe Update", "Razer Synapse", "iCUE", "Vanguard", "Overwolf", "Medal", "Teams", "Wallpaper Engine", "Xbox"], fix: "startup_apps" },
      { id: "memory", status: "unmeasured", penalty: 0, values: {}, items: [], fix: null },
      { id: "cpu_background", status: "unmeasured", penalty: 0, values: {}, items: [], fix: null },
      { id: "refresh_rate", status: "unmeasured", penalty: 0, values: {}, items: [], fix: null },
      { id: "power_plan", status: "unmeasured", penalty: 0, values: {}, items: [], fix: null },
      { id: "pending_reboot", status: "ok", penalty: 0, values: { pending: 0 }, items: [], fix: null },
      { id: "uptime", status: "ok", penalty: 0, values: { days: 2 }, items: [], fix: null },
      { id: "device_errors", status: "unmeasured", penalty: 0, values: {}, items: [], fix: null },
      { id: "gpu_driver", status: "unmeasured", penalty: 0, values: {}, items: [], fix: null },
      { id: "memory_speed", status: "unmeasured", penalty: 0, values: {}, items: [], fix: null },
    ];
    const bench: BenchResult[] = [
      { id: "cpu_single", score: 78, value: 1840, unit: "pt" },
      { id: "cpu_multi", score: 74, value: 13200, unit: "pt" },
      { id: "memory", score: null, value: null, unit: "GB/s" },
      { id: "disk_read", score: 62, value: 3120, unit: "MB/s" },
      { id: "disk_write", score: 58, value: 2640, unit: "MB/s" },
    ];
    return {
      health: null,
      power: null,
      checks,
      bench,
      hardware: mockHardware,
      on_battery: true,
      busy: true,
      finished,
    };
  }

  // Default / "bad"
  const checks: CheckResult[] = [
    { id: "disk_free", status: "warn", penalty: 6, values: { free_gb: 34, total_gb: 931, free_pct: 4 }, items: [], fix: "storage" },
    { id: "disk_health", status: "ok", penalty: 0, values: { disk: "Samsung SSD 990 PRO 1TB", state: "healthy" }, items: [], fix: null },
    {
      id: "startup_apps",
      status: "bad",
      penalty: 10,
      values: { count: 14 },
      items: [
        "Discord",
        "Steam",
        "Epic Games Launcher",
        "Spotify",
        "OneDrive",
        "Razer Synapse",
        "Overwolf",
        "Medal",
        "Adobe Creative Cloud",
        "Microsoft Teams",
        "Xbox App",
        "Wallpaper Engine",
        "Logitech G HUB",
        "EA App",
      ],
      fix: "startup_apps",
    },
    { id: "memory", status: "warn", penalty: 6, values: { used_pct: 84, total_gb: 16, top_name: "chrome.exe", top_mb: 4820 }, items: ["chrome.exe", "Discord.exe", "Overwolf.exe"], fix: "task_manager" },
    { id: "cpu_background", status: "ok", penalty: 0, values: { load_pct: 8, top_name: "System", top_pct: 2 }, items: [], fix: null },
    { id: "refresh_rate", status: "bad", penalty: 8, values: { current: 60, max: 165 }, items: ["MSI G274QPF (60 Hz / 165 Hz)"], fix: "display" },
    { id: "power_plan", status: "warn", penalty: 5, values: { plan: "power_saver" }, items: [], fix: "power" },
    { id: "pending_reboot", status: "ok", penalty: 0, values: { pending: 0 }, items: [], fix: null },
    { id: "uptime", status: "ok", penalty: 0, values: { days: 2 }, items: [], fix: null },
    { id: "device_errors", status: "unmeasured", penalty: 0, values: {}, items: [], fix: null },
    { id: "gpu_driver", status: "warn", penalty: 3, values: { months: 19, date: "2025-05-12" }, items: [], fix: "driver_nvidia" },
    { id: "memory_speed", status: "warn", penalty: 4, values: { current: 2133, max: 3200 }, items: [], fix: null },
  ];
  const bench: BenchResult[] = [
    { id: "cpu_single", score: 84, value: 1960, unit: "pt" },
    { id: "cpu_multi", score: 79, value: 14850, unit: "pt" },
    { id: "memory", score: 72, value: 44.8, unit: "GB/s" },
    { id: "disk_read", score: 89, value: 6150, unit: "MB/s" },
    { id: "disk_write", score: 81, value: 5210, unit: "MB/s" },
  ];
  return {
    health: 58,
    power: 81,
    checks,
    bench,
    hardware: mockHardware,
    on_battery: info.is_laptop,
    busy: false,
    finished,
  };
}

let scanRunning = false;
let scanCancelRequested = false;

async function mockRunScan(channel?: Channel<ScanProgress>): Promise<ScanReport> {
  if (scanRunning) {
    throw { code: "scan_running", message: "Tarama zaten çalışıyor." };
  }
  const mode = params.get("mockScan") ?? "bad";
  scanRunning = true;
  scanCancelRequested = false;
  try {
    for (let i = 0; i < SCAN_STEPS.length; i++) {
      if (scanCancelRequested) {
        throw { code: "scan_cancelled", message: "Tarama durduruldu." };
      }
      const step = SCAN_STEPS[i];
      if (mode === "error" && i === 4) {
        await wait(150);
        throw { code: "internal", message: "mock scan error at step 5" };
      }
      channel?.onmessage?.({
        phase: step.phase,
        id: step.id,
        done: i,
        total: SCAN_STEPS.length,
      });
      await wait(150);
      if (scanCancelRequested) {
        throw { code: "scan_cancelled", message: "Tarama durduruldu." };
      }
      channel?.onmessage?.({
        phase: step.phase,
        id: step.id,
        done: i + 1,
        total: SCAN_STEPS.length,
      });
    }
    return mockReport(mode);
  } finally {
    scanRunning = false;
    scanCancelRequested = false;
  }
}

const startup: StartupItem[] = [
  ["Discord", true], ["Steam", true], ["Spotify", true], ["OneDrive", false], ["SecurityHealth", true],
].map(([name, enabled]) => ({
  id: `hkcu|${name}`,
  name: name as string,
  label: name === "Steam" ? "Steam Client Bootstrapper" : (name as string),
  publisher: name === "Discord" ? null : `${name} Inc.`,
  command: `"C:\\Program Files\\${name}\\${name}.exe" --autostart`,
  enabled: enabled as boolean,
  all_users: false,
  locked: name === "SecurityHealth",
}));

let game: GameConfig = { enabled: true, close: ["Discord.exe"], games: [] };

const GB = 1024 ** 3;
const folder = (name: string, gb: number, children: MapNode[] = []): MapNode => ({
  name,
  size: gb * GB,
  is_file: false,
  children,
});
const diskMap: DiskMap = {
  root: folder("C:", 912, [
    folder("SteamLibrary", 402, [folder("Baldurs Gate 3", 148), folder("Cyberpunk 2077", 92), folder("Hades II", 12)]),
    folder("Users", 288, [folder("me", 280, [folder("Videos", 170), folder("Downloads", 64)])]),
    folder("Windows", 41),
    folder("Program Files", 96),
    folder("ProgramData", 28),
  ]),
  games: [
    { name: "Baldurs Gate 3", path: "C:\\SteamLibrary\\steamapps\\common\\Baldurs Gate 3", size: 148 * GB },
    { name: "Cyberpunk 2077", path: "C:\\SteamLibrary\\steamapps\\common\\Cyberpunk 2077", size: 92 * GB },
  ],
  old: [{ name: "yedek-2024.zip", path: "C:\\Users\\Alacran\\Downloads\\yedek-2024.zip", size: 38 * GB, days: 412 }],
  tracks_opening: true,
  skipped: 7,
};

async function steps(channel: unknown, n: number, make: (i: number) => unknown): Promise<void> {
  scanCancelRequested = false;
  for (let i = 1; i <= n; i++) {
    await wait(120);
    if (scanCancelRequested) throw { code: "scan_cancelled", message: "stopped" };
    (channel as Channel<unknown> | undefined)?.onmessage?.(make(i));
  }
}

export function installMock(): void {
  mockWindows("main");
  mockIPC(async (cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case "is_dry_run":
        return true;
      case "get_system_info":
        return info;
      case "check_drift":
        return params.get("mockDrift") ? views.filter((v) => v.options.length === 0).slice(0, 4).map((v) => ({ tweak_id: v.id })) : [];
      case "get_catalog":
        return views;
      case "apply_tweaks":
        return apply(a.selections as Selection[], false, a.onProgress);
      case "apply_tweaks_force":
        return apply(a.selections as Selection[], true, a.onProgress);
      case "enable_protection":
        if (pendingError === "system_protection_off") pendingError = null;
        return null;
      case "list_sessions":
        return {
          sessions: sessions.map(({ ids, ...s }) => ({ ...s, tweaks: ids })),
          broken: [["20260101-000000.json", "mock: expected value at line 1 column 20"]],
        };
      case "revert_session": {
        const s = sessions.find((x) => x.id === a.id);
        const ids = new Set(s?.ids ?? []);
        const rep = await revert((id) => ids.has(id), a.onProgress);
        if (s) s.reverted = true;
        return rep;
      }
      case "revert_all":
        return revert(() => true, a.onProgress);
      case "revert_category":
        return revert((id) => views.find((v) => v.id === id)?.category === a.category, a.onProgress);
      case "revert_tweak":
        return revert((id) => id === a.id, a.onProgress);
      case "save_card":
        return undefined;
      case "run_scan":
        return mockRunScan(a.onProgress as Channel<ScanProgress> | undefined);
      case "cancel_scan":
        scanCancelRequested = true;
        return null;
      case "open_fix":
      case "run_tool":
      case "open_link":
        console.info("[mock]", cmd, a);
        return null;
      case "list_startup":
        return startup;
      case "set_startup":
        await wait(150);
        return { applied: 1, skipped: 0, failed: [], blocked: [], one_way: 0, bytes_freed: 0, reboot: "none" };
      case "get_profile":
      case "set_profile":
        return null;
      case "get_game_mode":
        return { config: game, playing: null, closed: [] };
      case "set_game_mode":
        game = a.config as GameConfig;
        return null;
      case "list_running_apps":
        return [
          { name: "Discord", path: "C:\\Users\\me\\AppData\\Local\\Discord\\Discord.exe", ram_mb: 612, has_window: true, closable: true },
          { name: "Spotify", path: "C:\\Users\\me\\AppData\\Roaming\\Spotify\\Spotify.exe", ram_mb: 340, has_window: true, closable: true },
        ];
      case "read_battery":
        return { design: 87395, full: 74459 };
      case "read_crashes":
        return {
          stops: [{ at: "2026-12-20T19:04:00Z", code: 0x116 }, { at: "2026-12-11T08:30:00Z", code: 0 }],
          apps: [{ name: "game.exe", crashes: 3, hangs: 1, last: "2026-12-23T16:21:04Z" }],
        };
      case "read_thermal":
        return { cpu_c: 71.4, gpus: [{ name: "NVIDIA GeForce RTX 5080 Laptop GPU", celsius: 58 }], cpu_speed: 164, limited: false };
      case "run_load_test":
        await steps(a.onProgress, 10, (i) => ({ second: i, total: 10, speed: 100 - i, work: 100 - i, cpu_c: 70 + i }));
        return { drop: 14, start_c: 71, max_c: 96 };
      case "run_net_test":
        await steps(a.onProgress, 10, (i) => i * 10);
        return {
          connection: { name: "Wi-Fi", wifi: true, gateway: "192.168.1.1", dns: ["192.168.1.1"] },
          router: { ms: 3, jitter: 1, loss: 0 },
          internet: { ms: 24, jitter: 2, loss: 0 },
          dns: [
            { name: "", address: "192.168.1.1", ms: 38, current: true },
            { name: "Cloudflare", address: "1.1.1.1", ms: 14, current: false },
            { name: "Google", address: "8.8.8.8", ms: 22, current: false },
            { name: "Quad9", address: "9.9.9.9", ms: null, current: false },
          ],
        };
      case "list_drives":
        return [
          { letter: "C:", total: 1000 * GB, free: 88 * GB },
          { letter: "D:", total: 2000 * GB, free: 1210 * GB },
        ];
      case "map_disk":
        await steps(a.onProgress, 10, (i) => i * 91 * GB);
        return diskMap;
      case "reveal_path":
        console.info("[mock]", cmd, a);
        return null;
      case "get_settings":
        return settings;
      case "set_settings":
        settings = a.settings as Settings;
        return null;
      default:
        // window plugin calls (minimise/close/drag) and anything else
        return null;
    }
  });
}
