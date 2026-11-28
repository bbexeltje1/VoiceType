# VoiceType

**Dictate into any text field on the web.** Click into a chat box, tap the floating mic, speak, tap stop — your words appear at the caret, ready for you to send.

A Manifest V3 Chrome extension with **zero build step, zero dependencies, and zero API keys**. Pure Vanilla ES6+, HTML and CSS: load the folder in `chrome://extensions` and it runs.

It has one way in and no keyboard shortcut — VoiceType never captures a keystroke. Focus a text field, use the pill.

---

## Load it in Chrome (3 steps)

1. Open **`chrome://extensions`** and switch on **Developer mode** (top right).
2. Click **Load unpacked** and select this `VoiceType` folder (the one containing `manifest.json`).
3. Open any site, click into a text box — the mic pill appears above its bottom-right corner. Tap it, speak, tap stop. That's the whole interaction.

> Chrome needs microphone access. The first time you record, allow the permission prompt for that site. Voice input uses Chrome's built-in Web Speech service, so it works everywhere Chrome itself does — no account, no key, nothing leaves the browser.

---

## Folder tree

```
VoiceType/
├── manifest.json          Manifest V3: `storage` only, content script, stylesheet
├── content.js             State machine, Web Speech engine, waveform, insertion, Shadow DOM UI
├── content.css            Apple-inspired frosted-glass styles, isolated inside the shadow root
├── popup.html             Language selector (Auto / en-US / nl-NL / …), self-contained styles
├── popup.js               Persists the language and applies it live to open tabs
├── icons/
│   ├── icon16.png         Optical 3-bar mark, drawn for 16px
│   ├── icon48.png         Full 7-bar envelope
│   └── icon128.png        Full 7-bar envelope
├── .dev/
│   └── check.mjs          Static checks: manifest, CSS syntax, geometry, keystroke safety
├── update.ps1             Installs / updates from GitHub in place
├── check-update.ps1       Reports whether a newer version exists
├── Update VoiceType.bat   Double-click launcher for update.ps1
└── README.md
```

Nothing else is required. There is no `package.json`, no bundler, no transpiler, no service worker and no network dependency at runtime. The only permission is `storage`, for your language preference.

---

## Updating

An unpacked extension cannot update itself. Chrome's automatic extension updates only apply to extensions published in the Web Store, and an extension cannot poll GitHub from the pages you visit — that would mean asking for permission to fetch arbitrary URLs on every site, which this extension deliberately does not do. So the update path is two small scripts:

**The easy way:** double-click **`Update VoiceType.bat`**. It runs the updater and waits so you can read the result. Run it again whenever you want the latest version.

**The terminal way**, if you prefer it:

```powershell
# run this from wherever the downloaded folder is - it finds your install
powershell -ExecutionPolicy Bypass -File .\update.ps1

# later, whenever you want the latest:
.\update.ps1
```

> Safe to double-click: it never deletes anything it did not install, and it stops before touching your files if the download fails or the manifest is not VoiceType's.

`update.ps1` downloads the branch, verifies the new `manifest.json`, and replaces the files **in place** — no `git pull`, no re-downloading, no re-adding the extension. Then reload:

1. `chrome://extensions`
2. click ↻ on VoiceType
3. refresh the tab you dictate into (`Ctrl+R`)

To see whether there is anything to install:

```powershell
.\check-update.ps1
```

It prints the installed and remote versions plus commit stamps, and exits `1` when an update is available:

```powershell
.\check-update.ps1; if ($LASTEXITCODE -eq 1) { .\update.ps1 }
```

That is a one-line "update if needed". If `raw.githubusercontent.com` is blocked on your network, both scripts fall back to the GitHub API automatically.

**After the very first install, reload Chrome once.** If you loaded the extension from a downloaded folder such as `VoiceType-arena-90359eef-voicetype`, the first `update.ps1` run copies it to `%USERPROFILE%\VoiceType` and Chrome needs to be pointed at that new folder one time:

1. `chrome://extensions` → **Remove** the old entry
2. **Load unpacked** → `C:\Users\<you>\VoiceType`

From then on the path never changes, so this does not happen again.

