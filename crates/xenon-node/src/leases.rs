use chrono::{DateTime, Utc};
use std::collections::{HashMap, HashSet, VecDeque};
use xenon_proto::{Command, CommandResult, CommandType};

/// How many command results are kept for answering re-sent commands.
const REMEMBERED_RESULTS: usize = 1_000;

#[derive(Debug, Clone, PartialEq)]
pub struct CurrentLease {
    /// Kept for the device workers that will act on the lease (phase 2).
    #[allow(dead_code)]
    pub lease_id: Option<String>,
    pub fencing_token: u64,
}

/// What to do with an incoming command.
#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    /// Seen before: answer with the same result, do not run it again.
    Replay(CommandResult),
    /// Re-sent while its first run is still going: answer with that run's result once it ends,
    /// do not run it a second time.
    InProgress,
    /// Refuse with this reason; the Hub sees it as a rejection.
    Refuse(&'static str),
    Run,
}

/// The Node's side of fencing: the newest token per device and the lease each device is under.
/// Every rule a Node must apply to commands lives here, free of I/O so it can be tested.
#[derive(Debug, Default)]
pub struct LeaseBook {
    newest: HashMap<String, u64>,
    current: HashMap<String, CurrentLease>,
    results: HashMap<String, CommandResult>,
    order: VecDeque<String>,
    /// Commands accepted and still running, by id; a result is remembered only when one ends.
    running: HashSet<String>,
    /// Devices whose newest token moved and was not saved (the save failed): their next lease
    /// command saves again even if it changes nothing, so a retried grant is never acknowledged
    /// unpersisted. Any successful save clears it (every token is written).
    unsaved: HashSet<String>,
}

impl LeaseBook {
    pub fn new(newest: impl IntoIterator<Item = (String, u64)>) -> Self {
        LeaseBook {
            newest: newest.into_iter().collect(),
            ..Default::default()
        }
    }

    pub fn newest_tokens(&self) -> impl Iterator<Item = (&String, &u64)> {
        self.newest.iter()
    }

    pub fn check(&self, command: &Command, now: DateTime<Utc>, attached: bool) -> Verdict {
        if let Some(result) = self.results.get(&command.command_id) {
            return Verdict::Replay(result.clone());
        }
        if self.running.contains(&command.command_id) {
            return Verdict::InProgress;
        }
        let token = command.fencing_token();
        let fenced = command.command_type.is_fenced();
        if fenced && token < self.newest.get(&command.device_udid).copied().unwrap_or(0) {
            return Verdict::Refuse("stale_fencing_token");
        }
        match DateTime::parse_from_rfc3339(&command.deadline) {
            Ok(deadline) if deadline.with_timezone(&Utc) < now => {
                return Verdict::Refuse("deadline_passed")
            }
            Ok(_) => {}
            Err(_) => return Verdict::Refuse("invalid_deadline"),
        }
        let needs_device = matches!(
            command.command_type,
            CommandType::LeaseGrant | CommandType::StreamOpen | CommandType::DeviceCleanup
        ) || command.command_type.needs_current_lease();
        // Appium and app commands act only for the lease the device is currently under.
        if command.command_type.needs_current_lease()
            && !self.allows_input(&command.device_udid, token)
        {
            return Verdict::Refuse("lease_not_current");
        }
        if !attached && needs_device {
            return Verdict::Refuse("unknown_device");
        }
        Verdict::Run
    }

