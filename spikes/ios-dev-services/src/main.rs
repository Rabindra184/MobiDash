//! probe status                         Developer Mode, mounted images
//! probe bench <bundle> <rounds> <dir>  connect, launch, pid, kill, screenshot; timed
//! probe cold <bundle> <dir>            each call on a fresh connection, timed
use anyhow::{anyhow, Result};
use idevice::core_device_proxy::CoreDeviceProxy;
use idevice::dvt::device_info::DeviceInfoClient;
use idevice::dvt::message::AuxValue;
use idevice::dvt::process_control::ProcessControlClient;
use idevice::dvt::remote_server::RemoteServerClient;
use idevice::dvt::screenshot::ScreenshotClient;
use idevice::lockdown::LockdownClient;
use idevice::mobile_image_mounter::ImageMounter;
use idevice::provider::{IdeviceProvider, RsdProvider, UsbmuxdProvider};
use idevice::rsd::RsdHandshake;
use idevice::usbmuxd::{UsbmuxdAddr, UsbmuxdConnection};
use idevice::{IdeviceService, RsdService};
use std::time::Instant;

async fn provider() -> Result<UsbmuxdProvider> {
    let mut mux = UsbmuxdConnection::default().await?;
    let dev = mux.get_devices().await?.into_iter().next().ok_or(anyhow!("no device"))?;
    Ok(dev.to_provider(UsbmuxdAddr::default(), "xenon-probe"))
}

macro_rules! timed {
    ($label:expr, $e:expr) => {{
        let t = Instant::now();
        let r = $e;
        println!("{:<28} {:>8.1} ms", $label, t.elapsed().as_secs_f64() * 1000.0);
        r
    }};
}

async fn pid_for(rs: &mut RemoteServerClient<Box<dyn idevice::ReadWrite>>, bundle: &str) -> Result<i64> {
    let mut ch = rs.make_channel("com.apple.instruments.server.services.processcontrol").await?;
    ch.call_method(
        Some(plist::Value::String("processIdentifierForBundleIdentifier:".into())),
        Some(vec![AuxValue::archived_value(bundle.to_string())]),
        true,
    )
    .await?;
    let msg = ch.read_message().await?;
    Ok(match msg.data {
        Some(plist::Value::Integer(i)) => i.as_signed().unwrap_or(-1),
        other => return Err(anyhow!("unexpected reply {other:?}")),
    })
}

