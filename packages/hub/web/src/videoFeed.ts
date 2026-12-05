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
  /** A new decoder, which calls `onError` when it fails. */
  decoder(onError: () => void): FeedDecoder<Chunk>;
  chunk(key: boolean, pts: number, data: Uint8Array): Chunk;
  /** The decoder failed: said once, after which the feed takes nothing more. */
  broken(): void;
}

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
  // like a still screen, so the failure is said instead of logged.
  const fail = (error?: unknown) => {
    if (done) return;
    if (error !== undefined) console.warn('decoder', error);
    close();
    parts.broken();
  };

  return {
    push(flags: number, pts: number, data: Uint8Array): void {
      if (done) return;
      try {
        if (flags & FLAG_CONFIG) {
          config = data.slice();
          if (decoder && decoder.state !== 'closed') decoder.close();
          decoder = parts.decoder(() => fail());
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
