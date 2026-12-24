//! Facts about the running system that decide which tweaks apply.

use serde::{Deserialize, Serialize};

use crate::catalog::Vendor;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SystemInfo {
    pub build: u32,
    /// Monthly updates raise only this number (the part after the dot in `winver`).
    pub revision: u32,
    /// e.g. "24H2".
    pub display_version: String,
    pub edition: String,
    pub gpu_vendors: Vec<Vendor>,
    pub ram_gb: u32,
    pub is_laptop: bool,
    pub interactive_sid: String,
    /// A browser other than Edge and Internet Explorer is installed.
    pub other_browser: bool,
}

/// Installed RAM in whole GiB, rounded to nearest (15.9 GiB usable → 16).
pub fn ram_gb_from_bytes(bytes: u64) -> u32 {
    const GIB: u64 = 1 << 30;
    ((bytes + GIB / 2) / GIB) as u32
}

/// `BatteryFlag` 128 = "no system battery", 255 = "unknown status".
pub fn is_laptop_battery_flag(flag: u8) -> bool {
    flag != 128 && flag != 255
}

/// Program file of a registered browser; the quotes and arguments are dropped.
fn browser_exe(command: &str) -> Option<&str> {
    let c = command.trim();
    let exe = match c.strip_prefix('"') {
        Some(rest) => rest.split('"').next()?,
        None => c,
    };
    let name = exe.rsplit('\\').next()?.to_lowercase();
    (!name.is_empty() && !name.starts_with("msedge.exe") && !name.starts_with("iexplore.exe")).then_some(exe)
}

/// Browsers register here to be offered as the default one; removed ones can
/// leave their entry behind, so the file must exist too.
#[cfg(windows)]
fn has_other_browser(sid: &str) -> bool {
    use winreg::enums::{HKEY_LOCAL_MACHINE, HKEY_USERS};
    use winreg::RegKey;

    const CLIENTS: &str = r"SOFTWARE\Clients\StartMenuInternet";
    [
        RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(CLIENTS),
        RegKey::predef(HKEY_USERS).open_subkey(format!(r"{sid}\{CLIENTS}")),
    ]
    .into_iter()
    .flatten()
    .any(|k| {
        k.enum_keys().flatten().any(|name| {
            k.open_subkey(format!(r"{name}\shell\open\command"))
                .and_then(|c| c.get_value::<String, _>(""))
                .is_ok_and(|c| browser_exe(&c).is_some_and(|p| std::path::Path::new(p).is_file()))
        })
    })
}

/// Reads the facts from the running system. Every field degrades to its
/// default when its source cannot be read.
#[cfg(windows)]
pub fn detect() -> SystemInfo {
    use ::windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    use ::windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use winreg::enums::HKEY_LOCAL_MACHINE;
    use winreg::RegKey;

    use crate::backend::windows::{devices, session};

    let mut info = SystemInfo::default();
    if let Ok(cv) = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
    {
        let s = |name: &str| cv.get_value::<String, _>(name).ok();
        info.build = s("CurrentBuildNumber")
            .and_then(|b| b.trim().parse().ok())
            .unwrap_or(0);
        info.revision = cv.get_value("UBR").unwrap_or(0);
        info.display_version = s("DisplayVersion")
            .or_else(|| s("ReleaseId"))
            .unwrap_or_default();
        info.edition = s("EditionID").unwrap_or_default();
    }
    if let Ok(ids) = devices::display_hardware_ids() {
        info.gpu_vendors = devices::vendors_from_ids(&ids);
    }
    let mut mem = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&mut mem) }.is_ok() {
        info.ram_gb = ram_gb_from_bytes(mem.ullTotalPhys);
    }
    let mut power = SYSTEM_POWER_STATUS::default();
    if unsafe { GetSystemPowerStatus(&mut power) }.is_ok() {
        info.is_laptop = is_laptop_battery_flag(power.BatteryFlag);
    }
    info.interactive_sid = session::interactive_sid().unwrap_or_default();
    info.other_browser = has_other_browser(&info.interactive_sid);
    info
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ram_rounds_to_nearest_gib() {
        assert_eq!(ram_gb_from_bytes(0), 0);
        assert_eq!(ram_gb_from_bytes(17_093_496_832), 16); // 15.92 GiB usable
        assert_eq!(ram_gb_from_bytes(8 << 30), 8);
        assert_eq!(ram_gb_from_bytes((3 << 30) + (1 << 29)), 4);
    }

    #[test]
    fn edge_and_internet_explorer_are_not_another_browser() {
        let brave = r"C:\Program Files\Brave\brave.exe";
        assert_eq!(browser_exe(&format!("\"{brave}\"")), Some(brave));
        assert_eq!(browser_exe(&format!("\"{brave}\" --x")), Some(brave));
        assert_eq!(browser_exe(brave), Some(brave));
        assert_eq!(browser_exe(r#""C:\Edge\Application\msedge.exe""#), None);
        assert_eq!(browser_exe(r"C:\Program Files\Internet Explorer\iexplore.exe"), None);
        assert_eq!(browser_exe(""), None);
    }

    #[test]
    fn battery_flag_decides_laptop() {
        assert!(!is_laptop_battery_flag(128));
        assert!(!is_laptop_battery_flag(255));
        assert!(is_laptop_battery_flag(1));
        assert!(is_laptop_battery_flag(8));
        assert!(is_laptop_battery_flag(0));
    }
}
