//! A minimal MP4 writer for one H.264 track (docs/adr/0018): enough for a session recording that
//! a browser plays, and nothing more. No B-frames, no audio, no fragments.
//!
//! Samples are appended to a spool file as they arrive; `finish` writes the final file with the
//! index (`moov`) before the media (`mdat`), so playback can start before the download ends.

use anyhow::{bail, Context, Result};
use std::fs::File;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};

/// Media timescale: 90 kHz, the usual video clock. Sample durations are u32 ticks, which at this
/// rate allows a single still frame of 13 hours.
const TIMESCALE: u64 = 90_000;
/// Movie-level timescale (milliseconds), for the header durations.
const MOVIE_TIMESCALE: u64 = 1000;
/// Samples per chunk. One chunk offset per second or so keeps the index small.
const CHUNK_SAMPLES: usize = 60;

const NAL_SPS: u8 = 7;
const NAL_PPS: u8 = 8;
const NAL_AUD: u8 = 9;

/// The NAL units of an Annex B buffer, without their start codes.
pub fn nal_units(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push((i, i + 3));
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut units = Vec::with_capacity(starts.len());
    for (n, &(_, begin)) in starts.iter().enumerate() {
        let mut end = starts.get(n + 1).map(|s| s.0).unwrap_or(data.len());
        // A four-byte start code's leading zero, and trailing zero padding, belong to no NAL unit.
        while end > begin && data[end - 1] == 0 {
            end -= 1;
        }
        if end > begin {
            units.push(&data[begin..end]);
        }
    }
    units
}

fn nal_type(unit: &[u8]) -> u8 {
    unit[0] & 0x1f
}

/// The first SPS and PPS of a codec configuration packet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParameterSets {
    pub sps: Vec<u8>,
    pub pps: Vec<u8>,
}

impl ParameterSets {
    pub fn parse(config: &[u8]) -> Option<Self> {
        let units = nal_units(config);
        let sps = units.iter().find(|u| nal_type(u) == NAL_SPS)?;
        let pps = units.iter().find(|u| nal_type(u) == NAL_PPS)?;
        // profile, compatibility and level follow the SPS header byte.
        (sps.len() >= 4).then(|| ParameterSets {
            sps: sps.to_vec(),
            pps: pps.to_vec(),
        })
    }
}

/// Picture size from an SPS, after cropping. `None` when the SPS cannot be read; callers fall back
/// to the size the capture source reported.
pub fn sps_dimensions(sps: &[u8]) -> Option<(u32, u32)> {
    // Remove emulation prevention bytes (00 00 03 -> 00 00) to get the raw payload.
    let mut raw = Vec::with_capacity(sps.len());
    let mut zeros = 0;
    for &b in sps.get(1..)? {
        if zeros >= 2 && b == 3 {
            zeros = 0;
            continue;
        }
        zeros = if b == 0 { zeros + 1 } else { 0 };
        raw.push(b);
    }
    let mut bits = Bits { data: &raw, at: 0 };
    let profile = bits.take(8)?;
    bits.take(16)?; // constraint flags, level
    bits.ue()?; // seq_parameter_set_id
    let mut chroma = 1;
    if matches!(
        profile,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    ) {
        chroma = bits.ue()?;
        if chroma == 3 {
            bits.take(1)?;
        }
        bits.ue()?; // bit_depth_luma
        bits.ue()?; // bit_depth_chroma
        bits.take(1)?;
        if bits.take(1)? == 1 {
            // Scaling lists: 8 of them, or 12 for 4:4:4.
            for i in 0..(if chroma == 3 { 12 } else { 8 }) {
                if bits.take(1)? == 1 {
                    let (mut last, mut next) = (8i64, 8i64);
                    for _ in 0..(if i < 6 { 16 } else { 64 }) {
                        if next != 0 {
                            next = (last + bits.se()? + 256) % 256;
                        }
                        if next != 0 {
                            last = next;
                        }
                    }
                }
            }
        }
    }
    bits.ue()?; // log2_max_frame_num
    match bits.ue()? {
        0 => {
            bits.ue()?;
        }
        1 => {
            bits.take(1)?;
            bits.se()?;
            bits.se()?;
            for _ in 0..bits.ue()? {
                bits.se()?;
            }
        }
        _ => {}
    }
    bits.ue()?; // max_num_ref_frames
    bits.take(1)?;
    let width_mbs = bits.ue()? + 1;
    let height_units = bits.ue()? + 1;
    let frame_mbs_only = bits.take(1)?;
    if frame_mbs_only == 0 {
        bits.take(1)?;
    }
    bits.take(1)?; // direct_8x8_inference
    let (mut left, mut right, mut top, mut bottom) = (0, 0, 0, 0);
    if bits.take(1)? == 1 {
        left = bits.ue()?;
        right = bits.ue()?;
        top = bits.ue()?;
        bottom = bits.ue()?;
    }
    let (crop_x, crop_y) = match chroma {
        0 => (1, 2 - frame_mbs_only),
        1 => (2, 2 * (2 - frame_mbs_only)),
        2 => (2, 2 - frame_mbs_only),
        _ => (1, 2 - frame_mbs_only),
    };
    let width = (width_mbs * 16).checked_sub((left + right) * crop_x)?;
    let height = ((2 - frame_mbs_only) * height_units * 16).checked_sub((top + bottom) * crop_y)?;
    (width > 0 && height > 0).then_some((width, height))
}