    /// Record an accepted command before it runs, so a stale command arriving meanwhile is
    /// already refused. Returns true when the newest token changed and should be persisted.
    pub fn apply(&mut self, command: &Command) -> bool {
        if !command.command_type.is_fenced() {
            return false;
        }
        let token = command.fencing_token();
        let newest = self.newest.entry(command.device_udid.clone()).or_insert(0);
        let changed = token > *newest;
        *newest = (*newest).max(token);
        match command.command_type {
            CommandType::LeaseGrant => {
                let lease_id = command
                    .params
                    .get("lease_id")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                self.current.insert(
                    command.device_udid.clone(),
                    CurrentLease {
                        lease_id,
                        fencing_token: token,
                    },
                );
            }
            CommandType::LeaseEnd => {
                if self
                    .current
                    .get(&command.device_udid)
                    .map(|l| l.fencing_token)
                    == Some(token)
                {
                    self.current.remove(&command.device_udid);
                }
            }
            // Cleanup follows the end of the lease, even one whose lease.end never arrived:
            // nothing from that lease may drive the device any more.
            CommandType::DeviceCleanup => {
                if self
                    .current
                    .get(&command.device_udid)
                    .is_some_and(|l| l.fencing_token <= token)
                {
                    self.current.remove(&command.device_udid);
                }
            }
            CommandType::StreamOpen
            | CommandType::StreamClose
            | CommandType::DeviceLogsOpen
            | CommandType::DeviceLogsClose
            | CommandType::DeviceClipboard
            | CommandType::AutomationStart
            | CommandType::AutomationStop
            | CommandType::AppInstall
            | CommandType::AppUninstall
            | CommandType::AppLaunch
            | CommandType::AppTerminate
            | CommandType::DeviceScreenshot
            | CommandType::DeviceConfigure
            | CommandType::DeviceNetwork
            | CommandType::NetworkCapture
            | CommandType::RecordingStart
            | CommandType::RecordingStop => {}
        }
        changed
    }

    /// [`apply`](Self::apply), then persist the newest tokens through `save` when they changed (or
    /// an earlier save for this device failed), before the command is acknowledged: after a
    /// crash the Node must still refuse commands from the lease this one superseded.
    ///
    /// A failed save refuses (Err) a command that moved the token, and a grant (never
    /// acknowledged unpersisted); its device's current lease is then put back as it was, while
    /// the newest token is kept (moving it back could accept a superseded lease) and saved again
    /// next time. A `lease.end` or `device.cleanup` that moved nothing goes through as it did
    /// before any save was retried: refusing it would keep an ended lease current. One that
    /// moved the token is refused like any other (the Hub then quarantines the device), since
    /// its token could not be stored.
    pub fn apply_persisted(
        &mut self,
        command: &Command,
        save: impl FnOnce(&HashMap<String, u64>) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        let udid = &command.device_udid;
        let before = self.current.get(udid).cloned();
        let changed = self.apply(command);
        let resave = command.command_type.is_fenced() && self.unsaved.contains(udid);
        if !changed && !resave {
            return Ok(());
        }
        match save(&self.newest) {
            Ok(()) => {
                self.unsaved.clear();
                Ok(())
            }
            Err(e) if changed || command.command_type == CommandType::LeaseGrant => {
                self.unsaved.insert(udid.clone());
                match before {
                    Some(lease) => self.current.insert(udid.clone(), lease),
                    None => self.current.remove(udid),
                };
                Err(e)
            }
            Err(e) => {
                tracing::warn!(device = %udid, error = %e, "could not persist fencing state; saving again later");
                Ok(())
            }
        }
    }

    /// Mark an accepted command as running until its result is remembered or [`finish`] is
    /// called, so a copy re-sent meanwhile is not run a second time.
    ///
    /// [`finish`]: Self::finish
    pub fn begin(&mut self, command_id: &str) {
        self.running.insert(command_id.to_string());
    }

    /// The run of `command_id` ended (with or without a result).
    pub fn finish(&mut self, command_id: &str) {
        self.running.remove(command_id);
    }

    /// Whether `command_id` is still running.
    pub fn is_running(&self, command_id: &str) -> bool {
        self.running.contains(command_id)
    }

    /// The remembered result of `command_id`, if it ran.
    pub fn result_of(&self, command_id: &str) -> Option<CommandResult> {
        self.results.get(command_id).cloned()
    }

    /// Input may drive the device only under the lease it is currently granted to.
    pub fn allows_input(&self, udid: &str, token: u64) -> bool {
        let newest = self.newest.get(udid).copied().unwrap_or(0);
        token >= newest && self.current.get(udid).map(|l| l.fencing_token) == Some(token)
    }

