use super::*;

/// Android 10's VPN agent line (SM-G965F, M0), addresses removed.
const A10_VPN: &str = "  NetworkAgentInfo{ ni{[type: VPN[], state: CONNECTED/CONNECTED, reason: agentConnect, extra: (none), failover: false, available: true, roaming: false]}  network{688}  nethandle{2958343196685}  lp{{InterfaceName: tun0 LinkAddresses: [ ] DnsAddresses: [ ] Domains:  MTU: 0 Routes: [ ]}}  nc{[ Transports: WIFI|VPN Capabilities: INTERNET&NOT_RESTRICTED&TRUSTED&NOT_ROAMING&FOREGROUND&NOT_CONGESTED&NOT_SUSPENDED Uids: <{10185-10185, 10250-10250}> EstablishingAppUid: 10250]}  Score{101}  everValidated{false} }";
/// Android 10's Wi-Fi agent, and a request that names `Transports: VPN` with no VPN up.
const A10_OTHER: &str = "  NetworkAgentInfo{ ni{[type: WIFI[], state: CONNECTED/CONNECTED, reason: (unspecified), extra: (none)]}  network{608}  lp{{InterfaceName: wlan0 }}  nc{[ Transports: WIFI Capabilities: NOT_METERED&INTERNET&NOT_VPN ]} }\n  uid/pid:1000/11893 NetworkRequest [ LISTEN id=11074, [ Transports: VPN Capabilities: INTERNET&NOT_VPN Uid: 1000] ]";
/// Android 13's (emulator, M0).
const A13_VPN: &str = "  NetworkAgentInfo{network{102}  handle{441492361229}  ni{VPN CONNECTED extra: } created=2026-11-30T02:56:43.257Z Score(Policies : EVER_EVALUATED&IS_VPN&EVER_VALIDATED&IS_VALIDATED ; KeepConnected : 0)  lp{{InterfaceName: tun0 LinkAddresses: [ 198.18.0.2/32 ] DnsAddresses: [ ] Domains:  MTU: 1500 Routes: [ ]}}  nc{[ Transports: WIFI|VPN Capabilities: INTERNET&NOT_RESTRICTED TransportInfo: <VpnTransportInfo{type=1, sessionId=xenon-shaping, bypassable=false}> Uids: <{10174-10175, 20174-20175}> OwnerUid: 10174 AdminUids: [10174] UnderlyingNetworks: [100]]}  factorySerialNumber=2}";
const A13_WIFI: &str = "  NetworkAgentInfo{network{100}  handle{432902426637}  ni{WIFI CONNECTED extra: } lp{{InterfaceName: wlan0 }} nc{[ Transports: WIFI ]}}";

#[test]
fn reads_vpn_agents_of_android_10_and_13_and_ignores_requests() {
    assert_eq!(
        parse_vpn_agents(&format!("{A10_OTHER}\n{A10_VPN}")),
        vec![VpnAgent {
            owner: Some(10250),
            iface: Some("tun0".into())
        }]
    );
    assert_eq!(
        parse_vpn_agents(&format!("{A13_WIFI}\n{A13_VPN}")),
        vec![VpnAgent {
            owner: Some(10174),
            iface: Some("tun0".into())
        }]
    );
    assert!(parse_vpn_agents(A10_OTHER).is_empty());
}

