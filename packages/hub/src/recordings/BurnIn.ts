/**
 * Marks burned into a copy of a recording part (docs/adr/0048). The stored part is never changed:
 * the Hub copies it into a private temporary directory, draws each moment's marks and bookmark
 * labels into transparent PNGs it renders itself (SVG through sharp, every text XML-escaped), and
 * has ffmpeg overlay that sequence on the video. ffmpeg is optional (`XENON_FFMPEG`, else on
 * PATH); without it, or without what the overlay needs, the route answers 501.
 *
 * ffmpeg runs as a child process with an argument array (never a shell), in the temporary
 * directory, on file names the Hub chose; no mark text ever reaches its arguments or a filter
 * string. It is bounded in time and output size and killed when the client goes away.
 */
import { spawn } from 'child_process';
import { createWriteStream, promises as fs, constants as fsConstants } from 'fs';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import type { Request, Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import type { AuditSink } from '../audit/AuditService';
import type { ArtifactService } from '../artifacts/ArtifactService';
import { hiddenKindsFor } from '../artifacts/ArtifactService';
import { ZipSlots } from '../artifacts/zipStream';
import { MarkError, type BookmarkView, type MarkView, type RecordingMarks } from './RecordingMarks';

const log = createLogger('BurnIn');

/** How long a bookmark's label stays on screen. */
export const BOOKMARK_LABEL_MS = 4_000;
/** Distinct moments (sets of visible marks) one burn renders at most. */
export const MAX_OVERLAYS = 3_000;
/** The stored part read in, at most. */
const MAX_INPUT_BYTES = 4 * 1024 ** 3;
/** The burned copy written out, at most (ffmpeg's `-fs`). */
const MAX_OUTPUT_BYTES = 4 * 1024 ** 3;
/** One burn, end to end. */
const TIMEOUT_MS = 15 * 60_000;
/** The longest side of a picture marks are burned into (the overlay frames are this size). */
export const MAX_PICTURE = 4096;
/** An output this close to `-fs` is taken as cut short there. */
const FS_MARGIN = 256 * 1024;
/** How long a failed ffmpeg probe stands before it is tried again. */
const PROBE_RETRY_MS = 60_000;
/** What is kept of ffmpeg's error output for the log. */
const MAX_STDERR = 16 * 1024;

export class BurnInError extends MarkError {}

// --- What a burn draws, and when -----------------------------------------------------------------

/** One mark or bookmark label, in milliseconds into the part. */
export interface Overlay {
  startMs: number;
  /** Null: until the part ends. */
  endMs: number | null;
  draw:
    | { kind: 'mark'; mark: Pick<MarkView, 'shape' | 'geometry' | 'color' | 'text'> }
    | { kind: 'bookmark'; label: string };
}

/** The marks and bookmarks of the part starting at `partStart` (ms), placed in it. */
export function overlaysFor(
  marks: Pick<MarkView, 'at' | 'endAt' | 'shape' | 'geometry' | 'color' | 'text'>[],
  bookmarks: Pick<BookmarkView, 'at' | 'label'>[],
  partStart: number,
  nextPartStart: number | null,
): Overlay[] {
  const out: Overlay[] = [];
  const end = nextPartStart === null ? null : nextPartStart - partStart;
  for (const m of marks) {
    const startMs = Math.max(0, Date.parse(m.at) - partStart);
    let endMs = m.endAt ? Date.parse(m.endAt) - partStart : end;
    if (end !== null && endMs !== null) endMs = Math.min(endMs, end);
    if (endMs !== null && endMs <= startMs) continue;
    if (end !== null && startMs >= end) continue;
    out.push({ startMs, endMs, draw: { kind: 'mark', mark: m } });
  }
  for (const b of bookmarks) {
    const at = Date.parse(b.at) - partStart;
    // A bookmark before this part, or in the next one, is not this part's.
    if (at < 0 || (end !== null && at >= end)) continue;
    out.push({
      startMs: at,
      endMs: at + BOOKMARK_LABEL_MS,
      draw: { kind: 'bookmark', label: b.label },
    });
  }
  return out;
}

/** The moments at which what is shown changes, each with what shows until the next. */
export function timeline(overlays: Overlay[]): { startMs: number; showing: Overlay[] }[] {
  const cuts = new Set<number>([0]);
  for (const o of overlays) {
    cuts.add(o.startMs);
    if (o.endMs !== null) cuts.add(o.endMs);
  }
  const times = [...cuts].sort((a, b) => a - b);
  return times.map((t) => ({
    startMs: t,
    showing: overlays.filter((o) => o.startMs <= t && (o.endMs === null || o.endMs > t)),
  }));
}

// --- Drawing -------------------------------------------------------------------------------------

/** Text for SVG: the five XML specials escaped, control characters and newlines dropped. */
export function xmlText(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
  );
}