/// A bit reader with the Exp-Golomb codes H.264 headers use.
struct Bits<'a> {
    data: &'a [u8],
    at: usize,
}

impl Bits<'_> {
    fn take(&mut self, count: u32) -> Option<u32> {
        let mut value = 0u32;
        for _ in 0..count {
            let byte = *self.data.get(self.at / 8)?;
            value = (value << 1) | ((byte >> (7 - self.at % 8)) & 1) as u32;
            self.at += 1;
        }
        Some(value)
    }

    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.take(1)? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some((1u32 << zeros) - 1 + self.take(zeros)?)
    }

    fn se(&mut self) -> Option<i64> {
        let k = self.ue()? as i64;
        Some(if k % 2 == 1 { (k + 1) / 2 } else { -(k / 2) })
    }
}

struct Sample {
    size: u32,
    /// Start time in media ticks, from the first sample.
    time: u64,
    keyframe: bool,
}

/// What a finished file holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Summary {
    pub bytes: u64,
    pub samples: usize,
    pub duration_ms: u64,
}

pub struct Mp4Writer {
    spool_path: PathBuf,
    spool: BufWriter<File>,
    sets: ParameterSets,
    width: u32,
    height: u32,
    samples: Vec<Sample>,
    media_bytes: u64,
    first_pts_us: Option<u64>,
}

impl Mp4Writer {
    /// Start a file. Sample data goes to `spool_path` until `finish`.
    pub fn create(spool_path: &Path, width: u32, height: u32, sets: ParameterSets) -> Result<Self> {
        if width == 0 || height == 0 || width > u16::MAX as u32 || height > u16::MAX as u32 {
            bail!("unusable video size {width}x{height}");
        }
        let file = File::create(spool_path)
            .with_context(|| format!("creating {}", spool_path.display()))?;
        Ok(Mp4Writer {
            spool_path: spool_path.to_path_buf(),
            spool: BufWriter::new(file),
            sets,
            width,
            height,
            samples: Vec::new(),
            media_bytes: 0,
            first_pts_us: None,
        })
    }

    pub fn parameter_sets(&self) -> &ParameterSets {
        &self.sets
    }

    /// Bytes of media written so far; the finished file is this plus its index.
    pub fn media_bytes(&self) -> u64 {
        self.media_bytes
    }

    /// How large the finished file would be now.
    pub fn projected_bytes(&self) -> u64 {
        // Per sample: size (4) + duration run (8, worst case) + a share of sync and chunk tables.
        self.media_bytes + 1024 + self.samples.len() as u64 * 14
    }

    pub fn samples(&self) -> usize {
        self.samples.len()
    }

