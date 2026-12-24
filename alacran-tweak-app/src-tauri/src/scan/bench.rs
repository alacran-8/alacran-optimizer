//! Hardware benchmarks: CPU single, CPU multi, memory bandwidth, disk read/write.
//! All measurements take the best of several runs and respect cancellation + total time budget.

use std::alloc::{alloc_zeroed, dealloc, Layout};
use std::hint::black_box;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::{checks, score, BenchId, BenchResult, ScanError};

/// Minimum free space on the system drive required to run disk benchmarks (2 GiB).
const MIN_FREE_BYTES_FOR_DISK_BENCH: u64 = 2 * 1024 * 1024 * 1024;

/// Disk benchmark file size (256 MiB).
const DISK_BENCH_BYTES: usize = 128 * 1024 * 1024;

const DISK_ROUNDS: usize = 6;

/// Spreads the rounds out so a short burst of other disk work cannot hit them all.
const DISK_ROUND_GAP: Duration = Duration::from_millis(150);

/// Slow hard disks stop starting new rounds after this long.
const DISK_TIME_CAP: Duration = Duration::from_secs(5);

/// Aligned I/O chunk size (4 MiB, multiple of 4096-byte page/sector size).
const DISK_CHUNK_BYTES: usize = 4 * 1024 * 1024;

/// Alignment required for `FILE_FLAG_NO_BUFFERING`.
const IO_ALIGN: usize = 4096;

/// Memory copy buffer size per side (128 MiB -> 256 MiB total, well above L3 cache).
const MEM_BUFFER_BYTES: usize = 128 * 1024 * 1024;

/// Operations per inner CPU work block (integer + floating-point mix).
const CPU_BLOCK_ITERS: u64 = 2048;
/// Logical ops counted per iteration of the inner loop (8 integer + 4 FP = 12 ops).
const OPS_PER_ITER: u64 = 12;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Page-aligned buffer for unbuffered Windows file I/O.
struct AlignedBuffer {
    ptr: *mut u8,
    layout: Layout,
}

impl AlignedBuffer {
    fn new(size: usize, align: usize) -> Option<Self> {
        if size == 0 || !align.is_power_of_two() {
            return None;
        }
        let layout = Layout::from_size_align(size, align).ok()?;
        let ptr = unsafe { alloc_zeroed(layout) };
        if ptr.is_null() {
            return None;
        }
        Some(Self { ptr, layout })
    }

    fn as_slice(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.ptr, self.layout.size()) }
    }

    fn as_mut_slice(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.ptr, self.layout.size()) }
    }
}

impl Drop for AlignedBuffer {
    fn drop(&mut self) {
        unsafe { dealloc(self.ptr, self.layout) };
    }
}

/// RAII guard that always removes the temporary benchmark file on drop
/// (normal completion, error, or cancellation).
struct TempFileGuard {
    path: PathBuf,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// RAII wrapper for a Win32 `HANDLE` so it is always closed before `TempFileGuard` deletes the file.
struct WinHandle(::windows::Win32::Foundation::HANDLE);

impl Drop for WinHandle {
    fn drop(&mut self) {
        let _ = unsafe { ::windows::Win32::Foundation::CloseHandle(self.0) };
    }
}

/// Best run: background work and slower cores only ever lower a sample, so the peak repeats best.
fn best(samples: &[f64]) -> Option<f64> {
    samples.iter().copied().filter(|v| v.is_finite() && *v > 0.0).reduce(f64::max)
}

/// Mixed integer + floating-point compute kernel. Returns total operations executed.
#[inline(never)]
fn cpu_kernel_block(seed: u64) -> (u64, f64) {
    let mut a: u64 = seed ^ 0x9E37_79B9_7F4A_7C15;
    let mut b: u64 = seed.wrapping_mul(0xBF58_476D_1CE4_E5B9).wrapping_add(1);
    let mut x: f64 = 1.000_000_1 + (seed & 0xFF) as f64 * 1e-6;
    let mut y: f64 = 0.999_999_7;

    for _ in 0..CPU_BLOCK_ITERS {
        // 8 integer ops
        a = a.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        b ^= a >> 17;
        b = b.rotate_left(13).wrapping_add(a);
        a ^= b >> 7;
        // 4 floating-point ops
        x = x.mul_add(y, 0.000_000_3);
        y = y.mul_add(0.999_999_9, 0.000_000_1);
    }

    black_box((a ^ b, x + y))
}

fn run_cpu_single_once(target: Duration, cancel: &Arc<AtomicBool>) -> Result<f64, ScanError> {
    let start = Instant::now();
    let mut ops: u64 = 0;
    let mut seed: u64 = 1;
    while start.elapsed() < target {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanError::Cancelled);
        }
        let (acc_i, acc_f) = cpu_kernel_block(seed);
        seed = acc_i ^ acc_f.to_bits();
        ops = ops.saturating_add(CPU_BLOCK_ITERS.saturating_mul(OPS_PER_ITER));
    }
    let secs = start.elapsed().as_secs_f64();
    if secs <= 0.0 {
        return Ok(0.0);
    }
    Ok(ops as f64 / secs / 1_000_000.0)
}

