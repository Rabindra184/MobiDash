//! Installing an app-library build on an iOS simulator (XEN-188, docs/adr/0039).
//!
//! A simulator runs a `.app` built for it, which the library holds zipped (`X.app/` at the
//! archive's top, as `ditto -c -k --keepParent` makes it). A simulator app runs as the Node's
//! own macOS user, so installs are opt-in per Node ([`installs_enabled`],
//! `XENON_SIMULATOR_APP_INSTALL=1`), and the archive is never handed to an extractor. The Node
//! unpacks it itself, from the central directory only:
//!
//! 1. [`read_entries`] reads the central directory. [`check_entries`] refuses:
//!    - an IPA (`wrong_target`);
//!    - unsafe or non-ASCII names, names over 1024 bytes or 64 components;
//!    - a name twice, compared case-insensitively as APFS does;
//!    - an entry under any entry not named as a directory;
//!    - encrypted entries, or methods other than stored and deflate;
//!    - anything beside the bundle but `__MACOSX/`, which is never unpacked;
//!    - more than [`MAX_UNPACKED_BYTES`] declared.
//! 2. [`tile`] requires the local entries to cover the file exactly from offset 0 to the central
//!    directory, each local header agreeing with its central entry: nothing hidden between them.
//! 3. [`extract`] writes each entry into a private (0700) directory:
//!    - the free space must hold what is declared;
//!    - every entry must inflate to exactly its declared size and CRC-32;
//!    - a running count enforces the cap while writing;
//!    - files are 0644, or 0755 when the entry has an execute bit; directories are 0755;
//!    - a symlink whose target is absolute or contains `..` is refused;
//!    - every link must resolve inside the canonical root.
//! 4. [`check_tree`] walks the result again without following links, and [`check_bundle`]
//!    requires a regular Info.plist of at most 4 MiB naming the bundle id the Hub sent and the
//!    simulator.
//!
//! Only then `simctl install` runs. The directory goes however the command ends ([`TempDir`]),
//! and leftovers of a Node that died meanwhile are swept at its next start ([`sweep`]).

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tracing::warn;

/// Largest unpacked app; a real simulator build is tens to hundreds of MB.
pub const MAX_UNPACKED_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// Free space kept beside what an app declares it unpacks to.
const FREE_SPACE_MARGIN: u64 = 256 * 1024 * 1024;
/// Most entries in an archive; a large app has a few tens of thousands.
const MAX_ENTRIES: usize = 500_000;
const MAX_NAME_BYTES: usize = 1024;
const MAX_COMPONENTS: usize = 64;
/// Longest symlink target read from an entry.
const MAX_LINK_BYTES: u64 = 1024;
/// Largest Info.plist parsed.
pub const MAX_INFO_PLIST_BYTES: u64 = 4 * 1024 * 1024;
/// Largest central directory read.
const MAX_CENTRAL_DIRECTORY_BYTES: u64 = 64 * 1024 * 1024;
const EOCD_SEARCH: u64 = 22 + 0xffff;
const MACOS_METADATA: &str = "__MACOSX";

static INSTALLS: AtomicBool = AtomicBool::new(false);

/// Turn simulator app installs on or off for this Node (`XENON_SIMULATOR_APP_INSTALL=1`).
pub fn enable_installs(on: bool) {
    INSTALLS.store(on, Ordering::SeqCst);
}

/// Whether this Node installs library builds on its simulators. Off by default: an installed app
/// runs as the Node's macOS user (docs/adr/0039, docs/spec/security.md).
pub fn installs_enabled() -> bool {
    INSTALLS.load(Ordering::SeqCst)
}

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

fn io_failure(what: &str, e: std::io::Error) -> Refusal {
    refuse("install_failed", format!("{what}: {e}"))
}

/// One central-directory entry.
#[derive(Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub uncompressed: u64,
    pub compressed: u64,
    pub crc: u32,
    pub method: u16,
    pub flags: u16,
    /// The Unix mode in the external attributes (0 when none was written).
    pub mode: u32,
    pub symlink: bool,
    pub encrypted: bool,
    local_header: u64,
    /// Where the entry's data starts; set by [`tile`].
    data_offset: u64,
    name_bytes: Vec<u8>,
}

