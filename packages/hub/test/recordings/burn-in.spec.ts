/**
 * Marks burned into a copy of a recording part (docs/adr/0048): what is drawn when, how text is
 * escaped, the ffmpeg arguments, and a real burn when ffmpeg is installed (skipped otherwise).
 */
import { expect } from 'chai';
import { mkdtempSync, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { Readable } from 'stream';
import request from 'supertest';
import { BOOTSTRAP_PRINCIPAL } from '../../src/auth/principal';
import { MarkError } from '../../src/recordings/RecordingMarks';
import {
  BurnInError,
  BurnInService,
  burn,
  burnArgs,
  concatList,
  frameSvg,
  locateFfmpeg,
  overlaysFor,
  parseDimensions,
  parseDurationMs,
  parsePartEndMs,
  finishArgs,
  PACKET_ARGS,
  probeFfmpeg,
  runFfmpeg,
  safeColor,
  sweepStaleDirs,
  svgOf,
  timeline,
  xmlText,
  type Ffmpeg,
  type Overlay,
} from '../../src/recordings/BurnIn';

const T0 = Date.parse('2026-11-29T10:00:00.000Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const rect = (at: number, endAt: number | null, text: string | null = null) => ({
  at: iso(at),
  endAt: endAt === null ? null : iso(endAt),
  shape: 'rect' as const,
  geometry: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
  color: '#FF0000',
  text,
});

