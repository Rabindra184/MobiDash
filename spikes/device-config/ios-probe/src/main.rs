//! ios-config-probe get <domain|-> <key>
//! ios-config-probe set <domain|-> <key> <s:text|i:number|b:true|r:real>
//! ios-config-probe location <lat> <lon> <hold-seconds> [noclear]
use anyhow::{anyhow, Result};
use idevice::dvt::location_simulation::LocationSimulationClient;
use idevice::dvt::remote_server::RemoteServerClient;
use idevice::dvt::process_control::ProcessControlClient;
use idevice::dvt::screenshot::ScreenshotClient;
use idevice::core_device_proxy::CoreDeviceProxy;
use idevice::lockdown::LockdownClient;
use idevice::provider::{IdeviceProvider, RsdProvider, UsbmuxdProvider};
use idevice::rsd::RsdHandshake;
use idevice::usbmuxd::{UsbmuxdAddr, UsbmuxdConnection};
use idevice::{IdeviceService, RsdService};
use std::time::{Duration, Instant};

async fn provider() -> Result<UsbmuxdProvider> {
    let mut mux = UsbmuxdConnection::default().await?;
    let dev = mux.get_devices().await?.into_iter().next().ok_or(anyhow!("no device"))?;
    Ok(dev.to_provider(UsbmuxdAddr::default(), "xenon-probe"))
}

async fn lockdown(p: &UsbmuxdProvider) -> Result<LockdownClient> {
    let mut c = LockdownClient::connect(p).await?;
    c.start_session(&p.get_pairing_file().await?).await?;
    Ok(c)
}

fn dom(d: &str) -> Option<&str> { (d != "-").then_some(d) }

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let p = provider().await?;
    match args[0].as_str() {
        "get" => {
            let mut c = lockdown(&p).await?;
            let v = c.get_value(Some(&args[2]), dom(&args[1])).await;
            println!("{v:?}");
        }
        "set" => {
            let mut c = lockdown(&p).await?;
            let (t, raw) = args[3].split_once(':').unwrap();
            let v = match t {
                "s" => plist::Value::String(raw.into()),
                "i" => plist::Value::Integer(raw.parse::<i64>()?.into()),
                "b" => plist::Value::Boolean(raw == "true"),
                "r" => plist::Value::Real(raw.parse()?),
                _ => panic!("type"),
            };
            let t0 = Instant::now();
            let r = c.set_value(args[2].clone(), v, dom(&args[1])).await;
            println!("set -> {r:?} in {:?}", t0.elapsed());
            let mut c = lockdown(&p).await?;
            println!("read back: {:?}", c.get_value(Some(&args[2]), dom(&args[1])).await);
        }
        "location" => {
            let lat: f64 = args[1].parse()?;
            let lon: f64 = args[2].parse()?;
            let hold: u64 = args[3].parse()?;
            let t0 = Instant::now();
            let proxy = CoreDeviceProxy::connect(&p).await?;
            let port = proxy.tunnel_info().server_rsd_port;
            let adapter = proxy.create_software_tunnel()?;
            let mut handle = adapter.to_async_handle();
            let stream = handle.connect_to_service_port(port).await?;
            let mut hs = RsdHandshake::new(stream).await?;
            println!("rsd ok in {:?}, {} services", t0.elapsed(), hs.services.len());
            let mut rs = RemoteServerClient::connect_rsd(&mut handle, &mut hs).await?;
            rs.read_message(0).await?;
            let mut loc = LocationSimulationClient::new(&mut rs).await?;
            loc.set(lat, lon).await?;
            println!("location set in {:?}; holding {hold}s", t0.elapsed());
            if let Some(app) = std::env::var("PROBE_LAUNCH").ok() {
                let mut rs2 = RemoteServerClient::connect_rsd(&mut handle, &mut hs).await?;
                rs2.read_message(0).await?;
                let mut pc = ProcessControlClient::new(&mut rs2).await?;
                let pid = pc.launch_app(&app, None, None, false, true).await?;
                println!("launched {app} pid {pid}");
            }
            for i in 0..(hold / 5).max(1) {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if let Ok(dir) = std::env::var("PROBE_SHOTS") {
                    let mut rs3 = RemoteServerClient::connect_rsd(&mut handle, &mut hs).await?;
                    rs3.read_message(0).await?;
                    let mut sc = ScreenshotClient::new(&mut rs3).await?;
                    let png = sc.take_screenshot().await?;
                    std::fs::write(format!("{dir}/shot{i}.png"), png)?;
                }
            }
            if args.get(4).map(String::as_str) != Some("noclear") {
                loc.clear().await?;
                println!("cleared");
            } else {
                println!("exiting without clear");
            }
        }
        "shot" | "launch" => {
            let proxy = CoreDeviceProxy::connect(&p).await?;
            let port = proxy.tunnel_info().server_rsd_port;
            let mut handle = proxy.create_software_tunnel()?.to_async_handle();
            let stream = handle.connect_to_service_port(port).await?;
            let mut hs = RsdHandshake::new(stream).await?;
            let mut rs = RemoteServerClient::connect_rsd(&mut handle, &mut hs).await?;
            rs.read_message(0).await?;
            if args[0] == "shot" {
                let png = ScreenshotClient::new(&mut rs).await?.take_screenshot().await?;
                std::fs::write(&args[1], png)?;
            } else {
                let pid = ProcessControlClient::new(&mut rs).await?.launch_app(&args[1], None, None, false, true).await?;
                println!("pid {pid}");
            }
        }
        _ => panic!("command"),
    }
    Ok(())
}