impl Entry {
    fn is_dir(&self) -> bool {
        self.name.ends_with('/')
    }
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

/// The entries of the zip `r` of `size` bytes, from its central directory, and where that
/// directory starts.
pub fn read_entries<R: Read + Seek>(r: &mut R, size: u64) -> Result<(Vec<Entry>, u64), Refusal> {
    if size < 22 {
        return Err(invalid("not a zip archive"));
    }
    let tail_len = size.min(EOCD_SEARCH);
    let tail = read_at(r, size - tail_len, tail_len as usize)?;
    let eocd = (0..=tail.len() - 22)
        .rev()
        .find(|&i| u32_at(&tail, i) == 0x0605_4b50)
        .ok_or_else(|| invalid("not a zip archive"))?;
    let eocd_at = size - tail_len + eocd as u64;
    // The end record and its comment close the file: nothing after them.
    if eocd_at + 22 + u16_at(&tail, eocd + 20) as u64 != size {
        return Err(invalid("bytes after the end of the zip archive"));
    }
    let mut count = u16_at(&tail, eocd + 10) as u64;
    let mut cd_size = u32_at(&tail, eocd + 12) as u64;
    let mut cd_offset = u32_at(&tail, eocd + 16) as u64;
    // Where the central directory must end: the end record, or the zip64 record before it.
    let mut cd_end = eocd_at;
    if count == 0xffff || cd_size == 0xffff_ffff || cd_offset == 0xffff_ffff {
        let locator_at = eocd_at
            .checked_sub(20)
            .ok_or_else(|| invalid("broken zip64 archive"))?;
        let locator = read_at(r, locator_at, 20)?;
        if u32_at(&locator, 0) != 0x0706_4b50 {
            return Err(invalid("broken zip64 archive"));
        }
        let record_at = u64_at(&locator, 8);
        let record = read_at(r, record_at, 56)?;
        if u32_at(&record, 0) != 0x0606_4b50
            || record_at.checked_add(12 + u64_at(&record, 4)) != Some(locator_at)
        {
            return Err(invalid("broken zip64 archive"));
        }
        cd_end = record_at;
        count = u64_at(&record, 32);
        cd_size = u64_at(&record, 40);
        cd_offset = u64_at(&record, 48);
    }
    if cd_size > MAX_CENTRAL_DIRECTORY_BYTES || count > MAX_ENTRIES as u64 {
        return Err(invalid("the archive lists too many files"));
    }
    if cd_offset.checked_add(cd_size) != Some(cd_end) {
        return Err(invalid(
            "the central directory does not end where the end record is",
        ));
    }
    let cd = read_at(r, cd_offset, cd_size as usize)?;
    let mut entries = Vec::with_capacity((count as usize).min(cd.len() / 46));
    let mut at = 0usize;
    for _ in 0..count {
        if at + 46 > cd.len() || u32_at(&cd, at) != 0x0201_4b50 {
            return Err(invalid("broken zip archive"));
        }
        let flags = u16_at(&cd, at + 8);
        let method = u16_at(&cd, at + 10);
        let crc = u32_at(&cd, at + 16);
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
        // A Unix mode in the high half of the external attributes says "link", whatever host
        // the archive claims: an extractor may honour the bits regardless.
        let mode = external >> 16;
        entries.push(Entry {
            name,
            uncompressed,
            compressed,
            crc,
            method,
            flags,
            mode,
            symlink: mode & 0o170000 == 0o120000,
            encrypted: flags & 1 != 0,
            local_header,
            data_offset: 0,
            name_bytes,
        });
        at = extra_end + comment_len;
    }
    Ok((entries, cd_offset))
}

/// Require the local entries to cover `[0, cd_offset)` exactly, in order, each local header
/// agreeing with its central entry; sets each entry's data offset.
pub fn tile<R: Read + Seek>(
    r: &mut R,
    entries: &mut [Entry],
    cd_offset: u64,
) -> Result<(), Refusal> {
    let mut order: Vec<usize> = (0..entries.len()).collect();
    order.sort_by_key(|&i| entries[i].local_header);
    let mut expect = 0u64;
    for i in order {
        let e = &mut entries[i];
        if e.local_header != expect {
            return Err(invalid(format!(
                "bytes at {expect} belong to no listed entry (hidden or overlapping data)"
            )));
        }
        let header = read_at(r, e.local_header, 30)?;
        if u32_at(&header, 0) != 0x0403_4b50 {
            return Err(invalid("broken zip archive"));
        }
        let flags = u16_at(&header, 6);
        let method = u16_at(&header, 8);
        let name_len = u16_at(&header, 26) as u64;
        let extra_len = u16_at(&header, 28) as u64;
        if name_len != e.name_bytes.len() as u64
            || read_at(r, e.local_header + 30, name_len as usize)? != e.name_bytes
        {
            return Err(invalid(format!(
                "{}: the local header names another file",
                e.name
            )));
        }
        if method != e.method || (flags & 0x8) != (e.flags & 0x8) {
            return Err(invalid(format!(
                "{}: the local header disagrees with the directory",
                e.name
            )));
        }
        let descriptor = flags & 0x8 != 0;
        if !descriptor {
            let crc = u32_at(&header, 14);
            let csize = u32_at(&header, 18) as u64;
            let usize_ = u32_at(&header, 22) as u64;
            let zip64 = csize == 0xffff_ffff || usize_ == 0xffff_ffff;
            if crc != e.crc || (!zip64 && (csize != e.compressed || usize_ != e.uncompressed)) {
                return Err(invalid(format!(
                    "{}: the local header disagrees with the directory",
                    e.name
                )));
            }
        }
        e.data_offset = e.local_header + 30 + name_len + extra_len;
        let mut end = e
            .data_offset
            .checked_add(e.compressed)
            .filter(|end| *end <= cd_offset)
            .ok_or_else(|| invalid("broken zip archive"))?;
        if descriptor {
            end += descriptor_len(r, e, end, cd_offset)?;
        }
        expect = end;
    }
    if expect != cd_offset {
        return Err(invalid(
            "bytes before the directory belong to no listed entry",
        ));
    }
    Ok(())
}

/// The length of the data descriptor at `at`: optional signature, CRC, then 32- or 64-bit sizes,
/// which must be the directory's.
fn descriptor_len<R: Read + Seek>(
    r: &mut R,
    e: &Entry,
    at: u64,
    cd_offset: u64,
) -> Result<u64, Refusal> {
    let room = (cd_offset - at).min(24) as usize;
    let bytes = read_at(r, at, room)?;
    for signed in [true, false] {
        let start = if signed { 4 } else { 0 };
        if signed && (bytes.len() < 4 || u32_at(&bytes, 0) != 0x0807_4b50) {
            continue;
        }
        for wide in [false, true] {
            let len = start + 4 + if wide { 16 } else { 8 };
            if bytes.len() < len || u32_at(&bytes, start) != e.crc {
                continue;
            }
            let (c, u) = if wide {
                (u64_at(&bytes, start + 4), u64_at(&bytes, start + 12))
            } else {
                (
                    u32_at(&bytes, start + 4) as u64,
                    u32_at(&bytes, start + 8) as u64,
                )
            };
            if c == e.compressed && u == e.uncompressed {
                return Ok(len as u64);
            }
        }
    }
    Err(invalid(format!(
        "{}: its data descriptor disagrees with the directory",
        e.name
    )))
}

/// The components of an entry name, or why it could write outside the directory or collide.
fn components(name: &str) -> Result<Vec<&str>, Refusal> {
    if name.is_empty() || name.len() > MAX_NAME_BYTES {
        return Err(invalid(format!(
            "an entry's name is empty or over {MAX_NAME_BYTES} bytes"
        )));
    }
    // Only printable ASCII: there is no Unicode normalisation here, so names that APFS would
    // treat as one (NFC and NFD forms) could not be told apart.
    if !name.bytes().all(|b| (0x20..0x7f).contains(&b)) {
        return Err(invalid(format!(
            "{}: only ASCII names are accepted",
            name.escape_default()
        )));
    }
    if name.starts_with('/') || name.contains('\\') {
        return Err(invalid(format!("unsafe entry name: {name}")));
    }
    let trimmed = name.strip_suffix('/').unwrap_or(name);
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.len() > MAX_COMPONENTS {
        return Err(invalid(format!(
            "{name}: more than {MAX_COMPONENTS} path components"
        )));
    }
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return Err(invalid(format!("unsafe entry name: {name}")));
    }
    Ok(parts)
}

/// What [`check_entries`] found: the bundle's directory name and the bytes it declares.
#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    pub bundle: String,
    pub declared: u64,
}

/// The most compressed bytes deflate needs for `size` bytes of data, with room to spare.
pub fn max_deflated(size: u64) -> u64 {
    size.saturating_add(size / 16_000).saturating_add(1024)
}

/// Check every entry of a zipped simulator `.app` (see the module comment).
pub fn check_entries(entries: &[Entry], cap: u64) -> Result<Plan, Refusal> {
    if entries.is_empty() {
        return Err(invalid("the archive is empty"));
    }
    let mut seen = HashSet::new();
    // Every entry not named as a directory: nothing may sit under one.
    let mut leaves = HashSet::new();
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
        if e.method != 0 && e.method != 8 {
            return Err(invalid(format!(
                "{} uses an unsupported compression method",
                e.name
            )));
        }
        // Deflate never needs more than this (stored blocks cost 5 bytes per 64 KiB); more is
        // padding such as empty blocks, decoding work that produces nothing.
        if e.method == 8 && e.compressed > max_deflated(e.uncompressed) {
            return Err(invalid(format!(
                "{}: {} compressed bytes for {} bytes of data",
                e.name, e.compressed, e.uncompressed
            )));
        }
        // ASCII only (above), so lowercasing is APFS's comparison.
        let key = parts.join("/").to_ascii_lowercase();
        if !seen.insert(key.clone()) {
            return Err(invalid(format!("the archive holds {} twice", e.name)));
        }
        if e.symlink || !e.is_dir() {
            leaves.insert(key);
        }
        if parts[0] == MACOS_METADATA {
            continue;
        }
        total = total.saturating_add(e.uncompressed);
        if total > cap {
            return Err(invalid(format!(
                "the app unpacks to more than {} MiB",
                cap / (1024 * 1024)
            )));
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
        if parts.len() == 2 && parts[1] == "Info.plist" && !e.symlink && !e.is_dir() {
            has_plist = true;
        }
    }
    // Writing through a link or a file: `X.app/l -> /etc`, then `X.app/l/passwd`. Each name's
    // ancestors are slices of its own key, so this is bounded by the names' total length.
    for e in entries {
        let key = e
            .name
            .strip_suffix('/')
            .unwrap_or(&e.name)
            .to_ascii_lowercase();
        for (at, _) in key.match_indices('/') {
            if leaves.contains(&key[..at]) {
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
    Ok(Plan {
        bundle,
        declared: total,
    })
}

// ── inflate (RFC 1951), after Mark Adler's puff.c ──

const CRC_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        table[i] = c;
        i += 1;
    }
    table
};

fn crc_update(crc: u32, data: &[u8]) -> u32 {
    let mut c = !crc;
    for &b in data {
        c = CRC_TABLE[((c ^ b as u32) & 0xff) as usize] ^ (c >> 8);
    }
    !c
}

/// Where inflated bytes go: a 32 KiB window kept for back-references, flushed to `sink`. The
/// entry may produce exactly `limit` bytes and the whole unpack no more than `budget`.
struct Out<'a> {
    window: Vec<u8>,
    produced: u64,
    limit: u64,
    budget: &'a mut u64,
    sink: &'a mut dyn Write,
    crc: u32,
    name: &'a str,
}

const WINDOW: usize = 32 * 1024;
const FLUSH_AT: usize = 1024 * 1024;

impl Out<'_> {
    fn take(&mut self, n: u64) -> Result<(), Refusal> {
        if self.produced + n > self.limit {
            return Err(invalid(format!(
                "{} inflates to more than its declared {} bytes",
                self.name, self.limit
            )));
        }
        if *self.budget < n {
            return Err(invalid("the app unpacks to more than its cap"));
        }
        self.produced += n;
        *self.budget -= n;
        Ok(())
    }

    fn push(&mut self, byte: u8) -> Result<(), Refusal> {
        self.take(1)?;
        self.window.push(byte);
        if self.window.len() >= FLUSH_AT {
            self.flush(WINDOW)?;
        }
        Ok(())
    }

    fn copy(&mut self, distance: usize, length: usize) -> Result<(), Refusal> {
        if distance == 0 || distance > self.window.len() {
            return Err(invalid(format!("{}: a distance too far back", self.name)));
        }
        for _ in 0..length {
            let byte = self.window[self.window.len() - distance];
            self.push(byte)?;
        }
        Ok(())
    }

    /// Write all but the last `keep` bytes.
    fn flush(&mut self, keep: usize) -> Result<(), Refusal> {
        if self.window.len() <= keep {
            return Ok(());
        }
        let cut = self.window.len() - keep;
        self.crc = crc_update(self.crc, &self.window[..cut]);
        self.sink
            .write_all(&self.window[..cut])
            .map_err(|e| io_failure("writing the app", e))?;
        self.window.drain(..cut);
        Ok(())
    }
}