/** A colour as stored (`#RRGGBB`); anything else is drawn red rather than passed on. */
export function safeColor(value: string): string {
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value.toLowerCase() : '#ff3333';
}

const num = (v: number) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);

/** One overlay as SVG elements on a `width` × `height` picture, matching the dashboard player. */
export function svgOf(o: Overlay, width: number, height: number): string {
  const stroke = Math.max(4, Math.round(Math.min(width, height) / 120));
  const font = Math.max(14, Math.round(Math.min(width, height) / 28));
  if (o.draw.kind === 'bookmark') {
    const label = xmlText(o.draw.label.slice(0, 120));
    const pad = Math.round(font / 2);
    return (
      `<g><rect x="${pad}" y="${pad}" width="${num(width - 2 * pad)}" height="${num(font * 1.8)}" ` +
      `fill="#000000" fill-opacity="0.6"/>` +
      `<text x="${pad * 2}" y="${num(pad + font * 1.25)}" font-family="sans-serif" ` +
      `font-size="${font}" font-weight="600" fill="#ffffff">${label}</text></g>`
    );
  }
  const { shape, geometry: g, color, text } = o.draw.mark;
  const c = safeColor(color);
  const x = num(g.x * width);
  const y = num(g.y * height);
  const dw = num((g.w ?? 0) * width);
  const dh = num((g.h ?? 0) * height);
  const line = `stroke="${c}" stroke-width="${stroke}" fill="none" stroke-linecap="round" stroke-linejoin="round"`;
  switch (shape) {
    case 'rect':
      return `<rect x="${Math.min(x, x + dw)}" y="${Math.min(y, y + dh)}" width="${Math.abs(dw)}" height="${Math.abs(dh)}" ${line}/>`;
    case 'circle':
      return `<ellipse cx="${x}" cy="${y}" rx="${Math.abs(dw)}" ry="${Math.abs(dh)}" ${line}/>`;
    case 'arrow': {
      const angle = Math.atan2(dh, dw);
      const tip = { x: num(x + dw), y: num(y + dh) };
      const headLength = stroke * 4;
      const head = (a: number) =>
        `${num(tip.x - headLength * Math.cos(angle - a))},${num(tip.y - headLength * Math.sin(angle - a))}`;
      return (
        `<g ${line}><line x1="${x}" y1="${y}" x2="${tip.x}" y2="${tip.y}"/>` +
        `<polyline points="${head(0.45)} ${tip.x},${tip.y} ${head(-0.45)}"/></g>`
      );
    }
    case 'freehand': {
      const points = (g.points ?? [])
        .map(([px, py]) => `${num(px * width)},${num(py * height)}`)
        .join(' ');
      return `<polyline points="${points}" ${line}/>`;
    }
    case 'text':
      return (
        `<text x="${x}" y="${y}" font-family="sans-serif" font-size="${font}" font-weight="600" ` +
        `fill="${c}" stroke="#000000" stroke-width="1">${xmlText(text ?? '')}</text>`
      );
    default:
      return '';
  }
}

