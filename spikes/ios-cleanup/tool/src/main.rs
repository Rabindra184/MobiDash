use idevice::afc::{opcode::AfcFopenMode, AfcClient};
use idevice::house_arrest::HouseArrestClient;
use idevice::lockdown::LockdownClient;
use idevice::usbmuxd::{UsbmuxdAddr, UsbmuxdConnection};
use idevice::IdeviceService;

async fn walk(afc: &mut AfcClient, dir: &str, depth: usize) {
    let Ok(names) = afc.list_dir(dir).await else { println!("{dir}: unreadable"); return };
    for n in names.into_iter().filter(|n| n != "." && n != "..") {
        let p = format!("{}/{n}", dir.trim_end_matches('/'));
        let info = afc.get_file_info(&p).await;
        let kind = info.as_ref().map(|i| i.st_ifmt.clone()).unwrap_or_else(|e| format!("ERR {e}"));
        println!("{}{p} [{kind}]", "  ".repeat(depth));
        if kind == "S_IFDIR" && depth < 6 { Box::pin(walk(afc, &p, depth + 1)).await; }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let a: Vec<String> = std::env::args().collect();
    let (udid, cmd) = (&a[1], a[2].as_str());
    let mut mux = UsbmuxdConnection::default().await?;
    let dev = mux.get_device(udid).await?;
    let provider = dev.to_provider(UsbmuxdAddr::default(), "xenon-spike");
    match cmd {
        "get" => {
            let mut l = LockdownClient::connect(&provider).await?;
            l.start_session(&idevice::provider::IdeviceProvider::get_pairing_file(&provider).await?).await?;
            println!("{:?}", l.get_value(Some(&a[4]), Some(&a[3]).filter(|d| *d != "-").map(|s| s.as_str())).await);
        }
        "set" => {
            let mut l = LockdownClient::connect(&provider).await?;
            l.start_session(&idevice::provider::IdeviceProvider::get_pairing_file(&provider).await?).await?;
            let v = match a[5].as_str() { "true" => plist::Value::Boolean(true), "false" => plist::Value::Boolean(false),
                s if s.parse::<u64>().is_ok() => plist::Value::Integer(s.parse::<u64>().unwrap().into()), s => plist::Value::String(s.into()) };
            println!("{:?}", l.set_value(a[4].clone(), v, Some(&a[3]).filter(|d| *d != "-").map(|s| s.as_str())).await);
        }
        _ => {
            let t = std::time::Instant::now();
            let ha = HouseArrestClient::connect(&provider).await?;
            let mut afc = match ha.vend_container(a[3].clone()).await { Ok(c) => c, Err(e) => { println!("vend_container failed: {e:?}"); return Ok(()) } };
            match cmd {
                "ls" => walk(&mut afc, "/", 0).await,
                "cat" => { let mut f = afc.open(a[4].clone(), AfcFopenMode::RdOnly).await?; let d = f.read_entire().await?; println!("{}", String::from_utf8_lossy(&d)); }
                "wipe" => {
                    for top in afc.list_dir("/").await?.into_iter().filter(|n| n != "." && n != "..") {
                        for n in afc.list_dir(format!("/{top}")).await.unwrap_or_default().into_iter().filter(|n| n != "." && n != "..") {
                            let p = format!("/{top}/{n}");
                            match afc.remove_all(&p).await { Ok(()) => println!("removed {p}"), Err(e) => println!("FAILED {p}: {e:?}") }
                        }
                    }
                }
                _ => {}
            }
            println!("({} ms)", t.elapsed().as_millis());
        }
    }
    Ok(())
}
