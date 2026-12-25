//! Read-only Windows system checks and hardware discovery.
//! Uses only Win32 APIs, Registry (`winreg`), and WMI COM — never spawns external processes.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::{score, CheckId, CheckResult, Hardware, ScanError};

/// Returns the system drive prefix, e.g. `"C:"`.
pub fn system_drive() -> String {
    if let Some(d) = std::env::var_os("SystemDrive") {
        let s = d.to_string_lossy().trim().to_string();
        if s.len() >= 2 && s.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) {
            if let Some(first) = s.chars().next() {
                return format!("{}:", first.to_ascii_uppercase());
            }
        }
    }
    "C:".to_string()
}

/// Returns `(free_bytes, total_bytes)` for the system drive.
pub fn system_drive_space() -> Option<(u64, u64)> {
    use ::windows::core::PCWSTR;
    use ::windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let root = format!("{}\\", system_drive());
    let wide = crate::backend::windows::wide(&root);
    let mut free_avail = 0u64;
    let mut total = 0u64;
    let mut total_free = 0u64;
    unsafe {
        GetDiskFreeSpaceExW(
            PCWSTR(wide.as_ptr()),
            Some(&mut free_avail),
            Some(&mut total),
            Some(&mut total_free),
        )
        .ok()?;
    }
    if total == 0 {
        return None;
    }
    Some((free_avail, total))
}

/// Returns `true` when the system is currently running on battery power (`ACLineStatus == 0`).
pub fn is_on_battery() -> bool {
    use ::windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

    let mut status = SYSTEM_POWER_STATUS::default();
    if unsafe { GetSystemPowerStatus(&mut status) }.is_ok() {
        status.ACLineStatus == 0
    } else {
        false
    }
}

/// Runs a single check by id. Intended to be executed on its own thread.
pub fn run_single_check(
    id: CheckId,
    interactive_sid: &str,
    on_battery: bool,
    cancel: &Arc<AtomicBool>,
) -> CheckResult {
    match id {
        CheckId::DiskFree => check_disk_free(),
        CheckId::DiskHealth => check_disk_health(),
        CheckId::StartupApps => check_startup_apps(interactive_sid),
        CheckId::Memory => check_memory(),
        CheckId::CpuBackground => check_cpu_background(cancel),
        CheckId::RefreshRate => check_refresh_rate(on_battery),
        CheckId::PowerPlan => check_power_plan(on_battery),
        CheckId::PendingReboot => check_pending_reboot(),
        CheckId::Uptime => check_uptime(),
        CheckId::DeviceErrors => check_device_errors(),
        CheckId::GpuDriver => check_gpu_driver(),
        CheckId::MemorySpeed => check_memory_speed(),
    }
}

// ---- 1. disk_free ----------------------------------------------------------

fn check_disk_free() -> CheckResult {
    const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
    let Some((free, total)) = system_drive_space() else {
        return score::unmeasured_check(CheckId::DiskFree);
    };
    score::score_disk_free(free as f64 / GIB, total as f64 / GIB)
}

// ---- WMI helper ------------------------------------------------------------