    /// Append one access unit (Annex B). The first sample must be a keyframe; anything before one
    /// is dropped, since a player could not decode it.
    pub fn write(&mut self, access_unit: &[u8], keyframe: bool, pts_us: u64) -> Result<()> {
        if self.samples.is_empty() && !keyframe {
            return Ok(());
        }
        let mut size = 0u64;
        for unit in nal_units(access_unit) {
            // Parameter sets live in the sample description; delimiters carry nothing.
            if matches!(nal_type(unit), NAL_SPS | NAL_PPS | NAL_AUD) {
                continue;
            }
            self.spool.write_all(&(unit.len() as u32).to_be_bytes())?;
            self.spool.write_all(unit)?;
            size += 4 + unit.len() as u64;
        }
        if size == 0 {
            return Ok(());
        }
        let first = *self.first_pts_us.get_or_insert(pts_us);
        let mut time = pts_us.saturating_sub(first) * TIMESCALE / 1_000_000;
        // Time never runs backwards in the sample table.
        if let Some(last) = self.samples.last() {
            time = time.max(last.time + 1);
        }
        self.samples.push(Sample {
            size: u32::try_from(size).context("sample too large")?,
            time,
            keyframe,
        });
        self.media_bytes += size;
        Ok(())
    }

    /// Write the finished file to `out` and remove the spool. `tail_ms` is how long the last
    /// sample stayed on screen: the time from the last frame to the end of the recording.
    /// Returns `None`, writing nothing, when no sample was recorded.
    pub fn finish(mut self, tail_ms: u64, out: &Path) -> Result<Option<Summary>> {
        self.spool.flush()?;
        if self.samples.is_empty() {
            let _ = std::fs::remove_file(&self.spool_path);
            return Ok(None);
        }
        let tail = (tail_ms * TIMESCALE / 1000).clamp(1, u32::MAX as u64);
        let durations: Vec<u32> = self
            .samples
            .iter()
            .enumerate()
            .map(|(i, s)| match self.samples.get(i + 1) {
                Some(next) => (next.time - s.time).min(u32::MAX as u64) as u32,
                None => tail as u32,
            })
            .collect();
        let total: u64 = durations.iter().map(|d| *d as u64).sum();

        let ftyp = ftyp();
        // The index's size does not depend on the offsets in it, so build it once to measure.
        let probe = self.moov(&durations, total, 0);
        let media_start = (ftyp.len() + probe.len() + 8) as u64;
        let mdat_size = 8 + self.media_bytes;
        if media_start + self.media_bytes > u32::MAX as u64 {
            bail!("recording too large for a 32-bit MP4");
        }
        let moov = self.moov(&durations, total, media_start);

        let tmp = out.with_extension("mp4.tmp");
        let mut file = BufWriter::new(
            File::create(&tmp).with_context(|| format!("creating {}", tmp.display()))?,
        );
        file.write_all(&ftyp)?;
        file.write_all(&moov)?;
        file.write_all(&(mdat_size as u32).to_be_bytes())?;
        file.write_all(b"mdat")?;
        let spool = File::open(&self.spool_path)?;
        let copied = std::io::copy(&mut spool.take(self.media_bytes), &mut file)?;
        if copied != self.media_bytes {
            bail!("spool file is shorter than its index");
        }
        file.flush()?;
        file.get_ref().sync_all()?;
        drop(file);
        std::fs::rename(&tmp, out).with_context(|| format!("writing {}", out.display()))?;
        let _ = std::fs::remove_file(&self.spool_path);
        Ok(Some(Summary {
            bytes: media_start + self.media_bytes,
            samples: self.samples.len(),
            duration_ms: total * 1000 / TIMESCALE,
        }))
    }

    /// Drop the recording without writing a file.
    pub fn discard(self) {
        drop(self.spool);
        let _ = std::fs::remove_file(&self.spool_path);
    }