**Why the folder path matters.** Chrome identifies an unpacked extension by the folder it was loaded from, not by its name. If an update unpacked to `VoiceType-main` or `VoiceType-arena-1a2b3c` while Chrome had `VoiceType`, Chrome would see a *new* extension — you would lose the toolbar pin **and the microphone permissions you granted per site**. `update.ps1` therefore reuses the existing install folder wherever it finds it, unzips GitHub's wrapper folder away, and never deletes anything it did not ship.

**Pin a release instead of following a branch.** Tags update only when you ask:

```powershell
.\update.ps1 -Branch v1.0.0
```

---

## How it behaves

### The pill, in four states

| State | What you see | What happens |
|---|---|---|
| `idle` | Nothing | A text field must have focus first |
| `visible` | 32px frosted circle with a mic | Docked to the field; tracks layout shifts, scrolling and resizes |
| `recording` | 96px capsule: 7 bars + one stop button | Mic analyses your voice; bars react at 60fps |
| `finishing` | Capsule dims | Waits up to 350ms for the final phrase, then inserts |

Clicking the mic **morphs** the circle into the capsule in 220ms on `cubic-bezier(0.22, 1, 0.36, 1)`. The capsule hangs off the same right-hand edge, so the monogrammed corner never moves and nothing else on screen shifts.

### Where it docks

The pill is placed by trying candidates in order and keeping the first that fits the viewport:

1. **Above the field**, flush with its right edge and inset 8px — used for single-line inputs and for composers near the bottom of the screen, so it never covers the text or the send button.
2. **Below the field** when there is no room above.
3. **Inside the field's bottom-right corner** (8px inset) for tall editors with room to spare.

A `ResizeObserver` on the field, a passive capture-phase `scroll` listener and `resize` keep it glued during layout shifts, with corrections coalesced to one per animation frame.

### Focus is never stolen

Every pointer interaction on the pill runs on `mousedown` + `event.preventDefault()`, so the caret stays in the chat box. At the moment you press the mic, VoiceType snapshots the field, the `selectionStart`/`selectionEnd`, or the live `Range` (snapped to a text node for `contentEditable`), plus the characters immediately either side of the caret. Right before insertion it restores that exact selection, then writes.

### Insertion that frameworks actually see

- **`<input>` / `<textarea>`** — `setRangeText()` (native undo preserved), caret moved to the end of the new text, then a bubbling `InputEvent('input', { inputType: 'insertText' })` and a `change` event.
- **`contentEditable`** (ChatGPT, Claude, Gemini, Slack, Discord, WhatsApp, X) — the saved `Range` is restored, the editable is focused, and `document.execCommand('insertText')` performs the insertion so ProseMirror/Lexical/Slate models and the browser's undo stack stay coherent. If it refuses, a `Range.insertNode` + `InputEvent` fallback runs instead.
- **Spacing** — exactly one space is added on a side only when that side's neighbour is not already whitespace, so you never get `"Hello  world"` or `"Hello,world"`.
- **Never sends.** No Enter key is synthesised, no send button is clicked. The text waits in the box for you.
- **React/Vue** — `setRangeText` bypasses React's instance value setter, so the value is re-stamped through the native prototype setter before events fire. That is what lets React's change detection notice the edit.

### Microphone + recognition, and what happens when they conflict

`SpeechRecognition` runs with `continuous = true` and `interimResults = true`. In parallel, `getUserMedia` feeds a Web Audio `AnalyserNode` (`fftSize = 64`, `smoothingTimeConstant = 0.8`) that drives the seven bars through the centre-weighted envelope `[0.45, 0.75, 1.0, 0.85, 1.0, 0.75, 0.45]`, settling to 3px dots in silence.

On Windows — and on some other Chrome configurations — the microphone cannot be opened twice, so the recogniser reports `audio-capture`. VoiceType then:

1. Releases its own `MediaStream` immediately (calling `track.stop()` on every track) so the recogniser keeps the device.
2. Drives the same bars from real speech-cadence events — `onsoundstart`, `onspeechstart`, interim `onresult` bursts, `onspeechend` — via the same renderer, so dictation never stalls and the animation never lies about whether you are being heard.

