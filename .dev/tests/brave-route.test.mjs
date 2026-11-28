/**
 * The Brave route, end to end, as a decision table.
 *
 * Brave has no speech server. Its only working path is on-device speech, which
 * is gated behind a feature flag (rolled out to 25% of installs) and a model
 * download of about 636 MB that starts only after the user allows a prompt.
 * Everything below is derived from Brave's own implementation and was written
 * after a real user could not dictate for hours.
 */
const results = [];
const check = (name, cond, got) => results.push({ name, ok: !!cond, got });

/** Mirrors resolveLocalLanguage() in content.js. */
function requestedLanguage({ brave, sessionLanguage }) {
  if (brave) return 'en-US';
  return sessionLanguage || 'en-US';
}

/** Mirrors shouldUseLocal() in content.js. */
function useOnDevice({ supportsLocal, status, preferLocal }) {
  if (!supportsLocal) return false;
  return status === 'available' || preferLocal === true;
}

/** Mirrors the verdict in handleNetworkFailure(). */
function verdict({ supportsLocal, status, preferLocal, brave }) {
  if (supportsLocal && status === 'downloadable') return 'allow the model';
  if (supportsLocal && status === 'downloading') return 'still downloading';
  if (supportsLocal && !preferLocal) return 'model not installed';
  if (brave) return 'Brave has no speech service';
  return 'use Chrome or Edge';
}

/* --- the language you ask for decides whether Brave can answer ------------ */
check('Brave is asked for English even when the page is Dutch',
  requestedLanguage({ brave: true, sessionLanguage: 'nl-NL' }) === 'en-US');
check('Brave is asked for English when the page is en-GB',
  requestedLanguage({ brave: true, sessionLanguage: 'en-GB' }) === 'en-US');
check('Chrome keeps the page language',
  requestedLanguage({ brave: false, sessionLanguage: 'nl-NL' }) === 'nl-NL');

/* --- the engine is only used when it can work ----------------------------- */
check('no API -> never claims on-device',
  useOnDevice({ supportsLocal: false, status: 'available', preferLocal: true }) === false);
check('model on disk -> on-device',
  useOnDevice({ supportsLocal: true, status: 'available', preferLocal: false }) === true);
check('user opted in but probe lags -> still on-device (the Brave prompt case)',
  useOnDevice({ supportsLocal: true, status: 'downloadable', preferLocal: true }) === true);
check('no opt-in and nothing installed -> cloud path',
  useOnDevice({ supportsLocal: true, status: 'downloadable', preferLocal: false }) === false);
check('downloading -> not used yet, but opt-in keeps it armed',
  useOnDevice({ supportsLocal: true, status: 'downloading', preferLocal: true }) === true);

/* --- the message always points at the next action ------------------------- */
check('a downloadable model tells the user to allow it',
  verdict({ supportsLocal: true, status: 'downloadable', preferLocal: false, brave: true }) === 'allow the model');
check('a downloading model says so, not "no service"',
  verdict({ supportsLocal: true, status: 'downloading', preferLocal: false, brave: true }) === 'still downloading');
check('no model and no opt-in names the model step',
  verdict({ supportsLocal: true, status: 'unavailable', preferLocal: false, brave: true }) === 'model not installed');
check('a build without the API falls back to naming browsers',
  verdict({ supportsLocal: false, status: 'unavailable', preferLocal: false, brave: true }) === 'Brave has no speech service');

/* --- the safety property that matters most -------------------------------- */
const shapes = [];
for (const supportsLocal of [true, false]) {
  for (const status of ['available', 'downloadable', 'downloading', 'unavailable']) {
    for (const preferLocal of [true, false]) {
      shapes.push({ supportsLocal, status, preferLocal });
    }
  }
}
const claimsWithoutApi = shapes.filter((s) => !s.supportsLocal && useOnDevice(s));
check('never claims on-device without the API', claimsWithoutApi.length === 0, claimsWithoutApi.length);
const neverUndefined = shapes.every((s) => typeof useOnDevice(s) === 'boolean');
check('the decision is always a boolean', neverUndefined);

let failed = 0;
for (const r of results) {
  console.log(`  ${r.ok ? '\u2713' : '\u2717'} ${r.name}${r.ok ? '' : ' -> ' + JSON.stringify(r.got)}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
