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

const RecognitionApi = window.SpeechRecognition || window.webkitSpeechRecognition || null;

/** On-device speech is the only thing that works without a speech server. */
const supportsLocalSpeech = Boolean(
  RecognitionApi &&
  (RecognitionApi.available || RecognitionApi.webkitAvailable) &&
  (RecognitionApi.install || RecognitionApi.webkitInstall) &&
  ('processLocally' in (RecognitionApi.prototype || {}))
);

function localSpeechApi() {
  const available = RecognitionApi.available || RecognitionApi.webkitAvailable;
  const install = RecognitionApi.install || RecognitionApi.webkitInstall;
  return { available, install };
}

function checkSpeechSupport() {
  if (!RecognitionApi) {
    return { ok: false, text: 'This browser exposes no speech recognition at all.' };
  }
  if (navigator.brave) {
    return {
      ok: false,
      tone: 'warn',
      text: 'Brave has no online speech service. It needs on-device speech instead.'
    };
  }
  return { ok: true, text: 'The browser has a speech engine.' };
}

/**
 * The decisive check for a browser with no speech server: is an on-device
 * language pack installed, installable, or impossible? 'downloadable' is shown
 * as an offer rather than a promise, because install() can hang for ever on
 * builds without a model pipeline.
 */
async function checkLocalSpeech() {
  if (!supportsLocalSpeech) {
    return { state: 'unsupported', text: 'This browser does not offer on-device speech.' };
  }
  const lang = select.value && select.value !== 'auto' ? select.value : (navigator.language || 'en-US');
  const { available } = localSpeechApi();
  let status;
  try {
    status = await available.call(RecognitionApi, { langs: [lang], processLocally: true });
  } catch {
    return { state: 'unsupported', text: 'On-device speech could not be queried.' };
  }
  if (status === 'available') {
    return { state: 'available', lang, text: `Ready on this device (${lang}).` };
  }
  if (status === 'downloadable') {
    return { state: 'downloadable', lang, text: `A ${lang} pack can be downloaded (about 60 MB).` };
  }
  if (status === 'downloading') {
    return { state: 'downloading', lang, text: `The ${lang} pack is still downloading.` };
  }
  return { state: 'unavailable', lang, text: `No on-device pack for ${lang}.` };
}

function checkNetwork() {
  if (!navigator.onLine) {
    return { ok: false, text: 'You are offline. Chrome sends speech to a cloud service.' };
  }
  return { ok: true, text: 'You are online.' };
}

/**
 * install() can never resolve on a build whose model pipeline is switched off
 * (brave-browser#55414). Racing it against a timeout means the user gets an
 * answer instead of a spinner that never stops.
 */
function installWithTimeout(lang, ms = 180000) {
  const { install } = localSpeechApi();
  const work = Promise.resolve(install.call(RecognitionApi, { langs: [lang], processLocally: true }));
  const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), ms));
  return Promise.race([work, timeout]);
}

function renderLocalRow(local, onInstall) {
  const base = {
    available: { flag: 'On-device', tone: 'ok', text: local.text },
    downloadable: { flag: 'On-device', tone: 'warn', text: local.text + ' Install it below.' },
    downloading: { flag: 'On-device', tone: 'warn', text: local.text },
    unavailable: { flag: 'On-device', tone: 'bad', text: local.text },
    unsupported: { flag: 'On-device', tone: 'bad', text: local.text }
  }[local.state] || { flag: 'On-device', tone: 'bad', text: local.text };

  const line = row(base.flag, base.tone, base.text);
  if (local.state === 'downloadable' && onInstall) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'install';
    button.textContent = 'Download speech pack';
    button.addEventListener('click', () => onInstall(button, local.lang));
    line.appendChild(button);
  }
  return line;
}

async function runDiagnosis() {
  const net = checkNetwork();
  const speech = checkSpeechSupport();
  const mic = await checkMicrophone();
  const local = await checkLocalSpeech();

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
  if (!mic.ok) {
    advice = 'The microphone is the problem, not the extension. Allow it in the site settings (the padlock in the address bar), then try again.';
  } else if (local.state === 'available') {
    advice = 'On-device speech is installed, so dictation works here without any speech server. Talk into the pill.';
  } else if (local.state === 'downloadable') {
    advice = 'Your browser has no online speech service, but it can transcribe on this computer. Download the pack below \u2014 about 60 MB, one time.';
  } else if (local.state === 'downloading') {
    advice = 'The speech pack is still downloading. Give it a minute, then check again.';
  } else if (speech.ok) {
    advice = 'The microphone is fine. If dictation still fails, the browser cannot reach its speech server \u2014 use Chrome or Edge, which have one.';
  } else {
    advice = 'This browser cannot transcribe speech. Chrome and Edge can; so can on-device speech where it is offered.';
  }

  report.textContent = '';
  rows.forEach((r) => report.appendChild(row(r.flag, r.tone, r.text)));
  report.appendChild(renderLocalRow(local, installPack));
  if (advice) {
    const tip = document.createElement('div');
    tip.className = 'advice';
    tip.textContent = advice;
    report.appendChild(tip);
  }
  report.hidden = false;
}

async function installPack(button, lang) {
  button.disabled = true;
  button.textContent = 'Downloading\u2026';
  const result = await installWithTimeout(lang);
  if (result === 'timeout' || result === false) {
    button.textContent = 'Download unavailable';
    const note = document.createElement('div');
    note.className = 'advice';
    note.textContent = result === 'timeout'
      ? 'This browser did not download the pack. It has no on-device speech model, so use Chrome or Edge.'
      : 'The download failed. Try again, or use Chrome or Edge.';
    report.appendChild(note);
  } else {
    button.textContent = 'Installed';
    await runDiagnosis();
  }
}

diagnoseButton.addEventListener('click', async () => {
  diagnoseButton.disabled = true;
  diagnoseButton.textContent = 'Checking\u2026';
  try {
    await runDiagnosis();
  } finally {
    diagnoseButton.disabled = false;
    diagnoseButton.textContent = 'Check my setup';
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