pub(crate) mod wmi {
    use ::windows::core::{BSTR, PCWSTR};
    use ::windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeSecurity, CoSetProxyBlanket, CLSCTX_INPROC_SERVER, EOAC_NONE,
        RPC_C_AUTHN_LEVEL_CALL, RPC_C_AUTHN_LEVEL_DEFAULT, RPC_C_IMP_LEVEL_IMPERSONATE,
    };
    use ::windows::Win32::System::Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE};
    use ::windows::Win32::System::Variant::{VariantClear, VariantToInt32, VARIANT, VT_BSTR};
    use ::windows::Win32::System::Wmi::{
        IEnumWbemClassObject, IWbemClassObject, IWbemLocator, IWbemServices, WbemLocator,
        WBEM_FLAG_FORWARD_ONLY, WBEM_FLAG_RETURN_IMMEDIATELY, WBEM_INFINITE,
    };

    use crate::backend::windows::wide;

    struct Var(VARIANT);
    impl Drop for Var {
        fn drop(&mut self) {
            let _ = unsafe { VariantClear(&mut self.0) };
        }
    }

    pub fn connect(namespace: &str) -> Option<IWbemServices> {
        unsafe {
            let _ = CoInitializeSecurity(
                None,
                -1,
                None,
                None,
                RPC_C_AUTHN_LEVEL_DEFAULT,
                RPC_C_IMP_LEVEL_IMPERSONATE,
                None,
                EOAC_NONE,
                None,
            );
            let loc: IWbemLocator =
                CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER).ok()?;
            let svc = loc
                .ConnectServer(
                    &BSTR::from(namespace),
                    &BSTR::new(),
                    &BSTR::new(),
                    &BSTR::new(),
                    0,
                    &BSTR::new(),
                    None,
                )
                .ok()?;
            CoSetProxyBlanket(
                &svc,
                RPC_C_AUTHN_WINNT,
                RPC_C_AUTHZ_NONE,
                PCWSTR::null(),
                RPC_C_AUTHN_LEVEL_CALL,
                RPC_C_IMP_LEVEL_IMPERSONATE,
                None,
                EOAC_NONE,
            )
            .ok()?;
            Some(svc)
        }
    }

    pub fn query(svc: &IWbemServices, wql: &str) -> Option<IEnumWbemClassObject> {
        unsafe {
            svc.ExecQuery(
                &BSTR::from("WQL"),
                &BSTR::from(wql),
                WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY,
                None,
            )
            .ok()
        }
    }

    pub fn for_each_row(
        enumerator: &IEnumWbemClassObject,
        mut f: impl FnMut(&IWbemClassObject),
    ) {
        loop {
            let mut objs: [Option<IWbemClassObject>; 1] = [None];
            let mut returned = 0u32;
            let hr = unsafe { enumerator.Next(WBEM_INFINITE, &mut objs, &mut returned) };
            if hr.is_err() || returned == 0 {
                break;
            }
            if let Some(obj) = objs.first().and_then(|o| o.as_ref()) {
                f(obj);
            }
        }
    }

    pub fn get_string(obj: &IWbemClassObject, prop: &str) -> Option<String> {
        let name = wide(prop);
        let mut var = Var(VARIANT::default());
        unsafe {
            obj.Get(PCWSTR(name.as_ptr()), 0, &mut var.0, None, None)
                .ok()?;
            let inner = &*var.0.Anonymous.Anonymous;
            if inner.vt == VT_BSTR {
                let s = inner.Anonymous.bstrVal.to_string();
                return Some(s);
            }
        }
        None
    }

    pub fn get_i32(obj: &IWbemClassObject, prop: &str) -> Option<i32> {
        let name = wide(prop);
        let mut var = Var(VARIANT::default());
        unsafe {
            obj.Get(PCWSTR(name.as_ptr()), 0, &mut var.0, None, None)
                .ok()?;
            VariantToInt32(&var.0).ok()
        }
    }
}

// ---- 2. disk_health --------------------------------------------------------

fn check_disk_health() -> CheckResult {
    let Ok(_com) = crate::backend::windows::ComGuard::new() else {
        return score::unmeasured_check(CheckId::DiskHealth);
    };
    let Some(svc) = wmi::connect(r"root\Microsoft\Windows\Storage") else {
        return score::unmeasured_check(CheckId::DiskHealth);
    };
    let Some(enumerator) = wmi::query(&svc, "SELECT FriendlyName, HealthStatus FROM MSFT_PhysicalDisk")
    else {
        return score::unmeasured_check(CheckId::DiskHealth);
    };

    // Severity order: 2 (Unhealthy) > 1 (Warning) > 0 (Healthy).
    let mut worst: Option<(i32, String)> = None;
    wmi::for_each_row(&enumerator, |obj| {
        let Some(status) = wmi::get_i32(obj, "HealthStatus") else {
            return;
        };
        if !matches!(status, 0 | 1 | 2) {
            return;
        }
        let name = wmi::get_string(obj, "FriendlyName")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "PhysicalDisk".to_string());
        let replace = match &worst {
            None => true,
            Some((cur, _)) => status > *cur,
        };
        if replace {
            worst = Some((status, name));
        }
    });

    match worst {
        Some((status, name)) => score::score_disk_health(&name, status),
        None => score::unmeasured_check(CheckId::DiskHealth),
    }
}