describe('burn-in: what is drawn, and when', () => {
  it('places marks and bookmarks in the part, clipped to it', () => {
    const overlays = overlaysFor(
      [rect(-5_000, 2_000), rect(3_000, null), rect(20_000, 25_000), rect(-9_000, -1_000)],
      [
        { at: iso(4_000), label: 'checkout' },
        { at: iso(-1_000), label: 'before the part' },
      ],
      T0,
      T0 + 10_000,
    );
    expect(overlays.map((o) => [o.draw.kind, o.startMs, o.endMs])).to.deep.equal([
      // Shown from before the part: from its first frame.
      ['mark', 0, 2_000],
      // Still showing when the next part starts: until then.
      ['mark', 3_000, 10_000],
      ['bookmark', 4_000, 8_000],
    ]);
  });

  it('cuts the part at every change, each moment with what shows', () => {
    const a: Overlay = { startMs: 1_000, endMs: 3_000, draw: { kind: 'bookmark', label: 'a' } };
    const b: Overlay = { startMs: 2_000, endMs: null, draw: { kind: 'bookmark', label: 'b' } };
    expect(timeline([a, b]).map((m) => [m.startMs, m.showing.length])).to.deep.equal([
      [0, 0],
      [1_000, 1],
      [2_000, 2],
      [3_000, 1],
    ]);
  });

  it('escapes every text and never passes a colour it did not check', () => {
    expect(xmlText(`<script>&"'\n\u0007x`)).to.equal('&lt;script&gt;&amp;&quot;&apos; x');
    expect(safeColor('#AbCdEf')).to.equal('#abcdef');
    expect(safeColor('red" onload="x')).to.equal('#ff3333');
    const svg = frameSvg(
      [
        {
          startMs: 0,
          endMs: null,
          draw: {
            kind: 'mark',
            mark: {
              shape: 'text',
              geometry: { x: 0.5, y: 0.5 },
              color: '#00ff00',
              text: '</text><image href="file:///etc/passwd"/>',
            },
          },
        },
        { startMs: 0, endMs: null, draw: { kind: 'bookmark', label: 'a & b' } },
      ],
      320,
      240,
    );
    expect(svg).not.to.contain('<image');
    expect(svg).to.contain('&lt;/text&gt;&lt;image');
    expect(svg).to.contain('a &amp; b');
  });

  it('draws shapes where the player draws them', () => {
    const o = (shape: any, geometry: any): Overlay => ({
      startMs: 0,
      endMs: null,
      draw: { kind: 'mark', mark: { shape, geometry, color: '#ff0000', text: null } },
    });
    expect(svgOf(o('rect', { x: 0.5, y: 0.5, w: -0.25, h: 0.25 }), 400, 200)).to.contain(
      'x="100" y="100" width="100" height="50"',
    );
    expect(svgOf(o('circle', { x: 0.5, y: 0.5, w: 0.1, h: 0.2 }), 400, 200)).to.contain(
      'cx="200" cy="100" rx="40" ry="40"',
    );
    expect(svgOf(o('freehand', { x: 0, y: 0, points: [[0.1, 0.5]] }), 400, 200)).to.contain(
      'points="40,100"',
    );
  });

  it("lists only the Hub's own file names for ffmpeg", () => {
    expect(
      concatList([
        { file: 'o0.png', startMs: 0 },
        { file: 'o1.png', startMs: 1_500 },
      ]),
    ).to.equal(
      "ffconcat version 1.0\nfile 'o0.png'\nduration 1.500\nfile 'o1.png'\nfile 'o1.png'\n",
    );
    expect(() => concatList([{ file: "x'.png", startMs: 0 }])).to.throw();
  });

  it('runs ffmpeg on fixed relative names, bounded in size', () => {
    const args = burnArgs('libx264', 1234);
    expect(args).to.include.members(['-nostdin', 'in.mp4', 'overlays.txt', 'burned.mp4']);
    expect(args[args.indexOf('-fs') + 1]).to.equal('1234');
    const finish = finishArgs(4_291, 1234);
    expect(finish).to.include.members(['-nostdin', 'burned.mp4', 'out.mp4']);
    expect(finish[finish.indexOf('-fs') + 1]).to.equal('1234');
    // The encoded copy is read back as MP4 from the local file only, like the stored part.
    expect(finish.slice(finish.indexOf('-i') - 4, finish.indexOf('-i'))).to.deep.equal([
      '-protocol_whitelist',
      'file',
      '-f',
      'mov',
    ]);
    for (const a of [args, finish, PACKET_ARGS]) {
      expect(a.filter((x) => x.startsWith('/') || x.includes('..'))).to.deep.equal([]);
    }
  });

  it('keeps every frame at its moment: no B-frames, the input time base, the last frame kept', () => {
    const x264 = burnArgs('libx264');
    expect(x264[x264.indexOf('-bf') + 1]).to.equal('0');
    expect(x264[x264.indexOf('-enc_time_base:v') + 1]).to.equal('demux');
    expect(x264[x264.indexOf('-fps_mode') + 1]).to.equal('passthrough');
    expect(x264.join(' ')).not.to.contain('tpad');
    // An older ffmpeg's spelling, and none at all when it takes neither.
    const old = burnArgs('libx264', undefined, { inputTimeBase: '-1' });
    expect(old[old.indexOf('-enc_time_base:v') + 1]).to.equal('-1');
    expect(burnArgs('libx264', undefined, { inputTimeBase: null })).not.to.include(
      '-enc_time_base:v',
    );
    // Cut where the part ends, and its last frame lasts until then.
    const vt = burnArgs('h264_videotoolbox', undefined, { endMs: 4_291 });
    expect(vt[vt.indexOf('-filter_complex') + 1]).to.contain(',trim=end=4.291000[v]');
    expect(vt[vt.indexOf('-bf') + 1]).to.equal('0');
    const finish = finishArgs(4_291);
    expect(finish[finish.indexOf('-bsf:v') + 1]).to.equal('setts=duration=4.291000/TB-PTS');
    expect(finish).to.include('copy');
    expect(finishArgs(null)).not.to.include('-bsf:v');
  });

  it("reads where a part ends from ffmpeg's list of its packets", () => {
    const framecrc = [
      '#tb 0: 1/90000',
      '#media_type 0: video',
      '0,          0,          0,     9000,       41, 0xe9040856, F=0x1',
      '0,      90000,      90000,   296191,       41, 0xf0940913, F=0x0',
      '0,      81000,      81000,     9000,       41, 0xdf6407f6, F=0x0',
      '',
    ].join('\n');
    expect(parsePartEndMs(framecrc)).to.be.closeTo(4_291.011, 0.001);
    expect(parsePartEndMs('#tb 0: 1/90000\n')).to.equal(null);
    expect(parsePartEndMs('')).to.equal(null);
  });

  it('reads the picture size from ffmpeg', () => {
    const stderr =
      "Input #0, mov,mp4, from 'in.mp4':\n  Stream #0:0[0x1](und): Video: h264 (High) " +
      '(avc1 / 0x31637661), yuv420p(progressive), 576x1280, 1234 kb/s, 30 fps\n';
    expect(parseDimensions(stderr)).to.deep.equal({ width: 576, height: 1280 });
    expect(parseDimensions('no video here')).to.equal(null);
  });

  it('takes XENON_FFMPEG only as an absolute path to an executable', async () => {
    expect(await locateFfmpeg({ XENON_FFMPEG: 'ffmpeg', PATH: '' })).to.equal(null);
    expect(await locateFfmpeg({ XENON_FFMPEG: '/nonexistent/ffmpeg', PATH: '' })).to.equal(null);
    expect(await locateFfmpeg({ PATH: '' })).to.equal(null);
  });
});

