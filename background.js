// lib.js gives HL.VERSION for cache keys. Firefox loads it from manifest "scripts" instead.
if (typeof importScripts === 'function') importScripts('lib.js');

// The style guide (Q2) lives here: it is the prompt.
const SYSTEM = `You translate web text (usually English, sometimes another language) into Roman-script Hinglish.
Rules:
- Roman (Latin) script only. Never use Devanagari.
- Keep in English any word an urban Indian speaker would normally say in English, plus all technical terms, names of people and products, numbers, prices, dates, URLs and emails. Copy those exactly.
- Neutral, polite tone: use "aap", never "tum" or "tu".
- Everyday spoken Hindi, never formal or textbook Hindi: "milna" not "prapt karna", "zyada" not "adhik", "dikhata" not "darshata", "per minute" not "prati minute", "set" or "fixed" not "nirdharit", "instructions" not "nirdesh", "example" not "misal".
- Spellings: hai, hain, nahi, mein, kya, aur, ke liye, karein.
- The text contains markers like <0>...</0> and <1/>. Keep every marker exactly once, around the words with the same meaning. Never add, drop, renumber or translate markers.
- Translate the meaning, not word by word. Add no explanations.
Input: JSON {"items":[{"id":..,"text":..}]}. Output: JSON {"items":[{"id":..,"text":..}]} with the same ids.`;

// Options page "mix" setting: one extra prompt rule.
const MIX = {
  english: '- Lean English: keep most nouns, verbs and phrases in English; use Hindi mainly for grammar words (hai, ka, ke liye, aur, ko).',
  balanced: '',
  hindi: '- Lean Hindi: use an everyday Hindi word wherever a common one exists; keep English only for technical terms, names and words with no everyday Hindi equivalent.',
};

const DEFAULTS = { provider: 'gemini', key: '', model: '', mix: 'balanced', glossary: '', sites: [] };
// Free-tier model names change often: override them on the options page.
const MODELS = { gemini: 'gemini-3.5-flash-lite', groq: 'qwen/qwen3.8-27b' };

// Personal word list, one per line: "word" stays English, "from=to" fixes a spelling in every reply.
function parseGlossary(text = '') {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.split('=').map((s) => s.trim()));
  return { keep: lines.filter((l) => l.length === 1).map(([w]) => w), swaps: lines.filter((l) => l.length === 2 && l[0]) };
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const swap = (text, swaps) => swaps.reduce((t, [from, to]) => t.replace(new RegExp(`\\b${escape(from)}\\b`, 'gi'), to), text);

function systemPrompt(cfg) {
  const { keep } = parseGlossary(cfg.glossary);
  return [SYSTEM, MIX[cfg.mix], keep.length && `- Always keep these words exactly as written: ${keep.join(', ')}.`]
    .filter(Boolean).join('\n');
}

const fail = (message, status) => Object.assign(new Error(message), { status });

// Content scripts never read storage: a compromised page renderer can't reach the API key.
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });

async function inject(tabId, mode) {
  try {
    if (mode) await chrome.scripting.executeScript({ target: { tabId }, func: (m) => (globalThis.__hlMode = m), args: [mode] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['lib.js', 'content.js'] });
  } catch (e) {
    console.error(e); // e.g. chrome:// pages or the Web Store, where extensions can't run
    chrome.action.setBadgeText({ tabId, text: '!' });
    chrome.action.setTitle({ tabId, title: `Hinglish Reader can't run on this page (${e.message})` });
  }
}

async function needsKey() {
  const { provider, key } = await chrome.storage.local.get(DEFAULTS);
  if (provider === 'nano' || key) return false;
  chrome.runtime.openOptionsPage();
  return true;
}

// Toolbar click and the keyboard shortcut (manifest "commands") both land here.
chrome.action.onClicked.addListener(async (tab) => {
  if (!(await needsKey())) inject(tab.id);
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'selection', title: 'Translate selection to Hinglish', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'site-on', title: 'Always translate this site', contexts: ['action'] });
    chrome.contextMenus.create({ id: 'site-off', title: 'Stop auto-translating this site', contexts: ['action'] });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'selection') {
    if (!(await needsKey())) inject(tab.id, 'selection');
    return;
  }
  let site;
  try {
    site = `${new URL(tab.url).origin}/*`;
  } catch {
    return;
  }
  // permissions.request must be the first await: it only works during the user's click.
  if (info.menuItemId === 'site-on' && !(await chrome.permissions.request({ origins: [site] }))) return;
  const { sites } = await chrome.storage.local.get(DEFAULTS);
  const next = info.menuItemId === 'site-on' ? [...new Set([...sites, site])] : sites.filter((s) => s !== site);
  if (info.menuItemId === 'site-off') await chrome.permissions.remove({ origins: [site] });
  await chrome.storage.local.set({ sites: next });
  await chrome.scripting.unregisterContentScripts({ ids: ['auto'] }).catch(() => {});
  if (next.length) {
    await chrome.scripting.registerContentScripts([{ id: 'auto', matches: next, js: ['lib.js', 'content.js'], runAt: 'document_idle' }]);
  }
  chrome.action.setTitle({ tabId: tab.id, title: `Hinglish Reader: auto-translate ${info.menuItemId === 'site-on' ? 'on' : 'off'} for this site` });
  if (info.menuItemId === 'site-on') inject(tab.id);
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'status') {
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: msg.text });
    // The toolbar tooltip says why it stopped; any other status puts the normal one back.
    chrome.action.setTitle({ tabId: sender.tab.id, title: msg.title || chrome.runtime.getManifest().action.default_title });
    return;
  }
  if (msg.type === 'cache-get' || msg.type === 'cache-set') {
    cache(msg).then(reply);
    return true;
  }
  const items = msg.type === 'test' ? [{ id: 0, text: 'Click <0>here</0> to see your order history.' }] : msg.items;
  if (!items) return;
  translate(items).then(
    (out) => reply({ items: out }),
    // A 4xx left after post()'s retries (bad key, unknown model, quota used up) fails every batch.
    (e) => reply({ error: String(e.message || e), fatal: e.status >= 400 && e.status < 500 }),
  );
  return true; // reply is async
});

