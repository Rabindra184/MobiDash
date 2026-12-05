/**
 * Feeds a live screen's H.264 frames to a decoder. No browser types here, so that the Hub's tests
 * can run it; `screenStream.ts` gives it WebCodecs.
 */

export interface FeedDecoder<Chunk> {
  readonly state: string;
  configure(config: Uint8Array): void;
  decode(chunk: Chunk): void;
  close(): void;
}

export interface FeedParts<Chunk> {
  /** A new decoder, which calls `onError` with the reason when it fails. */
  decoder(onError: (error?: unknown) => void): FeedDecoder<Chunk>;
  chunk(key: boolean, pts: number, data: Uint8Array): Chunk;
  /** Tells the screen why its picture stopped, while the socket is still open. */
  say(message: { type: 'error'; message: string; unsupported?: boolean }): void;
  socket: { close(code: number): void };
}

/** The close code of a viewer socket given up because its picture could not be decoded. */
export const DECODE_FAILED_CLOSE = 4000;

const FLAG_CONFIG = 1;
const FLAG_KEYFRAME = 2;

export function videoFeed<Chunk>(parts: FeedParts<Chunk>) {
  let decoder: FeedDecoder<Chunk> | null = null;
  let config: Uint8Array | null = null;
  let needKey = true;
  let done = false;

  const close = () => {
    done = true;
    if (decoder && decoder.state !== 'closed') decoder.close();
  };
  // A WebCodecs decoder that has failed is closed for good, and a picture that has stopped looks
  // like a still screen, so the failure is said instead of logged. Closing the socket is the
  // recovery: each screen reopens a closed one after a back-off, and the Hub hands a joining
  // viewer the configuration and keyframe it holds. Done once; the feed then takes nothing more.
  const fail = (error?: unknown) => {
    if (done) return;
    if (error !== undefined) console.warn('decoder', error);
    close();
    // A browser that does not support the stream will not support it on the next try either.
    const unsupported = (error as { name?: string } | undefined)?.name === 'NotSupportedError';
    parts.say(
      unsupported
        ? { type: 'error', message: 'This browser cannot decode this video', unsupported }
        : { type: 'error', message: 'The video could not be decoded' },
    );
    parts.socket.close(DECODE_FAILED_CLOSE);
  };

  return {
    push(flags: number, pts: number, data: Uint8Array): void {
      if (done) return;
      try {
        if (flags & FLAG_CONFIG) {
          config = data.slice();
          if (decoder && decoder.state !== 'closed') decoder.close();
          decoder = parts.decoder(fail);
          decoder.configure(config);
          needKey = true;
          return;
        }
        if (!decoder || !config) return;
        const key = (flags & FLAG_KEYFRAME) !== 0;
        if (needKey && !key) return;
        let payload = data;
        if (key) {
          payload = new Uint8Array(config.length + data.length);
          payload.set(config);
          payload.set(data, config.length);
          needKey = false;
        }
        decoder.decode(parts.chunk(key, pts, payload));
      } catch (error) {
        fail(error);
      }
    },
    close,
  };
}
