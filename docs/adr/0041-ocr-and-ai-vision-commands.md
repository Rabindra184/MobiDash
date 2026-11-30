# ADR-0041: OCR and AI vision commands on `/wd/hub` (XEN-186)

Status: accepted, 2026-11-27

## Context

Suites written for the Xenon plugin call its vision commands, and #61 refuses them by name:

- `xe:smartTap`, `xe:omniClick` and `xe:visualTap` tap by text or by a description;
- `xe:uiInventory` and `xe:uiScanExport` list the words on screen;
- `xe:analyzeScreen` and `xe:omniScan` read and describe the screen;
- `xe:assertVisualState` checks a condition against the screen;
- the `-custom:ai-text` and `-custom:ai-icon` locators find elements by OCR or by AI.

The plugin also has session routes for these (`/xenon/smart-tap`, ...). As written they never
receive their request body, so the execute scripts are the contract that works. Only
`/xenon/verify-locator` works there.

In the plugin:

- OCR is tesseract.js, run in-process with bundled English data. Nothing leaves the machine.
- Text taps, `uiInventory` and `-custom:ai-text` use OCR only.
- Icon taps, `-custom:ai-icon`, the screen description and `assertVisualState` send a
  screenshot to an AI provider (Gemini by default; also OpenAI, Anthropic, Ollama).

**Decided with the user, 2026-11-27:** build both. The parts that send a screenshot are off
unless the operator turns them on.

## Decision

### Where it runs

The Hub answers all of it on `/wd/hub` (`packages/hub/src/vision/`), as it already answers
`xenon: step`:

- it takes the screenshot through the session's tunnel, with `evidence: false` like
  self-healing;
- it reads the screen size from the window rect;
- it taps with W3C pointer actions down the same tunnel.

Nothing changes on the Node or in the protocol.

### OCR (local)

- **Engine:** tesseract.js in the Hub process, from the plugin's English data. The data is
  copied into `packages/hub/vendor/`, checked by SHA-256 before a worker starts, and never
  downloaded.
- **Workers:** one shared worker in sparse-text mode, one read at a time, with a 30-second limit
  per read. A worker that fails is replaced, and a failed start is remembered for a minute.
- **Preprocessing:** grey, mild contrast, then sharpen, as in the plugin. Boxes stay in
  screenshot pixels.
- **Phrase matching** is ported unchanged: neighbouring words on one line, case-insensitive,
  matching inside words.

### AI (off unless turned on)

- **Provider:** the organisation's own (ADR-0043, which superseded "Anthropic only"):
  Anthropic, OpenAI or compatible, Gemini or Ollama, chosen on the dashboard's AI settings, else
  the Hub's `XENON_AI_PROVIDER` with its key and optional `XENON_AI_MODEL`.
- **Screenshots:** a screenshot is sent only when the organisation's "send screenshots" is on
  (or the Hub's `XENON_AI_SCREENSHOTS=send`).
  - Turning diagnosis on must not start sending phone screens.
  - The plugin sends by default; this lab withholds by default.
- **Per session:** `xenon:aiVision: false` withholds screenshots for that session.
- **When withheld or unconfigured:** a command that needs AI answers `unsupported operation` with
  the reason. It never falls back to a guess.
- **What is sent:** the screenshot and a fixed prompt holding the test's own description. No page
  source and no OCR text.
- **Each call:**
  - takes 30 seconds at most;
  - is audited (`session.ai_vision`, with kind and model; never the image or the answer).
- **The answer:** a point must lie on the screenshot, or it is no match. A verdict must read as
  true or false, or the command fails.

### Commands

- **Arguments, results and messages** keep the plugin's names (ADR-0027: translate, never fake).
  - `index` is 1-based, ordered by confidence, and clamped to the last match.
  - `takeANewScreenShot` is accepted and ignored.
- **iOS:**
  - Rects and taps are in points: screenshot pixels divided by the screenshot-to-window ratio.
  - If the window size cannot be read, the command fails and nothing is tapped.
  - `uiInventory` and `analyzeScreen` stay in pixels, as in the plugin.
- **Virtual elements:**
  - A `-custom:ai-*` find answers with an id `omni_ocr_…` or `omni_ai_…`, kept with the Hub's
    session: 1,000 per session, oldest dropped first, gone when the session ends.
  - On such an id the Hub answers click, rect, location, size, displayed, enabled, text and
    send keys (a tap, then keys to the focused element).
  - Any other command on such an id answers `unsupported operation`.
  - Another session's id is `no such element`.
- **Routes:**
  - `POST /session/:id/xenon/verify-locator` is answered as in the plugin: a real find, and an
    action only when exactly one element matches.
  - The other plugin routes run the same handlers as the scripts, so they work here with their
    bodies.
- **MCP:** the scripts join `XENON_SCRIPT_KINDS`, so `xenon_execute_script` can run them.

### Not built

- Redaction rules for prompts. The prompts hold only the test's own text and fixed words.
- OCR and AI self-healing tiers (ADR-0031 builds Fuzzy XML only).
- Colour names on icons (`icon`, `icon_color` and `icon_category` are always null, as in the
  plugin).

## Consequences

- A suite's text taps and `uiInventory` work with no setup. Icon taps need the operator's two
  settings.
- The Hub carries the OCR data (about 3 MB) and runs OCR on its own CPU. One read at a time
  keeps a busy lab from starving the Hub, at the cost of queueing reads.
- Checked on an iPhone (440 by 956 points) through the Hub: `uiInventory` read the screen in
  1.4 s, a `-custom:ai-text` find answered its text and rect in points, a text tap landed, and
  an icon tap was refused with the reason. The AI calls were not run against the provider.

## Amended 2026-11-29

Decided with the owner; the full decision is ADR-0047. The text above stands as it was decided.

- **"No page source"** no longer holds for one caller: the LLM healing tier (5). It sends a page
  source rebuilt from an attribute allow-list, never `value` or typed text. It runs only for a
  session that lists tier 5, and only when the organisation turns on "send page source", a
  separate AI setting that is off by default. The vision commands themselves still send none.
- **OCR and AI self-healing tiers are built** (ADR-0047). They share this ADR's OCR reader,
  screenshot rules, audit (`session.ai_vision`, kinds `heal` and `heal_llm`) and virtual elements.
- **Other AI providers** are built (ADR-0043). The "Anthropic only" line above predates it.
