// Home ("Ana sayfa"): the user's PC with its score, one main action, what slows
// it down, shortcuts by goal, and the undo line.
import {
  listSessions,
  openLink,
  readCrashes,
  type SessionList,
  type SystemInfo,
  type TweakView,
} from "../api";
import { errorText } from "../apply";
import { pcView } from "../components/pc";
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
import { t } from "../i18n";
import {
  categoriesWithTweaks,
  changedChecks,
  type CategoryId,
  isBenchPhase,
  isGone,
  latestActiveSession,
  partitionChecks,
  previousScanDeltas,
  SCAN_STEPS,
  scanStepStates,
  scoreBand,
  scoreDelta,
  visibleTweaks,
} from "../logic";
import * as router from "../router";
import { driftNotice } from "./drift";
import { withSidebar } from "./layout";
import {
  capitalize,
  checkFinding,
  fixButton,
  formatDate,
  healthPc,
  POWER_NOISE,
  powerMeter,
  progressPc,
  meter,
  recommendedButton,
  scanErrorNotice,
  scanStaleNotice,
} from "./shared";

const KICK = "https://kick.com/alacranfps";

/** Undo on the left, contact on the right. */
function bottomLine(undo: HTMLElement | null): HTMLElement {
  const kick = button("link kick", [ic("kick"), t("home.kick")], () => {
    openLink(KICK).catch((e) => toast(errorText(e), "err"));
  });
  return h(
    "div",
    "cta-line",
    undo,
    h("span", "cta-tx", t("home.ctaText")),
    kick,
    button("link cta-go", t("home.ctaGo"), () => void router.go("contact")),
  );
}

// ---- (a) The computer: one sentence and one main button ---------------------

type RunningState = Extract<ScanState, { kind: "running" }>;

interface HomeRunningView {
  el: HTMLElement;
  update: (state: RunningState) => void;
}

function stage(pc: HTMLElement, ...text: (HTMLElement | null)[]): HTMLElement {
  return h("div", "stage-row", pc, h("div", "stage-tx", ...text));
}

function createHomeRunningView(initial: RunningState, info: SystemInfo): HomeRunningView {
  const pc = progressPc(info);
  const title = h("h3", "stage-h", t("scan.runningTitle"));
  const now = h("p", "stage-p");
  now.setAttribute("role", "status");
  const stopBtn = button("btn btn-ghost", [ic("stop"), t("scan.stop")], () => void stopScan());
  const el = stage(pc.el, title, now, h("div", "stage-act", stopBtn));

  const update = (state: RunningState) => {
    const active = SCAN_STEPS[scanStepStates(state.progress).indexOf("active")];
    now.textContent = isBenchPhase(state.progress)
      ? t("home.runningBench")
      : active
        ? t(`scan.step.${active.phase}.${active.id}`)
        : "";
    stopBtn.disabled = state.cancelling;
    pc.update(state.progress);
  };

  update(initial);
  return { el, update };
}

function renderStatusIdle(info: SystemInfo, error: string | null): HTMLElement {
  const pc = pcView(info.is_laptop, null);
  pc.set(46, "ember");
  return h(
    "div",
    "home-status-wrap",
    error ? scanErrorNotice(error) : null,
    stage(
      pc.el,
      h("h3", "stage-h", t("home.idleTitle")),
      h("p", "stage-p", t("home.idleSummary")),
      h("div", "stage-act", scanButton(t("home.scanStart"), "btn btn-primary btn-lg")),
    ),
  );
}

function scanButton(label: string, cls: string): HTMLButtonElement {
  return lockWhileBusy(button(cls, [ic("scan"), label], () => void startScan()));
}

const verdict = (health: number | null): string =>
  t(health === null ? "home.verdict.unmeasured" : `home.verdict.${scoreBand(health)}`);

/** Scan whose rise from the old score was already shown. */
let risenAt = "";

function renderStatusDone(
  state: Extract<ScanState, { kind: "done" }>,
  views: TweakView[],
  info: SystemInfo,
): HTMLElement {
  const { health } = state.report;
  const applyBtn = recommendedButton(views, info, "btn btn-primary btn-lg");
  const from = state.at === risenAt ? null : (state.before?.health ?? null);
  risenAt = state.at;

  return h(
    "div",
    "home-status-wrap",
    state.dirty ? scanStaleNotice() : null,
    stage(
      healthPc(info, health, "", from),
      h("h3", "stage-h", verdict(health)),
      h("p", "stage-p", compareText(state) ?? t(applyBtn ? "home.applyHint" : "home.applyDone")),
      h(
        "div",
        "stage-act",
        applyBtn,
        scanButton(t("home.scanAgain"), applyBtn ? "btn btn-ghost btn-lg" : "btn btn-primary btn-lg"),
      ),
      powerMeter(state.report, previousScanDeltas(state.history).power),
    ),
  );
}