/** A whole overlay frame: transparent, the picture's size, with these overlays drawn. */
export function frameSvg(showing: Overlay[], width: number, height: number): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}">${showing.map((o) => svgOf(o, width, height)).join('')}</svg>`
  );
}

/** ffmpeg's concat list of the overlay frames, by the names the Hub gave them. */
export function concatList(frames: { file: string; startMs: number }[]): string {
  const lines = ['ffconcat version 1.0'];
  frames.forEach((f, i) => {
    if (!/^o\d+\.png$/.test(f.file)) throw new Error('unexpected overlay file name');
    lines.push(`file '${f.file}'`);
    const next = frames[i + 1];
    if (next) lines.push(`duration ${((next.startMs - f.startMs) / 1000).toFixed(3)}`);
  });
  // The concat demuxer takes the last file's duration only when it is listed again.
  const last = frames[frames.length - 1];
  if (last) lines.push(`file '${last.file}'`);
  return lines.join('\n') + '\n';
}

// --- ffmpeg --------------------------------------------------------------------------------------

export interface Ffmpeg {
  path: string;
  /** The H.264 encoder it has, best first. */
  encoder: string;
  /**
   * How this ffmpeg spells "encode in the input's time base" for `-enc_time_base`: `demux` from
   * ffmpeg 6.1, `-1` before (Debian bookworm's 5.1); null when it takes neither.
   */
  inputTimeBase?: 'demux' | '-1' | null;
}

const ENCODERS = ['libx264', 'h264_videotoolbox', 'libopenh264'] as const;

/**
 * The stored part, read as MP4 only and from the local file only. ffmpeg otherwise picks a
 * demuxer from the content: an HLS playlist or a concat list uploaded as a video would have it
 * fetch URLs or read other files.
 */
export const INPUT_VIDEO = ['-protocol_whitelist', 'file', '-f', 'mov', '-i', 'in.mp4'];
/** The overlay frames: the Hub's own concat list, of plain relative names only (`-safe 1`). */
export const INPUT_OVERLAYS = [
  '-protocol_whitelist',
  'file',
  '-f',
  'concat',
  '-safe',
  '1',
  '-i',
  'overlays.txt',
];

/** Arguments for reading a file's picture size (ffmpeg prints it and exits). */
export const PROBE_ARGS = ['-nostdin', '-hide_banner', ...INPUT_VIDEO];

export interface BurnTiming {
  /** `Ffmpeg.inputTimeBase`; null leaves `-enc_time_base` out. */
  inputTimeBase?: Ffmpeg['inputTimeBase'];
  /** How long the part lasts, when ffmpeg said; the copy is cut there. */
  endMs?: number | null;
}

/**
 * The arguments of a burn's encoding, all names relative to its temporary directory. It writes
 * `burned.mp4`; `finishArgs` makes that `out.mp4`.
 *
 * Every frame of the part keeps its moment, and the copy ends where the part does. A phone writes
 * a frame only when the screen changes, so a take that ends on a still screen holds its last frame
 * for seconds; a real 4.29 s part came out 1.1 s long (2026-12-01). So:
 * - `-fps_mode passthrough`: no frame is added or dropped for a frame rate;
 * - the input's own time base (`-enc_time_base`), not one from the frame rate, which rounded every
 *   moment to a tenth of a second;
 * - no B-frames (`-bf 0`), so the packets are in the order they show and the last packet written
 *   is the last frame;
 * - cut at the part's end (`trim`): a mark that changes after the last frame made the overlay
 *   add frames there.
 */
