/**
 * Behaviour tests for content.js that need no browser.
 *
 * The full DOM harness lived in the sandbox and was lost, so these are targeted
 * checks of the logic that decides what the user is told. Every case here is a
 * real report from a real machine: a Brave user saw "check your VPN" for a
 * browser that simply has no speech service.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = fs.readFileSync(path.join(root, 'content.js'), 'utf8');

const results = [];
const check = (name, cond, got) => results.push({ name, ok: !!cond, got });

/* --- the copy shown when the service is dead ------------------------------- */
{
  const copy = src.match(/const COPY = Object\.freeze\(\{([\s\S]*?)\n  \}\);/);
  check('COPY block exists', Boolean(copy));
  const body = copy ? copy[1] : '';

  const dead = (body.match(/networkDead:\s*'([^']+)'/) || [])[1] || '';
  check('the dead-service message names a browser-level cause',
    /no speech service/i.test(dead), dead);
  check('the dead-service message tells the user what works',
    /chrome or edge/i.test(dead), dead);
  check('the dead-service message does not send the user to VPN settings',
    !/vpn|firewall|dns/i.test(dead), dead);

  const brave = (body.match(/braveNoSpeech:\s*'([^']+)'/) || [])[1] || '';
  check('Brave gets its own message', /brave/i.test(brave), brave);
  check('the Brave message names a browser that works', /chrome and edge|chrome or edge/i.test(brave), brave);
  check('the Brave message does not promise a toggle that may not exist',
    !/turn on|enable/i.test(brave), brave);

  const retry = (body.match(/\bnetwork:\s*'([^']+)'/) || [])[1] || '';
  check('a single failure still says it is retrying', /retry/i.test(retry), retry);
}

/* --- Brave is detected, so the better message can be chosen ---------------- */
check('Brave is detected via navigator.brave', /navigator\.brave/.test(src));

/* --- the failure path cannot loop forever ---------------------------------- */
{
  const limit = Number((src.match(/NETWORK_FAILURE_LIMIT = (\d+)/) || [])[1]);
  check('a bounded retry limit exists', Number.isFinite(limit) && limit > 0 && limit < 10, limit);
  const deadBranch = src.match(/serviceProvenDead = true;([\s\S]{0,700}?)stopSession\(\{ silent: true \}\)/);
  check('the limit ends the session instead of retrying forever', Boolean(deadBranch));
  const body = deadBranch ? deadBranch[1] : '';
  check('the verdict consults on-device availability before blaming the network',
    /supportsLocal/.test(body), body.trim().slice(0, 80));
  check('a downloadable model is reported as an offer, not a network fault',
    /localPrompt/.test(body), body.trim().slice(0, 80));
  check('a downloading model is reported as downloading',
    /localDownloading/.test(body), body.trim().slice(0, 80));
}

/* --- service-not-allowed is not blamed on the microphone ------------------- */
{
  const branch = src.match(/case 'service-not-allowed':([\s\S]*?)break;/);
  check('service-not-allowed has its own branch', Boolean(branch));
  const body = branch ? branch[1] : '';
  check('service-not-allowed does not blame the microphone',
    !/COPY\.denied/.test(body), body.trim().slice(0, 80));
  check('service-not-allowed explains the browser lacks a service',
    /noSpeech|braveNoSpeech/.test(body), body.trim().slice(0, 80));
}

/* --- the diagnostic names the actual error code ---------------------------- */
check('the console diagnostic includes the last error code',
  /lastErrorName/.test(src) && /last error: %s/.test(src));

/* --- on-device speech: the only path that needs no server ------------------ */
{
  check('on-device capability is feature-detected, not assumed',
    /'processLocally' in \(Recognition\.prototype/.test(src));
  check('availability is queried before an on-device session is claimed',
    /AVAILABLE_FN\.call/.test(src) && /processLocally: true/.test(src));
  check('on-device is used when available() says so',
    /localSpeech === 'available'/.test(src));
  check('an explicit user opt-in also enables on-device (Brave prompt path)',
    /preferLocal/.test(src) && /return localSpeech === 'available' \|\| preferLocal;/.test(src));
  check('the opt-in is persisted, so it survives a reload',
    /preferLocal: false/.test(src) && /items\.preferLocal/.test(src));
  check('the opt-in triggers a fresh probe',
    /changes\.preferLocal[\s\S]{0,200}?probeLocalSpeech\(\)/.test(src));
  check('processLocally is set on the recognizer',
    /rec\.processLocally = true/.test(src));
  check('the probe runs before the first click',
    /if \(supportsLocal\) probeLocalSpeech\(\);/.test(src));
  check('Brave is asked for English, because it serves English only',
    /if \(navigator\.brave\) return 'en-US';/.test(src));
  check('a slow probe never blocks the click',
    !/await probeLocalSpeech/.test(src));
  check('install() is never called from the page itself',
    !/INSTALL_FN\.call|INSTALL_FN\(/.test(src));
}

/* --- the extension stays network-free and permission-light ----------------- */
check('content.js makes no network request',
  !/\bfetch\(|XMLHttpRequest|WebSocket|EventSource/.test(src));
// The one permitted key listener is Escape, and only to stop a recording that
// is already running. No modifier chords, no global shortcut, no key logging.
{
  const handlers = [...src.matchAll(/addEventListener\(\s*'keydown'\s*,\s*(\w+)/g)].map((m) => m[1]);
  check('exactly one keydown listener exists', handlers.length === 1, handlers);
  const fn = src.match(/function onKeyDown\(event\) \{([\s\S]*?)\n  \}/);
  const body = fn ? fn[1] : '';
  check('the key listener only reacts to Escape',
    /event\.key !== 'Escape'/.test(body) && !/key === speak/.test(body), body.trim().slice(0, 60));
  check('Escape only finishes, it never starts dictation',
    /state === State\.RECORDING[\s\S]*?stopSession\(\);/.test(body), body.trim().slice(0, 60));
  check('no modifier-chord capture anywhere',
    !/altKey|ctrlKey|metaKey|shiftKey/.test(src));
}

let failed = 0;
for (const r of results) {
  console.log(`  ${r.ok ? '\u2713' : '\u2717'} ${r.name}${r.ok ? '' : ' -> ' + JSON.stringify(r.got)}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
