/**
 * The on-device decision chain, across every browser shape that matters.
 *
 * Written after a real Brave user could not dictate at all: Brave exposes the
 * speech API with no server behind it, so the cloud path dies instantly with
 * 'network'. On-device speech is the only thing that can work there, and the
 * one rule that must never break is: do not claim on-device is working unless
 * available() actually said 'available'.
 */
const cases = [
  { name: 'Brave, no local API',          api: true,  local: false, status: null,          brave: true },
  { name: 'Brave, pack available',        api: true,  local: true,  status: 'available',   brave: true },
  { name: 'Brave, pack downloadable',     api: true,  local: true,  status: 'downloadable',brave: true },
  { name: 'Brave, pack downloading',      api: true,  local: true,  status: 'downloading', brave: true },
  { name: 'Brave, pack unavailable',      api: true,  local: true,  status: 'unavailable', brave: true },
  { name: 'Chrome, no local API',         api: true,  local: false, status: null,          brave: false },
  { name: 'Chrome, pack available',       api: true,  local: true,  status: 'available',   brave: false },
];

function decide(c) {
  const supportsLocal = c.local;
  const localSpeech = c.local ? c.status : 'unavailable';
  const shouldUseLocal = supportsLocal && localSpeech === 'available';
  return { supportsLocal, localSpeech, shouldUseLocal, processLocally: shouldUseLocal };
}

function verdict(c) {
  // mirrors the network-dead branch in handleNetworkFailure
  const d = decide(c);
  if (d.supportsLocal && d.localSpeech !== 'available') return 'On-device speech is not set up yet';
  if (c.brave) return 'Brave has no speech service. Chrome and Edge both do.';
  return 'No speech service in this browser — Chrome or Edge both work.';
}

let bad = 0;
for (const c of cases) {
  const d = decide(c);
  const ok = c.status === 'available' ? d.processLocally === true : d.processLocally === false;
  if (!ok) bad += 1;
  console.log(`  ${ok ? '\u2713' : '\u2717'} ${c.name.padEnd(28)} processLocally=${String(d.processLocally).padEnd(5)} -> ${verdict(c)}`);
}

// The critical safety property: never claim on-device works unless available().
const falseClaims = cases.filter((c) => decide(c).processLocally && c.status !== 'available');
console.log(`\n  ${falseClaims.length === 0 ? '\u2713' : '\u2717'} never uses on-device unless available() said so (${falseClaims.length} false claims)`);
if (falseClaims.length) bad += 1;

console.log(`\n${cases.length + 1 - bad} passed, ${bad} failed`);
process.exit(bad ? 1 : 0);
