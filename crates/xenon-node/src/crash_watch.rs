//! Crash and ANR recognition in a live Android logcat (docs/spec: XEN-137, ADR-0058).
//!
//! A pure line scanner: it is fed whole lines of `adb logcat -v threadtime -v year -v UTC` and
//! answers the detections that finished. It holds at most one open detection; logcat interleaves
//! processes, so lines of other processes are skipped without ending it. A detection is
//! finished at `MAX_LINES` lines or `MAX_SUMMARY` bytes, `IDLE_MS` after its last line, when a new
//! one starts and at the end of the capture. Nothing from a line is ever logged here.

use chrono::{DateTime, NaiveDateTime};
use xenon_proto::CrashKind;

/// Message lines kept in one summary.
pub const MAX_LINES: usize = 60;
/// Bytes kept in one summary, cut at a whole line.
pub const MAX_SUMMARY: usize = 8192;
/// A detection with no new line this long is finished.
pub const IDLE_MS: u64 = 2000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Detected {
    pub kind: CrashKind,
    /// Empty while unknown (a Java crash names it on its `Process:` line).
    pub process: String,
    pub pid: Option<i64>,
    /// Epoch ms, UTC: the first line's own timestamp, else the Node's clock.
    pub at: u64,
    /// The message texts of the detection's lines, newline-joined, without logcat prefixes.
    pub summary: String,
}

struct Open {
    kind: CrashKind,
    process: String,
    pid: Option<i64>,
    at: u64,
    /// Pid and tag of the first line: later lines of the same pair continue it.
    log_pid: i64,
    tag: String,
    native: bool,
    lines: Vec<String>,
    bytes: usize,
    last_ms: u64,
}

pub struct CrashScanner {
    now: Box<dyn Fn() -> u64 + Send>,
    open: Option<Open>,
}

struct Record<'a> {
    at: Option<u64>,
    pid: i64,
    tag: &'a str,
    message: &'a str,
}

fn token<'a>(rest: &mut &'a str) -> &'a str {
    let trimmed = rest.trim_start();
    let end = trimmed.find(char::is_whitespace).unwrap_or(trimmed.len());
    let (head, tail) = trimmed.split_at(end);
    *rest = tail;
    head
}

fn is_zone(token: &str) -> bool {
    token.len() == 5
        && token.starts_with(['+', '-'])
        && token[1..].bytes().all(|b| b.is_ascii_digit())
}

/// `2026-12-02 10:15:03.123 +0000  1234  1250 E Tag: message`. A line whose timestamp does not
/// parse but whose other fields do still counts, with no time of its own.
fn parse(line: &str) -> Option<Record<'_>> {
    let mut rest = line;
    let date = token(&mut rest);
    let time = token(&mut rest);
    let mut after_time = rest;
    let maybe_zone = token(&mut after_time);
    let zone = if is_zone(maybe_zone) {
        rest = after_time;
        Some(maybe_zone)
    } else {
        None
    };
    let at = match zone {
        Some(z) => {
            DateTime::parse_from_str(&format!("{date} {time} {z}"), "%Y-%m-%d %H:%M:%S%.f %z")
                .ok()
                .map(|d| d.timestamp_millis())
        }
        None => NaiveDateTime::parse_from_str(&format!("{date} {time}"), "%Y-%m-%d %H:%M:%S%.f")
            .ok()
            .map(|d| d.and_utc().timestamp_millis()),
    }
    .and_then(|ms| u64::try_from(ms).ok());
    let pid: i64 = token(&mut rest).parse().ok()?;
    let _tid: i64 = token(&mut rest).parse().ok()?;
    if !matches!(token(&mut rest), "V" | "D" | "I" | "W" | "E" | "F" | "A") {
        return None;
    }
    let body = rest.strip_prefix(' ').unwrap_or(rest);
    let (tag, message) = match body.find(": ") {
        Some(i) => (&body[..i], &body[i + 2..]),
        None => (body.strip_suffix(':').unwrap_or(body), ""),
    };
    Some(Record {
        at,
        pid,
        tag: tag.trim(),
        message,
    })
}