/** One line about what moved since the scan before a change; the table is on the scan page. */
function compareText(state: Extract<ScanState, { kind: "done" }>): string | null {
  const { before, report } = state;
  if (!before) return null;
  if (before.health !== null && scoreDelta(report.health, before.health))
    return t("compare.line", { before: before.health, after: report.health! });
  const power = Math.abs(scoreDelta(report.power, before.power) ?? 0);
  return t(changedChecks(before, report).length || power > POWER_NOISE ? "compare.other" : "compare.same");
}

// ---- First use: scan, see the result, apply ---------------------------------

const INTRO_KEY = "alacran.introDone";
const INTRO_STEPS = ["scan", "result", "apply"] as const;
/** Decided at the first paint: only a PC that was never scanned gets the steps. */
let intro: boolean | null = null;
let introResultSeen = false;

function introSteps(state: ScanState, skip: () => void): HTMLElement {
  const now = state.kind !== "done" ? 0 : introResultSeen ? 2 : 1;
  const list = h(
    "ol",
    "intro-steps",
    ...INTRO_STEPS.map((id, i) => {
      const li = h(
        "li",
        i < now ? "done" : i === now ? "now" : "",
        i < now ? ic("check") : h("span", "num", String(i + 1)),
        t(`home.intro.${id}`),
      );
      if (i === now) li.setAttribute("aria-current", "step");
      return li;
    }),
  );
  list.setAttribute("aria-label", t("home.intro.label"));
  return h("div", "intro-bar", list, button("link", t("home.intro.skip"), skip));
}

function introStage(
  state: Extract<ScanState, { kind: "done" }>,
  views: TweakView[],
  info: SystemInfo,
  next: () => void,
  finish: () => void,
): HTMLElement {
  const { report } = state;
  const pc = healthPc(info, report.health, "", null);
  if (!introResultSeen) {
    const count = partitionChecks(report.checks).issues.length;
    return stage(
      pc,
      h("h3", "stage-h", verdict(report.health)),
      h("p", "stage-p", count ? t("home.intro.found", { count }) : t("home.intro.clean")),
      h("div", "stage-act", button("btn btn-primary btn-lg", t("home.intro.next"), next)),
      powerMeter(report, null),
    );
  }
  const apply = recommendedButton(views, info, "btn btn-primary btn-lg");
  // Cancelling the list leaves this step on screen; the next visit is the normal page.
  apply?.addEventListener("click", endIntro);
  return stage(
    pc,
    h("h3", "stage-h", t(apply ? "home.intro.applyTitle" : "home.applyDone")),
    apply ? h("p", "stage-p", t("home.applyHint")) : null,
    h(
      "div",
      "stage-act",
      apply,
      button(
        apply ? "btn btn-ghost btn-lg" : "btn btn-primary btn-lg",
        t(apply ? "home.intro.later" : "home.intro.finish"),
        finish,
      ),
    ),
  );
}

function endIntro(): void {
  intro = false;
  window.localStorage.setItem(INTRO_KEY, "1");
}

// ---- (b) What slows this PC down -------------------------------------------

const MAX_ISSUES = 2;

/** `blue`: blue screens of the last 30 days. The score does not know about them. */
function renderIssues(state: ScanState, blue: number): HTMLElement | null {
  if (state.kind !== "done" || state.report.health === null) return null;
  const { issues } = partitionChecks(state.report.checks);
  // The headline already says that nothing was found.
  if (!issues.length && !blue) return null;
  const room = blue ? MAX_ISSUES - 1 : MAX_ISSUES;
  const details = button(
    "link",
    issues.length > room
      ? t("home.allIssues", { count: issues.length })
      : t("home.seeDetails"),
    () => void router.go("scan"),
  );
  const rows = issues.slice(0, room).map((c) =>
    h(
      "li",
      "todo-row",
      h(
        "div",
        "todo-tx",
        h("b", "", capitalize(checkFinding(c))),
        h("span", "", t(`scan.check.${c.id}.why`)),
      ),
      fixButton(c),
    ),
  );
  if (blue)
    rows.unshift(
      h(
        "li",
        "todo-row",
        h("div", "todo-tx", h("b", "", t("home.blue", { count: blue })), h("span", "", t("home.blueWhy"))),
        button("btn btn-ghost btn-sm", t("home.blueOpen"), () => void router.go("crashes")),
      ),
    );
  const heading = blue ? "home.checkHeading" : "home.issuesHeading";
  return h(
    "section",
    "home-section",
    h("div", "section-top", h("h3", "", t(heading)), details),
    rows.length ? h("ul", "todo-list", ...rows) : null,
  );
}