    fn moov(&self, durations: &[u32], total: u64, media_start: u64) -> Vec<u8> {
        let movie_duration = (total * MOVIE_TIMESCALE / TIMESCALE) as u32;
        let identity: [u32; 9] = [0x0001_0000, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000];

        let mut mvhd = full(0, 0);
        mvhd.extend(
            [0u32, 0, MOVIE_TIMESCALE as u32, movie_duration]
                .map(u32::to_be_bytes)
                .concat(),
        );
        mvhd.extend(0x0001_0000u32.to_be_bytes()); // rate 1.0
        mvhd.extend(0x0100u16.to_be_bytes()); // volume 1.0
        mvhd.extend([0u8; 10]);
        mvhd.extend(identity.map(u32::to_be_bytes).concat());
        mvhd.extend([0u8; 24]);
        mvhd.extend(2u32.to_be_bytes()); // next track id

        let mut tkhd = full(0, 0x7); // enabled, in movie, in preview
        tkhd.extend(
            [0u32, 0, 1, 0, movie_duration]
                .map(u32::to_be_bytes)
                .concat(),
        );
        tkhd.extend([0u8; 8]);
        tkhd.extend([0u8; 8]); // layer, group, volume, reserved
        tkhd.extend(identity.map(u32::to_be_bytes).concat());
        tkhd.extend((self.width << 16).to_be_bytes());
        tkhd.extend((self.height << 16).to_be_bytes());

        let mut mdhd = full(0, 0);
        mdhd.extend(
            [0u32, 0, TIMESCALE as u32, total.min(u32::MAX as u64) as u32]
                .map(u32::to_be_bytes)
                .concat(),
        );
        mdhd.extend(0x55c4u16.to_be_bytes()); // language "und"
        mdhd.extend(0u16.to_be_bytes());

        let mut hdlr = full(0, 0);
        hdlr.extend(0u32.to_be_bytes());
        hdlr.extend(b"vide");
        hdlr.extend([0u8; 12]);
        hdlr.extend(b"Xenon\0");

        let mut vmhd = full(0, 1);
        vmhd.extend([0u8; 8]);

        let mut url = full(0, 1); // media is in this file
        url.truncate(4);
        let mut dref = full(0, 0);
        dref.extend(1u32.to_be_bytes());
        dref.extend(boxed(b"url ", &url));
        let dinf = boxed(b"dinf", &boxed(b"dref", &dref));

        let stbl = [
            boxed(b"stsd", &self.stsd()),
            boxed(b"stts", &stts(durations)),
            boxed(b"stss", &self.stss()),
            boxed(b"stsc", &self.stsc()),
            boxed(b"stsz", &self.stsz()),
            boxed(b"stco", &self.stco(media_start)),
        ]
        .concat();
        let minf = [boxed(b"vmhd", &vmhd), dinf, boxed(b"stbl", &stbl)].concat();
        let mdia = [
            boxed(b"mdhd", &mdhd),
            boxed(b"hdlr", &hdlr),
            boxed(b"minf", &minf),
        ]
        .concat();
        let trak = [boxed(b"tkhd", &tkhd), boxed(b"mdia", &mdia)].concat();
        boxed(
            b"moov",
            &[boxed(b"mvhd", &mvhd), boxed(b"trak", &trak)].concat(),
        )
    }

    fn stsd(&self) -> Vec<u8> {
        let ParameterSets { sps, pps } = &self.sets;
        let mut avcc = vec![1, sps[1], sps[2], sps[3], 0xff, 0xe1];
        avcc.extend((sps.len() as u16).to_be_bytes());
        avcc.extend(sps);
        avcc.push(1);
        avcc.extend((pps.len() as u16).to_be_bytes());
        avcc.extend(pps);

        let mut avc1 = vec![0u8; 6];
        avc1.extend(1u16.to_be_bytes()); // data reference index
        avc1.extend([0u8; 16]);
        avc1.extend((self.width as u16).to_be_bytes());
        avc1.extend((self.height as u16).to_be_bytes());
        avc1.extend(0x0048_0000u32.to_be_bytes()); // 72 dpi
        avc1.extend(0x0048_0000u32.to_be_bytes());
        avc1.extend(0u32.to_be_bytes());
        avc1.extend(1u16.to_be_bytes()); // frames per sample
        avc1.extend([0u8; 32]); // compressor name
        avc1.extend(0x0018u16.to_be_bytes()); // depth
        avc1.extend(0xffffu16.to_be_bytes());
        avc1.extend(boxed(b"avcC", &avcc));

        let mut stsd = full(0, 0);
        stsd.extend(1u32.to_be_bytes());
        stsd.extend(boxed(b"avc1", &avc1));
        stsd
    }

    fn stss(&self) -> Vec<u8> {
        let keys: Vec<u32> = self
            .samples
            .iter()
            .enumerate()
            .filter(|(_, s)| s.keyframe)
            .map(|(i, _)| i as u32 + 1)
            .collect();
        let mut out = full(0, 0);
        out.extend((keys.len() as u32).to_be_bytes());
        for k in keys {
            out.extend(k.to_be_bytes());
        }
        out
    }

    fn chunks(&self) -> usize {
        self.samples.len().div_ceil(CHUNK_SAMPLES)
    }