/// The leading digits of `s`.
fn number(s: &str) -> Option<i64> {
    let end = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    s[..end].parse().ok()
}

fn is_dump_tag(tag: &str) -> bool {
    tag == "DEBUG" || tag.starts_with("crash_dump")
}

/// The name in `pid 1234 (com.example.app)` of a `Fatal signal` line.
fn native_identity(message: &str) -> (String, Option<i64>) {
    let Some(i) = message.rfind("pid ") else {
        return (String::new(), None);
    };
    let tail = &message[i + 4..];
    let pid = number(tail);
    let process = tail
        .split_once('(')
        .and_then(|(_, r)| r.split_once(')'))
        .map(|(name, _)| name.to_string())
        .unwrap_or_default();
    (process, pid)
}

impl CrashScanner {
    pub fn new(now: impl Fn() -> u64 + Send + 'static) -> Self {
        CrashScanner {
            now: Box::new(now),
            open: None,
        }
    }

    pub fn line(&mut self, line: &str) -> Vec<Detected> {
        let Some(record) = parse(line.trim_end_matches(['\r', '\n'])) else {
            return Vec::new();
        };
        let now = (self.now)();
        let mut done = Vec::new();
        if let Some(start) = self.start(&record, now) {
            done.extend(self.open.take().map(finish_open));
            self.open = Some(start);
            return done;
        }
        let Some(open) = self.open.as_mut() else {
            return done;
        };
        let continues = (record.pid == open.log_pid && record.tag == open.tag)
            || (open.native && is_dump_tag(record.tag));
        if !continues {
            return done;
        }
        open.learn(record.message);
        open.last_ms = now;
        if !open.add(record.message) {
            done.extend(self.open.take().map(finish_open));
        }
        done
    }

    /// Finish a detection that has been idle for `IDLE_MS`.
    pub fn tick(&mut self, now_ms: u64) -> Vec<Detected> {
        match &self.open {
            Some(open) if now_ms.saturating_sub(open.last_ms) >= IDLE_MS => {
                self.open.take().map(finish_open).into_iter().collect()
            }
            _ => Vec::new(),
        }
    }

    pub fn finish(mut self) -> Vec<Detected> {
        self.open.take().map(finish_open).into_iter().collect()
    }

    fn start(&self, r: &Record<'_>, now: u64) -> Option<Open> {
        let at = r.at.unwrap_or(now);
        let mut open = Open {
            kind: CrashKind::Crash,
            process: String::new(),
            pid: Some(r.pid),
            at,
            log_pid: r.pid,
            tag: r.tag.to_string(),
            native: false,
            lines: Vec::new(),
            bytes: 0,
            last_ms: now,
        };
        match r.tag {
            "AndroidRuntime" if r.message.starts_with("FATAL EXCEPTION") => {}
            "libc" if r.message.starts_with("Fatal signal ") => {
                open.native = true;
                let (process, pid) = native_identity(r.message);
                open.process = process;
                open.pid = pid.or(open.pid);
            }
            "ActivityManager" if r.message.starts_with("ANR in ") => {
                open.kind = CrashKind::Anr;
                // The log line's pid is system_server's; the ANR's own comes on `PID:`.
                open.pid = None;
                open.process = r.message["ANR in ".len()..]
                    .split([' ', '('])
                    .next()
                    .unwrap_or("")
                    .to_string();
            }
            _ => return None,
        }
        open.add(r.message);
        Some(open)
    }
}