export function burnArgs(
  encoder: string,
  maxBytes = MAX_OUTPUT_BYTES,
  { inputTimeBase = 'demux', endMs = null }: BurnTiming = {},
): string[] {
  const quality =
    encoder === 'libx264'
      ? ['-preset', 'veryfast', '-crf', '20']
      : encoder === 'h264_videotoolbox'
        ? ['-b:v', '8M']
        : [];
  const end = endMs === null ? '' : `,trim=end=${seconds(endMs)}`;
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...INPUT_VIDEO,
    ...INPUT_OVERLAYS,
    '-filter_complex',
    '[1:v]format=rgba[o];[0:v][o]overlay=eof_action=repeat:format=auto,' +
      `scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p${end}[v]`,
    '-map',
    '[v]',
    '-fps_mode',
    'passthrough',
    ...(inputTimeBase ? ['-enc_time_base:v', inputTimeBase] : []),
    '-c:v',
    encoder,
    '-bf',
    '0',
    ...quality,
    '-an',
    '-fs',
    String(maxBytes),
    'burned.mp4',
  ];
}

/**
 * The arguments that make `burned.mp4` into `out.mp4` without encoding again: the last frame lasts
 * until the part's end. MP4 keeps a sample's length as the gap to the next one, except the last
 * sample's, which is the packet's own; the encoder gives that a frame's length (libx264 when an
 * overlay change put a frame inside a held one, VideoToolbox always), so it is set here for every
 * packet, the last being the one it counts for.
 */
export function finishArgs(endMs: number | null, maxBytes = MAX_OUTPUT_BYTES): string[] {
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...['-protocol_whitelist', 'file', '-f', 'mov', '-i', 'burned.mp4'],
    ...['-map', '0:v', '-c', 'copy'],
    ...(endMs === null ? [] : ['-bsf:v', `setts=duration=${seconds(endMs)}/TB-PTS`]),
    '-movflags',
    '+faststart',
    '-fs',
    String(maxBytes),
    'out.mp4',
  ];
}

/** Arguments listing every packet of the stored part (ffmpeg's `framecrc`), copied, not decoded. */
export const PACKET_ARGS = [
  ...['-nostdin', '-hide_banner', '-loglevel', 'error', ...INPUT_VIDEO],
  ...['-map', '0:v:0', '-c', 'copy', '-f', 'framecrc', '-'],
];

/** Where the part ends, in ms: its last frame's start and length, from `framecrc` output. */
export function parsePartEndMs(framecrc: string): number | null {
  const tb = /^#tb 0: (\d+)\/(\d+)$/m.exec(framecrc);
  if (!tb || Number(tb[2]) === 0) return null;
  const unit = (Number(tb[1]) / Number(tb[2])) * 1000;
  let end: number | null = null;
  for (const line of framecrc.split('\n')) {
    const f = line.split(',').map((x) => x.trim());
    if (f[0] !== '0' || f.length < 4) continue;
    const at = Number(f[2]) + Number(f[3]);
    if (Number.isFinite(at)) end = Math.max(end ?? 0, at * unit);
  }
  return end !== null && end > 0 ? end : null;
}

const seconds = (ms: number) => (ms / 1000).toFixed(6);

/** The picture size in ffmpeg's description of a file. */
export function parseDimensions(stderr: string): { width: number; height: number } | null {
  const match = /Stream #\d+:\d+[^\n]*: Video: [^\n]*?(\d{2,5})x(\d{2,5})/.exec(stderr);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 ? { width, height } : null;
}

