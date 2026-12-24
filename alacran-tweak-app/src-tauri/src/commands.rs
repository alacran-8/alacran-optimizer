//! Tauri command layer. All logic lives in `AppState` methods and free
//! functions so it can be tested with `FakeBackend` and temp dirs; the
//! `#[tauri::command]` functions only forward to them.

use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;

use crate::backend::SystemBackend;
use crate::card;
use crate::catalog::{Catalog, Hive, Op, Reboot, RegData, Risk, Text, Tweak};
use crate::engine::{self, ApplyProgress, ApplyReport, RevertReport, Selection, SessionSummary, TweakState, Undo};
use crate::diskmap::{self, DiskMap, Drive};
use crate::health::{self, Battery, Crashes};
use crate::gamemode::{self, GameConfig, GameMode, GameStatus, RunningApp};
use crate::nettest::{self, NetReport};
use crate::profiles::{self, Profile};
use crate::scan::{FixTarget, ScanError, ScanProgress, ScanReport};
use crate::settings::{self, Settings};
use crate::startup::{self, StartupItem};
use crate::store::{now_stamp, BackupStore};
use crate::sysinfo::SystemInfo;
use crate::thermal::{self, LoadResult, LoadSample, Thermal};
use crate::tools::ToolId;
use crate::tray;

pub use crate::store::RESTORE_FREQUENCY_ID;
const SYSTEM_DRIVE: &str = "C:";
const RESTORE_POINT_NAME: &str = "Alacran Tweak Tool";

/// Exact-match allowlist for `open_link`.
pub const ALLOWED_LINKS: &[&str] = &[
    "https://kick.com/alacranfps",
    "https://www.youtube.com/@alacrann",
    "https://www.alacrantweak.com",
    "https://github.com/alacran-8/alacran-tweaking-tool",
    "https://github.com/alacran-8/alacran-tweaking-tool/releases",
    "mailto:zorseker.3322@gmail.com",
    "https://developer.microsoft.com/microsoft-edge/webview2/",
    "https://dilsadseker.dev",
];

/// Error sent to the frontend as `{ code, message }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandError {
    pub code: String,
    pub message: String,
}

impl CommandError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn internal(e: anyhow::Error) -> Self {
        Self::new("internal", format!("{e:#}"))
    }
}

/// Host side effects that must never run in dry-run mode or in tests.
pub trait SystemOps: Send + Sync {
    fn protection_enabled(&self, drive: &str) -> Result<bool>;
    fn create_restore_point(&self, desc: &str) -> Result<()>;
    fn enable_protection(&self, drive: &str) -> Result<()>;
    fn run_tool(&self, id: ToolId) -> Result<()>;
}

pub struct RealOps;

impl SystemOps for RealOps {
    fn protection_enabled(&self, drive: &str) -> Result<bool> {
        crate::restore_point::system_protection_enabled(drive)
    }
    fn create_restore_point(&self, desc: &str) -> Result<()> {
        crate::restore_point::create_restore_point(desc)
    }
    fn enable_protection(&self, drive: &str) -> Result<()> {
        crate::restore_point::enable_system_protection(drive)
    }
    fn run_tool(&self, id: ToolId) -> Result<()> {
        crate::tools::run_tool(id)
    }
}

pub struct AppState {
    pub dry_run: bool,
    pub backend: Mutex<Box<dyn SystemBackend + Send>>,
    pub catalog: Catalog,
    pub sysinfo: SystemInfo,
    pub store: BackupStore,
    pub settings_path: PathBuf,
    pub log_path: PathBuf,
    pub restore_point_done: Mutex<bool>,
    pub scan_cancel: Mutex<Option<Arc<AtomicBool>>>,
    pub ops: Box<dyn SystemOps>,
    pub game: GameMode,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn env_dir(var: &str, fallback: impl FnOnce() -> PathBuf) -> PathBuf {
    std::env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(fallback)
}

impl AppState {
    /// Real paths: `%ProgramData%\AlacranTweak` and `%LOCALAPPDATA%\AlacranTweak`.
    /// Dry-run backups go to the `dry-run` subdirectory of the backup directory
    /// so they never mix with real sessions.
    pub fn new(dry_run: bool) -> Self {
        let data = env_dir("ProgramData", || PathBuf::from(r"C:\ProgramData")).join("AlacranTweak");
        let local = env_dir("LOCALAPPDATA", std::env::temp_dir).join("AlacranTweak");
        let log_path = data.join("apply.log");
        let backups = data.join("backups");
        let (backend, store): (Box<dyn SystemBackend + Send>, BackupStore) = if dry_run {
            (
                Box::new(crate::backend::DryRunBackend::new(
                    crate::backend::WinBackend::new(),
                    Some(log_path.clone()),
                )),
                BackupStore::new_dry_run(backups.join("dry-run")),
            )
        } else {
            (
                Box::new(crate::backend::WinBackend::new()),
                BackupStore::new(backups),
            )
        };
        Self {
            dry_run,
            backend: Mutex::new(backend),
            catalog: crate::catalog::load_embedded(),
            sysinfo: crate::sysinfo::detect(),
            store,
            settings_path: local.join("settings.json"),
            log_path,
            restore_point_done: Mutex::new(false),
            scan_cancel: Mutex::new(None),
            ops: Box::new(RealOps),
            game: GameMode::new(&local),
        }
    }

    // ---- log -------------------------------------------------------------

    /// Best-effort append; a log failure never fails the user's action.
    fn append_log(&self, lines: &[String]) {
        if lines.is_empty() {
            return;
        }
        if let Some(dir) = self.log_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_path)
        {
            for l in lines {
                let _ = writeln!(f, "{l}");
            }
        }
    }