#[test]
fn reads_tuns_rules_appops_uids_and_the_status_row() {
    let link = "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536\n    link/loopback 00:00\n5: tunl0@NONE: <NOARP> mtu 1480\n24: ip6tnl0@NONE: <NOARP>\n    link/tunnel6 :: brd ::\n106: tun0: <POINTOPOINT,UP,LOWER_UP> mtu 1500";
    assert_eq!(parse_tuns(link), vec!["tun0"]);
    let rules = "13000:\tfrom all fwmark 0x0/0x20000 iif lo uidrange 10174-10175 lookup 1018 \n\
                 17000:\tfrom all iif lo oif tun0 uidrange 10174-10175 lookup 1018 \n\
                 17000:\tfrom all iif lo oif tun0 uidrange 20174-20175 lookup 1018 \n\
                 10500:\tfrom all iif lo oif wlan0 uidrange 0-0 lookup 1016 ";
    assert_eq!(
        parse_uid_ranges(rules, "tun0"),
        vec![(10174, 10175), (20174, 20175)]
    );
    assert!(parse_uid_ranges(rules, "tun1").is_empty());
    assert_eq!(
        parse_appop("ACTIVATE_VPN: allow; rejectTime=+1m27s213ms ago").as_deref(),
        Some("allow")
    );
    assert_eq!(
        parse_appop("ACTIVATE_VPN: default; time=+33s327ms ago").as_deref(),
        Some("default")
    );
    assert_eq!(
        parse_appop("No operations.\nDefault mode: ignore").as_deref(),
        Some("default")
    );
    assert_eq!(parse_appop("Error: No UID for x in user 0"), None);
    assert_eq!(parse_uid("    userId=10250\n    userId=10250"), Some(10250));
    assert_eq!(uid_refusal("    userId=10250"), None);
    assert!(uid_refusal("    userId=1000").is_some());
    assert!(
        uid_refusal("    userId=10250\n    sharedUser=SharedUserSetting{1 a.b/10250}").is_some()
    );
    assert_eq!(
        uid_refusal(""),
        None,
        "an unreadable uid is the caller's error"
    );
    let row = "Row: 0 req=n7, state=shaped, reason=, app=com.example.app, profile=3G, shape=up1000/down2000/lat100/loss0, probe_ms=118, families=v4+v6, stats=tun_rx=5 tun_tx=1";
    let s = parse_status(row).unwrap();
    assert_eq!(
        (s.req.as_str(), s.state.as_str(), s.probe_ms),
        ("n7", "shaped", 118)
    );
    assert_eq!(s.families, "v4+v6");
    assert_eq!(s.stats, "tun_rx=5 tun_tx=1");
    assert_eq!(s.loss_ppm(), Some(0));
    let lossy = parse_status(&row.replace("loss0", "loss50000")).unwrap();
    assert_eq!(lossy.loss_ppm(), Some(50_000));
    assert_eq!(
        parse_status("Row: 0 req=n1, state=shaped, shape=x")
            .unwrap()
            .loss_ppm(),
        None
    );
    assert!(s.live());
    assert!(parse_status("Error while accessing provider").is_none());
}

#[test]
fn advertises_only_android_10_and_later_over_usb_with_a_matching_abi() {
    let apk = vec!["arm64-v8a".to_string(), "x86_64".to_string()];
    note_device("R10", "10", "arm64-v8a,armeabi-v7a,armeabi");
    note_device("R9", "9", "arm64-v8a");
    note_device("R32", "13", "armeabi-v7a,armeabi");
    note_device("10.0.0.5:5555", "13", "arm64-v8a");
    assert!(supported_with("R10", &apk));
    assert!(!supported_with("R9", &apk), "older than measured");
    assert!(!supported_with("R32", &apk), "no ABI the APK carries");
    assert!(!supported_with("10.0.0.5:5555", &apk), "wireless adb");
    assert!(!supported_with("R10", &[]), "no APK with the shaper");
    assert!(!supported_with("unknown", &apk));
    for s in ["R10", "R9", "R32", "10.0.0.5:5555"] {
        forget_device(s);
    }
}

// --- a fake phone behind a fake adb ---------------------------------------------------------------

/// The agent's uid 10100 and the app's 10101: adjacent, so `ip rule` merges them, as measured.
#[cfg(unix)]
pub(crate) fn fake_adb(dir: &Path) -> PathBuf {
    let s = dir.join("phone");
    std::fs::create_dir_all(&s).unwrap();
    std::fs::write(
        s.join("apps"),
        "dev.xenon.agent\ndev.xenon.agent.test\ncom.example.app\ncom.android.settings\ncom.example.shared\n",
    )
    .unwrap();
    let script = format!(
        r#"#!/bin/sh
S="{s}"
echo "$*" >> "$S/log"
shift 2
case "$1" in
  install) echo Success; exit 0 ;;
  uninstall) echo Success; exit 0 ;;
  shell) shift ;;
  *) exit 0 ;;
