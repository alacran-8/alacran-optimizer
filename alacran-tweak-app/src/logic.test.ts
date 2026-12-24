import { describe, expect, it } from "vitest";
import type {
  CheckId,
  CheckResult,
  ScanReport,
  SessionSummary,
  SystemInfo,
  TweakView,
} from "./api";
import {
  stopDays,
  loadAdvice,
  relativeSpeed,
  errorKind, batteryBand, batteryLeft, diskKind, fold, rankMatches, stopKind, tempBand } from "./logic";
import {
  appendScanHistory,
  buildHealthStrip,
  categoriesWithTweaks,
  changedChecks,
  dropBand,
  dnsAdvice,
  netVerdict,
  squarify,
  chosenOptionId,
  formatMB,
  isBenchPhase,
  latestActiveSession,
  MAX_SCAN_HISTORY,
  CATEGORY_GROUPS,
  CATEGORY_IDS,
  groupOf,
  isExtra,
  isGone,
  scoreLine,
  oneClickTweaks,
  parseStoredScan,
  partialInfo,
  partitionChecks,
  pendingSelections,
  previousScanDeltas,
  projectedHealthAfterFix,
  SCAN_STEPS,
  scanFill,
  scanStepStates,
  scoreBand,
  scoreDelta,
  tagsFor,
  topIssue,
  toSelection,
  turnOnWarning,
  visibleTweaks,
  windowsLabel,
} from "./logic";

const info: SystemInfo = {
  build: 26100,
  revision: 1,
  display_version: "24H2",
  edition: "Professional",
  gpu_vendors: ["nvidia"],
  ram_gb: 16,
  is_laptop: false,
  interactive_sid: "S-1-5-21-1",
  other_browser: true,
};

function tw(id: string, extra: Partial<TweakView> = {}): TweakView {
  return {
    id,
    category: "network",
    title: { tr: id, en: id },
    description: { tr: "", en: "" },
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
    state: "not_applied",
    available: true,
    matched: 0,
    total: 1,
    undoable: false,
    active_option: null,
    ...extra,
  };
}

function chk(
  id: CheckId,
  status: CheckResult["status"],
  penalty: number,
): CheckResult {
  return { id, status, penalty, values: {}, items: [], fix: null };
}

const opt = (id: string) => ({ id, label: { tr: id, en: id }, ops: [] });

