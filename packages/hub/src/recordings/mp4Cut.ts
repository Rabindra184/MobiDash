/**
 * Cutting a session recording to a window, in the Hub, without ffmpeg (docs/adr/0036, "Cutting the
 * recording"). A recording is always the layout the Node's writer makes
 * (`crates/xenon-node/src/mp4.rs`): ftyp, moov, one mdat; one avc1 track, version-0 boxes, no
 * ctts or edts, samples back to back in the mdat. A cut keeps those bytes untouched and writes a
 * new index for a run of them, starting at a keyframe, so nothing is decoded or re-encoded.
 *
 * The file comes from a Node and is not trusted: anything outside that layout is refused with a
 * reason, never guessed at, and only the index and the cut's own samples are ever read. Only the
 * one path moov → trak → mdia → minf → stbl is read or rebuilt; a container or table box anywhere
 * else is refused, so no file can make the Hub descend further.
 *
 * Simulator recordings (`simctl io recordVideo`, ADR-0039) put the mdat before the moov and are
 * never cut: the report names them uncut, with where the window is.
 */

/** Reads `length` bytes at `offset` of the stored object. */
export type RangeReader = (offset: number, length: number) => Promise<Buffer>;

/** The largest index read; a real one is ~14 bytes a frame, ~1.5 MB for an hour at 30 fps. */
export const MAX_MOOV_BYTES = 16 * 1024 * 1024;
/** The first read: ftyp, and the whole moov of any recording under a minute or so. */
const FIRST_READ = 64 * 1024;
const MAX_FTYP_BYTES = 4096;

export interface Mp4Index {
  ftyp: Buffer;
  moov: Buffer;
  /** Media ticks per second (mdhd), and the movie's (mvhd). */
  timescale: number;
  movieTimescale: number;
  /** Per sample: size, start in ticks, duration in ticks, byte offset in the file. */
  sizes: Uint32Array;
  starts: Float64Array;
  durations: Uint32Array;
  offsets: Float64Array;
  /** 0-based sample numbers of keyframes, ascending. */
  syncs: Uint32Array;
  /** Ticks from the first frame to the end of the last. */
  totalTicks: number;
}

export type ParsedIndex = { index: Mp4Index } | { refused: string };

export interface CutPlan {
  /** ftyp, the new moov and the mdat box header: the cut file's first bytes. */
  header: Buffer;
  /** Where the cut's samples sit in the source, back to back. */
  mediaOffset: number;
  mediaLength: number;
  /** The keyframe the cut starts at, in ticks from the part's first frame. */
  startTicks: number;
  durationTicks: number;
  samples: number;
  /** The cut file's size: `header.length + mediaLength`. */
  size: number;
}

class Refused extends Error {}
const refuse = (reason: string): never => {
  throw new Refused(reason);
};

/** The one path of containers read, and the boxes each holds that the cut reads or rewrites. */
const PATH = ['moov', 'trak', 'mdia', 'minf', 'stbl'] as const;
const OWN: Record<(typeof PATH)[number], readonly string[]> = {
  moov: ['mvhd', 'trak'],
  trak: ['tkhd', 'mdia'],
  mdia: ['mdhd', 'minf'],
  minf: ['stbl'],
  stbl: ['stsd', 'stts', 'stss', 'stsc', 'stsz', 'stco'],
};
/** Every box type with a meaning to the cut: one of these outside its place is refused. */
const TRACKED = new Set([...PATH, ...Object.values(OWN).flat(), 'co64', 'ctts', 'edts']);
const TABLES = new Set(['stts', 'stss', 'stsc', 'stsz', 'stco']);
const HEADER_AT: Record<string, { level: number; at: number }> = {
  // Version-0 layouts: the duration follows timescale (mvhd, mdhd) or track id (tkhd).
  mvhd: { level: 0, at: 16 },
  tkhd: { level: 1, at: 20 },
  mdhd: { level: 2, at: 16 },
};

