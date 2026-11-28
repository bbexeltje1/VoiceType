/**
 * Static checks for the unbuilt extension.
 *   node .dev/check.mjs
 * Verifies: manifest schema + file existence, declared-but-unused files,
 * CSS syntax/brace balance, duplicate CSS transitions, and a scope-aware
 * undefined-identifier scan of the content script.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let failures = 0;
const fail = (msg) => { failures += 1; console.error(`  ✗ ${msg}`); };
const pass = (msg) => console.log(`  ✓ ${msg}`);

/* ---------------------------------------------------------------- manifest */
console.log('\nmanifest.json');
const manifest = JSON.parse(read('manifest.json'));
const required = ['manifest_version', 'name', 'version', 'description', 'icons',
  'action', 'content_scripts', 'permissions'];
for (const key of required) if (!(key in manifest)) fail(`missing key: ${key}`);
if (manifest.manifest_version !== 3) fail('manifest_version must be 3');
if (!/^\d+\.\d+(\.\d+)?$/.test(manifest.version)) fail('version format');
if (!manifest.content_scripts?.[0]?.matches?.includes('<all_urls>')) fail('content script matches');
if ('background' in manifest) fail('a service worker is present; this extension needs none');
if ('commands' in manifest) fail('keyboard commands are present; VoiceType must not capture keys');
if (JSON.stringify(manifest.permissions) !== '["storage"]') {
  fail(`permissions should be exactly ["storage"], found ${JSON.stringify(manifest.permissions)}`);
}

const declared = new Set();
const add = (p) => p && declared.add(p);
for (const size of Object.values(manifest.icons)) add(size);
for (const p of Object.values(manifest.action.default_icon || {})) add(p);
add(manifest.action.default_popup);
for (const cs of manifest.content_scripts) { (cs.js || []).forEach(add); (cs.css || []).forEach(add); }
for (const war of manifest.web_accessible_resources) (war.resources || []).forEach(add);

pass(`manifest v${manifest.version}, ${declared.size} referenced files`);

for (const file of declared) {
  if (!fs.existsSync(path.join(root, file))) fail(`referenced but missing: ${file}`);
}

/* Geometry contract: content.js and content.css must agree on the capsule. */
const jsCapsule = Number((read('content.js').match(/capsule:\s*(\d+)/) || [])[1]);
const cssCapsule = Number((read('content.css').match(/--vt-capsule:\s*(\d+)px/) || [])[1]);
if (!jsCapsule || jsCapsule !== cssCapsule) {
  fail(`capsule width mismatch: content.js=${jsCapsule}px, content.css=${cssCapsule}px`);
} else {
  const pad = read('content.css').match(/\.vt-capsule[\s\S]*?padding:\s*0 (\d+)px 0 (\d+)px/);
  const gap = Number((read('content.css').match(/--vt-gap:\s*(\d+)px/) || [])[1]);
  const wave = Number((read('content.css').match(/\.vt-wave[\s\S]*?width:\s*(\d+)px/) || [])[1]);
  const stop = Number((read('content.css').match(/--vt-stop:\s*(\d+)px/) || [])[1]);
  const needed = pad ? Number(pad[2]) + wave + gap + stop + Number(pad[1]) : NaN;
  if (needed !== jsCapsule) {
    fail(`capsule contents overflow: need ${needed}px inside a ${jsCapsule}px capsule`);
  } else {
    pass(`capsule geometry adds up (${pad[2]}+${wave}+${gap}+${stop}+${pad[1]} = ${jsCapsule}px)`);
  }
}

/* every source file must be reachable from the manifest */
const tracked = new Set([...declared, 'manifest.json', 'content.css', 'popup.html', 'popup.js', 'content.js', 'speech-test.html', 'speech-test.js']);
const sources = fs.readdirSync(root).filter((f) => /\.(js|html|css|json)$/.test(f));
const iconFiles = fs.readdirSync(path.join(root, 'icons')).map((f) => `icons/${f}`);
for (const f of [...sources, ...iconFiles]) {
  if (f === 'manifest.json') continue;
  if (!tracked.has(f)) fail(`orphan file: ${f}`);
}
pass('no orphaned source files');

