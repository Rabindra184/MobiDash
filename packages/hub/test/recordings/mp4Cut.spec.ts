/**
 * Cutting a recording in the Hub (docs/adr/0036), against a file the Node's own writer made
 * (`crates/xenon-node/src/mp4.rs`, test `writes_the_hub_cut_fixture_byte_for_byte`): 150 frames,
 * keyframes every 40, uneven frame gaps, three chunks and a half.
 */
import { expect } from 'chai';
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import {
  MAX_MOOV_BYTES,
  parseIndex,
  planCut,
  readIndex,
  type CutPlan,
  type Mp4Index,
} from '../../src/recordings/mp4Cut';

const FIXTURE = readFileSync(path.join(__dirname, '../fixtures/recording/xenon-gops.mp4'));
const TS = 90_000;

/** A cut that must exist. */
function planOf(index: Mp4Index, from: number, to: number): CutPlan {
  const plan = planCut(index, from, to);
  if (!plan || 'refused' in plan) throw new Error(`no cut: ${JSON.stringify(plan)}`);
  return plan;
}

function indexOf(file: Buffer): Mp4Index {
  const parsed = parseIndex(file, file.length);
  if ('refused' in parsed) throw new Error(parsed.refused);
  return parsed.index;
}

/** The cut file: what the bug report streams. */
const cutFile = (src: Buffer, plan: CutPlan) =>
  Buffer.concat([plan.header, src.subarray(plan.mediaOffset, plan.mediaOffset + plan.mediaLength)]);

// ── a small box editor, to make files the Node would never write ───

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
type Node = { type: string; body?: Buffer; children?: Node[] };

function read(buf: Buffer): Node[] {
  const out: Node[] = [];
  for (let at = 0; at < buf.length; ) {
    const size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + size);
    out.push(CONTAINERS.has(type) ? { type, children: read(body) } : { type, body });
    at += size;
  }
  return out;
}

function write(nodes: Node[]): Buffer {
  return Buffer.concat(
    nodes.map((n) => {
      const body = n.children ? write(n.children) : n.body!;
      const head = Buffer.alloc(8);
      head.writeUInt32BE(8 + body.length, 0);
      head.write(n.type, 4, 'latin1');
      return Buffer.concat([head, body]);
    }),
  );
}

function find(nodes: Node[], p: string[]): Node {
  let node: Node | undefined;
  let list = nodes;
  for (const type of p) {
    node = list.find((n) => n.type === type);
    if (!node) throw new Error(`no ${type}`);
    list = node.children ?? [];
  }
  return node!;
}

/** The fixture with its moov changed by `edit`; the mdat is left as it was. */
function edited(edit: (top: Node[]) => void): Buffer {
  const top = read(FIXTURE);
  edit(top);
  return write(top);
}

/**
 * Boxes the cut reads put where the Node never puts them: nested deep, or off the one path. A
 * moov nested thousands deep must be refused, not walked.
 */
function outOfPlace(): Array<[string, Buffer, RegExp]> {
  const stbl = ['moov', 'trak', 'mdia', 'minf', 'stbl'];
  // Built as bytes, inside out: 10 000 moov boxes, each holding the next.
  let nested = Buffer.alloc(0);
  for (let i = 0; i < 10_000; i++) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + nested.length, 0);
    head.write('moov', 4, 'latin1');
    nested = Buffer.concat([head, nested]);
  }
  const deep: Node = { type: 'moov', body: nested.subarray(8) };
  return [
    [
      'moov nested thousands deep',
      edited((top) => find(top, ['moov']).children!.push(deep)),
      /"moov" is out of place in moov/,
    ],
    [
      'an stbl outside the path',
      edited((top) =>
        find(top, ['moov', 'trak', 'mdia']).children!.push({
          type: 'stbl',
          children: find(top, stbl).children,
        }),
      ),
      /"stbl" is out of place in mdia/,
    ],
    [
      'a sample table outside stbl',
      edited((top) => find(top, ['moov', 'trak']).children!.push(find(top, [...stbl, 'stts']))),
      /"stts" is out of place in trak/,
    ],
    [
      'a second size table in stbl',
      edited((top) => find(top, stbl).children!.push(find(top, [...stbl, 'stsz']))),
      /more than one stsz/,
    ],
  ];
}

const refusal = (file: Buffer) => {
  const parsed = parseIndex(file, file.length);
  return 'refused' in parsed ? parsed.refused : null;
};