describe("logic", () => {
  it("every_category_is_in_exactly_one_menu_group", () => {
    const all = CATEGORY_GROUPS.flatMap((g) => g.members);
    expect([...all].sort()).toEqual([...CATEGORY_IDS].sort());
    expect(groupOf("usb")?.id).toBe("game");
  });

  it("recommended_filter_never_hides_something_that_is_on", () => {
    const risky = { in_one_click: false, risk: "caution" as const };
    expect(isExtra(tw("a", risky), false)).toBe(true);
    expect(isExtra(tw("b", { ...risky, state: "applied" }), false)).toBe(false);
    expect(isExtra(tw("c", { ...risky, state: "partial" }), false)).toBe(false);
    expect(isExtra(tw("d"), false)).toBe(false);
    const gone = tw("e", { ...risky, one_way: true, state: "applied" });
    expect([isGone(gone), isExtra(gone, false)]).toEqual([true, true]);
  });

  it("score_line_breaks_at_an_unmeasured_scan", () => {
    expect(scoreLine([50, 60, null, 100])).toHaveLength(2);
    expect(scoreLine([50, null, 100])).toEqual([[{ x: 0, y: 50 }], [{ x: 100, y: 0 }]]);
    expect(scoreLine([null, null])).toEqual([]);
  });

  it("one_click_list_takes_only_available_in_one_click_tweaks", () => {
    const views = [
      tw("a"),
      tw("b", { in_one_click: false }),
      tw("c", { available: false }),
      tw("d", { laptop: false }),
      tw("e", { risk: "caution" }),
    ];
    expect(oneClickTweaks(views, info).map((t) => t.id)).toEqual(["a", "d", "e"]);
    const laptop = { ...info, is_laptop: true };
    expect(oneClickTweaks(views, laptop).map((t) => t.id)).toEqual(["a", "e"]);
  });

  it("one_click_selection_carries_auto_selected_ram_option", () => {
    const ram = tw("ram", {
      auto_option: "ram_gb",
      options: [opt("4gb"), opt("8gb"), opt("16gb"), opt("32gb")],
      default_option: "8gb",
    });
    expect(toSelection(ram, info)).toEqual({ tweak_id: "ram", option_id: "16gb" });
    expect(chosenOptionId(ram, { ...info, ram_gb: 8 })).toBe("8gb");
    expect(chosenOptionId(ram, { ...info, ram_gb: 10 })).toBe("16gb");
    expect(chosenOptionId(ram, { ...info, ram_gb: 16 })).toBe("16gb");
    expect(chosenOptionId(ram, { ...info, ram_gb: 20 })).toBe("32gb");
    expect(chosenOptionId(ram, { ...info, ram_gb: 2 })).toBe("4gb");
    expect(chosenOptionId(ram, { ...info, ram_gb: 200 })).toBe("32gb");
    const plain = tw("p", { options: [opt("x"), opt("y")], default_option: "y" });
    expect(chosenOptionId(plain, info)).toBe("y");
    expect(chosenOptionId(tw("q", { options: [opt("x")] }), info)).toBe("x");
    expect(toSelection(tw("r"), info)).toEqual({ tweak_id: "r", option_id: null });
  });

  it("tags_follow_risk_one_way_and_reboot", () => {
    expect(tagsFor(tw("a", { new: true }))).toEqual([]);
    expect(
      tagsFor(
        tw("b", {
          risk: "caution",
          reboot: "required",
          one_way: true,
        }),
      ),
    ).toEqual(["caution", "one_way", "reboot"]);
    expect(tagsFor(tw("c", { reboot: "recommended" }))).toEqual(["reboot"]);
  });

  it("optional_tag_marks_usable_settings_outside_one_click", () => {
    expect(tagsFor(tw("a"))).toEqual([]);
    expect(tagsFor(tw("c", { in_one_click: false, available: false }))).toEqual([]);
    expect(tagsFor(tw("d", { in_one_click: false }))).toEqual(["optional"]);
    expect(tagsFor(tw("e", { laptop: false }), true)).toEqual(["optional"]);
    expect(tagsFor(tw("f", { laptop: false }), false)).toEqual([]);
  });

  it("partial_info_only_for_partial_state_with_counts", () => {
    expect(partialInfo(tw("a", { state: "partial", matched: 1, total: 3 }))).toEqual({
      x: 1,
      y: 3,
      rest: 2,
    });
    expect(partialInfo(tw("b", { state: "applied", matched: 3, total: 3 }))).toBeNull();
    expect(partialInfo(tw("c", { state: "partial", matched: 0, total: 0 }))).toBeNull();
  });

  it("turn_on_warning_covers_caution_and_one_way_in_one_confirm", () => {
    expect(turnOnWarning(tw("a"))).toBeNull();
    expect(turnOnWarning(tw("b", { risk: "caution" }))).toEqual({ caution: true, oneWay: false });
    expect(turnOnWarning(tw("c", { one_way: true }))).toEqual({ caution: false, oneWay: true });
    expect(turnOnWarning(tw("d", { risk: "caution", one_way: true }))).toEqual({
      caution: true,
      oneWay: true,
    });
  });

  it("sidebar_lists_categories_with_tweaks_in_fixed_order", () => {
    const views = [
      tw("a", { category: "privacy" }),
      tw("b", { category: "game" }),
      tw("c", { category: "network" }),
      tw("d", { category: "game" }),
      tw("e", { category: "internal" }),
    ];
    expect(categoriesWithTweaks(views)).toEqual(["network", "game", "privacy"]);
  });

  it("visible_tweaks_hide_other_gpu_vendors", () => {
    const views = [
      tw("n", { category: "gpu", vendor: "nvidia" }),
      tw("a", { category: "gpu", vendor: "amd", available: false }),
      tw("g", { category: "gpu" }),
      tw("x", { category: "cpu" }),
    ];
    expect(visibleTweaks(views, "gpu", info).map((t) => t.id)).toEqual(["n", "g"]);
  });

  it("pending_selections_only_contain_changed_rows", () => {
    const rows = [
      { id: "a", initialOn: false, on: true, initialOpt: null, opt: null },
      { id: "b", initialOn: false, on: false, initialOpt: null, opt: null },
      { id: "c", initialOn: true, on: true, initialOpt: "x", opt: "x" },
      { id: "d", initialOn: true, on: true, initialOpt: "x", opt: "y" },
      { id: "e", initialOn: false, on: true, initialOpt: "8gb", opt: "8gb" },
    ];
    expect(pendingSelections(rows)).toEqual([
      { tweak_id: "a", option_id: null },
      { tweak_id: "d", option_id: "y" },
      { tweak_id: "e", option_id: "8gb" },
    ]);
  });

  it("formats_megabytes_and_windows_label", () => {
    expect(formatMB(0)).toBe("0");
    expect(formatMB(1_572_864)).toBe("1.5");
    expect(formatMB(734_003_200)).toBe("700");
    expect(windowsLabel(info)).toBe("Windows 11 · 24H2");
    expect(windowsLabel({ ...info, build: 19045, display_version: "22H2" })).toBe(
      "Windows 10 · 22H2",
    );
  });
});

