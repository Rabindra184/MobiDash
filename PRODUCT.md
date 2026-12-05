# Product

## Register

product

## Users

The people who run and use a mobile device lab (`docs/spec/prd.md`, Users):

- QA engineers find a phone, use it live, reserve it, and investigate a failed run.
- Automation engineers bring WebDriver suites and need evidence for every run.
- Performance engineers watch several devices at once and compare metrics.
- Lab operators add hosts and devices, watch their health, and recover or retire faulty ones.
- Organisation admins manage people, teams, keys, policies and the audit trail.
- Viewers watch devices and results without control.

They work at a desk on a light screen during the day, and on wall screens in dim lab rooms. The
dashboard is open all day beside their editor or CI, glanced at often, read closely when a run
fails.

## Product Purpose

Xenon is a self-hosted mobile device farm: a Hub decides which phone a person or test gets, and
Nodes on the lab's machines talk to the phones. The dashboard is where people see what the lab is
doing, take a phone, watch or drive it, and work out why a run failed. Success is a person reaching
the right device or the right piece of evidence in a few seconds, and trusting what the screen says
about a device's state.

## Brand Personality

Precise, quiet, trustworthy. An operations tool in ink and grey that stays out of the way: plain
sentences that say what is happening and what to do, identifiers shown exactly so they can be
copied, colour only when it means a state. Calm under load: a wall of forty devices should read at
a glance, not shout.

## Anti-references

- Vercel's marketing styling: mesh and develop/preview/ship gradients, pill buttons, logo strips,
  CTA bands, and Vercel's marks or brand stylesheet.
- SaaS dashboard clichés: hero metrics with gradient accents, identical icon-card grids, cards
  inside cards, tracked all-caps eyebrows above every section.
- Coloured chrome: a hue on buttons or navigation (an indigo brand was tried and dropped).
- Motion for its own sake: pulsing live dots, typing effects, auto-scroll.

## Design Principles

1. The state is the truth. A device, session or Node shows exactly what the Hub knows, in a word
   and a shape, never colour alone, never faked.
2. Evidence first. Every screen that follows a run leads to its timeline, logs and recording.
3. Dense but legible. Tables and controls are compact; hierarchy comes from type and space, not
   boxes.
4. Say what to do. Empty, error and permission states name what is missing and the one action that
   fixes it.
5. Still by default. Motion only explains a change.

## Accessibility & Inclusion

WCAG 2.1 AA in both light and dark themes; visible keyboard focus on every control; semantic
headings, landmarks and tables; text alternatives for charts and device screens; state never by
colour alone; `prefers-reduced-motion` respected. Every screen works from 375px wide with no
sideways page scroll.

The visual system (tokens, type, components, layout, motion) is `docs/spec/design-system.md`.
