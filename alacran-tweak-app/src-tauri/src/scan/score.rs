//! Pure scoring and threshold evaluation for PC health checks and benchmarks.
//! Contains no Windows API calls so every boundary can be unit-tested cleanly.

use std::collections::BTreeMap;

use crate::catalog::Vendor;

use super::{BenchId, BenchResult, CheckId, CheckResult, CheckStatus, CheckValue, FixTarget};

/// Minimum number of measured checks (out of 12) required to report a health score.
pub const MIN_MEASURED_CHECKS: usize = 6;

// shortcut: provisional references, recalibrate with results from several PCs
pub const REF_CPU_SINGLE_MOPS: f64 = 6900.0;
pub const REF_CPU_MULTI_MOPS: f64 = 118_000.0;
pub const REF_MEMORY_GBS: f64 = 43.0;
pub const REF_DISK_READ_MBS: f64 = 5300.0;
pub const REF_DISK_WRITE_MBS: f64 = 3250.0;

/// Power score weights (sum = 100).
pub const WEIGHT_CPU_SINGLE: u32 = 30;
pub const WEIGHT_CPU_MULTI: u32 = 25;
pub const WEIGHT_MEMORY: u32 = 15;
pub const WEIGHT_DISK_READ: u32 = 20;
pub const WEIGHT_DISK_WRITE: u32 = 10;

pub const MAX_ITEMS: usize = 20;

fn round1(v: f64) -> f64 {
    if !v.is_finite() {
        return 0.0;
    }
    (v * 10.0).round() / 10.0
}

fn truncate_items(mut items: Vec<String>) -> Vec<String> {
    items.truncate(MAX_ITEMS);
    items
}

fn fix_if_issue(status: CheckStatus, target: FixTarget) -> Option<FixTarget> {
    match status {
        CheckStatus::Warn | CheckStatus::Bad => Some(target),
        CheckStatus::Ok | CheckStatus::Unmeasured => None,
    }
}

pub fn unmeasured_check(id: CheckId) -> CheckResult {
    CheckResult {
        id,
        status: CheckStatus::Unmeasured,
        penalty: 0,
        values: BTreeMap::new(),
        items: Vec::new(),
        fix: None,
    }
}