    fn mode(&self) -> &'static str {
        if self.dry_run {
            "dry-run"
        } else {
            "real"
        }
    }

    /// One line per entry of the session, then a summary line.
    fn log_session(&self, kind: &str, session_id: &str, summary: String) {
        let ts = now_stamp().1;
        let mode = self.mode();
        let mut lines = Vec::new();
        match self.store.load(session_id) {
            Ok(s) => {
                for e in &s.entries {
                    let outcome = if kind == "REVERT" {
                        if e.reverted {
                            "ok".to_string()
                        } else if e.applied {
                            "error: not restored".to_string()
                        } else {
                            continue;
                        }
                    } else if e.applied && e.error.is_none() {
                        "ok".to_string()
                    } else {
                        format!("error: {}", e.error.as_deref().unwrap_or("not applied"))
                    };
                    lines.push(format!(
                        "{ts} {mode} {kind} session={} tweak={} target={} {outcome}",
                        s.id, e.tweak_id, e.target
                    ));
                }
            }
            Err(e) => lines.push(format!(
                "{ts} {mode} {kind} session={session_id} error: cannot read session: {e:#}"
            )),
        }
        lines.push(format!("{ts} {mode} {kind} SUMMARY session={session_id} {summary}"));
        self.append_log(&lines);
    }

    pub(crate) fn log_note(&self, text: &str) {
        self.append_log(&[format!("{} {} {text}", now_stamp().1, self.mode())]);
    }

    // ---- apply -----------------------------------------------------------

    fn apply_with(
        &self,
        catalog: &Catalog,
        sel: &[Selection],
        be: &mut dyn SystemBackend,
        on_progress: &mut dyn FnMut(ApplyProgress),
    ) -> Result<ApplyReport, CommandError> {
        let rep = engine::apply_with_progress(catalog, sel, be, &self.store, &self.sysinfo, on_progress)
            .map_err(|e| CommandError::new("backup_failed", format!("{e:#}")))?;
        // Ops that failed before the backup are in no session entry, so they are logged here.
        for (id, e) in &rep.failed {
            self.log_note(&format!("APPLY FAILED session={} tweak={id} {e}", rep.session_id));
        }
        for (id, target) in &rep.blocked {
            self.log_note(&format!(
                "APPLY BLOCKED session={} tweak={id} target={target}",
                rep.session_id
            ));
        }
        self.log_session(
            "APPLY",
            &rep.session_id,
            format!(
                "applied={} skipped={} failed={} one_way={}",
                rep.applied,
                rep.skipped,
                rep.failed.len(),
                rep.one_way
            ),
        );
        Ok(rep)
    }

    /// Once per run, before the first real apply.
    fn ensure_restore_point(&self, be: &mut dyn SystemBackend) -> Result<(), CommandError> {
        let mut done = lock(&self.restore_point_done);
        if *done {
            return Ok(());
        }
        let rp_err = |m: String| CommandError::new("restore_point_failed", m);
        if !self.dry_run {
            match self.ops.protection_enabled(SYSTEM_DRIVE) {
                Ok(true) => {}
                Ok(false) => {
                    return Err(CommandError::new(
                        "system_protection_off",
                        "System Protection is off for the system drive",
                    ))
                }
                Err(e) => return Err(rp_err(format!("{e:#}"))),
            }
        }
        let rep = self.apply_with(
            &restore_frequency_catalog(),
            &[Selection {
                tweak_id: RESTORE_FREQUENCY_ID.into(),
                option_id: None,
            }],
            be,
            &mut |_| {},
        )?;
        if rep.applied != 1 || !rep.failed.is_empty() {
            let why = rep
                .failed
                .first()
                .map(|(_, m)| m.clone())
                .unwrap_or_else(|| "restore point frequency was not applied".into());
            return Err(rp_err(why));
        }
        if self.dry_run {
            self.log_note(&format!("WOULD CREATE_RESTORE_POINT {RESTORE_POINT_NAME}"));
        } else {
            let made = self.ops.create_restore_point(RESTORE_POINT_NAME);
            // The frequency override is only needed for the call above.
            let undo = engine::revert(&rep.session_id, be, &self.store);
            self.log_session("REVERT", &rep.session_id, format!("{undo:?}"));
            made.map_err(|e| rp_err(format!("{e:#}")))?;
            self.log_note(&format!("RESTORE_POINT created {RESTORE_POINT_NAME}"));
        }
        *done = true;
        Ok(())
    }

    pub fn apply_tweaks(
        &self,
        sel: &[Selection],
        with_restore_point: bool,
        on_progress: &mut dyn FnMut(ApplyProgress),
    ) -> Result<ApplyReport, CommandError> {
        let mut guard = lock(&self.backend);
        let be: &mut dyn SystemBackend = &mut **guard;
        if with_restore_point {
            self.ensure_restore_point(be)?;
        }
        self.apply_with(&self.catalog, sel, be, on_progress)
    }

    // ---- revert / sessions ----------------------------------------------

    pub fn revert_session(
        &self,
        id: &str,
        on_progress: &mut dyn FnMut(ApplyProgress),
    ) -> Result<RevertReport, CommandError> {
        let mut guard = lock(&self.backend);
        let rep = engine::revert_with_progress(Undo::Session(id), &mut **guard, &self.store, on_progress)
            .map_err(CommandError::internal)?;
        self.log_session("REVERT", id, revert_summary(&rep));
        Ok(rep)
    }

    pub fn revert_all(
        &self,
        on_progress: &mut dyn FnMut(ApplyProgress),
    ) -> Result<RevertReport, CommandError> {
        let mut guard = lock(&self.backend);
        let pending: Vec<String> = self
            .store
            .list()
            .map_err(CommandError::internal)?
            .into_iter()
            .filter(|s| !s.reverted)
            .map(|s| s.id)
            .collect();
        let rep = engine::revert_with_progress(Undo::All, &mut **guard, &self.store, on_progress)
            .map_err(CommandError::internal)?;
        let summary = revert_summary(&rep);
        for id in &pending {
            self.log_session("REVERT", id, format!("revert_all {summary}"));
        }
        Ok(rep)
    }

    pub fn revert_category(
        &self,
        category: &str,
        on_progress: &mut dyn FnMut(ApplyProgress),
    ) -> Result<RevertReport, CommandError> {
        let mut guard = lock(&self.backend);
        let what = Undo::Category(category, &self.catalog);
        let rep = engine::revert_with_progress(what, &mut **guard, &self.store, on_progress)
            .map_err(CommandError::internal)?;
        self.log_note(&format!(
            "REVERT_CATEGORY SUMMARY category={category} {}",
            revert_summary(&rep)
        ));
        Ok(rep)
    }

    pub fn revert_tweak(
        &self,
        id: &str,
        on_progress: &mut dyn FnMut(ApplyProgress),
    ) -> Result<RevertReport, CommandError> {
        let mut guard = lock(&self.backend);
        let rep = engine::revert_with_progress(Undo::Tweak(id), &mut **guard, &self.store, on_progress)
            .map_err(CommandError::internal)?;
        self.log_note(&format!("REVERT_TWEAK SUMMARY id={id} {}", revert_summary(&rep)));
        Ok(rep)
    }

    pub fn list_sessions(&self) -> Result<SessionList, CommandError> {
        let (sessions, broken) = self.store.scan().map_err(CommandError::internal)?;
        Ok(SessionList { sessions, broken })
    }

    // ---- catalog ---------------------------------------------------------

    pub fn catalog_views(&self) -> Vec<TweakView> {
        let guard = lock(&self.backend);
        let be: &dyn SystemBackend = &**guard;
        let undoable = engine::undoable(&self.store);
        self.catalog
            .tweaks
            .iter()
            .map(|t| {
                let active_option = engine::active_option(t, be);
                let opt = active_option
                    .as_deref()
                    .or(engine::laptop_option(t, &self.sysinfo))
                    .or(t.default_option.as_deref())
                    .or(t.options.first().map(|o| o.id.as_str()));
                let counts = engine::match_counts(t, opt, be);
                let (matched, total) = counts.unwrap_or((0, 0));
                TweakView {
                    available: engine::is_available(t, &self.sysinfo),
                    state: engine::state_from_counts(counts),
                    matched,
                    total,
                    undoable: undoable.contains(&t.id),
                    active_option,
                    tweak: Tweak {
                        in_one_click: t.in_one_click && engine::enough_ram(t, &self.sysinfo),
                        ..t.clone()
                    },
                }
            })
            .collect()
    }

    pub fn check_drift(&self) -> Result<Vec<Selection>, CommandError> {
        let guard = lock(&self.backend);
        engine::drifted(&self.catalog, &self.sysinfo, &self.store, &**guard)
            .map_err(CommandError::internal)
    }

    // ---- misc ------------------------------------------------------------

    pub fn enable_protection(&self) -> Result<(), CommandError> {
        if self.dry_run {
            self.log_note(&format!("WOULD ENABLE_SYSTEM_PROTECTION {SYSTEM_DRIVE}"));
            return Ok(());
        }
        self.ops
            .enable_protection(SYSTEM_DRIVE)
            .map_err(CommandError::internal)?;
        self.log_note(&format!("ENABLE_SYSTEM_PROTECTION {SYSTEM_DRIVE}"));
        Ok(())
    }

    pub fn run_tool(&self, id: ToolId) -> Result<(), CommandError> {
        if self.dry_run {
            self.log_note(&format!("WOULD RUN_TOOL {id:?}"));
            return Ok(());
        }
        self.log_note(&format!("RUN_TOOL {id:?}"));
        self.ops.run_tool(id).map_err(CommandError::internal)
    }

    // ---- startup programs, profiles ---------------------------------------

    pub fn set_startup(&self, id: &str, enabled: bool) -> Result<ApplyReport, CommandError> {
        // The id comes back from the page: only an entry that exists and may change is written.
        let known = startup::list(&self.sysinfo.interactive_sid)
            .into_iter()
            .any(|i| i.id == id && !i.locked);
        let op = startup::toggle_op(id, enabled, startup::filetime_now()).filter(|_| known);
        let Some(op) = op else {
            return Err(CommandError::new("startup_unknown", format!("cannot change: {id}")));
        };
        let tweak = Tweak {
            category: "startup".into(),
            ..simple_tweak(&format!("startup_{id}"), vec![op])
        };
        self.apply_hidden(vec![tweak])
    }

    fn apply_hidden(&self, tweaks: Vec<Tweak>) -> Result<ApplyReport, CommandError> {
        let sel: Vec<Selection> = tweaks
            .iter()
            .map(|t| Selection {
                tweak_id: t.id.clone(),
                option_id: None,
            })
            .collect();
        let mut guard = lock(&self.backend);
        self.apply_with(&Catalog { tweaks }, &sel, &mut **guard, &mut |_| {})
    }

    pub fn active_profile(&self) -> Option<Profile> {
        profiles::active(&**lock(&self.backend))
    }

    /// `None` puts back the values from before the first profile.
    // shortcut: every switch leaves one small backup file; prune reverted ones if the folder
    // ever grows into the thousands.
    pub fn set_profile(&self, p: Option<Profile>) -> Result<(), CommandError> {
        if p.is_some_and(|p| !p.is_supported(&**lock(&self.backend))) {
            return Err(CommandError::new(
                "profile_unsupported",
                "no processor power setting can be changed on this PC",
            ));
        }
        let r = self.revert_category(profiles::CATEGORY, &mut |_| {})?;
        if let Some((_, e)) = r.failed.first() {
            return Err(CommandError::new("internal", e.clone()));
        }
        let Some(p) = p else { return Ok(()) };
        let r = self.apply_hidden(p.tweaks())?;
        match r.failed.first() {
            Some((_, e)) if r.applied == 0 => Err(CommandError::new("internal", e.clone())),
            _ => Ok(()),
        }
    }

    // ---- one long read-only job at a time ----------------------------------

    pub fn begin_scan(&self) -> Result<Arc<AtomicBool>, CommandError> {
        let mut slot = lock(&self.scan_cancel);
        if slot.is_some() {
            return Err(CommandError::new(
                "scan_running",
                "a scan is already in progress",
            ));
        }
        let flag = Arc::new(AtomicBool::new(false));
        *slot = Some(Arc::clone(&flag));
        Ok(flag)
    }

    pub fn cancel_scan(&self) {
        let slot = lock(&self.scan_cancel);
        if let Some(flag) = slot.as_ref() {
            flag.store(true, Ordering::Relaxed);
        }
    }

    pub fn finish_scan(&self) {
        let mut slot = lock(&self.scan_cancel);
        *slot = None;
    }
}