/** How long the file lasts, in ms, from ffmpeg's description of it; null when it does not say. */
export function parseDurationMs(stderr: string): number | null {
  const match = /Duration: (\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr);
  if (!match) return null;
  const ms = Math.round(
    (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000,
  );
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Where ffmpeg is: `XENON_FFMPEG` (an absolute path), else the first `ffmpeg` on PATH. */
export async function locateFfmpeg(env: NodeJS.ProcessEnv): Promise<string | null> {
  const executable = async (file: string) => {
    try {
      await fs.access(file, fsConstants.X_OK);
      return (await fs.stat(file)).isFile();
    } catch {
      return false;
    }
  };
  const given = env.XENON_FFMPEG?.trim();
  if (given) {
    if (!path.isAbsolute(given)) {
      log.warn('XENON_FFMPEG must be an absolute path; burn-in is off');
      return null;
    }
    return (await executable(given)) ? given : null;
  }
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    if (await executable(file)) return file;
  }
  return null;
}

interface Ran {
  code: number | null;
  stderr: string;
  stdout: string;
}

/** The most of ffmpeg's standard output kept, from its start (or with `stdoutTail`, also its end). */
const MAX_STDOUT = 1024 * 1024;
/** With `stdoutTail`, how much of the output's end is kept. */
const STDOUT_TAIL = 64 * 1024;

/**
 * Run ffmpeg with `args` in `cwd`, killed at `timeoutMs` or when `signal` aborts. With
 * `stdoutTail`, output past `MAX_STDOUT` keeps its last `STDOUT_TAIL` characters too, from a line
 * start: a part's packet listing is longer than the cap, and its last packet is what counts.
 */
export function runFfmpeg(
  ffmpeg: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal; stdoutTail?: boolean } = {},
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, {
      cwd: opts.cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', HOME: opts.cwd ?? os.tmpdir() },
    });
    let stderr = '';
    let stdout = '';
    let tail = '';
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < MAX_STDERR) stderr += d.toString('utf8');
    });
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < MAX_STDOUT) stdout += d.toString('utf8');
      else if (opts.stdoutTail) tail = (tail + d.toString('utf8')).slice(-STDOUT_TAIL * 2);
    });
    const kill = () => child.kill('SIGKILL');
    // A signal already aborted never fires its event: the client left before this started.
    if (opts.signal?.aborted) kill();
    const timer = setTimeout(kill, opts.timeoutMs ?? TIMEOUT_MS);
    opts.signal?.addEventListener('abort', kill, { once: true });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      // The tail starts at a whole line: the first one is most likely cut.
      const end = tail.slice(-STDOUT_TAIL);
      const lines = tail ? end.slice(end.indexOf('\n') + 1) : '';
      resolve({
        code,
        stderr: stderr.slice(0, MAX_STDERR),
        stdout: lines ? `${stdout}\n${lines}` : stdout,
      });
    });
  });
}

/** Whether this ffmpeg can burn marks in, and with which encoder; null when it cannot. */
export async function probeFfmpeg(ffmpeg: string): Promise<Ffmpeg | null> {
  try {
    const [filters, encoders, demuxers, decoders] = await Promise.all(
      ['-filters', '-encoders', '-demuxers', '-decoders'].map((flag) =>
        runFfmpeg(ffmpeg, ['-nostdin', '-hide_banner', flag], { timeoutMs: 15_000 }),
      ),
    );
    const listed = (out: Ran, name: string) => new RegExp(`\\s${name}\\s`).test(out.stdout);
    if (
      !listed(filters!, 'overlay') ||
      !listed(filters!, 'scale') ||
      !listed(demuxers!, 'concat') ||
      !listed(decoders!, 'png')
    ) {
      return null;
    }
    const encoder = ENCODERS.find((e) => listed(encoders!, e));
    if (!encoder) return null;
    const inputTimeBase = await inputTimeBaseOf(ffmpeg);
    if (!inputTimeBase) {
      log.warn(
        'ffmpeg takes neither -enc_time_base demux nor -1: burned copies are timed to the frame rate',
      );
    }
    return { path: ffmpeg, encoder, inputTimeBase };
  } catch {
    return null;
  }
}

/** Which spelling of "the input's time base" this ffmpeg takes, tried on a tiny clip. */
async function inputTimeBaseOf(ffmpeg: string): Promise<Ffmpeg['inputTimeBase']> {
  for (const spelling of ['demux', '-1'] as const) {
    const ran = await runFfmpeg(
      ffmpeg,
      [
        ...['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi'],
        ...['-i', 'color=c=black:s=16x16:r=10:d=0.2', '-enc_time_base:v', spelling],
        ...['-f', 'null', '-'],
      ],
      { timeoutMs: 15_000 },
    ).catch(() => null);
    if (ran?.code === 0) return spelling;
  }
  return null;
}

