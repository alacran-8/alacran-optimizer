//! Programs that start with Windows: listing, and the registry value that turns one on or off.
//! Covers the Run keys and the Startup folders; Store apps and scheduled tasks are not listed.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Serialize;
use winreg::enums::{HKEY_LOCAL_MACHINE, HKEY_USERS, KEY_READ};
use winreg::RegKey;

use crate::catalog::{Hive, Op, RegData};

const RUN: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
const RUN32: &str = r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run";
const APPROVED: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved";
const STARTUP_FOLDER: &str = r"Microsoft\Windows\Start Menu\Programs\Startup";

/// Windows Security's tray icon: turning it off only hides protection warnings.
const LOCKED: &[&str] = &["securityhealth"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StartupItem {
    /// `<source>|<value name>`, stable between two listings.
    pub id: String,
    pub name: String,
    /// What the program calls itself; falls back to `name`.
    pub label: String,
    /// Company named in the file. Anyone can write it there, so it proves nothing.
    pub publisher: Option<String>,
    /// Command line or file path, shown to the user as is.
    pub command: String,
    pub enabled: bool,
    pub all_users: bool,
    pub locked: bool,
}

/// Returns `true` when a `StartupApproved` binary entry marks the item as disabled.
/// Windows sets bit 0 of the first byte (e.g. `0x03`, `0x05`, `0x07`) when disabled,
/// and leaves bit 0 clear (e.g. `0x02`, `0x06`, `0x00`) when enabled.
pub fn is_startup_disabled(bytes: &[u8]) -> bool {
    bytes.first().is_some_and(|b| (b & 1) == 1)
}

struct Source {
    id: &'static str,
    hive: Hive,
    /// Last part of the `StartupApproved` key.
    approved: &'static str,
}

const SOURCES: &[Source] = &[
    Source { id: "machine", hive: Hive::Hklm, approved: "Run" },
    Source { id: "machine32", hive: Hive::Hklm, approved: "Run32" },
    Source { id: "user", hive: Hive::Hkcu, approved: "Run" },
    Source { id: "machine_folder", hive: Hive::Hklm, approved: "StartupFolder" },
    Source { id: "user_folder", hive: Hive::Hkcu, approved: "StartupFolder" },
];

fn run_values(root: &RegKey, path: &str) -> Vec<(String, String)> {
    let Ok(key) = root.open_subkey_with_flags(path, KEY_READ) else {
        return Vec::new();
    };
    key.enum_values()
        .flatten()
        .filter(|(name, _)| !name.trim().is_empty())
        .map(|(name, _)| {
            let command = key.get_value::<String, _>(&name).unwrap_or_default();
            (name, command)
        })
        .collect()
}

fn folder_files(dir: &Path) -> Vec<(String, String)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|e| {
            (
                e.file_name().to_string_lossy().into_owned(),
                e.path().display().to_string(),
            )
        })
        .filter(|(name, _)| !name.is_empty() && !name.eq_ignore_ascii_case("desktop.ini"))
        .collect()
}

fn disabled_names(root: &RegKey, path: &str) -> HashMap<String, bool> {
    let Ok(key) = root.open_subkey_with_flags(path, KEY_READ) else {
        return HashMap::new();
    };
    key.enum_values()
        .flatten()
        .map(|(name, v)| (name.to_lowercase(), is_startup_disabled(&v.bytes)))
        .collect()
}

/// Programs that only start another one: their file says nothing about it.
const HOSTS: &[&str] = &[
    "update", "rundll32", "cmd", "powershell", "pwsh", "wscript", "cscript", "mshta", "conhost",
    "explorer", "java", "javaw", "node", "python", "pythonw", "electron",
];

/// The .exe a command line starts. Unquoted paths may hold spaces, as Windows itself allows.
fn program_path(command: &str, exists: &dyn Fn(&str) -> bool) -> Option<String> {
    let c = command.trim();
    if let Some(rest) = c.strip_prefix('"') {
        return rest.split('"').next().map(String::from);
    }
    // ASCII lowercase keeps byte offsets equal to the original.
    c.to_ascii_lowercase()
        .match_indices(".exe")
        .map(|(i, _)| &c[..i + 4])
        .find(|p| exists(p))
        .map(String::from)
}