/// Finds the fastest core first, then measures on it: on hybrid CPUs the scheduler may
/// otherwise put the test on a slow core and the score would change from scan to scan.
/// Runs on its own thread so the affinity never leaks to the caller.
pub fn bench_cpu_single(deadline: Instant, cancel: &Arc<AtomicBool>) -> Result<Option<f64>, ScanError> {
    let cancel = Arc::clone(cancel);
    let worker = std::thread::Builder::new()
        .name("bench-cpu-single".into())
        .spawn(move || cpu_single_on_fastest_core(deadline, &cancel));
    match worker.map(|h| h.join()) {
        Ok(Ok(res)) => res,
        _ => Ok(None),
    }
}

/// Restricts the current thread to one logical processor of its group.
fn pin_current_thread(cpu: usize) -> bool {
    use ::windows::Win32::System::Threading::{GetCurrentThread, SetThreadAffinityMask};
    cpu < usize::BITS as usize
        && unsafe { SetThreadAffinityMask(GetCurrentThread(), 1usize << cpu) } != 0
}

fn cpu_single_on_fastest_core(
    deadline: Instant,
    cancel: &Arc<AtomicBool>,
) -> Result<Option<f64>, ScanError> {
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get());
    let mut fastest: Option<(usize, f64)> = None;
    for cpu in 0..cpus {
        if Instant::now() >= deadline || !pin_current_thread(cpu) {
            break;
        }
        let mops = run_cpu_single_once(Duration::from_millis(60), cancel)?;
        if fastest.map_or(true, |(_, top)| mops > top) {
            fastest = Some((cpu, mops));
        }
    }
    if let Some((cpu, _)) = fastest {
        pin_current_thread(cpu);
    }
    let mut samples = Vec::with_capacity(6);
    for _ in 0..6 {
        if Instant::now() >= deadline {
            break;
        }
        samples.push(run_cpu_single_once(Duration::from_millis(250), cancel)?);
    }
    Ok(best(&samples))
}

pub fn run_cpu_multi_once(
    threads: usize,
    target: Duration,
    cancel: &Arc<AtomicBool>,
) -> Result<f64, ScanError> {
    let start = Instant::now();
    let total_ops = Arc::new(AtomicU64::new(0));
    let mut handles = Vec::with_capacity(threads);

    for tid in 0..threads {
        let cancel_c = Arc::clone(cancel);
        let total_c = Arc::clone(&total_ops);
        let spawned = std::thread::Builder::new()
            .name(format!("bench-cpu-{tid}"))
            .spawn(move || {
                let mut local_ops: u64 = 0;
                let mut seed: u64 = (tid as u64).wrapping_add(1);
                while start.elapsed() < target {
                    if cancel_c.load(Ordering::Relaxed) {
                        break;
                    }
                    let (acc_i, acc_f) = cpu_kernel_block(seed);
                    seed = acc_i ^ acc_f.to_bits();
                    local_ops = local_ops.saturating_add(CPU_BLOCK_ITERS.saturating_mul(OPS_PER_ITER));
                }
                total_c.fetch_add(local_ops, Ordering::Relaxed);
            });
        if let Ok(h) = spawned {
            handles.push(h);
        }
    }

    for h in handles {
        let _ = h.join();
    }

    if cancel.load(Ordering::Relaxed) {
        return Err(ScanError::Cancelled);
    }

    let secs = start.elapsed().as_secs_f64();
    let ops = total_ops.load(Ordering::Relaxed);
    if secs <= 0.0 || ops == 0 {
        return Ok(0.0);
    }
    Ok(ops as f64 / secs / 1_000_000.0)
}