// ---- 3. startup_apps -------------------------------------------------------

fn check_startup_apps(interactive_sid: &str) -> CheckResult {
    let names = crate::startup::list(interactive_sid)
        .into_iter()
        .filter(|i| i.enabled)
        .map(|i| i.name.trim().to_string())
        .collect();
    score::score_startup_apps(names)
}

// ---- Process enumeration helpers -------------------------------------------

pub(crate) struct ProcEntry {
    pub pid: u32,
    parent_pid: u32,
    pub name: String,
}

pub(crate) fn snapshot_processes() -> Option<Vec<ProcEntry>> {
    use ::windows::Win32::Foundation::CloseHandle;
    use ::windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.ok()?;
    let mut list = Vec::new();
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };

    let first_ok = unsafe { Process32FirstW(snap, &mut entry) }.is_ok();
    if first_ok {
        loop {
            let end = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
            list.push(ProcEntry {
                pid: entry.th32ProcessID,
                parent_pid: entry.th32ParentProcessID,
                name,
            });
            if unsafe { Process32NextW(snap, &mut entry) }.is_err() {
                break;
            }
        }
    }
    let _ = unsafe { CloseHandle(snap) };
    Some(list)
}

fn descendant_pids(root_pid: u32, procs: &[ProcEntry]) -> HashSet<u32> {
    let mut children_map: HashMap<u32, Vec<u32>> = HashMap::new();
    for p in procs {
        if p.pid != 0 && p.parent_pid != p.pid {
            children_map.entry(p.parent_pid).or_default().push(p.pid);
        }
    }
    let mut excluded = HashSet::new();
    let mut queue = VecDeque::new();
    excluded.insert(root_pid);
    queue.push_back(root_pid);
    while let Some(cur) = queue.pop_front() {
        if let Some(kids) = children_map.get(&cur) {
            for &kid in kids {
                if excluded.insert(kid) {
                    queue.push_back(kid);
                }
            }
        }
    }
    excluded
}

// ---- 4. memory -------------------------------------------------------------

fn check_memory() -> CheckResult {
    use ::windows::Win32::Foundation::CloseHandle;
    use ::windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use ::windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use ::windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let mut mem = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&mut mem) }.is_err() || mem.ullTotalPhys == 0 {
        return score::unmeasured_check(CheckId::Memory);
    }

    let used_pct = mem.dwMemoryLoad.min(100);
    let total_gb = crate::sysinfo::ram_gb_from_bytes(mem.ullTotalPhys);

    // Aggregate working set by lowercase process name.
    let mut by_name: HashMap<String, (String, u64)> = HashMap::new();
    if let Some(procs) = snapshot_processes() {
        // This program's own window must not be named as the one using the most memory.
        let own = descendant_pids(std::process::id(), &procs);
        for p in procs {
            if p.pid == 0 || p.name.is_empty() || own.contains(&p.pid) {
                continue;
            }
            let Ok(handle) =
                (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, p.pid) })
            else {
                continue;
            };
            let mut pmc = PROCESS_MEMORY_COUNTERS {
                cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                ..Default::default()
            };
            let ok = unsafe {
                GetProcessMemoryInfo(
                    handle,
                    &mut pmc,
                    std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                )
            }
            .is_ok();
            let _ = unsafe { CloseHandle(handle) };
            if ok {
                let key = p.name.to_ascii_lowercase();
                let entry = by_name.entry(key).or_insert_with(|| (p.name.clone(), 0));
                entry.1 = entry.1.saturating_add(pmc.WorkingSetSize as u64);
            }
        }
    }

    let (top_name, top_bytes) = by_name
        .into_values()
        .max_by_key(|(_, bytes)| *bytes)
        .unwrap_or_else(|| (String::new(), 0));
    let top_mb = top_bytes / (1024 * 1024);

    score::score_memory(used_pct, total_gb, &top_name, top_mb)
}