Other failures are handled the same way: `network` shows a quiet notice and backs off before retrying, `no-speech` and premature `onend` auto-restart the recogniser, `language-not-supported` falls back to the browser default, and `not-allowed` ends the session cleanly.

### Stopping is instant

Pressing stop transitions to `finishing`, calls `recognition.stop()` to request a final flush, and finalises on the first of: the recogniser's `onend`, or a **350ms** safety timer. `finalizeSession` is idempotent, so the two paths can race harmlessly. Then the audio tracks are closed, the transcript is inserted once, and the capsule morphs back to the mic.

### Language

The popup stores a preference in `chrome.storage.local`. **Auto** leaves `SpeechRecognition.lang` unset so Chrome uses the browser/OS default; any specific tag (e.g. `nl-NL`) is canonicalised with `Intl.getCanonicalLocales` and applied. Open tabs hear the change through `chrome.storage.onChanged` and restart an in-flight session with the new language, so nothing needs reloading.

### No shortcut, no keystroke capture

There is deliberately no keyboard shortcut. A `commands` entry would make Chrome hand VoiceType the keystroke before the page saw it, and every plausible binding (`Alt+Shift+S`, `Ctrl+Shift+S`, …) is already a global gesture in some application. Clicking the field is the entry point, and the only key VoiceType listens for is `Escape` *while it is already recording*, to finish and insert. It is registered on `document` with capture, so it cannot swallow keys from the page otherwise.

---

## If dictation does nothing

Click the VoiceType icon and hit **Check my setup**. It tests the three things that can fail, in the right order, and tells you which one it is:

| What it reports | What it means | Fix |
|---|---|---|
| Microphone blocked | The site never got mic permission | Click the padlock in the address bar, allow Microphone, reload |
| No speech service | The browser has no speech engine, or it is switched off | Use Chrome or Edge. Brave needs online speech enabled in settings |
| Offline | Chrome sends audio to a cloud service | Get back online |
| All three green, still silent | The mic works but the speech server is unreachable | VPN, corporate firewall or DNS filter — try another network |

**The extension never says "service unavailable."** If you see that message, it comes from the page you are on, not from VoiceType. The extension's own messages are listed above, plus *Speech service unreachable — retrying…* and *Can't reach Chrome's speech service. Check VPN/firewall, then try again.*

---

## Design notes

- **One shadow root, zero leakage.** All UI is inside a custom element's shadow root; `content.css` cannot reach the page and the page cannot reach it. The stylesheet is a `chrome-extension://` `<link>` declared in `web_accessible_resources` — no fetch, no inlined CSS blob, no page CSP exposure.
- **Theme-aware, not just OS-aware.** The pill samples the composited background behind the field (walking the ancestor stack with alpha compositing) and picks a light or dark palette. `prefers-color-scheme` is the fallback until a sample exists, and `prefers-contrast` swaps frost for an opaque surface.
- **Cheap by construction.** One `requestAnimationFrame` loop that only exists during recording, two CSS custom properties per bar per frame, no work at all while idle. `prefers-reduced-motion` is honoured throughout.
- **Failures are spoken, not silent.** Short messages appear in a small pill under the control ("Microphone access is blocked for this site", "Speech service unreachable — retrying…"), and a polite live region mirrors status for screen readers.

---

## Verify it

The static checker needs nothing installed:

```bash
node .dev/check.mjs
```

It validates the manifest schema and every referenced file, asserts there is **no service worker, no `commands` entry and no modifier-key handling** (so the extension can never capture a keystroke), catches orphaned files, inline-script CSP violations, unbalanced CSS, duplicate transition targets, undeclared custom properties, and the capsule geometry contract between `content.js` and `content.css` (`12 + 50 + 6 + 22 + 6 = 96px`), then runs a scope-aware scan of `content.js` for undefined identifiers, dead functions and debugging leftovers.

---

## Privacy

Audio is processed by Chrome's own speech service, exactly as Chrome's built-in voice typing is. VoiceType itself has no servers, sends no analytics, and stores nothing but your language preference in local extension storage. Its only permission is `storage`; it has no service worker and requests no host permissions beyond the content script that draws the pill.

---

## License

MIT.
