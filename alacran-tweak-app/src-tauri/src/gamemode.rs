//! Game mode: while a game runs, the Game profile is on and the chosen programs are closed.
//! Everything is put back when the game ends, when the app quits, or at the next start after a crash.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::commands::AppState;
use crate::profiles::Profile;
use crate::scan::checks::snapshot_processes;

const TICK: Duration = Duration::from_secs(2);
/// Missed ticks before a game counts as closed; some games restart themselves once.
const GONE_TICKS: u32 = 3;
/// The same while something else from the game's folder runs: launchers and anti-cheat starters
/// close long before the game itself has a window.
const LOADING_TICKS: u32 = 30;

/// Folders whose direct children are games.
const LIBRARIES: &[&str] = &[
    r"\steamapps\common\",
    r"\epic games\",
    r"\riot games\",
    r"\xboxgames\",
    r"\gog games\",
    r"\gog galaxy\games\",
    r"\ea games\",
    r"\ubisoft game launcher\games\",
];
/// Children of those folders that are not games.
const NOT_GAMES: &[&str] = &[
    "launcher",
    "riot client",
    "wallpaper_engine",
    "steamworks shared",
    "steamvr",
    "directxredist",
    "epic online services",
];
/// Closing one of these can close the game itself, so they are never offered or closed.
const KEEP_RUNNING: &[&str] = &[
    "steam.exe",
    "steamwebhelper.exe",
    "steamservice.exe",
    "epicgameslauncher.exe",
    "epicwebhelper.exe",
    "riotclientservices.exe",
    "riot client.exe",
    "vgtray.exe",
    "eadesktop.exe",
    "eabackgroundservice.exe",
    "upc.exe",
    "ubisoftconnect.exe",
    "galaxyclient.exe",
    "battle.net.exe",
    "explorer.exe",
];

/// The game folder a path belongs to: `C:\...\steamapps\common\Hades\x64\Hades.exe` gives
/// `C:\...\steamapps\common\Hades`.
pub fn game_root(path: &str) -> Option<&str> {
    // ASCII lowercase keeps byte offsets equal to the original.
    let low = path.to_ascii_lowercase();
    let start = LIBRARIES
        .iter()
        .find_map(|m| low.find(m).map(|i| i + m.len()))?;
    let len = low[start..].find('\\').unwrap_or(low.len() - start);
    let name = &low[start..start + len];
    (!name.is_empty() && !NOT_GAMES.contains(&name)).then(|| &path[..start + len])
}

fn file_name(path: &str) -> &str {
    path.rsplit('\\').next().unwrap_or(path)
}

fn is_game(path: &str, own: &[String]) -> bool {
    own.iter().any(|g| g.eq_ignore_ascii_case(path))
        // A game's own folder also holds crash reporters and installers; those never stay in front.
        || game_root(path).is_some_and(|root| root.len() < path.len())
}

/// What else runs from the folder of `game`: `None` for nothing, else the one with a window, if any.
fn folder_mate(
    game: &str,
    running: &BTreeMap<u32, String>,
    windows: &HashSet<u32>,
) -> Option<Option<String>> {
    let root = game_root(game)?;
    let mut mates = running
        .iter()
        .filter(|(_, p)| game_root(p).is_some_and(|r| r.eq_ignore_ascii_case(root)))
        .peekable();
    mates.peek()?;
    Some(mates.find(|(pid, _)| windows.contains(pid)).map(|(_, p)| p.clone()))
}

/// The profile to switch to when the game ends; `None` leaves everything as it is.
fn profile_after(before: Option<Profile>, now: Option<Profile>) -> Option<Option<Profile>> {
    match now {
        _ if before == Some(Profile::Game) => None,
        Some(Profile::Game) => Some(before),
        // Another profile picked during the game stays.
        Some(_) => None,
        // The Windows power plan changed during the game: ours is still on the old plan.
        None => Some(None),
    }
}

