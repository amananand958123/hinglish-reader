// Pure logic shared by content.js and test.js. Wrapped so a second injection doesn't redeclare.
globalThis.HL ??= (() => {
  const MARK = /<(\/?)(\d+)(\/?)>/g;
  const PROTECT = /https?:\/\/\S*[^\s.,;:!?)]|www\.\S*[^\s.,;:!?)]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\d+(?:[.,]\d+)*/g;
  const strip = (s) => s.replace(MARK, '');

  // 'a <0>b</0>' -> [{text:'a ', owner:'root'}, {text:'b', owner:'0'}]; owner = innermost open marker.
  function parseSegments(s) {
    const segs = [], stack = [];
    let last = 0;
    const push = (text) => text && segs.push({ text, owner: stack.at(-1) ?? 'root' });
    for (const m of s.matchAll(MARK)) {
      push(s.slice(last, m.index));
      last = m.index + m[0].length;
      if (m[3]) continue; // <n/> keeps its element in place
      if (m[1]) stack.pop(); else stack.push(m[2]);
    }
    push(s.slice(last));
    return segs;
  }

  // null if the translation is safe to apply, otherwise the reason.
  function validate(src, out) {
    if (!strip(out).trim()) return 'empty';
    if (/[ऀ-ॿ]/.test(out)) return 'devanagari';
    // Model echoed the English back. Short labels may legitimately stay English, so only for 4+ words.
    const words = (s) => strip(s).toLowerCase().match(/[a-z]+/g) || [];
    if (words(src).length >= 4 && words(out).join(' ') === words(src).join(' ')) return 'untranslated';
    const tags = (s) => [...s.matchAll(MARK)].map((m) => m[0]).sort().join();
    if (tags(src) !== tags(out)) return 'markers changed';
    const stack = [];
    for (const [, close, id, self] of out.matchAll(MARK)) {
      if (self) continue;
      if (!close) stack.push(id);
      else if (stack.pop() !== id) return 'markers misnested';
    }
    const o = strip(out);
    for (const p of strip(src).match(PROTECT) || []) if (!o.includes(p)) return `changed: ${p}`;
    return null;
  }

  // Fixed spellings (Q2) and formal Hindi the prompt still lets through: fix rather than reject.
  // ponytail: word swaps only; "prapt karna" needs conjugation, so it's left to the prompt.
  const FIX = {
    nahin: 'nahi', nhi: 'nahi', adhik: 'zyada', darshata: 'dikhata', darshati: 'dikhati', darshate: 'dikhate',
    nirdharit: 'fixed', nirdesh: 'instructions', prati: 'per', misal: 'example',
  };
  const FIX_RE = new RegExp(`\\b(${Object.keys(FIX).join('|')})\\b`, 'gi');
  const normalize = (s) => s.replace(FIX_RE, (w) => {
    const to = FIX[w.toLowerCase()];
    return w[0] === w[0].toUpperCase() ? to[0].toUpperCase() + to.slice(1) : to;
  });

  // Splits work into API calls of at most maxChars (one item may exceed it alone).
  function* batches(items, maxChars = 3000) {
    let cur = [], size = 0;
    for (const it of items) {
      if (cur.length && size + it.text.length > maxChars) {
        yield cur;
        cur = [];
        size = 0;
      }
      cur.push(it);
      size += it.text.length;
    }
    if (cur.length) yield cur;
  }

  // Bump when the prompt in background.js changes, so old cached translations are ignored.
  const VERSION = 4;

  return { VERSION, strip, parseSegments, validate, normalize, batches };
})();
if (typeof module === 'object') module.exports = globalThis.HL;
