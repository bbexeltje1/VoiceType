/**
 * The live display must accumulate, never truncate, and never lose a phrase.
 *
 * Reported from a real session: "it just shows a part of it and then dots" and
 * "it does not continue the whole text". Both were true - the display capped at
 * 90 characters and replaced the whole line on every new phrase, so everything
 * finalized before the current phrase vanished.
 */
const results = [];
const check = (name, cond, got) => results.push({ name, ok: !!cond, got });

function appendPhrase(existing, phrase) {
  return existing ? `${existing} ${phrase}` : phrase;
}

/** Mirrors liveText() + onresult bookkeeping in content.js. */
function makeSession() {
  const s = { finalPhrases: [], draftPhrase: '', finalText: '' };
  s.result = (transcript, isFinal) => {
    if (isFinal) {
      s.finalPhrases.push(transcript.trim());
      s.finalText = appendPhrase(s.finalText, transcript.trim());
      s.draftPhrase = '';
    } else {
      s.draftPhrase = transcript.trim();
    }
  };
  s.live = () => appendPhrase(s.finalPhrases.join(' '), s.draftPhrase).trim();
  s.insert = () => s.finalText.trim() || s.draftPhrase.trim();
  return s;
}

/* --- the reported truncation ---------------------------------------------- */
{
  const s = makeSession();
  const long = 'word '.repeat(60).trim();   // 300 chars, far past the old cap
  s.result(long, false);
  check('a long interim is not truncated', s.live() === long, s.live().length);
  check('the full length is preserved', s.live().length === long.length, s.live().length);
}

/* --- finalized words stay visible while the next phrase is spoken --------- */
{
  const s = makeSession();
  s.result('first sentence', true);
  check('finalized text is shown', s.live() === 'first sentence', s.live());
  s.result('second one is being', false);
  check('the draft is appended, not substituted',
    s.live() === 'first sentence second one is being', s.live());
  s.result('second one is being spoken', false);
  check('the draft refines in place',
    s.live() === 'first sentence second one is being spoken', s.live());
  s.result('second one is being spoken now', true);
  check('finalizing keeps everything',
    s.live() === 'first sentence second one is being spoken now', s.live());
}

/* --- a long dictation never loses an earlier phrase ---------------------- */
{
  const s = makeSession();
  for (let i = 1; i <= 12; i += 1) {
    s.result(`phrase ${i}`, false);
    s.result(`phrase ${i}`, true);
  }
  const seen = s.live();
  const missing = [];
  for (let i = 1; i <= 12; i += 1) {
    if (!seen.includes(`phrase ${i}`)) missing.push(i);
  }
  check('all 12 phrases remain visible', missing.length === 0, missing);
  check('they are in spoken order', seen.indexOf('phrase 1') < seen.indexOf('phrase 12'));
  check('no phrase is duplicated', seen.split('phrase 1 ').length - 1 === 1, seen.match(/phrase 1 /g));
}

/* --- insertion still prefers the finalized text --------------------------- */
{
  const s = makeSession();
  s.result('committed', true);
  s.result('uncommitted', false);
  check('insertion prefers finalized words', s.insert() === 'committed', s.insert());
}
{
  const s = makeSession();
  s.result('never finalized', false);
  check('insertion falls back to the draft', s.insert() === 'never finalized', s.insert());
}

let failed = 0;
for (const r of results) {
  console.log(`  ${r.ok ? '\u2713' : '\u2717'} ${r.name}${r.ok ? '' : ' -> ' + JSON.stringify(r.got)}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
