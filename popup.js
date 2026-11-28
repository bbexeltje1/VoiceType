/**
 * VoiceType — popup
 * ---------------------------------------------------------------------------
 * A single responsibility: persist the dictation language. Open tabs pick the
 * change up through chrome.storage.onChanged and restart an in-flight session
 * with the new language, so there is no "reload the page" step anywhere.
 */

const DEFAULT_LANGUAGE = 'auto';

const select = document.getElementById('language');
const hint = document.getElementById('language-hint');
const status = document.getElementById('status');
const version = document.getElementById('version');

const HINTS = {
  auto: 'Auto follows Chrome’s own speech language.',
  fallback: 'Chrome picks the closest installed speech model.',
  active: 'Applies immediately — even mid-dictation.'
};

function showStatus(message) {
  status.textContent = message;
  status.classList.add('is-on');
  clearTimeout(showStatus.timer);
  showStatus.timer = setTimeout(() => status.classList.remove('is-on'), 2200);
}

function applyHint() {
  hint.textContent = select.value === DEFAULT_LANGUAGE ? HINTS.auto : HINTS.fallback;
}

/** MV3 Chrome returns a Promise; the callback form is kept as a fallback. */
function readStoredLanguage() {
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = chrome.storage.local.get({ language: DEFAULT_LANGUAGE }, (items) => {
        if (chrome.runtime.lastError || !items) {
          reject(new Error('storage read failed'));
          return;
        }
        resolve(items);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve, reject);
      }
    } catch (error) {
      reject(error);
    }
  });
}

function writeStoredLanguage(language) {
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = chrome.storage.local.set({ language }, () => {
        if (chrome.runtime.lastError) reject(new Error('storage write failed'));
        else resolve();
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve, reject);
      }
    } catch (error) {
      reject(error);
    }
  });
}

async function restore() {
  try {
    const stored = await readStoredLanguage();
    const language = typeof stored.language === 'string' && stored.language
      ? stored.language
      : DEFAULT_LANGUAGE;

    // Keep a stored value visible even if it is not one of our options.
    if (!Array.from(select.options).some((option) => option.value === language)) {
      const option = document.createElement('option');
      option.value = language;
      option.textContent = language;
      select.appendChild(option);
    }

    select.value = language;
    applyHint();
  } catch {
    select.value = DEFAULT_LANGUAGE;
    applyHint();
  }

  const manifest = chrome.runtime.getManifest();
  version.textContent = manifest && manifest.version ? `v${manifest.version}` : '';
}

select.addEventListener('change', async () => {
  applyHint();
  try {
    await writeStoredLanguage(select.value);
    showStatus(select.value === DEFAULT_LANGUAGE ? 'Using the browser default.' : HINTS.active);
    // Open tabs receive this through chrome.storage.onChanged and restart an
    // in-flight session, so the change is live everywhere, immediately.
  } catch {
    showStatus('Could not save that preference.');
  }
});

restore();