describe("scan logic", () => {
  it("partitions_checks_and_sorts_issues_by_penalty_descending", () => {
    const checks: CheckResult[] = [
      chk("disk_free", "warn", 6),
      chk("disk_health", "ok", 0),
      chk("startup_apps", "bad", 12),
      chk("memory", "unmeasured", 0),
      chk("refresh_rate", "bad", 8),
      chk("power_plan", "warn", 6),
    ];
    const part = partitionChecks(checks);
    expect(part.issues.map((c) => [c.id, c.penalty])).toEqual([
      ["startup_apps", 12],
      ["refresh_rate", 8],
      ["disk_free", 6],
      ["power_plan", 6],
    ]);
    expect(part.ok.map((c) => c.id)).toEqual(["disk_health"]);
    expect(part.unmeasured.map((c) => c.id)).toEqual(["memory"]);
    expect(topIssue(checks)?.id).toBe("startup_apps");
    expect(topIssue([chk("disk_health", "ok", 0)])).toBeNull();
  });

  it("computes_projected_health_after_fixing_an_issue", () => {
    const checks: CheckResult[] = [
      chk("startup_apps", "bad", 10),
      chk("refresh_rate", "bad", 8),
    ];
    expect(projectedHealthAfterFix(65, checks, "startup_apps")).toBe(75);
    expect(projectedHealthAfterFix(95, checks, "startup_apps")).toBe(100);
    // When raw penalties exceed 100 and health is clamped to 0:
    const heavy: CheckResult[] = [
      chk("disk_free", "bad", 30),
      chk("disk_health", "bad", 30),
      chk("startup_apps", "bad", 30),
      chk("memory", "bad", 25),
    ]; // total = 115
    expect(projectedHealthAfterFix(0, heavy, "disk_free")).toBe(15);
    expect(projectedHealthAfterFix(0, heavy, "memory")).toBe(10);
  });

  it("builds_100_slot_health_strip_with_exact_penalties", () => {
    const checks: CheckResult[] = [
      chk("startup_apps", "bad", 10),
      chk("refresh_rate", "bad", 8),
      chk("disk_free", "warn", 6),
      chk("disk_health", "ok", 0),
    ];
    const strip = buildHealthStrip(76, checks);
    expect(strip.healthy).toBe(76);
    expect(strip.segments.map((s) => [s.id, s.slots])).toEqual([
      ["startup_apps", 10],
      ["refresh_rate", 8],
      ["disk_free", 6],
    ]);
    const total = strip.healthy + strip.segments.reduce((a, s) => a + s.slots, 0);
    expect(total).toBe(100);
  });

  it("keeps_strip_total_at_100_when_penalties_exceed_100", () => {
    const heavy: CheckResult[] = [
      chk("disk_free", "bad", 25),
      chk("disk_health", "bad", 25),
      chk("startup_apps", "bad", 20),
      chk("memory", "bad", 20),
      chk("cpu_background", "bad", 15),
      chk("refresh_rate", "bad", 15),
      chk("power_plan", "warn", 10),
      chk("uptime", "warn", 5),
    ]; // sum = 135
    const strip = buildHealthStrip(0, heavy);
    expect(strip.healthy).toBe(0);
    const total = strip.healthy + strip.segments.reduce((a, s) => a + s.slots, 0);
    expect(total).toBe(100);
    expect(strip.segments.every((s) => s.slots >= 1)).toBe(true);
    // Larger penalties still receive >= slots than smaller ones
    expect(strip.segments[0].slots).toBeGreaterThanOrEqual(
      strip.segments[strip.segments.length - 1].slots,
    );
  });

  it("handles_clean_100_health_strip", () => {
    const strip = buildHealthStrip(100, [chk("disk_free", "ok", 0)]);
    expect(strip).toEqual({ healthy: 100, segments: [] });
  });

  it("tracks_17_scan_steps_and_bench_phase", () => {
    expect(SCAN_STEPS).toHaveLength(17);
    const initial = scanStepStates(null);
    expect(initial[0]).toBe("active");
    expect(initial[1]).toBe("pending");
    expect(isBenchPhase(null)).toBe(false);

    const mid = scanStepStates({ phase: "check", id: "memory", done: 4, total: 17 });
    expect(mid.slice(0, 4).every((s) => s === "done")).toBe(true);
    expect(mid[4]).toBe("active");
    expect(mid[5]).toBe("pending");
    expect(isBenchPhase({ phase: "check", id: "memory", done: 4, total: 17 })).toBe(false);

    const bench = scanStepStates({ phase: "bench", id: "cpu_single", done: 12, total: 17 });
    expect(bench.slice(0, 12).every((s) => s === "done")).toBe(true);
    expect(bench[12]).toBe("active");
    expect(isBenchPhase({ phase: "bench", id: "cpu_single", done: 12, total: 17 })).toBe(true);
  });

  it("fills_the_scan_steadily_without_jumping_back", () => {
    expect(scanFill(0, 0)).toBe(0);
    expect(scanFill(SCAN_STEPS.length, 0)).toBeCloseTo(1);
    let last = 0;
    for (let done = 0; done < SCAN_STEPS.length; done++) {
      for (let s = 0; s <= 30; s += 0.25) {
        const fill = scanFill(done, s);
        expect(fill).toBeGreaterThanOrEqual(last);
        expect(fill).toBeLessThanOrEqual(scanFill(done + 1, 0) + 1e-9);
        last = fill;
      }
    }
  });

  it("classifies_score_bands", () => {
    expect(scoreBand(85)).toBe("high");
    expect(scoreBand(80)).toBe("high");
    expect(scoreBand(79)).toBe("mid");
    expect(scoreBand(55)).toBe("mid");
    expect(scoreBand(54)).toBe("low");
  });
});