esac
status() {{
  echo "Row: 0 req=$a_req, state=$1, reason=$2, app=$a_app, profile=$a_profile, shape=up${{a_up}}/down${{a_down}}/lat${{a_latency}}/loss${{a_loss_ppm:-0}}, probe_ms=12, families=v4, stats=tun_rx=1" > "$S/status"
}}
am() {{
  case "$1" in
    force-stop) [ -f "$S/stuck" ] || rm -f "$S/vpn_owner"; echo "Row: 0 req=, state=idle, reason=" > "$S/status"; return ;;
  esac
  shift
  while [ $# -gt 0 ]; do
    case "$1" in --es|--ei) eval "a_$2=\"\$3\""; shift 3 ;; *) shift ;; esac
  done
  case "$a_op" in
    start)
      if [ "$(cat "$S/appop" 2>/dev/null)" != allow ]; then status refused no_consent
      elif [ -f "$S/other_vpn" ]; then status refused vpn_present
      elif [ -f "$S/refuse" ]; then status refused "$(cat "$S/refuse")"
      else echo 10100 > "$S/vpn_owner"; status shaped; fi ;;
    shape)
      if [ -f "$S/reshape_stuck" ]; then status reshaping
      elif [ -f "$S/vpn_owner" ]; then status shaped; else status refused not_running; fi ;;
    stop) [ -f "$S/sticky" ] || [ -f "$S/stuck" ] || rm -f "$S/vpn_owner"; status stopped ;;
  esac
}}
content() {{ cat "$S/status" 2>/dev/null || echo "Error while accessing provider"; }}
ip() {{
  case "$1" in
    link)
      echo "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536"
      echo "5: tunl0@NONE: <NOARP> mtu 1480"
      [ -f "$S/vpn_owner" ] && echo "30: tun0: <POINTOPOINT,UP,LOWER_UP> mtu 1500"
      [ -f "$S/other_vpn" ] && echo "31: tun1: <POINTOPOINT,UP,LOWER_UP> mtu 1500"
      true ;;
    rule)
      [ -f "$S/vpn_owner" ] && [ ! -f "$S/no_rule" ] && echo "17000:	from all iif lo oif tun0 uidrange 10100-10101 lookup 1018 "
      true ;;
  esac
}}
dumpsys() {{
  case "$1" in
    connectivity)
      [ -f "$S/vpn_owner" ] && echo "  NetworkAgentInfo{{network{{102}} ni{{VPN CONNECTED extra: }} lp{{{{InterfaceName: tun0 LinkAddresses: [ ]}}}} nc{{[ Transports: WIFI|VPN OwnerUid: $(cat "$S/vpn_owner") ]}}}}"
      [ -f "$S/other_vpn" ] && echo "  NetworkAgentInfo{{network{{103}} ni{{VPN CONNECTED extra: }} lp{{{{InterfaceName: tun1 }}}} nc{{[ OwnerUid: 10999 ]}}}}"
      true ;;
    package)
      case "$2" in
        dev.xenon.agent) echo "    userId=10100" ;;
        com.example.app) echo "    userId=10101" ;;
        com.android.settings) echo "    userId=1000"; echo "    sharedUser=SharedUserSetting{{1 android.uid.system/1000}}" ;;
        com.example.shared) echo "    userId=10150"; echo "    sharedUser=SharedUserSetting{{2 com.example.family/10150}}" ;;
      esac ;;
  esac
}}
settings() {{ f="$S/setting.$3"; if [ -f "$f" ]; then cat "$f"; else echo null; fi; }}
getprop() {{ case "$1" in ro.build.version.sdk) echo 33 ;; *) echo ;; esac; }}
cmd() {{
  case "$1 $2 $3" in
    "connectivity airplane-mode enable") echo 1 > "$S/setting.airplane_mode_on"; echo AIRPLANE-ON >> "$S/log" ;;
    "connectivity airplane-mode disable") echo 0 > "$S/setting.airplane_mode_on" ;;
  esac
}}
pm() {{ for a; do last="$a"; done; grep -qx "$last" "$S/apps" && echo "package:/data/app/$last/base.apk"; true; }}
appops() {{
  case "$1" in
    set) echo "$4" > "$S/appop" ;;
    get) echo "ACTIVATE_VPN: $(cat "$S/appop" 2>/dev/null || echo default); time=+1s ago" ;;
  esac
}}
script=$(printf '%s' "$*" | sed "s#/data/local/tmp/#$S/#g")
eval "$script"
"#,
        s = s.display()
    );
    let path = dir.join("adb");
    crate::test_support::write_script(&path, &script);
    path
}

