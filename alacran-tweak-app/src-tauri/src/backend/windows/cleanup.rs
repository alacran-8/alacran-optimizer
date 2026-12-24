//! One-way cleanup of temporary files. Files that are locked or otherwise
//! cannot be deleted are skipped; links are removed without following them.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use ::windows::core::PCWSTR;
use ::windows::Win32::UI::Shell::{
    SHEmptyRecycleBinW, SHQueryRecycleBinW, SHERB_NOCONFIRMATION, SHERB_NOPROGRESSUI,
    SHERB_NOSOUND, SHQUERYRBINFO,
};
use anyhow::{bail, Context};

use super::{session, system_root};
use crate::backend::Result;
use crate::catalog::CleanupTarget;

/// A running installer or an update waiting for a restart keeps unlocked files in Temp.
const KEEP_RECENT: Duration = Duration::from_secs(24 * 60 * 60);

pub fn run(t: CleanupTarget, sid: &str) -> Result<u64> {
    match t {
        CleanupTarget::UserTemp => {
            let dir = session::profile_dir(sid)?.join(r"AppData\Local\Temp");
            clear_temp(&dir)
        }
        CleanupTarget::WindowsTemp => clear_temp(&system_root().join("Temp")),
        CleanupTarget::UpdateDownload => {
            clear_dir(&system_root().join(r"SoftwareDistribution\Download"))
        }
        CleanupTarget::ThumbCache => {
            let dir = session::profile_dir(sid)?.join(r"AppData\Local\Microsoft\Windows\Explorer");
            Ok(delete_thumbcache(&dir))
        }
        CleanupTarget::RecycleBin => {
            // SHEmptyRecycleBinW empties the process account's bin.
            session::require_process_is_user(sid)?;
            empty_recycle_bin()
        }
    }
}

/// Refuses roots like `C:\` or `C:\Windows` so a bad path can never wipe a
/// whole drive or system directory.
fn check_root(dir: &Path) -> Result<()> {
    if !dir.is_absolute() || dir.components().count() < 4 {
        bail!("refusing to clean {}", dir.display());
    }
    Ok(())
}

fn clear_dir(dir: &Path) -> Result<u64> {
    check_root(dir)?;
    if !dir.exists() {
        return Ok(0);
    }
    Ok(clear_dir_contents(dir))
}

fn clear_temp(dir: &Path) -> Result<u64> {
    check_root(dir)?;
    let cutoff = SystemTime::now()
        .checked_sub(KEEP_RECENT)
        .context("the system clock is not usable")?;
    Ok(clear_untouched(dir, cutoff))
}

/// Deletes the entries of `dir` in which nothing is newer than `cutoff`. A folder goes or stays
/// as a whole, so a program never loses half of its files.
fn clear_untouched(dir: &Path, cutoff: SystemTime) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| !touched_since(p, cutoff))
        .map(|p| remove_entry(&p))
        .sum()
}

/// True when `p` or anything below it is newer than `cutoff`, or cannot be read.
fn touched_since(p: &Path, cutoff: SystemTime) -> bool {
    let Ok(meta) = fs::symlink_metadata(p) else {
        return true;
    };
    // An unpacked file keeps its old change date; its creation date is the real one.
    let old = |t: std::io::Result<SystemTime>| t.is_ok_and(|t| t <= cutoff);
    if !old(meta.modified()) || !old(meta.created()) {
        return true;
    }
    meta.is_dir()
        && fs::read_dir(p).map_or(true, |mut l| {
            l.any(|e| e.map_or(true, |e| touched_since(&e.path(), cutoff)))
        })
}

fn remove_file_forced(p: &Path) -> bool {
    if fs::remove_file(p).is_ok() {
        return true;
    }
    // Read-only files need the attribute cleared first.
    if let Ok(meta) = fs::metadata(p) {
        let mut perm = meta.permissions();
        if perm.readonly() {
            #[allow(clippy::permissions_set_readonly_false)]
            perm.set_readonly(false);
            if fs::set_permissions(p, perm).is_ok() {
                return fs::remove_file(p).is_ok();
            }
        }
    }
    false
}

/// Deletes everything below `dir` (not `dir` itself) and returns the bytes of
/// the regular files that were actually deleted.
pub fn clear_dir_contents(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries.flatten().map(|e| remove_entry(&e.path())).sum()
}