function sampleReport(): ScanReport {
  return {
    health: 78,
    power: 84,
    checks: [
      chk("disk_free", "warn", 6),
      chk("disk_health", "ok", 0),
    ],
    bench: [
      { id: "cpu_single", score: 85, value: 1900, unit: "pt" },
    ],
    hardware: {
      cpu: "AMD Ryzen 7 7800X3D",
      cores: 8,
      threads: 16,
      ram_gb: 32,
      gpus: ["NVIDIA GeForce RTX 4070 Ti"],
      system_disk: "Samsung SSD 990 PRO 1TB",
    },
    on_battery: false,
    busy: false,
    finished: "2026-12-01T10:00:00.000Z",
  };
}

describe("scan storage & diff logic", () => {
  it("parses_valid_stored_scan_and_caps_history", () => {
    const report = sampleReport();
    const history = Array.from({ length: MAX_SCAN_HISTORY + 2 }, (_, i) => ({
      at: `2026-12-01T10:${String(i).padStart(2, "0")}:00.000Z`,
      health: 70 + (i % 10),
      power: i === 2 ? null : 80,
    }));
    const raw = JSON.stringify({
      report,
      at: report.finished,
      history,
      dirty: true,
    });
    const parsed = parseStoredScan(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.dirty).toBe(true);
    expect(parsed?.at).toBe(report.finished);
    expect(parsed?.history).toHaveLength(MAX_SCAN_HISTORY);
  });

  it("rejects_corrupt_incomplete_or_legacy_stored_scan_silently", () => {
    expect(parseStoredScan(null)).toBeNull();
    expect(parseStoredScan("")).toBeNull();
    expect(parseStoredScan("{not-json")).toBeNull();
    expect(parseStoredScan("[]")).toBeNull();
    // Legacy shape without dirty/history
    expect(parseStoredScan(JSON.stringify({ report: sampleReport() }))).toBeNull();
    // Invalid date
    expect(
      parseStoredScan(
        JSON.stringify({
          report: sampleReport(),
          at: "not-a-date",
          history: [],
          dirty: false,
        }),
      ),
    ).toBeNull();
    // Score out of range
    const badScore = sampleReport();
    badScore.health = 150;
    expect(
      parseStoredScan(
        JSON.stringify({
          report: badScore,
          at: badScore.finished,
          history: [],
          dirty: false,
        }),
      ),
    ).toBeNull();
    // Invalid check id
    const badCheck = sampleReport();
    (badCheck.checks[0] as { id: string }).id = "unknown_check";
    expect(
      parseStoredScan(
        JSON.stringify({
          report: badCheck,
          at: badCheck.finished,
          history: [],
          dirty: false,
        }),
      ),
    ).toBeNull();
    // Invalid history entry
    expect(
      parseStoredScan(
        JSON.stringify({
          report: sampleReport(),
          at: "2026-12-01T10:00:00.000Z",
          history: [{ at: "2026-12-01T10:00:00.000Z", health: "bad", power: 80 }],
          dirty: false,
        }),
      ),
    ).toBeNull();
  });

  it("appends_scan_history_newest_first_up_to_limit", () => {
    let hist = appendScanHistory([], { at: "2026-12-01T10:00:00Z", health: 60, power: 70 });
    for (let i = 2; i <= 12; i++) {
      hist = appendScanHistory(hist, {
        at: `2026-12-${String(i).padStart(2, "0")}T10:00:00Z`,
        health: 60 + i,
        power: 70 + i,
      }, 10);
    }
    expect(hist).toHaveLength(10);
    expect(hist[0].health).toBe(72);
    expect(hist[9].health).toBe(63);
  });

  it("computes_score_deltas_only_when_both_scans_measured", () => {
    expect(scoreDelta(82, 74)).toBe(8);
    expect(scoreDelta(70, 75)).toBe(-5);
    expect(scoreDelta(80, 80)).toBe(0);
    expect(scoreDelta(null, 80)).toBeNull();
    expect(scoreDelta(80, null)).toBeNull();
    expect(scoreDelta(null, null)).toBeNull();

    expect(previousScanDeltas([])).toEqual({ health: null, power: null });
    expect(
      previousScanDeltas([{ at: "2026-12-02T10:00:00Z", health: 80, power: 85 }]),
    ).toEqual({ health: null, power: null });
    expect(
      previousScanDeltas([
        { at: "2026-12-02T10:00:00Z", health: 80, power: null },
        { at: "2026-12-01T10:00:00Z", health: 72, power: 85 },
      ]),
    ).toEqual({ health: 8, power: null });
    expect(
      previousScanDeltas([
        { at: "2026-12-02T10:00:00Z", health: 72, power: 85 },
        { at: "2026-12-01T10:00:00Z", health: 72, power: 90 },
      ]),
    ).toEqual({ health: 0, power: -5 });
  });

  it("picks_latest_non_reverted_non_internal_session", () => {
    const sessions: SessionSummary[] = [
      { id: "20261201-100000", created: "2026-12-01T10:00:00Z", count: 2, tweaks: [], reverted: false, internal: false },
      { id: "20261203-100000", created: "2026-12-03T10:00:00Z", count: 1, tweaks: [], reverted: false, internal: true },
      { id: "20261204-100000", created: "2026-12-04T10:00:00Z", count: 3, tweaks: [], reverted: true, internal: false },
      { id: "20261202-120000", created: "2026-12-02T12:00:00Z", count: 5, tweaks: [], reverted: false, internal: false },
    ];
    expect(latestActiveSession(sessions)?.id).toBe("20261202-120000");
    expect(latestActiveSession(sessions.filter((s) => s.reverted || s.internal))).toBeNull();
    expect(latestActiveSession([])).toBeNull();
  });
});

