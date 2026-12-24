//! Disk map: which folders, files and games take the most space. Never deletes anything.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;

use crate::gamemode::game_root;
use crate::scan::ScanError;

/// Files at least this big get their own box; the rest count towards their folder.
const BIG_FILE: u64 = 64 * 1024 * 1024;
const MAX_GAMES: usize = 30;
/// Files at least this big and this long unused are listed.
const OLD_FILE: u64 = 1 << 30;
const OLD_DAYS: i64 = 180;
const MAX_OLD: usize = 30;
/// Windows counts file times in 100 ns steps.
const DAY: i64 = 86_400 * 10_000_000;

#[derive(Debug, Clone, Serialize)]
pub struct Drive {
    /// `C:`
    pub letter: String,
    pub total: u64,
    pub free: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MapNode {
    pub name: String,
    pub size: u64,
    pub is_file: bool,
    /// Largest first. Smaller items are left out, so the sizes add up to less than `size`.
    pub children: Vec<MapNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GameSize {
    pub name: String,
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OldFile {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub days: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiskMap {
    pub root: MapNode,
    pub games: Vec<GameSize>,
    /// Big files nobody used for months, largest first.
    pub old: Vec<OldFile>,
    /// Windows records when files are opened; without it `old` only knows about changes.
    pub tracks_opening: bool,
    /// Folders Windows did not let us read.
    pub skipped: usize,
}

struct Node {
    parent: usize,
    name: String,
    size: u64,
    is_file: bool,
    /// Last time the file was opened or changed (Windows file time); 0 for folders.
    used: i64,
}

/// Windows can be set not to record when a file is opened; then the recorded time is stale.
fn tracks_opening() -> bool {
    winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
        .open_subkey(r"SYSTEM\CurrentControlSet\Control\FileSystem")
        .and_then(|k| k.get_value::<u32, _>("NtfsDisableLastAccessUpdate"))
        .is_ok_and(|v| v & 1 == 0)
}

fn file_time_now() -> i64 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    (secs + 11_644_473_600) * 10_000_000
}

/// Files of Windows, programs and games are left out: removing them by hand breaks things.
fn is_personal(path: &str) -> bool {
    let mut parts = path.split('\\').skip(1);
    let top = parts.next().unwrap_or_default().to_ascii_lowercase();
    let system = [
        "windows",
        "program files",
        "program files (x86)",
        "programdata",
        "$recycle.bin",
        "system volume information",
    ];
    !system.contains(&top.as_str()) && !top.ends_with(".sys") && game_root(path).is_none()
}

pub fn drives() -> Vec<Drive> {
    use ::windows::core::PCWSTR;
    use ::windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW};
    const DRIVE_FIXED: u32 = 3;

    (b'A'..=b'Z')
        .filter_map(|l| {
            let letter = format!("{}:", l as char);
            let root = crate::backend::windows::wide(&format!(r"{letter}\"));
            let p = PCWSTR(root.as_ptr());
            if unsafe { GetDriveTypeW(p) } != DRIVE_FIXED {
                return None;
            }
            let (mut total, mut free) = (0u64, 0u64);
            unsafe { GetDiskFreeSpaceExW(p, None, Some(&mut total), Some(&mut free)) }.ok()?;
            Some(Drive { letter, total, free })
        })
        .collect()
}

struct Entry {
    name: String,
    is_dir: bool,
    /// Space it takes on the disk; less than its length when compressed or sparse.
    size: u64,
    /// The same for every hard link of one file; `None` when the disk has no such number.
    id: Option<i64>,
    used: i64,
}

/// One folder, without links and junctions: they lead to files counted elsewhere.
fn read_folder(dir: &Path) -> std::io::Result<Vec<Entry>> {
    use ::windows::Win32::Foundation::{ERROR_NO_MORE_FILES, HANDLE};
    use ::windows::Win32::Storage::FileSystem::{
        FileIdBothDirectoryInfo, GetFileInformationByHandleEx, FILE_ID_BOTH_DIR_INFO,
    };
    use std::mem::offset_of;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    const LIST_DIRECTORY: u32 = 1;
    const SHARE_ALL: u32 = 7;
    const BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const DIRECTORY: u32 = 0x10;
    const REPARSE_POINT: u32 = 0x400;
    const OFFLINE: u32 = 0x1000;
    const RECALL_ON_DATA_ACCESS: u32 = 0x40_0000;
    /// Set in the tag of links and junctions, not in that of OneDrive folders.
    const NAME_SURROGATE: u32 = 0x2000_0000;

    let folder = std::fs::OpenOptions::new()
        .access_mode(LIST_DIRECTORY)
        .share_mode(SHARE_ALL)
        .custom_flags(BACKUP_SEMANTICS)
        .open(dir)?;
    let mut buf = vec![0u64; 8192];
    let bytes = buf.len() * 8;
    let mut out = Vec::new();
    loop {
        let read = unsafe {
            GetFileInformationByHandleEx(
                HANDLE(folder.as_raw_handle()),
                FileIdBothDirectoryInfo,
                buf.as_mut_ptr().cast(),
                bytes as u32,
            )
        };
        if let Err(e) = read {
            if e.code() == ERROR_NO_MORE_FILES.to_hresult() {
                return Ok(out);
            }
            return Err(std::io::Error::other(e));
        }
        let mut at = 0usize;
        loop {
            // Windows fills whole records, each aligned to 8 bytes, inside the buffer.
            let (info, name) = unsafe {
                let p = buf.as_ptr().cast::<u8>().add(at);
                let info = p.cast::<FILE_ID_BOTH_DIR_INFO>().read_unaligned();
                let name = std::slice::from_raw_parts(
                    p.add(offset_of!(FILE_ID_BOTH_DIR_INFO, FileName)).cast::<u16>(),
                    info.FileNameLength as usize / 2,
                );
                (info, String::from_utf16_lossy(name))
            };
            let attr = info.FileAttributes;
            // For a reparse point this field holds its tag.
            let link = attr & REPARSE_POINT != 0 && info.EaSize & NAME_SURROGATE != 0;
            if name != "." && name != ".." && !link {
                out.push(Entry {
                    name,
                    is_dir: attr & DIRECTORY != 0,
                    // OneDrive files that are only online take no space.
                    size: if attr & (OFFLINE | RECALL_ON_DATA_ACCESS) != 0 {
                        0
                    } else {
                        info.AllocationSize.max(0) as u64
                    },
                    used: info.LastAccessTime.max(info.LastWriteTime).max(info.CreationTime),
                    id: (info.FileId != 0 && info.FileId != -1).then_some(info.FileId),
                });
            }
            if info.NextEntryOffset == 0 {
                break;
            }
            at += info.NextEntryOffset as usize;
        }
    }
}

/// Reads the whole tree under `root`. `on_progress` gets the bytes found so far.
/// A file with several hard links counts once, in the folder that is read first.
pub fn build(
    root: &Path,
    cancel: &Arc<AtomicBool>,
    on_progress: impl Fn(u64) + Sync,
) -> Result<DiskMap, ScanError> {
    let nodes = Mutex::new(vec![Node {
        parent: 0,
        name: root.display().to_string(),
        size: 0,
        is_file: false,
        used: 0,
    }]);
    // The prefix lifts the 260 character limit on paths.
    let start = PathBuf::from(format!(r"\\?\{}", root.display()));
    let queue: Mutex<Vec<(usize, PathBuf)>> = Mutex::new(vec![(0, start)]);
    let seen: Mutex<HashSet<i64>> = Mutex::new(HashSet::new());
    // Folders queued or being read; 0 means the walk is finished.
    let open = AtomicUsize::new(1);
    let bytes = AtomicU64::new(0);
    let skipped = AtomicUsize::new(0);
    fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }

    let work = || {
        while !cancel.load(Ordering::Relaxed) {
            let Some((id, dir)) = lock(&queue).pop() else {
                if open.load(Ordering::Acquire) == 0 {
                    return;
                }
                std::thread::sleep(Duration::from_millis(1));
                continue;
            };
            let mut own = 0u64;
            let mut files = Vec::new();
            let mut dirs = Vec::new();
            match read_folder(&dir) {
                Ok(mut entries) => {
                    {
                        let mut seen = lock(&seen);
                        entries.retain(|e| {
                            e.is_dir || e.size == 0 || e.id.is_none_or(|id| seen.insert(id))
                        });
                    }
                    for e in entries {
                        if e.is_dir {
                            dirs.push(e.name);
                            continue;
                        }
                        bytes.fetch_add(e.size, Ordering::Relaxed);
                        if e.size >= BIG_FILE {
                            files.push((e.name, e.size, e.used));
                        } else {
                            own += e.size;
                        }
                    }
                }
                Err(_) => {
                    skipped.fetch_add(1, Ordering::Relaxed);
                }
            }
            let mut found = Vec::with_capacity(dirs.len());
            {
                let mut n = lock(&nodes);
                n[id].size += own;
                for (name, size, used) in files {
                    n.push(Node {
                        parent: id,
                        name,
                        size,
                        is_file: true,
                        used,
                    });
                }
                for name in dirs {
                    found.push((n.len(), dir.join(&name)));
                    n.push(Node {
                        parent: id,
                        name,
                        size: 0,
                        is_file: false,
                        used: 0,
                    });
                }
            }
            open.fetch_add(found.len(), Ordering::AcqRel);
            lock(&queue).extend(found);
            open.fetch_sub(1, Ordering::AcqRel);
        }
    };

    let threads = std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, 8));
    let finished = AtomicUsize::new(0);
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| {
                work();
                finished.fetch_add(1, Ordering::Release);
            });
        }
        while finished.load(Ordering::Acquire) < threads {
            std::thread::sleep(Duration::from_millis(100));
            on_progress(bytes.load(Ordering::Relaxed));
        }
    });
    if cancel.load(Ordering::Relaxed) {
        return Err(ScanError::Cancelled);
    }
    let nodes = nodes.into_inner().unwrap_or_else(|e| e.into_inner());
    Ok(DiskMap {
        tracks_opening: tracks_opening(),
        ..summarize(nodes, skipped.into_inner(), file_time_now())
    })
}

