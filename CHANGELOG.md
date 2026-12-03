# Changelog

## 1.2.0 — live text that keeps up

### Fixed
- **The live text no longer truncates or resets.** The pill showed only the last
  90 characters of the current phrase, and replaced the whole line whenever a
  new phrase began, so everything already finalized vanished. It now shows the
  whole session, wrapped, scrolling to the newest words.
- **Speech is no longer lost between restarts.** When the engine ended a
  session, the recognizer was torn down and only restarted after 260 ms, plus a
  600 ms floor and exponential backoff. Nothing recorded during those gaps,
  which is why long dictation arrived in fragments and then lagged behind.
  Restart is now 40 ms, with a 150 ms race guard.
- Removed a duplicated reset that cleared the text buffers twice.

### Note
Late text is a real property of the browser engines, not only of this
extension: Chrome finalizes phrases in batches, and the on-device model is
slower than the cloud one. What changed here is that the extension no longer
adds gaps of its own, and no longer hides the words it already has.

## 1.1.0 — first release

The first version that works in Brave, and the first one tagged.

### Fixed
- **Stop no longer throws away speech.** A session that had not yet heard
  anything waited only 350 ms for the recognizer to flush, so a final result
  arriving a moment later was discarded and the field stayed empty. It now waits
  up to 4 s when nothing has been heard, ends immediately when the engine says it
  is finished, and never hangs: a silent stop gives up after a further 1.5 s.
  A session that already heard words keeps the snappy 350 ms ceiling.
- **A session that captured nothing now says so.** Previously the explanation
  went only to the screen-reader region, so the pill quietly reverted and the
  user had no idea their words had not been heard.
- **A missing speech service is no longer blamed on the microphone.**
  `service-not-allowed` has its own message, and `network` in a browser with no
  speech backend says so instead of advising a VPN check.

### Added
- **On-device speech.** When a local model is installed, recognition runs on the
  machine and no speech server is involved. This is the only path that works in
  Brave, which ships no speech service.
- **Setup checker in the popup.** Reports microphone, network, and on-device
  availability separately, with the model download offered as an explicit click.
- **Speech test page.** Runs one real recognition in a real tab and states the
  outcome in plain words, because a popup cannot.
- **`update.ps1` and `Update VoiceType.bat`.** Update by `git pull` in place, with
  no re-download and no loss of microphone permissions.

### Changed
- Permissions are `storage` only. No service worker, no keystrokes, no network
  requests from the extension.
- Brave is asked for `en-US` on purpose: its on-device policy serves English and
  answers `unavailable` for any other tag.

## 1.0.0

Initial version: a frosted mic pill in any text field, a 7-bar live waveform, one
stop button, and the transcript inserted at the caret. Never presses Enter.
