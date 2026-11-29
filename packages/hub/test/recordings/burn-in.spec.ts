/**
 * Marks burned into a copy of a recording part (docs/adr/0048): what is drawn when, how text is
 * escaped, the ffmpeg arguments, and a real burn when ffmpeg is installed (skipped otherwise).
 */
import { expect } from 'chai';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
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