fn revert_summary(r: &RevertReport) -> String {
    format!(
        "reverted={} skipped_newer={} failed={}",
        r.reverted,
        r.skipped_newer.len(),
        r.failed.len()
    )
}

pub(crate) fn simple_tweak(id: &str, ops: Vec<Op>) -> Tweak {
    let text = |s: &str| Text {
        tr: s.into(),
        en: s.into(),
    };
    Tweak {
        id: id.into(),
        category: "internal".into(),
        title: text(id),
        description: text(id),
        risk: Risk::Safe,
        in_one_click: false,
        new: false,
        reboot: Reboot::None,
        one_way: false,
        min_build: 0,
        max_build: None,
        vendor: None,
        laptop: None,
        min_ram_gb: None,
        caution_note: None,
        ops,
        options: Vec::new(),
        default_option: None,
        auto_option: None,
    }
}

fn restore_frequency_catalog() -> Catalog {
    Catalog {
        tweaks: vec![simple_tweak(
            RESTORE_FREQUENCY_ID,
            vec![Op::RegSet {
                hive: Hive::Hklm,
                path: r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\SystemRestore".into(),
                name: "SystemRestorePointCreationFrequency".into(),
                data: RegData::Dword(0),
            }],
        )],
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TweakView {
    #[serde(flatten)]
    pub tweak: Tweak,
    pub state: TweakState,
    pub available: bool,
    /// Checkable values already at the tweak's target / all checkable values.
    pub matched: u32,
    pub total: u32,
    /// A backup of this program can put the tweak back.
    pub undoable: bool,
    /// The option in place now; null when none is.
    pub active_option: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionList {
    pub sessions: Vec<SessionSummary>,
    /// `(file name, error)` of unreadable backup files.
    pub broken: Vec<(String, String)>,
}

pub fn fix_target_uri(target: FixTarget) -> &'static str {
    match target {
        FixTarget::StartupApps => "ms-settings:startupapps",
        FixTarget::Display => "ms-settings:display-advanced",
        FixTarget::Storage => "ms-settings:storagesense",
        FixTarget::Power => "ms-settings:powersleep",
        FixTarget::WindowsUpdate => "ms-settings:windowsupdate",
        FixTarget::DeviceManager => "devmgmt.msc",
        FixTarget::TaskManager => "taskmgr.exe",
        FixTarget::Network => "ms-settings:network",
        FixTarget::DriverNvidia => "https://www.nvidia.com/en-us/drivers/",
        FixTarget::DriverAmd => "https://www.amd.com/en/support/download/drivers.html",
        FixTarget::DriverIntel => "https://www.intel.com/content/www/us/en/download-center/home.html",
    }
}

pub fn check_link(url: &str) -> Result<(), CommandError> {
    if ALLOWED_LINKS.contains(&url) {
        Ok(())
    } else {
        Err(CommandError::new(
            "link_not_allowed",
            format!("link not allowed: {url}"),
        ))
    }
}

fn open_url(url: &str) -> Result<()> {
    use ::windows::core::{w, PCWSTR};
    use ::windows::Win32::UI::Shell::ShellExecuteW;
    use ::windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wurl = crate::backend::windows::wide(url);
    let r = unsafe {
        ShellExecuteW(None, w!("open"), PCWSTR(wurl.as_ptr()), None, None, SW_SHOWNORMAL)
    };
    if r.0 as isize <= 32 {
        anyhow::bail!("cannot open link (ShellExecute code {})", r.0 as isize);
    }
    Ok(())
}

// ---- Tauri commands (JS names = fn names) ----------------------------------

#[tauri::command]
pub fn is_dry_run(state: State<'_, AppState>) -> bool {
    state.dry_run
}

#[tauri::command]
pub async fn get_system_info(state: State<'_, AppState>) -> Result<SystemInfo, CommandError> {
    Ok(state.sysinfo.clone())
}

#[tauri::command]
pub async fn get_catalog(state: State<'_, AppState>) -> Result<Vec<TweakView>, CommandError> {
    Ok(state.catalog_views())
}

#[tauri::command]
pub async fn check_drift(state: State<'_, AppState>) -> Result<Vec<Selection>, CommandError> {
    state.check_drift()
}

#[tauri::command]
pub async fn apply_tweaks(
    state: State<'_, AppState>,
    selections: Vec<Selection>,
    on_progress: Channel<ApplyProgress>,
) -> Result<ApplyReport, CommandError> {
    state.apply_tweaks(&selections, true, &mut |p| {
        let _ = on_progress.send(p);
    })
}

#[tauri::command]
pub async fn apply_tweaks_force(
    state: State<'_, AppState>,
    selections: Vec<Selection>,
    on_progress: Channel<ApplyProgress>,
) -> Result<ApplyReport, CommandError> {
    state.apply_tweaks(&selections, false, &mut |p| {
        let _ = on_progress.send(p);
    })
}

#[tauri::command]
pub async fn enable_protection(state: State<'_, AppState>) -> Result<(), CommandError> {
    state.enable_protection()
}

#[tauri::command]
pub async fn list_sessions(state: State<'_, AppState>) -> Result<SessionList, CommandError> {
    state.list_sessions()
}

#[tauri::command]
pub async fn revert_session(
    state: State<'_, AppState>,
    id: String,
    on_progress: Channel<ApplyProgress>,
) -> Result<RevertReport, CommandError> {
    state.revert_session(&id, &mut |p| {
        let _ = on_progress.send(p);
    })
}

#[tauri::command]
pub async fn revert_all(
    state: State<'_, AppState>,
    on_progress: Channel<ApplyProgress>,
) -> Result<RevertReport, CommandError> {
    state.revert_all(&mut |p| {
        let _ = on_progress.send(p);
    })
}

#[tauri::command]
pub async fn revert_category(
    state: State<'_, AppState>,
    category: String,
    on_progress: Channel<ApplyProgress>,
) -> Result<RevertReport, CommandError> {
    state.revert_category(&category, &mut |p| {
        let _ = on_progress.send(p);
    })
}

#[tauri::command]
pub async fn revert_tweak(
    state: State<'_, AppState>,
    id: String,
    on_progress: Channel<ApplyProgress>,
) -> Result<RevertReport, CommandError> {
    state.revert_tweak(&id, &mut |p| {
        let _ = on_progress.send(p);
    })
}

#[tauri::command]
pub async fn run_tool(state: State<'_, AppState>, id: ToolId) -> Result<(), CommandError> {
    state.run_tool(id)
}

#[tauri::command]
pub async fn open_link(url: String) -> Result<(), CommandError> {
    check_link(&url)?;
    open_url(&url).map_err(CommandError::internal)
}

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> Result<Settings, CommandError> {
    Ok(settings::load(&state.settings_path))
}

#[tauri::command]
pub async fn set_settings(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    settings: Settings,
) -> Result<(), CommandError> {
    settings::save(&state.settings_path, &settings).map_err(CommandError::internal)?;
    tray::sync(&app, settings);
    Ok(())
}

/// Saves the score card the page drew into the Pictures folder and shows it there.
#[tauri::command]
pub async fn save_card(request: tauri::ipc::Request<'_>) -> Result<(), CommandError> {
    let tauri::ipc::InvokeBody::Raw(png) = request.body() else {
        return Err(CommandError::internal(anyhow::anyhow!("expected a PNG body")));
    };
    let path = card::save(png).map_err(CommandError::internal)?;
    diskmap::reveal(&path.to_string_lossy()).map_err(CommandError::internal)
}

#[tauri::command]
pub async fn run_scan(
    state: State<'_, AppState>,
    on_progress: Channel<ScanProgress>,
) -> Result<ScanReport, CommandError> {
    let sid = state.sysinfo.interactive_sid.clone();
    let ram_gb = state.sysinfo.ram_gb;
    long_job(&state, move |cancel| {
        crate::scan::run_scan(&sid, ram_gb, cancel, |p| {
            let _ = on_progress.send(p);
        })
    })
    .await
}

/// Runs a cancellable read-only job off the UI thread. Two at once would skew each other's
/// measurements, so they share one slot, and `cancel_scan` stops whichever is running.
async fn long_job<T: Send + 'static>(
    state: &AppState,
    job: impl FnOnce(&Arc<AtomicBool>) -> Result<T, ScanError> + Send + 'static,
) -> Result<T, CommandError> {
    struct ScanSlotGuard<'a>(&'a AppState);
    impl Drop for ScanSlotGuard<'_> {
        fn drop(&mut self) {
            self.0.finish_scan();
        }
    }

    let cancel = state.begin_scan()?;
    let _guard = ScanSlotGuard(state);
    blocking(move || job(&cancel)).await?.map_err(|e| match e {
        ScanError::Cancelled => CommandError::new("scan_cancelled", "scan was cancelled"),
    })
}

