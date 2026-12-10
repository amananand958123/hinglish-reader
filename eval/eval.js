// Week 2 eval: translate the test set with each candidate model, run the extension's own checks,
// then score passing outputs with an AI judge (meaning, natural, urban; 1-5).
//
//   GEMINI_KEY=... GROQ_KEY=... node eval/eval.js gemini groq groq:openai/gpt-oss-120b
//   GEMINI_KEY=... node eval/eval.js --rejudge eval/results/<run>.json   (score again, no new translations)
//   node eval/eval.js --agree eval/results/<run>-hand-scores.tsv
//   add --no-judge to any run to skip scoring (saves the judge's quota; only the checks run)
//
// The judge runs on the Gemini API, so it needs GEMINI_KEY. JUDGE_MODEL picks the model:
// default gemini-3.5-flash (free tier: 20 requests/day, a full run uses ~5); Pro has no free quota;
// gemma-4-31b-it has far higher free limits. A Gemini judge may favour Gemini candidates:
// compare against your own hand scores before trusting any judge.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const RESULTS = path.join(__dirname, 'results');
const HL = require(path.join(ROOT, 'lib.js'));
const KEYS = { gemini: process.env.GEMINI_KEY, groq: process.env.GROQ_KEY };
const JUDGE_MODEL = process.env.JUDGE_MODEL || 'gemini-3.5-flash';
const DIMS = ['meaning', 'natural', 'urban'];

const JUDGE = `You grade English to Hinglish translations made by a browser extension.
Target style: Roman script only. Words an urban Indian speaker would normally say in English stay in English (technical terms, product names, numbers). Neutral polite tone ("aap"). It should read like an educated urban Indian explaining the text to a friend.
Markers like <0>...</0> and <1/> are formatting. Do not grade them, except that the words inside a marker should match the English words inside the same marker.
Score each item from 1 to 5:
- meaning: 5 = all meaning kept, nothing added or dropped; 3 = minor loss or shift; 1 = wrong or missing.
- natural: 5 = sounds like a fluent Hinglish speaker; 3 = understandable but stiff or word-for-word; 1 = broken.
- urban: 5 = English kept exactly where urban speakers use English, Hindi elsewhere; 3 = noticeably too much or too little English; 1 = basically untranslated English, or formal Hindi.
- note: at most 12 words naming the main problem, or "ok".
Input: JSON {"items":[{"id","english","hinglish"}]}. Output: JSON {"items":[{"id","meaning","natural","urban","note"}]}.`;

// Load the real background.js so the eval measures exactly what ships.
let cfg = {};
const noop = { addListener() {} };
const ext = vm.createContext({
  fetch, setTimeout, console,
  chrome: {
    action: { onClicked: noop },
    runtime: { onMessage: noop, onInstalled: noop },
    contextMenus: { onClicked: noop },
    storage: { local: { get: async () => cfg } },
  },
});
vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), ext);

const { batches } = HL; // same batching as content.js
const NO_JUDGE = process.argv.includes('--no-judge');
const args = process.argv.slice(2).filter((a) => a !== '--no-judge');

async function runCandidate(spec, set) {
  const [provider, model = ''] = spec.split(/:(.*)/);
  if (!KEYS[provider]) throw new Error(`set ${provider.toUpperCase()}_KEY to run ${spec}`);
  cfg = { provider, key: KEYS[provider], model };
  const name = `${provider}:${model || vm.runInContext('MODELS', ext)[provider]}`;
  const rows = new Map(set.map((b) => [b.id, { id: b.id, out: '', error: 'no reply', attempts: 0 }]));
  const t0 = Date.now();
  process.stdout.write(`${name} `);
  for (const batch of batches(set)) {
    let todo = batch;
    for (let attempt = 1; attempt <= 2 && todo.length; attempt++) { // retry once, like the extension
      let got;
      try {
        got = new Map((await ext.translate(todo.map(({ id, text }) => ({ id, text })))).map((x) => [String(x.id), x.text]));
      } catch (e) {
        console.warn(`\n  ${name}: ${String(e.message).slice(0, 160)}`);
        // Keep the API's reason in the results: "no reply" alone can't tell a rate limit from a bad request.
        for (const { id } of todo) rows.set(id, { id, out: '', error: `api: ${String(e.message).slice(0, 160)}`, attempts: attempt });
        continue; // the extension retries a failed batch too
      }
      todo = todo.filter(({ id, text }) => {
        const out = HL.normalize(String(got.get(String(id)) ?? ''));
        const error = HL.validate(text, out);
        rows.set(id, { id, out, error, attempts: attempt });
        return error;
      });
    }
    process.stdout.write('.');
  }
  return { name, seconds: (Date.now() - t0) / 1000, rows: [...rows.values()] };
}

