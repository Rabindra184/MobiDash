/** A wheel or trackpad scroll in wheel notches, in Android's directions: right and up positive. */
export interface Notches {
  dx: number;
  dy: number;
}

/** The most one scroll event carries, each way (the protocol's bound). */
const MOST = 16;

/** How much of the browser's delta is one notch, by `deltaMode`: pixels, lines, pages. */
const PER_NOTCH = [100, 3, 1 / 3];

/** `so far` plus one browser wheel event, so the events of a frame travel as one message. */
export function addWheel(
  soFar: Notches,
  event: { deltaX: number; deltaY: number; deltaMode: number },
): Notches {
  const unit = PER_NOTCH[event.deltaMode] ?? PER_NOTCH[0];
  const bound = (v: number) => Math.max(-MOST, Math.min(MOST, v));
  return {
    dx: bound(soFar.dx + event.deltaX / unit),
    // The browser's deltaY grows downwards.
    dy: bound(soFar.dy - event.deltaY / unit),
  };
}