async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> T + Send + 'static,
) -> Result<T, CommandError> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|e| CommandError::new("internal", format!("task failed: {e}")))
}

#[tauri::command]
pub async fn cancel_scan(state: State<'_, AppState>) -> Result<(), CommandError> {
    state.cancel_scan();
    Ok(())
}

#[tauri::command]
pub async fn open_fix(target: FixTarget) -> Result<(), CommandError> {
    open_url(fix_target_uri(target)).map_err(CommandError::internal)
}

#[tauri::command]
pub async fn list_startup(state: State<'_, AppState>) -> Result<Vec<StartupItem>, CommandError> {
    Ok(startup::list(&state.sysinfo.interactive_sid))
}

#[tauri::command]
pub async fn set_startup(
    state: State<'_, AppState>,
    id: String,
    enabled: bool,
) -> Result<ApplyReport, CommandError> {
    state.set_startup(&id, enabled)
}

#[tauri::command]
pub async fn get_profile(state: State<'_, AppState>) -> Result<Option<Profile>, CommandError> {
    Ok(state.active_profile())
}

#[tauri::command]
pub async fn set_profile(
    state: State<'_, AppState>,
    profile: Option<Profile>,
) -> Result<(), CommandError> {
    state.set_profile(profile)
}

#[tauri::command]
pub async fn get_game_mode(state: State<'_, AppState>) -> Result<GameStatus, CommandError> {
    Ok(state.game.status())
}