describe("before_after", () => {
  const stored = (extra: object) =>
    parseStoredScan(
      JSON.stringify({ report: sampleReport(), at: sampleReport().finished, history: [], dirty: false, ...extra }),
    );

  it("keeps_a_valid_before_scan_and_reads_older_data_without_one", () => {
    expect(stored({})?.before).toBeNull();
    expect(stored({ before: { health: 1 } })?.before).toBeNull();
    expect(stored({ before: sampleReport() })?.before?.health).toBe(sampleReport().health);
  });

  it("lists_only_checks_that_moved", () => {
    const before = sampleReport();
    const after = sampleReport();
    expect(changedChecks(before, after)).toEqual([]);
    const i = 0;
    before.checks[i] = { ...before.checks[i], id: "startup_apps", status: "warn", penalty: 6, values: { count: 14 } };
    after.checks[i] = { ...after.checks[i], id: "startup_apps", status: "ok", penalty: 0, values: { count: 8 } };
    expect(changedChecks(before, after).map((c) => c.after.id)).toEqual(["startup_apps"]);
    after.checks[i] = { ...after.checks[i], status: "unmeasured" };
    expect(changedChecks(before, after)).toEqual([]);
  });
});

describe("internet_test", () => {
  const ping = (ms: number | null, jitter = 1, loss = 0) => ({ ms, jitter, loss });

  it("blames_the_home_network_before_the_line", () => {
    expect(netVerdict({ router: ping(2), internet: ping(20) })).toBe("good");
    expect(netVerdict({ router: ping(40), internet: ping(60, 30, 5) })).toBe("router");
    expect(netVerdict({ router: ping(null, 0, 100), internet: ping(20) })).toBe("good");
    expect(netVerdict({ router: ping(2), internet: ping(20, 1, 5) })).toBe("loss");
    expect(netVerdict({ router: null, internet: ping(null, 0, 100) })).toBe("offline");
    // One missed or slow answer from the router alone is not a problem.
    expect(netVerdict({ router: ping(2, 1, 3.3), internet: ping(20) })).toBe("good");
    expect(netVerdict({ router: ping(40), internet: ping(20) })).toBe("good");
    expect(netVerdict({ router: ping(2, 1, 5), internet: ping(20, 1, 5) })).toBe("router");
  });

  it("recommends_dns_only_when_clearly_faster", () => {
    const dns = (now: number | null, other: number | null) => [
      { name: "", address: "192.168.1.1", ms: now, current: true },
      { name: "Cloudflare", address: "1.1.1.1", ms: other, current: false },
    ];
    expect(dnsAdvice(dns(40, 12))).toMatchObject({ note: "better", server: { address: "1.1.1.1" } });
    const fine = { note: "dnsFine", server: null };
    expect(dnsAdvice(dns(14, 12))).toEqual(fine);
    expect(dnsAdvice(dns(126, 107))).toEqual(fine);
    expect(dnsAdvice(dns(40, null))).toEqual(fine);
    expect(dnsAdvice(dns(null, 12))).toMatchObject({ note: "silent", server: { address: "1.1.1.1" } });
    expect(dnsAdvice(dns(null, null)).note).toBe("dnsNone");
    expect(dnsAdvice(dns(40, 12).slice(1)).note).toBe("dnsUnknown");
  });
});

