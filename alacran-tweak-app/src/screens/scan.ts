// Scan ("Bilgisayarım"): 3 states — unscanned, scanning, result.
import {
  type CheckId,
  type SystemInfo,
  type TweakView,
} from "../api";
import { errorText } from "../apply";
import { scoreHistory } from "../components/history";
import { pcView } from "../components/pc";
import { copyScoreCard, saveScoreCard } from "../components/scorecard";
import { toast } from "../components/toast";
import {
  catalogViews,
  getScanState,
  lockWhileBusy,
  onScanChange,
  startScan,
  stopScan,
  systemInfo,
  type ScanState,
} from "../data";
import { button, h, ic } from "../dom";
import { getLang, t } from "../i18n";
import { icon } from "../icons";
import {
  buildHealthStrip,
  changedChecks,
  isBenchPhase,
  partitionChecks,
  previousScanDeltas,
  projectedHealthAfterFix,
  SCAN_STEPS,
  scanStepStates,
  scoreBand,
  scoreDelta,
  topIssue,
  type StepState,
} from "../logic";
import { pageHead, withSidebar } from "./layout";
import {
  capitalize,
  checkFinding,
  fixButton,
  formatDate,
  hardwareMeta,
  healthPc,
  POWER_NOISE,
  powerMeter,
  progressPc,
  recommendedButton,
  scanDeltaText,
  scanErrorNotice,
  scanStaleNotice,
} from "./shared";

// ---- State 1: Unscanned ----------------------------------------------------

function renderIdle(
  info: SystemInfo,
  views: TweakView[],
  error: string | null,
): HTMLElement {
  const scanBtn = lockWhileBusy(
    button("btn btn-primary btn-lg", [ic("scan"), t("home.scanStart")], () => {
      void startScan();
    }),
  );

  const pc = pcView(info.is_laptop, null, "pc-idle");
  pc.set(46, "ember");
  return h(
    "div",
    "scan-idle",
    hardwareMeta(info),
    error ? scanErrorNotice(error) : null,
    h(
      "div",
      "scan-hero",
      h(
        "div",
        "scan-hero-tx",
        h("p", "scan-intro", t("home.scanIntro")),
        h("div", "scan-actions", scanBtn, recommendedButton(views, info)),
      ),
      pc.el,
    ),
    h("div", "step-columns plan", plannedSteps("check"), plannedSteps("bench")),
  );
}

/** What the scan will look at, shown before the first run. */
function plannedSteps(phase: "check" | "bench"): HTMLElement {
  return h(
    "div",
    "step-col",
    h("h4", "section-label", t(phase === "check" ? "scan.phaseCheck" : "scan.phaseBench")),
    h(
      "ul",
      "plan-list",
      ...SCAN_STEPS.filter((s) => s.phase === phase).map((s) =>
        h("li", "", t(`scan.step.${s.phase}.${s.id}`)),
      ),
    ),
  );
}

// ---- State 2: Scanning (in-place updates preserve Stop button focus) -------

type RunningState = Extract<ScanState, { kind: "running" }>;

interface RunningView {
  el: HTMLElement;
  update: (state: RunningState) => void;
}

function stepMeta(st: StepState): { iconName: string; label: string } {
  if (st === "done") return { iconName: "check", label: t("scan.stateDone") };
  if (st === "active") return { iconName: "dot", label: t("scan.stateActive") };
  return { iconName: "minus", label: t("scan.statePending") };
}