// ---- 5. cpu_background -----------------------------------------------------

fn filetime_to_u64(ft: ::windows::Win32::Foundation::FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
}

fn read_system_times() -> Option<(u64, u64, u64)> {
    use ::windows::Win32::Foundation::FILETIME;
    use ::windows::Win32::System::Threading::GetSystemTimes;

    let mut idle = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) }.ok()?;
    Some((
        filetime_to_u64(idle),
        filetime_to_u64(kernel),
        filetime_to_u64(user),
    ))
}

fn read_process_cpu_time(pid: u32) -> Option<u64> {
    use ::windows::Win32::Foundation::{CloseHandle, FILETIME};
    use ::windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut creation = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let ok =
        unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) }
            .is_ok();
    let _ = unsafe { CloseHandle(handle) };
    if ok {
        Some(filetime_to_u64(kernel).saturating_add(filetime_to_u64(user)))
    } else {
        None
    }
}

fn sleep_cancellable(total: Duration, cancel: &Arc<AtomicBool>) -> bool {
    let step = Duration::from_millis(100);
    let mut remaining = total;
    while !remaining.is_zero() {
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        let d = remaining.min(step);
        std::thread::sleep(d);
        remaining = remaining.saturating_sub(d);
    }
    !cancel.load(Ordering::Relaxed)
}

fn check_cpu_background(cancel: &Arc<AtomicBool>) -> CheckResult {
    use ::windows::Win32::System::Threading::GetCurrentProcessId;

    let Some((idle1, kernel1, user1)) = read_system_times() else {
        return score::unmeasured_check(CheckId::CpuBackground);
    };

    let mut proc_t1: HashMap<u32, u64> = HashMap::new();
    if let Some(procs1) = snapshot_processes() {
        for p in procs1 {
            if p.pid == 0 {
                continue;
            }
            if let Some(t) = read_process_cpu_time(p.pid) {
                proc_t1.insert(p.pid, t);
            }
        }
    }

    if !sleep_cancellable(Duration::from_secs(3), cancel) {
        return score::unmeasured_check(CheckId::CpuBackground);
    }

    let Some((idle2, kernel2, user2)) = read_system_times() else {
        return score::unmeasured_check(CheckId::CpuBackground);
    };

    let idle_d = idle2.saturating_sub(idle1);
    let kernel_d = kernel2.saturating_sub(kernel1);
    let user_d = user2.saturating_sub(user1);
    let total_sys = kernel_d.saturating_add(user_d);
    if total_sys == 0 {
        return score::unmeasured_check(CheckId::CpuBackground);
    }
    let busy_sys = total_sys.saturating_sub(idle_d);
    let my_pid = unsafe { GetCurrentProcessId() };
    let mut by_name: BTreeMap<String, (String, u64)> = BTreeMap::new();
    let mut own_dt = 0u64;

    if let Some(procs2) = snapshot_processes() {
        let excluded = descendant_pids(my_pid, &procs2);
        for p in procs2 {
            let own = excluded.contains(&p.pid);
            if p.pid == 0 || (p.name.is_empty() && !own) {
                continue;
            }
            let Some(&t1) = proc_t1.get(&p.pid) else {
                continue;
            };
            let Some(t2) = read_process_cpu_time(p.pid) else {
                continue;
            };
            let dt = t2.saturating_sub(t1);
            if dt == 0 {
                continue;
            }
            if own {
                own_dt = own_dt.saturating_add(dt);
                continue;
            }
            let key = p.name.to_ascii_lowercase();
            let entry = by_name.entry(key).or_insert_with(|| (p.name.clone(), 0));
            entry.1 = entry.1.saturating_add(dt);
        }
    }

    // This program's own window is not background load.
    let busy_other = busy_sys.saturating_sub(own_dt);
    let load_pct = (busy_other as f64 / total_sys as f64 * 100.0).clamp(0.0, 100.0);

    let (top_name, top_dt) = by_name
        .into_values()
        .max_by_key(|(_, dt)| *dt)
        .unwrap_or_else(|| (String::new(), 0));
    let top_pct = (top_dt as f64 / total_sys as f64 * 100.0).clamp(0.0, 100.0);

    score::score_cpu_background(load_pct, &top_name, top_pct)
}