// ---- (c) Shortcuts named after what the user wants -------------------------

const GOALS: CategoryId[] = ["game", "network", "input", "performance", "privacy", "cleanup"];

function renderGoals(views: TweakView[], info: SystemInfo): HTMLElement {
  const present = categoriesWithTweaks(views);
  return h(
    "section",
    "home-section",
    h("div", "section-top", h("h3", "", t("home.goalsHeading"))),
    h(
      "div",
      "goal-grid",
      ...GOALS.filter((cat) => present.includes(cat)).map((cat) => {
        const list = visibleTweaks(views, cat, info).filter((v) => v.available && !isGone(v));
        const on = list.filter((v) => v.state === "applied").length;
        return button(
          "goal",
          [
            ic(cat),
            h(
              "span",
              "goal-tx",
              h("b", "", t(`home.goal.${cat}`)),
              h(
                "span",
                "num",
                cat === "cleanup"
                  ? t("home.cleanupCount", { count: list.length })
                  : t("home.goalCount", { on, total: list.length }),
              ),
              cat === "cleanup" ? null : meter(on, list.length),
            ),
          ],
          () => void router.go(`category/${cat}`),
        );
      }),
    ),
  );
}

// ---- (d) Undo line ----------------------------------------------------------

function renderLastChange(
  sessionsData: SessionList | null,
  sessionsFailed: boolean,
): HTMLElement | null {
  if (sessionsFailed) {
    return h("div", "notice err", ic("warn"), h("span", "", t("home.lastChangeError")));
  }
  const latest = latestActiveSession(sessionsData?.sessions ?? []);
  if (!latest) return null;
  return h(
    "p",
    "undo-line",
    h(
      "span",
      "num",
      `${t("home.lastChangeHeading")}: ${formatDate(latest.created)}, ${t("restore.changes", { count: latest.count })}`,
    ),
    button("link", t("home.lastChangeOpen"), () => void router.go("restore")),
  );
}

// ---- Screen entry ----------------------------------------------------------

export async function renderHome(el: HTMLElement): Promise<void> {
  const [info, views, sessionResult] = await Promise.all([
    systemInfo(),
    catalogViews(),
    listSessions()
      .then((data) => ({ data, failed: false }))
      .catch(() => ({ data: null as SessionList | null, failed: true })),
  ]);

  const main = withSidebar(el, views, "home");

  const statusHost = h("div", "home-status-host");
  const issuesHost = h("div", "home-issues-host");
  const introHost = h("div", "home-intro-host");
  // What only makes sense after the first steps.
  const goals = renderGoals(views, info);
  const bottom = bottomLine(renderLastChange(sessionResult.data, sessionResult.failed));
  // The notice shows and hides itself, so CSS keeps it out of the first steps.
  const body = h("div", "home-body", introHost, statusHost, driftNotice(views, info), issuesHost, goals);

  main.append(h("h2", "sr-only", t("home.title")), body, bottom);
  intro ??= getScanState().kind === "idle" && !window.localStorage.getItem(INTRO_KEY);

  let runningView: HomeRunningView | null = null;
  let lastKind: ScanState["kind"] | null = null;

  let blue = 0;
  const paintIssues = (state: ScanState) => {
    // The first steps already say when nothing was found.
    const hide = intro && state.kind === "done" && (introResultSeen || !partitionChecks(state.report.checks).issues.length);
    const issues = hide ? null : renderIssues(state, intro ? 0 : blue);
    issuesHost.replaceChildren(...(issues ? [issues] : []));
  };
  readCrashes().then(
    ({ stops }) => {
      blue = stops.filter((s) => s.code).length;
      if (blue) paintIssues(getScanState());
    },
    (e) => console.warn("[home] crashes", e),
  );

  const finishIntro = () => {
    endIntro();
    paintState(getScanState());
  };
  const paintState = (state: ScanState) => {
    introHost.replaceChildren(...(intro ? [introSteps(state, finishIntro)] : []));
    introHost.hidden = !intro;
    body.classList.toggle("is-intro", !!intro);
    goals.hidden = bottom.hidden = !!intro;
    if (state.kind === "running") {
      if (runningView) {
        runningView.update(state);
      } else {
        runningView = createHomeRunningView(state, info);
        statusHost.replaceChildren(runningView.el);
      }
    } else {
      runningView = null;
      if (state.kind === "idle") {
        statusHost.replaceChildren(renderStatusIdle(info, state.error));
      } else {
        statusHost.replaceChildren(
          intro
            ? introStage(state, views, info, () => {
                introResultSeen = true;
                paintState(state);
              }, finishIntro)
            : renderStatusDone(state, views, info),
        );
      }
    }

    if (lastKind !== state.kind || state.kind === "done") {
      lastKind = state.kind;
      paintIssues(state);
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