    fn stsc(&self) -> Vec<u8> {
        let chunks = self.chunks();
        let last = self.samples.len() - (chunks - 1) * CHUNK_SAMPLES;
        let mut entries = vec![(1u32, CHUNK_SAMPLES as u32)];
        if chunks == 1 {
            entries = vec![(1, last as u32)];
        } else if last != CHUNK_SAMPLES {
            entries.push((chunks as u32, last as u32));
        }
        let mut out = full(0, 0);
        out.extend((entries.len() as u32).to_be_bytes());
        for (first_chunk, per_chunk) in entries {
            out.extend(first_chunk.to_be_bytes());
            out.extend(per_chunk.to_be_bytes());
            out.extend(1u32.to_be_bytes()); // sample description index
        }
        out
    }

    fn stsz(&self) -> Vec<u8> {
        let mut out = full(0, 0);
        out.extend(0u32.to_be_bytes()); // sizes differ
        out.extend((self.samples.len() as u32).to_be_bytes());
        for s in &self.samples {
            out.extend(s.size.to_be_bytes());
        }
        out
    }

    fn stco(&self, media_start: u64) -> Vec<u8> {
        let mut out = full(0, 0);
        out.extend((self.chunks() as u32).to_be_bytes());
        let mut offset = media_start;
        for chunk in self.samples.chunks(CHUNK_SAMPLES) {
            out.extend((offset as u32).to_be_bytes());
            offset += chunk.iter().map(|s| s.size as u64).sum::<u64>();
        }
        out
    }
}

fn ftyp() -> Vec<u8> {
    let mut body = Vec::new();
    body.extend(b"isom");
    body.extend(0x200u32.to_be_bytes());
    body.extend(b"isomiso2avc1mp41");
    boxed(b"ftyp", &body)
}

/// Run-length encoded sample durations.
fn stts(durations: &[u32]) -> Vec<u8> {
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for &d in durations {
        match runs.last_mut() {
            Some((count, delta)) if *delta == d => *count += 1,
            _ => runs.push((1, d)),
        }
    }
    let mut out = full(0, 0);
    out.extend((runs.len() as u32).to_be_bytes());
    for (count, delta) in runs {
        out.extend(count.to_be_bytes());
        out.extend(delta.to_be_bytes());
    }
    out
}

fn boxed(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + body.len());
    out.extend(((8 + body.len()) as u32).to_be_bytes());
    out.extend(kind);
    out.extend(body);
    out
}

