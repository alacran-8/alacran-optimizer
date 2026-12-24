//! Internet test: delay, jitter and lost packets, and which DNS server answers fastest.
//! Contacts only the addresses below and the PC's own router and DNS server. Changes nothing.

use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::scan::ScanError;

const PINGS: usize = 30;
const PING_GAP: Duration = Duration::from_millis(150);
const TIMEOUT_MS: u32 = 1000;
const TARGETS: [Ipv4Addr; 2] = [Ipv4Addr::new(1, 1, 1, 1), Ipv4Addr::new(8, 8, 8, 8)];
const DNS: [(&str, Ipv4Addr); 3] = [
    ("Cloudflare", Ipv4Addr::new(1, 1, 1, 1)),
    ("Google", Ipv4Addr::new(8, 8, 8, 8)),
    ("Quad9", Ipv4Addr::new(9, 9, 9, 9)),
];
/// Names nearly every DNS server has cached: this measures the trip, not the lookup.
const NAMES: [&str; 8] = [
    "google.com",
    "youtube.com",
    "microsoft.com",
    "cloudflare.com",
    "wikipedia.org",
    "steampowered.com",
    "instagram.com",
    "github.com",
];

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PingStats {
    /// Median round trip in milliseconds; `None` when nothing came back.
    pub ms: Option<f64>,
    /// Average change between two answers in a row.
    pub jitter: Option<f64>,
    /// Lost packets in percent.
    pub loss: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DnsResult {
    /// Empty for the server this PC uses now.
    pub name: String,
    pub address: String,
    pub ms: Option<f64>,
    pub current: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Connection {
    pub name: String,
    pub wifi: bool,
    pub gateway: Option<String>,
    pub dns: Vec<String>,
    #[serde(skip)]
    metric: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct NetReport {
    pub connection: Option<Connection>,
    pub router: Option<PingStats>,
    pub internet: PingStats,
    pub dns: Vec<DnsResult>,
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn median(v: &[f64]) -> Option<f64> {
    let mut v = v.to_vec();
    v.sort_by(f64::total_cmp);
    v.get(v.len() / 2).copied()
}

fn stats(samples: &[Option<f64>]) -> PingStats {
    let ok: Vec<f64> = samples.iter().flatten().copied().collect();
    let steps: Vec<f64> = ok.windows(2).map(|w| (w[1] - w[0]).abs()).collect();
    PingStats {
        ms: median(&ok).map(round1),
        jitter: (!steps.is_empty())
            .then(|| round1(steps.iter().sum::<f64>() / steps.len() as f64)),
        loss: if samples.is_empty() {
            100.0
        } else {
            round1((samples.len() - ok.len()) as f64 / samples.len() as f64 * 100.0)
        },
    }
}

fn ping_many(
    to: Ipv4Addr,
    count: usize,
    cancel: &AtomicBool,
    mut tick: impl FnMut(),
) -> Vec<Option<f64>> {
    use ::windows::Win32::Foundation::HANDLE;
    use ::windows::Win32::NetworkManagement::IpHelper::{
        IcmpCloseHandle, IcmpCreateFile, IcmpSendEcho, ICMP_ECHO_REPLY,
    };
    struct Icmp(HANDLE);
    impl Drop for Icmp {
        fn drop(&mut self) {
            let _ = unsafe { IcmpCloseHandle(self.0) };
        }
    }
    let Ok(h) = (unsafe { IcmpCreateFile() }) else {
        return vec![None; count];
    };
    let h = Icmp(h);
    let data = [0x61u8; 32];
    let mut out = Vec::with_capacity(count);
    // u64 storage keeps the reply struct aligned.
    let mut reply = [0u64; 32];
    for _ in 0..count {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let start = Instant::now();
        let n = unsafe {
            IcmpSendEcho(
                h.0,
                u32::from_ne_bytes(to.octets()),
                data.as_ptr().cast(),
                data.len() as u16,
                None,
                reply.as_mut_ptr().cast(),
                std::mem::size_of_val(&reply) as u32,
                TIMEOUT_MS,
            )
        };
        let took = start.elapsed();
        // SAFETY: one reply was written, and the buffer is larger than the struct.
        let ok = n > 0 && unsafe { (*reply.as_ptr().cast::<ICMP_ECHO_REPLY>()).Status } == 0;
        out.push(ok.then_some(took.as_secs_f64() * 1000.0));
        tick();
        std::thread::sleep(PING_GAP.saturating_sub(took));
    }
    out
}

/// A plain DNS question for the IPv4 address of `name`.
fn dns_query(id: u16, name: &str) -> Vec<u8> {
    let mut q = Vec::with_capacity(18 + name.len());
    q.extend(id.to_be_bytes());
    q.extend([1, 0, 0, 1, 0, 0, 0, 0, 0, 0]); // recursion wanted, one question
    for part in name.split('.') {
        q.push(part.len() as u8);
        q.extend(part.as_bytes());
    }
    q.extend([0, 0, 1, 0, 1]); // root, type A, class IN
    q
}

/// An answer to our question, without an error code.
fn is_answer(id: u16, reply: &[u8]) -> bool {
    reply.len() >= 12
        && reply[..2] == id.to_be_bytes()
        && reply[2] & 0x80 != 0
        && reply[3] & 0x0f == 0
}

fn dns_time(server: Ipv4Addr, cancel: &AtomicBool) -> Option<f64> {
    let sock = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    sock.connect(SocketAddrV4::new(server, 53)).ok()?;
    let timeout = Duration::from_millis(u64::from(TIMEOUT_MS));
    let mut times = Vec::new();
    let mut failed = 0;
    let seed = std::process::id() as u16;
    // Two rounds: the first fills the server's cache.
    for (i, name) in NAMES.iter().chain(NAMES.iter()).enumerate() {
        if cancel.load(Ordering::Relaxed) || failed >= 3 {
            break;
        }
        let id = seed.wrapping_add(i as u16 + 1);
        let start = Instant::now();
        if sock.send(&dns_query(id, name)).is_err() {
            failed += 1;
            continue;
        }
        let mut buf = [0u8; 1500];
        loop {
            let left = timeout.saturating_sub(start.elapsed());
            if left.is_zero() || sock.set_read_timeout(Some(left)).is_err() {
                failed += 1;
                break;
            }
            match sock.recv(&mut buf) {
                Ok(n) if is_answer(id, &buf[..n]) => {
                    if i >= NAMES.len() {
                        times.push(start.elapsed().as_secs_f64() * 1000.0);
                    }
                    break;
                }
                Ok(_) => {} // a late answer to an earlier question
                Err(_) => {
                    failed += 1;
                    break;
                }
            }
        }
    }
    median(&times).map(round1)
}

/// The connection Windows sends internet traffic through: lowest metric with a router.
fn connection() -> Option<Connection> {
    use ::windows::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_SKIP_ANYCAST,
        GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
    };
    use ::windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use ::windows::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN, SOCKET_ADDRESS};

    const WIFI: u32 = 71;

    unsafe fn ipv4(a: &SOCKET_ADDRESS) -> Option<Ipv4Addr> {
        if a.lpSockaddr.is_null() || unsafe { (*a.lpSockaddr).sa_family } != AF_INET {
            return None;
        }
        let sin = unsafe { &*a.lpSockaddr.cast::<SOCKADDR_IN>() };
        Some(Ipv4Addr::from(unsafe { sin.sin_addr.S_un.S_addr }.to_ne_bytes()))
    }

    let mut size = 32 * 1024u32;
    let mut buf: Vec<u64>;
    loop {
        buf = vec![0u64; (size as usize).div_ceil(8)];
        let r = unsafe {
            GetAdaptersAddresses(
                u32::from(AF_INET.0),
                GAA_FLAG_INCLUDE_GATEWAYS | GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST,
                None,
                Some(buf.as_mut_ptr().cast()),
                &mut size,
            )
        };
        match r {
            0 => break,
            // ERROR_BUFFER_OVERFLOW: `size` now holds what is needed.
            111 if size < 4 * 1024 * 1024 => {}
            _ => return None,
        }
    }

    let mut best: Option<Connection> = None;
    let mut next = buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    // SAFETY: the list and everything it points to live in `buf`.
    unsafe {
        while let Some(a) = next.as_ref() {
            next = a.Next;
            if a.OperStatus != IfOperStatusUp {
                continue;
            }
            let mut c = Connection {
                name: a.FriendlyName.to_string().unwrap_or_default(),
                wifi: a.IfType == WIFI,
                metric: a.Ipv4Metric,
                ..Default::default()
            };
            let mut g = a.FirstGatewayAddress;
            while let Some(x) = g.as_ref() {
                c.gateway = c.gateway.or_else(|| ipv4(&x.Address).map(|i| i.to_string()));
                g = x.Next;
            }
            let mut d = a.FirstDnsServerAddress;
            while let Some(x) = d.as_ref() {
                c.dns.extend(ipv4(&x.Address).map(|i| i.to_string()));
                d = x.Next;
            }
            if c.gateway.is_some() && best.as_ref().is_none_or(|b| c.metric < b.metric) {
                best = Some(c);
            }
        }
    }
    best
}

/// `on_progress` gets 0..=100.
pub fn run(
    cancel: &Arc<AtomicBool>,
    on_progress: impl Fn(u32) + Sync,
) -> Result<NetReport, ScanError> {
    let check = || {
        if cancel.load(Ordering::Relaxed) {
            Err(ScanError::Cancelled)
        } else {
            Ok(())
        }
    };
    let connection = connection();
    let gateway: Option<Ipv4Addr> = connection
        .as_ref()
        .and_then(|c| c.gateway.as_ref()?.parse().ok());
    // Some networks block one of the two; use the first that answers.
    let target = TARGETS
        .into_iter()
        .find(|t| ping_many(*t, 2, cancel, || {}).iter().any(Option::is_some))
        .unwrap_or(TARGETS[0]);
    check()?;

    let (router, internet) = std::thread::scope(|s| {
        let r = gateway.map(|g| s.spawn(move || stats(&ping_many(g, PINGS, cancel, || {}))));
        let mut done = 0;
        let internet = stats(&ping_many(target, PINGS, cancel, || {
            done += 1;
            on_progress(done * 60 / PINGS as u32);
        }));
        (r.and_then(|h| h.join().ok()), internet)
    });
    check()?;

    let mut servers: Vec<(String, Ipv4Addr, bool)> = connection
        .iter()
        .filter_map(|c| c.dns.first()?.parse().ok())
        .map(|a| {
            let known = DNS.iter().find(|(_, d)| *d == a);
            (known.map_or(String::new(), |(n, _)| (*n).into()), a, true)
        })
        .collect();
    for (name, addr) in DNS {
        if !servers.iter().any(|(_, a, _)| *a == addr) {
            servers.push((name.into(), addr, false));
        }
    }
    let mut dns = Vec::new();
    let n = servers.len() as u32;
    // One after another: together they would slow each other down.
    for (i, (name, addr, current)) in servers.into_iter().enumerate() {
        check()?;
        dns.push(DnsResult {
            name,
            address: addr.to_string(),
            ms: dns_time(addr, cancel),
            current,
        });
        on_progress(60 + (i as u32 + 1) * 40 / n);
    }
    check()?;
    Ok(NetReport {
        connection,
        router,
        internet,
        dns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stats_count_loss_and_jitter() {
        let s = stats(&[Some(10.0), None, Some(14.0), Some(12.0)]);
        assert_eq!(s, PingStats { ms: Some(12.0), jitter: Some(3.0), loss: 25.0 });
        let none = stats(&[None, None]);
        assert_eq!(none, PingStats { ms: None, jitter: None, loss: 100.0 });
        assert_eq!(stats(&[]).loss, 100.0);
    }

    #[test]
    fn dns_question_and_answer() {
        let q = dns_query(0x1234, "ab.org");
        assert_eq!(q[..2], [0x12, 0x34]);
        assert_eq!(q[12..], [2, b'a', b'b', 3, b'o', b'r', b'g', 0, 0, 1, 0, 1]);
        let mut a = q.clone();
        assert!(!is_answer(0x1234, &a)); // our own question
        a[2] = 0x81;
        assert!(is_answer(0x1234, &a));
        assert!(!is_answer(0x1235, &a));
        a[3] = 3; // no such name
        assert!(!is_answer(0x1234, &a));
        assert!(!is_answer(0x1234, &a[..5]));
    }

    #[test]
    #[ignore = "uses the network"]
    fn live_run() {
        let c = Arc::new(AtomicBool::new(false));
        println!("{:#?}", run(&c, |_| {}).unwrap());
    }
}