/** Refuse a box that means something to the cut but is not where the Node's writer puts it. */
function inPlace(list: Box[], level: number): Box[] {
  const parent = PATH[level]!;
  for (const b of list) {
    if (TRACKED.has(b.type) && !OWN[parent].includes(b.type)) {
      refuse(`box ${JSON.stringify(b.type)} is out of place in ${parent}`);
    }
  }
  return list;
}

interface Box {
  type: string;
  /** The whole box, header included. */
  raw: Buffer;
  body: Buffer;
  /** Offset of the box in the buffer it was read from. */
  at: number;
}

/** The boxes of `buf`, each inside it; sizes 0 (to the end) and 1 (64-bit) are refused. */
function boxes(buf: Buffer, base = 0): Box[] {
  const out: Box[] = [];
  let at = 0;
  while (at < buf.length) {
    if (buf.length - at < 8) refuse('a box header is cut short');
    const size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (size < 8) refuse(`box ${JSON.stringify(type)} has size ${size}`);
    if (at + size > buf.length) refuse(`box ${JSON.stringify(type)} runs past its parent`);
    out.push({
      type,
      raw: buf.subarray(at, at + size),
      body: buf.subarray(at + 8, at + size),
      at: base + at,
    });
    at += size;
  }
  return out;
}

function one(list: Box[], type: string, where: string): Box {
  const found = list.filter((b) => b.type === type);
  if (found.length !== 1) refuse(`${where} has ${found.length} ${type} boxes, not one`);
  return found[0]!;
}

/** A version-0 full box's body after version and flags. */
function v0(box: Box): Buffer {
  if (box.body.length < 4) refuse(`${box.type} is cut short`);
  if (box.body[0] !== 0) refuse(`${box.type} is version ${box.body[0]}; only version 0 is read`);
  return box.body.subarray(4);
}

/** The entry count of a table and its entries, refused when they run past the box. */
function table(box: Box, entryBytes: number, skip = 0): { count: number; data: Buffer } {
  const body = v0(box);
  if (body.length < skip + 4) refuse(`${box.type} is cut short`);
  const count = body.readUInt32BE(skip);
  const data = body.subarray(skip + 4);
  if (count * entryBytes > data.length) refuse(`${box.type} says ${count} entries it lacks`);
  return { count, data };
}

/** Bytes of ftyp + moov + the mdat header at the start of `head`, or a refusal. */
function indexLength(head: Buffer, objectSize: number): number {
  if (head.length < 16) refuse('not an MP4 file');
  if (head.toString('latin1', 4, 8) !== 'ftyp') refuse('the file does not start with ftyp');
  const ftypSize = head.readUInt32BE(0);
  if (ftypSize < 8 || ftypSize > MAX_FTYP_BYTES) refuse(`ftyp has size ${ftypSize}`);
  if (head.length < ftypSize + 8) refuse('the file ends after ftyp');
  const second = head.toString('latin1', ftypSize + 4, ftypSize + 8);
  if (second === 'mdat' || second === 'wide' || second === 'free') {
    refuse(
      'the index comes after the media, as in a simulator recording: simulator recordings are not cut',
    );
  }
  if (second !== 'moov') refuse('moov does not follow ftyp');
  const moovSize = head.readUInt32BE(ftypSize);
  if (moovSize > MAX_MOOV_BYTES) refuse(`moov is ${moovSize} bytes, over ${MAX_MOOV_BYTES}`);
  if (moovSize < 8) refuse(`moov has size ${moovSize}`);
  const need = ftypSize + moovSize + 8;
  if (need > objectSize) refuse('moov runs past the end of the file');
  return need;
}

/**
 * Read a recording's index with at most two ranged reads: one of the first 64 KiB, and, when the
 * moov is larger, one of exactly ftyp + moov + the mdat header.
 */
export async function readIndex(read: RangeReader, objectSize: number): Promise<ParsedIndex> {
  if (objectSize < 16) return { refused: 'not an MP4 file' };
  let head = await read(0, Math.min(objectSize, FIRST_READ));
  let need: number;
  try {
    need = indexLength(head, objectSize);
  } catch (err) {
    if (err instanceof Refused) return { refused: err.message };
    throw err;
  }
  if (need > head.length) head = await read(0, need);
  return parseIndex(head, objectSize);
}

