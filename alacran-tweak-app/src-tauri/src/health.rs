//! Battery wear, and what crashed in the last 30 days. Read only.

use anyhow::Context;
use serde::Serialize;

use crate::backend::windows::{wide, ComGuard};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Battery {
    /// mWh when the battery was new.
    pub design: i32,
    /// mWh it holds now when full.
    pub full: i32,
}

/// `None` on a PC without a battery, or when the battery does not report its capacity.
pub fn battery() -> Option<Battery> {
    use ::windows::Devices::Power::Battery as Source;
    let _com = ComGuard::new().ok()?;
    let report = Source::AggregateBattery().ok()?.GetReport().ok()?;
    let design = report.DesignCapacityInMilliwattHours().ok()?.Value().ok()?;
    let full = report.FullChargeCapacityInMilliwattHours().ok()?.Value().ok()?;
    (design > 0 && full > 0).then_some(Battery { design, full })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Stop {
    pub at: String,
    /// Blue screen code; 0 when Windows only knows that it was not shut down.
    pub code: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AppCrash {
    pub name: String,
    pub crashes: u32,
    pub hangs: u32,
    pub last: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Crashes {
    pub stops: Vec<Stop>,
    pub apps: Vec<AppCrash>,
}

const LAST_30_DAYS: &str = "TimeCreated[timediff(@SystemTime) <= 2592000000]";
const MAX_EVENTS: usize = 1000;

pub fn crashes() -> anyhow::Result<Crashes> {
    let system = events(
        "System",
        &format!("*[System[Provider[@Name='Microsoft-Windows-Kernel-Power'] and EventID=41 and {LAST_30_DAYS}]]"),
    )?;
    let apps = events(
        "Application",
        &format!("*[System[Provider[@Name='Application Error' or @Name='Application Hang'] and (EventID=1000 or EventID=1002) and {LAST_30_DAYS}]]"),
    )?;
    Ok(Crashes {
        stops: system.iter().filter_map(|x| stop_of(x)).collect(),
        apps: group_apps(&apps),
    })
}

/// Matching events as XML, newest first.
fn events(log: &str, query: &str) -> anyhow::Result<Vec<String>> {
    use ::windows::core::PCWSTR;
    use ::windows::Win32::System::EventLog::{
        EvtClose, EvtNext, EvtQuery, EvtQueryChannelPath, EvtQueryReverseDirection, EvtRender,
        EvtRenderEventXml, EVT_HANDLE,
    };
    struct Handle(EVT_HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            let _ = unsafe { EvtClose(self.0) };
        }
    }

    let (log_w, query_w) = (wide(log), wide(query));
    let set = Handle(
        unsafe {
            EvtQuery(
                None,
                PCWSTR(log_w.as_ptr()),
                PCWSTR(query_w.as_ptr()),
                EvtQueryChannelPath.0 | EvtQueryReverseDirection.0,
            )
        }
        .with_context(|| format!("cannot read the {log} log"))?,
    );
    let mut out = Vec::new();
    while out.len() < MAX_EVENTS {
        let mut next = [0isize; 1];
        let mut got = 0u32;
        // Fails with "no more items" at the end.
        if unsafe { EvtNext(set.0, &mut next, 5000, 0, &mut got) }.is_err() || got == 0 {
            break;
        }
        let event = Handle(EVT_HANDLE(next[0]));
        let mut buf = vec![0u16; 32 * 1024];
        let (mut used, mut props) = (0u32, 0u32);
        let ok = unsafe {
            EvtRender(
                None,
                event.0,
                EvtRenderEventXml.0,
                (buf.len() * 2) as u32,
                Some(buf.as_mut_ptr().cast()),
                &mut used,
                &mut props,
            )
        };
        if ok.is_ok() {
            let end = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
            out.push(String::from_utf16_lossy(&buf[..end]));
        }
    }
    Ok(out)
}

fn between<'a>(xml: &'a str, start: &str, end: &str) -> Option<&'a str> {
    let rest = &xml[xml.find(start)? + start.len()..];
    Some(&rest[..rest.find(end)?])
}

fn time_of(xml: &str) -> Option<String> {
    between(xml, "<TimeCreated SystemTime='", "'").map(str::to_string)
}

fn stop_of(xml: &str) -> Option<Stop> {
    Some(Stop {
        at: time_of(xml)?,
        code: between(xml, "<Data Name='BugcheckCode'>", "<")
            .and_then(|c| c.parse().ok())
            .unwrap_or(0),
    })
}

/// One line per program, the most troubled first. `events` are newest first.
fn group_apps(events: &[String]) -> Vec<AppCrash> {
    let mut out: Vec<AppCrash> = Vec::new();
    for xml in events {
        // The program is the first value of both events; older Windows gives it no name.
        let name = between(xml, "<Data", "</Data>")
            .and_then(|d| d.split_once('>'))
            .map(|(_, v)| v.replace("&apos;", "'").replace("&amp;", "&"))
            .filter(|v| !v.is_empty());
        let (Some(name), Some(at)) = (name, time_of(xml)) else { continue };
        let i = out
            .iter()
            .position(|a| a.name.eq_ignore_ascii_case(&name))
            .unwrap_or_else(|| {
                out.push(AppCrash { name, crashes: 0, hangs: 0, last: at });
                out.len() - 1
            });
        if xml.contains(">1002</EventID>") {
            out[i].hangs += 1;
        } else {
            out[i].crashes += 1;
        }
    }
    out.sort_by_key(|a| std::cmp::Reverse(a.crashes + a.hangs));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(id: u32, day: u32, data: &str) -> String {
        format!("<Event><System><EventID>{id}</EventID><TimeCreated SystemTime='2026-12-{day}T10:00:00Z'/></System><EventData>{data}</EventData></Event>")
    }

    #[test]
    fn groups_programs_and_reads_stop_codes() {
        let apps = group_apps(&[
            event(1000, 20, "<Data Name='AppName'>once.exe</Data>"),
            event(1002, 19, "<Data>Tom &amp; Co.exe</Data><Data>1.0</Data>"),
            event(1000, 18, "<Data Name='AppName'>tom &amp; co.exe</Data>"),
            event(1000, 17, "<Data Name='AppName'></Data>"),
        ]);
        assert_eq!(apps.len(), 2);
        assert_eq!((apps[0].name.as_str(), apps[0].crashes, apps[0].hangs), ("Tom & Co.exe", 1, 1));
        assert_eq!(apps[0].last, "2026-12-19T10:00:00Z");

        let code = |d: &str| stop_of(&event(41, 11, d)).unwrap().code;
        assert_eq!(code("<Data Name='BugcheckCode'>159</Data>"), 0x9F);
        assert_eq!(code("<Data Name='BugcheckCode'>0</Data>"), 0);
        assert_eq!(code(""), 0);
    }

    #[test]
    #[ignore = "reads this PC"]
    fn live_battery_and_crashes() {
        println!("{:?}\n{:#?}", battery(), crashes().unwrap());
    }
}
