/**
 * A device screen over the Hub's viewer WebSocket: H.264 frames decoded with WebCodecs onto a
 * canvas, and the relay's JSON messages (`status`, `meta`, `error`, `ended`) handed to the caller.
 * Shared by the remote-control screen and the share-link watch page.
 */

export interface ScreenMessage {
  type: 'status' | 'meta' | 'error' | 'ended';
  state?: string;
  control?: boolean;
  width?: number;
  height?: number;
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
  let decoder: VideoDecoder | null = null;
  let config: Uint8Array | null = null;
  let needKey = true;
  let shown = 0;

  const resetDecoder = () => {
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = new VideoDecoder({
      output: (frame) => {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        ctx.drawImage(frame, 0, 0);
        frame.close();
        shown++;
      },
      error: (e) => console.warn('decoder', e),
    });
    decoder.configure({ codec: codecFromSps(config!), optimizeForLatency: true });
    needKey = true;
  };

  ws.binaryType = 'arraybuffer';
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      try {
        onMessage(JSON.parse(event.data));
      } catch {
        /* not ours */
      }
      return;
    }
    const bytes = new Uint8Array(event.data);
    const flags = bytes[0];
    const pts = Number(new DataView(event.data).getBigUint64(1));
    const data = bytes.subarray(9);
    if (flags & 1) {
      config = data.slice();
      resetDecoder();
      return;
    }
    if (!decoder || !config) return;
    const key = (flags & 2) !== 0;
    if (needKey && !key) return;
    let payload = data;
    if (key) {
      payload = new Uint8Array(config.length + data.length);
      payload.set(config);
      payload.set(data, config.length);
      needKey = false;
    }
    decoder.decode(
      new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: pts, data: payload }),
    );
  };

  return {
    takeFrameCount: () => {
      const n = shown;
      shown = 0;
      return n;
    },
    close: () => {
      if (decoder && decoder.state !== 'closed') decoder.close();
    },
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