#[cfg(unix)]
pub(crate) struct Phone {
    pub(crate) dir: tempfile::TempDir,
    pub(crate) adb: String,
}

#[cfg(unix)]
impl Phone {
    pub(crate) fn new() -> Phone {
        let dir = tempfile::tempdir().unwrap();
        let adb = fake_adb(dir.path()).display().to_string();
        crate::android_agent::tests::zip(
            &dir.path().join("a.apk"),
            &["lib/arm64-v8a/libxenon_shaper.so"],
        );
        std::fs::write(dir.path().join("t.apk"), b"test").unwrap();
        Phone { dir, adb }
    }

    pub(crate) fn shaper(&self) -> VpnShaper {
        VpnShaper::with_apks(
            self.adb.clone(),
            &self.dir.path().join("node.json"),
            Some((self.dir.path().join("a.apk"), self.dir.path().join("t.apk"))),
        )
    }

    pub(crate) fn file(&self, name: &str) -> Option<String> {
        std::fs::read_to_string(self.dir.path().join("phone").join(name))
            .ok()
            .map(|s| s.trim().to_string())
    }

    pub(crate) fn set(&self, name: &str, value: &str) {
        std::fs::write(self.dir.path().join("phone").join(name), value).unwrap();
    }

    fn unset(&self, name: &str) {
        let _ = std::fs::remove_file(self.dir.path().join("phone").join(name));
    }

    pub(crate) fn log(&self) -> String {
        self.file("log").unwrap_or_default()
    }

    pub(crate) fn vpn_up(&self) -> bool {
        self.file("vpn_owner").is_some()
    }
}

#[cfg(unix)]
const G3: Figures = Figures {
    profile: "3G",
    up_kbps: 1000,
    down_kbps: 2000,
    latency_ms: 100,
    loss_ppm: 0,
};

#[cfg(unix)]
#[tokio::test]
async fn shapes_the_sessions_app_and_cleanup_tears_it_down() {
    let phone = Phone::new();
    let udid = "VPN-OK";
    note_session(udid, Some("com.example.app"), false);
    let shaper = phone.shaper();
    assert_eq!(
        shaper.apply(udid, G3).await,
        Outcome::Shaped { loss_ppm: Some(0) }
    );
    assert!(phone.vpn_up());
    assert_eq!(phone.file("appop").as_deref(), Some("allow"));
    let rec = shaper.record(udid).unwrap();
    assert_eq!((rec.app_uid, rec.agent_uid), (10101, 10100));
    assert!(phone.log().contains("--es app com.example.app"));
    // Edge on top: new figures in place, no second start.
    let edge = Figures {
        profile: "Edge",
        up_kbps: 150,
        down_kbps: 250,
        latency_ms: 400,
        loss_ppm: 0,
    };
    assert_eq!(
        shaper.apply(udid, edge).await,
        Outcome::Shaped { loss_ppm: Some(0) }
    );
    assert_eq!(phone.log().matches("--es op start").count(), 1);
    assert!(phone.log().contains("--es op shape"));
    assert!(shaper.restore(udid).await.unwrap());
    assert!(!phone.vpn_up());
    assert_eq!(phone.file("appop").as_deref(), Some("default"));
    assert!(shaper.record(udid).is_none());
    assert!(!phone.log().contains("force-stop"));
    forget_session(udid);
}