fn is_host(exe: &str) -> bool {
    Path::new(exe)
        .file_stem()
        .is_some_and(|s| HOSTS.contains(&s.to_string_lossy().to_lowercase().as_str()))
}

fn label(name: &str, description: Option<String>) -> String {
    let text = description.as_deref().unwrap_or(name);
    let text = text.strip_suffix(".lnk").unwrap_or(text);
    text.strip_suffix(".exe").unwrap_or(text).to_string()
}

fn expand_env(s: &str) -> String {
    use ::windows::core::PCWSTR;
    use ::windows::Win32::System::Environment::ExpandEnvironmentStringsW;
    let src = crate::backend::windows::wide(s);
    let mut buf = vec![0u16; 4096];
    let n = unsafe { ExpandEnvironmentStringsW(PCWSTR(src.as_ptr()), Some(&mut buf)) } as usize;
    if n == 0 || n > buf.len() {
        return s.to_string();
    }
    String::from_utf16_lossy(&buf[..n - 1])
}

/// One text field of a file's version information, in the file's first language.
fn version_text(path: &str, field: &str) -> Option<String> {
    use ::windows::core::PCWSTR;
    use ::windows::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };
    let file = crate::backend::windows::wide(path);
    let file = PCWSTR(file.as_ptr());
    let size = unsafe { GetFileVersionInfoSizeW(file, None) };
    if size == 0 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    unsafe { GetFileVersionInfoW(file, None, size, data.as_mut_ptr().cast()) }.ok()?;
    // Pointer into `data` and a length, in the unit that the queried block uses.
    let query = |block: &str| {
        let block = crate::backend::windows::wide(block);
        let (mut p, mut len) = (std::ptr::null_mut(), 0u32);
        let ok = unsafe {
            VerQueryValueW(data.as_ptr().cast(), PCWSTR(block.as_ptr()), &mut p, &mut len)
        };
        (ok.as_bool() && !p.is_null() && len > 0).then_some((p.cast_const(), len as usize))
    };
    let (p, len) = query(r"\VarFileInfo\Translation")?;
    if len < 4 {
        return None;
    }
    let [lang, page] = unsafe { p.cast::<[u16; 2]>().read_unaligned() };
    let (p, len) = query(&format!(r"\StringFileInfo\{lang:04x}{page:04x}\{field}"))?;
    let text: Vec<u16> = (0..len)
        .map(|i| unsafe { p.cast::<u16>().add(i).read_unaligned() })
        .take_while(|c| *c != 0)
        .collect();
    let text = String::from_utf16_lossy(&text).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// Every startup entry, on and off. `sid` is the interactive user (never `HKEY_CURRENT_USER`).
pub fn list(sid: &str) -> Vec<StartupItem> {
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let user = (!sid.is_empty())
        .then(|| RegKey::predef(HKEY_USERS).open_subkey_with_flags(sid, KEY_READ).ok())
        .flatten();
    let mut out = Vec::new();
    for s in SOURCES {
        let root = match s.hive {
            Hive::Hklm => &hklm,
            _ => match &user {
                Some(u) => u,
                None => continue,
            },
        };
        let found = match s.id {
            "machine" | "user" => run_values(root, RUN),
            "machine32" => run_values(root, RUN32),
            "machine_folder" => {
                let data = std::env::var_os("ProgramData")
                    .filter(|v| !v.is_empty())
                    .map_or_else(|| PathBuf::from(r"C:\ProgramData"), PathBuf::from);
                folder_files(&data.join(STARTUP_FOLDER))
            }
            _ => match crate::backend::windows::session::profile_dir(sid) {
                Ok(p) => folder_files(&p.join(r"AppData\Roaming").join(STARTUP_FOLDER)),
                Err(_) => continue,
            },
        };
        let off = disabled_names(root, &format!(r"{APPROVED}\{}", s.approved));
        out.extend(found.into_iter().map(|(name, command)| {
            let exe = program_path(&expand_env(&command), &|p| Path::new(p).is_file())
                .filter(|p| !is_host(p));
            let info = |field| exe.as_deref().and_then(|p| version_text(p, field));
            StartupItem {
                id: format!("{}|{name}", s.id),
                enabled: !off.get(&name.to_lowercase()).copied().unwrap_or(false),
                all_users: s.hive == Hive::Hklm,
                locked: LOCKED.contains(&name.to_lowercase().as_str()),
                label: label(&name, info("FileDescription")),
                publisher: info("CompanyName"),
                command,
                name,
            }
        }));
    }
    out
}

