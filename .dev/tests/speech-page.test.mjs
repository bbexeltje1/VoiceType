// Drives speech-test.js through every recognizer outcome with a fake DOM.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve the page from the repository root, so the test runs from anywhere.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const src = fs.readFileSync(path.join(root, 'speech-test.js'), 'utf8');
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

function makeDom({ hasApi = true, localApi = false, localStatus = "unavailable" } = {}) {
  const els = {};
  for (const id of ['status', 'detail', 'run']) {
    els[id] = { id, textContent: '', className: '', disabled: false,
      addEventListener(type, fn) { this['on' + type] = fn; } };
  }
  const box = { last: null };
  function Rec() {
    const self = {
      lang: '', continuous: false, interimResults: false, aborted: false,
      start() {}, abort() { self.aborted = true; },
      onstart: null, onresult: null, onerror: null, onend: null,
      fire(name, arg) { self['on' + name] && self['on' + name](arg); }
    };
    box.last = self;
    return self;
  }
  if (localApi) {
    Rec.prototype.processLocally = false;
    Rec.available = () => Promise.resolve(localStatus);
    Rec.install = () => Promise.resolve(true);
  }
  const win = { SpeechRecognition: hasApi ? Rec : undefined,
                webkitSpeechRecognition: hasApi ? Rec : undefined };
  const nav = { language: 'en-GB', onLine: true, userAgent: 'TestAgent/1.0' };
  const doc = { getElementById: (id) => els[id] };
  const fn = new Function('window', 'navigator', 'document', 'setTimeout', 'clearTimeout',
    `${src}\n; return { };`);
  fn(win, nav, doc, setTimeout, clearTimeout);
  return { els, box };
}

const results = [];
const check = (name, cond, got) => results.push({ name, ok: !!cond, got });

// 1. no API
{
  const { els } = makeDom({ hasApi: false });
  check('no speech API -> says so', /no speech recognition/i.test(els.status.textContent), els.status.textContent);
  check('no API -> button disabled', els.run.disabled === true);
}
// 2. success
{
  const { els, box } = makeDom();
  els.run.onclick();
  const r = box.last;
  r.fire('result', { resultIndex: 0, results: [[{ transcript: 'hello there' }]] });
  r.fire('end');
  check('working engine -> reports success', /works/i.test(els.status.textContent), els.status.textContent);
  check('working engine -> echoes what it heard', /hello there/.test(els.detail.textContent), els.detail.textContent);
}
// 3. the user's symptom
{
  const { els, box } = makeDom();
  els.run.onclick();
  box.last.fire('error', { error: 'network' });
  check('network -> names an unreachable service', /cannot reach its speech service/i.test(els.status.textContent), els.status.textContent);
  check('network -> shows the code', /Error code: network/.test(els.detail.textContent), els.detail.textContent);
  check('network -> re-enables the button', els.run.disabled === false);
}
// 4. service-not-allowed
{
  const { els, box } = makeDom();
  els.run.onclick();
  box.last.fire('error', { error: 'service-not-allowed' });
  check('service-not-allowed -> does not blame the mic', !/microphone access was blocked/i.test(els.status.textContent), els.status.textContent);
  check('service-not-allowed -> names the real cause', /refuses to use a speech service/i.test(els.status.textContent), els.status.textContent);
}
// 5. not-allowed IS the mic
{
  const { els, box } = makeDom();
  els.run.onclick();
  box.last.fire('error', { error: 'not-allowed' });
  check('not-allowed -> blames the microphone', /microphone access was blocked/i.test(els.status.textContent), els.status.textContent);
}
// 6. no-speech = reachable
{
  const { els, box } = makeDom();
  els.run.onclick();
  box.last.fire('error', { error: 'no-speech' });
  check('no-speech -> service treated as reachable', /answered|reachable/i.test(els.status.textContent), els.status.textContent);
}
// 7. silent end
{
  const { els, box } = makeDom();
  els.run.onclick();
  box.last.fire('end');
  check('silent end -> no false success', !/works/i.test(els.status.textContent), els.status.textContent);
}
// 8. double events must not double-report
{
  const { els, box } = makeDom();
  els.run.onclick();
  box.last.fire('error', { error: 'network' });
  const first = els.status.textContent;
  box.last.fire('end');
  check('a late onend cannot overwrite the verdict', els.status.textContent === first, els.status.textContent);
}
// 9. facts
{
  const { els } = makeDom();
  check('shows API presence', /Speech API present: yes/.test(els.detail.textContent), els.detail.textContent);
  check('shows online state', /Online: yes/.test(els.detail.textContent), els.detail.textContent);
  check('reports on-device support', /On-device speech:/.test(els.detail.textContent), els.detail.textContent);
}

// 10. on-device: a browser WITH the local API is reported as available
{
  const { els, box } = makeDom({ localApi: true, localStatus: 'available' });
  await tick();
  check('on-device "available" is reported', /On-device speech: available/.test(els.detail.textContent), els.detail.textContent);

  els.run.onclick();
  box.last.fire('error', { error: 'network' });
  check('a network failure points at the on-device fix',
    /on-device speech may still work/i.test(els.detail.textContent), els.detail.textContent);
}

// 11. on-device: without the API the page says it is not offered
{
  const { els } = makeDom({ localApi: false });
  check('missing on-device API is stated plainly',
    /On-device speech: unsupported/.test(els.detail.textContent), els.detail.textContent);
}

let failed = 0;
for (const r of results) {
  console.log(`  ${r.ok ? '\u2713' : '\u2717'} ${r.name}${r.ok ? '' : ' -> ' + JSON.stringify(r.got)}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