pub fn bench_cpu_multi(deadline: Instant, cancel: &Arc<AtomicBool>) -> Result<Option<f64>, ScanError> {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .max(1);
    let mut samples = Vec::with_capacity(5);
    for _ in 0..5 {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanError::Cancelled);
        }
        if Instant::now() >= deadline {
            break;
        }
        let mops = run_cpu_multi_once(threads, Duration::from_millis(350), cancel)?;
        samples.push(mops);
    }
    Ok(best(&samples))
}

/// Memory bandwidth benchmark: copies a 128 MiB buffer (exceeding L3 cache).
/// Reports read+write traffic in GB/s (`2 * bytes_copied / secs / 1e9`).
pub fn bench_memory(deadline: Instant, cancel: &Arc<AtomicBool>) -> Result<Option<f64>, ScanError> {
    let mut src = vec![0xA5u8; MEM_BUFFER_BYTES];
    let mut dst = vec![0x5Au8; MEM_BUFFER_BYTES];
    // Touch pages once so page faults are not measured.
    dst.copy_from_slice(&src);
    black_box(dst.first().copied());

    let mut samples = Vec::with_capacity(5);
    for run in 0..5u8 {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanError::Cancelled);
        }
        if Instant::now() >= deadline {
            break;
        }
        if let Some(first) = src.first_mut() {
            *first = run.wrapping_add(1);
        }
        let start = Instant::now();
        let mut passes: u64 = 0;
        while start.elapsed() < Duration::from_millis(300) || passes < 2 {
            if cancel.load(Ordering::Relaxed) {
                return Err(ScanError::Cancelled);
            }
            dst.copy_from_slice(&src);
            black_box(dst.last().copied());
            passes = passes.saturating_add(1);
            if passes >= 64 {
                break;
            }
        }
        let secs = start.elapsed().as_secs_f64();
        if secs > 0.0 && passes > 0 {
            let total_bytes = (MEM_BUFFER_BYTES as f64) * (passes as f64) * 2.0;
            samples.push(total_bytes / secs / 1_000_000_000.0);
        }
    }

    Ok(best(&samples))
}

fn disk_bench_temp_path() -> PathBuf {
    let sys_drive = checks::system_drive();
    let temp = std::env::temp_dir();
    let base = if temp
        .to_string_lossy()
        .to_ascii_uppercase()
        .starts_with(&sys_drive)
    {
        temp
    } else {
        // Prefer system drive temp if user relocated %TEMP% to another drive.
        let candidate = PathBuf::from(format!(r"{sys_drive}\Windows\Temp"));
        if candidate.is_dir() {
            candidate
        } else {
            temp
        }
    };
    let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    base.join(format!("alacran-scan-bench-{}-{n}-{nanos}.tmp", std::process::id()))
}