    pub fn remember(&mut self, result: CommandResult) {
        self.running.remove(&result.command_id);
        if self
            .results
            .insert(result.command_id.clone(), result.clone())
            .is_none()
        {
            self.order.push_back(result.command_id);
            while self.order.len() > REMEMBERED_RESULTS {
                if let Some(oldest) = self.order.pop_front() {
                    self.results.remove(&oldest);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Map};

    fn command(id: &str, kind: CommandType, token: u64, deadline: &str) -> Command {
        let mut params = Map::new();
        params.insert("lease_id".into(), json!(format!("lease-{token}")));
        Command {
            command_id: id.into(),
            command_type: kind,
            device_udid: "pixel".into(),
            fencing_token: token.to_string(),
            deadline: deadline.into(),
            params,
        }
    }

    const LATER: &str = "2999-01-01T00:00:00.000Z";

    #[test]
    fn refuses_a_token_older_than_the_newest_seen() {
        let mut book = LeaseBook::default();
        let grant = command("c1", CommandType::LeaseGrant, 10, LATER);
        assert_eq!(book.check(&grant, Utc::now(), true), Verdict::Run);
        assert!(book.apply(&grant));
        let stale = command("c2", CommandType::LeaseGrant, 9, LATER);
        assert_eq!(
            book.check(&stale, Utc::now(), true),
            Verdict::Refuse("stale_fencing_token")
        );
        // The same token again (a retry of the same lease) is allowed.
        let same = command("c3", CommandType::LeaseEnd, 10, LATER);
        assert_eq!(book.check(&same, Utc::now(), true), Verdict::Run);
    }

    #[test]
    fn replays_a_repeated_command_id_instead_of_running_it() {
        let mut book = LeaseBook::default();
        let grant = command("c1", CommandType::LeaseGrant, 10, LATER);
        book.apply(&grant);
        let result = CommandResult::ok("c1", Map::new());
        book.remember(result.clone());
        assert_eq!(
            book.check(&grant, Utc::now(), true),
            Verdict::Replay(result)
        );
    }

    #[test]
    fn refuses_past_deadlines_bad_deadlines_and_unknown_devices() {
        let book = LeaseBook::default();
        let late = command("c1", CommandType::LeaseGrant, 1, "2000-01-01T00:00:00Z");
        assert_eq!(
            book.check(&late, Utc::now(), true),
            Verdict::Refuse("deadline_passed")
        );
        let bad = command("c2", CommandType::LeaseGrant, 1, "tomorrow");
        assert_eq!(
            book.check(&bad, Utc::now(), true),
            Verdict::Refuse("invalid_deadline")
        );
        let missing = command("c3", CommandType::LeaseGrant, 1, LATER);
        assert_eq!(
            book.check(&missing, Utc::now(), false),
            Verdict::Refuse("unknown_device")
        );
        // Ending a lease on a device that went away is still allowed.
        let end = command("c4", CommandType::LeaseEnd, 1, LATER);
        assert_eq!(book.check(&end, Utc::now(), false), Verdict::Run);
    }

    #[test]
    fn tracks_the_current_lease_and_ends_only_the_matching_one() {
        let mut book = LeaseBook::default();
        book.apply(&command("g1", CommandType::LeaseGrant, 5, LATER));
        book.apply(&command("g2", CommandType::LeaseGrant, 6, LATER));
        book.apply(&command("e1", CommandType::LeaseEnd, 5, LATER));
        assert_eq!(book.current.get("pixel").map(|l| l.fencing_token), Some(6));
        book.apply(&command("e2", CommandType::LeaseEnd, 6, LATER));
        assert!(!book.current.contains_key("pixel"));
    }

    #[test]
    fn starts_from_persisted_tokens() {
        let book = LeaseBook::new([("pixel".to_string(), 50)]);
        let old = command("c1", CommandType::LeaseGrant, 49, LATER);
        assert_eq!(
            book.check(&old, Utc::now(), true),
            Verdict::Refuse("stale_fencing_token")
        );
    }

    #[test]
    fn stream_commands_are_not_fenced_and_do_not_move_the_token() {
        let mut book = LeaseBook::default();
        book.apply(&command("g1", CommandType::LeaseGrant, 10, LATER));
        let open = command("s1", CommandType::StreamOpen, 0, LATER);
        assert_eq!(book.check(&open, Utc::now(), true), Verdict::Run);
        assert!(!book.apply(&open));
        assert_eq!(book.newest.get("pixel"), Some(&10));
        assert_eq!(
            book.check(&open, Utc::now(), false),
            Verdict::Refuse("unknown_device")
        );
        assert!(book.allows_input("pixel", 10));
        assert!(!book.allows_input("pixel", 0));
    }

    #[test]
    fn automation_starts_only_under_the_current_lease() {
        let mut book = LeaseBook::default();
        let start = |token| command("a1", CommandType::AutomationStart, token, LATER);
        assert_eq!(
            book.check(&start(5), Utc::now(), true),
            Verdict::Refuse("lease_not_current")
        );
        book.apply(&command("g1", CommandType::LeaseGrant, 5, LATER));
        assert_eq!(book.check(&start(5), Utc::now(), true), Verdict::Run);
        assert!(
            !book.apply(&start(5)),
            "starting Appium does not move the token"
        );
        assert_eq!(
            book.check(&start(5), Utc::now(), false),
            Verdict::Refuse("unknown_device")
        );
        book.apply(&command("g2", CommandType::LeaseGrant, 6, LATER));
        assert_eq!(
            book.check(&start(5), Utc::now(), true),
            Verdict::Refuse("lease_not_current")
        );
    }

    #[test]
    fn app_and_screenshot_commands_run_only_under_the_current_lease_and_never_move_the_token() {
        let mut book = LeaseBook::default();
        book.apply(&command("g1", CommandType::LeaseGrant, 5, LATER));
        for kind in [
            CommandType::AppInstall,
            CommandType::AppUninstall,
            CommandType::AppLaunch,
            CommandType::AppTerminate,
            CommandType::DeviceScreenshot,
        ] {
            let app = |id: &str, token| command(id, kind, token, LATER);
            assert_eq!(book.check(&app("x5", 5), Utc::now(), true), Verdict::Run);
            assert!(
                !book.apply(&app("x5", 5)),
                "{kind:?} does not move the token"
            );
            // A newer token than the lease's is no lease at all.
            assert_eq!(
                book.check(&app("x9", 9), Utc::now(), true),
                Verdict::Refuse("lease_not_current")
            );
            assert_eq!(
                book.check(&app("x5", 5), Utc::now(), false),
                Verdict::Refuse("unknown_device")
            );
        }
        book.apply(&command("c1", CommandType::DeviceCleanup, 5, LATER));
        assert_eq!(
            book.check(
                &command("i1", CommandType::AppInstall, 5, LATER),
                Utc::now(),
                true
            ),
            Verdict::Refuse("lease_not_current")
        );
    }

    #[test]
    fn cleanup_is_fenced_and_ends_the_lease_it_follows() {
        let mut book = LeaseBook::default();
        book.apply(&command("g1", CommandType::LeaseGrant, 5, LATER));
        assert!(book.allows_input("pixel", 5));
        let stale = command("c0", CommandType::DeviceCleanup, 4, LATER);
        assert_eq!(
            book.check(&stale, Utc::now(), true),
            Verdict::Refuse("stale_fencing_token")
        );
        let cleanup = command("c1", CommandType::DeviceCleanup, 5, LATER);
        assert_eq!(
            book.check(&cleanup, Utc::now(), false),
            Verdict::Refuse("unknown_device")
        );
        assert_eq!(book.check(&cleanup, Utc::now(), true), Verdict::Run);
        book.apply(&cleanup);
        assert!(
            !book.allows_input("pixel", 5),
            "no input under a cleaned-up lease, even without lease.end"
        );
        assert_eq!(
            book.check(
                &command("a1", CommandType::AutomationStart, 5, LATER),
                Utc::now(),
                true
            ),
            Verdict::Refuse("lease_not_current")
        );
    }

    #[test]
    fn a_grant_whose_tokens_could_not_be_saved_leaves_no_current_lease() {
        let mut book = LeaseBook::default();
        let grant = command("g1", CommandType::LeaseGrant, 5, LATER);
        assert!(book
            .apply_persisted(&grant, |_| Err(anyhow::anyhow!("disk full")))
            .is_err());
        // The grant was refused (node_storage_error): nothing of its lease may run.
        assert!(!book.allows_input("pixel", 5));
        assert_eq!(
            book.check(
                &command("a1", CommandType::AutomationStart, 5, LATER),
                Utc::now(),
                true
            ),
            Verdict::Refuse("lease_not_current")
        );
        // The newest token never moves back: an older lease stays refused.
        assert_eq!(
            book.check(
                &command("g0", CommandType::LeaseGrant, 4, LATER),
                Utc::now(),
                true
            ),
            Verdict::Refuse("stale_fencing_token")
        );
        // The Hub's retry of the same grant changes no token, but is saved before it is
        // acknowledged, since the first save failed.
        let mut saved = None;
        book.apply_persisted(&grant, |tokens| {
            saved = tokens.get("pixel").copied();
            Ok(())
        })
        .unwrap();
        assert_eq!(saved, Some(5));
        assert!(book.allows_input("pixel", 5));
        // Saved now: a command that changes nothing is not saved again.
        book.apply_persisted(
            &command("a2", CommandType::AutomationStart, 5, LATER),
            |_| panic!("saved again"),
        )
        .unwrap();
    }

    #[test]
    fn a_refused_cleanup_or_newer_grant_leaves_the_current_lease_as_it_was() {
        let mut book = LeaseBook::default();
        book.apply_persisted(
            &command("g1", CommandType::LeaseGrant, 5, LATER),
            |_| Ok(()),
        )
        .unwrap();
        let fail = |_: &HashMap<String, u64>| Err(anyhow::anyhow!("disk full"));
        assert!(book
            .apply_persisted(&command("c1", CommandType::DeviceCleanup, 6, LATER), fail)
            .is_err());
        assert_eq!(book.current.get("pixel").map(|l| l.fencing_token), Some(5));
        assert!(book
            .apply_persisted(&command("g2", CommandType::LeaseGrant, 7, LATER), fail)
            .is_err());
        assert_eq!(book.current.get("pixel").map(|l| l.fencing_token), Some(5));
        assert_eq!(book.newest.get("pixel"), Some(&7));
    }

    #[test]
    fn a_lease_end_or_cleanup_still_ends_its_lease_while_saves_fail() {
        let on = |id: &str, kind, udid: &str, token| Command {
            device_udid: udid.into(),
            ..command(id, kind, token, LATER)
        };
        let fail = |_: &HashMap<String, u64>| Err(anyhow::anyhow!("disk full"));
        let mut book = LeaseBook::default();
        book.apply_persisted(&on("g1", CommandType::LeaseGrant, "a", 5), |_| Ok(()))
            .unwrap();
        book.apply_persisted(&on("g2", CommandType::LeaseGrant, "b", 3), |_| Ok(()))
            .unwrap();
        // A grant on b fails to save; the disk stays broken.
        assert!(book
            .apply_persisted(&on("g3", CommandType::LeaseGrant, "b", 4), fail)
            .is_err());
        // Ending a's lease and cleaning b (tokens unchanged) still end their leases.
        book.apply_persisted(&on("e1", CommandType::LeaseEnd, "a", 5), fail)
            .unwrap();
        assert!(!book.allows_input("a", 5));
        book.apply_persisted(&on("c1", CommandType::DeviceCleanup, "b", 4), fail)
            .unwrap();
        assert!(!book.current.contains_key("b"));
        // A retried grant on b is still refused while its token is unsaved.
        assert!(book
            .apply_persisted(&on("g3", CommandType::LeaseGrant, "b", 4), fail)
            .is_err());
        assert!(!book.allows_input("b", 4));
    }

    #[test]
    fn a_command_re_sent_while_it_runs_is_not_run_again() {
        let mut book = LeaseBook::default();
        let cleanup = command("cleanup:1", CommandType::DeviceCleanup, 5, LATER);
        assert_eq!(book.check(&cleanup, Utc::now(), true), Verdict::Run);
        book.begin(&cleanup.command_id);
        assert_eq!(book.check(&cleanup, Utc::now(), true), Verdict::InProgress);
        let result = CommandResult::ok("cleanup:1", Map::new());
        book.remember(result.clone());
        assert!(!book.is_running("cleanup:1"));
        assert_eq!(
            book.check(&cleanup, Utc::now(), true),
            Verdict::Replay(result)
        );
        // A run that ended with no result (a panic) can be sent again.
        let other = command("x", CommandType::DeviceCleanup, 5, LATER);
        book.begin("x");
        book.finish("x");
        assert_eq!(book.check(&other, Utc::now(), true), Verdict::Run);
    }

    #[test]
    fn forgets_the_oldest_results_beyond_its_limit() {
        let mut book = LeaseBook::default();
        for i in 0..(REMEMBERED_RESULTS + 5) {
            book.remember(CommandResult::ok(&format!("c{i}"), Map::new()));
        }
        assert_eq!(book.results.len(), REMEMBERED_RESULTS);
        assert!(!book.results.contains_key("c0"));
        assert!(book
            .results
            .contains_key(&format!("c{}", REMEMBERED_RESULTS + 4)));
    }
}
