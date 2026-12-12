import { nodeProtocol } from '@xenon-device-management/core';

/** Frames kept since the last keyframe, so a late viewer can start decoding at once. */
export const MAX_GOP_FRAMES = 900;

const isConfig = (frame: Buffer) => (frame[0] & nodeProtocol.MEDIA_FLAG_CONFIG) !== 0;
const isKey = (frame: Buffer) => (frame[0] & nodeProtocol.MEDIA_FLAG_KEYFRAME) !== 0;

/**
 * The frames a late viewer is sent before live ones: the codec config, then the last keyframe
 * and every frame after it. A cache that cannot hold the whole group drops back to the config
 * alone and takes nothing until the next keyframe. Handing a viewer the start of a group and
 * then live frames with a hole between them shows a corrupt picture until the next keyframe;
 * the config alone makes the viewer's decoder wait for that keyframe instead.
 */
export function cacheFrame(gop: Buffer[], frame: Buffer, max = MAX_GOP_FRAMES): Buffer[] {
  if (isConfig(frame)) return [frame];
  if (isKey(frame)) return [...gop.filter(isConfig), frame];
  if (!gop.some(isKey)) return gop;
  if (gop.length >= max) return gop.filter(isConfig);
  gop.push(frame);
  return gop;
}

/** Whether a viewer joining now could start decoding from the cache alone. */
export function gopHasKeyframe(gop: readonly Buffer[]): boolean {
  return gop.some(isKey);
}
