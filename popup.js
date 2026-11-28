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

/* ---------------------------------------------------------------- diagnose */
/**
 * "Check my setup" answers the only question that matters when dictation
 * produces nothing: is the microphone the problem, or is the browser's speech
 * service? It runs the same three checks a person would run by hand, and the
 * order matters - mic permission failure and speech-service failure look
 * identical from the outside, but they are fixed in completely different
 * places.
 */
const diagnoseButton = document.getElementById('diagnose');
const report = document.getElementById('report');

function row(flag, tone, text) {
  const line = document.createElement('div');
  line.className = 'row';
  const mark = document.createElement('span');
  mark.className = `flag ${tone}`;
  mark.textContent = flag;
  const body = document.createElement('span');
  body.textContent = text;
  line.append(mark, body);
  return line;
}

function renderReport(rows, advice) {
  report.textContent = '';
  rows.forEach((r) => report.appendChild(row(r.flag, r.tone, r.text)));
  if (advice) {
    const tip = document.createElement('div');
    tip.className = 'advice';
    tip.textContent = advice;
    report.appendChild(tip);
  }
  report.hidden = false;
}

async function checkMicrophone() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return { ok: false, text: 'This page cannot request the microphone.' };
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop()); // release immediately
    return { ok: true, text: 'Microphone access works.' };
  } catch (error) {
    const name = (error && error.name) || 'Error';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      return { ok: false, text: 'Microphone is blocked for this popup. Open a site, click the mic there, and allow it.' };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return { ok: false, text: 'No microphone was found. Check that one is plugged in and enabled.' };
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return { ok: false, text: 'Another app is holding the microphone. Close it and try again.' };
    }
    return { ok: false, text: `Microphone check failed (${name}).` };
  }
}

function checkSpeechSupport() {
  const hasApi = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  if (!hasApi) {
    return { ok: false, text: 'This browser exposes no speech recognition at all.' };
  }
  if (navigator.brave) {
    return {
      ok: false,
      text: 'Brave is running with online speech turned off. That must be switched on in Brave, or use Chrome instead.',
      tone: 'warn'
    };
  }
  return { ok: true, text: 'The browser has a speech engine.' };
}

function checkNetwork() {
  if (!navigator.onLine) {
    return { ok: false, text: 'You are offline. Chrome sends speech to a cloud service.' };
  }
  return { ok: true, text: 'You are online.' };
}

diagnoseButton.addEventListener('click', async () => {
  diagnoseButton.disabled = true;
  diagnoseButton.textContent = 'Checking…';
  try {
    const net = checkNetwork();
    const speech = checkSpeechSupport();
    const mic = await checkMicrophone();

    const rows = [
      { flag: net.ok ? 'Online' : 'Offline', tone: net.ok ? 'ok' : 'bad', text: net.text },
      {
        flag: speech.ok ? 'Speech' : 'No speech',
        tone: speech.ok ? 'ok' : (speech.tone || 'bad'),
        text: speech.text
      },
      { flag: mic.ok ? 'Mic' : 'No mic', tone: mic.ok ? 'ok' : 'bad', text: mic.text }
    ];

    let advice = '';
    if (!mic.ok && speech.ok) {
      advice = 'The microphone is the problem, not the extension. Fix the permission in the site settings (the padlock in the address bar), then try again.';
    } else if (mic.ok && !speech.ok) {
      advice = 'The microphone is fine, so the problem is the browser\u2019s speech service. Try the same sentence in Chrome, or switch on online speech if you are on Brave.';
    } else if (!mic.ok && !speech.ok) {
      advice = 'Both the microphone and the speech service are unavailable here. Fix the microphone first, then re-run this check.';
    } else {
      advice = 'Everything checks out from here. If dictation still fails, the browser can reach your mic but not its speech server \u2014 a VPN, firewall or DNS filter is the usual cause.';
    }
    renderReport(rows, advice);
  } finally {
    diagnoseButton.disabled = false;
    diagnoseButton.textContent = 'Check my setup';
  }
});

/**
 * Opens the real speech test in its own tab. A popup cannot run a recognizer to
 * a result: it closes the moment focus leaves, and the speech service needs a
 * live document. The test page is served from the extension itself, so it needs
 * no host permission and works offline.
 */
const testLink = document.getElementById('open-test');
testLink.addEventListener('click', (event) => {
  event.preventDefault();
  try {
    chrome.tabs.create({ url: chrome.runtime.getURL('speech-test.html') });
  } catch {
    testLink.textContent = 'Open chrome-extension://' + chrome.runtime.id + '/speech-test.html';
  }
});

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