/** Copy `source` into `file`, refusing more than `maxBytes`; stopped by `signal`. */
async function copyIn(
  source: NodeJS.ReadableStream,
  file: string,
  maxBytes: number,
  signal: AbortSignal,
) {
  let seen = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      if (seen > maxBytes) done(new BurnInError(413, 'too_large', 'the part is too large'));
      else done(null, chunk);
    },
  });
  await pipeline(source as any, limit, createWriteStream(file, { mode: 0o600 }), { signal });
}

/**
 * Burn `overlays` into the video at `dir/in.mp4`, writing `dir/out.mp4`. Renders the overlay
 * frames with sharp; returns the output's size.
 */
export async function burn(
  ffmpeg: Ffmpeg,
  dir: string,
  overlays: Overlay[],
  signal?: AbortSignal,
  maxOutputBytes = MAX_OUTPUT_BYTES,
): Promise<number> {
  const probe = await runFfmpeg(ffmpeg.path, PROBE_ARGS, { cwd: dir, timeoutMs: 30_000, signal });
  const size = parseDimensions(probe.stderr);
  if (!size) throw new BurnInError(422, 'unreadable_video', 'the part is not a readable video');
  if (size.width > MAX_PICTURE || size.height > MAX_PICTURE) {
    throw new BurnInError(
      422,
      'picture_too_large',
      `marks are burned into pictures of at most ${MAX_PICTURE} pixels a side`,
    );
  }
  // Where the part ends, exactly when ffmpeg lists its packets, else from its rounded length.
  const listed = await runFfmpeg(ffmpeg.path, PACKET_ARGS, {
    cwd: dir,
    timeoutMs: 60_000,
    signal,
    stdoutTail: true,
  });
  const exact = listed.code === 0 ? parsePartEndMs(listed.stdout) : null;
  // ffmpeg's own length is in hundredths, rounded: a little more keeps a last frame that starts
  // in its final milliseconds (a real iPhone part of 0.651 s reads 0.65).
  const rounded = parseDurationMs(probe.stderr);
  const lasts = exact ?? (rounded === null ? null : rounded + 10);
  // A mark is clipped to the next part's start, not to this part's last frame. A change of what
  // shows after that frame made ffmpeg add frames there, past the part (a real 0.3 s part became
  // 13 s, 2026-12-01). What shows at the end stays on until the copy ends.
  const moments = timeline(overlays).filter(
    (m, i) => i === 0 || lasts === null || m.startMs < lasts,
  );
  if (moments.length > MAX_OVERLAYS) {
    throw new BurnInError(
      422,
      'too_many_marks',
      `the part has more than ${MAX_OVERLAYS} moments to draw; download the proof bundle instead`,
    );
  }
  const sharp = (await import('sharp')).default;
  const frames: { file: string; startMs: number }[] = [];
  for (const [i, moment] of moments.entries()) {
    if (signal?.aborted) throw new BurnInError(499, 'aborted', 'the client went away');
    const file = `o${i}.png`;
    const svg = frameSvg(moment.showing, size.width, size.height);
    await sharp(Buffer.from(svg), { density: 72 })
      .resize(size.width, size.height)
      .png()
      .toFile(path.join(dir, file));
    frames.push({ file, startMs: moment.startMs });
  }
  await fs.writeFile(path.join(dir, 'overlays.txt'), concatList(frames), { mode: 0o600 });
  const timing = { inputTimeBase: ffmpeg.inputTimeBase ?? null, endMs: lasts };
  const passes: [string[], string][] = [
    [burnArgs(ffmpeg.encoder, maxOutputBytes, timing), 'burned.mp4'],
    [finishArgs(lasts, maxOutputBytes), 'out.mp4'],
  ];
  let written = 0;
  for (const [args, file] of passes) {
    const ran = await runFfmpeg(ffmpeg.path, args, { cwd: dir, signal });
    if (signal?.aborted) throw new BurnInError(499, 'aborted', 'the client went away');
    written = await fs
      .stat(path.join(dir, file))
      .then((s) => s.size)
      .catch(() => 0);
    // `-fs` ends the output at the limit with a success: a copy that reached it is cut short.
    if (written >= maxOutputBytes - Math.min(FS_MARGIN, Math.floor(maxOutputBytes / 10))) {
      throw new BurnInError(413, 'too_large', 'the burned copy would be too large');
    }
    if (ran.code !== 0) {
      log.warn(`ffmpeg failed (${ran.code}): ${ran.stderr.slice(0, 2000)}`);
      throw new BurnInError(502, 'burn_in_failed', 'ffmpeg could not burn the marks in');
    }
  }
  return written;
}