impl Open {
    /// Pick up what later lines say about the process and pid.
    fn learn(&mut self, message: &str) {
        match self.kind {
            CrashKind::Anr => {
                if let Some(rest) = message.strip_prefix("PID: ") {
                    if let Some(pid) = number(rest) {
                        self.pid = Some(pid);
                    }
                }
            }
            CrashKind::Crash if self.native => {
                // `pid: 1234, tid: 1250, name: RenderThread  >>> com.example.app <<<`. This is the
                // full command line, so it replaces the `Fatal signal` line's name, which is
                // /proc/self/comm: at most 15 characters, the tail of a long package name.
                let Some((head, rest)) = message.split_once(">>> ") else {
                    return;
                };
                let Some((name, _)) = rest.split_once(" <<<") else {
                    return;
                };
                let pid = head.trim_start().strip_prefix("pid: ").and_then(number);
                if let (Some(dump), Some(known)) = (pid, self.pid) {
                    if dump != known {
                        return;
                    }
                }
                if !name.is_empty() {
                    self.process = name.to_string();
                }
                if self.pid.is_none() {
                    self.pid = pid;
                }
            }
            CrashKind::Crash => {
                if let Some(rest) = message.strip_prefix("Process: ") {
                    let (name, pid) = match rest.split_once(", PID: ") {
                        Some((name, pid)) => (name, number(pid)),
                        None => (rest, None),
                    };
                    self.process = name.trim().to_string();
                    if pid.is_some() {
                        self.pid = pid;
                    }
                }
            }
        }
    }

    /// Keep a line; false when the detection is now full and must finish.
    fn add(&mut self, message: &str) -> bool {
        let separator = usize::from(!self.lines.is_empty());
        if self.bytes + separator + message.len() > MAX_SUMMARY {
            if self.lines.is_empty() {
                let mut end = MAX_SUMMARY;
                while !message.is_char_boundary(end) {
                    end -= 1;
                }
                self.lines.push(message[..end].to_string());
                self.bytes = end;
            }
            return false;
        }
        self.bytes += separator + message.len();
        self.lines.push(message.to_string());
        self.lines.len() < MAX_LINES
    }
}

/// `text` within `max` bytes: whole lines, or, when even the first line is longer, that line cut
/// at a character.
pub fn cut_at_line(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    // A newline is always a character boundary, wherever `max` falls.
    match text.as_bytes()[..=max].iter().rposition(|b| *b == b'\n') {
        Some(end) => text[..end].to_string(),
        None => {
            let mut end = max;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            text[..end].to_string()
        }
    }
}