#[cfg(unix)]
#[tokio::test]
async fn refuses_without_touching_consent_and_never_leaves_a_vpn_up() {
    let phone = Phone::new();
    let shaper = phone.shaper();
    let reason = |o: Outcome| match o {
        Outcome::NotApplied(r, _) => r,
        Outcome::Shaped { .. } => "shaped",
    };

    note_session("R1", None, false);
    assert_eq!(reason(shaper.apply("R1", G3).await), "no_app_package");
    note_session("R1", Some("com.example.app"), true);
    assert_eq!(reason(shaper.apply("R1", G3).await), "proxied");
    assert!(phone.log().is_empty(), "nothing ran on the phone");

    note_session("R1", Some("com.example.app"), false);
    phone.set("other_vpn", "");
    assert_eq!(reason(shaper.apply("R1", G3).await), "vpn_present");
    assert_eq!(phone.file("appop"), None, "consent never granted");
    phone.unset("other_vpn");

    phone.set("setting.always_on_vpn_app", "com.vpn.app");
    assert_eq!(reason(shaper.apply("R1", G3).await), "always_on_vpn");
    phone.unset("setting.always_on_vpn_app");
    phone.set("setting.always_on_vpn_lockdown", "1");
    assert_eq!(reason(shaper.apply("R1", G3).await), "always_on_vpn");
    phone.unset("setting.always_on_vpn_lockdown");

    // The VPN takes a whole uid: never a system one or one shared with other packages.
    for app in ["com.android.settings", "com.example.shared"] {
        note_session("R1", Some(app), false);
        assert_eq!(reason(shaper.apply("R1", G3).await), "system_app", "{app}");
    }
    assert_eq!(phone.file("appop"), None);
    assert!(
        !phone.log().contains("install"),
        "refused before the install"
    );

    note_session("R1", Some("com.example.missing"), false);
    assert_eq!(reason(shaper.apply("R1", G3).await), "app_not_installed");
    assert_eq!(phone.file("appop"), None);

    // The agent refuses after consent was granted: consent goes back, the record goes.
    note_session("R1", Some("com.example.app"), false);
    phone.set("refuse", "probe_failed");
    assert_eq!(reason(shaper.apply("R1", G3).await), "probe_failed");
    assert_eq!(phone.file("appop").as_deref(), Some("default"));
    assert!(shaper.record("R1").is_none());
    phone.unset("refuse");

    // Up, but the app's uid is not routed into it: stopped, never answered shaped.
    phone.set("no_rule", "");
    assert_eq!(reason(shaper.apply("R1", G3).await), "probe_failed");
    assert!(!phone.vpn_up());
    assert_eq!(phone.file("appop").as_deref(), Some("default"));
    forget_session("R1");
}

#[cfg(unix)]
#[tokio::test]
async fn a_node_that_died_still_tears_down_at_the_next_cleanup() {
    let phone = Phone::new();
    note_device("R2", "10", "arm64-v8a");
    note_session("R2", Some("com.example.app"), false);
    assert_eq!(
        phone.shaper().apply("R2", G3).await,
        Outcome::Shaped { loss_ppm: Some(0) }
    );
    // A new Node process: the record was durable.
    let after = phone.shaper();
    assert!(after.record("R2").is_some());
    assert!(after.restore("R2").await.unwrap());
    assert!(!phone.vpn_up());

    // A lost record, but the agent reports a live VPN: torn down anyway.
    let phone = Phone::new();
    let first = phone.shaper();
    assert_eq!(
        first.apply("R2", G3).await,
        Outcome::Shaped { loss_ppm: Some(0) }
    );
    std::fs::remove_file(phone.dir.path().join("node.vpn-shaping.json")).unwrap();
    assert!(phone.shaper().restore("R2").await.unwrap());
    assert!(!phone.vpn_up());
    assert_eq!(phone.file("appop").as_deref(), Some("default"));
    forget_session("R2");
    forget_device("R2");
}

/// An iPhone's cleanup and session end never shell out to adb for the agent.
#[cfg(unix)]
#[tokio::test]
async fn a_device_adb_never_saw_is_left_alone() {
    let phone = Phone::new();
    assert!(!phone.shaper().restore("00008110-IPHONE").await.unwrap());
    assert!(phone.log().is_empty(), "{}", phone.log());
}

#[cfg(unix)]
#[tokio::test]
async fn falls_back_to_force_stop_and_fails_when_ours_stays_up() {
    let phone = Phone::new();
    note_session("R3", Some("com.example.app"), false);
    let shaper = phone.shaper();
    assert_eq!(
        shaper.apply("R3", G3).await,
        Outcome::Shaped { loss_ppm: Some(0) }
    );
    phone.set("sticky", "");
    shaper.restore("R3").await.unwrap();
    assert!(phone.log().contains("force-stop dev.xenon.agent"));
    assert!(!phone.vpn_up());
    phone.unset("sticky");

    assert_eq!(
        shaper.apply("R3", G3).await,
        Outcome::Shaped { loss_ppm: Some(0) }
    );
    phone.set("stuck", "");
    assert!(shaper.restore("R3").await.is_err());
    assert!(shaper.record("R3").is_some(), "kept for the next attempt");
    forget_session("R3");
}