// Only translations that passed the checks are stored. The key changes with anything that changes the output.
// Old keys are never evicted; "unlimitedStorage" lifts the 10 MB cap.
async function cache({ type, texts, entries }) {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  const k = (t) => `hl:${HL.VERSION}:${cfg.provider}:${cfg.model}:${cfg.mix}:${cfg.glossary}:${t}`;
  if (type === 'cache-set') return chrome.storage.local.set(Object.fromEntries(Object.entries(entries).map(([t, o]) => [k(t), o])));
  const got = await chrome.storage.local.get(texts.map(k));
  return Object.fromEntries(texts.filter((t) => k(t) in got).map((t) => [t, got[k(t)]]));
}

async function translate(items) {
  const cfg = await chrome.storage.local.get(DEFAULTS);
  const { provider, key, model } = cfg;
  if (provider !== 'nano' && !key) throw fail('No API key: add one in the extension options', 401);
  const m = model || MODELS[provider];
  const system = systemPrompt(cfg);
  const input = JSON.stringify({ items });
  const call = {
    nano: () => nano(system, input),
    groq: async () => {
      const data = await post('https://api.groq.com/openai/v1/chat/completions', { authorization: `Bearer ${key}` }, {
        model: m,
        temperature: 0.2,
        // Without a cap Groq reserves the model's full output length and rejects the request (429 "Request
        // too large") on free tiers. A 3000-char batch needs far less; raise this if batches get bigger.
        max_completion_tokens: 4000,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, { role: 'user', content: input }],
      });
      return data.choices[0].message.content;
    },
    gemini: async () => {
      const data = await post(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { 'x-goog-api-key': key }, {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: input }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
          // A schema makes Gemini emit valid JSON; without it long batches sometimes came back broken.
          responseSchema: {
            type: 'OBJECT',
            properties: {
              items: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: { id: { type: 'INTEGER' }, text: { type: 'STRING' } },
                  required: ['id', 'text'],
                },
              },
            },
            required: ['items'],
          },
        },
      });
      return data.candidates[0].content.parts[0].text;
    },
  }[provider];
  // Models sometimes return broken JSON on long batches: ask once more before giving up.
  let out;
  try {
    out = JSON.parse(await call()).items;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    out = JSON.parse(await call()).items;
  }
  const { swaps } = parseGlossary(cfg.glossary);
  return out.map((x) => ({ ...x, text: swap(String(x.text ?? ''), swaps) }));
}

// Chrome's built-in Gemini Nano (Prompt API): no key, nothing leaves the device.
// ponytail: untested against the eval; a small on-device model may do worse at Hinglish.
async function nano(system, input) {
  if (typeof LanguageModel === 'undefined' || (await LanguageModel.availability()) === 'unavailable') {
    throw fail('Chrome built-in AI (Gemini Nano) is not available in this browser', 400);
  }
  const session = await LanguageModel.create({ initialPrompts: [{ role: 'system', content: system }] });
  try {
    return await session.prompt(input, {
      responseConstraint: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: { type: 'object', properties: { id: { type: 'integer' }, text: { type: 'string' } }, required: ['id', 'text'] },
          },
        },
        required: ['items'],
      },
    });
  } finally {
    session.destroy();
  }
}

// Free tiers rate-limit (429) and overload (503): wait and retry.
async function post(url, headers, body, tries = 3) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (res.ok) return res.json();
  const text = await res.text();
  let err;
  try { err = JSON.parse(text).error; } catch {}
  if ([429, 503].includes(res.status) && tries > 1) {
    // Groq sends the wait in a header, Gemini in the body ("retryDelay": "31s").
    const wait = Number(res.headers.get('retry-after')) || parseFloat(text.match(/"retryDelay":\s*"([\d.]+)s"/)?.[1]) || 5;
    if (wait <= 60) { // longer means a daily quota: retrying now can't work
      await new Promise((r) => setTimeout(r, wait * 1000));
      return post(url, headers, body, tries - 1);
    }
  }
  // Groq answers its own broken JSON with a 400 instead of returning it: retry it like broken JSON.
  if (err?.code === 'json_validate_failed') throw new SyntaxError(err.message);
  // Both APIs put a readable reason in error.message; it ends up in the toolbar tooltip.
  throw fail(`${res.status} ${(err?.message || text).slice(0, 200)}`, res.status);
}