async fn kill(rs: &mut RemoteServerClient<Box<dyn idevice::ReadWrite>>, pid: u64, reply: bool) -> Result<Option<plist::Value>> {
    let mut ch = rs.make_channel("com.apple.instruments.server.services.processcontrol").await?;
    ch.call_method(
        Some(plist::Value::String("killPid:".into())),
        Some(vec![AuxValue::archived_value(plist::Value::Integer((pid as i64).into()))]),
        reply,
    )
    .await?;
    if reply {
        Ok(ch.read_message().await?.data)
    } else {
        Ok(None)
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let p = provider().await?;
    if args[0] == "status" {
        let mut l = LockdownClient::connect(&p).await?;
        l.start_session(&p.get_pairing_file().await?).await?;
        println!("ProductVersion {:?}", l.get_value(Some("ProductVersion"), None).await?);
        println!("DeveloperModeStatus {:?}", l.get_value(Some("DeveloperModeStatus"), Some("com.apple.security.mac.amfi")).await);
        let mut m = ImageMounter::connect(&p).await?;
        println!("mounted {:#?}", m.copy_devices().await?);
        return Ok(());
    }
    let bundle = args[1].clone();
    let t0 = Instant::now();
    let proxy = timed!("CoreDeviceProxy", CoreDeviceProxy::connect(&p).await?);
    let port = proxy.tunnel_info().server_rsd_port;
    let mut handle = timed!("software tunnel", proxy.create_software_tunnel()?.to_async_handle());
    let stream = handle.connect_to_service_port(port).await?;
    let mut hs = timed!("RSD handshake", RsdHandshake::new(stream).await?);
    let mut rs = timed!("instruments connect", {
        let mut rs = RemoteServerClient::connect_rsd(&mut handle, &mut hs).await?;
        rs.read_message(0).await?;
        rs
    });
    println!("{:<28} {:>8.1} ms", "connect total", t0.elapsed().as_secs_f64() * 1000.0);
    if args[0] == "hold" {
        let secs: u64 = args[2].parse()?;
        let mut fails = 0;
        for i in 0..secs * 2 {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            match pid_for(&mut rs, &bundle).await {
                Ok(_) => {}
                Err(e) => { fails += 1; println!("hold: tick {i} failed: {e}"); if fails > 3 { break; } }
            }
        }
        println!("hold: done, {fails} failures");
        return Ok(());
    }
    if args[0] == "background" {
        let other = &args[2];
        let a = ProcessControlClient::new(&mut rs).await?.launch_app(&bundle, None, None, false, false).await?;
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let b = ProcessControlClient::new(&mut rs).await?.launch_app(other.as_str(), None, None, false, false).await?;
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let a2 = ProcessControlClient::new(&mut rs).await?.launch_app(&bundle, None, None, false, false).await?;
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let png = ScreenshotClient::new(&mut rs).await?.take_screenshot().await?;
        std::fs::write(&args[3], png)?;
        println!("a {a} b {b} a again {a2}");
        kill(&mut rs, a2, false).await?;
        kill(&mut rs, b, false).await?;
        return Ok(());
    }
    if args[0] == "relaunch" {
        let a = ProcessControlClient::new(&mut rs).await?.launch_app(&bundle, None, None, false, false).await?;
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let b = timed!("second launch, KillExisting false", ProcessControlClient::new(&mut rs).await?.launch_app(&bundle, None, None, false, false).await);
        println!("first pid {a}, second {b:?}, now {:?}", pid_for(&mut rs, &bundle).await);
        kill(&mut rs, a, false).await?;
        return Ok(());
    }
    if args[0] == "killtest" {
        let mode = args[2].as_str();
        let mut pc = ProcessControlClient::new(&mut rs).await?;
        let pid = pc.launch_app(&bundle, None, None, false, true).await?;
        println!("pid {pid}");
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        if mode == "archived" || mode == "archived-reply" {
            drop(pc);
            let r = kill(&mut rs, pid, mode == "archived-reply").await;
            println!("kill -> {r:?}");
            for i in 0..4 {
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                println!("{}ms: pid {:?}", (i + 1) * 250, pid_for(&mut rs, &bundle).await);
            }
            return Ok(());
        }
        if mode == "fresh" {
            drop(pc);
            drop(rs);
            let mut rs2 = RemoteServerClient::connect_rsd(&mut handle, &mut hs).await?;
            rs2.read_message(0).await?;
            println!("pid before kill on fresh conn: {:?}", pid_for(&mut rs2, &bundle).await);
            ProcessControlClient::new(&mut rs2).await?.kill_app(pid).await?;
            println!("killed on fresh conn");
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let r = ScreenshotClient::new(&mut rs2).await.map(|_| ());
            println!("fresh conn after kill: {r:?}");
            let mut rs3 = RemoteServerClient::connect_rsd(&mut handle, &mut hs).await?;
            rs3.read_message(0).await?;
            println!("third conn on same tunnel ok; pid now {:?}", pid_for(&mut rs3, &bundle).await);
            return Ok(());
        }
        if mode == "same" {
            pc.kill_app(pid).await?;
        } else {
            drop(pc);
            ProcessControlClient::new(&mut rs).await?.kill_app(pid).await?;
        }
        println!("killed");
        for i in 0..6 {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let r = ScreenshotClient::new(&mut rs).await.map(|_| ());
            println!("{}ms after kill, new channel: {r:?}", (i + 1) * 500);
        }
        return Ok(());
    }
    let rounds: usize = if args[0] == "bench" { args[2].parse()? } else { 1 };
    let dir = if args[0] == "bench" { &args[3] } else { &args[2] };
    for round in 0..rounds {
        println!("-- round {round}");
        let pid = timed!("launch", ProcessControlClient::new(&mut rs).await?.launch_app(&bundle, None, None, false, true).await?);
        println!("   pid {pid}");
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let png = timed!("screenshot", ScreenshotClient::new(&mut rs).await?.take_screenshot().await?);
        println!("   png {} bytes", png.len());
        std::fs::write(format!("{dir}/shot-{round}.png"), &png)?;
        let found = timed!("pid for bundle", pid_for(&mut rs, &bundle).await);
        println!("   {found:?}");
        let listed = timed!("running processes", DeviceInfoClient::new(&mut rs).await?.running_processes().await?);
        let mine: Vec<_> = listed.iter().filter(|p| p.pid as u64 == pid).map(|p| p.real_app_name.clone()).collect();
        println!("   {} processes; ours: {mine:?}", listed.len());
        timed!("kill (archived pid)", kill(&mut rs, pid, false).await?);
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        {
            let running = DeviceInfoClient::new(&mut rs).await.map(|_| ());
            println!("   new channel after kill: {running:?}");
            let after = timed!("pid after kill", pid_for(&mut rs, &bundle).await);
            println!("   {after:?}");
        }
    }
    // Not installed bundle
    let bad = ProcessControlClient::new(&mut rs).await?.launch_app("dev.xenon.does.not.exist", None, None, false, true).await;
    println!("launch of a missing bundle: {bad:?}");
    let badpid = pid_for(&mut rs, "dev.xenon.does.not.exist").await;
    println!("pid of a missing bundle: {badpid:?}");
    Ok(())
}