/// The unpack's time limit and cancel flag, checked inside the inflate loops: decoding work is
/// not bounded by the output (empty blocks produce none).
pub struct Work {
    deadline: std::time::Instant,
    cancel: std::sync::Arc<AtomicBool>,
}

/// How long one unpack may take: well under cleanup's 180 s, which waits for the device lock
/// this runs under.
pub const UNPACK_LIMIT: std::time::Duration = std::time::Duration::from_secs(120);

impl Work {
    pub fn new(limit: std::time::Duration) -> (Work, std::sync::Arc<AtomicBool>) {
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        (
            Work {
                deadline: std::time::Instant::now() + limit,
                cancel: cancel.clone(),
            },
            cancel,
        )
    }

    fn check(&self) -> Result<(), Refusal> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(refuse("install_failed", "the install was cancelled"));
        }
        if std::time::Instant::now() >= self.deadline {
            return Err(invalid(format!(
                "unpacking the app took longer than {} s",
                UNPACK_LIMIT.as_secs()
            )));
        }
        Ok(())
    }
}

struct Bits<'w, R: Read> {
    input: R,
    buf: u32,
    count: u32,
    name: String,
    work: &'w Work,
    ticks: u32,
}

impl<R: Read> Bits<'_, R> {
    /// Count a unit of decoding work; every 4096 the limit and cancel flag are checked.
    fn tick(&mut self) -> Result<(), Refusal> {
        self.ticks = self.ticks.wrapping_add(1);
        if self.ticks.is_multiple_of(4096) {
            self.work.check()?;
        }
        Ok(())
    }

    fn byte(&mut self) -> Result<u8, Refusal> {
        let mut b = [0u8];
        self.input
            .read_exact(&mut b)
            .map_err(|_| invalid(format!("{}: compressed data ends early", self.name)))?;
        Ok(b[0])
    }

    fn bits(&mut self, need: u32) -> Result<u32, Refusal> {
        if need == 0 {
            return Ok(0);
        }
        let mut value = self.buf;
        while self.count < need {
            value |= (self.byte()? as u32) << self.count;
            self.count += 8;
        }
        self.buf = value >> need;
        self.count -= need;
        Ok(value & ((1u32 << need) - 1))
    }

    fn decode(&mut self, h: &Huffman) -> Result<usize, Refusal> {
        let (mut code, mut first, mut index) = (0i32, 0i32, 0i32);
        for len in 1..=MAX_BITS {
            code |= self.bits(1)? as i32;
            let count = h.count[len] as i32;
            if code - count < first {
                return Ok(h.symbol[(index + (code - first)) as usize] as usize);
            }
            index += count;
            first += count;
            first <<= 1;
            code <<= 1;
        }
        Err(invalid(format!(
            "{}: a code that decodes to nothing",
            self.name
        )))
    }
}

const MAX_BITS: usize = 15;

struct Huffman {
    count: [i16; MAX_BITS + 1],
    symbol: Vec<u16>,
}

/// The code for these lengths and what is left over: 0 complete, above 0 incomplete, below 0
/// over-subscribed.
fn huffman(lengths: &[u8]) -> (Huffman, i32) {
    let mut count = [0i16; MAX_BITS + 1];
    for &l in lengths {
        count[l as usize] += 1;
    }
    let mut h = Huffman {
        count,
        symbol: vec![0; lengths.len()],
    };
    if count[0] as usize == lengths.len() {
        return (h, 0);
    }
    let mut left = 1i32;
    for &n in &count[1..=MAX_BITS] {
        left <<= 1;
        left -= n as i32;
        if left < 0 {
            return (h, left);
        }
    }
    let mut offs = [0u16; MAX_BITS + 1];
    for len in 1..MAX_BITS {
        offs[len + 1] = offs[len] + count[len] as u16;
    }
    for (sym, &l) in lengths.iter().enumerate() {
        if l != 0 {
            h.symbol[offs[l as usize] as usize] = sym as u16;
            offs[l as usize] += 1;
        }
    }
    (h, left)
}

const LBASE: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];
const LEXT: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DBASE: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DEXT: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];

fn codes<R: Read>(
    bits: &mut Bits<'_, R>,
    out: &mut Out,
    lencode: &Huffman,
    distcode: &Huffman,
) -> Result<(), Refusal> {
    loop {
        bits.tick()?;
        let sym = bits.decode(lencode)?;
        if sym < 256 {
            out.push(sym as u8)?;
        } else if sym == 256 {
            return Ok(());
        } else {
            let sym = sym - 257;
            if sym >= 29 {
                return Err(invalid(format!("{}: a bad length code", out.name)));
            }
            let len = LBASE[sym] as usize + bits.bits(LEXT[sym] as u32)? as usize;
            let dsym = bits.decode(distcode)?;
            if dsym >= 30 {
                return Err(invalid(format!("{}: a bad distance code", out.name)));
            }
            let dist = DBASE[dsym] as usize + bits.bits(DEXT[dsym] as u32)? as usize;
            out.copy(dist, len)?;
        }
    }
}

/// The fixed codes, built once: an archive of empty fixed blocks must not rebuild them per block.
fn fixed_codes() -> &'static (Huffman, Huffman) {
    static FIXED: std::sync::OnceLock<(Huffman, Huffman)> = std::sync::OnceLock::new();
    FIXED.get_or_init(build_fixed_codes)
}

fn build_fixed_codes() -> (Huffman, Huffman) {
    let mut lengths = [0u8; 288];
    for (i, l) in lengths.iter_mut().enumerate() {
        *l = match i {
            0..=143 => 8,
            144..=255 => 9,
            256..=279 => 7,
            _ => 8,
        };
    }
    (huffman(&lengths).0, huffman(&[5u8; 30]).0)
}

fn dynamic_codes<R: Read>(bits: &mut Bits<'_, R>) -> Result<(Huffman, Huffman), Refusal> {
    const ORDER: [usize; 19] = [
        16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ];
    let name = bits.name.clone();
    let bad = |what: &str| invalid(format!("{name}: {what}"));
    let nlen = bits.bits(5)? as usize + 257;
    let ndist = bits.bits(5)? as usize + 1;
    let ncode = bits.bits(4)? as usize + 4;
    if nlen > 286 || ndist > 30 {
        return Err(bad("bad dynamic block counts"));
    }
    let mut lengths = [0u8; 320];
    for &at in ORDER.iter().take(ncode) {
        lengths[at] = bits.bits(3)? as u8;
    }
    let (lencode, left) = huffman(&lengths[..19]);
    if left != 0 {
        return Err(bad("an incomplete code-length code"));
    }
    let mut index = 0;
    let mut fresh = [0u8; 320];
    while index < nlen + ndist {
        let sym = bits.decode(&lencode)?;
        if sym < 16 {
            fresh[index] = sym as u8;
            index += 1;
        } else {
            let (value, repeat) = match sym {
                16 => {
                    if index == 0 {
                        return Err(bad("a repeat with nothing before it"));
                    }
                    (fresh[index - 1], 3 + bits.bits(2)? as usize)
                }
                17 => (0, 3 + bits.bits(3)? as usize),
                _ => (0, 11 + bits.bits(7)? as usize),
            };
            if index + repeat > nlen + ndist {
                return Err(bad("too many lengths"));
            }
            fresh[index..index + repeat].fill(value);
            index += repeat;
        }
    }
    if fresh[256] == 0 {
        return Err(bad("no end-of-block code"));
    }
    let (lencode, left) = huffman(&fresh[..nlen]);
    // As puff.c: incomplete only for a single code of length 1.
    if left < 0 || (left > 0 && nlen != (lencode.count[0] + lencode.count[1]) as usize) {
        return Err(bad("an incomplete literal/length code"));
    }
    let (distcode, left) = huffman(&fresh[nlen..nlen + ndist]);
    if left < 0 || (left > 0 && ndist != (distcode.count[0] + distcode.count[1]) as usize) {
        return Err(bad("an incomplete distance code"));
    }
    Ok((lencode, distcode))
}

