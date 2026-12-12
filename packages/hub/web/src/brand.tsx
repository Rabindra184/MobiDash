// The Xenon Lab mark: "Xe", xenon as an element of the lab, with a dot for a device that is online.
// The dashboard draws only the letters, in the text color, inside its own ink logo tile (the brand
// role has no hue, docs/spec/design-system.md). The green tile (assets/mark.svg) is for the README
// and the docs.
export interface XenonMarkProps {
  size?: number;
}

export const XenonMark = ({ size = 18 }: XenonMarkProps) => (
  <svg width={size} height={size} viewBox="10 9 46 46" fill="none" aria-hidden="true">
    <g stroke="currentColor" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 25 31 47M31 25 15 47" />
      <path d="M36.5 38H51A7.6 7.6 0 1 0 48.6 43.6" />
    </g>
    <circle cx="48" cy="17" r="3.2" fill="currentColor" />
  </svg>
);

/** The product name beside the mark. */
export const PRODUCT_NAME = 'Xenon Lab';