function createRunningView(initial: RunningState, info: SystemInfo): RunningView {
  const stopLabel = h("span", "", "");
  const stopBtn = button(
    "btn btn-danger-soft btn-sm",
    [ic("stop"), stopLabel],
    () => void stopScan(),
  );

  const countEl = h("span", "num scan-run-count");
  countEl.setAttribute("role", "status");
  const pc = progressPc(info, "pc-sm");
  const benchWarn = h("div", "notice warn", ic("warn"), h("span", "", t("scan.benchWarning")));

  const checkList = h("ol", "step-list");
  const benchList = h("ol", "step-list");

  const prevStates: (StepState | null)[] = SCAN_STEPS.map(() => null);
  const stepRefs = SCAN_STEPS.map((step) => {
    const icEl = h("span", "step-ic");
    // The icon and the highlighted row show it; the words are for screen readers.
    const statusEl = h("span", "sr-only");
    const li = h(
      "li",
      "step-item",
      icEl,
      h("span", "step-name", t(`scan.step.${step.phase}.${step.id}`)),
      statusEl,
    );
    if (step.phase === "check") checkList.append(li);
    else benchList.append(li);
    return { li, icEl, statusEl };
  });

  const el = h(
    "div",
    "scan-running",
    h(
      "div",
      "hero scan-run-head",
      pc.el,
      h(
        "div",
        "hero-tx",
        h("h3", "hero-title", t("scan.runningTitle")),
        countEl,
        benchWarn,
        h("div", "scan-actions", stopBtn),
      ),
    ),
    h(
      "div",
      "step-columns plan",
      h("div", "step-col", h("h4", "section-label", t("scan.phaseCheck")), checkList),
      h("div", "step-col", h("h4", "section-label", t("scan.phaseBench")), benchList),
    ),
  );

  const update = (state: RunningState) => {
    const states = scanStepStates(state.progress);
    const done = Math.min(SCAN_STEPS.length, state.progress?.done ?? 0);
    const total = state.progress?.total ?? SCAN_STEPS.length;

    countEl.textContent = t("scan.progress", { done, total });
    pc.update(state.progress);
    benchWarn.hidden = !isBenchPhase(state.progress);

    stopBtn.disabled = state.cancelling;
    stopLabel.textContent = state.cancelling ? t("scan.stopping") : t("scan.stop");

    states.forEach((st, idx) => {
      if (prevStates[idx] === st) return;
      prevStates[idx] = st;
      const ref = stepRefs[idx];
      const meta = stepMeta(st);
      ref.li.className = `step-item step-${st}`;
      ref.icEl.innerHTML = icon(meta.iconName);
      ref.statusEl.textContent = meta.label;
    });
  };

  update(initial);
  return { el, update };
}

/** Old and new values side by side, after a scan that followed a change. */
function renderCompare(state: ScanState): HTMLElement | null {
  if (state.kind !== "done" || !state.before) return null;
  const { before, report } = state;
  const row = (name: string, was: string, now: string, tone = "") =>
    h("tr", "", h("th", "", name), h("td", "", was), h("td", tone, now));
  const score = (v: number | null) => (v === null ? t("scan.unmeasured") : String(v));
  const tone = (delta: number | null, noise = 0) =>
    delta === null || Math.abs(delta) <= noise ? "" : delta > 0 ? "up" : "down";
  const health = scoreDelta(report.health, before.health);
  const power = scoreDelta(report.power, before.power);
  const changes = changedChecks(before, report);
  // Nothing moved: one line says it better than a table of equal numbers.
  if (!health && !changes.length && Math.abs(power ?? 0) <= POWER_NOISE)
    return h("p", "fine", t("compare.same"));
  const head = h("tr", "", h("td"), h("th", "", t("compare.before")), h("th", "", t("compare.after")));
  return h(
    "section",
    "result-section",
    h("h3", "section-label", t("compare.heading")),
    h(
      "table",
      "compare",
      h("thead", "", head),
      h(
        "tbody",
        "num",
        row(t("scan.healthLabel"), score(before.health), score(report.health), tone(health)),
        row(t("scan.powerLabel"), score(before.power), score(report.power), tone(power, POWER_NOISE)),
        ...changes.map((c) =>
          row(
            t(`scan.step.check.${c.after.id}`),
            capitalize(checkFinding(c.before)),
            capitalize(checkFinding(c.after)),
            tone(c.before.penalty - c.after.penalty),
          ),
        ),
      ),
    ),
    power !== null && power !== 0 && Math.abs(power) <= POWER_NOISE
      ? h("p", "fine", t("compare.powerNoise"))
      : null,
  );
}