/// Short 400ms CPU load sample right before starting benchmarks.
/// Returns `Ok(Some(true))` if CPU load > 30%.
pub fn sample_cpu_busy_short(cancel: &Arc<AtomicBool>) -> Result<Option<bool>, ScanError> {
    let Some((idle1, kernel1, user1)) = read_system_times() else {
        return Ok(None);
    };
    if !sleep_cancellable(Duration::from_millis(400), cancel) {
        return Err(ScanError::Cancelled);
    }
    let Some((idle2, kernel2, user2)) = read_system_times() else {
        return Ok(None);
    };
    let idle_d = idle2.saturating_sub(idle1);
    let total = kernel2
        .saturating_sub(kernel1)
        .saturating_add(user2.saturating_sub(user1));
    if total == 0 {
        return Ok(None);
    }
    let busy_pct = (total.saturating_sub(idle_d) as f64 / total as f64) * 100.0;
    Ok(Some(busy_pct > 30.0))
}

// ---- 6. refresh_rate -------------------------------------------------------

fn check_refresh_rate(on_battery: bool) -> CheckResult {
    use ::windows::core::PCWSTR;
    use ::windows::Win32::Graphics::Gdi::{
        EnumDisplayDevicesW, EnumDisplaySettingsW, DEVMODEW, DISPLAY_DEVICEW,
        DISPLAY_DEVICE_ACTIVE, DISPLAY_DEVICE_PRIMARY_DEVICE, ENUM_CURRENT_SETTINGS,
    };

    let mut first_problem: Option<(u32, u32)> = None;
    let mut primary: Option<(u32, u32)> = None;
    let mut first_valid: Option<(u32, u32)> = None;

    for dev_idx in 0u32..64 {
        let mut dd = DISPLAY_DEVICEW {
            cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
            ..Default::default()
        };
        if !unsafe { EnumDisplayDevicesW(PCWSTR::null(), dev_idx, &mut dd, 0) }.as_bool() {
            break;
        }
        if (dd.StateFlags & DISPLAY_DEVICE_ACTIVE).0 == 0 {
            continue;
        }
        let is_primary = (dd.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE).0 != 0;
        let dev_name = PCWSTR(dd.DeviceName.as_ptr());

        let mut cur = DEVMODEW {
            dmSize: std::mem::size_of::<DEVMODEW>() as u16,
            ..Default::default()
        };
        if !unsafe { EnumDisplaySettingsW(dev_name, ENUM_CURRENT_SETTINGS, &mut cur) }.as_bool() {
            continue;
        }
        let cur_w = cur.dmPelsWidth;
        let cur_h = cur.dmPelsHeight;
        let cur_hz = cur.dmDisplayFrequency;
        if cur_hz <= 1 || cur_w == 0 || cur_h == 0 {
            continue;
        }

        let mut max_hz = cur_hz;
        for mode_idx in 0u32..4096 {
            let mut dm = DEVMODEW {
                dmSize: std::mem::size_of::<DEVMODEW>() as u16,
                ..Default::default()
            };
            if !unsafe {
                EnumDisplaySettingsW(
                    dev_name,
                    ::windows::Win32::Graphics::Gdi::ENUM_DISPLAY_SETTINGS_MODE(mode_idx),
                    &mut dm,
                )
            }
            .as_bool()
            {
                break;
            }
            if dm.dmPelsWidth == cur_w && dm.dmPelsHeight == cur_h && dm.dmDisplayFrequency > 1 {
                max_hz = max_hz.max(dm.dmDisplayFrequency);
            }
        }

        if first_valid.is_none() {
            first_valid = Some((cur_hz, max_hz));
        }
        if is_primary && primary.is_none() {
            primary = Some((cur_hz, max_hz));
        }
        if cur_hz.saturating_add(5) < max_hz && first_problem.is_none() {
            first_problem = Some((cur_hz, max_hz));
        }
    }

    match first_problem.or(primary).or(first_valid) {
        Some((cur, max)) => score::score_refresh_rate(cur, max, on_battery),
        None => score::unmeasured_check(CheckId::RefreshRate),
    }
}