#[tauri::command]
pub async fn set_game_mode(
    state: State<'_, AppState>,
    config: GameConfig,
) -> Result<(), CommandError> {
    state.game.set_config(config).map_err(CommandError::internal)
}

#[tauri::command]
pub async fn list_running_apps() -> Result<Vec<RunningApp>, CommandError> {
    blocking(gamemode::running_apps).await
}

#[tauri::command]
pub async fn read_thermal() -> Result<Thermal, CommandError> {
    blocking(thermal::read).await
}

#[tauri::command]
pub async fn read_battery() -> Result<Option<Battery>, CommandError> {
    blocking(health::battery).await
}

#[tauri::command]
pub async fn read_crashes() -> Result<Crashes, CommandError> {
    blocking(health::crashes)
        .await?
        .map_err(CommandError::internal)
}

#[tauri::command]
pub async fn run_load_test(
    state: State<'_, AppState>,
    on_progress: Channel<LoadSample>,
) -> Result<LoadResult, CommandError> {
    long_job(&state, move |cancel| {
        thermal::load_test(cancel, |s| {
            let _ = on_progress.send(s);
        })
    })
    .await
}

#[tauri::command]
pub async fn run_net_test(
    state: State<'_, AppState>,
    on_progress: Channel<u32>,
) -> Result<NetReport, CommandError> {
    long_job(&state, move |cancel| {
        nettest::run(cancel, |p| {
            let _ = on_progress.send(p);
        })
    })
    .await
}