/** The recording's index from its first bytes (`head`, at least ftyp + moov + mdat header). */
export function parseIndex(head: Buffer, objectSize: number): ParsedIndex {
  try {
    return { index: parse(head, objectSize) };
  } catch (err) {
    if (err instanceof Refused) return { refused: err.message };
    throw err;
  }
}

function parse(head: Buffer, objectSize: number): Mp4Index {
  const need = indexLength(head, objectSize);
  if (head.length < need) refuse('the index was not read whole');
  const ftypSize = head.readUInt32BE(0);
  const ftyp = head.subarray(0, ftypSize);
  const moovBox: Box = {
    type: 'moov',
    raw: head.subarray(ftypSize, need - 8),
    body: head.subarray(ftypSize + 8, need - 8),
    at: ftypSize,
  };
  const mdatAt = need - 8;
  if (head.toString('latin1', mdatAt + 4, mdatAt + 8) !== 'mdat')
    refuse('mdat does not follow moov');
  const mdatSize = head.readUInt32BE(mdatAt);
  if (mdatSize < 8) refuse(`mdat has size ${mdatSize}`);
  const mediaStart = need;
  const mediaEnd = mdatAt + mdatSize;
  if (mediaEnd > objectSize) refuse('mdat runs past the end of the file');

  const moov = boxes(moovBox.body, moovBox.at + 8);
  if (moov.filter((b) => b.type === 'trak').length > 1) {
    refuse(`moov has ${moov.filter((b) => b.type === 'trak').length} trak boxes, not one`);
  }
  inPlace(moov, 0);
  const mvhd = v0(one(moov, 'mvhd', 'moov'));
  if (mvhd.length < 16) refuse('mvhd is cut short');
  const movieTimescale = mvhd.readUInt32BE(8);
  const trak = boxes(one(moov, 'trak', 'moov').body);
  if (trak.some((b) => b.type === 'edts')) refuse('the track has an edit list');
  inPlace(trak, 1);
  if (v0(one(trak, 'tkhd', 'trak')).length < 20) refuse('tkhd is cut short');
  const mdia = inPlace(boxes(one(trak, 'mdia', 'trak').body), 2);
  const mdhd = v0(one(mdia, 'mdhd', 'mdia'));
  if (mdhd.length < 16) refuse('mdhd is cut short');
  const timescale = mdhd.readUInt32BE(8);
  if (timescale === 0 || movieTimescale === 0) refuse('a timescale is zero');
  const minf = inPlace(boxes(one(mdia, 'minf', 'mdia').body), 3);
  const stbl = boxes(one(minf, 'stbl', 'minf').body);
  if (stbl.some((b) => b.type === 'co64')) refuse('64-bit chunk offsets (co64)');
  if (stbl.some((b) => b.type === 'ctts')) refuse('composition offsets (ctts): B-frames');
  inPlace(stbl, 4);
  for (const type of OWN.stbl) {
    if (stbl.filter((b) => b.type === type).length > 1) refuse(`stbl has more than one ${type}`);
  }

  const stsd = table(one(stbl, 'stsd', 'stbl'), 8);
  if (stsd.count !== 1) refuse(`stsd has ${stsd.count} sample descriptions, not one`);
  const entries = boxes(stsd.data);
  if (entries.length !== 1 || entries[0]!.type !== 'avc1') {
    refuse(`the sample description is ${entries.map((e) => e.type).join(', ')}, not avc1`);
  }

  // Sizes.
  const stszBody = v0(one(stbl, 'stsz', 'stbl'));
  if (stszBody.length < 8) refuse('stsz is cut short');
  if (stszBody.readUInt32BE(0) !== 0) refuse('stsz gives every sample one size');
  const count = stszBody.readUInt32BE(4);
  if (count === 0) refuse('the track has no samples');
  if (count * 4 > stszBody.length - 8) refuse(`stsz says ${count} entries it lacks`);
  const sizes = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    sizes[i] = stszBody.readUInt32BE(8 + i * 4);
    if (sizes[i] === 0) refuse(`sample ${i + 1} is empty`);
  }

  // Times.
  const stts = table(one(stbl, 'stts', 'stbl'), 8);
  const durations = new Uint32Array(count);
  const starts = new Float64Array(count);
  let n = 0;
  let t = 0;
  for (let e = 0; e < stts.count; e++) {
    const runs = stts.data.readUInt32BE(e * 8);
    const delta = stts.data.readUInt32BE(e * 8 + 4);
    if (n + runs > count) refuse('stts has more samples than stsz');
    for (let r = 0; r < runs; r++, n++) {
      durations[n] = delta;
      starts[n] = t;
      t += delta;
    }
  }
  if (n !== count) refuse(`stts has ${n} samples, stsz ${count}`);

  // Keyframes.
  const stssBox = stbl.find((b) => b.type === 'stss');
  let syncs: Uint32Array;
  if (stssBox) {
    const stss = table(stssBox, 4);
    syncs = new Uint32Array(stss.count);
    for (let i = 0; i < stss.count; i++) {
      const s = stss.data.readUInt32BE(i * 4);
      if (s < 1 || s > count) refuse(`stss names sample ${s} of ${count}`);
      if (i > 0 && s <= syncs[i - 1]! + 1) refuse('stss is not ascending');
      syncs[i] = s - 1;
    }
  } else {
    // No table: every sample is a keyframe.
    syncs = Uint32Array.from({ length: count }, (_, i) => i);
  }
  if (syncs.length === 0 || syncs[0] !== 0) refuse('the first sample is not a keyframe');

  // Where each sample is: chunks from stco, samples per chunk from stsc.
  const stco = table(one(stbl, 'stco', 'stbl'), 4);
  const stsc = table(one(stbl, 'stsc', 'stbl'), 12);
  if (stsc.count === 0 || stco.count === 0) refuse('the chunk tables are empty');
  const offsets = new Float64Array(count);
  let sample = 0;
  for (let e = 0; e < stsc.count; e++) {
    const first = stsc.data.readUInt32BE(e * 12);
    const perChunk = stsc.data.readUInt32BE(e * 12 + 4);
    if (stsc.data.readUInt32BE(e * 12 + 8) !== 1) refuse('stsc names another sample description');
    const next = e + 1 < stsc.count ? stsc.data.readUInt32BE((e + 1) * 12) : stco.count + 1;
    if (first < 1 || next <= first || next > stco.count + 1 || (e === 0 && first !== 1)) {
      refuse('stsc runs are out of order');
    }
    if (perChunk === 0) refuse('stsc has an empty chunk');
    for (let chunk = first; chunk < next; chunk++) {
      let at = stco.data.readUInt32BE((chunk - 1) * 4);
      for (let k = 0; k < perChunk; k++) {
        if (sample >= count) refuse('the chunks hold more samples than stsz');
        offsets[sample] = at;
        at += sizes[sample]!;
        sample++;
      }
    }
  }
  if (sample !== count) refuse(`the chunks hold ${sample} samples, stsz ${count}`);
  // Back to back from the start of the mdat: so a run of samples is one range of the file.
  let expected = mediaStart;
  for (let i = 0; i < count; i++) {
    if (offsets[i] !== expected) refuse(`sample ${i + 1} is not where the one before it ends`);
    expected += sizes[i]!;
  }
  if (expected > mediaEnd) refuse('the samples run past the end of mdat');

  return {
    ftyp,
    moov: moovBox.raw,
    timescale,
    movieTimescale,
    sizes,
    starts,
    durations,
    offsets,
    syncs,
    totalTicks: t,
  };
}