describe("squarify", () => {
  it("fills_the_area_without_leaving_it", () => {
    const sizes = [402, 288, 96, 41, 28, 1];
    const boxes = squarify(sizes, 1000, 480);
    expect(boxes).toHaveLength(sizes.length);
    const total = sizes.reduce((a, b) => a + b, 0);
    boxes.forEach((r, i) => {
      expect((r.w * r.h) / (1000 * 480)).toBeCloseTo(sizes[i] / total, 6);
      expect(r.x + r.w).toBeLessThanOrEqual(1000.001);
      expect(r.y + r.h).toBeLessThanOrEqual(480.001);
    });
    expect(squarify([], 10, 10)).toEqual([]);
  });
});

describe("dropBand", () => {
  it("splits_at_10_and_25", () => {
    expect([9.9, 10, 25, 25.1].map(dropBand)).toEqual(["good", "normal", "normal", "bad"]);
  });
});

describe("disk kinds", () => {
  const file = (name: string, size: number) => ({ name, size, is_file: true, children: [] });
  const dir = (name: string, ...children: ReturnType<typeof file>[]) => ({
    name, size: children.reduce((a, c) => a + c.size, 0), is_file: false, children,
  });

  it("takes_the_kind_most_of_the_content_has", () => {
    expect(diskKind(dir("Mixed", file("a.mp4", 90), file("b.exe", 10)), ["Mixed"])).toBe("media");
    expect(diskKind(dir("Program Files", dir("Steam", file("x.bin", 80)) as never, file("y", 10)), ["Program Files"])).toBe("game");
  });

  it("inherits_from_the_folders_above", () => {
    expect(diskKind(file("x.bin", 1), ["Windows", "System32", "x.bin"])).toBe("windows");
    expect(diskKind(file("x.bin", 1), ["D", "x.bin"])).toBe("other");
  });

  it("knows_found_games_by_path", () => {
    expect(diskKind(dir("Hades", file("x", 1)), ["Stuff", "Hades"], [["Stuff", "Hades"]])).toBe("game");
  });
});