/// Inflate a raw deflate stream from `input` into `out`.
fn inflate<R: Read>(bits: &mut Bits<'_, R>, out: &mut Out) -> Result<(), Refusal> {
    loop {
        bits.tick()?;
        let last = bits.bits(1)?;
        match bits.bits(2)? {
            0 => {
                bits.buf = 0;
                bits.count = 0;
                let mut head = [0u8; 4];
                for b in head.iter_mut() {
                    *b = bits.byte()?;
                }
                let len = u16::from_le_bytes([head[0], head[1]]);
                if len != !u16::from_le_bytes([head[2], head[3]]) {
                    return Err(invalid(format!("{}: a bad stored block", out.name)));
                }
                for _ in 0..len {
                    bits.tick()?;
                    let b = bits.byte()?;
                    out.push(b)?;
                }
            }
            1 => {
                let (l, d) = fixed_codes();
                codes(bits, out, l, d)?;
            }
            2 => {
                let (l, d) = dynamic_codes(bits)?;
                codes(bits, out, &l, &d)?;
            }
            _ => return Err(invalid(format!("{}: a bad block type", out.name))),
        }
        if last == 1 {
            return Ok(());
        }
    }
}

/// Unpack one entry's data into `sink`: exactly its declared size and CRC-32, its compressed
/// bytes all used, and no more than `budget` in all.
fn unpack_entry(
    file: &File,
    e: &Entry,
    sink: &mut dyn Write,
    budget: &mut u64,
    work: &Work,
) -> Result<(), Refusal> {
    work.check()?;
    let mut handle = file;
    handle
        .seek(SeekFrom::Start(e.data_offset))
        .map_err(|err| io_failure("reading the app", err))?;
    let mut reader = BufReader::new(handle.take(e.compressed));
    let mut out = Out {
        window: Vec::with_capacity(WINDOW * 2),
        produced: 0,
        limit: e.uncompressed,
        budget,
        sink,
        crc: 0,
        name: &e.name,
    };
    if e.method == 0 {
        if e.compressed != e.uncompressed {
            return Err(invalid(format!("{}: stored sizes differ", e.name)));
        }
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = reader
                .read(&mut chunk)
                .map_err(|err| io_failure("reading the app", err))?;
            if n == 0 {
                break;
            }
            work.check()?;
            out.take(n as u64)?;
            out.crc = crc_update(out.crc, &chunk[..n]);
            out.sink
                .write_all(&chunk[..n])
                .map_err(|err| io_failure("writing the app", err))?;
        }
    } else {
        let mut bits = Bits {
            input: &mut reader,
            buf: 0,
            count: 0,
            name: e.name.clone(),
            work,
            ticks: 0,
        };
        inflate(&mut bits, &mut out)?;
        out.flush(0)?;
        if !reader.buffer().is_empty() || reader.get_ref().limit() != 0 {
            return Err(invalid(format!(
                "{}: bytes after the end of its compressed data",
                e.name
            )));
        }
    }
    if out.produced != e.uncompressed {
        return Err(invalid(format!(
            "{}: {} bytes, not the declared {}",
            e.name, out.produced, e.uncompressed
        )));
    }
    if out.crc != e.crc {
        return Err(invalid(format!("{}: its CRC-32 differs", e.name)));
    }
    Ok(())
}