fn write_unbuffered_once(
    path: &Path,
    total_bytes: usize,
    buf: &[u8],
    cancel: &Arc<AtomicBool>,
) -> Result<Option<f64>, ScanError> {
    use ::windows::core::PCWSTR;
    use ::windows::Win32::Foundation::GENERIC_WRITE;
    use ::windows::Win32::Storage::FileSystem::{
        CreateFileW, WriteFile, CREATE_NEW, FILE_FLAG_NO_BUFFERING, FILE_FLAG_WRITE_THROUGH,
        FILE_SHARE_NONE,
    };

    // Elevated process, user-writable folder: never open or follow a file someone else put there.
    let _ = std::fs::remove_file(path);
    let wide = crate::backend::windows::wide(&path.to_string_lossy());
    let Ok(handle) = (unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            GENERIC_WRITE.0,
            FILE_SHARE_NONE,
            None,
            CREATE_NEW,
            FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH,
            None,
        )
    }) else {
        return Ok(None);
    };
    let handle = WinHandle(handle);

    let chunk_size = buf.len();
    if chunk_size == 0 {
        return Ok(None);
    }

    let start = Instant::now();
    let mut written_total: usize = 0;
    while written_total < total_bytes {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanError::Cancelled);
        }
        let to_write = (total_bytes.saturating_sub(written_total)).min(chunk_size);
        let Some(slice) = buf.get(..to_write) else {
            return Ok(None);
        };
        let mut written = 0u32;
        if unsafe { WriteFile(handle.0, Some(slice), Some(&mut written), None) }.is_err()
            || written == 0
        {
            return Ok(None);
        }
        written_total = written_total.saturating_add(written as usize);
    }

    let secs = start.elapsed().as_secs_f64();
    if secs <= 0.0 {
        return Ok(None);
    }
    Ok(Some(written_total as f64 / secs / 1_000_000.0))
}

fn read_unbuffered_once(
    path: &Path,
    total_bytes: usize,
    buf: &mut [u8],
    cancel: &Arc<AtomicBool>,
) -> Result<Option<f64>, ScanError> {
    use ::windows::core::PCWSTR;
    use ::windows::Win32::Foundation::GENERIC_READ;
    use ::windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadFile, FILE_FLAG_NO_BUFFERING, FILE_SHARE_READ, OPEN_EXISTING,
    };

    let wide = crate::backend::windows::wide(&path.to_string_lossy());
    let Ok(handle) = (unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            GENERIC_READ.0,
            FILE_SHARE_READ,
            None,
            OPEN_EXISTING,
            FILE_FLAG_NO_BUFFERING,
            None,
        )
    }) else {
        return Ok(None);
    };
    let handle = WinHandle(handle);

    let chunk_size = buf.len();
    if chunk_size == 0 {
        return Ok(None);
    }

    let start = Instant::now();
    let mut read_total: usize = 0;
    while read_total < total_bytes {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanError::Cancelled);
        }
        let to_read = (total_bytes.saturating_sub(read_total)).min(chunk_size);
        let Some(slice) = buf.get_mut(..to_read) else {
            return Ok(None);
        };
        let mut got = 0u32;
        if unsafe { ReadFile(handle.0, Some(slice), Some(&mut got), None) }.is_err() || got == 0 {
            return Ok(None);
        }
        read_total = read_total.saturating_add(got as usize);
    }

    let secs = start.elapsed().as_secs_f64();
    if secs <= 0.0 {
        return Ok(None);
    }
    Ok(Some(read_total as f64 / secs / 1_000_000.0))
}

/// Runs up to `DISK_ROUNDS` rounds of one unbuffered write and two reads on `path` of `size_bytes`.
/// Returns `(disk_read_mbs, disk_write_mbs)`. Always deletes `path` before returning.
pub fn bench_disk_at_path(
    path: PathBuf,
    size_bytes: usize,
    deadline: Instant,
    cancel: &Arc<AtomicBool>,
) -> Result<(Option<f64>, Option<f64>), ScanError> {
    let guard = TempFileGuard::new(path);
    let chunk_bytes = DISK_CHUNK_BYTES.min(size_bytes).max(IO_ALIGN);
    let Some(mut buf) = AlignedBuffer::new(chunk_bytes, IO_ALIGN) else {
        return Ok((None, None));
    };

    // Fill with non-zero pattern so SSD controllers do not optimize away zero pages.
    for (i, b) in buf.as_mut_slice().iter_mut().enumerate() {
        *b = ((i.wrapping_mul(31)).wrapping_add(17) & 0xFF) as u8;
    }

    // Short writes and reads take turns: one burst of writes fills the SSD cache and slows every
    // read after it. `best` stays, because a full cache makes the median swing far more.
    let mut write_samples = Vec::with_capacity(DISK_ROUNDS);
    let mut read_samples = Vec::with_capacity(DISK_ROUNDS * 2);
    let slow_disk_stop = Instant::now() + DISK_TIME_CAP;
    'rounds: for round in 0..DISK_ROUNDS {
        if cancel.load(Ordering::Relaxed) {
            return Err(ScanError::Cancelled);
        }
        if Instant::now() >= deadline || (round > 0 && Instant::now() >= slow_disk_stop) {
            break;
        }
        match write_unbuffered_once(guard.path(), size_bytes, buf.as_slice(), cancel)? {
            Some(mbs) => write_samples.push(mbs),
            None => break,
        }
        for _ in 0..2 {
            match read_unbuffered_once(guard.path(), size_bytes, buf.as_mut_slice(), cancel)? {
                Some(mbs) => read_samples.push(mbs),
                None => break 'rounds,
            }
        }
        std::thread::sleep(DISK_ROUND_GAP);
    }

    Ok((best(&read_samples), best(&write_samples)))
}