fn may_close(path: &str) -> bool {
    let low = path.to_ascii_lowercase();
    !KEEP_RUNNING.contains(&file_name(&low))
        && !low.contains(r"\windowsapps\")
        && !low.contains(r"\windows defender")
        && !low.starts_with(&windows_dir())
        && game_root(path).is_none()
}

fn windows_dir() -> String {
    let dir = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    format!(r"{}\", dir.to_ascii_lowercase())
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct GameConfig {
    pub enabled: bool,
    /// Executable names to close, e.g. `Discord.exe`: some programs change folder at every update.
    pub close: Vec<String>,
    /// Full paths of games outside the known library folders.
    pub games: Vec<String>,
}

/// What has to be put back. On disk before anything changes, so a crash cannot lose it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Session {
    game: String,
    /// The profile that was on; `None` when there was none.
    before: Option<Profile>,
    closed: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GameStatus {
    pub config: GameConfig,
    /// File name of the running game.
    pub playing: Option<String>,
    pub closed: Vec<String>,
}

pub struct GameMode {
    config_path: PathBuf,
    state_path: PathBuf,
    config: Mutex<GameConfig>,
    session: Mutex<Option<Session>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn write_json<T: Serialize>(path: &Path, v: &T) -> anyhow::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(v)?)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

impl GameMode {
    pub fn new(dir: &Path) -> Self {
        let config_path = dir.join("game-mode.json");
        Self {
            config: Mutex::new(read_json(&config_path).unwrap_or_default()),
            config_path,
            state_path: dir.join("game-state.json"),
            session: Mutex::new(None),
        }
    }

    pub fn status(&self) -> GameStatus {
        let s = lock(&self.session);
        GameStatus {
            config: lock(&self.config).clone(),
            playing: s.as_ref().map(|s| file_name(&s.game).to_string()),
            closed: s.as_ref().map_or_else(Vec::new, |s| {
                s.closed.iter().map(|p| file_name(p).to_string()).collect()
            }),
        }
    }

    pub fn set_config(&self, c: GameConfig) -> anyhow::Result<()> {
        write_json(&self.config_path, &c)?;
        *lock(&self.config) = c;
        Ok(())
    }
}

fn begin(app: &AppState, game: String, close: &[String]) {
    let targets: BTreeMap<u32, String> = running()
        .into_iter()
        .filter(|(_, path)| {
            may_close(path)
                && !path.eq_ignore_ascii_case(&game)
                && close.iter().any(|c| c.eq_ignore_ascii_case(file_name(path)))
        })
        .collect();
    let mut closed: Vec<String> = Vec::new();
    for path in targets.values() {
        if !closed.iter().any(|c| c.eq_ignore_ascii_case(path)) {
            closed.push(path.clone());
        }
    }
    let mut session = Session {
        game,
        before: app.active_profile(),
        closed,
    };
    app.log_note(&format!(
        "GAME_MODE start game={} close={:?}",
        session.game, session.closed
    ));
    if !app.dry_run {
        if let Err(e) = write_json(&app.game.state_path, &session) {
            // Without the record a crash could not be undone, so nothing is changed.
            app.log_note(&format!("GAME_MODE cannot save state: {e:#}"));
            session.closed.clear();
            *lock(&app.game.session) = Some(session);
            return;
        }
    }
    if session.before != Some(Profile::Game) {
        if let Err(e) = app.set_profile(Some(Profile::Game)) {
            app.log_note(&format!("GAME_MODE profile error: {}", e.message));
        }
    }
    if !app.dry_run {
        let left = win::close(&targets);
        session.closed.retain(|p| !left.iter().any(|l| l.eq_ignore_ascii_case(p)));
        let _ = write_json(&app.game.state_path, &session);
    }
    *lock(&app.game.session) = Some(session);
}

fn finish(app: &AppState, s: Session) {
    app.log_note(&format!("GAME_MODE end game={} reopen={:?}", s.game, s.closed));
    if app.dry_run {
        return;
    }
    if let Some(p) = profile_after(s.before, app.active_profile()) {
        if let Err(e) = app.set_profile(p) {
            app.log_note(&format!("GAME_MODE profile error: {}", e.message));
        }
    }
    let now = running();
    for path in &s.closed {
        let open = now
            .values()
            .any(|p| file_name(p).eq_ignore_ascii_case(file_name(path)));
        if !open && may_close(path) {
            win::open_as_user(path);
        }
    }
    let _ = std::fs::remove_file(&app.game.state_path);
}

/// Puts everything back if a game is running. Called when the app quits.
pub fn stop(app: &AppState) {
    let s = lock(&app.game.session).take();
    if let Some(s) = s {
        finish(app, s);
    }
}

pub fn spawn(handle: tauri::AppHandle) {
    let _ = std::thread::Builder::new()
        .name("game-mode".into())
        .spawn(move || {
            let app = handle.state::<AppState>();
            if !app.dry_run {
                if let Some(s) = read_json::<Session>(&app.game.state_path) {
                    finish(&app, s);
                }
            }
            let mut missed = 0;
            loop {
                std::thread::sleep(TICK);
                tick(&app, &mut missed);
            }
        });
}

fn tick(app: &AppState, missed: &mut u32) {
    let config = lock(&app.game.config).clone();
    let game = lock(&app.game.session).as_ref().map(|s| s.game.clone());
    match game {
        Some(game) => {
            let alive = snapshot_processes()
                .is_none_or(|l| l.iter().any(|p| p.name.eq_ignore_ascii_case(file_name(&game))));
            *missed = if alive { 0 } else { *missed + 1 };
            let mut limit = GONE_TICKS;
            if !alive {
                if let Some(mate) = folder_mate(&game, &running(), &win::visible_window_pids()) {
                    limit = LOADING_TICKS;
                    if let Some(path) = mate {
                        *missed = 0;
                        if let Some(s) = lock(&app.game.session).as_mut() {
                            s.game = path;
                        }
                    }
                }
            }
            if *missed >= limit || !config.enabled {
                *missed = 0;
                stop(app);
            }
        }
        None if config.enabled => {
            if let Some(path) = win::foreground_path().filter(|p| is_game(p, &config.games)) {
                begin(app, path, &config.close);
            }
        }
        None => {}
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RunningApp {
    pub name: String,
    pub path: String,
    pub ram_mb: u64,
    pub has_window: bool,
    /// False for launchers, Windows parts and Store apps: those are only offered as a game.
    pub closable: bool,
}

/// pid and path of every process of the signed-in user, without this app.
fn running() -> BTreeMap<u32, String> {
    let me = std::process::id();
    snapshot_processes()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p.pid != 0 && p.pid != me && win::same_session(p.pid, me))
        .filter_map(|p| Some((p.pid, win::process_path(p.pid)?)))
        .collect()
}

pub fn running_apps() -> Vec<RunningApp> {
    let windows = win::visible_window_pids();
    let own = win::process_path(std::process::id()).unwrap_or_default();
    let mut apps: BTreeMap<String, RunningApp> = BTreeMap::new();
    for (pid, path) in running() {
        let low = path.to_ascii_lowercase();
        if low.starts_with(&windows_dir()) || path == own || low.contains("msedgewebview2.exe") {
            continue;
        }
        let a = apps.entry(low).or_insert_with(|| RunningApp {
            name: file_name(&path).to_string(),
            closable: may_close(&path),
            path,
            ram_mb: 0,
            has_window: false,
        });
        a.ram_mb += win::ram_bytes(pid) / (1024 * 1024);
        a.has_window |= windows.contains(&pid);
    }
    let mut out: Vec<_> = apps.into_values().collect();
    out.sort_by(|a, b| b.ram_mb.cmp(&a.ram_mb));
    out
}

pub mod win {
    use std::collections::{BTreeMap, HashSet};
    use std::time::{Duration, Instant};

    use ::windows::core::{BOOL, PWSTR};
    use ::windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, WPARAM};
    use ::windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use ::windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    use ::windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, TerminateProcess, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };
    use ::windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindowThreadProcessId, IsWindowVisible, PostMessageW,
        WM_CLOSE,
    };

    pub fn process_path(pid: u32) -> Option<String> {
        let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let r = unsafe {
            QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)
        };
        let _ = unsafe { CloseHandle(h) };
        r.ok()?;
        Some(String::from_utf16_lossy(buf.get(..len as usize)?))
    }

    pub fn ram_bytes(pid: u32) -> u64 {
        let Ok(h) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else {
            return 0;
        };
        let mut c = PROCESS_MEMORY_COUNTERS::default();
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let ok = unsafe { GetProcessMemoryInfo(h, &mut c, size) }.is_ok();
        let _ = unsafe { CloseHandle(h) };
        if ok {
            c.WorkingSetSize as u64
        } else {
            0
        }
    }

    pub fn same_session(a: u32, b: u32) -> bool {
        let session = |pid| {
            let mut s = 0u32;
            unsafe { ProcessIdToSessionId(pid, &mut s) }.ok().map(|()| s)
        };
        session(a).is_some_and(|s| session(b) == Some(s))
    }

    pub fn foreground_path() -> Option<String> {
        let mut pid = 0u32;
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_invalid() {
                return None;
            }
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        (pid != 0).then(|| process_path(pid)).flatten()
    }

    unsafe extern "system" fn collect(hwnd: HWND, out: LPARAM) -> BOOL {
        // SAFETY: `out` is the Vec passed by `visible_windows`, alive for the whole call.
        let list = unsafe { &mut *(out.0 as *mut Vec<(HWND, u32)>) };
        if unsafe { IsWindowVisible(hwnd) }.as_bool() {
            let mut pid = 0u32;
            unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
            list.push((hwnd, pid));
        }
        true.into()
    }

    fn visible_windows() -> Vec<(HWND, u32)> {
        let mut list: Vec<(HWND, u32)> = Vec::new();
        let _ = unsafe { EnumWindows(Some(collect), LPARAM(&mut list as *mut _ as isize)) };
        list
    }

    pub fn visible_window_pids() -> HashSet<u32> {
        visible_windows().into_iter().map(|(_, pid)| pid).collect()
    }

    /// Asks each program to close, like its X button. After a few seconds a program whose window
    /// is still there is left alone (it may be asking to save); one that only went to the tray is
    /// ended. Returns the paths that are still running.
    pub fn close(targets: &BTreeMap<u32, String>) -> Vec<String> {
        for (hwnd, pid) in visible_windows() {
            if targets.contains_key(&pid) {
                let _ = unsafe { PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) };
            }
        }
        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until && targets.keys().any(|p| process_path(*p).is_some()) {
            std::thread::sleep(Duration::from_millis(250));
        }
        let windows = visible_window_pids();
        // One open window keeps every process of that program.
        let keep: Vec<String> = targets
            .iter()
            .filter(|(pid, _)| windows.contains(pid))
            .map(|(_, path)| path.clone())
            .collect();
        for (pid, path) in targets {
            // The path check guards against a process id Windows has handed out again.
            if keep.contains(path) || process_path(*pid).as_deref() != Some(path) {
                continue;
            }
            if let Ok(h) = unsafe { OpenProcess(PROCESS_TERMINATE, false, *pid) } {
                let _ = unsafe { TerminateProcess(h, 0) };
                let _ = unsafe { CloseHandle(h) };
            }
        }
        keep
    }

    /// Starts a program through the running Explorer, so it does not inherit our admin rights.
    pub fn open_as_user(path: &str) {
        if std::path::Path::new(path).is_file() && path.to_ascii_lowercase().ends_with(".exe") {
            crate::diskmap::explorer(&format!("\"{path}\""));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_games_in_library_folders() {
        assert_eq!(
            game_root(r"D:\SteamLibrary\steamapps\common\Hades\x64\Hades.exe"),
            Some(r"D:\SteamLibrary\steamapps\common\Hades")
        );
        assert_eq!(game_root(r"C:\XboxGames\Forza"), Some(r"C:\XboxGames\Forza"));
        assert_eq!(game_root(r"C:\Program Files (x86)\Epic Games\Launcher\Portal\a.exe"), None);
        assert_eq!(game_root(r"C:\Riot Games\Riot Client\RiotClientServices.exe"), None);
        assert_eq!(game_root(r"C:\Windows\explorer.exe"), None);
        assert_eq!(game_root(r"D:\İçerik\steamapps\common\Şah\a.exe"), Some(r"D:\İçerik\steamapps\common\Şah"));
    }

    #[test]
    fn game_is_library_exe_or_users_own_choice() {
        assert!(is_game(r"C:\Riot Games\VALORANT\live\V.exe", &[]));
        assert!(!is_game(r"C:\Games\Mine\m.exe", &[]));
        assert!(is_game(r"C:\Games\Mine\M.exe", &[r"c:\games\mine\m.exe".into()]));
    }

    #[test]
    fn a_launcher_hands_over_to_its_game() {
        let game = r"D:\steamapps\common\Elden\start_protected.exe";
        let real = r"D:\SteamApps\common\elden\bin\elden.exe".to_string();
        let run = BTreeMap::from([
            (1, r"D:\steamapps\common\Other\o.exe".to_string()),
            (2, real.clone()),
        ]);
        let windows = |pids: &[u32]| pids.iter().copied().collect::<HashSet<_>>();
        assert_eq!(folder_mate(game, &run, &windows(&[1])), Some(None));
        assert_eq!(folder_mate(game, &run, &windows(&[1, 2])), Some(Some(real)));
        assert_eq!(folder_mate(r"D:\steamapps\common\Gone\g.exe", &run, &windows(&[1])), None);
        assert_eq!(folder_mate(r"C:\Mine\m.exe", &run, &windows(&[1])), None);
    }

    #[test]
    fn only_our_own_profile_is_taken_back() {
        use Profile::*;
        assert_eq!(profile_after(Some(Quiet), Some(Game)), Some(Some(Quiet)));
        assert_eq!(profile_after(None, Some(Game)), Some(None));
        assert_eq!(profile_after(Some(Quiet), None), Some(None));
        assert_eq!(profile_after(None, Some(Battery)), None);
        assert_eq!(profile_after(Some(Game), Some(Game)), None);
    }

    #[test]
    fn never_closes_launchers_windows_store_apps_or_games() {
        for p in [
            r"C:\Program Files (x86)\Steam\steam.exe",
            r"C:\Windows\System32\dwm.exe",
            r"C:\Program Files\WindowsApps\x\Spotify.exe",
            r"C:\Riot Games\VALORANT\V.exe",
        ] {
            assert!(!may_close(p), "{p}");
        }
        assert!(may_close(r"C:\Users\a\AppData\Local\Discord\app-1\Discord.exe"));
    }

    #[test]
    fn config_survives_a_restart_and_a_broken_file() {
        let dir = std::env::temp_dir().join(format!("alacran-game-{}", std::process::id()));
        let c = GameConfig {
            enabled: true,
            close: vec!["Discord.exe".into()],
            games: Vec::new(),
        };
        GameMode::new(&dir).set_config(c.clone()).unwrap();
        assert_eq!(GameMode::new(&dir).status().config, c);
        std::fs::write(dir.join("game-mode.json"), "{").unwrap();
        assert_eq!(GameMode::new(&dir).status().config, GameConfig::default());
        let _ = std::fs::remove_dir_all(dir);
    }
}