/// Bytes free for an unprivileged user on the file system holding `path`.
#[cfg(unix)]
fn free_bytes(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: a valid NUL-terminated path and a zeroed struct for the call to fill.
    if unsafe { libc::statvfs(c.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

#[cfg(not(unix))]
fn free_bytes(_: &Path) -> Option<u64> {
    None
}

/// Refuse when the file system holding `dest` cannot take `needed` bytes and a margin.
pub fn check_space(dest: &Path, needed: u64) -> Result<(), Refusal> {
    if let Some(free) = free_bytes(dest) {
        if free < needed.saturating_add(FREE_SPACE_MARGIN) {
            return Err(refuse(
                "install_failed",
                format!(
                    "not enough free space to unpack the app: {} MiB declared, {} MiB free",
                    needed / (1024 * 1024),
                    free / (1024 * 1024)
                ),
            ));
        }
    }
    Ok(())
}

/// `rel` under `root`, its directories made (0755) as real directories, never through a link.
fn make_parents(root: &Path, parts: &[&str]) -> Result<PathBuf, Refusal> {
    let mut at = root.to_path_buf();
    for part in parts {
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_dir() => {}
            Ok(_) => {
                return Err(invalid(format!(
                    "{} is not a directory",
                    at.strip_prefix(root).unwrap_or(&at).display()
                )))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut builder = std::fs::DirBuilder::new();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    builder.mode(0o755);
                }
                builder
                    .create(&at)
                    .map_err(|e| io_failure("unpacking the app", e))?;
            }
            Err(e) => return Err(io_failure("unpacking the app", e)),
        }
    }
    Ok(at)
}

/// A symlink target the Node will create: relative, without `..`, short and printable.
fn safe_link_target(target: &[u8]) -> bool {
    !target.is_empty()
        && target.len() as u64 <= MAX_LINK_BYTES
        && target.iter().all(|b| (0x20..0x7f).contains(b))
        && target[0] != b'/'
        && !target.windows(2).any(|w| w == b"..")
}

/// Unpack the checked, tiled archive `zip` into the empty directory `dest`; returns the
/// bundle's path. See the module comment for every rule.
pub fn extract(zip: &Path, dest: &Path, cap: u64, work: &Work) -> Result<PathBuf, Refusal> {
    let file = File::open(zip).map_err(|e| io_failure("reading the app", e))?;
    let size = file
        .metadata()
        .map_err(|e| io_failure("reading the app", e))?
        .len();
    let mut handle = &file;
    let (mut entries, cd_offset) = read_entries(&mut handle, size)?;
    let plan = check_entries(&entries, cap)?;
    tile(&mut handle, &mut entries, cd_offset)?;
    check_space(dest, plan.declared)?;
    let mut budget = plan.declared.min(cap);
    let mut links = Vec::new();
    for e in &entries {
        let parts = components(&e.name)?;
        // macOS's AppleDouble metadata is never needed to install an app.
        if parts[0] == MACOS_METADATA {
            continue;
        }
        let (parent, leaf) = parts.split_at(parts.len() - 1);
        let dir = make_parents(dest, parent)?;
        let path = dir.join(leaf[0]);
        if e.symlink {
            if e.uncompressed > MAX_LINK_BYTES {
                return Err(invalid(format!("{}: a symlink target too long", e.name)));
            }
            let mut target = Vec::new();
            unpack_entry(&file, e, &mut target, &mut budget, work)?;
            if !safe_link_target(&target) {
                return Err(invalid(format!(
                    "{}: a symlink to an absolute path or through ..",
                    e.name
                )));
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(
                std::ffi::OsStr::new(std::str::from_utf8(&target).unwrap_or_default()),
                &path,
            )
            .map_err(|err| io_failure("unpacking the app", err))?;
            links.push(path);
        } else if e.is_dir() {
            make_parents(dest, &parts)?;
        } else {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options
                    .mode(if e.mode & 0o111 != 0 { 0o755 } else { 0o644 })
                    .custom_flags(libc::O_NOFOLLOW);
            }
            let mut out = options
                .open(&path)
                .map_err(|err| io_failure("unpacking the app", err))?;
            unpack_entry(&file, e, &mut out, &mut budget, work)?;
        }
    }
    // Each link resolves, and inside the root: a chain of relative links can still climb out.
    let root = std::fs::canonicalize(dest).map_err(|e| io_failure("unpacking the app", e))?;
    for link in links {
        let resolved = std::fs::canonicalize(&link).map_err(|_| {
            invalid(format!(
                "{} points at nothing inside the app",
                link.strip_prefix(dest).unwrap_or(&link).display()
            ))
        })?;
        if !resolved.starts_with(&root) {
            return Err(invalid(format!(
                "{} links outside the app",
                link.strip_prefix(dest).unwrap_or(&link).display()
            )));
        }
    }
    check_tree(dest, cap)?;
    Ok(dest.join(plan.bundle))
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

/// The unpacked bundle at `app`: a real directory whose Info.plist, a regular file of at most
/// 4 MiB, names `package_id` and the simulator among its platforms. Blocking: call it off the
/// runtime.
pub fn check_bundle(app: &Path, package_id: &str) -> Result<(), Refusal> {
    let meta = std::fs::symlink_metadata(app)
        .map_err(|_| invalid("the unpacked archive holds no .app"))?;
    if !meta.file_type().is_dir() {
        return Err(invalid("the .app is not a directory"));
    }
    let plist_path = app.join("Info.plist");
    let plist_meta =
        std::fs::symlink_metadata(&plist_path).map_err(|_| invalid("the app has no Info.plist"))?;
    if !plist_meta.file_type().is_file() {
        return Err(invalid("the app's Info.plist is not a regular file"));
    }
    if plist_meta.len() > MAX_INFO_PLIST_BYTES {
        return Err(invalid("the app's Info.plist is over 4 MiB"));
    }
    let file = File::open(&plist_path)
        .map_err(|e| invalid(format!("the app's Info.plist cannot be read: {e}")))?;
    let info = read_info_keys(BufReader::new(file))?;
    let id = info.bundle_id.unwrap_or_default();
    if id != package_id {
        return Err(invalid(format!(
            "the app is {id}, not {package_id} as the library says"
        )));
    }
    if !info.platforms.iter().any(|p| p == "iPhoneSimulator") {
        return Err(refuse(
            "wrong_target",
            "the app is not built for the simulator (no iPhoneSimulator in CFBundleSupportedPlatforms)",
        ));
    }
    Ok(())
}

/// Deepest nesting read in an Info.plist.
const MAX_PLIST_DEPTH: usize = 32;
/// Most events read from an Info.plist; a binary one can repeat shared objects without end.
const MAX_PLIST_EVENTS: usize = 200_000;

/// The two top-level keys the install needs.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct InfoKeys {
    pub bundle_id: Option<String>,
    /// `CFBundleSupportedPlatforms`, a string or an array of strings.
    pub platforms: Vec<String>,
}

/// Read `CFBundleIdentifier` and `CFBundleSupportedPlatforms` from a property list, XML or
/// binary, as a stream of events: never a whole value, at most [`MAX_PLIST_DEPTH`] deep and
/// [`MAX_PLIST_EVENTS`] events, so neither nesting nor shared references can exhaust the stack
/// or memory.
pub fn read_info_keys<R: Read + Seek>(input: R) -> Result<InfoKeys, Refusal> {
    use plist::stream::{Event, Reader};
    let bad = |what: &str| invalid(format!("the app's Info.plist {what}"));
    let mut keys = InfoKeys::default();
    let mut depth = 0usize;
    // At depth 1: the key whose value comes next.
    let mut key: Option<String> = None;
    // Inside CFBundleSupportedPlatforms (depth 2).
    let mut in_platforms = false;
    for (n, event) in Reader::new(input).enumerate() {
        if n >= MAX_PLIST_EVENTS {
            return Err(bad("is too large to read"));
        }
        let event = event.map_err(|e| bad(&format!("cannot be read: {e}")))?;
        match event {
            Event::StartDictionary(_) | Event::StartArray(_) => {
                let array = matches!(event, Event::StartArray(_));
                if depth == 0 && array {
                    return Err(bad("is not a dictionary"));
                }
                if depth == 1 {
                    let Some(k) = key.take() else {
                        return Err(bad("has a value without a key"));
                    };
                    in_platforms = array && k == "CFBundleSupportedPlatforms";
                }
                depth += 1;
                if depth > MAX_PLIST_DEPTH {
                    return Err(bad("is nested too deep"));
                }
            }
            Event::EndCollection => {
                depth = depth
                    .checked_sub(1)
                    .ok_or_else(|| bad("closes more than it opens"))?;
                if depth <= 1 {
                    in_platforms = false;
                }
                if depth == 0 {
                    return Ok(keys);
                }
            }
            Event::String(text) => match depth {
                0 => return Err(bad("is not a dictionary")),
                1 => match key.take() {
                    None => key = Some(text.into_owned()),
                    Some(k) if k == "CFBundleIdentifier" => {
                        keys.bundle_id = Some(text.into_owned())
                    }
                    Some(k) if k == "CFBundleSupportedPlatforms" => {
                        keys.platforms = vec![text.into_owned()]
                    }
                    Some(_) => {}
                },
                2 if in_platforms => {
                    if keys.platforms.len() >= 64 {
                        return Err(bad("lists too many platforms"));
                    }
                    keys.platforms.push(text.into_owned());
                }
                _ => {}
            },
            _ => match depth {
                0 => return Err(bad("is not a dictionary")),
                1 if key.take().is_none() => return Err(bad("has a key that is not a string")),
                _ => {}
            },
        }
    }
    Err(bad("ends before its dictionary does"))
}

/// Give the owner full access to every directory under `path`, without following links, so a
/// tree with a read-only directory can be removed.
fn make_removable(path: &Path) {
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(meta) = std::fs::symlink_metadata(&dir) else {
            continue;
        };
        if !meta.file_type().is_dir() {
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        }
        if let Ok(listing) = std::fs::read_dir(&dir) {
            stack.extend(listing.flatten().map(|item| item.path()));
        }
    }
}

/// Remove a directory tree, read-only directories included; a failure is logged.
fn remove_tree(path: &Path) {
    make_removable(path);
    if let Err(e) = std::fs::remove_dir_all(path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            warn!(path = %path.display(), error = %e, "cannot remove an unpacked app");
        }
    }
}

/// A private directory, removed with everything in it however the command ends.
pub struct TempDir(PathBuf);

impl TempDir {
    pub fn create(path: PathBuf) -> std::io::Result<TempDir> {
        remove_tree(&path);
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
        remove_tree(&self.0);
    }
}

/// At Node start: remove what a Node that died mid-install left in its app directory, unpacked
/// trees (`*.d`) and downloads (`*.apk`, `*.ipa`, `*.zip`).
pub fn sweep(dir: &Path) {
    let Ok(listing) = std::fs::read_dir(dir) else {
        return;
    };
    for item in listing.flatten() {
        let path = item.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        let name = item.file_name().to_string_lossy().to_string();
        if meta.file_type().is_dir() && name.ends_with(".d") {
            remove_tree(&path);
        } else if !meta.file_type().is_dir()
            && [".apk", ".ipa", ".zip"].iter().any(|x| name.ends_with(x))
        {
            if let Err(e) = std::fs::remove_file(&path) {
                warn!(path = %path.display(), error = %e, "cannot remove a stale download");
            }
        }
    }
}

