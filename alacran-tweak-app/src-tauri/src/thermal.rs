//! Temperatures Windows reports, and a load test that shows how much a hot PC slows down.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::backend::windows::ComGuard;
use crate::scan::bench::run_cpu_multi_once;
use crate::scan::checks::wmi;
use crate::scan::ScanError;

/// One sample per second. Long enough for the short boost most laptops start with to end.
pub const LOAD_SECONDS: u32 = 45;
const EDGE: usize = 5;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct GpuTemp {
    pub name: String,
    pub celsius: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Thermal {
    /// Warmest motherboard sensor near the processor; many desktops report none.
    pub cpu_c: Option<f64>,
    pub gpus: Vec<GpuTemp>,
    /// Processor speed as a percent of its base clock (above 100 while boosting).
    pub cpu_speed: Option<i32>,
    /// Windows or the firmware is holding the processor back right now.
    pub limited: bool,
}

/// Tenths of Kelvin to Celsius. Values no running PC can have are dropped.
fn celsius(tenths_kelvin: i32) -> Option<f64> {
    let c = f64::from(tenths_kelvin) / 10.0 - 273.15;
    (c > 5.0 && c < 125.0).then(|| (c * 10.0).round() / 10.0)
}

pub fn read() -> Thermal {
    let mut t = Thermal {
        gpus: gpu_temps(),
        ..Default::default()
    };
    let Ok(_com) = ComGuard::new() else { return t };
    let Some(svc) = wmi::connect(r"ROOT\CIMV2") else { return t };
    if let Some(rows) = wmi::query(
        &svc,
        "SELECT HighPrecisionTemperature FROM Win32_PerfFormattedData_Counters_ThermalZoneInformation",
    ) {
        wmi::for_each_row(&rows, |o| {
            let c = wmi::get_i32(o, "HighPrecisionTemperature").and_then(celsius);
            t.cpu_c = [t.cpu_c, c].into_iter().flatten().reduce(f64::max);
        });
    }
    if let Some(rows) = wmi::query(
        &svc,
        "SELECT PercentProcessorPerformance, PercentPerformanceLimit FROM Win32_PerfFormattedData_Counters_ProcessorInformation WHERE Name='_Total'",
    ) {
        wmi::for_each_row(&rows, |o| {
            t.cpu_speed = wmi::get_i32(o, "PercentProcessorPerformance").filter(|v| *v > 0);
            t.limited = wmi::get_i32(o, "PercentPerformanceLimit").is_some_and(|v| v > 0 && v < 100);
        });
    }
    t
}

/// GPU temperatures from the display driver, the same source Task Manager uses.
fn gpu_temps() -> Vec<GpuTemp> {
    use ::windows::Wdk::Graphics::Direct3D::{
        D3DKMTCloseAdapter, D3DKMTEnumAdapters2, D3DKMTQueryAdapterInfo, D3DKMT_ADAPTERINFO,
        D3DKMT_ADAPTERREGISTRYINFO, D3DKMT_ADAPTER_PERFDATA, D3DKMT_CLOSEADAPTER,
        D3DKMT_ENUMADAPTERS2, D3DKMT_QUERYADAPTERINFO, KMTQAITYPE_ADAPTERPERFDATA,
        KMTQAITYPE_ADAPTERREGISTRYINFO,
    };

    let mut list = [D3DKMT_ADAPTERINFO::default(); 16];
    let mut e = D3DKMT_ENUMADAPTERS2 {
        NumAdapters: list.len() as u32,
        pAdapters: list.as_mut_ptr(),
    };
    if unsafe { D3DKMTEnumAdapters2(&mut e) }.is_err() {
        return Vec::new();
    }
    // The same card can be listed more than once.
    let mut out: BTreeMap<String, f64> = BTreeMap::new();
    for a in list.iter().take(e.NumAdapters as usize) {
        let mut perf = D3DKMT_ADAPTER_PERFDATA::default();
        let mut q = D3DKMT_QUERYADAPTERINFO {
            hAdapter: a.hAdapter,
            Type: KMTQAITYPE_ADAPTERPERFDATA,
            pPrivateDriverData: (&raw mut perf).cast(),
            PrivateDriverDataSize: std::mem::size_of_val(&perf) as u32,
        };
        let ok = unsafe { D3DKMTQueryAdapterInfo(&mut q) }.is_ok();
        // Deci-Celsius; 0 when the driver does not report it.
        if ok && (50..1250).contains(&perf.Temperature) {
            let mut reg = Box::<D3DKMT_ADAPTERREGISTRYINFO>::default();
            let mut q = D3DKMT_QUERYADAPTERINFO {
                hAdapter: a.hAdapter,
                Type: KMTQAITYPE_ADAPTERREGISTRYINFO,
                pPrivateDriverData: (&raw mut *reg).cast(),
                PrivateDriverDataSize: std::mem::size_of::<D3DKMT_ADAPTERREGISTRYINFO>() as u32,
            };
            if unsafe { D3DKMTQueryAdapterInfo(&mut q) }.is_ok() {
                let s = &reg.AdapterString;
                let end = s.iter().position(|c| *c == 0).unwrap_or(s.len());
                let c = f64::from(perf.Temperature) / 10.0;
                out.insert(String::from_utf16_lossy(&s[..end]), c);
            }
        }
        let _ = unsafe { D3DKMTCloseAdapter(&D3DKMT_CLOSEADAPTER { hAdapter: a.hAdapter }) };
    }
    out.into_iter()
        .map(|(name, celsius)| GpuTemp { name, celsius })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct LoadSample {
    pub second: u32,
    pub total: u32,
    /// Speed as a percent of the fastest second so far.
    pub speed: f64,
    /// Work done in this second; only its ratio to the other seconds means something.
    pub work: f64,
    pub cpu_c: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LoadResult {
    /// How much slower the last seconds were than the first ones, in percent (0 = no drop).
    pub drop: f64,
    pub start_c: Option<f64>,
    pub max_c: Option<f64>,
}

/// Medians of the first and last seconds, so one busy moment does not decide the result.
fn speed_drop(ops: &[f64]) -> f64 {
    let median = |s: &[f64]| {
        let mut v = s.to_vec();
        v.sort_by(f64::total_cmp);
        v.get(v.len() / 2).copied().unwrap_or(0.0)
    };
    if ops.len() < EDGE * 2 {
        return 0.0;
    }
    let (first, last) = (median(&ops[..EDGE]), median(&ops[ops.len() - EDGE..]));
    if first <= 0.0 {
        return 0.0;
    }
    ((1.0 - last / first) * 1000.0).round().max(0.0) / 10.0
}

/// Full load on every core. Temperature is read on another thread so it does not pause the load.
pub fn load_test(
    cancel: &Arc<AtomicBool>,
    mut on_sample: impl FnMut(LoadSample),
) -> Result<LoadResult, ScanError> {
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
    let start_c = read().cpu_c;
    let latest = std::sync::Mutex::new(start_c);
    let stop = AtomicBool::new(false);
    let mut ops: Vec<f64> = Vec::new();
    let mut max_c = start_c;
    std::thread::scope(|s| {
        s.spawn(|| {
            while !stop.load(Ordering::Relaxed) {
                let c = read().cpu_c;
                *latest.lock().unwrap_or_else(|e| e.into_inner()) = c;
                std::thread::sleep(Duration::from_millis(500));
            }
        });
        let run = (1..=LOAD_SECONDS).try_for_each(|second| {
            let v = run_cpu_multi_once(threads, Duration::from_secs(1), cancel)?;
            ops.push(v);
            let best = ops.iter().copied().fold(0.0, f64::max);
            let cpu_c = *latest.lock().unwrap_or_else(|e| e.into_inner());
            max_c = [max_c, cpu_c].into_iter().flatten().reduce(f64::max);
            on_sample(LoadSample {
                second,
                total: LOAD_SECONDS,
                speed: if best > 0.0 { v / best * 100.0 } else { 0.0 },
                work: v,
                cpu_c,
            });
            Ok(())
        });
        stop.store(true, Ordering::Relaxed);
        run
    })?;
    Ok(LoadResult {
        drop: speed_drop(&ops),
        start_c,
        max_c,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_kelvin_and_drops_impossible_values() {
        assert_eq!(celsius(3712), Some(98.1));
        assert_eq!(celsius(0), None);
        assert_eq!(celsius(2732), None);
    }

    #[test]
    fn drop_compares_first_and_last_seconds() {
        let mut ops = vec![100.0; 20];
        assert_eq!(speed_drop(&ops), 0.0);
        ops[2] = 5.0; // one busy second does not count
        ops.extend([80.0; 5]);
        assert_eq!(speed_drop(&ops), 20.0);
        assert_eq!(speed_drop(&[100.0, 50.0]), 0.0);
        assert_eq!(speed_drop(&[90.0, 90.0, 90.0, 90.0, 90.0, 99.0, 99.0, 99.0, 99.0, 99.0]), 0.0);
    }

    #[test]
    #[ignore = "reads this PC's sensors"]
    fn live_read() {
        println!("{:?}", read());
    }
}
