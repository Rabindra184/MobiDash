//! Installing an app-library build on an iOS simulator (XEN-188, docs/adr/0039).
//!
//! A simulator runs a `.app` built for it, which the library holds zipped (`X.app/` at the
//! archive's top, as `ditto -c -k --keepParent` makes it). The Node never trusts the archive:
//!
//! 1. [`check_archive`] reads the zip's central directory itself (no extraction) and refuses
//!    an IPA (`wrong_target`), absolute paths, `..`, a name twice (case-insensitively, as APFS
//!    compares them), an entry under a symlink entry, encrypted entries, anything beside the one
//!    bundle but macOS's `__MACOSX/` metadata, and more than [`MAX_UNPACKED_BYTES`] declared.
//! 2. `ditto -x -k` unpacks it into a private (0700) directory ([`TempDir`]).
//! 3. [`check_tree`] walks what was written without following links: no symlink may leave the
//!    directory, nothing but files, directories and links, and the real sizes again under the cap.
//! 4. [`check_bundle`] reads the bundle's Info.plist: the bundle id must be the one the Hub
//!    named and the build must be for the simulator.
//!
//! Only then `simctl install` runs. The directory goes however the command ends.

use plist::Value;
use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;
use tokio::time::timeout;

/// Largest unpacked app; a real simulator build is tens to hundreds of MB.
pub const MAX_UNPACKED_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// Most entries in an archive; a large app has a few tens of thousands.
const MAX_ENTRIES: usize = 500_000;
/// Largest central directory read.
const MAX_CENTRAL_DIRECTORY_BYTES: u64 = 64 * 1024 * 1024;
const EOCD_SEARCH: u64 = 22 + 0xffff;
const MACOS_METADATA: &str = "__MACOSX";
const UNPACK_TIMEOUT: Duration = Duration::from_secs(600);

/// Why a build was not installed: an app command's error code and its message.
#[derive(Debug, PartialEq, Eq)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
}

fn refuse(code: &'static str, message: impl Into<String>) -> Refusal {
    Refusal {
        code,
        message: message.into(),
    }
}

fn invalid(message: impl Into<String>) -> Refusal {
    refuse("invalid_app", message)
}

/// One central-directory entry, as far as the checks need it.
#[derive(Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub uncompressed: u64,
    pub symlink: bool,
    pub encrypted: bool,
    local_header: u64,
    name_bytes: Vec<u8>,
}

fn u16_at(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}
fn u64_at(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}

fn read_at<R: Read + Seek>(r: &mut R, offset: u64, len: usize) -> Result<Vec<u8>, Refusal> {
    let mut buf = vec![0u8; len];
    r.seek(SeekFrom::Start(offset))
        .and_then(|_| r.read_exact(&mut buf))
        .map_err(|_| invalid("broken zip archive"))?;
    Ok(buf)
}

