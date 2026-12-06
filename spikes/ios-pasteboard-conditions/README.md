# S10: iPhone pasteboard and device conditions through the `idevice` crate

Run 2026-12-05 on one iPhone18,2, iOS 27.2.1, over USB, `idevice` 0.1.68 (features `core_device`,
`condition_inducer`), its user-space tunnel: no root, no `devicectl`, no XCTest runner.
`devicectl` was used only to open the timing page; it enabled the developer disk image services. The
pasteboard runs came before that, and whether an image was already mounted was not checked.

## Pasteboard (`com.apple.coredevice.pasteboardservice`): works with an app's copy and paste

- Connect about 70 ms, read 12 to 175 ms, write about 30 ms.
- Exact round trip of a multi-line string with non-Latin text and emoji; 200,000 bytes written
  and read back. A second connection saw the same.
- The pasteboard started empty (no items) and was left with one empty text item.
- The change counter was 4 after the test and 91 about ten minutes later; cause not looked into.
- With Safari (`clipboard-page.py`, a tap each way): text the page copied with
  `execCommand('copy')` was read back by the Mac exactly (one `public.utf8-plain-text` item), and
  text the Mac wrote pasted into a text box exactly. Both strings had non-Latin text and emoji.
- Not tried: a native app (only Safari), reading with the phone locked or on the home screen,
  images or other types, other phones.
- go-ios warns that a wedged pasteboard daemon needs a reboot; not seen here.
- The crate can write only one text or one image item, so it cannot put back richer content.

## ConditionInducer: reports success; shaping not shown except total loss

- Lists network (100% loss, very bad, EDGE, 2G, 3G, LTE, Wi-Fi, DSL, slow DNS), thermal and GPU
  profiles. Enable answers `true` and the state reads active.
- Measured from a page in Safari, over Wi-Fi, once a second: a request to the Mac on the LAN and
  one to `captive.apple.com`.

| Profile   | Held       | LAN requests | Internet request                           |
| --------- | ---------- | ------------ | ------------------------------------------ |
| 3G        | 20 s, 10 s | unchanged    | not measured                               |
| Very bad  | 30 s       | unchanged    | unchanged (30 ms)                          |
| Very bad  | 75 s       | unchanged    | unchanged (27 ms, max 39)                  |
| 100% loss | 30 s, 45 s | unchanged    | stalled until disable, from about 8-9 s in |

The very bad profile claims 500 ms latency and 10% loss. Why it did nothing is not known.

- **Dropping the connection does not end the condition.** It stayed active, and
  `disableActiveCondition` from a new connection answered an error (NSError code 4) and left it
  on. Enabling the same profile again on a new connection and disabling on that same channel
  turned it off. The crate's `disable_condition` asks for no answer, so it cannot tell.
- Not tried: thermal and GPU profiles, a reboot, cellular, bandwidth on a large internet
  transfer, 3G against an internet host.

## Run

```bash
cargo run --manifest-path spikes/ios-pasteboard-conditions/Cargo.toml -- <udid> pb
```

Modes: `pb`, `pbwrite`, `cond list|status|takeover|disable2`,
`cond hold <group> <profile> <seconds> <disable|drop>`, `expect <text>`, `set <text>`, `shot <png>`. `takeover` is the way to
clear a stuck network condition (it uses the 3G profile). `timing-page.py <lan-ip>` serves the
measurement page on port 8765, and
`clipboard-page.py <lan-ip> <udid> <built binary>` the copy and paste test on port 8766.