/// Unpack and check the archive `zip` into `dest` off the runtime; returns the bundle's path once
/// [`check_bundle`] has passed for `package_id`.
pub async fn unpack(
    zip: &Path,
    dest: &Path,
    cap: u64,
    package_id: &str,
) -> Result<PathBuf, Refusal> {
    let (zip, dest, package) = (
        zip.to_path_buf(),
        dest.to_path_buf(),
        package_id.to_string(),
    );
    let (work, cancel) = Work::new(UNPACK_LIMIT);
    // Dropping this future (the command abandoned) stops the blocking unpack at its next check.
    struct CancelOnDrop(std::sync::Arc<AtomicBool>);
    impl Drop for CancelOnDrop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Relaxed);
        }
    }
    let _cancel = CancelOnDrop(cancel);
    tokio::task::spawn_blocking(move || {
        let app = extract(&zip, &dest, cap, &work)?;
        check_bundle(&app, &package)?;
        Ok(app)
    })
    .await
    .map_err(|e| refuse("install_failed", format!("unpacking the app: {e}")))?
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Cursor;

    pub(crate) fn crc32(data: &[u8]) -> u32 {
        crc_update(0, data)
    }

    /// One entry of a test zip: `data` as stored, or `deflated` raw deflate bytes standing for
    /// `data`; `declared` overrides the uncompressed size written.
    pub(crate) struct ZipEntry<'a> {
        pub name: &'a str,
        pub data: &'a [u8],
        pub mode: u32,
        pub deflated: Option<&'a [u8]>,
        pub declared: Option<u32>,
        /// Bytes written before this entry's local header, listed nowhere.
        pub hidden_before: &'a [u8],
    }

    pub(crate) fn file<'a>(name: &'a str, data: &'a [u8]) -> ZipEntry<'a> {
        ZipEntry {
            name,
            data,
            mode: 0o100644,
            deflated: None,
            declared: None,
            hidden_before: b"",
        }
    }

    pub(crate) fn link<'a>(name: &'a str, target: &'a str) -> ZipEntry<'a> {
        ZipEntry {
            mode: 0o120777,
            ..file(name, target.as_bytes())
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
            out.extend(e.hidden_before);
            let offset = out.len() as u32;
            let crc = crc32(e.data);
            let (method, body) = match e.deflated {
                Some(d) => (8u16, d),
                None => (0u16, e.data),
            };
            let declared = e.declared.unwrap_or(e.data.len() as u32);
            let common = |v: &mut Vec<u8>| {
                v.extend(0u16.to_le_bytes()); // flags
                v.extend(method.to_le_bytes());
                v.extend(0u32.to_le_bytes()); // time and date
                v.extend(crc.to_le_bytes());
                v.extend((body.len() as u32).to_le_bytes());
                v.extend(declared.to_le_bytes());
                v.extend((e.name.len() as u16).to_le_bytes());
                v.extend(0u16.to_le_bytes()); // extra
            };
            out.extend(0x0403_4b50u32.to_le_bytes());
            out.extend(20u16.to_le_bytes());
            common(&mut out);
            out.extend(e.name.as_bytes());
            out.extend(body);
            central.extend(0x0201_4b50u32.to_le_bytes());
            central.extend((host << 8 | 20).to_le_bytes());
            central.extend(20u16.to_le_bytes());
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

    fn check(entries: &[ZipEntry]) -> Result<Plan, Refusal> {
        let bytes = zip(entries);
        let len = bytes.len() as u64;
        check_entries(
            &read_entries(&mut Cursor::new(bytes), len)?.0,
            MAX_UNPACKED_BYTES,
        )
    }

    /// Write `entries` as a zip and extract it into a fresh directory.
    fn unpack_zip(bytes: &[u8], cap: u64) -> (tempfile::TempDir, Result<PathBuf, Refusal>) {
        let dir = tempfile::tempdir().unwrap();
        let zip = dir.path().join("app.zip");
        std::fs::write(&zip, bytes).unwrap();
        let dest = dir.path().join("out");
        std::fs::create_dir(&dest).unwrap();
        let result = extract(&zip, &dest, cap, &Work::new(UNPACK_LIMIT).0);
        (dir, result)
    }

    const FIXED: [u8; 22] = [
        203, 72, 205, 201, 201, 87, 200, 64, 39, 117, 20, 138, 51, 115, 75, 115, 18, 75, 242, 139,
        20, 1,
    ];
    const FIXED_TEXT: &[u8] = b"hello hello hello hello, simulator!";
    /// 400 words joined by spaces, 2096 bytes, CRC-32 3683552397: a dynamic-Huffman block.
    const DYNAMIC_HEX: &str = "7d95518ec2300c44afd2ab15510112043e1669b5a787c4c4f36c77f968441cc799cc4c4cbb1fb7e5b4de6eeb727e1e96\
f5fa38afcb61fbf90cad2f5bf0b85ddf0124f4fcfe8d89ad7a1c69dca72546edf8dfaddddbc8b0f9d86c41046cdf8025\
942cf977798c2223a54ffa372656cbb2ac2240dba2e7f61f16d22982d644da3c0e171eab1a260615d25940afa08800fb\
8e0c5cf418af4eb22c3225f2b322686ed0dc4fee3f48172af0104ad92b534e1b29b357c76db477020ede8a1c4334290e\
80200df47e491055441e05947853cef9c125f90c49ca6bc2c10ca30e00c06fd847de859e73b78b15dfb7182a7abe5ed6\
2ecf05843ce825e28bc91ab9fe9e31e52df6223d32ae7e8121a6425a1d59ad4a0e0a1fb919d916a74a0bd9c01533c7f4\
e6a3bd680fc2c27dc4b64fa185f49554bc591421f09f654f7dbd981cd4b389e8dc509ddd420076fa4cb2201c1c5aa9fe\
4c20966c0704784fb515fddffe92c75025b7b2b284400683a86ee10c104de974044c0894a71a3a7763f0c9521cf35377\
777eb47c01";

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    fn inflate_all(deflated: &[u8], limit: u64) -> Result<Vec<u8>, Refusal> {
        inflate_with(deflated, limit, &Work::new(UNPACK_LIMIT).0)
    }

    fn inflate_with(deflated: &[u8], limit: u64, work: &Work) -> Result<Vec<u8>, Refusal> {
        let mut sink = Vec::new();
        let mut budget = u64::MAX;
        let mut out = Out {
            window: Vec::new(),
            produced: 0,
            limit,
            budget: &mut budget,
            sink: &mut sink,
            crc: 0,
            name: "t",
        };
        let mut bits = Bits {
            input: Cursor::new(deflated),
            buf: 0,
            count: 0,
            name: "t".into(),
            work,
            ticks: 0,
        };
        inflate(&mut bits, &mut out)?;
        out.flush(0)?;
        Ok(sink)
    }

    #[test]
    fn inflates_fixed_dynamic_and_stored_blocks() {
        assert_eq!(inflate_all(&FIXED, 1000).unwrap(), FIXED_TEXT);
        let dynamic = inflate_all(&hex(DYNAMIC_HEX), 10_000).unwrap();
        assert_eq!(dynamic.len(), 2096);
        assert_eq!(crc32(&dynamic), 3683552397);
        let mut stored = vec![1u8, 35, 0, 220, 255];
        stored.extend(FIXED_TEXT);
        assert_eq!(inflate_all(&stored, 1000).unwrap(), FIXED_TEXT);
        // A truncated stream is refused, never padded.
        assert!(inflate_all(&FIXED[..10], 1000).is_err());
    }

    #[test]
    fn extracts_deflated_and_stored_entries_with_fixed_modes() {
        let plist = info_plist("dev.example.Tiny", "iPhoneSimulator");
        let bytes = zip(&[
            file("Tiny.app/", b""),
            file("Tiny.app/Info.plist", &plist),
            ZipEntry {
                mode: 0o104777, // setuid, world-writable: never kept
                deflated: Some(&FIXED),
                ..file("Tiny.app/Tiny", FIXED_TEXT)
            },
            ZipEntry {
                mode: 0o100666,
                ..file("Tiny.app/data.txt", b"data")
            },
            link("Tiny.app/Current", "Tiny"),
            file("__MACOSX/Tiny.app/._Tiny", b"meta"),
        ]);
        let (_dir, result) = unpack_zip(&bytes, MAX_UNPACKED_BYTES);
        let app = result.unwrap();
        assert_eq!(std::fs::read(app.join("Tiny")).unwrap(), FIXED_TEXT);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode =
                |p: &str| std::fs::metadata(app.join(p)).unwrap().permissions().mode() & 0o7777;
            assert_eq!(mode("Tiny"), 0o755);
            assert_eq!(mode("data.txt"), 0o644);
            assert_eq!(
                std::fs::metadata(&app).unwrap().permissions().mode() & 0o777,
                0o755
            );
        }
        assert!(std::fs::symlink_metadata(app.join("Current"))
            .unwrap()
            .file_type()
            .is_symlink());
        // macOS's metadata is never unpacked.
        assert!(!app.parent().unwrap().join("__MACOSX").exists());
        assert_eq!(check_bundle(&app, "dev.example.Tiny"), Ok(()));
    }

    #[test]
    fn refuses_a_hidden_local_entry_and_trailing_bytes() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let hidden = zip(&[
            file("Tiny.app/Info.plist", &plist),
            ZipEntry {
                hidden_before: b"PK\x03\x04 a local entry the directory never lists",
                ..file("Tiny.app/x", b"x")
            },
        ]);
        let (_dir, result) = unpack_zip(&hidden, MAX_UNPACKED_BYTES);
        let refused = result.unwrap_err();
        assert!(
            refused.message.contains("belong to no listed entry"),
            "{refused:?}"
        );
        // Bytes between the last entry and the directory.
        let mut tail = zip(&[file("Tiny.app/Info.plist", &plist)]);
        let cd_at = tail.windows(4).position(|w| w == b"PK\x01\x02").unwrap();
        tail.insert(cd_at, 0);
        let cd_field = tail.len() - 6;
        let cd = u32::from_le_bytes(tail[cd_field..cd_field + 4].try_into().unwrap()) + 1;
        tail[cd_field..cd_field + 4].copy_from_slice(&cd.to_le_bytes());
        let (_dir, result) = unpack_zip(&tail, MAX_UNPACKED_BYTES);
        assert!(result
            .unwrap_err()
            .message
            .contains("belong to no listed entry"));
    }

    #[test]
    fn refuses_a_zip_bomb_declared_small_while_writing() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        // The fixed stream inflates to 35 bytes; the directory says 10.
        let bomb = zip(&[
            file("Tiny.app/Info.plist", &plist),
            ZipEntry {
                deflated: Some(&FIXED),
                declared: Some(10),
                ..file("Tiny.app/Tiny", FIXED_TEXT)
            },
        ]);
        let (dir, result) = unpack_zip(&bomb, MAX_UNPACKED_BYTES);
        let refused = result.unwrap_err();
        assert!(
            refused.message.contains("more than its declared 10"),
            "{refused:?}"
        );
        let written = std::fs::metadata(dir.path().join("out/Tiny.app/Tiny")).unwrap();
        assert!(written.len() <= 10);
        // The cap holds as declared too.
        let (_dir, result) = unpack_zip(&bomb, 64);
        assert!(result.unwrap_err().message.contains("unpacks to more than"));
    }

    #[test]
    fn refuses_a_crc_mismatch() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let mut bytes = zip(&[
            file("Tiny.app/Info.plist", &plist),
            file("Tiny.app/x", b"abc"),
        ]);
        // Change the stored data after its CRC was written.
        let at = bytes.windows(3).position(|w| w == b"abc").unwrap();
        bytes[at] = b'X';
        let (_dir, result) = unpack_zip(&bytes, MAX_UNPACKED_BYTES);
        assert!(result.unwrap_err().message.contains("CRC-32"));
    }

    #[test]
    fn refuses_links_through_dotdot_or_absolute_and_a_chain_out() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        for (name, target) in [
            ("Tiny.app/up", "../.."),
            ("Tiny.app/abs", "/etc/passwd"),
            ("Tiny.app/sneaky", "Frameworks/../../x"),
        ] {
            let bytes = zip(&[file("Tiny.app/Info.plist", &plist), link(name, target)]);
            let (_dir, result) = unpack_zip(&bytes, MAX_UNPACKED_BYTES);
            let refused = result.unwrap_err();
            assert!(
                refused.message.contains("absolute path or through .."),
                "{refused:?}"
            );
        }
        // `up -> ../..` in steps: each link alone has no `..`; a loop resolves to nothing.
        let bytes = zip(&[
            file("Tiny.app/Info.plist", &plist),
            link("Tiny.app/a", "b"),
            link("Tiny.app/b", "a"),
        ]);
        let (_dir, result) = unpack_zip(&bytes, MAX_UNPACKED_BYTES);
        assert!(result.unwrap_err().message.contains("points at nothing"));
    }

    #[test]
    fn a_0500_directory_entry_is_made_0755_and_removed_with_its_temp_dir() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let bytes = zip(&[
            ZipEntry {
                mode: 0o040500,
                ..file("Tiny.app/", b"")
            },
            file("Tiny.app/Info.plist", &plist),
        ]);
        let parent = tempfile::tempdir().unwrap();
        let zip_path = parent.path().join("a.zip");
        std::fs::write(&zip_path, &bytes).unwrap();
        let path = parent.path().join("x.d");
        {
            let dir = TempDir::create(path.clone()).unwrap();
            let app = extract(
                &zip_path,
                dir.path(),
                MAX_UNPACKED_BYTES,
                &Work::new(UNPACK_LIMIT).0,
            )
            .unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    std::fs::metadata(&app).unwrap().permissions().mode() & 0o777,
                    0o755
                );
                // And a directory made read-only by anything else still goes.
                std::fs::set_permissions(&app, std::fs::Permissions::from_mode(0o500)).unwrap();
            }
        }
        assert!(!path.exists());
    }

    #[test]
    fn sweeps_leftover_unpacks_and_downloads_at_start() {
        let dir = tempfile::tempdir().unwrap();
        let stale = dir.path().join("abc.d/Tiny.app");
        std::fs::create_dir_all(&stale).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&stale, std::fs::Permissions::from_mode(0o500)).unwrap();
        }
        for name in ["abc.zip", "abc.ipa", "abc.apk", "keep.json"] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
        }
        sweep(dir.path());
        let left: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(left, ["keep.json"]);
    }

    #[test]
    fn checks_info_plist_is_a_small_regular_file() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Tiny.app");
        std::fs::create_dir(&app).unwrap();
        let mut big = info_plist("a.b", "iPhoneSimulator");
        big.resize(MAX_INFO_PLIST_BYTES as usize + 1, b' ');
        std::fs::write(app.join("Info.plist"), &big).unwrap();
        assert!(check_bundle(&app, "a.b")
            .unwrap_err()
            .message
            .contains("over 4 MiB"));
        std::fs::remove_file(app.join("Info.plist")).unwrap();
        std::fs::write(app.join("Real.plist"), info_plist("a.b", "iPhoneSimulator")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("Real.plist", app.join("Info.plist")).unwrap();
        #[cfg(unix)]
        assert!(check_bundle(&app, "a.b")
            .unwrap_err()
            .message
            .contains("not a regular file"));
    }

    #[test]
    fn refuses_long_names_deep_paths_and_non_ascii_lookalikes() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let long = format!("Tiny.app/{}", "x".repeat(1100));
        let refused = check(&[file("Tiny.app/Info.plist", &plist), file(&long, b"x")]).unwrap_err();
        assert!(refused.message.contains("over 1024 bytes"), "{refused:?}");
        let deep = format!("Tiny.app/{}x", "d/".repeat(70));
        let refused = check(&[file("Tiny.app/Info.plist", &plist), file(&deep, b"x")]).unwrap_err();
        assert!(refused.message.contains("path components"), "{refused:?}");
        // "é" precomposed (NFC) and decomposed (NFD) are one name to APFS: neither is accepted.
        for name in ["Tiny.app/caf\u{e9}", "Tiny.app/cafe\u{301}"] {
            let refused =
                check(&[file("Tiny.app/Info.plist", &plist), file(name, b"x")]).unwrap_err();
            assert!(refused.message.contains("only ASCII"), "{refused:?}");
        }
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
        assert_eq!(found.unwrap().bundle, "Tiny.app");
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
            link("Tiny.app/out", "Frameworks"),
            file("Tiny.app/OUT/payload", b"x"),
        ])
        .unwrap_err();
        assert!(refused.message.contains("under a symlink"), "{refused:?}");
    }

    #[test]
    fn refuses_writing_under_a_link_or_file_whatever_host_the_zip_claims() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        for host in [0u16, 3, 19] {
            let bytes = zip_from(
                &[
                    file("Tiny.app/Info.plist", &plist),
                    link("Tiny.app/out", "x"),
                ],
                host,
            );
            let len = bytes.len() as u64;
            let (entries, _) = read_entries(&mut Cursor::new(bytes), len).unwrap();
            assert!(entries[1].symlink, "host {host}");
            let plain = ZipEntry {
                mode: 0,
                ..file("Tiny.app/out", b"/tmp")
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
            let (entries, _) = read_entries(&mut Cursor::new(bytes), len).unwrap();
            let refused = check_entries(&entries, MAX_UNPACKED_BYTES).unwrap_err();
            assert!(
                refused.message.contains("under a symlink or file"),
                "{refused:?}"
            );
        }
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
    fn refuses_a_local_header_that_names_another_file() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let mut bytes = zip(&[
            file("Tiny.app/Info.plist", &plist),
            file("Tiny.app/aaaa", b"x"),
        ]);
        let at = bytes
            .windows(13)
            .position(|w| w == b"Tiny.app/aaaa")
            .unwrap();
        bytes[at..at + 13].copy_from_slice(b"Tiny.app/../x");
        let (_dir, result) = unpack_zip(&bytes, MAX_UNPACKED_BYTES);
        let refused = result.unwrap_err();
        assert!(refused.message.contains("local header"), "{refused:?}");
    }

    #[test]
    fn refuses_what_is_not_a_zip() {
        let refused =
            read_entries(&mut Cursor::new(b"not a zip at all, honestly".to_vec()), 26).unwrap_err();
        assert_eq!(refused.code, "invalid_app");
    }

    #[test]
    fn refuses_when_the_disk_cannot_hold_what_is_declared() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(check_space(dir.path(), 1), Ok(()));
        let refused = check_space(dir.path(), u64::MAX / 4).unwrap_err();
        assert!(refused.message.contains("free space"), "{refused:?}");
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

    #[test]
    fn checks_the_bundle_id_and_platform() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Tiny.app");
        std::fs::create_dir(&app).unwrap();
        std::fs::write(
            app.join("Info.plist"),
            info_plist("dev.example.Tiny", "iPhoneSimulator"),
        )
        .unwrap();
        assert_eq!(check_bundle(&app, "dev.example.Tiny"), Ok(()));
        assert_eq!(
            check_bundle(&app, "dev.example.Other").unwrap_err().code,
            "invalid_app"
        );
        std::fs::write(
            app.join("Info.plist"),
            info_plist("dev.example.Tiny", "iPhoneOS"),
        )
        .unwrap();
        assert_eq!(
            check_bundle(&app, "dev.example.Tiny").unwrap_err().code,
            "wrong_target"
        );
    }

    /// `blocks` empty fixed-Huffman blocks (10 bits each, no output), then a final empty one.
    fn empty_blocks(blocks: usize) -> Vec<u8> {
        let mut out = Vec::new();
        let (mut acc, mut n) = (0u32, 0u32);
        let mut put = |value: u32, bits: u32, out: &mut Vec<u8>| {
            acc |= value << n;
            n += bits;
            while n >= 8 {
                out.push(acc as u8);
                acc >>= 8;
                n -= 8;
            }
        };
        for i in 0..=blocks {
            put((i == blocks) as u32, 1, &mut out);
            put(1, 2, &mut out); // fixed Huffman
            put(0, 7, &mut out); // end of block
        }
        if n > 0 {
            out.push(acc as u8);
        }
        out
    }

    #[test]
    fn refuses_deflate_padding_and_stops_work_at_the_deadline_or_on_cancel() {
        // 12.5 MB of empty blocks for an empty file: refused from the directory alone.
        let padding = empty_blocks(10_000_000);
        let plist = info_plist("a.b", "iPhoneSimulator");
        let entries = zip(&[
            file("Tiny.app/Info.plist", &plist),
            ZipEntry {
                deflated: Some(&padding),
                ..file("Tiny.app/empty", b"")
            },
        ]);
        let started = std::time::Instant::now();
        let (_dir, result) = unpack_zip(&entries, MAX_UNPACKED_BYTES);
        let refused = result.unwrap_err();
        assert!(
            refused.message.contains("compressed bytes for 0 bytes"),
            "{refused:?}"
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        assert_eq!(max_deflated(16_000), 16_000 + 1 + 1024);
        // The stream itself still decodes (empty), and stops at once when out of time...
        let small = empty_blocks(100_000);
        assert_eq!(inflate_all(&small, 0).unwrap(), b"");
        let (late, _) = Work::new(std::time::Duration::ZERO);
        let refused = inflate_with(&small, 0, &late).unwrap_err();
        assert!(refused.message.contains("took longer"), "{refused:?}");
        // ...or cancelled.
        let (work, cancel) = Work::new(UNPACK_LIMIT);
        cancel.store(true, Ordering::Relaxed);
        assert!(inflate_with(&small, 0, &work)
            .unwrap_err()
            .message
            .contains("cancelled"));
    }

    #[test]
    fn refuses_bytes_after_the_end_record_and_a_directory_not_ending_at_it() {
        let plist = info_plist("a.b", "iPhoneSimulator");
        let mut trailing = zip(&[file("Tiny.app/Info.plist", &plist)]);
        trailing.extend(b"tail");
        let len = trailing.len() as u64;
        let refused = read_entries(&mut Cursor::new(trailing), len).unwrap_err();
        assert!(refused.message.contains("after the end"), "{refused:?}");
        // The directory claims to be one byte shorter than it is.
        let mut short = zip(&[file("Tiny.app/Info.plist", &plist)]);
        let size_at = short.len() - 10;
        let size = u32::from_le_bytes(short[size_at..size_at + 4].try_into().unwrap()) - 1;
        short[size_at..size_at + 4].copy_from_slice(&size.to_le_bytes());
        let len = short.len() as u64;
        let refused = read_entries(&mut Cursor::new(short), len).unwrap_err();
        assert!(refused.message.contains("does not end"), "{refused:?}");
    }

    #[test]
    fn reads_info_keys_from_xml_and_binary_without_building_the_whole_plist() {
        let xml = info_plist("dev.example.Tiny", "iPhoneSimulator");
        assert_eq!(
            read_info_keys(Cursor::new(xml)).unwrap(),
            InfoKeys {
                bundle_id: Some("dev.example.Tiny".into()),
                platforms: vec!["iPhoneSimulator".into()],
            }
        );
        // 40 000 nested arrays: refused at depth 32, not a stack overflow.
        let mut deep = String::from("<?xml version=\"1.0\"?><plist><dict><key>X</key>");
        deep.push_str(&"<array>".repeat(40_000));
        deep.push_str(&"</array>".repeat(40_000));
        deep.push_str("</dict></plist>");
        let refused = read_info_keys(Cursor::new(deep.into_bytes())).unwrap_err();
        assert!(refused.message.contains("nested too deep"), "{refused:?}");
        // A binary plist of a few hundred bytes whose arrays all share the next one: 14^20
        // events if expanded. Refused at the event cap, quickly.
        let levels = 20usize;
        let mut objects: Vec<Vec<u8>> = vec![vec![0xd1, 1, 2], vec![0x51, b'X']];
        for level in 0..levels {
            let next = (3 + level) as u8;
            let mut array = vec![0xae];
            array.extend(std::iter::repeat_n(next, 14));
            objects.push(array);
        }
        objects.push(vec![0x51, b'y']);
        let mut binary = b"bplist00".to_vec();
        let mut offsets = Vec::new();
        for object in &objects {
            offsets.push(binary.len() as u16);
            binary.extend(object);
        }
        let table_at = binary.len() as u64;
        for offset in &offsets {
            binary.extend(offset.to_be_bytes());
        }
        binary.extend([0u8; 6]);
        binary.extend([2u8, 1u8]);
        binary.extend((objects.len() as u64).to_be_bytes());
        binary.extend(0u64.to_be_bytes());
        binary.extend(table_at.to_be_bytes());
        assert!(binary.len() < 400, "{} bytes", binary.len());
        let started = std::time::Instant::now();
        let refused = read_info_keys(Cursor::new(binary)).unwrap_err();
        assert!(refused.message.contains("too large"), "{refused:?}");
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
    }

    /// A real archive of this Mac's `ditto -c -k --keepParent`: deflated entries, data
    /// descriptors, AppleDouble files, an inner symlink, unpacked byte for byte.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn unpacks_a_real_ditto_archive_byte_for_byte() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("src/Tiny.app");
        std::fs::create_dir_all(app.join("Frameworks")).unwrap();
        std::fs::write(
            app.join("Info.plist"),
            info_plist("dev.example.Tiny", "iPhoneSimulator"),
        )
        .unwrap();
        // Compressible and not: both kinds of block.
        let text: Vec<u8> = (0..200_000u32)
            .map(|i| b"xenon node "[(i % 11) as usize])
            .collect();
        let noise: Vec<u8> = (0..150_000u32)
            .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
            .collect();
        std::fs::write(app.join("Tiny"), &text).unwrap();
        std::fs::write(app.join("Frameworks/blob"), &noise).unwrap();
        std::os::unix::fs::symlink("Tiny", app.join("Current")).unwrap();
        let zip = dir.path().join("Tiny.zip");
        let status = std::process::Command::new("ditto")
            .args(["-c", "-k", "--keepParent"])
            .arg(&app)
            .arg(&zip)
            .status()
            .unwrap();
        assert!(status.success());
        let out = TempDir::create(dir.path().join("out.d")).unwrap();
        let unpacked = unpack(&zip, out.path(), MAX_UNPACKED_BYTES, "dev.example.Tiny")
            .await
            .unwrap();
        assert_eq!(std::fs::read(unpacked.join("Tiny")).unwrap(), text);
        assert_eq!(
            std::fs::read(unpacked.join("Frameworks/blob")).unwrap(),
            noise
        );
        assert_eq!(
            std::fs::read_link(unpacked.join("Current")).unwrap(),
            Path::new("Tiny")
        );
    }
}
