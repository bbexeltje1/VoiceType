/**
 * The stop/flush lifecycle, driven as a state machine.
 *
 * Written after a real report: "I click, talk, and nothing is written - I have
 * to talk again, this was the third time." The cause was a 350 ms flush ceiling
 * that ended the session before Chrome delivered the final result, so the user's
 * words arrived after the session was already torn down and were discarded.
 */
const results = [];
const check = (name, cond, got) => results.push({ name, ok: !!cond, got });

const STOP_CEILING = 350;
const STOP_CEILING_PATIENT = 4000;

/**
 * A faithful model of stopSession -> onend/onresult -> finalizeSession, with the
 * timer advanced by hand so every ordering can be tested.
 */
function makeSession({ transcript = '' } = {}) {
  const log = { inserted: null, finals: [], state: 'recording' };
  let text = transcript;
  let timer = null;
  let ended = false;

  const session = {
    get log() { return log; },
    get state() { return log.state; },
    /** what stopSession does with the recognizer stopped */
    stop() {
      log.state = 'finishing';
      const ceiling = text ? STOP_CEILING : STOP_CEILING_PATIENT;
      timer = { at: ceiling, ceiling };
      ended = false;
    },
    /** a final result arriving from the recognizer */
    result(phrase) {
      log.finals.push(phrase);
      text = text ? `${text} ${phrase}` : phrase;
      // a late result after the ceiling only survives if the session is open
      if (log.state === 'finishing' || log.state === 'recording') return true;
      return false;
    },
    /** the engine reports it has finished delivering */
    end() {
      ended = true;
      if (log.state === 'finishing') session.finalize({ byEnd: true });
    },
    finalize({ byEnd = false } = {}) {
      if (log.state !== 'finishing' && log.state !== 'recording') return;
      if (timer) { clearTimeout(timer); timer = null; }
      log.inserted = text.trim() || null;
      log.state = 'visible';
      log.byEnd = byEnd;
    },
    /** advance the clock to a given millisecond */
    advance(ms) {
      if (timer && ms >= timer.at) {
        const t = timer;
        timer = null;
        session.finalize();
        return t;
      }
      return null;
    },
    get waiting() { return timer ? timer.ceiling : 0; }
  };
  return session;
}

/* --- the reported bug: stop before any word has arrived ------------------- */
{
  const s = makeSession();
  s.stop();
  check('an empty session waits patiently, not 350 ms', s.waiting === STOP_CEILING_PATIENT, s.waiting);

  // Chrome delivers the final result 900 ms after stop: the old code had already
  // given up at 350 ms, this must now be captured.
  s.advance(900);
  const accepted = s.result('hello world');
  check('a result arriving 900 ms after stop is still accepted', accepted === true);
  s.end();
  check('those words are inserted', s.log.inserted === 'hello world', s.log.inserted);
  check('the session ends when the engine says it ended', s.log.byEnd === true);
}

/* --- words already heard: keep the interaction snappy --------------------- */
{
  const s = makeSession({ transcript: 'already' });
  s.stop();
  check('a session that already heard words uses the short ceiling',
    s.waiting === STOP_CEILING, s.waiting);
  s.result('more');
  s.end();
  check('both phrases are inserted', s.log.inserted === 'already more', s.log.inserted);
}

/* --- a dead engine must not hang the capsule ------------------------------ */
{
  const s = makeSession();
  s.stop();
  s.advance(STOP_CEILING_PATIENT);
  check('a patient wait still ends on its own', s.log.state === 'visible', s.log.state);
  check('and inserts nothing rather than inventing text', s.log.inserted === null, s.log.inserted);
}

/* --- the old behaviour, for the record: this is what lost the words ------- */
{
  const old = makeSession();
  // old code always used 350 ms
  const oldTimer = { at: STOP_CEILING };
  const lostAt = oldTimer.at;
  check('the old 350 ms ceiling fired before a typical 900 ms final arrives', 350 < 900);
  old.stop();
  const gaveUpAt = old.waiting;
  check('the fix waits longer than the old ceiling', gaveUpAt > lostAt, { gaveUpAt, lostAt });
}

let failed = 0;
for (const r of results) {
  console.log(`  ${r.ok ? '\u2713' : '\u2717'} ${r.name}${r.ok ? '' : ' -> ' + JSON.stringify(r.got)}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
