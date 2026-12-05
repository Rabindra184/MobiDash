/**
 * Sizing of Remote control's stage around a device screen of either shape. Everything here is
 * worked out from the picture's own pixels and the stage's height, never from how wide the screen
 * is shown now: a width that follows the shown one feeds itself, and a landscape picture then grows
 * past its panel.
 */

export interface PictureSize {
  width: number;
  height: number;
}

/** The least the stage asks for: the viewer's header and mode switch. The layout may give less. */
const STAGE_MIN_W = 440;
/** Beside the picture: the stage's padding, the phone's frame and the hardware keys. */
const BESIDE_PICTURE_W = 130;
/** The phone's frame above and below the picture. */
const FRAME_H = 22;

/** The tallest the screen may be: the measured stage, or the window where the page scrolls. */
export function canvasMaxHeight(stageHeight: number | null, focus: boolean): string {
  if (stageHeight !== null) return `${pictureMaxHeight(stageHeight)}px`;
  return `max(240px, calc(100vh - ${focus ? 300 : 360}px))`;
}

/** The picture's height limit inside a stage of this height, in pixels. */
function pictureMaxHeight(stageHeight: number): number {
  return Math.max(160, stageHeight - FRAME_H);
}

/**
 * The width the stage asks for, from 1024px up: the picture at the size its height limit allows,
 * and what stands beside it. The layout gives it less when the row has less, and the picture then
 * scales down to the width it is given.
 */
export function stageWidth(picture: PictureSize, stageHeight: number | null): number {
  if (stageHeight === null || picture.width <= 0 || picture.height <= 0) return STAGE_MIN_W;
  const scale = Math.min(1, pictureMaxHeight(stageHeight) / picture.height);
  return Math.max(STAGE_MIN_W, Math.round(picture.width * scale) + BESIDE_PICTURE_W);
}
