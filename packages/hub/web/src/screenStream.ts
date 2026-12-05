/**
 * A device screen over the Hub's viewer WebSocket: H.264 frames decoded with WebCodecs onto a
 * canvas (or, for an iOS simulator, JPEG images drawn as they come), and the relay's JSON messages (`status`, `meta`, `error`, `ended`) handed to the caller.
 * Shared by the remote-control screen and the share-link watch page.
 */

import { liveVideoUnavailable } from './liveVideo';
import { videoFeed } from './videoFeed';

export interface ScreenMessage {
  type: 'status' | 'meta' | 'error' | 'ended';
  state?: string;
  control?: boolean;
  width?: number;
  height?: number;
  /** `jpeg` for an iOS simulator's picture (one image per frame); `h264` otherwise. */
  codec?: 'h264' | 'jpeg';
  message?: string;
  reason?: string;
}

export interface ScreenDecoder {
  /** Frames drawn since the last call; reset to 0 by each call. */
  takeFrameCount(): number;
  close(): void;
}

export const decoderSupported = (): boolean =>
  typeof window !== 'undefined' && 'VideoDecoder' in window;

/** Why this page cannot show live screens, or null when it can (`liveVideo.ts`). */
export function liveVideoUnavailableHere(): string | null {
  if (typeof window === 'undefined') return null;
  return liveVideoUnavailable({
    isSecureContext: window.isSecureContext,
    hasDecoder: decoderSupported(),
    host: window.location.hostname,
    port: window.location.port,
  });
}

/** The close code of a viewer socket given up because its picture could not be decoded. */
const DECODE_FAILED_CLOSE = 4000;

function codecFromSps(u8: Uint8Array): string {
  const hex = (b: number) => b.toString(16).padStart(2, '0');
  for (let i = 0; i + 7 < u8.length; i++) {
    if (
      u8[i] === 0 &&
      u8[i + 1] === 0 &&
      u8[i + 2] === 0 &&
      u8[i + 3] === 1 &&
      (u8[i + 4] & 0x1f) === 7
    ) {
      return `avc1.${hex(u8[i + 5])}${hex(u8[i + 6])}${hex(u8[i + 7])}`;
    }
  }
  return 'avc1.42e01e';
}

/** Decodes the socket's binary frames onto `canvas`; text messages go to `onMessage`. */
export function decodeScreen(
  ws: WebSocket,
  canvas: HTMLCanvasElement,
  onMessage: (msg: ScreenMessage) => void,
): ScreenDecoder {
  const ctx = canvas.getContext('2d')!;
  let shown = 0;
  let codec: 'h264' | 'jpeg' = 'h264';
  // JPEG frames are drawn in order; one still decoding makes later ones wait their turn.
  let drawing: Promise<void> = Promise.resolve();
  const drawJpeg = (data: Uint8Array) => {
    const blob = new Blob([data as BlobPart], { type: 'image/jpeg' });
    drawing = drawing
      .then(() => createImageBitmap(blob))
      .then((bitmap) => {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        shown++;
      })
      .catch(() => undefined);
  };

  const feed = videoFeed<EncodedVideoChunk>({
    decoder: (onError) => {
      const decoder = new VideoDecoder({
        output: (frame) => {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
          }
          ctx.drawImage(frame, 0, 0);
          frame.close();
          shown++;
        },
        error: (e) => {
          console.warn('decoder', e);
          onError();
        },
      });
      return {
        get state() {
          return decoder.state;
        },
        configure: (config) =>
          decoder.configure({ codec: codecFromSps(config), optimizeForLatency: true }),
        decode: (chunk) => decoder.decode(chunk),
        close: () => decoder.close(),
      };
    },
    chunk: (key, pts, data) =>
      new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: pts, data }),
    // Closing the socket is the recovery: each screen reopens a closed one after a back-off, and
    // the Hub hands a joining viewer the configuration and keyframe it holds.
    broken: () => {
      onMessage({ type: 'error', message: 'The video could not be decoded' });
      ws.close(DECODE_FAILED_CLOSE);
    },
  });

  ws.binaryType = 'arraybuffer';
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      try {
        const message: ScreenMessage = JSON.parse(event.data);
        if (message.type === 'meta') codec = message.codec === 'jpeg' ? 'jpeg' : 'h264';
        onMessage(message);
      } catch {
        /* not ours */
      }
      return;
    }
    const bytes = new Uint8Array(event.data);
    const flags = bytes[0];
    const pts = Number(new DataView(event.data).getBigUint64(1));
    const data = bytes.subarray(9);
    if (codec === 'jpeg') {
      drawJpeg(data.slice());
      return;
    }
    feed.push(flags, pts, data);
  };

  return {
    takeFrameCount: () => {
      const n = shown;
      shown = 0;
      return n;
    },
    close: feed.close,
  };
}

/** The readable claims of a stream token (signed, not secret: ADR-0015). Null if malformed. */
export function streamTokenClaims(token: string): { udid: string; exp: number } | null {
  const part = token.split('.')[1];
  if (!token.startsWith('xst1.') || !part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
    if (typeof claims?.udid !== 'string' || typeof claims?.exp !== 'number') return null;
    return { udid: claims.udid, exp: claims.exp };
  } catch {
    return null;
  }
}
