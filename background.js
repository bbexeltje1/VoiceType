/**
 * VoiceType — background service worker
 * ---------------------------------------------------------------------------
 * The service worker deliberately does almost nothing: voice recognition,
 * the UI and text insertion all live in the content script, because that is
 * the only place with access to the focused text field and the Web Speech API.
 *
 * Its single job is to relay the Alt+Shift+S command to the content script of
 * the active tab. The message is broadcast to every frame of the tab; each
 * frame decides for itself whether it owns the focused text field. That keeps
 * the worker stateless and immune to the frame-id bookkeeping that breaks when
 * a Manifest V3 worker is torn down between events.
 */

const COMMAND = 'toggle-dictation';
const TOGGLE_MESSAGE = Object.freeze({ type: 'vt:toggle' });

chrome.commands.onCommand.addListener((command) => {
  if (command === COMMAND) {
    relayToggle();
  }
});

/**
 * Sends the toggle request to the active tab.
 * Restricted pages (chrome://…, the Chrome Web Store, the PDF viewer) have no
 * content script, so a failure here is expected and intentionally silent.
 */
async function relayToggle() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || typeof tab.id !== 'number' || tab.id < 0) return;
    await chrome.tabs.sendMessage(tab.id, TOGGLE_MESSAGE);
  } catch {
    /* No receiving end in this tab — the shortcut is simply inert there. */
  }
}