// ---- 7. power_plan ---------------------------------------------------------

fn check_power_plan(on_battery: bool) -> CheckResult {
    let Ok(guid) = crate::backend::windows::power::active_scheme() else {
        return score::unmeasured_check(CheckId::PowerPlan);
    };
    let plan = score::classify_power_plan(&guid);
    score::score_power_plan(plan, on_battery)
}

// ---- 8. pending_reboot -----------------------------------------------------

fn check_pending_reboot() -> CheckResult {
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE};
    use winreg::RegKey;

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let cbs = hklm
        .open_subkey_with_flags(
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending",
            KEY_QUERY_VALUE,
        )
        .is_ok();
    let wu = hklm
        .open_subkey_with_flags(
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired",
            KEY_QUERY_VALUE,
        )
        .is_ok();
    score::score_pending_reboot(cbs || wu)
}

// ---- 9. uptime -------------------------------------------------------------

fn check_uptime() -> CheckResult {
    use ::windows::Win32::System::SystemInformation::GetTickCount64;

    let ms = unsafe { GetTickCount64() };
    let days = ms / 86_400_000;
    score::score_uptime(days)
}

// ---- 10. device_errors -----------------------------------------------------

fn check_device_errors() -> CheckResult {
    let Ok(_com) = crate::backend::windows::ComGuard::new() else {
        return score::unmeasured_check(CheckId::DeviceErrors);
    };
    let Some(svc) = wmi::connect(r"root\cimv2") else {
        return score::unmeasured_check(CheckId::DeviceErrors);
    };
    let Some(enumerator) = wmi::query(
        &svc,
        "SELECT Name, ConfigManagerErrorCode FROM Win32_PnPEntity WHERE ConfigManagerErrorCode <> 0",
    ) else {
        return score::unmeasured_check(CheckId::DeviceErrors);
    };

    let mut names = Vec::new();
    wmi::for_each_row(&enumerator, |obj| {
        let Some(code) = wmi::get_i32(obj, "ConfigManagerErrorCode") else {
            return;
        };
        if code < 0 || !score::is_countable_device_error(code as u32) {
            return;
        }
        let name = wmi::get_string(obj, "Name")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("Error {code}"));
        names.push(name);
    });

    score::score_device_errors(names)
}

// ---- 11. gpu_driver --------------------------------------------------------