/**
 * A cut of `index` covering `fromTicks` to `toTicks` (ticks from the part's first frame): from the
 * last keyframe at or before `fromTicks`, so the first frame decodes, to the first frame at or
 * after `toTicks`. Null when the window holds none of the part; a refusal when the cut cannot be
 * written in this layout.
 */
export function planCut(
  index: Mp4Index,
  fromTicks: number,
  toTicks: number,
): CutPlan | { refused: string } | null {
  const count = index.sizes.length;
  if (toTicks <= 0 || fromTicks >= index.totalTicks || toTicks <= fromTicks) return null;
  let start = 0;
  for (const s of index.syncs) {
    if (index.starts[s]! <= fromTicks) start = s;
    else break;
  }
  let end = count;
  for (let i = start + 1; i < count; i++) {
    if (index.starts[i]! >= toTicks) {
      end = i;
      break;
    }
  }
  const startTicks = index.starts[start]!;
  const durations = index.durations.subarray(start, end);
  const sizes = index.sizes.subarray(start, end);
  const durationTicks = durations.reduce((a, d) => a + d, 0);
  const mediaLength = sizes.reduce((a, s) => a + s, 0);
  const syncs = Array.from(index.syncs)
    .filter((s) => s >= start && s < end)
    .map((s) => s - start + 1);

  const tables = (mediaAt: number) => ({
    stts: fullBox('stts', runLengths(durations)),
    stss: fullBox('stss', u32s([syncs.length, ...syncs])),
    stsc: fullBox('stsc', u32s([1, 1, sizes.length, 1])),
    stsz: fullBox('stsz', u32s([0, sizes.length, ...sizes])),
    stco: fullBox('stco', u32s([1, mediaAt])),
  });
  const durationsOut = {
    media: durationTicks,
    movie: Math.floor((durationTicks * index.movieTimescale) / index.timescale),
  };
  // The moov's size does not depend on the offset in it: build once to measure.
  const probe = rewrite(index.moov, tables(0), durationsOut);
  const mediaAt = index.ftyp.length + probe.length + 8;
  if (mediaAt + mediaLength > 0xffffffff) {
    return { refused: 'the cut is over 4 GiB, past 32-bit chunk offsets' };
  }
  const moov = rewrite(index.moov, tables(mediaAt), durationsOut);
  const mdat = Buffer.alloc(8);
  mdat.writeUInt32BE(8 + mediaLength, 0);
  mdat.write('mdat', 4, 'latin1');
  const header = Buffer.concat([index.ftyp, moov, mdat]);
  return {
    header,
    mediaOffset: index.offsets[start]!,
    mediaLength,
    startTicks,
    durationTicks,
    samples: end - start,
    size: header.length + mediaLength,
  };
}