#[cfg(unix)]
#[tokio::test]
async fn a_vpn_that_is_not_ours_is_never_touched() {
    let phone = Phone::new();
    note_session("R4", Some("com.example.app"), false);
    let shaper = phone.shaper();
    assert_eq!(
        shaper.apply("R4", G3).await,
        Outcome::Shaped { loss_ppm: Some(0) }
    );
    // Another app's VPN appears mid-lease (it would have revoked ours; here both show).
    phone.set("other_vpn", "");
    assert!(shaper.restore("R4").await.unwrap());
    assert!(phone.file("other_vpn").is_some());
    assert!(!phone.log().contains("force-stop"));
    // With only theirs left, the next cleanup finds nothing of ours.
    assert!(!shaper.restore("R4").await.unwrap());
    forget_session("R4");
}

/// Finding 1: a reshape still under way (its request id with `reshaping`) is never read as
/// shaped; the Node waits for the answer, and without one tears down.
#[cfg(unix)]
#[tokio::test]
async fn a_reshape_is_shaped_only_when_the_agent_says_so_for_that_request() {
    let phone = Phone::new();
    note_session("R5", Some("com.example.app"), false);
    let shaper = phone.shaper();
    assert_eq!(
        shaper.apply("R5", G3).await,
        Outcome::Shaped { loss_ppm: Some(0) }
    );
    phone.set("reshape_stuck", "");
    let edge = Figures {
        profile: "Edge",
        up_kbps: 150,
        down_kbps: 250,
        latency_ms: 400,
        loss_ppm: 0,
    };
    assert!(matches!(
        shaper.apply("R5", edge).await,
        Outcome::NotApplied("probe_failed", _)
    ));
    assert!(!phone.vpn_up(), "never left up behind a refusal");
    assert_eq!(phone.file("appop").as_deref(), Some("default"));
    forget_session("R5");
}

/// Finding 2: an unreadable record starts nothing; consent left at allow without a record is
/// taken back at cleanup.
#[cfg(unix)]
#[tokio::test]
async fn an_unreadable_record_starts_nothing_and_stray_consent_is_taken_back() {
    let phone = Phone::new();
    std::fs::write(phone.dir.path().join("node.vpn-shaping.json"), "{not json").unwrap();
    note_session("R6", Some("com.example.app"), false);
    let shaper = phone.shaper();
    assert!(matches!(
        shaper.apply("R6", G3).await,
        Outcome::NotApplied("state_unreadable", _)
    ));
    assert!(phone.log().is_empty(), "nothing ran on the phone");

    let phone = Phone::new();
    note_device("R6", "10", "arm64-v8a");
    phone.set("appop", "allow");
    phone.set("status", "Row: 0 req=x, state=stopped, reason=");
    assert!(phone.shaper().restore("R6").await.unwrap());
    assert_eq!(phone.file("appop").as_deref(), Some("default"));
    forget_device("R6");
    forget_session("R6");
}

/// Finding 4: a phone that will be refused never gets an install.
#[cfg(unix)]
#[tokio::test]
async fn the_checks_run_before_the_install() {
    let phone = Phone::new();
    note_session("R7", Some("com.example.app"), false);
    phone.set("other_vpn", "");
    assert!(matches!(
        phone.shaper().apply("R7", G3).await,
        Outcome::NotApplied("vpn_present", _)
    ));
    assert!(!phone.log().contains("install"), "{}", phone.log());
    forget_session("R7");
}

/// Finding 6: after a Node restart mid-lease the session's app is unknown, but the record
/// survived: the VPN goes down before the Node answers that nothing is shaped.
#[cfg(unix)]
#[tokio::test]
async fn a_surviving_record_is_torn_down_when_the_session_is_unknown() {
    let phone = Phone::new();
    note_session("R8", Some("com.example.app"), false);
    assert_eq!(
        phone.shaper().apply("R8", G3).await,
        Outcome::Shaped { loss_ppm: Some(0) }
    );
    forget_session("R8");
    let restarted = phone.shaper();
    assert!(matches!(
        restarted.apply("R8", G3).await,
        Outcome::NotApplied("no_app_package", _)
    ));
    assert!(!phone.vpn_up());
    assert!(restarted.record("R8").is_none());
}