fn check_gpu_driver() -> CheckResult {
    let read = || {
        let _com = crate::backend::windows::ComGuard::new().ok()?;
        let svc = wmi::connect(r"root\cimv2")?;
        let rows = wmi::query(
            &svc,
            "SELECT PNPDeviceID, DriverDate FROM Win32_VideoController",
        )?;
        let mut cards = Vec::new();
        wmi::for_each_row(&rows, |obj| {
            let id = wmi::get_string(obj, "PNPDeviceID").unwrap_or_default();
            let vendor = crate::backend::windows::devices::vendors_from_ids(&[id]);
            if let (Some(v), Some(date)) =
                (vendor.first().copied(), wmi::get_string(obj, "DriverDate"))
            {
                cards.push((v, date));
            }
        });
        let today = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_secs()
            / 86_400;
        score::score_gpu_driver(&cards, today as i64)
    };
    read().unwrap_or_else(|| score::unmeasured_check(CheckId::GpuDriver))
}

// ---- 12. memory_speed ------------------------------------------------------

fn check_memory_speed() -> CheckResult {
    let read = || {
        let _com = crate::backend::windows::ComGuard::new().ok()?;
        let svc = wmi::connect(r"root\cimv2")?;
        let rows = wmi::query(
            &svc,
            "SELECT Speed, ConfiguredClockSpeed, PartNumber FROM Win32_PhysicalMemory",
        )?;
        let mut modules = Vec::new();
        wmi::for_each_row(&rows, |obj| {
            modules.push((
                wmi::get_i32(obj, "Speed").unwrap_or(0),
                wmi::get_i32(obj, "ConfiguredClockSpeed").unwrap_or(0),
                wmi::get_string(obj, "PartNumber").unwrap_or_default(),
            ));
        });
        score::score_memory_speed(&modules)
    };
    read().unwrap_or_else(|| score::unmeasured_check(CheckId::MemorySpeed))
}

// ---- Hardware discovery ----------------------------------------------------

