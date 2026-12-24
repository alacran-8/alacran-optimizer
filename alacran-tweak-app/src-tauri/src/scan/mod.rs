//! Read-only PC health scan and hardware benchmark orchestrator.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub mod bench;
pub mod checks;
pub mod score;

/// Per-check timeout.
pub const CHECK_TIMEOUT: Duration = Duration::from_secs(6);

/// Total time budget for all 5 benchmarks combined.
pub const BENCH_TOTAL_BUDGET: Duration = Duration::from_secs(35);

/// Total number of progress steps (12 checks + 5 benchmarks).
pub const TOTAL_STEPS: u32 = 17;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckId {
    DiskFree,
    DiskHealth,
    StartupApps,
    Memory,
    CpuBackground,
    RefreshRate,
    PowerPlan,
    PendingReboot,
    Uptime,
    DeviceErrors,
    GpuDriver,
    MemorySpeed,
}

impl CheckId {
    pub const ALL: [CheckId; 12] = [
        CheckId::DiskFree,
        CheckId::DiskHealth,
        CheckId::StartupApps,
        CheckId::Memory,
        CheckId::CpuBackground,
        CheckId::RefreshRate,
        CheckId::PowerPlan,
        CheckId::PendingReboot,
        CheckId::Uptime,
        CheckId::DeviceErrors,
        CheckId::GpuDriver,
        CheckId::MemorySpeed,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckStatus {
    Ok,
    Warn,
    Bad,
    Unmeasured,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FixTarget {
    StartupApps,
    Display,
    Storage,
    Power,
    WindowsUpdate,
    DeviceManager,
    TaskManager,
    Network,
    DriverNvidia,
    DriverAmd,
    DriverIntel,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CheckValue {
    Int(i64),
    Float(f64),
    Str(String),
}

impl CheckValue {
    pub fn float(v: f64) -> Self {
        if v.is_finite() {
            Self::Float(v)
        } else {
            Self::Float(0.0)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckResult {
    pub id: CheckId,
    pub status: CheckStatus,
    pub penalty: u32,
    pub values: BTreeMap<String, CheckValue>,
    pub items: Vec<String>,
    pub fix: Option<FixTarget>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BenchId {
    CpuSingle,
    CpuMulti,
    Memory,
    DiskRead,
    DiskWrite,
}

impl BenchId {
    pub const ALL: [BenchId; 5] = [
        BenchId::CpuSingle,
        BenchId::CpuMulti,
        BenchId::Memory,
        BenchId::DiskRead,
        BenchId::DiskWrite,
    ];
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BenchResult {
    pub id: BenchId,
    pub score: Option<u32>,
    pub value: Option<f64>,
    pub unit: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hardware {
    pub cpu: String,
    pub cores: u32,
    pub threads: u32,
    pub ram_gb: u32,
    pub gpus: Vec<String>,
    pub system_disk: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScanReport {
    pub health: Option<u32>,
    pub power: Option<u32>,
    pub checks: Vec<CheckResult>,
    pub bench: Vec<BenchResult>,
    pub hardware: Hardware,
    pub on_battery: bool,
    pub busy: bool,
    pub finished: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScanPhase {
    Check,
    Bench,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ScanItemId {
    Check(CheckId),
    Bench(BenchId),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanProgress {
    pub phase: ScanPhase,
    pub id: ScanItemId,
    pub done: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanError {
    Cancelled,
}

/// Runs a single check function on its own thread with a timeout and cancellation polling.
/// Timeout or worker failure becomes `unmeasured`; cancellation returns `Err(ScanError::Cancelled)`.
pub fn run_check_with_timeout<F>(
    id: CheckId,
    timeout: Duration,
    cancel: &Arc<AtomicBool>,
    f: F,
) -> Result<CheckResult, ScanError>
where
    F: FnOnce(Arc<AtomicBool>) -> CheckResult + Send + 'static,
{
    if cancel.load(Ordering::Relaxed) {
        return Err(ScanError::Cancelled);
    }
    let (tx, rx) = mpsc::channel();
    let worker_cancel = Arc::clone(cancel);
    let spawned = std::thread::Builder::new()
        .name(format!("scan-{id:?}"))
        .spawn(move || {
            let res = f(worker_cancel);
            let _ = tx.send(res);
        });
    if spawned.is_err() {
        return Ok(score::unmeasured_check(id));
    }

    let deadline = Instant::now() + timeout;
    let slice = Duration::from_millis(100);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanError::Cancelled);
        }
        let now = Instant::now();
        if now >= deadline {
            return Ok(score::unmeasured_check(id));
        }
        let wait = deadline.saturating_duration_since(now).min(slice);
        match rx.recv_timeout(wait) {
            Ok(res) => {
                if cancel.load(Ordering::Relaxed) {
                    return Err(ScanError::Cancelled);
                }
                return Ok(res);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if cancel.load(Ordering::Relaxed) {
                    return Err(ScanError::Cancelled);
                }
                return Ok(score::unmeasured_check(id));
            }
        }
    }
}

/// Runs all health checks in fixed contract order, each in its own thread with a 6s timeout.
pub fn run_checks(
    interactive_sid: &str,
    cancel: &Arc<AtomicBool>,
    mut on_progress: impl FnMut(ScanProgress),
) -> Result<Vec<CheckResult>, ScanError> {
    let on_battery = checks::is_on_battery();
    let mut results = Vec::with_capacity(CheckId::ALL.len());
    for (idx, id) in CheckId::ALL.into_iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanError::Cancelled);
        }
        let sid = interactive_sid.to_string();
        let res = run_check_with_timeout(id, CHECK_TIMEOUT, cancel, move |c| {
            checks::run_single_check(id, &sid, on_battery, &c)
        })?;
        results.push(res);
        on_progress(ScanProgress {
            phase: ScanPhase::Check,
            id: ScanItemId::Check(id),
            done: (idx as u32).saturating_add(1),
            total: TOTAL_STEPS,
        });
    }
    Ok(results)
}

/// Runs the full read-only PC scan: the health checks, then the benchmarks.
pub fn run_scan(
    interactive_sid: &str,
    ram_gb_hint: u32,
    cancel: &Arc<AtomicBool>,
    mut on_progress: impl FnMut(ScanProgress),
) -> Result<ScanReport, ScanError> {
    let on_battery = checks::is_on_battery();
    let checks_res = run_checks(interactive_sid, cancel, &mut on_progress)?;

    if cancel.load(Ordering::Relaxed) {
        return Err(ScanError::Cancelled);
    }

    // Measure whether the CPU is busy (>30%) right before starting benchmarks.
    let busy = checks::sample_cpu_busy_short(cancel)?.unwrap_or(false);

    if cancel.load(Ordering::Relaxed) {
        return Err(ScanError::Cancelled);
    }

    let hardware = checks::collect_hardware(ram_gb_hint, cancel);
    let bench_res = bench::run_benchmarks(BENCH_TOTAL_BUDGET, cancel, |id, bench_idx| {
        on_progress(ScanProgress {
            phase: ScanPhase::Bench,
            id: ScanItemId::Bench(id),
            done: (CheckId::ALL.len() as u32).saturating_add(bench_idx),
            total: TOTAL_STEPS,
        });
    })?;

    let health = score::compute_health(&checks_res);
    let power = score::compute_power(&bench_res);
    let finished = crate::store::now_stamp().1;

    Ok(ScanReport {
        health,
        power,
        checks: checks_res,
        bench: bench_res,
        hardware,
        on_battery,
        busy,
        finished,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeout_returns_unmeasured_and_scan_continues() {
        let cancel = Arc::new(AtomicBool::new(false));
        let slow = run_check_with_timeout(
            CheckId::DiskHealth,
            Duration::from_millis(120),
            &cancel,
            |_c| {
                std::thread::sleep(Duration::from_millis(600));
                score::score_disk_health("Slow", 0)
            },
        )
        .unwrap();
        assert_eq!(slow.status, CheckStatus::Unmeasured);
        assert_eq!(slow.penalty, 0);

        // Next check still runs normally.
        let fast = run_check_with_timeout(
            CheckId::Uptime,
            Duration::from_millis(500),
            &cancel,
            |_c| score::score_uptime(2),
        )
        .unwrap();
        assert_eq!(fast.status, CheckStatus::Ok);
    }

    #[test]
    fn cancel_aborts_waiting_check_promptly() {
        let cancel = Arc::new(AtomicBool::new(false));
        let trigger = Arc::clone(&cancel);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            trigger.store(true, Ordering::Relaxed);
        });
        let start = Instant::now();
        let res = run_check_with_timeout(
            CheckId::CpuBackground,
            Duration::from_secs(6),
            &cancel,
            |c| {
                for _ in 0..60 {
                    if c.load(Ordering::Relaxed) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                score::unmeasured_check(CheckId::CpuBackground)
            },
        );
        assert_eq!(res, Err(ScanError::Cancelled));
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn serde_matches_contract_snake_case() {
        let p = ScanProgress {
            phase: ScanPhase::Check,
            id: ScanItemId::Check(CheckId::DiskFree),
            done: 1,
            total: 15,
        };
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["phase"], "check");
        assert_eq!(v["id"], "disk_free");
        assert_eq!(v["done"], 1);
        assert_eq!(v["total"], 15);

        let p2 = ScanProgress {
            phase: ScanPhase::Bench,
            id: ScanItemId::Bench(BenchId::CpuSingle),
            done: 11,
            total: 15,
        };
        let v2 = serde_json::to_value(&p2).unwrap();
        assert_eq!(v2["phase"], "bench");
        assert_eq!(v2["id"], "cpu_single");
    }
}