// --- The route's service -------------------------------------------------------------------------

const TEMP_PREFIX = 'xenon-burn-';

/**
 * Remove burn directories older than a burn may take: left by a Hub that stopped mid-burn. Only
 * this Hub's own prefix in the temporary directory, never anything else.
 */
export async function sweepStaleDirs(olderThanMs: number, root = os.tmpdir()): Promise<number> {
  let removed = 0;
  try {
    for (const name of await fs.readdir(root)) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      const full = path.join(root, name);
      const stat = await fs.lstat(full).catch(() => null);
      if (!stat?.isDirectory() || Date.now() - stat.mtimeMs <= olderThanMs) continue;
      await fs.rm(full, { recursive: true, force: true });
      removed++;
    }
  } catch (err) {
    log.warn(`Could not sweep old burn directories: ${(err as Error).message}`);
  }
  return removed;
}

export class BurnInService {
  readonly slots: ZipSlots;
  private ffmpeg: Promise<Ffmpeg | null> | null = null;
  /** When the probe last failed; it is tried again after `PROBE_RETRY_MS`. */
  private failedAt = 0;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly tempRoot: string;

  constructor(
    private readonly opts: {
      marks: RecordingMarks;
      artifacts: ArtifactService | null;
      audit?: AuditSink | null;
      env?: NodeJS.ProcessEnv;
      /** Burns at once; a request over it answers 429. */
      concurrency?: number;
      /** One burn end to end, from the first byte read to the last written. */
      timeoutMs?: number;
      /** The largest burned copy (`-fs`); one that reaches it answers 413. */
      maxOutputBytes?: number;
      /** Where burn directories are made; the system temporary directory by default. */
      tempRoot?: string;
    },
  ) {
    this.slots = new ZipSlots(opts.concurrency ?? 2);
    this.timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
    this.maxOutputBytes = opts.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    this.tempRoot = opts.tempRoot ?? os.tmpdir();
    void sweepStaleDirs(this.timeoutMs, this.tempRoot);
  }

  /**
   * The ffmpeg found and probed at first use; null when burn-in is unavailable. Only a usable
   * one is kept: a failed probe is tried again after a minute (ffmpeg installed meanwhile).
   */
  available(): Promise<Ffmpeg | null> {
    if (this.ffmpeg && this.failedAt && Date.now() - this.failedAt > PROBE_RETRY_MS) {
      this.ffmpeg = null;
    }
    this.ffmpeg ??= (async () => {
      const found = await locateFfmpeg(this.opts.env ?? process.env);
      const probed = found ? await probeFfmpeg(found) : null;
      if (!probed) {
        this.failedAt = Date.now();
        log.info('Burn-in is unavailable: no ffmpeg with overlay, concat, png and H.264');
      } else {
        this.failedAt = 0;
      }
      return probed;
    })();
    return this.ffmpeg;
  }

