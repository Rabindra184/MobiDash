//! Runs `device.configure` (docs/adr/0024) against one attached device without a Hub, then puts
//! the device back the way cleanup does, for real-device checks on phones whose apps must not be
//! touched: only the configuration part of cleanup runs (`Cleaner::restore_configuration`).
//!
//!   XENON_HUB_URL=http://unused XENON_NODE_STATE=/tmp/x/node.json \
//!     [XENON_IOS_INPUT_XCTESTRUN=...] [XENON_ANDROID_SETTINGS_APK=...] \
//!     cargo run --example configure_device -- --udid <udid> --platform <android|ios> \
//!     --params '{"locale":"de-DE","time_zone":"Europe/Berlin"}'
//!
//! Records the settings as a grant does and prints them, applies the request and prints the
//! command's result, then waits for a line on stdin (look at the phone meanwhile), restores, and
//! prints the restore steps and the settings read afterwards.

use std::io::BufRead;
use std::sync::{Arc, Mutex};
use xenon_node::apps::DeviceLocks;
use xenon_node::capabilities::Features;
use xenon_node::cleanup::Cleaner;
use xenon_node::config;
use xenon_node::device_config::DeviceConfig;
use xenon_node::ios_device::Usb;
use xenon_node::ios_location::{IosLocations, LocationSim};
use xenon_node::leases::LeaseBook;
use xenon_proto::{Command, CommandType, Platform};

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn command(kind: CommandType, udid: &str, params: serde_json::Value) -> Command {
    Command {
        command_id: format!(
            "{}:{}",
            kind.wire_name(),
            chrono::Utc::now().timestamp_millis()
        ),
        command_type: kind,
        device_udid: udid.to_string(),
        fencing_token: "7".into(),
        deadline: "2999-01-01T00:00:00Z".into(),
        params: params.as_object().cloned().unwrap_or_default(),
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter("info")
        .init();
    let args: Vec<String> = std::env::args().collect();
    let udid = arg(&args, "--udid").ok_or_else(|| anyhow::anyhow!("--udid is required"))?;
    let platform = match arg(&args, "--platform").as_deref() {
        Some("android") => Platform::Android,
        Some("ios") => Platform::Ios,
        _ => anyhow::bail!("--platform android|ios is required"),
    };
    let params: serde_json::Value =
        serde_json::from_str(&arg(&args, "--params").unwrap_or_else(|| "{}".into()))?;
    let config = config::Config::from_env()?;
    let features = Features::from_config(&config);

    let mut book = LeaseBook::default();
    book.apply(&command(
        CommandType::LeaseGrant,
        &udid,
        serde_json::json!({"lease_id": "example"}),
    ));
    let book = Arc::new(Mutex::new(book));
    let locations: Arc<dyn LocationSim> = Arc::new(IosLocations::default());
    let cleaner = Cleaner::new(
        config.adb.clone(),
        config.ideviceinstaller.clone(),
        config.cleanup_keep.clone(),
        Cleaner::baseline_path(&config.state_path),
    )
    .with_locations(locations.clone());
    let configure = DeviceConfig::new(
        config.adb.clone(),
        config.android_settings_apk.clone(),
        features,
        book,
        Arc::new(DeviceLocks::default()),
        Box::new(Usb),
        locations,
    )
    .with_screen_locks(cleaner.screen_locks());

    cleaner.remember_settings(Some(platform), &udid).await;
    println!(
        "{}",
        serde_json::json!({"recorded": cleaner.recorded_settings(&udid)})
    );
    let started = std::time::Instant::now();
    let result = configure
        .run(
            &command(CommandType::DeviceConfigure, &udid, params),
            Some(platform),
            &|| false,
            &|| None,
        )
        .await;
    println!(
        "{}",
        serde_json::json!({"configure": result, "ms": started.elapsed().as_millis()})
    );

    println!("{{\"waiting\":true}}");
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line)?;

    let started = std::time::Instant::now();
    let restored = cleaner.restore_configuration(platform, &udid).await;
    let ms = started.elapsed().as_millis();
    match restored {
        Ok(steps) => println!("{}", serde_json::json!({"restored": steps, "ms": ms})),
        Err((code, message)) => {
            println!(
                "{}",
                serde_json::json!({"restore_failed": code, "message": message, "ms": ms})
            )
        }
    }
    // Read again, as a grant would. Into a separate record: a failed restore keeps the original
    // one, so a second run of the example can still put the device back.
    let after = Cleaner::new(
        config.adb.clone(),
        config.ideviceinstaller.clone(),
        Vec::new(),
        config.state_path.with_extension("after.json"),
    );
    after.remember_settings(Some(platform), &udid).await;
    println!(
        "{}",
        serde_json::json!({"after": after.recorded_settings(&udid)})
    );
    Ok(())
}
