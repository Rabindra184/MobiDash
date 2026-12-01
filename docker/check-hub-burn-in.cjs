/**
 * Burns a mark and a bookmark label into an H.264 clip inside the Hub image, with the image's own
 * ffmpeg, fonts and user and the Hub's compiled burn-in code (ADR-0048). Without it a Hub image
 * whose ffmpeg lacks overlay, concat, png or H.264, or takes neither spelling of the input time
 * base, answers 501 or 502 on every burn and nothing else notices.
 *
 * The clip is made here, black, portrait and Baseline like a phone's part: the recording fixture
 * of the cut tests (`xenon-gops.mp4`) has the Node's MP4 layout but no decodable pictures.
 *
 * Run against a built image (CI's Docker job does this):
 *   docker run --rm --entrypoint node \
 *     -v "$PWD/docker/check-hub-burn-in.cjs:/check/check.cjs:ro" <hub image> /check/check.cjs
 */
'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const BURN_IN = '/app/packages/hub/dist/recordings/BurnIn.js';
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const iso = (ms) => new Date(T0 + ms).toISOString();

class CheckFailed extends Error {}
/** Stops the check; thrown, so the temporary directory is still removed. */
function fail(message) {
  throw new CheckFailed(message);
}

async function main() {
  const { locateFfmpeg, probeFfmpeg, burn, overlaysFor, runFfmpeg } = require(BURN_IN);
  const found = await locateFfmpeg(process.env);
  if (!found) fail('no ffmpeg on PATH or in XENON_FFMPEG');
  const ffmpeg = await probeFfmpeg(found);
  if (!ffmpeg) fail(`${found} lacks overlay, scale, concat, png or an H.264 encoder`);
  console.log(
    `ffmpeg ${found}: encoder ${ffmpeg.encoder}, input time base ${ffmpeg.inputTimeBase ?? 'none'}`,
  );
  if (!ffmpeg.inputTimeBase) fail('ffmpeg takes neither -enc_time_base demux nor -1');

  const WIDTH = 720;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xenon-burn-check-'));
  try {
    const made = await runFfmpeg(
      ffmpeg.path,
      [
        ...['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=black:s=${WIDTH}x1280:r=20:d=4`],
        ...['-c:v', ffmpeg.encoder],
        // Baseline like a phone's part; the option is spelled so for libx264 only.
        ...(ffmpeg.encoder === 'libx264' ? ['-profile:v', 'baseline'] : []),
        ...['-pix_fmt', 'yuv420p', 'in.mp4'],
      ],
      { cwd: dir },
    );
    if (made.code !== 0) fail(`could not make the clip: ${made.stderr.slice(0, 500)}`);
    // A red rectangle from 1 s on, and a bookmark label (text, so the font is exercised).
    const marks = [
      {
        at: iso(1_000),
        endAt: null,
        shape: 'rect',
        geometry: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
        color: '#FF0000',
        text: 'checked',
      },
    ];
    const overlays = overlaysFor(marks, [{ at: iso(500), label: 'bookmark' }], T0, null);
    const size = await burn(ffmpeg, dir, overlays);
    if (!(size > 0)) fail('the burned copy is empty');

    // One frame as raw RGB in a file (runFfmpeg keeps stdout as text, which would mangle bytes).
    const frame = async (seconds) => {
      const ran = await runFfmpeg(
        ffmpeg.path,
        [
          ...['-nostdin', '-loglevel', 'error', '-y', '-ss', String(seconds), '-i', 'out.mp4'],
          ...['-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24'],
          'frame.rgb',
        ],
        { cwd: dir },
      );
      if (ran.code !== 0) fail(`could not read the burned copy: ${ran.stderr.slice(0, 500)}`);
      const bytes = await fs.readFile(path.join(dir, 'frame.rgb'));
      return (x, y) => {
        const at = (y * WIDTH + x) * 3;
        return { r: bytes[at], g: bytes[at + 1], b: bytes[at + 2] };
      };
    };
    const early = await frame(0.2);
    const later = await frame(2);
    // The rectangle's left edge is at x = 180 (0.25 × 720), from y = 320 to 960.
    let red = 0;
    for (let x = 177; x <= 183; x++) red = Math.max(red, later(x, 640).r);
    console.log(`edge red before the mark ${early(180, 640).r}, after ${red}; ${size} bytes burned`);
    if (!(red > 120 && red - early(180, 640).r > 60)) fail('the mark is not on the picture');
    // The bookmark's white text, on its dark box at the top from x = 26 (26 px type at 720 wide).
    // Without a usable font Pango draws a hollow box per letter instead: about 176 white pixels
    // against about 1135 for the word in DejaVu Sans Bold (measured in this image, 2026-12-01).
    let white = 0;
    for (let y = 20; y <= 50; y++) {
      for (let x = 26; x <= 240; x++) {
        const p = later(x, y);
        if (p.r > 180 && p.g > 180 && p.b > 180) white++;
      }
    }
    console.log(`bookmark label: ${white} white pixels`);
    if (white < 500) fail('the bookmark label is not drawn in a font: is one installed?');
    console.log('burn-in check passed');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  const message = err instanceof CheckFailed ? err.message : (err && err.stack) || String(err);
  console.error(`burn-in check failed: ${message}`);
  process.exit(1);
});