/// The version and flags that start a "full box".
fn full(version: u8, flags: u32) -> Vec<u8> {
    let mut out = vec![version];
    out.extend(&flags.to_be_bytes()[1..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPS: &[u8] = &[0x67, 0x42, 0xc0, 0x1f, 0xaa, 0xbb];
    const PPS: &[u8] = &[0x68, 0xce, 0x3c, 0x80];

    fn annexb(units: &[&[u8]]) -> Vec<u8> {
        units
            .iter()
            .flat_map(|u| [&[0u8, 0, 0, 1][..], u].concat())
            .collect()
    }

    fn sets() -> ParameterSets {
        ParameterSets::parse(&annexb(&[SPS, PPS])).unwrap()
    }

    /// Find a box by path, e.g. ["moov", "trak", "mdia"], and return its body.
    fn find<'a>(mut data: &'a [u8], path: &[&str]) -> &'a [u8] {
        for name in path {
            let mut found = None;
            let mut rest = data;
            while rest.len() >= 8 {
                let size = u32::from_be_bytes(rest[0..4].try_into().unwrap()) as usize;
                if &rest[4..8] == name.as_bytes() {
                    found = Some(&rest[8..size]);
                    break;
                }
                rest = &rest[size..];
            }
            data = found.unwrap_or_else(|| panic!("no {name} box"));
        }
        data
    }

    fn u32_at(data: &[u8], at: usize) -> u32 {
        u32::from_be_bytes(data[at..at + 4].try_into().unwrap())
    }

    #[test]
    fn splits_annex_b_with_three_and_four_byte_start_codes() {
        let data = [
            &[0u8, 0, 0, 1][..],
            &[0x67, 1, 2],
            &[0, 0, 1],
            &[0x68, 3],
            &[0, 0, 0, 1],
            &[0x65, 9, 9, 9],
        ]
        .concat();
        assert_eq!(
            nal_units(&data),
            vec![&[0x67, 1, 2][..], &[0x68, 3][..], &[0x65, 9, 9, 9][..]]
        );
        assert!(nal_units(&[1, 2, 3]).is_empty());
    }

    #[test]
    fn reads_parameter_sets_from_a_config_packet() {
        let parsed = sets();
        assert_eq!(parsed.sps, SPS);
        assert_eq!(parsed.pps, PPS);
        assert!(ParameterSets::parse(&annexb(&[SPS])).is_none());
    }

    #[test]
    fn reads_the_picture_size_from_an_sps() {
        // A Baseline 1280x720 SPS, and a High 1920x1080 one that crops 8 rows off 1088.
        let p720: &[u8] = &[
            0x67, 0x42, 0xc0, 0x1f, 0xd9, 0x00, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03,
            0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0xc0, 0xf1, 0x83, 0x19, 0x60,
        ];
        assert_eq!(sps_dimensions(p720), Some((1280, 720)));
        let p1080: &[u8] = &[
            0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0, 0x44, 0x00,
            0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xf0, 0x3c, 0x60, 0xc6, 0x58,
        ];
        assert_eq!(sps_dimensions(p1080), Some((1920, 1080)));
        assert_eq!(sps_dimensions(&[0x67, 0x42]), None);
    }

    #[test]
    fn writes_a_file_whose_index_points_at_its_samples() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("r.mp4");
        let mut writer = Mp4Writer::create(&dir.path().join("r.spool"), 576, 1280, sets()).unwrap();

        // A delta frame before the first keyframe is dropped.
        writer
            .write(&annexb(&[&[0x41, 0]]), false, 5_000_000)
            .unwrap();
        let idr: &[u8] = &[0x65, 1, 2, 3, 4];
        let delta: &[u8] = &[0x41, 7, 7];
        // Device clocks do not start at zero; inline parameter sets are left out of the sample.
        writer
            .write(&annexb(&[SPS, PPS, idr]), true, 9_000_000)
            .unwrap();
        writer.write(&annexb(&[delta]), false, 9_100_000).unwrap();
        writer.write(&annexb(&[delta]), false, 9_200_000).unwrap();
        assert_eq!(writer.samples(), 3);

        let summary = writer.finish(2_800, &out).unwrap().unwrap();
        let file = std::fs::read(&out).unwrap();
        assert_eq!(summary.bytes, file.len() as u64);
        assert_eq!(summary.samples, 3);
        // 0.1 s + 0.1 s + a 2.8 s tail on the last frame.
        assert_eq!(summary.duration_ms, 3_000);
        assert!(!dir.path().join("r.spool").exists());

        // The index comes before the media.
        assert_eq!(&file[4..8], b"ftyp");
        let ftyp_len = u32_at(&file, 0) as usize;
        assert_eq!(&file[ftyp_len + 4..ftyp_len + 8], b"moov");

        let stbl = find(&file, &["moov", "trak", "mdia", "minf", "stbl"]);
        let stsz = find(stbl, &["stsz"]);
        assert_eq!(u32_at(stsz, 8), 3);
        assert_eq!(u32_at(stsz, 12), 4 + idr.len() as u32);
        let stss = find(stbl, &["stss"]);
        assert_eq!((u32_at(stss, 4), u32_at(stss, 8)), (1, 1));
        let stts = find(stbl, &["stts"]);
        // Two runs: two samples of 9000 ticks, one of 252000.
        assert_eq!(u32_at(stts, 4), 2);
        assert_eq!((u32_at(stts, 8), u32_at(stts, 12)), (2, 9_000));
        assert_eq!((u32_at(stts, 16), u32_at(stts, 20)), (1, 252_000));

        // The first chunk offset is where the first sample's length prefix sits.
        let stco = find(stbl, &["stco"]);
        let offset = u32_at(stco, 8) as usize;
        assert_eq!(u32_at(&file, offset), idr.len() as u32);
        assert_eq!(&file[offset + 4..offset + 4 + idr.len()], idr);
        assert_eq!(&file[offset - 4..offset], b"mdat");

        let avcc = find(find(stbl, &["stsd"]), &[]);
        let at = avcc.windows(4).position(|w| w == b"avcC").unwrap();
        assert_eq!(&avcc[at + 4..at + 8], &[1, 0x42, 0xc0, 0x1f]);
        let tkhd = find(&file, &["moov", "trak", "tkhd"]);
        assert_eq!(u32_at(tkhd, tkhd.len() - 8) >> 16, 576);
        assert_eq!(u32_at(tkhd, tkhd.len() - 4) >> 16, 1280);
    }

    #[test]
    fn chunk_tables_cover_every_sample() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("r.mp4");
        let mut writer = Mp4Writer::create(&dir.path().join("r.spool"), 100, 200, sets()).unwrap();
        for i in 0..(CHUNK_SAMPLES as u64 * 2 + 5) {
            writer
                .write(&annexb(&[&[0x65, i as u8 + 1]]), i == 0, i * 16_000)
                .unwrap();
        }
        writer.finish(16, &out).unwrap().unwrap();
        let file = std::fs::read(&out).unwrap();
        let stbl = find(&file, &["moov", "trak", "mdia", "minf", "stbl"]);
        let stco = find(stbl, &["stco"]);
        assert_eq!(u32_at(stco, 4), 3);
        let stsc = find(stbl, &["stsc"]);
        assert_eq!(u32_at(stsc, 4), 2);
        assert_eq!(
            (u32_at(stsc, 8), u32_at(stsc, 12)),
            (1, CHUNK_SAMPLES as u32)
        );
        assert_eq!((u32_at(stsc, 20), u32_at(stsc, 24)), (3, 5));
        // Each sample is 4 + 2 bytes, so the third chunk starts 120 samples in.
        assert_eq!(
            u32_at(stco, 16) - u32_at(stco, 8),
            6 * 2 * CHUNK_SAMPLES as u32
        );
    }

    /// The Hub cuts recordings by rewriting this layout (packages/hub/src/recordings/mp4Cut.ts),
    /// and its tests read this file. It must change only when the writer does: regenerate it with
    /// `XENON_REGEN_FIXTURES=1 cargo test -p xenon-node mp4` and commit it with the change.
    #[test]
    fn writes_the_hub_cut_fixture_byte_for_byte() {
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/hub/test/fixtures/recording/xenon-gops.mp4");
        let sps: &[u8] = &[
            0x67, 0x42, 0xc0, 0x1f, 0xd9, 0x00, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03,
            0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0xc0, 0xf1, 0x83, 0x19, 0x60,
        ];
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("r.mp4");
        let sets = ParameterSets::parse(&annexb(&[sps, PPS])).unwrap();
        let mut writer = Mp4Writer::create(&dir.path().join("r.spool"), 1280, 720, sets).unwrap();
        // Four GOPs of 40 frames over 150 samples: three and a half chunks, frame gaps of 33 ms
        // with a still screen of 120 ms every seventh frame, as a phone's encoder sends them.
        let mut pts = 7_000_000u64;
        for i in 0..150u32 {
            let key = i % 40 == 0;
            let len = if key { 200 } else { 20 + (i % 13) as usize };
            let mut unit = vec![if key { 0x65 } else { 0x41 }];
            unit.extend(std::iter::repeat_n((i % 250) as u8 + 1, len));
            writer.write(&annexb(&[&unit]), key, pts).unwrap();
            pts += if i % 7 == 3 { 120_000 } else { 33_333 };
        }
        writer.finish(500, &out).unwrap().unwrap();
        let written = std::fs::read(&out).unwrap();
        if std::env::var("XENON_REGEN_FIXTURES").as_deref() == Ok("1") {
            std::fs::create_dir_all(fixture.parent().unwrap()).unwrap();
            std::fs::write(&fixture, &written).unwrap();
        }
        let expected = std::fs::read(&fixture).unwrap_or_else(|_| {
            panic!(
                "{} is missing: run with XENON_REGEN_FIXTURES=1",
                fixture.display()
            )
        });
        assert!(
            written == expected,
            "the writer no longer produces the Hub's cut fixture; regenerate it with XENON_REGEN_FIXTURES=1"
        );
    }

    #[test]
    fn an_empty_recording_writes_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("r.mp4");
        let writer = Mp4Writer::create(&dir.path().join("r.spool"), 100, 200, sets()).unwrap();
        assert_eq!(writer.finish(1000, &out).unwrap(), None);
        assert!(!out.exists());
        assert!(!dir.path().join("r.spool").exists());
    }
}