fn cpu_brand_name() -> String {
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::RegKey;

    RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey_with_flags(
            r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
            KEY_READ,
        )
        .ok()
        .and_then(|k| k.get_value::<String, _>("ProcessorNameString").ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn physical_core_count(fallback_threads: u32) -> u32 {
    use ::windows::Win32::System::SystemInformation::{
        GetLogicalProcessorInformationEx, RelationProcessorCore,
        SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX,
    };

    let mut len = 0u32;
    let _ = unsafe { GetLogicalProcessorInformationEx(RelationProcessorCore, None, &mut len) };
    if len == 0 {
        return fallback_threads;
    }
    let mut buf = vec![0u8; len as usize];
    if unsafe {
        GetLogicalProcessorInformationEx(
            RelationProcessorCore,
            Some(buf.as_mut_ptr().cast::<SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX>()),
            &mut len,
        )
    }
    .is_err()
    {
        return fallback_threads;
    }

    let mut cores = 0u32;
    let mut offset = 0usize;
    let limit = (len as usize).min(buf.len());
    while offset.saturating_add(std::mem::size_of::<u32>() * 2) <= limit {
        let ptr = unsafe { buf.as_ptr().add(offset) }
            as *const SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX;
        let size = unsafe { (*ptr).Size } as usize;
        if size == 0 || offset.saturating_add(size) > limit {
            break;
        }
        cores = cores.saturating_add(1);
        offset = offset.saturating_add(size);
    }
    if cores == 0 {
        fallback_threads
    } else {
        cores
    }
}

pub(crate) fn gpu_names() -> Vec<String> {
    use ::windows::core::PCWSTR;
    use ::windows::Win32::Devices::DeviceAndDriverInstallation::{
        SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInfo, SetupDiGetClassDevsW,
        SetupDiGetDeviceRegistryPropertyW, DIGCF_PRESENT, GUID_DEVCLASS_DISPLAY, SPDRP_DEVICEDESC,
        SP_DEVINFO_DATA,
    };

    let Ok(set) = (unsafe {
        SetupDiGetClassDevsW(
            Some(&GUID_DEVCLASS_DISPLAY),
            PCWSTR::null(),
            None,
            DIGCF_PRESENT,
        )
    }) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for i in 0u32..32 {
        let mut data = SP_DEVINFO_DATA {
            cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32,
            ..Default::default()
        };
        if unsafe { SetupDiEnumDeviceInfo(set, i, &mut data) }.is_err() {
            break;
        }
        let mut needed = 0u32;
        let _ = unsafe {
            SetupDiGetDeviceRegistryPropertyW(
                set,
                &data,
                SPDRP_DEVICEDESC,
                None,
                None,
                Some(&mut needed),
            )
        };
        if needed < 2 {
            continue;
        }
        let mut buf = vec![0u8; needed as usize];
        if unsafe {
            SetupDiGetDeviceRegistryPropertyW(
                set,
                &data,
                SPDRP_DEVICEDESC,
                None,
                Some(&mut buf),
                None,
            )
        }
        .is_err()
        {
            continue;
        }
        let units: Vec<u16> = buf
            .chunks_exact(2)
            .map(|c| {
                let b0 = c.first().copied().unwrap_or(0);
                let b1 = c.get(1).copied().unwrap_or(0);
                u16::from_le_bytes([b0, b1])
            })
            .collect();
        let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
        let name = String::from_utf16_lossy(&units[..end]).trim().to_string();
        if !name.is_empty() && !out.contains(&name) {
            out.push(name);
        }
    }
    let _ = unsafe { SetupDiDestroyDeviceInfoList(set) };
    out
}

/// Name of the disk Windows boots from, which is not necessarily the first or worst disk.
fn query_boot_disk() -> Option<String> {
    let _com = crate::backend::windows::ComGuard::new().ok()?;
    let svc = wmi::connect(r"root\Microsoft\Windows\Storage")?;
    let rows = wmi::query(&svc, "SELECT FriendlyName FROM MSFT_Disk WHERE IsBoot = TRUE")?;
    let mut found = None;
    wmi::for_each_row(&rows, |obj| {
        if found.is_none() {
            found = wmi::get_string(obj, "FriendlyName")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
    });
    found
}

/// Runs the WMI query on its own thread so a stuck provider cannot stall the scan.
fn system_disk_name(cancel: &Arc<AtomicBool>) -> String {
    let (tx, rx) = std::sync::mpsc::channel();
    let _ = std::thread::Builder::new()
        .name("scan-hw-disk".into())
        .spawn(move || tx.send(query_boot_disk().unwrap_or_default()));
    for _ in 0..50 {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(name) => return name,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) if !cancel.load(Ordering::Relaxed) => {}
            Err(_) => break,
        }
    }
    String::new()
}

pub fn collect_hardware(ram_gb_hint: u32, cancel: &Arc<AtomicBool>) -> Hardware {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(1);
    let cores = physical_core_count(threads);
    let ram_gb = if ram_gb_hint > 0 {
        ram_gb_hint
    } else {
        use ::windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        let mut mem = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        if unsafe { GlobalMemoryStatusEx(&mut mem) }.is_ok() {
            crate::sysinfo::ram_gb_from_bytes(mem.ullTotalPhys)
        } else {
            0
        }
    };

    Hardware {
        cpu: cpu_brand_name(),
        cores,
        threads,
        ram_gb,
        gpus: gpu_names(),
        system_disk: system_disk_name(cancel),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descendant_pids_includes_self_and_children_only() {
        let procs = vec![
            ProcEntry { pid: 100, parent_pid: 4, name: "AlacranOptimizer.exe".into() },
            ProcEntry { pid: 200, parent_pid: 100, name: "msedgewebview2.exe".into() },
            ProcEntry { pid: 201, parent_pid: 200, name: "msedgewebview2.exe".into() },
            ProcEntry { pid: 300, parent_pid: 4, name: "chrome.exe".into() },
        ];
        let ex = descendant_pids(100, &procs);
        assert!(ex.contains(&100));
        assert!(ex.contains(&200));
        assert!(ex.contains(&201));
        assert!(!ex.contains(&300));
    }
}
