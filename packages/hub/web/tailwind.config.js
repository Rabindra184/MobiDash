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
        'line-control': v('line-control'),
        'line-control-strong': v('line-control-strong'),
        'line-menu': v('line-menu'),
        ink: v('text-primary'),
        'on-primary': v('on-primary'),
        'text-secondary': v('text-secondary'),
        'text-muted': v('text-muted'),
        'text-faint': v('text-faint'),
        'text-placeholder': v('text-placeholder'),
        focus: v('focus'),
        brand: v('brand'),
        'brand-ink': v('brand-ink'),
        'on-brand': v('on-brand'),
        'brand-soft': v('brand-soft'),
        rail: v('rail'),
        'rail-2': v('rail-2'),
        'rail-ink': v('rail-ink'),
        'rail-muted': v('rail-muted'),
        'rail-line': v('rail-line'),
        nav: v('nav'),
        'nav-2': v('nav-2'),
        'nav-ink': v('nav-ink'),
        'nav-muted': v('nav-muted'),
        'nav-line': v('nav-line'),
        'state-ok': v('state-ok'),
        'state-busy': v('state-busy'),
        'state-held': v('state-held'),
        'state-warn': v('state-warn'),
        'state-error': v('state-error'),
        'state-off': v('state-off'),
        // Words in a state color: a darker step in the light theme (tokens.css).
        'state-ok-text': v('state-ok-text'),
        'state-busy-text': v('state-busy-text'),
        'state-held-text': v('state-held-text'),
        'state-warn-text': v('state-warn-text'),
        'state-error-text': v('state-error-text'),
        'state-off-text': v('state-off-text'),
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