/// The write that turns one entry on or off, the same value Task Manager writes.
pub fn toggle_op(id: &str, enabled: bool, filetime: u64) -> Option<Op> {
    let (source, name) = id.split_once('|')?;
    let s = SOURCES.iter().find(|s| s.id == source)?;
    let mut bytes = [0u8; 12];
    bytes[0] = if enabled { 2 } else { 3 };
    if !enabled {
        bytes[4..].copy_from_slice(&filetime.to_le_bytes());
    }
    Some(Op::RegSet {
        hive: s.hive,
        path: format!(r"{APPROVED}\{}", s.approved),
        name: name.into(),
        data: RegData::Binary(bytes.iter().map(|b| format!("{b:02x}")).collect()),
    })
}

/// Current time as a Windows FILETIME (100 ns since 1601).
pub fn filetime_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| (d.as_nanos() / 100) as u64 + 116_444_736_000_000_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_approved_decoding() {
        for b in [0x03u8, 0x05, 0x07] {
            assert!(is_startup_disabled(&[b, 0, 0]));
        }
        for b in [0x02u8, 0x06, 0x00] {
            assert!(!is_startup_disabled(&[b, 0, 0]));
        }
        assert!(!is_startup_disabled(&[]));
    }

    #[test]
    fn finds_the_program_and_its_name() {
        let yes = |p: &str| p == r"C:\Program Files\a.exe b\c.exe";
        let path = |c: &str| program_path(c, &yes);
        assert_eq!(path(r#""C:\x y\a.exe" --min"#).as_deref(), Some(r"C:\x y\a.exe"));
        assert_eq!(
            path(r"C:\Program Files\a.exe b\c.exe /s").as_deref(),
            Some(r"C:\Program Files\a.exe b\c.exe")
        );
        assert_eq!(path(r"C:\gone.exe"), None);
        assert!(is_host(r"C:\Windows\System32\RunDll32.exe") && !is_host(r"C:\r.exe"));
        assert_eq!(label("RtkAud", Some("Realtek Audio".into())), "Realtek Audio");
        assert_eq!(label("Razer", Some("Launcher.exe".into())), "Launcher");
        assert_eq!(label("Notes.lnk", None), "Notes");
        let explorer = crate::backend::windows::system_root().join("explorer.exe");
        let company = version_text(&explorer.display().to_string(), "CompanyName");
        assert_eq!(company.as_deref(), Some("Microsoft Corporation"));
        assert_eq!(version_text(r"C:\gone.exe", "CompanyName"), None);
    }

    #[test]
    #[ignore = "lists this PC's startup programs"]
    fn live_list() {
        for i in list(&crate::backend::windows::session::interactive_sid().unwrap()) {
            println!("{} | {} | {:?} | {}", i.enabled, i.label, i.publisher, i.name);
        }
    }

    #[test]
    fn toggle_writes_what_task_manager_writes() {
        let Some(Op::RegSet { hive, path, name, data }) = toggle_op("user|Disc|ord", false, 1)
        else {
            panic!("expected a registry write");
        };
        assert_eq!(hive, Hive::Hkcu);
        assert!(path.ends_with(r"StartupApproved\Run"));
        assert_eq!(name, "Disc|ord");
        assert_eq!(data, RegData::Binary("030000000100000000000000".into()));
        let Some(Op::RegSet { data, .. }) = toggle_op("machine32|a", true, 9) else {
            panic!("expected a registry write");
        };
        assert_eq!(data, RegData::Binary("020000000000000000000000".into()));
        assert!(toggle_op("other|a", true, 0).is_none());
        assert!(toggle_op("user", true, 0).is_none());
    }
}