fn finish_open(open: Open) -> Detected {
    Detected {
        kind: open.kind,
        process: open.process,
        pid: open.pid,
        at: open.at,
        summary: open.lines.join("\n"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    const T: &str = "2026-12-02 10:15:03.123 +0000";
    // 2026-12-02T10:15:03.123Z
    const AT: u64 = 1_796_206_503_123;

    fn lg(pid: u32, level: &str, tag: &str, msg: &str) -> String {
        format!("{T} {pid:5} {pid:5} {level} {tag:<8}: {msg}")
    }

    fn scanner() -> (CrashScanner, Arc<AtomicU64>) {
        let clock = Arc::new(AtomicU64::new(5_000));
        let c = clock.clone();
        (CrashScanner::new(move || c.load(Ordering::SeqCst)), clock)
    }

    fn feed(s: &mut CrashScanner, lines: &[String]) -> Vec<Detected> {
        lines.iter().flat_map(|l| s.line(l)).collect()
    }

    fn java_crash() -> Vec<String> {
        vec![
            lg(1234, "E", "AndroidRuntime", "FATAL EXCEPTION: main"),
            lg(
                1234,
                "E",
                "AndroidRuntime",
                "Process: com.example.app, PID: 1234",
            ),
            lg(
                1234,
                "E",
                "AndroidRuntime",
                "java.lang.IllegalStateException: boom",
            ),
            lg(
                1234,
                "E",
                "AndroidRuntime",
                "\tat com.example.app.Main.onCreate(Main.java:10)",
            ),
        ]
    }

    #[test]
    fn a_java_crash_names_process_pid_time_and_stack() {
        let (mut s, _) = scanner();
        assert!(feed(&mut s, &java_crash()).is_empty());
        let found = s.finish();
        assert_eq!(found.len(), 1);
        let d = &found[0];
        assert_eq!(d.kind, CrashKind::Crash);
        assert_eq!(d.process, "com.example.app");
        assert_eq!(d.pid, Some(1234));
        assert_eq!(d.at, AT);
        assert!(d
            .summary
            .starts_with("FATAL EXCEPTION: main\nProcess: com.example.app"));
        assert!(d
            .summary
            .contains("\n\tat com.example.app.Main.onCreate(Main.java:10)"));
        assert!(!d.summary.contains("AndroidRuntime"));
    }

    #[test]
    fn a_native_crash_is_continued_by_debug_lines_of_any_pid() {
        let (mut s, _) = scanner();
        let lines = vec![
            lg(
                1234,
                "F",
                "libc",
                "Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0 in tid 1250 (RenderThread), pid 1234 (com.example.app)",
            ),
            lg(1301, "I", "crash_dump64", "obtaining output fd from tombstoned"),
            lg(1301, "F", "DEBUG", "*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***"),
            lg(1301, "F", "DEBUG", "pid: 1234, tid: 1250, name: RenderThread  >>> com.example.app <<<"),
            lg(1301, "F", "DEBUG", "backtrace:"),
            lg(1301, "F", "DEBUG", "      #00 pc 0000000000012345  /system/lib64/libc.so (abort+164)"),
        ];
        assert!(feed(&mut s, &lines).is_empty());
        let found = s.finish();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, CrashKind::Crash);
        assert_eq!(found[0].process, "com.example.app");
        assert_eq!(found[0].pid, Some(1234));
        assert!(found[0].summary.starts_with("Fatal signal 11 (SIGSEGV)"));
        assert!(found[0].summary.contains("\nbacktrace:\n"));
        assert_eq!(found[0].summary.lines().count(), 6);
    }

    #[test]
    fn a_native_crash_without_a_pid_name_takes_the_process_from_debug() {
        let (mut s, _) = scanner();
        let lines = vec![
            lg(
                77,
                "F",
                "libc",
                "Fatal signal 6 (SIGABRT), code -1 in tid 77 (main)",
            ),
            lg(
                90,
                "F",
                "DEBUG",
                "pid: 77, tid: 77, name: main  >>> com.example <<<",
            ),
        ];
        feed(&mut s, &lines);
        let d = s.finish().remove(0);
        assert_eq!(d.process, "com.example");
        assert_eq!(d.pid, Some(77));
    }

    #[test]
    fn a_native_crash_takes_the_full_name_from_debug_over_the_truncated_comm() {
        let (mut s, _) = scanner();
        let lines = vec![
            lg(
                4321,
                "F",
                "libc",
                "Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0 in tid 4321 (xample.shopping), pid 4321 (xample.shopping)",
            ),
            lg(4400, "F", "DEBUG", "*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***"),
            lg(4400, "F", "DEBUG", "pid: 4321, tid: 4321, name: xample.shopping  >>> com.example.shopping <<<"),
            lg(4400, "F", "DEBUG", "backtrace:"),
        ];
        feed(&mut s, &lines);
        let d = s.finish().remove(0);
        assert_eq!(d.process, "com.example.shopping");
        assert_eq!(d.pid, Some(4321));
    }

    #[test]
    fn a_debug_header_of_another_pid_does_not_rename_the_crash() {
        let (mut s, _) = scanner();
        let lines = vec![
            lg(
                4321,
                "F",
                "libc",
                "Fatal signal 6 (SIGABRT), code -1 in tid 4321 (xample.shopping), pid 4321 (xample.shopping)",
            ),
            lg(4400, "F", "DEBUG", "pid: 999, tid: 999, name: other  >>> com.other.process <<<"),
        ];
        feed(&mut s, &lines);
        let d = s.finish().remove(0);
        assert_eq!(d.process, "xample.shopping");
        assert_eq!(d.pid, Some(4321));
    }

    #[test]
    fn an_anr_takes_its_pid_from_the_pid_line() {
        let (mut s, _) = scanner();
        let lines = vec![
            lg(
                900,
                "E",
                "ActivityManager",
                "ANR in com.example (com.example/.MainActivity)",
            ),
            lg(900, "E", "ActivityManager", "PID: 1234"),
            lg(
                900,
                "E",
                "ActivityManager",
                "Reason: Input dispatching timed out (Waiting to send non-key event)",
            ),
            lg(900, "E", "ActivityManager", "Load: 8.0 / 7.5 / 7.1"),
        ];
        feed(&mut s, &lines);
        let d = s.finish().remove(0);
        assert_eq!(d.kind, CrashKind::Anr);
        assert_eq!(d.process, "com.example");
        assert_eq!(d.pid, Some(1234));
        assert_eq!(d.at, AT);
        assert!(d.summary.starts_with(
            "ANR in com.example (com.example/.MainActivity)\nPID: 1234\nReason: Input"
        ));
    }

    #[test]
    fn an_anr_without_a_component_still_names_the_process() {
        let (mut s, _) = scanner();
        s.line(&lg(900, "E", "ActivityManager", "ANR in com.example"));
        let d = s.finish().remove(0);
        assert_eq!(d.process, "com.example");
        assert_eq!(d.pid, None);
    }

    #[test]
    fn lines_of_other_processes_do_not_end_a_detection() {
        let (mut s, _) = scanner();
        let mut lines = java_crash();
        lines.insert(2, lg(555, "I", "SomeTag", "unrelated chatter"));
        lines.insert(3, lg(1234, "D", "OtherTag", "same pid other tag"));
        lines.push(lg(555, "I", "SomeTag", "more chatter"));
        assert!(feed(&mut s, &lines).is_empty());
        let d = s.finish().remove(0);
        assert_eq!(d.summary.lines().count(), 4);
        assert!(!d.summary.contains("chatter"));
    }

    #[test]
    fn a_new_start_line_finishes_the_previous_detection() {
        let (mut s, _) = scanner();
        let mut lines = java_crash();
        lines.push(lg(2000, "E", "AndroidRuntime", "FATAL EXCEPTION: pool-1"));
        lines.push(lg(
            2000,
            "E",
            "AndroidRuntime",
            "Process: com.other, PID: 2000",
        ));
        let done = feed(&mut s, &lines);
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].process, "com.example.app");
        let rest = s.finish();
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].process, "com.other");
        assert_eq!(rest[0].pid, Some(2000));
    }

    #[test]
    fn the_process_is_unknown_until_the_process_line() {
        let (mut s, _) = scanner();
        s.line(&lg(1234, "E", "AndroidRuntime", "FATAL EXCEPTION: main"));
        let d = s.finish().remove(0);
        assert_eq!(d.process, "");
        assert_eq!(d.pid, Some(1234));
    }

    #[test]
    fn tick_finishes_a_detection_idle_for_two_seconds() {
        let (mut s, clock) = scanner();
        feed(&mut s, &java_crash());
        assert!(s.tick(5_000 + IDLE_MS - 1).is_empty());
        clock.store(6_000, Ordering::SeqCst);
        s.line(&lg(1234, "E", "AndroidRuntime", "\tat more"));
        assert!(s.tick(6_000 + IDLE_MS - 1).is_empty());
        let done = s.tick(6_000 + IDLE_MS);
        assert_eq!(done.len(), 1);
        assert!(done[0].summary.ends_with("\tat more"));
        assert!(s.tick(100_000).is_empty());
        assert!(s.finish().is_empty());
    }

    #[test]
    fn the_sixty_first_line_is_cut() {
        let (mut s, _) = scanner();
        s.line(&lg(1234, "E", "AndroidRuntime", "FATAL EXCEPTION: main"));
        let mut done = Vec::new();
        for i in 1..70 {
            done.extend(s.line(&lg(1234, "E", "AndroidRuntime", &format!("\tat frame{i}"))));
        }
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].summary.lines().count(), MAX_LINES);
        assert!(done[0].summary.ends_with("\tat frame59"));
        assert!(s.finish().is_empty());
    }

    #[test]
    fn the_summary_is_cut_at_a_whole_line_before_8193_bytes() {
        let (mut s, _) = scanner();
        s.line(&lg(1234, "E", "AndroidRuntime", "FATAL EXCEPTION: main"));
        let long = "x".repeat(1000);
        let mut done = Vec::new();
        for _ in 0..20 {
            done.extend(s.line(&lg(1234, "E", "AndroidRuntime", &long)));
        }
        assert_eq!(done.len(), 1);
        assert!(done[0].summary.len() <= MAX_SUMMARY);
        // 21 bytes + 8 lines of 1000 + 8 separators fit; a ninth would pass 8192.
        assert_eq!(done[0].summary.lines().count(), 1 + 8);
        assert!(done[0].summary.lines().skip(1).all(|l| l == long));
    }

    #[test]
    fn exactly_8192_bytes_fit_and_one_more_does_not() {
        let (mut s, _) = scanner();
        s.line(&lg(1, "E", "AndroidRuntime", "FATAL EXCEPTION: main"));
        let first = MAX_SUMMARY - "FATAL EXCEPTION: main".len() - 1;
        let done = s.line(&lg(1, "E", "AndroidRuntime", &"y".repeat(first)));
        assert!(done.is_empty());
        let done = s.line(&lg(1, "E", "AndroidRuntime", "z"));
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].summary.len(), MAX_SUMMARY);
    }

    #[test]
    fn one_enormous_line_is_cut_on_a_character_boundary() {
        let (mut s, _) = scanner();
        s.line(&lg(
            1,
            "E",
            "AndroidRuntime",
            &format!("FATAL EXCEPTION: {}", "é".repeat(9000)),
        ));
        let d = s.finish().remove(0);
        assert!(d.summary.len() <= MAX_SUMMARY);
        assert!(d.summary.ends_with('é'));
    }

    #[test]
    fn a_line_without_a_parseable_timestamp_uses_the_clock() {
        let (mut s, _) = scanner();
        s.line("xxxx-12-02 10:15:03.123 +0000  1234  1234 E AndroidRuntime: FATAL EXCEPTION: main");
        assert_eq!(s.finish().remove(0).at, 5_000);
    }

    #[test]
    fn a_line_without_a_zone_is_read_as_utc() {
        let (mut s, _) = scanner();
        s.line("2026-12-02 10:15:03.123  1234  1234 E AndroidRuntime: FATAL EXCEPTION: main");
        assert_eq!(s.finish().remove(0).at, AT);
    }

    #[test]
    fn garbage_is_ignored_and_never_panics() {
        let (mut s, _) = scanner();
        for l in [
            "",
            "   ",
            "--------- beginning of crash",
            "FATAL EXCEPTION: main",
            "2026-12-02 10:15:03.123 +0000",
            "2026-12-02 10:15:03.123 +0000  abc  def E AndroidRuntime: FATAL EXCEPTION",
            "2026-12-02 10:15:03.123 +0000  1  1 Q AndroidRuntime: FATAL EXCEPTION",
            "é\u{0}\u{1}ñ ::: ",
        ] {
            assert!(s.line(l).is_empty());
        }
        assert!(s.finish().is_empty());
    }

    #[test]
    fn a_trailing_carriage_return_is_ignored() {
        let (mut s, _) = scanner();
        s.line(&format!(
            "{}\r",
            lg(1234, "E", "AndroidRuntime", "FATAL EXCEPTION: main")
        ));
        assert_eq!(s.finish().remove(0).summary, "FATAL EXCEPTION: main");
    }
}