/// Evaluates `disk_free`.
/// `<5%`: bad 20; `<10%`: bad 14; `<15%`: warn 7; else ok 0.
pub fn score_disk_free(free_gb: f64, total_gb: f64) -> CheckResult {
    if !free_gb.is_finite() || !total_gb.is_finite() || total_gb <= 0.0 || free_gb < 0.0 {
        return unmeasured_check(CheckId::DiskFree);
    }
    let free_pct = (free_gb / total_gb * 100.0).clamp(0.0, 100.0);
    let (status, penalty) = if free_pct < 5.0 {
        (CheckStatus::Bad, 20)
    } else if free_pct < 10.0 {
        (CheckStatus::Bad, 14)
    } else if free_pct < 15.0 {
        (CheckStatus::Warn, 7)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("free_gb".into(), CheckValue::float(round1(free_gb)));
    values.insert("total_gb".into(), CheckValue::float(round1(total_gb)));
    values.insert("free_pct".into(), CheckValue::float(round1(free_pct)));
    CheckResult {
        id: CheckId::DiskFree,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: fix_if_issue(status, FixTarget::Storage),
    }
}

/// Evaluates `disk_health` from `MSFT_PhysicalDisk.HealthStatus` of the worst disk.
/// 0 -> ok (healthy), 1 -> warn 15 (warning), 2 -> bad 30 (unhealthy), other -> unmeasured.
pub fn score_disk_health(disk_name: &str, health_status: i32) -> CheckResult {
    let (status, penalty, state) = match health_status {
        0 => (CheckStatus::Ok, 0, "healthy"),
        1 => (CheckStatus::Warn, 15, "warning"),
        2 => (CheckStatus::Bad, 30, "unhealthy"),
        _ => return unmeasured_check(CheckId::DiskHealth),
    };
    let mut values = BTreeMap::new();
    values.insert("disk".into(), CheckValue::Str(disk_name.to_string()));
    values.insert("state".into(), CheckValue::Str(state.to_string()));
    CheckResult {
        id: CheckId::DiskHealth,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: None,
    }
}

/// Evaluates `startup_apps`.
/// `>=15`: bad 15; `>=9`: warn 8; `>=6`: warn 3; else ok 0.
pub fn score_startup_apps(names: Vec<String>) -> CheckResult {
    let count = names.len();
    let (status, penalty) = if count >= 15 {
        (CheckStatus::Bad, 15)
    } else if count >= 9 {
        (CheckStatus::Warn, 8)
    } else if count >= 6 {
        (CheckStatus::Warn, 3)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("count".into(), CheckValue::Int(count as i64));
    CheckResult {
        id: CheckId::StartupApps,
        status,
        penalty,
        values,
        items: truncate_items(names),
        fix: fix_if_issue(status, FixTarget::StartupApps),
    }
}

/// Evaluates `memory`.
/// `>=90%`: bad 15; `>=80%`: warn 7; else ok 0.
pub fn score_memory(used_pct: u32, total_gb: u32, top_name: &str, top_mb: u64) -> CheckResult {
    let clamped_pct = used_pct.min(100);
    let (status, penalty) = if clamped_pct >= 90 {
        (CheckStatus::Bad, 15)
    } else if clamped_pct >= 80 {
        (CheckStatus::Warn, 7)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("used_pct".into(), CheckValue::Int(clamped_pct as i64));
    values.insert("total_gb".into(), CheckValue::Int(total_gb as i64));
    values.insert("top_name".into(), CheckValue::Str(top_name.to_string()));
    values.insert("top_mb".into(), CheckValue::Int(top_mb.min(i64::MAX as u64) as i64));
    CheckResult {
        id: CheckId::Memory,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: fix_if_issue(status, FixTarget::TaskManager),
    }
}

/// Evaluates `cpu_background`.
/// `>=50%`: bad 12; `>=25%`: warn 6; else ok 0.
pub fn score_cpu_background(load_pct: f64, top_name: &str, top_pct: f64) -> CheckResult {
    if !load_pct.is_finite() || load_pct < 0.0 {
        return unmeasured_check(CheckId::CpuBackground);
    }
    let load = load_pct.clamp(0.0, 100.0);
    let top = if top_pct.is_finite() {
        top_pct.clamp(0.0, 100.0)
    } else {
        0.0
    };
    let load_int = load.round() as u32;
    let (status, penalty) = if load_int >= 50 {
        (CheckStatus::Bad, 12)
    } else if load_int >= 25 {
        (CheckStatus::Warn, 6)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("load_pct".into(), CheckValue::Int(load_int as i64));
    values.insert("top_name".into(), CheckValue::Str(top_name.to_string()));
    values.insert("top_pct".into(), CheckValue::Int(top.round() as i64));
    CheckResult {
        id: CheckId::CpuBackground,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: fix_if_issue(status, FixTarget::TaskManager),
    }
}

/// Evaluates `refresh_rate`.
/// `current <= 1` or `max <= 1` is treated as unmeasured.
/// If `current + 5 < max` and not on battery: warn 10; on battery: ok 0.
pub fn score_refresh_rate(current_hz: u32, max_hz: u32, on_battery: bool) -> CheckResult {
    if current_hz <= 1 || max_hz <= 1 {
        return unmeasured_check(CheckId::RefreshRate);
    }
    let effective_max = max_hz.max(current_hz);
    let underclocked = current_hz.saturating_add(5) < effective_max;
    let (status, penalty) = if underclocked && !on_battery {
        (CheckStatus::Warn, 10)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("current".into(), CheckValue::Int(current_hz as i64));
    values.insert("max".into(), CheckValue::Int(effective_max as i64));
    CheckResult {
        id: CheckId::RefreshRate,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: fix_if_issue(status, FixTarget::Display),
    }
}

/// Maps a Windows power scheme GUID (lowercase, no braces) to the contract plan name.
pub fn classify_power_plan(guid: &str) -> &'static str {
    match guid.trim().to_ascii_lowercase().as_str() {
        "a1841308-3541-4fab-bc81-f71556f20b4a" => "power_saver",
        "381b4222-f694-41f0-9685-ff5bb260df2e" => "balanced",
        "8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c" | "e9a42b02-d5df-448d-aa00-03f14749eb61" => "high",
        _ => "other",
    }
}

/// Evaluates `power_plan`.
/// Warn 8 only when plugged in (`!on_battery`) and plan is `"power_saver"`.
pub fn score_power_plan(plan: &str, on_battery: bool) -> CheckResult {
    let (status, penalty) = if !on_battery && plan == "power_saver" {
        (CheckStatus::Warn, 8)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("plan".into(), CheckValue::Str(plan.to_string()));
    CheckResult {
        id: CheckId::PowerPlan,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: fix_if_issue(status, FixTarget::Power),
    }
}

/// Evaluates `pending_reboot`.
/// Pending -> warn 5; else ok 0.
pub fn score_pending_reboot(pending: bool) -> CheckResult {
    let (status, penalty) = if pending {
        (CheckStatus::Warn, 5)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("pending".into(), CheckValue::Int(if pending { 1 } else { 0 }));
    CheckResult {
        id: CheckId::PendingReboot,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: fix_if_issue(status, FixTarget::WindowsUpdate),
    }
}

/// Evaluates `uptime`.
/// `>=14` days: warn 5; `>=7` days: warn 2; else ok 0.
pub fn score_uptime(days: u64) -> CheckResult {
    let (status, penalty) = if days >= 14 {
        (CheckStatus::Warn, 5)
    } else if days >= 7 {
        (CheckStatus::Warn, 2)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("days".into(), CheckValue::Int(days.min(i64::MAX as u64) as i64));
    CheckResult {
        id: CheckId::Uptime,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: None,
    }
}

/// Evaluates `device_errors`.
/// `>=1`: warn 8; else ok 0.
pub fn score_device_errors(device_names: Vec<String>) -> CheckResult {
    let count = device_names.len();
    let (status, penalty) = if count >= 1 {
        (CheckStatus::Warn, 8)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("count".into(), CheckValue::Int(count as i64));
    CheckResult {
        id: CheckId::DeviceErrors,
        status,
        penalty,
        values,
        items: truncate_items(device_names),
        fix: fix_if_issue(status, FixTarget::DeviceManager),
    }
}

/// Days since 1970-01-01 of a WMI date (`yyyymmdd...`).
fn wmi_date_days(date: &str) -> Option<i64> {
    let part = |r: std::ops::Range<usize>| date.get(r)?.parse::<i64>().ok();
    let (y, m, d) = (part(0..4)?, part(4..6)?, part(6..8)?);
    if y < 2000 || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Years start in March, so the leap day comes last.
    let (y, m) = if m > 2 { (y, m - 3) } else { (y - 1, m + 9) };
    Some(365 * y + y / 4 - y / 100 + y / 400 + (153 * m + 2) / 5 + d - 1 - 719_468)
}

/// Evaluates `gpu_driver` for the card games use. AMD and Intel are often built into
/// the processor beside it, NVIDIA never is. Older than a year: warn 3; else ok 0. `None` without a usable date.
pub fn score_gpu_driver(cards: &[(Vendor, String)], today: i64) -> Option<CheckResult> {
    let (vendor, date) = cards.iter().min_by_key(|(v, _)| match v {
        Vendor::Nvidia => 0,
        Vendor::Amd => 1,
        Vendor::Intel => 2,
    })?;
    let days = (today - wmi_date_days(date)?).max(0);
    let (status, penalty) = if days > 365 {
        (CheckStatus::Warn, 3)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("months".into(), CheckValue::Int(days / 30));
    values.insert(
        "date".into(),
        CheckValue::Str(format!("{}-{}-{}", &date[0..4], &date[4..6], &date[6..8])),
    );
    let page = match vendor {
        Vendor::Nvidia => FixTarget::DriverNvidia,
        Vendor::Amd => FixTarget::DriverAmd,
        Vendor::Intel => FixTarget::DriverIntel,
    };
    Some(CheckResult {
        id: CheckId::GpuDriver,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: fix_if_issue(status, page),
    })
}

/// Speed in a memory part number, as in `CMK16GX4M2B3200C16` or `F5-6000J3038F16G`.
/// With XMP off, Windows reports the slower default speed, so only the name tells.
fn speed_in_part(part: &str) -> Option<i32> {
    let b = part.trim().as_bytes();
    (0..b.len().saturating_sub(6)).find_map(|i| {
        let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
        let alone = i == 0 || !b[i - 1].is_ascii_digit();
        if !alone || !digits(i..i + 4) || !matches!(b[i + 4], b'C' | b'J') || !digits(i + 5..i + 7) {
            return None;
        }
        let v = part.trim().get(i..i + 4)?.parse().ok()?;
        (2133..=9000).contains(&v).then_some(v)
    })
}

/// Evaluates `memory_speed` from (speed, speed in use, part number) of each module.
/// All modules run at the speed of the slowest. More than 5% below it: warn 4; else ok 0.
pub fn score_memory_speed(modules: &[(i32, i32, String)]) -> Option<CheckResult> {
    let max = modules
        .iter()
        .map(|(speed, _, part)| speed_in_part(part).unwrap_or(0).max(*speed))
        .min()?;
    let current = modules.iter().map(|m| m.1).min()?;
    if max <= 0 || current <= 0 {
        return None;
    }
    let (status, penalty) = if i64::from(current) * 100 < i64::from(max) * 95 {
        (CheckStatus::Warn, 4)
    } else {
        (CheckStatus::Ok, 0)
    };
    let mut values = BTreeMap::new();
    values.insert("current".into(), CheckValue::Int(current.into()));
    values.insert("max".into(), CheckValue::Int(max.into()));
    Some(CheckResult {
        id: CheckId::MemorySpeed,
        status,
        penalty,
        values,
        items: Vec::new(),
        fix: None,
    })
}

/// Returns `true` if a `Win32_PnPEntity.ConfigManagerErrorCode` counts as a real error.
/// 0 (OK), 22 (disabled by user), 24 (not present), 32 (driver service disabled on purpose), 45 (not connected) are ignored.
pub fn is_countable_device_error(code: u32) -> bool {
    !matches!(code, 0 | 22 | 24 | 32 | 45)
}

/// Computes overall health score (0..=100), or `None` if fewer than 6 checks were measured.
pub fn compute_health(checks: &[CheckResult]) -> Option<u32> {
    let measured = checks
        .iter()
        .filter(|c| c.status != CheckStatus::Unmeasured)
        .count();
    if measured < MIN_MEASURED_CHECKS {
        return None;
    }
    let total_penalty: u32 = checks
        .iter()
        .filter(|c| c.status != CheckStatus::Unmeasured)
        .fold(0u32, |acc, c| acc.saturating_add(c.penalty));
    Some(100u32.saturating_sub(total_penalty))
}

/// Reference value and unit for a benchmark.
pub fn bench_reference(id: BenchId) -> (f64, &'static str) {
    match id {
        BenchId::CpuSingle => (REF_CPU_SINGLE_MOPS, "Mop/s"),
        BenchId::CpuMulti => (REF_CPU_MULTI_MOPS, "Mop/s"),
        BenchId::Memory => (REF_MEMORY_GBS, "GB/s"),
        BenchId::DiskRead => (REF_DISK_READ_MBS, "MB/s"),
        BenchId::DiskWrite => (REF_DISK_WRITE_MBS, "MB/s"),
    }
}

/// Weight of a benchmark in the overall `power` score.
pub fn bench_weight(id: BenchId) -> u32 {
    match id {
        BenchId::CpuSingle => WEIGHT_CPU_SINGLE,
        BenchId::CpuMulti => WEIGHT_CPU_MULTI,
        BenchId::Memory => WEIGHT_MEMORY,
        BenchId::DiskRead => WEIGHT_DISK_READ,
        BenchId::DiskWrite => WEIGHT_DISK_WRITE,
    }
}

/// Scores a single benchmark measurement: `round(value / reference * 100)`, clamped to `1..=100`.
pub fn score_bench_value(value: f64, reference: f64) -> Option<u32> {
    if !value.is_finite() || !reference.is_finite() || value <= 0.0 || reference <= 0.0 {
        return None;
    }
    let raw = (value / reference * 100.0).round();
    Some(raw.clamp(1.0, 100.0) as u32)
}

/// Builds a `BenchResult` from an optional raw measurement.
pub fn make_bench_result(id: BenchId, value: Option<f64>) -> BenchResult {
    let (reference, unit) = bench_reference(id);
    match value.filter(|v| v.is_finite() && *v > 0.0) {
        Some(v) => BenchResult {
            id,
            score: score_bench_value(v, reference),
            value: Some(round1(v)),
            unit: unit.to_string(),
        },
        None => BenchResult {
            id,
            score: None,
            value: None,
            unit: unit.to_string(),
        },
    }
}

/// Computes weighted power score (1..=100). Returns `None` if any of the 5 benchmarks is missing.
pub fn compute_power(benches: &[BenchResult]) -> Option<u32> {
    const EXPECTED: [BenchId; 5] = [
        BenchId::CpuSingle,
        BenchId::CpuMulti,
        BenchId::Memory,
        BenchId::DiskRead,
        BenchId::DiskWrite,
    ];
    let mut weighted_sum: u64 = 0;
    let mut weight_total: u64 = 0;
    for id in EXPECTED {
        let score = benches
            .iter()
            .find(|b| b.id == id)
            .and_then(|b| b.score)?;
        let w = bench_weight(id) as u64;
        weighted_sum = weighted_sum.saturating_add((score as u64).saturating_mul(w));
        weight_total = weight_total.saturating_add(w);
    }
    if weight_total == 0 {
        return None;
    }
    let rounded = (weighted_sum.saturating_add(weight_total / 2)) / weight_total;
    Some((rounded as u32).clamp(1, 100))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok_check(id: CheckId) -> CheckResult {
        CheckResult {
            id,
            status: CheckStatus::Ok,
            penalty: 0,
            values: BTreeMap::new(),
            items: Vec::new(),
            fix: None,
        }
    }

    #[test]
    fn disk_free_thresholds() {
        let r = score_disk_free(4.9, 100.0);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Bad, 20, Some(FixTarget::Storage)));

        let r = score_disk_free(5.0, 100.0);
        assert_eq!((r.status, r.penalty), (CheckStatus::Bad, 14));

        let r = score_disk_free(9.9, 100.0);
        assert_eq!((r.status, r.penalty), (CheckStatus::Bad, 14));

        let r = score_disk_free(10.0, 100.0);
        assert_eq!((r.status, r.penalty), (CheckStatus::Warn, 7));

        let r = score_disk_free(14.9, 100.0);
        assert_eq!((r.status, r.penalty), (CheckStatus::Warn, 7));

        let r = score_disk_free(15.0, 100.0);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));

        let r = score_disk_free(10.0, 0.0);
        assert_eq!(r.status, CheckStatus::Unmeasured);
    }

    #[test]
    fn disk_health_thresholds() {
        let r = score_disk_health("NVMe0", 0);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));

        let r = score_disk_health("NVMe0", 1);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Warn, 15, None));

        let r = score_disk_health("NVMe0", 2);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Bad, 30, None));

        let r = score_disk_health("NVMe0", 5);
        assert_eq!((r.status, r.penalty), (CheckStatus::Unmeasured, 0));
    }

    #[test]
    fn startup_apps_thresholds_and_cap() {
        let names = |n: usize| (0..n).map(|i| format!("App{i}")).collect::<Vec<_>>();

        let r = score_startup_apps(names(5));
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));

        let r = score_startup_apps(names(6));
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Warn, 3, Some(FixTarget::StartupApps)));

        let r = score_startup_apps(names(8));
        assert_eq!((r.status, r.penalty), (CheckStatus::Warn, 3));

        let r = score_startup_apps(names(9));
        assert_eq!((r.status, r.penalty), (CheckStatus::Warn, 8));

        let r = score_startup_apps(names(14));
        assert_eq!((r.status, r.penalty), (CheckStatus::Warn, 8));

        let r = score_startup_apps(names(15));
        assert_eq!((r.status, r.penalty), (CheckStatus::Bad, 15));

        let r = score_startup_apps(names(25));
        assert_eq!(r.items.len(), 20);
        assert_eq!(r.values.get("count"), Some(&CheckValue::Int(25)));
    }

    #[test]
    fn memory_thresholds() {
        let r = score_memory(79, 16, "chrome.exe", 2048);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));

        let r = score_memory(80, 16, "chrome.exe", 4096);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Warn, 7, Some(FixTarget::TaskManager)));

        let r = score_memory(89, 16, "chrome.exe", 4096);
        assert_eq!((r.status, r.penalty), (CheckStatus::Warn, 7));

        let r = score_memory(90, 16, "chrome.exe", 8192);
        assert_eq!((r.status, r.penalty), (CheckStatus::Bad, 15));
    }

    #[test]
    fn cpu_background_thresholds() {
        let r = score_cpu_background(24.4, "game.exe", 12.0);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));

        let r = score_cpu_background(25.0, "game.exe", 12.0);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Warn, 6, Some(FixTarget::TaskManager)));

        let r = score_cpu_background(49.4, "game.exe", 30.0);
        assert_eq!((r.status, r.penalty), (CheckStatus::Warn, 6));

        let r = score_cpu_background(50.0, "game.exe", 40.0);
        assert_eq!((r.status, r.penalty), (CheckStatus::Bad, 12));
    }

    #[test]
    fn refresh_rate_thresholds_and_battery() {
        assert_eq!(score_refresh_rate(0, 144, false).status, CheckStatus::Unmeasured);
        assert_eq!(score_refresh_rate(1, 144, false).status, CheckStatus::Unmeasured);

        // 139 + 5 = 144 -> not < 144 -> ok
        let r = score_refresh_rate(139, 144, false);
        assert_eq!((r.status, r.penalty), (CheckStatus::Ok, 0));

        // 138 + 5 = 143 < 144 -> warn 10 on AC
        let r = score_refresh_rate(138, 144, false);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Warn, 10, Some(FixTarget::Display)));

        // Same on battery -> ok 0
        let r = score_refresh_rate(60, 144, true);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));
    }

    #[test]
    fn power_plan_thresholds() {
        assert_eq!(classify_power_plan("a1841308-3541-4fab-bc81-f71556f20b4a"), "power_saver");
        assert_eq!(classify_power_plan("381b4222-f694-41f0-9685-ff5bb260df2e"), "balanced");
        assert_eq!(classify_power_plan("8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c"), "high");
        assert_eq!(classify_power_plan("e9a42b02-d5df-448d-aa00-03f14749eb61"), "high");
        assert_eq!(classify_power_plan("00000000-0000-0000-0000-000000000000"), "other");

        let r = score_power_plan("power_saver", false);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Warn, 8, Some(FixTarget::Power)));

        let r = score_power_plan("power_saver", true);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));

        let r = score_power_plan("balanced", false);
        assert_eq!((r.status, r.penalty), (CheckStatus::Ok, 0));
    }

    #[test]
    fn pending_reboot_thresholds() {
        let r = score_pending_reboot(false);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));
        assert_eq!(r.values.get("pending"), Some(&CheckValue::Int(0)));

        let r = score_pending_reboot(true);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Warn, 5, Some(FixTarget::WindowsUpdate)));
        assert_eq!(r.values.get("pending"), Some(&CheckValue::Int(1)));
    }

    #[test]
    fn uptime_thresholds() {
        assert_eq!(score_uptime(6).penalty, 0);
        assert_eq!(score_uptime(7).penalty, 2);
        assert_eq!(score_uptime(13).penalty, 2);
        assert_eq!(score_uptime(14).penalty, 5);
        assert_eq!(score_uptime(14).fix, None);
    }

    #[test]
    fn device_errors_thresholds() {
        assert!(!is_countable_device_error(0));
        assert!(!is_countable_device_error(22));
        assert!(!is_countable_device_error(24));
        assert!(!is_countable_device_error(32));
        assert!(!is_countable_device_error(45));
        assert!(is_countable_device_error(10));
        assert!(is_countable_device_error(43));

        let r = score_device_errors(vec![]);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));

        let r = score_device_errors(vec!["Unknown USB Device".into()]);
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Warn, 8, Some(FixTarget::DeviceManager)));
    }

    #[test]
    fn gpu_driver_age_and_card_choice() {
        assert_eq!(wmi_date_days("19700101"), None);
        assert_eq!(wmi_date_days("20000301000000.000000-000"), Some(11_017));
        assert_eq!(wmi_date_days("20240229"), Some(19_782));
        assert_eq!(wmi_date_days("bozuk"), None);

        let cards = [
            (Vendor::Intel, "20200101".to_string()),
            (Vendor::Nvidia, "20240229".to_string()),
        ];
        let r = score_gpu_driver(&cards, 19_782 + 365).unwrap();
        assert_eq!((r.status, r.penalty, r.fix), (CheckStatus::Ok, 0, None));
        let r = score_gpu_driver(&cards, 19_782 + 366).unwrap();
        assert_eq!(
            (r.status, r.penalty, r.fix),
            (CheckStatus::Warn, 3, Some(FixTarget::DriverNvidia))
        );
        let r = score_gpu_driver(&cards[..1], 19_782).unwrap();
        assert_eq!(r.fix, Some(FixTarget::DriverIntel));
        assert!(score_gpu_driver(&[], 19_782).is_none());
        // An AMD processor's built-in graphics listed before the NVIDIA card.
        let mixed = [(Vendor::Amd, "20200101".to_string()), cards[1].clone()];
        let r = score_gpu_driver(&mixed, 19_782).unwrap();
        assert_eq!((r.status, r.fix), (CheckStatus::Ok, None));
    }

    #[test]
    fn memory_speed_uses_the_slowest_module_and_the_part_number() {
        assert_eq!(speed_in_part("CMK16GX4M2B3200C16  "), Some(3200));
        assert_eq!(speed_in_part("F5-6000J3038F16G"), Some(6000));
        assert_eq!(speed_in_part("M425R2GA3EB0-CWMOL"), None);
        assert_eq!(speed_in_part("9905744-035.A00G"), None);
        assert_eq!(speed_in_part("ç3200C1"), None);

        let score = |m: &[(i32, i32, &str)]| {
            let m: Vec<_> = m.iter().map(|(a, b, p)| (*a, *b, p.to_string())).collect();
            score_memory_speed(&m).map(|r| (r.status, r.penalty))
        };
        assert_eq!(score(&[(5600, 5600, ""), (5600, 5600, "")]), Some((CheckStatus::Ok, 0)));
        assert_eq!(score(&[(5600, 4800, "")]), Some((CheckStatus::Warn, 4)));
        assert_eq!(score(&[(2133, 2133, "CMK16GX4M2B3200C16")]), Some((CheckStatus::Warn, 4)));
        // The slower module is the limit, so nothing is wrong here.
        assert_eq!(score(&[(3200, 2666, ""), (2666, 2666, "")]), Some((CheckStatus::Ok, 0)));
        assert_eq!(score(&[(3200, 3192, "")]), Some((CheckStatus::Ok, 0)));
        assert_eq!(score(&[(0, 0, "")]), None);
        assert_eq!(score(&[]), None);
    }

    #[test]
    fn health_score_all_ok_floor_and_min_measured() {
        let all_ids = CheckId::ALL;
        let all_ok: Vec<CheckResult> = all_ids.iter().copied().map(ok_check).collect();
        assert_eq!(compute_health(&all_ok), Some(100));

        // 6 measured -> Some, 5 measured -> None
        let mut six: Vec<CheckResult> = all_ids
            .iter()
            .copied()
            .enumerate()
            .map(|(i, id)| if i < 6 { ok_check(id) } else { unmeasured_check(id) })
            .collect();
        assert_eq!(compute_health(&six), Some(100));
        six[5] = unmeasured_check(all_ids[5]);
        assert_eq!(compute_health(&six), None);

        // Penalties exceeding 100 floor at 0
        let heavy: Vec<CheckResult> = all_ids
            .iter()
            .copied()
            .map(|id| CheckResult {
                id,
                status: CheckStatus::Bad,
                penalty: 25,
                values: BTreeMap::new(),
                items: Vec::new(),
                fix: None,
            })
            .collect();
        assert_eq!(compute_health(&heavy), Some(0));
    }

    #[test]
    fn power_score_weights_clamping_and_missing() {
        assert_eq!(score_bench_value(0.0, 100.0), None);
        assert_eq!(score_bench_value(-5.0, 100.0), None);
        assert_eq!(score_bench_value(0.1, 1000.0), Some(1));
        assert_eq!(score_bench_value(5000.0, 1000.0), Some(100));

        let full = vec![
            BenchResult { id: BenchId::CpuSingle, score: Some(80), value: Some(800.0), unit: "Mop/s".into() },
            BenchResult { id: BenchId::CpuMulti, score: Some(90), value: Some(7200.0), unit: "Mop/s".into() },
            BenchResult { id: BenchId::Memory, score: Some(70), value: Some(28.0), unit: "GB/s".into() },
            BenchResult { id: BenchId::DiskRead, score: Some(100), value: Some(3500.0), unit: "MB/s".into() },
            BenchResult { id: BenchId::DiskWrite, score: Some(60), value: Some(1500.0), unit: "MB/s".into() },
        ];
        // (80*30 + 90*25 + 70*15 + 100*20 + 60*10) / 100 = (2400 + 2250 + 1050 + 2000 + 600) / 100 = 83
        assert_eq!(compute_power(&full), Some(83));

        // Any missing benchmark -> power is None
        let mut missing = full.clone();
        missing[3].score = None;
        assert_eq!(compute_power(&missing), None);
    }
}
