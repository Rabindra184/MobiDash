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
    expect(args).to.include.members(['-nostdin', 'in.mp4', 'overlays.txt', 'out.mp4']);
    expect(args[args.indexOf('-fs') + 1]).to.equal('1234');
    expect(args.filter((a) => a.startsWith('/') || a.includes('..'))).to.deep.equal([]);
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