describe('cutting a recording in the Hub', () => {
  const index = indexOf(FIXTURE);
  const keyframeAt = (i: number) => index.starts[index.syncs[i]!]!;

  it('reads the index the Node wrote: 150 frames, keyframes every 40, back to back', () => {
    expect(index.sizes.length).to.equal(150);
    expect(Array.from(index.syncs)).to.deep.equal([0, 40, 80, 120]);
    expect(index.timescale).to.equal(TS);
    const media = index.sizes.reduce((a, s) => a + s, 0);
    expect(index.offsets[149]! + index.sizes[149]!).to.equal(FIXTURE.length);
    expect(index.offsets[0]).to.equal(FIXTURE.length - media);
    // 0.5 s of tail on the last frame.
    expect(index.durations[149]).to.equal(45_000);
  });

  it('starts at the keyframe at or before the window and ends at the window', () => {
    // From halfway between keyframes 2 and 3, for one second.
    const from = (keyframeAt(1) + keyframeAt(2)) / 2;
    const to = from + TS;
    const plan = planOf(index, from, to);
    expect(plan.startTicks).to.equal(keyframeAt(1));
    const out = cutFile(FIXTURE, plan);
    expect(out.length).to.equal(plan.size);
    const cut = indexOf(out);
    // The first frame is a keyframe; the last starts before the window's end, its successor not.
    expect(cut.syncs[0]).to.equal(0);
    const last = 40 + cut.sizes.length - 1;
    expect(index.starts[last]!).to.be.below(to);
    expect(index.starts[last + 1]!).to.be.at.least(to);
    expect(plan.durationTicks).to.equal(index.starts[last + 1]! - keyframeAt(1));
  });

  it('rebuilds consistent tables whose samples are the source bytes and sum to the file size', () => {
    const plan = planOf(index, keyframeAt(1) + 10, keyframeAt(3) + 9_000);
    const out = cutFile(FIXTURE, plan);
    const cut = indexOf(out);
    const n = cut.sizes.length;
    expect(n).to.equal(plan.samples);
    // Keyframes 2, 3 and 4, renumbered.
    expect(Array.from(cut.syncs)).to.deep.equal([0, 40, 80]);
    const media = cut.sizes.reduce((a, s) => a + s, 0);
    expect(media).to.equal(plan.mediaLength);
    expect(plan.header.length + media).to.equal(out.length);
    expect(cut.offsets[0]).to.equal(plan.header.length);
    for (let i = 0; i < n; i++) {
      expect(cut.sizes[i]).to.equal(index.sizes[40 + i]);
      expect(cut.durations[i]).to.equal(index.durations[40 + i]);
      expect(cut.starts[i]).to.equal(index.starts[40 + i]! - keyframeAt(1));
    }
    for (let i = 0; i < n; i++) {
      const own = out.subarray(cut.offsets[i]!, cut.offsets[i]! + cut.sizes[i]!);
      const src = FIXTURE.subarray(index.offsets[40 + i]!, index.offsets[40 + i]! + cut.sizes[i]!);
      expect(own.equals(src), `sample ${i}`).to.equal(true);
    }
    // The headers say the cut's duration, in media and movie time.
    const top = read(out);
    const mdhd = find(top, ['moov', 'trak', 'mdia', 'mdhd']).body!;
    expect(mdhd.readUInt32BE(16)).to.equal(plan.durationTicks);
    const mvhd = find(top, ['moov', 'mvhd']).body!;
    expect(mvhd.readUInt32BE(16)).to.equal(Math.floor((plan.durationTicks * 1000) / TS));
    const tkhd = find(top, ['moov', 'trak', 'tkhd']).body!;
    expect(tkhd.readUInt32BE(20)).to.equal(mvhd.readUInt32BE(16));
    // One chunk, and the sample description as the Node wrote it.
    const stbl = ['moov', 'trak', 'mdia', 'minf', 'stbl'];
    expect(find(top, [...stbl, 'stsc']).body!.readUInt32BE(4)).to.equal(1);
    expect(find(top, [...stbl, 'stsd']).body!.equals(find(read(FIXTURE), [...stbl, 'stsd']).body!))
      .to.be.true;
  });

  it('keeps a whole-file window whole, and cuts the lead-in only up to the window', () => {
    const whole = planOf(index, 0, index.totalTicks);
    expect(whole.samples).to.equal(150);
    expect(whole.mediaLength).to.equal(index.sizes.reduce((a, s) => a + s, 0));
    expect(whole.durationTicks).to.equal(index.totalTicks);
    // A window inside one GOP still starts at that GOP's keyframe.
    const inside = planOf(index, keyframeAt(2) + 30_000, keyframeAt(2) + 31_000);
    expect(inside.startTicks).to.equal(keyframeAt(2));
    expect(inside.samples).to.be.greaterThan(1);
  });

  it('has nothing to cut for a window before the first frame or after the last', () => {
    expect(planCut(index, -2 * TS, -TS)).to.equal(null);
    expect(planCut(index, -TS, 0)).to.equal(null);
    expect(planCut(index, index.totalTicks, index.totalTicks + TS)).to.equal(null);
    // Starting before the part: from its first frame.
    expect(planOf(index, -TS, TS).startTicks).to.equal(0);
  });

  it('refuses files outside the layout the Node writes, saying why', () => {
    const stbl = ['moov', 'trak', 'mdia', 'minf', 'stbl'];
    const cases: Array<[string, Buffer, RegExp]> = [
      [
        'a second track',
        edited((top) => {
          const moov = find(top, ['moov']);
          moov.children!.push(find(top, ['moov', 'trak']));
        }),
        /2 trak boxes/,
      ],
      [
        '64-bit chunk offsets',
        edited((top) => void (find(top, [...stbl, 'stco']).type = 'co64')),
        /co64/,
      ],
      [
        'composition offsets',
        edited((top) => find(top, stbl).children!.push({ type: 'ctts', body: Buffer.alloc(8) })),
        /ctts/,
      ],
      [
        'an edit list',
        edited((top) =>
          find(top, ['moov', 'trak']).children!.push({ type: 'edts', body: Buffer.alloc(0) }),
        ),
        /edit list/,
      ],
      [
        'another codec',
        edited((top) => {
          const stsd = find(top, [...stbl, 'stsd']);
          stsd.body = Buffer.from(stsd.body!);
          stsd.body.write('hvc1', 12, 'latin1');
        }),
        /not avc1/,
      ],
      [
        'two sample descriptions',
        edited((top) => {
          const stsd = find(top, [...stbl, 'stsd']);
          const entry = stsd.body!.subarray(8);
          const body = Buffer.concat([stsd.body!.subarray(0, 8), entry, entry]);
          body.writeUInt32BE(2, 4);
          stsd.body = body;
        }),
        /2 sample descriptions/,
      ],
      [
        'a version-1 header',
        edited((top) => {
          const mvhd = find(top, ['moov', 'mvhd']);
          mvhd.body = Buffer.from(mvhd.body!);
          mvhd.body[0] = 1;
        }),
        /version 1/,
      ],
      [
        'a chunk offset past the end',
        edited((top) => {
          const stco = find(top, [...stbl, 'stco']);
          stco.body = Buffer.from(stco.body!);
          stco.body.writeUInt32BE(0x7fffffff, 8);
        }),
        /not where the one before it ends/,
      ],
      [
        'samples with a gap between them',
        (() => {
          // Same sizes, so the mdat still starts where it did; one sample moved by a byte.
          const top = read(FIXTURE);
          const stco = find(top, [...stbl, 'stco']);
          stco.body = Buffer.from(stco.body!);
          stco.body.writeUInt32BE(stco.body.readUInt32BE(12) + 1, 12);
          return write(top);
        })(),
        /sample 61 is not where/,
      ],
      [
        'an entry count larger than its table',
        edited((top) => {
          const stsz = find(top, [...stbl, 'stsz']);
          stsz.body = Buffer.from(stsz.body!);
          stsz.body.writeUInt32BE(1_000_000, 8);
        }),
        /stsz says 1000000 entries/,
      ],
      [
        'a first frame that is no keyframe',
        edited((top) => {
          const stss = find(top, [...stbl, 'stss']);
          stss.body = Buffer.from(stss.body!);
          stss.body.writeUInt32BE(2, 8);
        }),
        /first sample is not a keyframe/,
      ],
    ];
    for (const [what, file, reason] of [...cases, ...outOfPlace()]) {
      expect(refusal(file), what).to.match(reason);
    }
    // Cut short, or a moov over the cap: refused from its header alone.
    expect(refusal(FIXTURE.subarray(0, 100))).to.match(/moov runs past|cut short|runs past/);
    const huge = Buffer.from(FIXTURE);
    huge.writeUInt32BE(MAX_MOOV_BYTES + 1, huge.readUInt32BE(0));
    expect(refusal(huge)).to.match(/over 16777216/);
    expect(refusal(Buffer.from('not a video at all, just text'))).to.match(/ftyp/);
  });

  it('refuses a simulator recording, whose index comes after its media', () => {
    const ftypSize = FIXTURE.readUInt32BE(0);
    const top = read(FIXTURE);
    // ftyp, mdat, moov: the order `simctl io recordVideo` writes.
    const reordered = write([top[0]!, top[2]!, top[1]!]);
    expect(reordered.toString('latin1', ftypSize + 4, ftypSize + 8)).to.equal('mdat');
    expect(refusal(reordered)).to.match(/simulator recordings are not cut/);
  });

  it('refuses a cut past 32-bit chunk offsets, rather than calling it outside the window', () => {
    // The same index with every frame 1 GiB: a whole-file cut would be 150 GiB.
    const huge = { ...index, sizes: Uint32Array.from(index.sizes, () => 0x40000000) };
    expect(planCut(huge, 0, index.totalTicks)).to.deep.equal({
      refused: 'the cut is over 4 GiB, past 32-bit chunk offsets',
    });
  });

  it('reads only the index and the cut, never the whole object', async () => {
    // A large object: the fixture's file in front of 50 MB that is never read (bytes after the
    // mdat are allowed, and stand for a long recording's media here).
    const reads: Array<[number, number]> = [];
    const size = FIXTURE.length + 50 * 1024 * 1024;
    const reader = async (offset: number, length: number) => {
      reads.push([offset, length]);
      if (offset + length > size) throw new RangeError('outside the object');
      // Past the fixture, zeros: a reader that never got there never sees them.
      return Buffer.concat([FIXTURE.subarray(offset, offset + length)], length);
    };
    const parsed = await readIndex(reader, size);
    expect('index' in parsed).to.equal(true);
    expect(reads).to.deep.equal([[0, 64 * 1024]]);
    const plan = planOf((parsed as any).index, keyframeAt(2), keyframeAt(2) + TS);
    expect(plan.mediaOffset).to.be.greaterThan(0);
    expect(plan.mediaOffset + plan.mediaLength).to.be.at.most(FIXTURE.length);
    expect(plan.size).to.be.below(size / 1000);

    // A moov larger than the first read is read once more, exactly, and never past it.
    const bigReads: Array<[number, number]> = [];
    const top = read(FIXTURE);
    const moov = find(top, ['moov']);
    moov.children!.push({ type: 'free', body: Buffer.alloc(100_000) });
    const padded = write(top);
    const objectSize = padded.length + 50 * 1024 * 1024;
    const big = await readIndex(async (offset, length) => {
      bigReads.push([offset, length]);
      return padded.subarray(offset, offset + length);
    }, objectSize);
    // The padded moov's offsets no longer match: refused, after reading only the index.
    expect('refused' in big).to.equal(true);
    const moovEnd = padded.readUInt32BE(0) + padded.readUInt32BE(padded.readUInt32BE(0)) + 8;
    expect(bigReads).to.deep.equal([
      [0, 64 * 1024],
      [0, moovEnd],
    ]);
    expect(bigReads.reduce((a, [, l]) => a + l, 0)).to.be.below(objectSize / 100);
  });

  const ffprobe = spawnSync('ffprobe', ['-version']).status === 0;
  (ffprobe ? it : it.skip)(
    'makes a file ffprobe reads as the cut (when ffprobe is installed)',
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'xenon-cut-'));
      try {
        const plan = planOf(index, keyframeAt(1) + 100, keyframeAt(2) + 100);
        const file = path.join(dir, 'cut.mp4');
        writeFileSync(file, cutFile(FIXTURE, plan));
        // The NAL units are fake, so only the container is checked, never a decoded picture.
        const out = JSON.parse(
          execFileSync(
            'ffprobe',
            [
              '-v',
              'quiet',
              '-show_entries',
              'packet=pts,flags:format=duration',
              '-of',
              'json',
              file,
            ],
            { encoding: 'utf8' },
          ),
        );
        expect(out.packets).to.have.length(plan.samples);
        expect(out.packets[0].flags).to.match(/^K/);
        expect(out.packets[0].pts).to.equal(0);
        expect(Number(out.format.duration)).to.be.closeTo(plan.durationTicks / TS, 0.01);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