/// Runs all 5 benchmarks sequentially within `budget` and returns them in fixed contract order.
pub fn run_benchmarks(
    budget: Duration,
    cancel: &Arc<AtomicBool>,
    mut on_bench_done: impl FnMut(BenchId, u32),
) -> Result<Vec<BenchResult>, ScanError> {
    let deadline = Instant::now() + budget;

    let cpu_s = bench_cpu_single(deadline, cancel)?;
    on_bench_done(BenchId::CpuSingle, 1);

    let cpu_m = bench_cpu_multi(deadline, cancel)?;
    on_bench_done(BenchId::CpuMulti, 2);

    let mem = bench_memory(deadline, cancel)?;
    on_bench_done(BenchId::Memory, 3);

    // Skip disk benchmarks when the system drive has less than 2 GiB free.
    let enough_space = checks::system_drive_space()
        .is_some_and(|(free, _)| free >= MIN_FREE_BYTES_FOR_DISK_BENCH);

    let (disk_r, disk_w) = if enough_space && Instant::now() < deadline {
        bench_disk_at_path(disk_bench_temp_path(), DISK_BENCH_BYTES, deadline, cancel)?
    } else {
        (None, None)
    };
    on_bench_done(BenchId::DiskRead, 4);
    on_bench_done(BenchId::DiskWrite, 5);

    Ok(vec![
        score::make_bench_result(BenchId::CpuSingle, cpu_s),
        score::make_bench_result(BenchId::CpuMulti, cpu_m),
        score::make_bench_result(BenchId::Memory, mem),
        score::make_bench_result(BenchId::DiskRead, disk_r),
        score::make_bench_result(BenchId::DiskWrite, disk_w),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn best_ignores_invalid_samples() {
        assert_eq!(best(&[]), None);
        assert_eq!(best(&[0.0, -1.0, f64::NAN]), None);
        assert_eq!(best(&[30.0, 10.0, f64::INFINITY, 20.0]), Some(30.0));
    }

    #[test]
    fn temp_file_is_deleted_when_cancelled() {
        let path = std::env::temp_dir().join(format!(
            "alacran-cancel-bench-test-{}.tmp",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);

        let cancel = Arc::new(AtomicBool::new(false));
        // Pre-cancel after a tiny delay or immediately: first test immediate cancel,
        // then test cancel mid-write by setting cancel flag in another thread.
        let trigger = Arc::clone(&cancel);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(5));
            trigger.store(true, Ordering::Relaxed);
        });

        let res = bench_disk_at_path(
            path.clone(),
            64 * 1024 * 1024, // 64 MiB
            Instant::now() + Duration::from_secs(10),
            &cancel,
        );
        // Either cancelled or completed quickly on a fast SSD; either way the file must be gone.
        let _ = res;
        assert!(!path.exists(), "temp file was not cleaned up: {}", path.display());

        // Also explicitly verify pre-cancelled path leaves no file behind.
        let cancel2 = Arc::new(AtomicBool::new(true));
        let res2 = bench_disk_at_path(
            path.clone(),
            4 * 1024 * 1024,
            Instant::now() + Duration::from_secs(10),
            &cancel2,
        );
        assert_eq!(res2, Err(ScanError::Cancelled));
        assert!(!path.exists());
    }
}