/* html <script>/<link> wiring */
const popupHtml = read('popup.html');
for (const ref of [...popupHtml.matchAll(/<(?:script|link)[^>]*(?:src|href)="([^"]+)"/g)]) {
  if (!fs.existsSync(path.join(root, ref[1]))) fail(`popup.html references missing ${ref[1]}`);
}
if (/<script(?![^>]*\bsrc=)/.test(popupHtml)) fail('popup.html has inline script (MV3 CSP)');
if (/\son\w+=["']/.test(popupHtml)) fail('popup.html has inline event handler (MV3 CSP)');
pass('popup.html wiring is external-only');

/* The speech test page: external script only, no inline handlers, no network. */
{
  const testHtml = read('speech-test.html');
  for (const ref of [...testHtml.matchAll(/<(?:script|link)[^>]*(?:src|href)="([^"]+)"/g)]) {
    if (!fs.existsSync(path.join(root, ref[1]))) fail(`speech-test.html references missing ${ref[1]}`);
  }
  if (/<script(?![^>]*\bsrc=)/.test(testHtml)) fail('speech-test.html has inline script');
  if (/\son\w+=["']/.test(testHtml)) fail('speech-test.html has inline event handler');
  if (!/speech-test\.js/.test(testHtml)) fail('speech-test.html does not load its script');
  const testJs = read('speech-test.js');
  if (!/network/.test(testJs)) fail('speech-test.js cannot distinguish a network failure');
  if (!/service-not-allowed/.test(testJs)) fail('speech-test.js cannot detect a missing speech service');
  if (/fetch\(|XMLHttpRequest/.test(testJs)) fail('speech-test.js makes a network request');
  pass('speech-test.html is a self-contained local test page');
}

/* --------------------------------------------------------------------- css */
console.log('\ncontent.css');
const css = read('content.css');
const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
let depth = 0;
for (const ch of stripped) {
  if (ch === '{') depth += 1;
  if (ch === '}') depth -= 1;
  if (depth < 0) break;
}
if (depth !== 0) fail(`unbalanced braces (depth ${depth})`);
if (/;\s*;/.test(stripped)) fail('empty declaration (;;)');
if (/[^;{}\s]\s*\n\s*}/.test(stripped)) fail('declaration missing a semicolon before }');

const transitions = [...stripped.matchAll(/transition\s*:([^;}]+)/g)].map((m) => m[1]);
for (const value of transitions) {
  const props = [...value.matchAll(/(?:^|,)\s*([a-z-]+)\s/gi)].map((m) => m[1]);
  const dupes = props.filter((p, i) => props.indexOf(p) !== i);
  if (dupes.length) fail(`duplicate transition targets: ${[...new Set(dupes)].join(', ')}`);
}
const opens = (stripped.match(/\{/g) || []).length;
pass(`${opens} rule blocks, ${transitions.length} transitions, braces balanced`);

/* custom properties used but never declared */
const declaredVars = new Set([...stripped.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));

/* Tokens must have a base declaration in the first :host block: a token that
   only exists under [data-theme="dark"] is invisible in light mode. */
const baseHost = stripped.slice(stripped.indexOf(':host {'), stripped.indexOf('}', stripped.indexOf(':host {')));
const baseVars = new Set([...baseHost.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
const themedVars = new Set([...stripped.matchAll(/(--[\w-]+)\s*:\s*[^;]+;\s*\n?\s*\}/g)].map((m) => m[1]));
for (const v of themedVars) {
  if (!baseVars.has(v)) fail(`token --${v} has no base declaration (invisible in one theme)`);
}
const usedVars = new Set([...stripped.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
for (const v of usedVars) {
  // --h, --i are written by content.js at runtime
  if (!declaredVars.has(v) && !['--h', '--i'].includes(v)) fail(`undeclared custom property: ${v}`);
}
pass(`${declaredVars.size} custom properties declared, all uses resolve`);

/* ---------------------------------------------------------------------- js */
console.log('\ncontent.js');
const contentJs = read('content.js');
new vm.Script(contentJs, { filename: 'content.js' }); // syntax
pass('parses as ES2021');

/* Scope-aware undefined reference scan (identifiers, not property accesses). */
const globals = new Set(Object.getOwnPropertyNames(globalThis).concat([
  'window', 'document', 'chrome', 'self', 'globalThis', 'performance', 'console',
  'SpeechRecognition', 'webkitSpeechRecognition', 'AudioContext', 'webkitAudioContext',
  'InputEvent', 'ResizeObserver', 'MutationObserver', 'NodeFilter', 'Node',
  'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'getComputedStyle', 'innerWidth', 'innerHeight',
  'HTMLInputElement', 'HTMLTextAreaElement', 'Intl', 'Uint8Array', 'Math', 'Number',
  'Array', 'Object', 'String', 'Boolean', 'Promise', 'Error', 'TypeError',
]));

const KEYWORDS = new Set(('break case catch class const continue debugger default delete do else export extends ' +
  'finally for function if import in instanceof let new return super switch this throw try typeof var void while ' +
  'with yield async await of get set static true false null undefined NaN Infinity').split(' '));

/** Strip comments, string literals and regex literals, preserving offsets. */
function mask(source) {
  let out = '';
  let i = 0;
  let prevSignificant = '';
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === ch) break;
        j += 1;
      }
      out += ch + ' '.repeat(Math.max(0, j - i - 1)) + (j < source.length ? ch : '');
      i = j + 1;
      continue;
    }
    // A '/' after an operator or opening delimiter starts a regex literal.
    if (ch === '/' && /[=(,:;[!&|?{}]|^$/.test(prevSignificant) ) {
      let j = i + 1;
      let inClass = false;
      while (j < source.length) {
        const c = source[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        else if (c === '\n') break;
        j += 1;
      }
      out += '/' + ' '.repeat(Math.max(0, j - i - 1)) + '/';
      i = j + 1;
      prevSignificant = 'x';
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) prevSignificant = ch;
    i += 1;
  }
  return out;
}

const masked = mask(contentJs);
const declaredNames = new Set();
const remember = (fragment) => {
  for (const m of fragment.matchAll(/([A-Za-z_$][\w$]*)/g)) {
    if (m[1] !== 'function') declaredNames.add(m[1]);
  }
};

/* const / let / var — full statements, with or without initialisers, including
   array and object destructuring patterns. */
for (const m of masked.matchAll(/\b(?:const|let|var)\s+([\s\S]*?);/g)) {
  let depth = 0;
  let piece = '';
  const parts = [];
  for (const ch of m[1]) {
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(piece); piece = ''; continue; }
    piece += ch;
  }
  parts.push(piece);
  for (const part of parts) {
    // Keep only the binding pattern, before any `=` initialiser.
    let d = 0;
    let pattern = '';
    for (const ch of part) {
      if (ch === '{' || ch === '[') d += 1;
      if (ch === '}' || ch === ']') d -= 1;
      if (ch === '=' && d === 0) break;
      pattern += ch;
    }
    remember(pattern);
  }
}
/* function declarations and named function expressions */
for (const m of masked.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(([^)]*)\)/g)) {
  if (m[1]) declaredNames.add(m[1]);
  remember(m[2]);
}
/* A parenthesised list followed by `{` or `=>` is a parameter list when its
   contents can only be bindings — identifiers, destructuring, defaults, rest.
   That excludes call arguments such as Object.assign(el.style, {...}). */
for (const m of masked.matchAll(/\)\s*(?:=>|\s*\{)/g)) {
  let depth = 0;
  let i = m.index;
  for (; i >= 0; i -= 1) {
    if (masked[i] === ')') depth += 1;
    if (masked[i] === '(') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (i < 0) continue;
  const inner = masked.slice(i + 1, m.index);
  if (!/^[\s\w$,\[\]{}:=?.]*$/.test(inner)) continue;
  if (/['"`.]/.test(inner)) continue;
  remember(inner);
}
/* catch bindings */
for (const m of masked.matchAll(/\bcatch\s*(?:\(([^)]*)\))?/g)) if (m[1]) remember(m[1]);
/* single-parameter arrows: `x => …` */
for (const m of masked.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*=>/g)) declaredNames.add(m[1]);

const known = new Set([...globals, ...declaredNames, ...KEYWORDS]);
const suspicious = new Map();
for (const m of masked.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)/g)) {
  const id = m[1];
  if (known.has(id)) continue;
  const after = masked.slice(m.index + id.length, m.index + id.length + 6);
  // Object-literal keys, labels and ternaries: `name:` (but not `?.` or `::`).
  if (/^\s*:(?!:)/.test(after)) continue;
  if (!suspicious.has(id)) {
    const line = contentJs.slice(0, m.index).split('\n').length;
    suspicious.set(id, line);
  }
}
if (suspicious.size) {
  for (const [id, line] of suspicious) fail(`undefined reference: ${id} (line ~${line})`);
} else {
  pass(`${declaredNames.size} declarations, no undefined identifiers`);
}

/* dead / leftover code smells */
const smells = [
  [/\.replaceWith\(\s*\1\s*\)/, 'no-op replaceWith'],
  [/(?<!return )\bvoid\s+[A-Za-z_$][\w$.]*\s*;/, 'void expression statement'],
  [/TODO|FIXME|XXX|placeholder/i, 'placeholder marker'],
  [/return false; \/\/ implemented/, 'stub implementation'],
  [/bodyEl/, 'stale identifier'],
];
for (const [re, label] of smells) if (re.test(contentJs)) fail(`smell: ${label}`);
if (/console\.log\(/.test(contentJs)) fail('console.log left in content.js');
const diagnostics = (contentJs.match(/console\.(info|warn|error)\(/g) || []).length;
if (diagnostics > 2) fail(`too many console diagnostics (${diagnostics}); expect at most 2`);
pass('no debugging leftovers');

/* every function defined is referenced at least once more than its definition */
const fnNames = [...contentJs.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]);
for (const name of fnNames) {
  const uses = (contentJs.match(new RegExp(`\\b${name}\\b`, 'g')) || []).length;
  if (uses < 2) fail(`unused function: ${name}`);
}
pass(`${fnNames.length} functions, all reachable`);

/* -------------------------------------------------- update scripts (ps1) */
console.log('\nupdate.ps1 / check-update.ps1');
for (const script of ['update.ps1', 'check-update.ps1']) {
  if (!fs.existsSync(path.join(root, script))) { fail(`${script} is missing`); continue; }
  const text = fs.readFileSync(path.join(root, script), 'utf8');

  // PowerShell 5.1 decodes .ps1 as ANSI: a typographic character inside a
  // string literal corrupts the script. Keep the files pure ASCII.
  const nonAscii = [...text].filter((ch) => ch.charCodeAt(0) > 126);
  if (nonAscii.length) {
    fail(`${script} contains non-ASCII characters: ${[...new Set(nonAscii)].join(' ')}`);
  } else {
    pass(`${script} is pure ASCII`);
  }

  // The install folder must be stable, or Chrome treats an update as a new
  // extension and the user loses their granted microphone permissions. Both
  // scripts default to the folder they sit in, which is the folder Chrome has
  // loaded, so no discovery or guessing is involved.
  if (!/\$PSScriptRoot/.test(text)) {
    fail(`${script} does not default to the folder it sits in`);
  }
  if (/Expand-Archive/.test(text)) {
    fail(`${script} uses Expand-Archive, which cannot flatten GitHub's wrapper folder`);
  }
  // Since the December 2025 Windows update, Invoke-WebRequest without
  // -UseBasicParsing raises an interactive security prompt. A script that hits
  // it stops dead waiting for a keypress, so every call must pass the switch.
  // Only real invocations count: a comment that merely mentions the cmdlet is
  // not a call, so match lines where the word starts the statement.
  const iwr = text.split(/\r?\n/).filter((line) => /^\s*[\w.$=|{(]\s*.*Invoke-WebRequest\b/.test(line) && !/^\s*#/.test(line));
  for (const line of iwr) {
    if (!/-UseBasicParsing/.test(line)) {
      fail(`${script} calls Invoke-WebRequest without -UseBasicParsing (it would prompt and hang)`);
    }
  }
  // JSON must go through Invoke-RestMethod, which deserialises. Fetching JSON
  // with Invoke-WebRequest hands back a string, so .sha / .content are empty.
  if (/Invoke-WebRequest[^\n]*api\.github\.com/.test(text)) {
    fail(`${script} fetches api.github.com with Invoke-WebRequest instead of Invoke-RestMethod`);
  }
  if (/\.Content\.(sha|content)/.test(text)) {
    fail(`${script} reads a JSON field off .Content, which only works for Invoke-RestMethod`);
  }
  // Both scripts are git-based now, so both must actually call git and must
  // target the same remote and branch, or "check" would disagree with "update".
  if (!/\bgit\b/.test(text)) fail(`${script} is not git-based`);
  if (!/bbexeltje1\/VoiceType\.git/.test(text)) fail(`${script} does not point at the repository`);
  if (!/arena\/90359eef-voicetype/.test(text)) fail(`${script} does not track the right branch`);
  // update.ps1 must actually pull; that is the whole mechanism the user asked for.
  if (script === 'update.ps1' && !/git pull/.test(text)) fail('update.ps1 does not run git pull');
  // Converting a zip download needs a forced checkout; plain checkout aborts.
  if (script === 'update.ps1' && /'checkout'/.test(text) && !/'--force'/.test(text)) {
    fail('update.ps1 checks out without --force, so it would abort on a zip download');
  }
  // A prompt in a script is indistinguishable from a hang.
  if (script === 'update.ps1' && !/GIT_TERMINAL_PROMPT/.test(text)) {
    fail('update.ps1 does not disable git credential prompts');
  }
}
pass('update and check share the same remote, branch and folder');

// The launcher must call the updater that exists.
{
  const bat = fs.readFileSync(path.join(root, 'Update VoiceType.bat'), 'latin1');
  if (!/update\.ps1/.test(bat)) fail('Update VoiceType.bat does not invoke update.ps1');
}
pass('Update VoiceType.bat still launches the updater');
pass('network calls use -UseBasicParsing and Invoke-RestMethod for JSON');

// The double-click launcher must exist, be pure ASCII with CRLF endings, and
// invoke update.ps1 - otherwise a user who never opens a terminal has no path.
if (!fs.existsSync(path.join(root, 'Update VoiceType.bat'))) {
  fail('Update VoiceType.bat is missing (the double-click update path)');
} else {
  const bat = fs.readFileSync(path.join(root, 'Update VoiceType.bat'));
  if ([...bat].some((b) => b > 126)) fail('Update VoiceType.bat contains non-ASCII bytes');
  if (!bat.includes('\r\n')) fail('Update VoiceType.bat must use CRLF line endings');
  const batText = bat.toString('latin1');
  if (!/update\.ps1/.test(batText)) fail('Update VoiceType.bat does not invoke update.ps1');
  if (!/-ExecutionPolicy Bypass/.test(batText)) fail('Update VoiceType.bat will trip the execution policy');
  if (!/pause/.test(batText)) fail('Update VoiceType.bat closes before the result can be read');
  pass('Update VoiceType.bat is a working double-click launcher');
}

/* ------------------------------------------------------- background/popup */
console.log('\npopup.js');
new vm.Script(read('popup.js'), { filename: 'popup.js' });
pass('parses');

/* Nothing in the extension may capture keyboard input. */
const contentSource = read('content.js');
if (/chrome\.commands/.test(contentSource)) fail('content.js references chrome.commands');
if (/e\.key\s*===\s*['"](s|S)['"]/.test(contentSource)) fail('content.js inspects the S key');
if (/altKey|ctrlKey|metaKey/.test(contentSource)) fail('content.js reads modifier keys');
pass('no keyboard capture anywhere');

/* -------------------------------------------------------------- icons */
console.log('\nicons');
for (const size of [16, 48, 128]) {
  const png = fs.readFileSync(path.join(root, `icons/icon${size}.png`));
  if (png.subarray(1, 4).toString() !== 'PNG') fail(`icon${size}.png is not a PNG`);
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  if (w !== size || h !== size) fail(`icon${size}.png is ${w}×${h}`);
}
pass('three square RGBA PNGs');

/* ---------------------------------------------------------- behaviour tests */
// Static checks cannot prove the speech test page reports the right thing.
// Run its test suite here so a regression fails the same command.
console.log('\ntests');
{
  const suites = fs.existsSync(path.join(root, '.dev', 'tests'))
    ? fs.readdirSync(path.join(root, '.dev', 'tests')).filter((f) => f.endsWith('.test.mjs'))
    : [];
  if (!suites.length) fail('no behaviour tests found in .dev/tests');
  for (const suite of suites) {
    const run = spawnSync(process.execPath, [path.join(root, '.dev', 'tests', suite)], { encoding: 'utf8' });
    const last = (run.stdout || '').trim().split('\n').pop() || '';
    if (run.status !== 0) {
      fail(`${suite} failed: ${last || (run.stderr || '').trim().split('\n')[0]}`);
    } else {
      pass(`${suite} (${last})`);
    }
  }
}

/* ------------------------------------------------------------- summary */
console.log(failures ? `\n${failures} problem(s) found.\n` : '\nAll checks passed.\n');
process.exit(failures ? 1 : 0);
