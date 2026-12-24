//! Optional Windows features through DISM.

use std::collections::HashMap;
use std::os::windows::process::CommandExt;
use std::process::Command;
use std::sync::{Mutex, PoisonError};

use ::windows::Win32::System::Threading::CREATE_NO_WINDOW;
use anyhow::{anyhow, bail, Context};

use super::{system_root, ComGuard};
use crate::backend::Result;
use crate::scan::checks::wmi;

/// Not an optional feature, but DISM switches it the same way.
const RESERVED_STORAGE: &str = "ReservedStorage";
const NEEDS_REBOOT: i32 = 3010;

/// Lower-cased name -> enabled. The WMI query takes about a second, so it runs
/// once and again only after a change.
static CACHE: Mutex<Option<HashMap<String, bool>>> = Mutex::new(None);

fn valid(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn read_all() -> Result<HashMap<String, bool>> {
    let _com = ComGuard::new()?;
    let rows = wmi::connect("ROOT\\CIMV2")
        .and_then(|s| wmi::query(&s, "SELECT Name, InstallState FROM Win32_OptionalFeature"))
        .ok_or_else(|| anyhow!("cannot list the Windows features"))?;
    let mut out = HashMap::new();
    wmi::for_each_row(&rows, |row| {
        // 1 = enabled, 2 = disabled, 3 = absent
        if let (Some(n), Some(s @ 1..=2)) =
            (wmi::get_string(row, "Name"), wmi::get_i32(row, "InstallState"))
        {
            out.insert(n.to_lowercase(), s == 1);
        }
    });
    if out.is_empty() {
        bail!("Windows returned no features");
    }
    Ok(out)
}

fn dism(args: &[&str]) -> Result<String> {
    let exe = system_root().join("System32").join("dism.exe");
    let out = Command::new(&exe)
        .args(["/English", "/Online"])
        .args(args)
        .creation_flags(CREATE_NO_WINDOW.0)
        .output()
        .with_context(|| format!("cannot start {}", exe.display()))?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    match out.status.code() {
        Some(0 | NEEDS_REBOOT) => Ok(text),
        code => {
            let line = text
                .lines()
                .map(str::trim)
                .rfind(|l| !l.is_empty() && !l.contains("dism.log"))
                .unwrap_or_default();
            bail!("dism {} failed ({code:?}): {line}", args.join(" "))
        }
    }
}

/// `Reserved storage is enabled.` / `... disabled.`
fn parse_reserved(text: &str) -> Option<bool> {
    let line = text.lines().find(|l| l.to_lowercase().contains("reserved storage is"))?;
    Some(!line.to_lowercase().contains("disabled"))
}

pub fn get(name: &str) -> Result<Option<bool>> {
    if !valid(name) {
        bail!("bad feature name: {name:?}");
    }
    if name == RESERVED_STORAGE {
        return Ok(parse_reserved(&dism(&["/Get-ReservedStorageState"])?));
    }
    let mut cache = CACHE.lock().unwrap_or_else(PoisonError::into_inner);
    if cache.is_none() {
        *cache = Some(read_all()?);
    }
    Ok(cache.as_ref().and_then(|m| m.get(&name.to_lowercase()).copied()))
}

pub fn set(name: &str, enabled: bool) -> Result<()> {
    if get(name)? == Some(enabled) {
        return Ok(());
    }
    if name == RESERVED_STORAGE {
        let state = if enabled { "/State:Enabled" } else { "/State:Disabled" };
        return dism(&["/Set-ReservedStorageState", state]).map(drop);
    }
    let feature = format!("/FeatureName:{name}");
    let result = if enabled {
        dism(&["/Enable-Feature", &feature, "/All", "/NoRestart"])
    } else {
        dism(&["/Disable-Feature", &feature, "/NoRestart"])
    };
    *CACHE.lock().unwrap_or_else(PoisonError::into_inner) = None;
    result.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserved_storage_text() {
        assert_eq!(parse_reserved("x\r\nReserved storage is enabled.\r\n"), Some(true));
        assert_eq!(parse_reserved("Reserved storage is disabled."), Some(false));
        assert_eq!(parse_reserved("Error: 740"), None);
    }

    #[test]
    fn names_cannot_carry_other_arguments() {
        assert!(valid("Printing-XPSServices-Features"));
        assert!(!valid("A /Remove"));
        assert!(!valid(""));
    }
}