  /** Answer with the part `?part=N` (1-based) of the session's recording, marks burned in. */
  async serve(req: Request, res: Response, sessionId: string): Promise<void> {
    const p = req.principal!;
    const fail = (err: any) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof MarkError) {
        res.status(err.status).json({ error: err.code, message: err.message });
      } else {
        log.warn(`Burn-in failed: ${err?.message}`);
        res.status(500).json({ error: 'internal_error', message: 'burn-in failed' });
      }
    };
    const partNo = req.query.part === undefined ? 1 : Number(req.query.part);
    if (!Number.isInteger(partNo) || partNo < 1) {
      return fail(new BurnInError(400, 'invalid_request', 'part must be a whole number from 1'));
    }
    let dir: string | null = null;
    /** Remove the burn's directory, once; done before any answer goes out. */
    const cleanup = async () => {
      const gone = dir;
      dir = null;
      if (gone) await fs.rm(gone, { recursive: true, force: true }).catch(() => undefined);
    };
    let release: (() => void) | null = null;
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) abort.abort();
    };
    res.on('close', onClose);
    // One deadline for the whole burn: copying in, drawing and ffmpeg together.
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, this.timeoutMs);
    try {
      const view = await this.opts.marks.read(p.orgId, sessionId);
      const part = view.parts[partNo - 1];
      if (!part) throw new BurnInError(404, 'not_found', 'the recording has no such part');
      const ffmpeg = await this.available();
      if (!ffmpeg) {
        throw new BurnInError(
          501,
          'burn_in_unavailable',
          'this Hub has no ffmpeg that can burn marks in (set XENON_FFMPEG)',
        );
      }
      if (!this.opts.artifacts) {
        throw new BurnInError(503, 'storage_unavailable', 'artifact storage is not configured');
      }
      if (part.sizeBytes > MAX_INPUT_BYTES) {
        throw new BurnInError(413, 'too_large', 'the part is too large to burn marks into');
      }
      release = this.slots.take();
      if (!release) throw new BurnInError(429, 'busy', 'retry shortly');
      const source = await this.opts.artifacts.open(p.orgId, part.artifactId, hiddenKindsFor(p));
      if (!source) throw new BurnInError(404, 'not_found', 'the recording has no such part');
      dir = await fs.mkdtemp(path.join(this.tempRoot, TEMP_PREFIX));
      await fs.chmod(dir, 0o700);
      await copyIn(source, path.join(dir, 'in.mp4'), MAX_INPUT_BYTES, abort.signal);
      if (abort.signal.aborted) throw new BurnInError(499, 'aborted', 'the client went away');
      const next = view.parts[partNo];
      const overlays = overlaysFor(
        view.marks,
        view.bookmarks,
        Date.parse(part.startedAt),
        next ? Date.parse(next.startedAt) : null,
      );
      const size = await burn(ffmpeg, dir, overlays, abort.signal, this.maxOutputBytes);
      await this.opts.audit?.record({
        orgId: p.orgId,
        action: 'session.recording_burn',
        target: { type: 'session', id: sessionId },
        detail: { part: partNo, artifactId: part.artifactId, overlays: overlays.length },
      });
      res.status(200);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Length', String(size));
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="session-${sessionId.replace(/[^\w-]/g, '')}-part${partNo}-marked.mp4"`,
      );
      res.setHeader('Cache-Control', 'private, no-store');
      // Open the copy, then remove the directory before sending a byte: the open file stays
      // readable, and nothing of the burn is left on disk once the client has its answer.
      const out = await fs.open(path.join(dir, 'out.mp4'), 'r');
      await cleanup();
      await pipeline(out.createReadStream(), res);
    } catch (err) {
      await cleanup();
      fail(
        timedOut
          ? new BurnInError(504, 'burn_in_timeout', 'burning the marks in took too long')
          : err,
      );
    } finally {
      clearTimeout(deadline);
      res.off('close', onClose);
      release?.();
      await cleanup();
    }
  }
}