#[tauri::command]
pub async fn list_drives() -> Result<Vec<Drive>, CommandError> {
    blocking(diskmap::drives).await
}

#[tauri::command]
pub async fn map_disk(
    state: State<'_, AppState>,
    letter: String,
    on_progress: Channel<u64>,
) -> Result<DiskMap, CommandError> {
    if !diskmap::drives().iter().any(|d| d.letter == letter) {
        return Err(CommandError::new("internal", format!("no such drive: {letter}")));
    }
    long_job(&state, move |cancel| {
        diskmap::build(std::path::Path::new(&format!(r"{letter}\\")), cancel, |b| {
            let _ = on_progress.send(b);
        })
    })
    .await
}

#[tauri::command]
pub async fn reveal_path(path: String) -> Result<(), CommandError> {
    diskmap::reveal(&path).map_err(CommandError::internal)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex as StdMutex};

    use super::*;
    use crate::backend::{DryRunBackend, FakeBackend};

    #[derive(Default)]
    struct Calls {
        protection_on: bool,
        create_fails: bool,
        log: Vec<String>,
    }

    struct FakeOps(Arc<StdMutex<Calls>>);

    impl SystemOps for FakeOps {
        fn protection_enabled(&self, _: &str) -> Result<bool> {
            let mut c = self.0.lock().unwrap();
            c.log.push("protection_enabled".into());
            Ok(c.protection_on)
        }
        fn create_restore_point(&self, d: &str) -> Result<()> {
            let mut c = self.0.lock().unwrap();
            c.log.push(format!("create_restore_point {d}"));
            if c.create_fails {
                anyhow::bail!("vss busy");
            }
            Ok(())
        }
        fn enable_protection(&self, d: &str) -> Result<()> {
            self.0.lock().unwrap().log.push(format!("enable_protection {d}"));
            Ok(())
        }
        fn run_tool(&self, id: ToolId) -> Result<()> {
            self.0.lock().unwrap().log.push(format!("run_tool {id:?}"));
            Ok(())
        }
    }

    const PATH: &str = r"SOFTWARE\Test";

    fn test_catalog() -> Catalog {
        Catalog {
            tweaks: vec![simple_tweak(
                "t1",
                vec![Op::RegSet {
                    hive: Hive::Hklm,
                    path: PATH.into(),
                    name: "v".into(),
                    data: RegData::Dword(1),
                }],
            )],
        }
    }

    fn state(name: &str, dry: bool) -> (AppState, Arc<StdMutex<Calls>>, PathBuf) {
        let root = std::env::temp_dir().join(format!("alacran-cmd-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let calls = Arc::new(StdMutex::new(Calls::default()));
        let log_path = root.join("apply.log");
        let backups = root.join("backups");
        let (backend, store): (Box<dyn SystemBackend + Send>, BackupStore) = if dry {
            (
                Box::new(DryRunBackend::new(FakeBackend::new(), Some(log_path.clone()))),
                BackupStore::new_dry_run(&backups),
            )
        } else {
            (Box::new(FakeBackend::new()), BackupStore::new(&backups))
        };
        let st = AppState {
            dry_run: dry,
            backend: Mutex::new(backend),
            catalog: test_catalog(),
            sysinfo: SystemInfo {
                build: 26100,
                ..Default::default()
            },
            store,
            settings_path: root.join("local").join("settings.json"),
            log_path,
            restore_point_done: Mutex::new(false),
            scan_cancel: Mutex::new(None),
            ops: Box::new(FakeOps(calls.clone())),
            game: GameMode::new(&root),
        };
        (st, calls, root)
    }

    fn sel() -> Vec<Selection> {
        vec![Selection {
            tweak_id: "t1".into(),
            option_id: None,
        }]
    }

    fn freq(st: &AppState) -> Option<RegData> {
        lock(&st.backend)
            .reg_get(
                Hive::Hklm,
                r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\SystemRestore",
                "SystemRestorePointCreationFrequency",
            )
            .unwrap()
    }

    #[test]
    fn open_link_rejects_unknown_url() {
        for bad in [
            "https://evil.example.com",
            "http://www.alacrantweak.com",
            "https://www.alacrantweak.com.evil.com",
            "https://www.alacrantweak.com/",
            "file:///C:/Windows/System32/cmd.exe",
            "mailto:other@example.com",
            "https://kick.com/alacranfps/",
            "http://kick.com/alacranfps",
            "https://kick.com/alacranfps?x=1",
            "",
        ] {
            let e = check_link(bad).unwrap_err();
            assert_eq!(e.code, "link_not_allowed", "{bad}");
        }
        for ok in ALLOWED_LINKS {
            check_link(ok).unwrap();
        }
        assert_eq!(ALLOWED_LINKS.len(), 8);
        check_link("https://kick.com/alacranfps").unwrap();
    }

    #[test]
    fn protection_off_blocks_apply_and_writes_nothing() {
        let (st, calls, root) = state("off", false);
        let e = st.apply_tweaks(&sel(), true, &mut |_| {}).unwrap_err();
        assert_eq!(e.code, "system_protection_off");
        assert_eq!(freq(&st), None);
        assert_eq!(calls.lock().unwrap().log, ["protection_enabled"]);
        assert!(st.list_sessions().unwrap().sessions.is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn restore_point_flow_runs_once_and_is_revertible() {
        let (st, calls, root) = state("flow", false);
        calls.lock().unwrap().protection_on = true;
        let rep = st.apply_tweaks(&sel(), true, &mut |_| {}).unwrap();
        assert_eq!(rep.applied, 1);
        // the frequency override lasts only while the point is made
        assert_eq!(freq(&st), None);
        assert_eq!(
            calls.lock().unwrap().log,
            ["protection_enabled", "create_restore_point Alacran Tweak Tool"]
        );
        // second apply: no new restore point
        st.apply_tweaks(&sel(), true, &mut |_| {}).unwrap();
        assert_eq!(calls.lock().unwrap().log.len(), 2);
        // frequency session (flagged internal) + 2 tweak sessions
        let list = st.list_sessions().unwrap();
        assert_eq!(list.sessions.len(), 3);
        assert!(list.broken.is_empty());
        let internal: Vec<bool> = list.sessions.iter().map(|s| s.internal).collect();
        assert_eq!(internal.iter().filter(|i| **i).count(), 1, "{internal:?}");
        // revert everything: the frequency value is gone again
        let r = st.revert_all(&mut |_| {}).unwrap();
        assert!(r.failed.is_empty(), "{r:?}");
        assert_eq!(freq(&st), None);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn restore_point_failure_and_force() {
        let (st, calls, root) = state("fail", false);
        {
            let mut c = calls.lock().unwrap();
            c.protection_on = true;
            c.create_fails = true;
        }
        let e = st.apply_tweaks(&sel(), true, &mut |_| {}).unwrap_err();
        assert_eq!(e.code, "restore_point_failed");
        // the frequency tweak is rolled back: no value, its session already reverted
        assert_eq!(freq(&st), None);
        assert!(st.list_sessions().unwrap().sessions.iter().all(|s| s.reverted && s.internal));
        // user chose to continue; force never touches the restore point
        let rep = st.apply_tweaks(&sel(), false, &mut |_| {}).unwrap();
        assert_eq!(rep.applied, 1);
        assert_eq!(
            calls.lock().unwrap().log,
            ["protection_enabled", "create_restore_point Alacran Tweak Tool"]
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn apply_log_has_one_line_per_entry_and_summary() {
        let (st, calls, root) = state("log", false);
        calls.lock().unwrap().protection_on = true;
        st.apply_tweaks(&sel(), true, &mut |_| {}).unwrap();
        let log = std::fs::read_to_string(&st.log_path).unwrap();
        assert!(
            log.lines()
                .any(|l| l.contains("APPLY session=") && l.contains("tweak=t1 target=") && l.ends_with(" ok")),
            "{log}"
        );
        assert!(log.lines().any(|l| l.contains("SUMMARY") && l.contains("applied=1")), "{log}");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn dry_run_never_calls_host_ops_and_logs_would() {
        let (st, calls, root) = state("dry", true);
        st.apply_tweaks(&sel(), true, &mut |_| {}).unwrap();
        st.enable_protection().unwrap();
        st.run_tool(ToolId::Sfc).unwrap();
        assert!(calls.lock().unwrap().log.is_empty());
        let log = std::fs::read_to_string(&st.log_path).unwrap();
        assert!(log.contains("WOULD CREATE_RESTORE_POINT"), "{log}");
        assert!(log.contains("WOULD REG_SET"), "{log}");
        assert!(log.contains("WOULD ENABLE_SYSTEM_PROTECTION"), "{log}");
        assert!(log.contains("WOULD RUN_TOOL Sfc"), "{log}");
        assert_eq!(st.list_sessions().unwrap().sessions.len(), 2);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn revert_category_reverts_and_logs_summary() {
        let (mut st, calls, root) = state("revcat", false);
        calls.lock().unwrap().protection_on = true;
        st.catalog.tweaks[0].category = "network".into();
        st.apply_tweaks(&sel(), false, &mut |_| {}).unwrap();
        assert_eq!(st.revert_category("power", &mut |_| {}).unwrap().reverted, 0);
        assert_eq!(st.revert_category("network", &mut |_| {}).unwrap().reverted, 1);
        let log = std::fs::read_to_string(&st.log_path).unwrap();
        assert!(
            log.contains("REVERT_CATEGORY SUMMARY category=network reverted=1"),
            "{log}"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn revert_tweak_reverts_only_that_tweak_and_logs_it() {
        let (st, calls, root) = state("revone", false);
        calls.lock().unwrap().protection_on = true;
        assert!(!st.catalog_views()[0].undoable);
        st.apply_tweaks(&sel(), false, &mut |_| {}).unwrap();
        assert!(st.catalog_views()[0].undoable);
        assert_eq!(st.revert_tweak("other", &mut |_| {}).unwrap().reverted, 0);
        assert_eq!(st.revert_tweak("t1", &mut |_| {}).unwrap().reverted, 1);
        assert!(!st.catalog_views()[0].undoable);
        let log = std::fs::read_to_string(&st.log_path).unwrap();
        assert!(log.contains("REVERT_TWEAK SUMMARY id=t1 reverted=1"), "{log}");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn catalog_views_hide_internal_tweak_and_flag_availability() {
        let (mut st, _, root) = state("cat", false);
        st.catalog = crate::catalog::load_embedded();
        st.sysinfo.build = 1;
        let views = st.catalog_views();
        assert_eq!(views.len(), st.catalog.tweaks.len());
        assert!(views.iter().all(|v| v.tweak.id != RESTORE_FREQUENCY_ID));
        assert!(views.iter().any(|v| !v.available));
        let json = serde_json::to_value(&views[0]).unwrap();
        assert!(json.get("id").is_some() && json.get("state").is_some());
        assert_eq!(json["available"], false);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn profile_switch_and_normal_restore_the_first_values() {
        let (st, _, root) = state("profile", false);
        let e = st.set_profile(Some(Profile::Game)).unwrap_err();
        assert_eq!(e.code, "profile_unsupported");
        let mut be = FakeBackend::new();
        let scheme = "scheme-1".to_string();
        be.active = scheme.clone();
        for t in Profile::Game.tweaks() {
            if let Op::PowerValue { subgroup, setting, .. } = &t.ops[0] {
                // One setting is missing on this PC; the others must still work.
                if t.id.contains("94d3a615") {
                    continue;
                }
                be.power.insert((scheme.clone(), subgroup.clone(), setting.clone()), (33, 50));
            }
        }
        *lock(&st.backend) = Box::new(be);
        assert_eq!(st.active_profile(), None);
        st.set_profile(Some(Profile::Quiet)).unwrap();
        assert_eq!(st.active_profile(), Some(Profile::Quiet));
        st.set_profile(Some(Profile::Game)).unwrap();
        assert_eq!(st.active_profile(), Some(Profile::Game));
        // Profile switches stay out of the undo list the user sees.
        assert!(st.list_sessions().unwrap().sessions.iter().all(|s| s.internal));
        st.set_profile(None).unwrap();
        assert_eq!(st.active_profile(), None);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn startup_toggle_refuses_unknown_entries() {
        let (st, _, root) = state("startup", false);
        let e = st.set_startup("user|alacran-yok", false).unwrap_err();
        assert_eq!(e.code, "startup_unknown");
        assert!(st.list_sessions().unwrap().sessions.is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn allowed_links_replaces_vercel_with_dilsadseker() {
        check_link("https://dilsadseker.dev").unwrap();
        let e = check_link("https://alacran.vercel.app").unwrap_err();
        assert_eq!(e.code, "link_not_allowed");
    }

    #[test]
    fn fix_target_maps_to_fixed_uris() {
        assert_eq!(fix_target_uri(FixTarget::StartupApps), "ms-settings:startupapps");
        assert_eq!(fix_target_uri(FixTarget::Display), "ms-settings:display-advanced");
        assert_eq!(fix_target_uri(FixTarget::Storage), "ms-settings:storagesense");
        assert_eq!(fix_target_uri(FixTarget::Power), "ms-settings:powersleep");
        assert_eq!(fix_target_uri(FixTarget::WindowsUpdate), "ms-settings:windowsupdate");
        assert_eq!(fix_target_uri(FixTarget::DeviceManager), "devmgmt.msc");
        assert_eq!(fix_target_uri(FixTarget::TaskManager), "taskmgr.exe");
        for (target, host) in [
            (FixTarget::DriverNvidia, "https://www.nvidia.com/"),
            (FixTarget::DriverAmd, "https://www.amd.com/"),
            (FixTarget::DriverIntel, "https://www.intel.com/"),
        ] {
            assert!(fix_target_uri(target).starts_with(host));
        }
    }

    #[test]
    fn concurrent_scan_returns_scan_running_and_cancel_sets_flag() {
        let (st, _, root) = state("scan", false);
        let flag = st.begin_scan().unwrap();
        assert!(!flag.load(Ordering::Relaxed));
        let err = st.begin_scan().unwrap_err();
        assert_eq!(err.code, "scan_running");
        st.cancel_scan();
        assert!(flag.load(Ordering::Relaxed));
        st.finish_scan();
        // After finishing, a new scan can start.
        let flag2 = st.begin_scan().unwrap();
        assert!(!flag2.load(Ordering::Relaxed));
        st.finish_scan();
        let _ = std::fs::remove_dir_all(root);
    }
}
