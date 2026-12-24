//! Saving the score card picture the page draws.

use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::SystemInformation::GetLocalTime;
use windows::Win32::UI::Shell::{FOLDERID_Pictures, SHGetKnownFolderPath, KF_FLAG_CREATE};

const MAX_BYTES: usize = 10 * 1024 * 1024;

/// The body comes from the page: only a PNG of a sensible size is written.
fn is_png(body: &[u8]) -> bool {
    body.starts_with(b"\x89PNG\r\n\x1a\n") && body.len() <= MAX_BYTES
}

// shortcut: with a separate administrator account this is that account's folder,
// use the signed-in user's profile when someone reports it.
fn pictures() -> Result<PathBuf> {
    unsafe {
        let raw = SHGetKnownFolderPath(&FOLDERID_Pictures, KF_FLAG_CREATE, None)?;
        let path = raw.to_string();
        CoTaskMemFree(Some(raw.0 as *const _));
        Ok(PathBuf::from(path?))
    }
}

pub fn save(png: &[u8]) -> Result<PathBuf> {
    if !is_png(png) {
        bail!("not a score card picture");
    }
    let t = unsafe { GetLocalTime() };
    let path = pictures()?.join(format!(
        "Alacran skor {:04}-{:02}-{:02} {:02}.{:02}.{:02}.png",
        t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond
    ));
    std::fs::write(&path, png).with_context(|| format!("cannot write {}", path.display()))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_png_is_accepted() {
        assert!(is_png(b"\x89PNG\r\n\x1a\nrest"));
        assert!(!is_png(b"MZ\x90"));
        assert!(!is_png(b""));
    }
}