// ---- State 3: Result -------------------------------------------------------

function scoreComment(
  label: string,
  score: number | null,
  prefix: "health" | "power",
): HTMLElement {
  return h(
    "p",
    "score-comment",
    h("b", "", `${label}: `),
    score === null
      ? t(`scan.${prefix}UnmeasuredReason`)
      : t(`scan.${prefix}Comment.${scoreBand(score)}`),
  );
}

function renderResult(
  state: Extract<ScanState, { kind: "done" }>,
  info: SystemInfo,
  views: TweakView[],
): HTMLElement {
  const { report, at, history, dirty } = state;
  const { issues, ok, unmeasured } = partitionChecks(report.checks);
  const top = topIssue(report.checks);
  const deltas = previousScanDeltas(history);
  const healthDelta = report.health === null ? null : scanDeltaText(deltas.health);

  // Actions
  // One main button, the same one as on the home page.
  const recBtn = recommendedButton(views, info, "btn btn-primary");
  const rescanBtn = lockWhileBusy(
    button(recBtn ? "btn btn-ghost" : "btn btn-primary", [ic("scan"), t("home.scanAgain")], () => {
      void startScan();
    }),
  );
  const copyBtn = button("btn btn-ghost", [ic("copy"), t("home.copyCard")], async () => {
    try {
      await copyScoreCard(report);
      toast(t("home.cardCopied"));
    } catch (e) {
      console.warn("[scorecard] copy failed", e);
      toast(t("home.cardCopyFailed"), "err");
    }
  });

  const saveBtn = button("btn btn-ghost", [ic("image"), t("home.saveCard")], async () => {
    try {
      await saveScoreCard(report);
      toast(t("home.cardSaved"));
    } catch (e) {
      console.warn("[scorecard] save failed", e);
      toast(errorText(e), "err");
    }
  });

  // Top summary sentence
  let headline: HTMLElement | null = null;
  if (report.health !== null) {
    if (top) {
      const projected = projectedHealthAfterFix(report.health, report.checks, top.id);
      headline = h(
        "p",
        "top-issue-line",
        t("scan.topIssue", { finding: checkFinding(top), projected }),
      );
    } else {
      headline = h("p", "top-issue-line clean", ic("check"), t("scan.noIssues"));
    }
  }

  // Interactive highlight coordination between Health strip and issue rows
  const stripGroups = new Map<CheckId, HTMLElement>();
  const issueRows = new Map<CheckId, HTMLElement>();
  let activeId: CheckId | null = null;

  const setActive = (id: CheckId | null) => {
    if (activeId === id) return;
    activeId = id;
    stripGroups.forEach((group, gid) => {
      group.classList.toggle("is-active", id !== null && gid === id);
      group.classList.toggle("is-dimmed", id !== null && gid !== id);
    });
    issueRows.forEach((rowEl, rid) => {
      rowEl.classList.toggle("is-highlighted", id !== null && rid === id);
    });
  };

  // Signature element: 100-slot Health strip
  let stripBlock: HTMLElement | null = null;
  // A clean PC has nothing to point at, and the score is already on the screen above.
  if (report.health !== null && issues.length) {
    const strip = buildHealthStrip(report.health, report.checks);
    const track = h("div", "health-strip");

    if (strip.healthy > 0) {
      const okGroup = h("div", "strip-group strip-healthy");
      okGroup.style.flexGrow = String(strip.healthy);
      for (let i = 0; i < strip.healthy; i++) {
        okGroup.append(h("span", "strip-slot"));
      }
      track.append(okGroup);
    }

    strip.segments.forEach((seg) => {
      const grp = h("button", `strip-group strip-loss strip-${seg.status}`);
      grp.type = "button";
      grp.style.flexGrow = String(seg.slots);
      const label = `${t(`scan.step.check.${seg.id}`)}: -${seg.penalty}`;
      grp.setAttribute("aria-label", label);
      grp.title = label;
      for (let i = 0; i < seg.slots; i++) {
        grp.append(h("span", "strip-slot"));
      }
      grp.addEventListener("mouseenter", () => setActive(seg.id));
      grp.addEventListener("mouseleave", () => setActive(null));
      grp.addEventListener("focus", () => setActive(seg.id));
      grp.addEventListener("blur", () => setActive(null));
      grp.addEventListener("click", () => {
        const targetRow = issueRows.get(seg.id);
        targetRow?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        targetRow?.focus();
      });
      stripGroups.set(seg.id, grp);
      track.append(grp);
    });

    const detail = strip.segments
      .map((s) => `${t(`scan.step.check.${s.id}`)} -${s.penalty}`)
      .join(", ");
    const srText = strip.segments.length
      ? t("scan.stripAria", { health: report.health, detail })
      : t("scan.stripAriaClean", { health: report.health });

    stripBlock = h(
      "div",
      "health-strip-wrap",
      track,
      h("p", "sr-only", srText),
    );
  }

  // Issue rows (sorted by penalty descending)
  const issueSection = issues.length
    ? h(
        "section",
        "result-section",
        h("h3", "section-label", t("scan.issuesHeading", { count: issues.length })),
        h(
          "div",
          "issue-list",
          ...issues.map((c) => {
            const fixBtn = fixButton(c);

            const itemsEl = c.items.length
              ? h(
                  "details",
                  "issue-items",
                  h(
                    "summary",
                    "",
                    ic("chevron", "ic chev"),
                    t("scan.itemsSummary", { count: c.items.length }),
                  ),
                  h(
                    "ul",
                    "",
                    ...c.items.map((item) => {
                      // A device without a driver has no name, only Windows' error code.
                      const code = c.id === "device_errors" && /^Error (\d+)$/.exec(item);
                      return h("li", "selectable", code ? t("scan.namelessDevice", { code: code[1] }) : item);
                    }),
                  ),
                )
              : null;

            const rowEl = h(
              "article",
              `issue-row issue-${c.status}`,
              h(
                "div",
                "issue-main",
                h(
                  "div",
                  "issue-head",
                  h("span", `penalty-badge penalty-${c.status} num`, `-${c.penalty}`),
                  h("b", "issue-finding", capitalize(checkFinding(c))),
                ),
                h("p", "issue-why", t(`scan.check.${c.id}.why`)),
                itemsEl,
              ),
              h(
                "div",
                "issue-side",
                fixBtn,
              ),
            );
            rowEl.tabIndex = 0;
            rowEl.addEventListener("mouseenter", () => setActive(c.id));
            rowEl.addEventListener("mouseleave", () => setActive(null));
            rowEl.addEventListener("focusin", () => setActive(c.id));
            rowEl.addEventListener("focusout", (e) => {
              if (!rowEl.contains(e.relatedTarget as Node | null)) setActive(null);
            });
            issueRows.set(c.id, rowEl);
            return rowEl;
          }),
        ),
      )
    : null;

  // Collapsed group for OK + Unmeasured checks
  const otherChecks = [...ok, ...unmeasured];
  const otherSection = otherChecks.length
    ? h(
        "details",
        "other-checks",
        h(
          "summary",
          "",
          ic("chevron", "ic chev"),
          t("scan.otherChecksSummary", { count: otherChecks.length }),
        ),
        h(
          "div",
          "other-checks-list",
          ...otherChecks.map((c) => {
            const isUnmeasured = c.status === "unmeasured";
            return h(
              "div",
              isUnmeasured ? "check-lite check-unmeasured" : "check-lite check-ok",
              h("span", "check-lite-ic", ic(isUnmeasured ? "minus" : "check")),
              h(
                "span",
                "check-lite-tx",
                isUnmeasured
                  ? t(`scan.step.check.${c.id}`)
                  : capitalize(checkFinding(c)),
              ),
              h(
                "span",
                "check-lite-state",
                isUnmeasured ? t("scan.unmeasuredNote") : t("scan.okBadge"),
              ),
            );
          }),
        ),
      )
    : null;

  // Power / Benchmark section
  const gpuNames = report.hardware.gpus.length
    ? report.hardware.gpus.join(", ")
    : t("scan.gpuUnknown");

  const benchRows = report.bench.map((b) => {
    const hasScore = b.score !== null && b.value !== null;
    const fill = h("div", "bench-fill");
    fill.style.width = `${hasScore ? Math.max(2, Math.min(100, b.score!)) : 0}%`;
    const valText = hasScore
      ? `${b.value!.toLocaleString(getLang() === "tr" ? "tr-TR" : "en-GB", { maximumFractionDigits: b.value! < 100 ? 1 : 0 })} ${b.unit}`
      : t("scan.unmeasured");
    return h(
      "div",
      hasScore ? "bench-row" : "bench-row bench-na",
      h("span", "bench-name", t(`scan.step.bench.${b.id}`)),
      h("div", "bench-track", fill),
      h("span", "bench-val num", valText),
    );
  });

  const powerSection = h(
    "section",
    "result-section",
    h("h3", "section-label", t("scan.benchHeading")),
    report.on_battery
      ? h("div", "notice warn", ic("battery"), h("span", "", t("scan.batteryWarning")))
      : null,
    report.busy
      ? h("div", "notice warn", ic("warn"), h("span", "", t("scan.busyWarning")))
      : null,
    h("div", "bench-list", ...benchRows),
    h(
      "div",
      "gpu-note",
      ic("gpu"),
      h("span", "", `${t("scan.gpuExcludedNote")}: `),
      h("b", "selectable", gpuNames),
    ),
  );

  // Hardware summary line + scan date
  const hwSummary = h(
    "div",
    "meta-row",
    h("span", "meta-chip selectable", report.hardware.cpu),
    h("span", "meta-chip num", t("home.ram", { gb: report.hardware.ram_gb })),
    report.hardware.system_disk
      ? h("span", "meta-chip selectable", report.hardware.system_disk)
      : null,
    h("span", "meta-chip num", t("scan.scannedAt", { date: formatDate(at) })),
  );

  return h(
    "div",
    "scan-result",
    dirty ? scanStaleNotice() : null,
    hwSummary,
    h(
      "div",
      "hero",
      healthPc(info, report.health, "pc-sm"),
      h(
        "div",
        "hero-tx",
        headline,
        deltas.health ? h("p", "score-comment num", `${t("scan.healthLabel")}: ${healthDelta}`) : null,
        top || report.health === null ? scoreComment(t("scan.healthLabel"), report.health, "health") : null,
        scoreComment(t("scan.powerLabel"), report.power, "power"),
        powerMeter(report, deltas.power),
      ),
    ),
    h("div", "result-actions", recBtn, rescanBtn, saveBtn, copyBtn),
    stripBlock,
    renderCompare(state),
    issueSection,
    history.length > 1 ? scoreHistory(history, formatDate) : null,
    otherSection,
    powerSection,
  );
}

export async function renderScan(el: HTMLElement): Promise<void> {
  const [info, views] = await Promise.all([systemInfo(), catalogViews()]);
  const main = withSidebar(el, views, "scan");

  const body = h("div", "scan-body");
  main.append(pageHead(t("scan.title")), body);

  let runningView: RunningView | null = null;

  const paintState = (state: ScanState) => {
    if (state.kind === "running") {
      if (runningView) {
        runningView.update(state);
      } else {
        runningView = createRunningView(state, info);
        body.replaceChildren(runningView.el);
      }
      return;
    }
    runningView = null;
    if (state.kind === "idle") {
      body.replaceChildren(renderIdle(info, views, state.error));
    } else {
      body.replaceChildren(renderResult(state, info, views));
    }
  };

  paintState(getScanState());

  // Subscribe to live scan updates; auto-clean when user leaves this screen.
  const unsub = onScanChange((next) => {
    if (!body.isConnected) {
      unsub();
      return;
    }
    paintState(next);
  });
}