/// The entries of the zip `r` of `size` bytes, from its central directory, each name checked
/// against its local header.
pub fn read_entries<R: Read + Seek>(r: &mut R, size: u64) -> Result<Vec<Entry>, Refusal> {
    if size < 22 {
        return Err(invalid("not a zip archive"));
    }
    let tail_len = size.min(EOCD_SEARCH);
    let tail = read_at(r, size - tail_len, tail_len as usize)?;
    let eocd = (0..=tail.len() - 22)
        .rev()
        .find(|&i| u32_at(&tail, i) == 0x0605_4b50)
        .ok_or_else(|| invalid("not a zip archive"))?;
    let mut count = u16_at(&tail, eocd + 10) as u64;
    let mut cd_size = u32_at(&tail, eocd + 12) as u64;
    let mut cd_offset = u32_at(&tail, eocd + 16) as u64;
    if count == 0xffff || cd_size == 0xffff_ffff || cd_offset == 0xffff_ffff {
        let locator_at = (size - tail_len + eocd as u64)
            .checked_sub(20)
            .ok_or_else(|| invalid("broken zip64 archive"))?;
        let locator = read_at(r, locator_at, 20)?;
        if u32_at(&locator, 0) != 0x0706_4b50 {
            return Err(invalid("broken zip64 archive"));
        }
        let record = read_at(r, u64_at(&locator, 8), 56)?;
        if u32_at(&record, 0) != 0x0606_4b50 {
            return Err(invalid("broken zip64 archive"));
        }
        count = u64_at(&record, 32);
        cd_size = u64_at(&record, 40);
        cd_offset = u64_at(&record, 48);
    }
    if cd_size > MAX_CENTRAL_DIRECTORY_BYTES || count > MAX_ENTRIES as u64 {
        return Err(invalid("the archive lists too many files"));
    }
    if cd_offset.checked_add(cd_size).is_none_or(|end| end > size) {
        return Err(invalid("broken zip archive"));
    }
    let cd = read_at(r, cd_offset, cd_size as usize)?;
    let mut entries = Vec::with_capacity(count as usize);
    let mut at = 0usize;
    for _ in 0..count {
        if at + 46 > cd.len() || u32_at(&cd, at) != 0x0201_4b50 {
            return Err(invalid("broken zip archive"));
        }
        let flags = u16_at(&cd, at + 8);
        let mut compressed = u32_at(&cd, at + 20) as u64;
        let mut uncompressed = u32_at(&cd, at + 24) as u64;
        let name_len = u16_at(&cd, at + 28) as usize;
        let extra_len = u16_at(&cd, at + 30) as usize;
        let comment_len = u16_at(&cd, at + 32) as usize;
        let external = u32_at(&cd, at + 38);
        let mut local_header = u32_at(&cd, at + 42) as u64;
        let name_end = at + 46 + name_len;
        let extra_end = name_end + extra_len;
        if extra_end + comment_len > cd.len() {
            return Err(invalid("broken zip archive"));
        }
        let name_bytes = cd[at + 46..name_end].to_vec();
        let name = String::from_utf8(name_bytes.clone())
            .map_err(|_| invalid("an entry's name is not UTF-8"))?;
        let mut extra = name_end;
        while extra + 4 <= extra_end {
            let id = u16_at(&cd, extra);
            let len = u16_at(&cd, extra + 2) as usize;
            if id == 0x0001 {
                let mut p = extra + 4;
                let end = (extra + 4 + len).min(extra_end);
                let mut next = |v: &mut u64| {
                    if *v == 0xffff_ffff && p + 8 <= end {
                        *v = u64_at(&cd, p);
                        p += 8;
                    }
                };
                next(&mut uncompressed);
                next(&mut compressed);
                next(&mut local_header);
            }
            extra += 4 + len;
        }
        // A Unix mode in the high half of the external attributes says "link". Taken as one
        // whatever host the archive claims: an extractor may honour the bits regardless.
        let mode = external >> 16;
        let symlink = mode & 0o170000 == 0o120000;
        entries.push(Entry {
            name,
            uncompressed,
            symlink,
            encrypted: flags & 1 != 0,
            local_header,
            name_bytes,
        });
        at = extra_end + comment_len;
    }
    // An extractor may go by the local header's name: it must be the same.
    for e in &entries {
        if e.local_header + 30 > size {
            return Err(invalid("broken zip archive"));
        }
        let header = read_at(r, e.local_header, 30)?;
        if u32_at(&header, 0) != 0x0403_4b50 {
            return Err(invalid("broken zip archive"));
        }
        let len = u16_at(&header, 26) as usize;
        if len != e.name_bytes.len() || read_at(r, e.local_header + 30, len)? != e.name_bytes {
            return Err(invalid(format!(
                "{}: the local header names another file",
                e.name
            )));
        }
    }
    Ok(entries)
}

/// The components of an entry name, or why it could write outside the directory.
fn components(name: &str) -> Result<Vec<&str>, Refusal> {
    if name.is_empty() || name.starts_with('/') || name.contains('\\') || name.contains('\0') {
        return Err(invalid(format!("unsafe entry name: {name}")));
    }
    let trimmed = name.strip_suffix('/').unwrap_or(name);
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return Err(invalid(format!("unsafe entry name: {name}")));
    }
    Ok(parts)
}

