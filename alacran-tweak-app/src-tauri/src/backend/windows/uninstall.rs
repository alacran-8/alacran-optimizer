//! Removes Microsoft Edge and OneDrive with their own uninstallers.
//! The WebView2 runtime stays: this program and many others draw with it.

use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use ::windows::Win32::System::Threading::CREATE_NO_WINDOW;
use anyhow::{bail, Context};

use super::{registry, system_root};
use crate::backend::Result;
use crate::catalog::{Hive, RegData, UninstallApp};

const EDGE_STATE: &str = "SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\ClientState\\{56EB18F8-B008-4CBD-B6D2-8C97FE7E9062}";
const EDGE_DEV: &str = "SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdateDev";

fn env_dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).map(PathBuf::from)
}

/// Where the program's main file can be.
fn places(app: UninstallApp) -> Vec<PathBuf> {
    let (dirs, file): (&[&str], &str) = match app {
        UninstallApp::Edge => {
            (&["ProgramFiles(x86)", "ProgramFiles"], "Microsoft\\Edge\\Application\\msedge.exe")
        }
        UninstallApp::OneDrive => {
            (&["ProgramFiles(x86)", "ProgramFiles"], "Microsoft OneDrive\\OneDrive.exe")
        }
    };
    let mut out: Vec<PathBuf> =
        dirs.iter().filter_map(|d| env_dir(d)).map(|d| d.join(file)).collect();
    if app == UninstallApp::OneDrive {
        out.extend(env_dir("LOCALAPPDATA").map(|d| d.join("Microsoft\\OneDrive\\OneDrive.exe")));
    }
    out
}

pub fn installed(app: UninstallApp) -> bool {
    places(app).iter().any(|p| p.is_file())
}

fn text(path: &str, name: &str) -> Result<Option<String>> {
    Ok(match registry::get(Hive::Hklm, "", path, name)? {
        Some(RegData::Sz(s)) if !s.trim().is_empty() => Some(s),
        _ => None,
    })
}

fn edge() -> Result<()> {
    let setup = text(EDGE_STATE, "UninstallString")?
        .map(|s| PathBuf::from(s.trim_matches('"')))
        .filter(|p| p.is_file())
        .context("Edge's uninstaller was not found")?;
    let args = text(EDGE_STATE, "UninstallArguments")?
        .unwrap_or_else(|| "--uninstall --msedge --channel=stable --system-level".into());
    // Edge's setup refuses to run without this.
    registry::set(Hive::Hklm, "", EDGE_DEV, "AllowUninstall", &RegData::Dword(1))?;
    let _ = Command::new(system_root().join("System32\\taskkill.exe"))
        .args(["/F", "/IM", "msedge.exe"])
        .creation_flags(CREATE_NO_WINDOW.0)
        .output();
    // Its exit code is not 0 even after a successful removal; the files decide.
    Command::new(&setup)
        .raw_arg(format!("{args} --force-uninstall"))
        .creation_flags(CREATE_NO_WINDOW.0)
        .status()
        .with_context(|| format!("cannot start {}", setup.display()))?;
    Ok(())
}

fn onedrive() -> Result<()> {
    let setup = ["System32", "SysWOW64"]
        .iter()
        .map(|d| system_root().join(d).join("OneDriveSetup.exe"))
        .find(|p| p.is_file())
        .context("OneDriveSetup.exe not found")?;
    Command::new(&setup)
        .arg("/uninstall")
        .status()
        .with_context(|| format!("cannot start {}", setup.display()))?;
    Ok(())
}

/// The uninstaller acts on the process account, so that must be the signed-in user.
pub fn run(app: UninstallApp, interactive_sid: &str) -> Result<()> {
    if !installed(app) {
        return Ok(());
    }
    super::session::require_process_is_user(interactive_sid)?;
    match app {
        UninstallApp::Edge => edge()?,
        UninstallApp::OneDrive => onedrive()?,
    }
    // Both hand the last step to a second process.
    for _ in 0..30 {
        if !installed(app) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    bail!("{app:?} is still installed after its uninstaller ran")
}