describe("search", () => {
  const items = [
    { id: "desc", fields: ["Ağ", "Fare hızı"] },
    { id: "title", fields: ["Fare ivmesi", ""] },
    { id: "no", fields: ["Güç planı", "tarife"] },
  ];
  it("title_first_and_only_word_starts", () => {
    expect(rankMatches(items, "fare").map((x) => x.id)).toEqual(["title", "desc"]);
  });
  it("ignores_turkish_letters_and_case", () => {
    expect(fold("IŞIK Güç İ")).toBe("isik guc i");
    expect(rankMatches(items, "GUC pla").map((x) => x.id)).toEqual(["no"]);
  });
  it("empty_query_finds_nothing", () => expect(rankMatches(items, "  ")).toEqual([]));
});

it("names the usual cause of a blue screen and the state of a battery", () => {
  expect([0, 0x116, 0x9f, 0x1a, 0x7a, 0x124, 0xef].map(stopKind)).toEqual(["power", "gpu", "driver", "memory", "disk", "hardware", "other"]);
  expect([79.9, 80, 94, 95].map(tempBand)).toEqual(["normal", "warm", "warm", "hot"]);
  expect(batteryLeft({ design: 100, full: 85 })).toBe(85);
  expect(batteryLeft({ design: 100, full: 104 })).toBe(100);
  expect([80, 79, 60, 59].map(batteryBand)).toEqual(["good", "normal", "normal", "bad"]);
});

describe("errorKind", () => {
  it("names the cause of errors the engine reports", () => {
    const cases: [string, ReturnType<typeof errorKind>][] = [
      ["reg:HKLM\\S\\v: cannot create/open HKLM\\S: Erişim engellendi. (os error 5)", "denied"],
      ["power:a/b: power setting not found: a/b: (0x80070002)", "missing"],
      ["kayıt farklı bir kullanıcıya ait: S-1-5-21", "otherUser"],
      ["kullanıcı oturumu bulunamadı", "noUser"],
      ["bcdedit /set {current} x yes failed: ...", "boot"],
      ["corrupt backup C:\\x.json: EOF", "backup"],
      ["cannot write C:\\x: (os error 112)", "full"],
      ["cannot open x (os error 32)", "inUse"],
      ["cannot open x (os error 53)", null],
      ["something else", null],
    ];
    for (const [text, kind] of cases) expect(errorKind(text), text).toBe(kind);
  });
});

describe("tool charts", () => {
  it("does not call cooling fine when the test ran very hot", () => {
    expect(loadAdvice({ drop: 6, max_c: 102 })).toBe("hot");
    expect(loadAdvice({ drop: 6, max_c: 80 })).toBe("good");
    expect(loadAdvice({ drop: 6, max_c: null })).toBe("good");
    expect(loadAdvice({ drop: 30, max_c: 102 })).toBe("bad");
  });

  it("shows a slow start as slow once a faster second follows", () => {
    expect(relativeSpeed([40, 50, 25])).toEqual([80, 100, 50]);
    expect(relativeSpeed([0, 0])).toEqual([0, 0]);
  });

  it("puts stops on their local day and ignores older ones", () => {
    const now = new Date(2026, 11, 25, 9);
    const at = (d: number, hour: number) => new Date(2026, 11, d, hour).toISOString();
    const days = stopDays([at(25, 1), at(24, 23), at(24, 2), new Date(2026, 10, 25).toISOString()], now);
    expect(days).toHaveLength(30);
    expect(days.flatMap((hit, i) => (hit ? [i] : []))).toEqual([28, 29]);
  });
});
