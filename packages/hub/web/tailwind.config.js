import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));

// Colors resolve to the CSS variables in src/tokens.css, which switch with the operating
// system's light or dark setting. color-mix keeps opacity modifiers (`bg-inset/30`) working.
const v = (name) => `color-mix(in srgb, var(--${name}) calc(<alpha-value> * 100%), transparent)`;

/** @type {import('tailwindcss').Config} */
export default {
  content: [path.join(here, 'index.html'), path.join(here, 'src/**/*.{ts,tsx,js,jsx}')],
  theme: {
    extend: {
      colors: {
        // Design-system names (docs/spec/design-system.md).
        canvas: v('surface-canvas'),
        raised: v('surface-raised'),
        inset: v('surface-inset'),
        line: v('line'),
        'line-strong': v('line-strong'),
        ink: v('text-primary'),
        'on-primary': v('on-primary'),
        'text-faint': v('text-faint'),
        focus: v('focus'),
        'state-ok': v('state-ok'),
        'state-busy': v('state-busy'),
        'state-held': v('state-held'),
        'state-warn': v('state-warn'),
        'state-error': v('state-error'),
        'state-off': v('state-off'),

        // Old names, kept as aliases until every screen has moved.
        base: v('surface-canvas'),
        card: v('surface-raised'),
        elevated: v('surface-inset'),
        hover: v('surface-inset'),
        'border-subtle': v('line'),
        'border-medium': v('line-strong'),
        'text-primary': v('text-primary'),
        'text-secondary': v('text-secondary'),
        'text-muted': v('text-muted'),
      },
      fontFamily: {
        sans: ['Geist', 'Inter', '-apple-system', 'BlinkMacSystemFont', 'sans-serif'],
        mono: ['"Geist Mono"', 'ui-monospace', '"SF Mono"', 'Menlo', 'monospace'],
      },
      borderRadius: {
        control: '6px',
        card: '12px',
      },
    },
  },
};