/**
 * A copy of `moov` (or, at `level`, of that container on the path) with the sample tables replaced
 * and the three durations set. Only the path `parse` checked is descended: five levels at most.
 */
function rewrite(
  raw: Buffer,
  tables: Record<string, Buffer>,
  durations: { media: number; movie: number },
  level = 0,
): Buffer {
  const parts: Buffer[] = [];
  for (const box of boxes(raw.subarray(8))) {
    const header = HEADER_AT[box.type];
    if (box.type === PATH[level + 1]) {
      parts.push(rewrite(box.raw, tables, durations, level + 1));
    } else if (level === 4 && TABLES.has(box.type)) {
      parts.push(tables[box.type]!);
    } else if (header && header.level === level) {
      const copy = Buffer.from(box.raw);
      const value = box.type === 'mdhd' ? durations.media : durations.movie;
      copy.writeUInt32BE(Math.min(value, 0xffffffff), 8 + header.at);
      parts.push(copy);
    } else {
      // stsd, hdlr, vmhd, dinf and anything else: as the Node wrote them.
      parts.push(box.raw);
    }
  }
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  raw.copy(head, 4, 4, 8);
  return Buffer.concat([head, body]);
}

function u32s(values: ArrayLike<number>): Buffer {
  const out = Buffer.alloc(values.length * 4);
  for (let i = 0; i < values.length; i++) out.writeUInt32BE(values[i]!, i * 4);
  return out;
}

function runLengths(durations: Uint32Array): Buffer {
  const runs: number[] = [];
  for (const d of durations) {
    if (runs.length && runs[runs.length - 1] === d) runs[runs.length - 2] += 1;
    else runs.push(1, d);
  }
  return u32s([runs.length / 2, ...runs]);
}

function fullBox(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt32BE(12 + body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}
