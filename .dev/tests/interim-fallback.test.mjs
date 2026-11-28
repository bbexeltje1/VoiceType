/**
 * Interim results must survive.
 *
 * Reported from a real machine: "I talked nine times and got nothing, only the
 * ninth said hello." The on-device engine often ends a session with every result
 * still marked isFinal:false, so a transcript built only from final results was
 * empty and the field stayed blank. Words the user could see must never be
 * dropped on the floor.
 */
const results = [];
const check = (name, cond, got) => results.push({ name, ok: !!cond, got });

function appendPhrase(existing, phrase) {
  return existing ? `${existing} ${phrase}` : phrase;
}

/** A faithful model of rec.onresult, including the interim buffer. */
function makeCollector() {
  const state = { transcript: '', interim: '' };
  state.feed = (list) => {
    for (const result of list) {
      const alt = result[0];
      if (!alt) continue;
      if (result.isFinal) {
        const phrase = alt.transcript.trim();
        if (phrase) state.transcript = appendPhrase(state.transcript, phrase);
      } else {
        const draft = alt.transcript.trim();
        if (draft) state.interim = draft;
      }
    }
  };
  /** Mirrors finalizeSession's choice of text. */
  state.text = () => state.transcript.trim() || state.interim.trim();
  return state;
}

/* --- the reported failure: nothing is ever finalized ---------------------- */
{
  const c = makeCollector();
  c.feed([[{ transcript: 'hello hello hello' }]]);   // isFinal undefined = interim
  check('an unfinalised phrase is retained', c.interim === 'hello hello hello', c.interim);
  check('it is what gets inserted', c.text() === 'hello hello hello', c.text());
}

/* --- interim then final: the final wins, never duplicated ------------------ */
{
  const c = makeCollector();
  c.feed([[{ transcript: 'hello' }]]);
  const finalResult = [{ transcript: 'hello there' }];
  finalResult.isFinal = true;
  c.feed([finalResult]);
  check('the finalized text replaces the draft', c.text() === 'hello there', c.text());
  check('nothing is inserted twice', c.text().split('hello').length - 1 === 1, c.text());
}

/* --- interim is replaced, not concatenated (it is cumulative) ------------- */
{
  const c = makeCollector();
  c.feed([[{ transcript: 'hel' }]]);
  c.feed([[{ transcript: 'hello wor' }]]);
  c.feed([[{ transcript: 'hello world' }]]);
  check('later interims overwrite earlier ones', c.text() === 'hello world', c.text());
}

/* --- several finals still accumulate -------------------------------------- */
{
  const c = makeCollector();
  const a = [{ transcript: 'first sentence' }]; a.isFinal = true;
  const b = [{ transcript: 'second one' }]; b.isFinal = true;
  c.feed([a]); c.feed([b]);
  check('final phrases are joined', c.text() === 'first sentence second one', c.text());
}

/* --- an empty session still inserts nothing (no invented text) ------------- */
{
  const c = makeCollector();
  c.feed([[{ transcript: '   ' }]]);
  c.feed([[undefined]]);
  check('whitespace-only input inserts nothing', c.text() === '', JSON.stringify(c.text()));
}

/* --- interim after a final does not clobber the session text -------------- */
{
  const c = makeCollector();
  const a = [{ transcript: 'committed words' }]; a.isFinal = true;
  c.feed([a]);
  c.feed([[{ transcript: 'still speaking' }]]);
  check('a finalized session prefers the final text', c.text() === 'committed words', c.text());
  check('but the draft is still remembered for the next phrase', c.interim === 'still speaking');
}

let failed = 0;
for (const r of results) {
  console.log(`  ${r.ok ? '\u2713' : '\u2717'} ${r.name}${r.ok ? '' : ' -> ' + JSON.stringify(r.got)}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