async function judge(set, cand) {
  if (NO_JUDGE) return;
  const english = new Map(set.map((b) => [b.id, b.text]));
  const ok = cand.rows.filter((r) => !r.error);
  for (let i = 0; i < ok.length; i += 20) {
    const items = ok.slice(i, i + 20).map((r) => ({ id: r.id, english: english.get(r.id), hinglish: r.out }));
    // Free-tier Flash has a low per-minute limit and frequent overloads: back off up to ~4 minutes.
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const data = await ext.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${JUDGE_MODEL}:generateContent`,
          { 'x-goog-api-key': KEYS.gemini },
          {
            systemInstruction: { parts: [{ text: JUDGE }] },
            contents: [{ role: 'user', parts: [{ text: JSON.stringify({ items }) }] }],
            generationConfig: { temperature: 0, responseMimeType: 'application/json' },
          },
        );
        // Gemma puts its reasoning in earlier parts and may wrap the JSON in prose: keep the {...}.
        const text = data.candidates[0].content.parts.filter((p) => !p.thought).map((p) => p.text).join('');
        for (const s of JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)).items) {
          const r = ok.find((x) => String(x.id) === String(s.id));
          if (r) r.judge = { meaning: s.meaning, natural: s.natural, urban: s.urban, note: s.note };
        }
        break;
      } catch (e) {
        console.warn(`\n  judge (try ${attempt}): ${String(e.message).split('\n').join(' ').slice(0, 120)}`);
        await new Promise((r) => setTimeout(r, attempt * 20000));
      }
    }
    process.stdout.write('j');
    await new Promise((r) => setTimeout(r, 12000)); // stay under the per-minute limit
  }
  console.log();
}

const avg = (xs) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : null);

function summarize(set, c) {
  const passed = c.rows.filter((r) => !r.error);
  const judged = passed.filter((r) => r.judge);
  const fails = {};
  for (const r of c.rows) if (r.error) fails[r.error.replace(/:.*/, '')] = (fails[r.error.replace(/:.*/, '')] || 0) + 1;
  const tagPass = (tag) => {
    const ids = new Set(set.filter((b) => b.tags.includes(tag)).map((b) => b.id));
    return `${passed.filter((r) => ids.has(r.id)).length}/${ids.size}`;
  };
  return {
    model: c.name,
    seconds: c.seconds,
    passedChecks: `${passed.length}/${c.rows.length}`,
    neededRetry: passed.filter((r) => r.attempts > 1).length,
    failReasons: fails,
    passByTag: Object.fromEntries(['link', 'code', 'format', 'long'].map((t) => [t, tagPass(t)])),
    judged: judged.length,
    ...Object.fromEntries(DIMS.map((d) => [d, avg(judged.map((r) => r.judge[d]))])),
    worst: judged
      .sort((a, b) => DIMS.reduce((s, d) => s + a.judge[d] - b.judge[d], 0))
      .slice(0, 3)
      .map((r) => `#${r.id} ${r.judge.note}`),
  };
}

// 20 rows for you to score by hand (judge scores hidden), spread across candidates and the test set.
function handSheet(set, cands, file) {
  const english = new Map(set.map((b) => [b.id, b.text]));
  const per = Math.ceil(20 / cands.length);
  const clean = (s) => s.replace(/[\t\r\n]+/g, ' ');
  const lines = [['id', 'model', 'english', 'hinglish', 'your_meaning', 'your_natural', 'your_urban'].join('\t')];
  for (const c of cands) {
    const judged = c.rows.filter((r) => r.judge);
    const step = Math.max(1, Math.floor(judged.length / per));
    for (let i = 0; i < judged.length && i / step < per; i += step) {
      const r = judged[i];
      lines.push([r.id, c.name, clean(english.get(r.id)), clean(r.out), '', '', ''].join('\t'));
    }
  }
  fs.writeFileSync(file, lines.slice(0, 21).join('\n') + '\n');
}

function agree(tsv) {
  const res = JSON.parse(fs.readFileSync(tsv.replace(/-hand-scores\.tsv$/, '.json'), 'utf8'));
  const rows = fs.readFileSync(tsv, 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
  for (const [i, d] of DIMS.entries()) {
    const diffs = [];
    for (const r of rows) {
      const you = Number(r[4 + i]);
      const j = res.candidates.find((c) => c.name === r[1])?.rows.find((x) => String(x.id) === r[0])?.judge?.[d];
      if (you && j) diffs.push(Math.abs(you - j));
    }
    const within1 = diffs.filter((x) => x <= 1).length;
    console.log(`${d.padEnd(8)} scored ${diffs.length}  avg gap ${avg(diffs)}  within 1 point: ${within1}/${diffs.length}`);
  }
  console.log('Trust the judge if most rows are within 1 point (aim for 16/20 or more on each line).');
}

(async () => {
  if (args[0] === '--agree') return agree(args[1]);
  // --rejudge: score an earlier run's translations again (e.g. after the judge's daily quota resets).
  const old = args[0] === '--rejudge' && JSON.parse(fs.readFileSync(args[1], 'utf8'));
  const specs = old ? [] : args;
  if (!old && !specs.length) throw new Error('usage: node eval/eval.js gemini groq [provider:model ...]');
  if (!KEYS.gemini && !NO_JUDGE) throw new Error('the judge needs GEMINI_KEY (or pass --no-judge)');
  const set = JSON.parse(fs.readFileSync(path.join(__dirname, 'testset.json'), 'utf8'));
  const cands = old ? old.candidates : [];
  for (const c of cands) {
    process.stdout.write(`${c.name} `);
    c.rows.forEach((r) => delete r.judge);
    await judge(set, c);
  }
  for (const spec of specs) {
    const c = await runCandidate(spec, set);
    await judge(set, c);
    cands.push(c);
  }
  const summaries = cands.map((c) => summarize(set, c));
  fs.mkdirSync(RESULTS, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const file = path.join(RESULTS, `${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify({ promptVersion: HL.VERSION, judgeModel: JUDGE_MODEL, summaries, candidates: cands }, null, 1));
  if (!NO_JUDGE) handSheet(set, cands, file.replace(/\.json$/, '-hand-scores.tsv'));
  console.log(JSON.stringify(summaries, null, 2));
  console.log(`\nSaved ${path.relative(ROOT, file)} and a 20-row hand-score sheet next to it.`);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