/// Deletes one entry with everything below it and returns the freed bytes.
fn remove_entry(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    let ft = meta.file_type();
    if ft.is_symlink() {
        // Symlinks and junctions: remove the link only.
        if fs::remove_file(path).is_err() {
            let _ = fs::remove_dir(path);
        }
    } else if ft.is_dir() {
        let freed = clear_dir_contents(path);
        let _ = fs::remove_dir(path);
        return freed;
    } else if remove_file_forced(path) {
        return meta.len();
    }
    0
}

/// `thumbcache_*.db` in the Explorer cache directory.
pub fn is_thumbcache_file(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with("thumbcache_") && n.ends_with(".db")
}

fn delete_thumbcache(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut freed = 0u64;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_thumbcache_file(&name) {
            continue;
        }
        let path: PathBuf = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.is_file() && remove_file_forced(&path) {
            freed += meta.len();
        }
    }
    freed
}

fn empty_recycle_bin() -> Result<u64> {
    let mut info = SHQUERYRBINFO {
        cbSize: std::mem::size_of::<SHQUERYRBINFO>() as u32,
        ..Default::default()
    };
    unsafe { SHQueryRecycleBinW(PCWSTR::null(), &mut info) }
        .context("cannot query the recycle bin")?;
    if info.i64NumItems == 0 {
        return Ok(0);
    }
    unsafe {
        SHEmptyRecycleBinW(
            None,
            PCWSTR::null(),
            SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND,
        )
    }
    .context("cannot empty the recycle bin")?;
    Ok(info.i64Size.max(0) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumbcache_names() {
        assert!(is_thumbcache_file("thumbcache_256.db"));
        assert!(is_thumbcache_file("THUMBCACHE_IDX.DB"));
        assert!(!is_thumbcache_file("iconcache_16.db"));
        assert!(!is_thumbcache_file("thumbcache_256.db-wal"));
    }

    #[test]
    fn refuses_shallow_roots() {
        assert!(check_root(Path::new(r"C:\")).is_err());
        assert!(check_root(Path::new(r"C:\Windows")).is_err());
        assert!(check_root(Path::new(r"relative\a\b")).is_err());
        assert!(check_root(Path::new(r"C:\Windows\Temp")).is_ok());
    }

    /// Works only inside a scratch directory this test creates itself.
    #[test]
    fn temp_keeps_whole_folders_with_a_recent_file() {
        let pause = || std::thread::sleep(Duration::from_millis(60));
        let root = std::env::temp_dir().join(format!("alacran-temp-test-{}", std::process::id()));
        fs::create_dir_all(root.join(r"old\in")).unwrap();
        fs::create_dir_all(root.join(r"busy\in")).unwrap();
        fs::write(root.join(r"old\in\a.tmp"), [0u8; 10]).unwrap();
        fs::write(root.join(r"busy\a.tmp"), [0u8; 10]).unwrap();
        fs::write(root.join(r"busy\in\log.tmp"), [0u8; 10]).unwrap();
        fs::write(root.join("old.tmp"), [0u8; 5]).unwrap();
        pause();
        let cutoff = SystemTime::now();
        pause();
        // Only the file changes, not the folders above it.
        fs::write(root.join(r"busy\in\log.tmp"), [0u8; 20]).unwrap();
        fs::write(root.join("new.tmp"), [0u8; 5]).unwrap();

        assert_eq!(clear_untouched(&root, cutoff), 15);
        assert!(!root.join("old").exists() && !root.join("old.tmp").exists());
        assert!(root.join(r"busy\a.tmp").exists() && root.join("new.tmp").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    /// Works only inside a scratch directory this test creates itself.
    #[test]
    fn clears_contents_but_keeps_root() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "alacran-cleanup-test-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(root.join(r"sub\deeper")).unwrap();
        fs::write(root.join("a.tmp"), [0u8; 10]).unwrap();
        fs::write(root.join(r"sub\b.tmp"), [0u8; 20]).unwrap();
        let ro = root.join(r"sub\deeper\ro.tmp");
        fs::write(&ro, [0u8; 5]).unwrap();
        let mut perm = fs::metadata(&ro).unwrap().permissions();
        perm.set_readonly(true);
        fs::set_permissions(&ro, perm).unwrap();

        assert_eq!(clear_dir_contents(&root), 35);
        assert!(root.exists());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir(&root).unwrap();
    }
}