describe('burn-in with a real ffmpeg', function () {
  this.timeout(120_000);
  let ffmpeg: Ffmpeg | null = null;
  let dir: string;

  before(async function () {
    const found = await locateFfmpeg(process.env);
    ffmpeg = found ? await probeFfmpeg(found) : null;
    if (!ffmpeg) this.skip();
  });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xenon-burn-test-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** The colour of one pixel of the frame at `seconds`. */
  async function pixel(file: string, seconds: number, x: number, y: number) {
    const ran = await runFfmpeg(
      ffmpeg!.path,
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-ss',
        String(seconds),
        '-i',
        file,
        '-frames:v',
        '1',
        '-f',
        'image2',
        '-c:v',
        'png',
        'frame.png',
      ],
      { cwd: dir },
    );
    expect(ran.code, ran.stderr).to.equal(0);
    const sharp = (await import('sharp')).default;
    const { data, info } = await sharp(path.join(dir, 'frame.png'))
      .raw()
      .toBuffer({ resolveWithObject: true });
    const at = (y * info.width + x) * info.channels;
    await fs.rm(path.join(dir, 'frame.png'));
    return { r: data[at]!, g: data[at + 1]!, b: data[at + 2]! };
  }

  it('draws a mark onto the picture from its moment, nowhere before', async () => {
    // No recorded fixture on main: a plain black clip, so the mark's colour is all there is.
    const made = await runFfmpeg(
      ffmpeg!.path,
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=320x240:r=10:d=3',
        '-c:v',
        ffmpeg!.encoder,
        '-pix_fmt',
        'yuv420p',
        'in.mp4',
      ],
      { cwd: dir },
    );
    expect(made.code, made.stderr).to.equal(0);
    const overlays = overlaysFor([rect(1_000, null)], [{ at: iso(500), label: 'x' }], T0, null);
    const size = await burn(ffmpeg!, dir, overlays);
    expect(size).to.be.greaterThan(0);
    const out = path.join(dir, 'out.mp4');
    // The rectangle's left edge is at x = 80 (0.25 × 320), from y = 60 to 180.
    const before = await pixel(out, 0.2, 80, 120);
    expect(before.r, 'nothing drawn before the mark').to.be.below(60);
    let red = 0;
    for (const x of [78, 79, 80, 81, 82]) red = Math.max(red, (await pixel(out, 2, x, 120)).r);
    expect(red, 'the mark is drawn once it shows').to.be.above(120);
    const inside = await pixel(out, 2, 160, 120);
    expect(inside.r, 'a rectangle is drawn, not filled').to.be.below(60);
    // The overlay frames and the copied input stay in the burn's own directory.
    const files = await fs.readdir(dir);
    expect(files).to.include.members(['in.mp4', 'out.mp4', 'overlays.txt', 'o0.png']);
  });

  /** Every packet's start and length in seconds, as ffmpeg reads `file` (`framecrc`). */
  async function packets(file: string): Promise<{ at: number; length: number }[]> {
    const ran = await runFfmpeg(
      ffmpeg!.path,
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-i',
        file,
        '-map',
        '0:v',
        '-c',
        'copy',
        '-f',
        'framecrc',
        '-',
      ],
      { cwd: dir },
    );
    expect(ran.code, ran.stderr).to.equal(0);
    const tb = /#tb 0: (\d+)\/(\d+)/.exec(ran.stdout);
    expect(tb, ran.stdout).to.not.equal(null);
    const unit = Number(tb![1]) / Number(tb![2]);
    return ran.stdout
      .split('\n')
      .filter((l) => /^0,/.test(l))
      .map((l) => l.split(',').map((f) => f.trim()))
      .map((f) => ({ at: Number(f[2]) * unit, length: Number(f[3]) * unit }))
      .sort((a, b) => a.at - b.at);
  }

  it('keeps how long a still last frame stays on screen, and when every frame shows', async () => {
    // A phone writes a frame only when the screen changes: a take that ends on a still screen
    // holds its last frame for seconds (a real Galaxy S9 part: 11 frames in 1 s, then 3.291 s).
    // B-frames and a frame-rate time base made the copy 1.1 s long (2026-12-01).
    const encoded = await runFfmpeg(
      ffmpeg!.path,
      [
        ...['-nostdin', '-loglevel', 'error', '-f', 'lavfi'],
        ...['-i', 'color=c=black:s=622x1280:r=10:d=1.1', '-c:v', ffmpeg!.encoder],
        // A phone's stream has no B-frames, so its last packet is its last frame.
        ...['-bf', '0', '-pix_fmt', 'yuv420p', 'short.mp4'],
      ],
      { cwd: dir },
    );
    expect(encoded.code, encoded.stderr).to.equal(0);
    const held = await runFfmpeg(
      ffmpeg!.path,
      [
        ...['-nostdin', '-loglevel', 'error', '-i', 'short.mp4', '-c', 'copy'],
        ...['-video_track_timescale', '90000'],
        ...['-bsf:v', 'setts=duration=if(eq(N\\,10)\\,3.291/TB\\,DURATION)', 'in.mp4'],
      ],
      { cwd: dir },
    );
    expect(held.code, held.stderr).to.equal(0);
    const source = await packets('in.mp4');
    const sourceEnd = source.at(-1)!.at + source.at(-1)!.length;
    expect(sourceEnd, 'the fixture holds its last frame').to.be.closeTo(4.291, 0.001);

    // A mark placed before the part, as on the phone: one overlay for the whole part.
    await burn(ffmpeg!, dir, overlaysFor([rect(-1_000, null)], [], T0, null));
    const burned = await packets('out.mp4');
    const end = burned.at(-1)!.at + burned.at(-1)!.length;
    expect(end, 'the copy lasts as long as the part').to.be.closeTo(sourceEnd, 0.002);
    // Every frame of the part shows at its own moment.
    for (const p of source) {
      expect(
        burned.some((b) => Math.abs(b.at - p.at) < 0.001),
        `a frame at ${p.at.toFixed(3)} s`,
      ).to.equal(true);
    }
    expect(burned.length).to.equal(source.length);
  });

  it('ends the copy where the part ends when a label goes away during its still last frame', async () => {
    // A real S9 part: the bookmark's label went away 0.11 s into the last frame, held 1.4 s. The
    // frame the overlay added there took the whole hold, and the copy ran 0.115 s past the part
    // until `finishArgs` set the last frame's length. ffmpeg adds that frame only in some layouts
    // (not this generated one, as tried); the end must hold either way.
    const encoded = await runFfmpeg(
      ffmpeg!.path,
      [
        ...['-nostdin', '-loglevel', 'error', '-f', 'lavfi'],
        ...['-i', 'color=c=black:s=320x240:r=10:d=1.1', '-c:v', ffmpeg!.encoder],
        ...['-bf', '0', '-pix_fmt', 'yuv420p', 'short.mp4'],
      ],
      { cwd: dir },
    );
    expect(encoded.code, encoded.stderr).to.equal(0);
    const held = await runFfmpeg(
      ffmpeg!.path,
      [
        ...['-nostdin', '-loglevel', 'error', '-i', 'short.mp4', '-c', 'copy'],
        ...['-video_track_timescale', '90000'],
        ...['-bsf:v', 'setts=duration=if(eq(N\\,10)\\,3.291/TB\\,DURATION)', 'in.mp4'],
      ],
      { cwd: dir },
    );
    expect(held.code, held.stderr).to.equal(0);
    const source = await packets('in.mp4');
    const sourceEnd = source.at(-1)!.at + source.at(-1)!.length;
    // As on the phone: two marks and a bookmark close together, the bookmark's label going away
    // 4 s later, inside the last frame (shown from 1.0 s to 4.291 s).
    await burn(
      ffmpeg!,
      dir,
      overlaysFor(
        [rect(-1_000, null), rect(-986, null)],
        [{ at: iso(-978), label: 'gone' }],
        T0,
        null,
      ),
    );
    const burned = await packets('out.mp4');
    const end = burned.at(-1)!.at + burned.at(-1)!.length;
    expect(end, 'the copy ends with the part').to.be.closeTo(sourceEnd, 0.002);
    // Every frame of the part at its moment, and at most the one where the label goes.
    for (const p of source) {
      expect(
        burned.some((b) => Math.abs(b.at - p.at) < 0.001),
        `a frame at ${p.at}`,
      ).to.equal(true);
    }
    expect(burned.length).to.be.within(source.length, source.length + 1);
  });

  it('ends the copy where the part ends, whatever is drawn after it', async () => {
    // A mark is clipped to the next part's start, not this part's end: one that changes after
    // the last frame made ffmpeg add frames there (a real 0.3 s part became 13 s, 2026-12-01).
    const made = await runFfmpeg(
      ffmpeg!.path,
      [
        ...['-nostdin', '-loglevel', 'error', '-f', 'lavfi'],
        ...['-i', 'color=c=black:s=320x240:r=10:d=1', '-c:v', ffmpeg!.encoder],
        ...['-bf', '0', '-pix_fmt', 'yuv420p', 'in.mp4'],
      ],
      { cwd: dir },
    );
    expect(made.code, made.stderr).to.equal(0);
    const source = await packets('in.mp4');
    const sourceEnd = source.at(-1)!.at + source.at(-1)!.length;
    // Shown from 0.5 s until 6 s, and a bookmark at 3 s: both change after the part's end.
    await burn(
      ffmpeg!,
      dir,
      overlaysFor([rect(500, 6_000)], [{ at: iso(3_000), label: 'later' }], T0, T0 + 20_000),
    );
    const burned = await packets('out.mp4');
    const end = burned.at(-1)!.at + burned.at(-1)!.length;
    expect(end, 'the copy ends with the part').to.be.closeTo(sourceEnd, 0.002);
    // The mark's own start, inside the part, may add one frame over a still picture.
    expect(burned.length).to.be.within(source.length, source.length + 2);
  });

  it("finds a long part's end past the output ffmpeg's runner keeps", async () => {
    // 30 000 packets: their listing is over 1 MiB, the most of an output kept from its start.
    const ran = await runFfmpeg(
      ffmpeg!.path,
      [
        ...['-nostdin', '-loglevel', 'error', '-f', 'lavfi'],
        ...['-i', 'color=c=black:s=16x16:r=1000:d=30', '-f', 'framecrc', '-'],
      ],
      { cwd: dir, stdoutTail: true },
    );
    expect(ran.code, ran.stderr).to.equal(0);
    expect(ran.stdout.length).to.be.above(1024 * 1024);
    expect(parsePartEndMs(ran.stdout)).to.be.closeTo(30_000, 1);
  });

  it('reads how long a part lasts from ffmpeg', () => {
    const stderr = "Input #0, mov,mp4, from 'in.mp4':\n  Duration: 00:01:04.29, start: 0.000000\n";
    expect(parseDurationMs(stderr)).to.equal(64_290);
    expect(parseDurationMs('  Duration: N/A, bitrate: N/A')).to.equal(null);
  });
});

