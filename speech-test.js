/**
 * VoiceType — speech test page
 * ---------------------------------------------------------------------------
 * The popup can report that the browser HAS a speech engine, but only a real
 * page in a real tab can report whether that engine actually WORKS. Chrome
 * exposes webkitSpeechRecognition in builds that have no connected speech
 * service (some Chromium-based browsers and some regional Chrome builds), and
 * in those the API exists and fails instantly with "network" - which looks
 * exactly like a microphone fault from the outside.
 *
 * This page runs one short recognition and states the outcome in plain words,
 * plus the facts needed to act on it. It is read-only: it opens no files and
 * writes nothing.
 */

const statusEl = document.getElementById('status');
const detailEl = document.getElementById('detail');
const runButton = document.getElementById('run');

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;

/*
 * On-device speech is the one path that needs no server. It must be reported
 * separately from the cloud path, because "cloud is broken" and "on-device is
 * ready" are both true at once in a browser like Brave, and only the second
 * one decides whether dictation can work.
 */
const LOCAL_API = Recognition && (Recognition.available || Recognition.webkitAvailable);
const INSTALL_API = Recognition && (Recognition.install || Recognition.webkitInstall);
const supportsLocal = Boolean(
  LOCAL_API && INSTALL_API && ('processLocally' in (Recognition.prototype || {}))
);

/** Chrome's own wording, so the message cannot be mistaken for a page error. */
const OUTCOMES = {
  network: 'Chrome cannot reach its speech service.',
  'service-not-allowed': 'This browser refuses to use a speech service.',
  'not-allowed': 'Microphone access was blocked.',
  'audio-capture': 'No working microphone was found.',
  'no-speech': 'Nothing was heard - the service is reachable.',
  'language-not-supported': 'The language setting is not available.'
};

function show(tone, headline, detail) {
  statusEl.className = `status ${tone}`;
  statusEl.textContent = headline;
  if (detail) detailEl.textContent = detail;
}

let localStatus = supportsLocal ? 'checking' : 'unsupported';
let localLang = '';

function facts(extra) {
  const rows = [
    `Speech API present: ${Recognition ? 'yes' : 'no'}`,
    `Online: ${navigator.onLine ? 'yes' : 'no'}`,
    `On-device speech: ${localStatus}${localLang ? ` (${localLang})` : ''}`,
    `Browser: ${navigator.userAgent}`
  ];
  if (navigator.brave) rows.push('Brave detected: yes');
  if (extra) rows.push(extra);
  return rows.join('\n');
}

/** Asks the browser whether a local pack is ready. Never blocks the page. */
function probeLocal() {
  if (!supportsLocal) return;
  const lang = navigator.language || 'en-US';
  localLang = lang;
  let probe;
  try {
    probe = LOCAL_API.call(Recognition, { langs: [lang], processLocally: true });
  } catch {
    localStatus = 'unavailable';
    return;
  }
  Promise.resolve(probe).then(
    (status) => { localStatus = status; detailEl.textContent = facts(); },
    () => { localStatus = 'unavailable'; detailEl.textContent = facts(); }
  );
}

probeLocal();

if (!Recognition) {
  show('bad', 'This browser has no speech recognition at all.',
    'Dictation cannot work here. Chrome and Edge both support it.');
  detailEl.textContent = facts();
  runButton.disabled = true;
  runButton.textContent = 'Unavailable in this browser';
}
else {
  // Print the facts up front too: if recognition never fires an event, the
  // user still has something concrete to read and report.
  show('idle', 'Ready to test.', 'Press the button, allow the microphone, and say a few words.');
  detailEl.textContent = facts();
}

runButton.addEventListener('click', () => {
  if (!Recognition) return;

  const rec = new Recognition();
  rec.lang = navigator.language || 'en-US';
  rec.continuous = false;
  rec.interimResults = false;

  let heard = '';
  let settled = false;

  const finish = (tone, headline, extra) => {
    if (settled) return;
    settled = true;
    clearTimeout(guard);
    try { rec.abort(); } catch { /* already stopped */ }
    // Keep the explanation (it carries the error code) and append the facts.
    const explanation = extra ? `${extra}\n\n` : '';
    show(tone, headline, explanation + facts(`Recognition language: ${rec.lang}`));
    runButton.disabled = false;
    runButton.textContent = 'Test again';
  };

  // The service can hang without ever firing onerror. A silent wait would look
  // like a frozen page, so bound it and report the timeout as its own outcome.
  const guard = setTimeout(() => {
    finish('warn', 'No answer from the speech service within 12 seconds.',
      'The microphone may be fine while the service is unreachable.');
  }, 12000);

  rec.onstart = () => {
    show('idle', 'Listening\u2026', 'Say a few words, then wait for the result.');
  };

  rec.onresult = (event) => {
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      heard += event.results[i][0].transcript;
    }
  };

  rec.onerror = (event) => {
    const code = event.error || 'unknown';
    const message = OUTCOMES[code];
    if (code === 'no-speech') {
      finish('ok', 'The speech service answered.', 'It is reachable; nothing was heard, which is fine.');
      return;
    }
    if (message) {
      // A network failure is the one case where on-device speech changes the
      // verdict: no server needed means this browser can still dictate.
      const tail = code === 'network' && supportsLocal
        ? 'On-device speech may still work here. Open the VoiceType popup and check "On-device".'
        : '';
      finish('bad', message, `Error code: ${code}${tail ? '\n\n' + tail : ''}`);
      return;
    }
    finish('bad', `Dictation failed (${code}).`, `Error code: ${code}`);
  };

  rec.onend = () => {
    if (settled) return;
    if (heard.trim()) {
      finish('ok', 'Speech recognition works.', `Heard: "${heard.trim()}"`);
    }
    else {
      finish('warn', 'The microphone opened but nothing was transcribed.',
        'The service is reachable. Speak clearly and test again.');
    }
  };

  runButton.disabled = true;
  runButton.textContent = 'Listening\u2026';
  try {
    rec.start();
  }
  catch (error) {
    finish('bad', 'Could not start the speech engine.', `${error.name}: ${error.message}`);
  }
});