/// Check every entry of a zipped simulator `.app`; returns the bundle's directory name
/// (`X.app`). See the module comment for what is refused.
pub fn check_entries(entries: &[Entry], cap: u64) -> Result<String, Refusal> {
    if entries.is_empty() {
        return Err(invalid("the archive is empty"));
    }
    let mut seen = HashSet::new();
    let mut links = HashSet::new();
    let mut total = 0u64;
    let mut bundle: Option<String> = None;
    let mut has_plist = false;
    for e in entries {
        if e.encrypted {
            return Err(invalid(format!("{} is encrypted", e.name)));
        }
        let parts = components(&e.name)?;
        if parts[0].eq_ignore_ascii_case("Payload") {
            return Err(refuse(
                "wrong_target",
                "this is an IPA, built for iPhones; a simulator installs a zipped .app built for it",
            ));
        }
        // APFS compares names case-insensitively by default.
        let key = parts.join("/").to_lowercase();
        if !seen.insert(key.clone()) {
            return Err(invalid(format!("the archive holds {} twice", e.name)));
        }
        // Anything not named as a directory may be written as a link or a file: nothing may sit
        // under it, whatever its mode says.
        if e.symlink || !e.name.ends_with('/') {
            links.insert(key);
        }
        total = total.saturating_add(e.uncompressed);
        if total > cap {
            return Err(invalid(format!(
                "the app unpacks to more than {} MiB",
                cap / (1024 * 1024)
            )));
        }
        if parts[0] == MACOS_METADATA {
            continue;
        }
        if !parts[0].ends_with(".app") {
            return Err(invalid(format!(
                "a zipped .app must hold only the app, not {}",
                e.name
            )));
        }
        match &bundle {
            None => bundle = Some(parts[0].to_string()),
            Some(b) if b != parts[0] => {
                return Err(invalid("the archive holds more than one app"));
            }
            Some(_) => {}
        }
        if parts.len() == 2 && parts[1] == "Info.plist" && !e.symlink {
            has_plist = true;
        }
    }
    // Writing through a link: `X.app/l -> /etc`, then `X.app/l/passwd`. `links` holds every
    // entry not named as a directory, so this needs no trust in the mode bits.
    for e in entries {
        let parts = components(&e.name)?;
        for n in 1..parts.len() {
            if links.contains(&parts[..n].join("/").to_lowercase()) {
                return Err(invalid(format!(
                    "{} is under a symlink or file entry",
                    e.name
                )));
            }
        }
    }
    let bundle = bundle.ok_or_else(|| invalid("the archive holds no .app"))?;
    if !has_plist {
        return Err(invalid(format!("{bundle} has no Info.plist")));
    }
    Ok(bundle)
}

/// [`read_entries`] then [`check_entries`] on the file at `path`.
pub fn check_archive(path: &Path, cap: u64) -> Result<String, Refusal> {
    let mut file = File::open(path).map_err(|e| invalid(format!("cannot read the app: {e}")))?;
    let size = file
        .metadata()
        .map_err(|e| invalid(format!("cannot read the app: {e}")))?
        .len();
    check_entries(&read_entries(&mut file, size)?, cap)
}