describe('burn-in: the route', function () {
  this.timeout(120_000);

  const part = (id: string, startedAt: number) => ({
    artifactId: id,
    name: `${id}.mp4`,
    startedAt: iso(startedAt),
    approximate: false,
    sizeBytes: 1000,
    sha256: 'ab'.repeat(32),
  });

  function app(opts: {
    env: NodeJS.ProcessEnv;
    video?: () => NodeJS.ReadableStream | null;
    maxOutputBytes?: number;
  }) {
    const audited: any[] = [];
    // Each test's own directory for burns, so what it finds there is its own doing.
    const root = mkdtempSync(path.join(os.tmpdir(), 'xenon-burn-test-root-'));
    roots.push(root);
    const service = new BurnInService({
      marks: {
        read: async (_org: string, sessionId: string) => {
          if (sessionId !== 's1') throw new MarkError(404, 'not_found', 'unknown session');
          return { sessionId, parts: [part('v1', 0)], marks: [rect(500, null)], bookmarks: [] };
        },
      } as any,
      artifacts: { open: async () => (opts.video ? opts.video() : null) } as any,
      audit: { record: async (e: any) => void audited.push(e) },
      env: opts.env,
      maxOutputBytes: opts.maxOutputBytes,
      tempRoot: root,
    });
    const server = express();
    server.get('/s/:id', (req, res) => {
      req.principal = BOOTSTRAP_PRINCIPAL;
      void service.serve(req, res, req.params.id);
    });
    return { server, service, audited, root };
  }
  const roots: string[] = [];
  after(async () => {
    for (const root of roots) await fs.rm(root, { recursive: true, force: true });
  });

  const usable = async () => {
    const found = await locateFfmpeg(process.env);
    return found ? probeFfmpeg(found) : null;
  };

  it('answers 501 without an ffmpeg, 404 for an unknown session or part, 400 for a bad part', async () => {
    const { server } = app({ env: { PATH: '' } });
    const off = await request(server).get('/s/s1').expect(501);
    expect(off.body.error).to.equal('burn_in_unavailable');
    expect((await request(server).get('/s/nope').expect(404)).body.error).to.equal('not_found');
    expect((await request(server).get('/s/s1?part=2').expect(404)).body.error).to.equal(
      'not_found',
    );
    expect((await request(server).get('/s/s1?part=0').expect(400)).body.error).to.equal(
      'invalid_request',
    );
  });

  it('answers 429 while two burns run', async function () {
    if (!(await usable())) this.skip();
    const { server, service } = app({ env: process.env });
    const a = service.slots.take()!;
    const b = service.slots.take()!;
    expect((await request(server).get('/s/s1').expect(429)).body.error).to.equal('busy');
    a();
    b();
  });

  it('streams the burned copy, audits it and leaves no temporary files', async function () {
    const ffmpeg = await usable();
    if (!ffmpeg) this.skip();
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'xenon-burn-test-src-'));
    try {
      const made = await runFfmpeg(
        ffmpeg!.path,
        [
          ...['-nostdin', '-loglevel', 'error', '-f', 'lavfi'],
          ...['-i', 'color=c=black:s=160x120:r=10:d=1'],
          ...['-c:v', ffmpeg!.encoder, '-pix_fmt', 'yuv420p', 'clip.mp4'],
        ],
        { cwd: work },
      );
      expect(made.code, made.stderr).to.equal(0);
      const clip = await fs.readFile(path.join(work, 'clip.mp4'));
      const { server, audited, root } = app({
        env: process.env,
        video: () => Readable.from([clip]),
      });
      const res = await request(server)
        .get('/s/s1?part=1')
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(res.headers['content-type']).to.equal('video/mp4');
      expect(res.headers['content-disposition']).to.contain('session-s1-part1-marked.mp4');
      // An MP4: its first box is ftyp.
      expect((res.body as Buffer).subarray(4, 8).toString()).to.equal('ftyp');
      expect(audited.map((a) => a.action)).to.deep.equal(['session.recording_burn']);
      // Removed before the answer went out, not after.
      expect(await fs.readdir(root)).to.deep.equal([]);
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
  });

  /** A one-second black clip made by ffmpeg, as bytes. */
  async function clipOf(ffmpeg: Ffmpeg): Promise<Buffer> {
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'xenon-burn-test-clip-'));
    try {
      const made = await runFfmpeg(
        ffmpeg.path,
        [
          ...['-nostdin', '-loglevel', 'error', '-f', 'lavfi'],
          ...['-i', 'color=c=black:s=160x120:r=10:d=1'],
          ...['-c:v', ffmpeg.encoder, '-pix_fmt', 'yuv420p', 'clip.mp4'],
        ],
        { cwd: work },
      );
      expect(made.code, made.stderr).to.equal(0);
      return await fs.readFile(path.join(work, 'clip.mp4'));
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
  }

  it('answers 413 for a copy that reaches its size limit, never a cut-short 200', async function () {
    const ffmpeg = await usable();
    if (!ffmpeg) this.skip();
    const clip = await clipOf(ffmpeg!);
    const { server, audited, root } = app({
      env: process.env,
      video: () => Readable.from([clip]),
      maxOutputBytes: 1000,
    });
    expect((await request(server).get('/s/s1').expect(413)).body.error).to.equal('too_large');
    expect(audited).to.deep.equal([]);
    expect(await fs.readdir(root)).to.deep.equal([]);
  });

  it('reads the stored part as MP4 from the local file only: a playlist fetches nothing', async function () {
    const ffmpeg = await usable();
    if (!ffmpeg) this.skip();
    let hits = 0;
    const target = http.createServer((_req, res) => {
      hits++;
      res.end('x');
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const port = (target.address() as AddressInfo).port;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xenon-burn-test-ssrf-'));
    try {
      for (const body of [
        // An HLS playlist naming a URL, uploaded as the part.
        `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://127.0.0.1:${port}/seg.ts\n#EXT-X-ENDLIST\n`,
        // A concat list naming another file.
        `ffconcat version 1.0\nfile '/etc/hosts'\nfile 'http://127.0.0.1:${port}/x.mp4'\n`,
      ]) {
        await fs.writeFile(path.join(dir, 'in.mp4'), body);
        const err = await burn(ffmpeg!, dir, []).catch((e) => e);
        expect(err).to.be.instanceOf(BurnInError);
        expect(err.code).to.equal('unreadable_video');
      }
      expect(hits).to.equal(0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
      await new Promise((resolve) => target.close(resolve));
    }
  });

  it('removes burn directories older than a burn may take, and only those', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xenon-sweep-test-'));
    try {
      const old = path.join(root, 'xenon-burn-old');
      const fresh = path.join(root, 'xenon-burn-fresh');
      const other = path.join(root, 'someone-else');
      for (const d of [old, fresh, other]) await fs.mkdir(d);
      const past = new Date(Date.now() - 60 * 60_000);
      await fs.utimes(old, past, past);
      await fs.utimes(other, past, past);
      expect(await sweepStaleDirs(15 * 60_000, root)).to.equal(1);
      expect((await fs.readdir(root)).sort()).to.deep.equal(['someone-else', 'xenon-burn-fresh']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('kills ffmpeg at once for a client that left before it started', async function () {
    const ffmpeg = await usable();
    if (!ffmpeg) this.skip();
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    const ran = await runFfmpeg(
      ffmpeg!.path,
      ['-nostdin', '-f', 'lavfi', '-i', 'color=c=black:s=160x120:d=600', '-f', 'null', '-'],
      { signal: controller.signal },
    );
    expect(ran.code).to.not.equal(0);
    expect(Date.now() - started).to.be.below(5_000);
  });
});