/// Adds sizes up to the root, then keeps only what is big enough to see.
fn summarize(mut nodes: Vec<Node>, skipped: usize, now: i64) -> DiskMap {
    // A child is always added after its parent, so one pass from the end is enough.
    for i in (1..nodes.len()).rev() {
        let (size, parent) = (nodes[i].size, nodes[i].parent);
        nodes[parent].size += size;
    }
    let min = (nodes[0].size / 2000).max(1);

    let path_of = |mut i: usize| {
        let mut parts = vec![nodes[i].name.as_str()];
        while i != 0 {
            i = nodes[i].parent;
            parts.push(&nodes[i].name);
        }
        parts.reverse();
        parts.join(r"\").replace(r"\\", r"\")
    };
    let mut games: Vec<GameSize> = nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| !n.is_file && n.size >= BIG_FILE)
        .filter_map(|(i, n)| {
            let path = path_of(i);
            (game_root(&path) == Some(path.as_str())).then(|| GameSize {
                name: n.name.clone(),
                size: n.size,
                path,
            })
        })
        .collect();
    games.sort_by(|a, b| b.size.cmp(&a.size));
    games.truncate(MAX_GAMES);

    let mut old: Vec<OldFile> = nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.is_file && n.size >= OLD_FILE && (now - n.used) / DAY >= OLD_DAYS)
        .map(|(i, n)| OldFile {
            name: n.name.clone(),
            path: path_of(i),
            size: n.size,
            days: (now - n.used) / DAY,
        })
        .filter(|f| is_personal(&f.path))
        .collect();
    old.sort_by_key(|f| std::cmp::Reverse(f.size));
    old.truncate(MAX_OLD);

    // Built from the end too, so a very deep folder cannot overflow the stack.
    let mut built: Vec<Vec<MapNode>> = vec![Vec::new(); nodes.len()];
    let mut root = None;
    for i in (0..nodes.len()).rev() {
        if i != 0 && nodes[i].size < min {
            continue;
        }
        let mut children = std::mem::take(&mut built[i]);
        children.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.name.cmp(&b.name)));
        let node = MapNode {
            name: nodes[i].name.clone(),
            size: nodes[i].size,
            is_file: nodes[i].is_file,
            children,
        };
        if i == 0 {
            root = Some(node);
        } else {
            built[nodes[i].parent].push(node);
        }
    }
    DiskMap {
        root: root.unwrap_or(MapNode {
            name: String::new(),
            size: 0,
            is_file: false,
            children: Vec::new(),
        }),
        games,
        old,
        tracks_opening: false,
        skipped,
    }
}