/// Whether a link at `rel` (relative to the root) pointing at `target` stays inside the root.
/// Lexical: a link it passes through is itself checked by the same walk.
fn link_stays_inside(rel: &Path, target: &Path) -> bool {
    if target.is_absolute() {
        return false;
    }
    let mut depth: Vec<Component> = rel
        .parent()
        .map(|p| p.components().collect())
        .unwrap_or_default();
    for c in target.components() {
        match c {
            Component::Normal(_) => depth.push(c),
            Component::CurDir => {}
            Component::ParentDir => {
                if depth.pop().is_none() {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

/// Walk an unpacked tree without following links: only files, directories and links that stay
/// inside, and no more than `cap` bytes of files.
pub fn check_tree(root: &Path, cap: u64) -> Result<(), Refusal> {
    let mut total = 0u64;
    let mut stack = vec![PathBuf::new()];
    while let Some(rel) = stack.pop() {
        let dir = root.join(&rel);
        let listing =
            std::fs::read_dir(&dir).map_err(|e| invalid(format!("cannot read the app: {e}")))?;
        for item in listing {
            let item = item.map_err(|e| invalid(format!("cannot read the app: {e}")))?;
            let child = rel.join(item.file_name());
            let meta = std::fs::symlink_metadata(root.join(&child))
                .map_err(|e| invalid(format!("cannot read the app: {e}")))?;
            let kind = meta.file_type();
            if kind.is_symlink() {
                let target = std::fs::read_link(root.join(&child))
                    .map_err(|e| invalid(format!("cannot read the app: {e}")))?;
                if !link_stays_inside(&child, &target) {
                    return Err(invalid(format!(
                        "{} links outside the app",
                        child.display()
                    )));
                }
            } else if kind.is_dir() {
                stack.push(child);
            } else if kind.is_file() {
                total = total.saturating_add(meta.len());
                if total > cap {
                    return Err(invalid(format!(
                        "the app unpacks to more than {} MiB",
                        cap / (1024 * 1024)
                    )));
                }
            } else {
                return Err(invalid(format!(
                    "{} is not a file or directory",
                    child.display()
                )));
            }
        }
    }
    Ok(())
}

/// The unpacked bundle at `app`: a real directory whose Info.plist names `package_id` and the
/// simulator among its platforms.
pub fn check_bundle(app: &Path, package_id: &str) -> Result<(), Refusal> {
    let meta = std::fs::symlink_metadata(app)
        .map_err(|_| invalid("the unpacked archive holds no .app"))?;
    if !meta.is_dir() {
        return Err(invalid("the .app is not a directory"));
    }
    let info = Value::from_file(app.join("Info.plist"))
        .map_err(|e| invalid(format!("the app's Info.plist cannot be read: {e}")))?;
    let dict = info
        .as_dictionary()
        .ok_or_else(|| invalid("the app's Info.plist is not a dictionary"))?;
    let id = dict
        .get("CFBundleIdentifier")
        .and_then(Value::as_string)
        .unwrap_or_default();
    if id != package_id {
        return Err(invalid(format!(
            "the app is {id}, not {package_id} as the library says"
        )));
    }
    let simulator = match dict.get("CFBundleSupportedPlatforms") {
        Some(Value::Array(list)) => list
            .iter()
            .any(|p| p.as_string() == Some("iPhoneSimulator")),
        Some(Value::String(s)) => s == "iPhoneSimulator",
        _ => false,
    };
    if !simulator {
        return Err(refuse(
            "wrong_target",
            "the app is not built for the simulator (no iPhoneSimulator in CFBundleSupportedPlatforms)",
        ));
    }
    Ok(())
}

/// A private directory, removed with everything in it however the command ends.
pub struct TempDir(PathBuf);

impl TempDir {
    pub fn create(path: PathBuf) -> std::io::Result<TempDir> {
        let _ = std::fs::remove_dir_all(&path);
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path)?;
        Ok(TempDir(path))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Unpack the checked archive `zip` into `dest` with `ditto -x -k`, then check what it wrote.
/// Returns the bundle's path.
pub async fn unpack(zip: &Path, dest: &Path, cap: u64) -> Result<PathBuf, Refusal> {
    let checked = zip.to_path_buf();
    let bundle = tokio::task::spawn_blocking(move || check_archive(&checked, cap))
        .await
        .map_err(|e| invalid(format!("checking the app: {e}")))??;
    let output = timeout(
        UNPACK_TIMEOUT,
        Command::new("ditto")
            .arg("-x")
            .arg("-k")
            .arg(zip)
            .arg(dest)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| invalid("unpacking the app did not finish in time"))?
    .map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => refuse("tool_missing", "ditto is not installed"),
        _ => invalid(format!("running ditto: {e}")),
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(invalid(format!(
            "the app could not be unpacked: {}",
            stderr.trim().lines().last().unwrap_or("ditto failed")
        )));
    }
    let root = dest.to_path_buf();
    tokio::task::spawn_blocking(move || check_tree(&root, cap))
        .await
        .map_err(|e| invalid(format!("checking the app: {e}")))??;
    Ok(dest.join(bundle))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Cursor;

    pub(crate) fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xffff_ffffu32;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                crc = if crc & 1 != 0 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }

    /// A stored (uncompressed) zip made on Unix; `mode` is the entry's Unix mode.
    pub(crate) struct ZipEntry<'a> {
        pub name: &'a str,
        pub data: &'a [u8],
        pub mode: u32,
    }

    pub(crate) fn file<'a>(name: &'a str, data: &'a [u8]) -> ZipEntry<'a> {
        ZipEntry {
            name,
            data,
            mode: 0o100644,
        }
    }

    pub(crate) fn link<'a>(name: &'a str, target: &'a str) -> ZipEntry<'a> {
        ZipEntry {
            name,
            data: target.as_bytes(),
            mode: 0o120777,
        }
    }

    pub(crate) fn zip(entries: &[ZipEntry]) -> Vec<u8> {
        zip_from(entries, 3)
    }

    /// [`zip`] claiming to be made on `host` (3 Unix, 0 MS-DOS); the mode bits are written anyway.
    pub(crate) fn zip_from(entries: &[ZipEntry], host: u16) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for e in entries {
            let offset = out.len() as u32;
            let crc = crc32(e.data);
            let common = |v: &mut Vec<u8>| {
                v.extend(0u16.to_le_bytes()); // flags
                v.extend(0u16.to_le_bytes()); // stored
                v.extend(0u32.to_le_bytes()); // time and date
                v.extend(crc.to_le_bytes());
                v.extend((e.data.len() as u32).to_le_bytes());
                v.extend((e.data.len() as u32).to_le_bytes());
                v.extend((e.name.len() as u16).to_le_bytes());
                v.extend(0u16.to_le_bytes()); // extra
            };
            out.extend(0x0403_4b50u32.to_le_bytes());
            out.extend(10u16.to_le_bytes());
            common(&mut out);
            out.extend(e.name.as_bytes());
            out.extend(e.data);
            central.extend(0x0201_4b50u32.to_le_bytes());
            central.extend((host << 8 | 20).to_le_bytes());
            central.extend(10u16.to_le_bytes());
            common(&mut central);
            central.extend(0u16.to_le_bytes()); // comment
            central.extend(0u16.to_le_bytes()); // disk
            central.extend(0u16.to_le_bytes()); // internal attributes
            central.extend((e.mode << 16).to_le_bytes());
            central.extend(offset.to_le_bytes());
            central.extend(e.name.as_bytes());
        }
        let cd_offset = out.len() as u32;
        out.extend(&central);
        out.extend(0x0605_4b50u32.to_le_bytes());
        out.extend([0u8; 4]);
        out.extend((entries.len() as u16).to_le_bytes());
        out.extend((entries.len() as u16).to_le_bytes());
        out.extend((central.len() as u32).to_le_bytes());
        out.extend(cd_offset.to_le_bytes());
        out.extend(0u16.to_le_bytes());
        out
    }

    pub(crate) fn info_plist(bundle_id: &str, platform: &str) -> Vec<u8> {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>{bundle_id}</string>
<key>CFBundleExecutable</key><string>Tiny</string>
<key>CFBundleSupportedPlatforms</key><array><string>{platform}</string></array>
</dict></plist>"#
        )
        .into_bytes()
    }

    fn check(entries: &[ZipEntry]) -> Result<String, Refusal> {
        let bytes = zip(entries);
        let len = bytes.len() as u64;
        check_entries(
            &read_entries(&mut Cursor::new(bytes), len)?,
            MAX_UNPACKED_BYTES,
        )
    }

    #[test]
    fn accepts_a_zipped_simulator_app_with_macos_metadata_and_inner_links() {
        let plist = info_plist("dev.xenon.Tiny", "iPhoneSimulator");
        let found = check(&[
            file("Tiny.app/", b""),
            file("Tiny.app/Info.plist", &plist),
            file("Tiny.app/Tiny", b"\xcf\xfa\xed\xfe"),
            link("Tiny.app/Current", "Tiny"),
            file("__MACOSX/Tiny.app/._Tiny", b"meta"),
        ]);
        assert_eq!(found, Ok("Tiny.app".to_string()));
    }

    #[test]
    fn refuses_an_ipa_on_a_simulator() {
        let plist = info_plist("dev.xenon.Tiny", "iPhoneOS");
        let refused = check(&[file("Payload/Tiny.app/Info.plist", &plist)]).unwrap_err();
        assert_eq!(refused.code, "wrong_target");
        assert!(refused.message.contains("IPA"));
    }

    #[test]
    fn refuses_zip_slip_names() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        for evil in [
            "../evil",
            "Tiny.app/../../evil",
            "/etc/evil",
            "Tiny.app/./x",
            "Tiny.app//x",
            "Tiny.app\\..\\x",
        ] {
            let refused =
                check(&[file("Tiny.app/Info.plist", &plist), file(evil, b"x")]).expect_err(evil);
            assert_eq!(refused.code, "invalid_app", "{evil}");
        }
    }

    #[test]
    fn refuses_writing_through_a_symlink_entry_whatever_its_case() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let refused = check(&[
            file("Tiny.app/Info.plist", &plist),
            link("Tiny.app/out", "/tmp"),
            file("Tiny.app/OUT/payload", b"x"),
        ])
        .unwrap_err();
        assert!(refused.message.contains("under a symlink"), "{refused:?}");
    }

    #[test]
    fn refuses_writing_under_a_link_or_file_whatever_host_the_zip_claims() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        for host in [0u16, 3, 19] {
            // The mode bits say link though the host is not Unix: still a link.
            let bytes = zip_from(
                &[
                    file("Tiny.app/Info.plist", &plist),
                    link("Tiny.app/out", "/tmp"),
                ],
                host,
            );
            let len = bytes.len() as u64;
            let entries = read_entries(&mut Cursor::new(bytes), len).unwrap();
            assert!(entries[1].symlink, "host {host}");
            // A plain file entry with something under it, with no mode at all.
            let plain = ZipEntry {
                name: "Tiny.app/out",
                data: b"/tmp",
                mode: 0,
            };
            let bytes = zip_from(
                &[
                    file("Tiny.app/Info.plist", &plist),
                    plain,
                    file("Tiny.app/out/payload", b"x"),
                ],
                host,
            );
            let len = bytes.len() as u64;
            let entries = read_entries(&mut Cursor::new(bytes), len).unwrap();
            let refused = check_entries(&entries, MAX_UNPACKED_BYTES).unwrap_err();
            assert!(
                refused.message.contains("under a symlink or file"),
                "{refused:?}"
            );
        }
        // A directory entry may have entries under it.
        assert!(check(&[
            file("Tiny.app/", b""),
            file("Tiny.app/Info.plist", &plist),
            file("Tiny.app/Frameworks/", b""),
            file("Tiny.app/Frameworks/x", b"x"),
        ])
        .is_ok());
    }

    #[test]
    fn refuses_a_name_twice_stray_files_two_apps_and_no_plist() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let twice = check(&[
            file("Tiny.app/Info.plist", &plist),
            file("Tiny.app/info.plist", &plist),
        ])
        .unwrap_err();
        assert!(twice.message.contains("twice"), "{twice:?}");
        let stray = check(&[file("Tiny.app/Info.plist", &plist), file("run.sh", b"x")]);
        assert!(stray.unwrap_err().message.contains("only the app"));
        let two = check(&[
            file("A.app/Info.plist", &plist),
            file("B.app/Info.plist", &plist),
        ]);
        assert!(two.unwrap_err().message.contains("more than one app"));
        let none = check(&[file("Tiny.app/Tiny", b"x")]);
        assert!(none.unwrap_err().message.contains("no Info.plist"));
    }

    #[test]
    fn refuses_more_than_the_cap_as_declared() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let bytes = zip(&[
            file("Tiny.app/Info.plist", &plist),
            file("Tiny.app/big", &[0; 64]),
        ]);
        let len = bytes.len() as u64;
        let entries = read_entries(&mut Cursor::new(bytes), len).unwrap();
        let refused = check_entries(&entries, 32).unwrap_err();
        assert!(
            refused.message.contains("unpacks to more than"),
            "{refused:?}"
        );
    }

    #[test]
    fn refuses_a_local_header_that_names_another_file() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let mut bytes = zip(&[
            file("Tiny.app/Info.plist", &plist),
            file("Tiny.app/aaaa", b"x"),
        ]);
        // Rename the second local header's file only: an extractor reading local headers would
        // write a name the central directory never showed.
        let at = bytes
            .windows(13)
            .position(|w| w == b"Tiny.app/aaaa")
            .unwrap();
        bytes[at..at + 13].copy_from_slice(b"Tiny.app/../x");
        let len = bytes.len() as u64;
        let refused = read_entries(&mut Cursor::new(bytes), len).unwrap_err();
        assert!(refused.message.contains("local header"), "{refused:?}");
    }

    #[test]
    fn refuses_what_is_not_a_zip() {
        let refused =
            read_entries(&mut Cursor::new(b"not a zip at all, honestly".to_vec()), 26).unwrap_err();
        assert_eq!(refused.code, "invalid_app");
    }

    #[test]
    fn links_are_judged_from_where_they_sit() {
        assert!(link_stays_inside(Path::new("A.app/x"), Path::new("y")));
        assert!(link_stays_inside(Path::new("A.app/F/x"), Path::new("../y")));
        assert!(!link_stays_inside(
            Path::new("A.app/x"),
            Path::new("../../y")
        ));
        assert!(!link_stays_inside(Path::new("A.app/x"), Path::new("/etc")));
    }

    #[cfg(unix)]
    #[test]
    fn checks_the_unpacked_tree_for_links_leaving_it_and_its_size() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Tiny.app");
        std::fs::create_dir(&app).unwrap();
        std::fs::write(app.join("Tiny"), [0u8; 100]).unwrap();
        std::os::unix::fs::symlink("Tiny", app.join("Inner")).unwrap();
        assert_eq!(check_tree(dir.path(), 1000), Ok(()));
        assert!(check_tree(dir.path(), 50).is_err());
        std::os::unix::fs::symlink("../../outside", app.join("Out")).unwrap();
        let refused = check_tree(dir.path(), 1000).unwrap_err();
        assert!(refused.message.contains("links outside"), "{refused:?}");
    }

    #[test]
    fn checks_the_bundle_id_and_platform() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Tiny.app");
        std::fs::create_dir(&app).unwrap();
        std::fs::write(
            app.join("Info.plist"),
            info_plist("dev.xenon.Tiny", "iPhoneSimulator"),
        )
        .unwrap();
        assert_eq!(check_bundle(&app, "dev.xenon.Tiny"), Ok(()));
        assert_eq!(
            check_bundle(&app, "dev.xenon.Other").unwrap_err().code,
            "invalid_app"
        );
        std::fs::write(
            app.join("Info.plist"),
            info_plist("dev.xenon.Tiny", "iPhoneOS"),
        )
        .unwrap();
        assert_eq!(
            check_bundle(&app, "dev.xenon.Tiny").unwrap_err().code,
            "wrong_target"
        );
    }

    #[test]
    fn a_temp_dir_is_private_and_goes_with_everything_in_it() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("unpack");
        {
            let dir = TempDir::create(path.clone()).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(dir.path()).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o700);
            }
            std::fs::create_dir(dir.path().join("X.app")).unwrap();
            std::fs::write(dir.path().join("X.app/f"), b"x").unwrap();
        }
        assert!(!path.exists());
    }

    /// The real extractor on this Mac: a link entry that leaves the directory is written by
    /// ditto, and the tree check refuses it afterwards.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn ditto_unpacks_a_checked_app_and_a_link_leaving_it_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let plist = info_plist("dev.xenon.Tiny", "iPhoneSimulator");
        let good = dir.path().join("good.zip");
        std::fs::write(
            &good,
            zip(&[
                file("Tiny.app/Info.plist", &plist),
                file("Tiny.app/Tiny", b"bin"),
                link("Tiny.app/Inner", "Tiny"),
            ]),
        )
        .unwrap();
        let out = TempDir::create(dir.path().join("good")).unwrap();
        let app = unpack(&good, out.path(), MAX_UNPACKED_BYTES).await.unwrap();
        assert_eq!(app, out.path().join("Tiny.app"));
        assert_eq!(check_bundle(&app, "dev.xenon.Tiny"), Ok(()));
        assert!(std::fs::symlink_metadata(app.join("Inner"))
            .unwrap()
            .file_type()
            .is_symlink());

        let evil = dir.path().join("evil.zip");
        std::fs::write(
            &evil,
            zip(&[
                file("Tiny.app/Info.plist", &plist),
                link("Tiny.app/Escape", "../../../etc"),
            ]),
        )
        .unwrap();
        let out = TempDir::create(dir.path().join("evil")).unwrap();
        let refused = unpack(&evil, out.path(), MAX_UNPACKED_BYTES)
            .await
            .unwrap_err();
        assert!(refused.message.contains("links outside"), "{refused:?}");
    }
}