/// Hands arguments to the running Explorer, which has the user's normal rights, not ours.
pub fn explorer(args: &str) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new(crate::backend::windows::system_root().join("explorer.exe"))
        .raw_arg(args)
        .spawn();
}

/// Opens a folder, or the folder of a file with the file selected.
pub fn reveal(path: &str) -> anyhow::Result<()> {
    let p = Path::new(path);
    // A quote cannot be part of a Windows path; refusing it keeps the argument in one piece.
    if !p.is_absolute() || path.contains('"') {
        anyhow::bail!("not a full path: {path}");
    }
    if p.is_dir() {
        explorer(&format!("\"{path}\""));
    } else if p.is_file() {
        explorer(&format!("/select,\"{path}\""));
    } else {
        anyhow::bail!("not found: {path}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(parent: usize, name: &str, size: u64) -> Node {
        Node { parent, name: name.into(), size, is_file: false, used: 0 }
    }

    #[test]
    fn sizes_add_up_and_games_are_found() {
        const GB: u64 = 1 << 30;
        let map = summarize(
            vec![
                dir(0, r"D:\", 0),
                dir(0, "steamapps", 0),
                dir(1, "common", 0),
                dir(2, "Hades", GB),
                dir(3, "x64", GB),
                dir(0, "tiny", 1),
                dir(0, "Docs", 3 * GB),
            ],
            2,
            0,
        );
        assert_eq!(map.root.size, 5 * GB + 1);
        let names: Vec<_> = map.root.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["Docs", "steamapps"]);
        assert_eq!(map.root.children[1].size, 2 * GB);
        assert_eq!(map.games.len(), 1);
        assert_eq!(map.games[0].path, r"D:\steamapps\common\Hades");
        assert_eq!(map.games[0].size, 2 * GB);
        assert_eq!(map.skipped, 2);
    }

    #[test]
    fn lists_only_big_old_files_of_the_user() {
        let now = 1000 * DAY;
        let file = |parent, name: &str, size, days: i64| Node {
            parent,
            name: name.into(),
            size,
            is_file: true,
            used: now - days * DAY,
        };
        let map = summarize(
            vec![
                dir(0, r"C:\", 0),
                dir(0, "Users", 0),
                dir(0, "Windows", 0),
                dir(0, "steamapps", 0),
                dir(3, "common", 0),
                dir(4, "Hades", 0),
                file(1, "film.mkv", OLD_FILE, 200),
                file(1, "yedek.zip", 2 * OLD_FILE, 180),
                file(1, "yeni.zip", OLD_FILE, 179),
                file(1, "kucuk.zip", OLD_FILE - 1, 900),
                file(2, "eski.wim", OLD_FILE, 900),
                file(5, "data.pak", OLD_FILE, 900),
                file(0, "hiberfil.sys", OLD_FILE, 900),
            ],
            0,
            now,
        );
        let found: Vec<_> = map.old.iter().map(|f| (f.path.as_str(), f.days)).collect();
        assert_eq!(found, [(r"C:\Users\yedek.zip", 180), (r"C:\Users\film.mkv", 200)]);
    }

    #[test]
    fn walks_a_real_folder_and_can_be_cancelled() {
        let root = std::env::temp_dir().join(format!("alacran-map-{}", std::process::id()));
        std::fs::create_dir_all(root.join("a").join("b")).unwrap();
        let f = root.join("a").join("b").join("f");
        std::fs::write(&f, vec![1u8; 700_000]).unwrap();
        std::fs::write(root.join("g"), vec![1u8; 300_000]).unwrap();
        std::fs::hard_link(&f, root.join("second name of f")).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let map = build(&root, &cancel, |_| {}).unwrap();
        // Rounded up to whole clusters, and the hard link adds nothing.
        assert!((1_000_000..1_200_000).contains(&map.root.size), "{}", map.root.size);
        assert_eq!(map.skipped, 0);
        cancel.store(true, Ordering::Relaxed);
        assert!(build(&root, &cancel, |_| {}).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    #[ignore = "reads the whole system drive"]
    fn live_size_against_windows() {
        let c = drives().into_iter().find(|d| d.letter == "C:").unwrap();
        let t = std::time::Instant::now();
        let map = build(Path::new(r"C:\"), &Arc::default(), |_| {}).unwrap();
        let gb = |b: u64| b as f64 / 1e9;
        let (map_gb, used) = (gb(map.root.size), gb(c.total - c.free));
        println!("map {map_gb:.1} GB, used {used:.1} GB, skipped {}, {:?}", map.skipped, t.elapsed());
        println!("tracks opening: {}, old: {:#?}", map.tracks_opening, map.old);
    }

    #[test]
    fn reveal_rejects_what_is_not_an_existing_full_path() {
        assert!(reveal("notes").is_err());
        assert!(reveal(r#"C:\" /select"#).is_err());
        assert!(reveal(r"C:\alacran-yok-boyle-bir-yer").is_err());
    }
}
