// Injected on click (or by an "always translate" site). First click translates, the next restores the original.
// A click while translating stops it. Alt-click a translated paragraph to flip just that one.
(async () => {
  const S = (globalThis.__hl ??= { orig: new Map(), attrs: new Map(), failed: new Set(), on: false, busy: false });
  const mode = globalThis.__hlMode; // 'selection' from the right-click menu
  delete globalThis.__hlMode;
  const status = (text, title) => chrome.runtime.sendMessage({ type: 'status', text, title });

  // Q4: never translated. Kept in place as <n/> markers.
  const SKIP = 'code,pre,kbd,samp,script,style,noscript,svg,math,textarea,input,select,'
    + '[contenteditable]:not([contenteditable="false"]),[translate="no"],.notranslate';
  const ATTRS = ['placeholder', 'title', 'alt', 'aria-label'];

  // ponytail: getComputedStyle per element, uncached; add a WeakMap if big pages feel slow.
  const display = (el) => el.ownerDocument.defaultView.getComputedStyle(el).display;
  const hasOwnText = (el) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && /\p{L}/u.test(n.data));
  function isInline(el) {
    const d = display(el);
    if (d === 'inline' || d === 'contents') return true;
    // An inline-block button or badge mid-sentence belongs to the sentence; a row of them (a nav bar) doesn't.
    return d.startsWith('inline') && !!el.parentElement && hasOwnText(el.parentElement);
  }

  // The page, open shadow roots (web components) and same-origin iframes.
  // ponytail: cross-origin iframes need their own injection with host permissions; skipped.
  function roots(root = document.body, out = []) {
    if (!root) return out;
    out.push(root);
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) roots(el.shadowRoot, out);
      if (el.tagName === 'IFRAME') try { roots(el.contentDocument?.body, out); } catch {}
    }
    return out;
  }

  // Block = nearest ancestor that isn't inline (Q3 follow-up).
  function collectBlocks(root) {
    const blocks = new Set();
    const walker = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let t; (t = walker.nextNode()); ) {
      const p = t.parentElement;
      if (!t.data.trim() || !p || p.closest(SKIP) || !p.checkVisibility()) continue;
      let b = p;
      while (b !== root && b.parentElement && isInline(b)) b = b.parentElement;
      blocks.add(b);
    }
    return [...blocks];
  }

  // Block -> 'Click <0>here</0> to <1>reset</1>.' plus every text node and which marker owns it.
  function serialize(block) {
    const nodes = [];
    let next = 0;
    const walk = (el, owner) => {
      let s = '';
      for (const c of el.childNodes) {
        if (c.nodeType === Node.TEXT_NODE) {
          s += c.data;
          nodes.push({ node: c, owner });
        } else if (c.nodeType !== Node.ELEMENT_NODE || !c.checkVisibility()) {
          continue;
        } else if (c.matches(SKIP) || !c.textContent.trim()) {
          s += `<${next++}/>`; // code, images, <br>: stay exactly where they are
        } else if (isInline(c)) {
          const id = String(next++);
          s += `<${id}>${walk(c, id)}</${id}>`;
        } // else: nested block, translated as its own block
      }
      return s;
    };
    const text = walk(block, 'root');
    return { el: block, text, nodes, apply: (out) => applyBlock(block, nodes, out) };
  }

  // Q5: only change text inside existing nodes, never move elements (keeps React pages alive).
  // Translated text goes to the text nodes of the same marker, in original order.
  function applyBlock(block, nodes, out) {
    const set = (node, text) => {
      if (!S.orig.has(node)) S.orig.set(node, { orig: node.data, block });
      node.data = S.orig.get(node).ours = text;
    };
    const segs = Map.groupBy(HL.parseSegments(out), (s) => s.owner);
    for (const [owner, list] of Map.groupBy(nodes, (n) => n.owner)) {
      const texts = (segs.get(owner) || []).map((s) => s.text);
      segs.delete(owner);
      list.forEach(({ node }, i) => set(node, i < list.length - 1 ? texts[i] ?? '' : texts.slice(i).join('')));
    }
    // Text the model placed where the original had no text node: keep it rather than lose meaning.
    const extra = [...segs.values()].flat().map((s) => s.text).join('');
    if (extra.trim()) {
      const last = nodes.at(-1).node;
      set(last, last.data + extra);
    }
  }

  // Placeholders, tooltips, image descriptions and screen-reader labels.
  function collectAttrs(root) {
    const out = [];
    for (const el of root.querySelectorAll(ATTRS.map((a) => `[${a}]`).join())) {
      if (el.closest('[translate="no"],.notranslate,code,pre,kbd,samp,script,style')) continue;
      for (const name of ATTRS) {
        const text = el.getAttribute(name);
        if (!text?.trim() || S.attrs.get(el)?.has(name)) continue;
        out.push({ el, text, apply: (o) => {
          if (!S.attrs.has(el)) S.attrs.set(el, new Map());
          S.attrs.get(el).set(name, { orig: text, ours: o });
          el.setAttribute(name, o);
        } });
      }
    }
    return out;
  }

  function undo() {
    // Text the page itself changed since (a React re-render) stays as the page set it.
    for (const [node, r] of S.orig) if (node.data === r.ours) node.data = r.orig;
    for (const [el, m] of S.attrs) for (const [name, r] of m) if (el.getAttribute(name) === r.ours) el.setAttribute(name, r.orig);
    S.orig.clear();
    S.attrs.clear();
    S.observer?.disconnect();
    S.observer = null;
    clearTimeout(S.timer);
    S.on = false;
    status('');
  }

  // Alt-click: flip one paragraph between Hinglish and the original.
  function onAltClick(e) {
    if (!S.on || !e.altKey) return;
    for (let el = e.composedPath()[0]; el; el = el.parentElement || el.host) {
      const nodes = [...S.orig].filter(([, r]) => r.block === el);
      if (!nodes.length) continue;
      const showOrig = nodes.some(([n, r]) => n.data === r.ours);
      for (const [n, r] of nodes) n.data = showOrig ? r.orig : r.ours;
      e.preventDefault(); // Alt-click on a link would download it
      e.stopPropagation();
      return;
    }
  }

  // While on, text added later (infinite scroll, single-page app navigation, opened accordions) is translated too.
  // ponytail: rescans the whole page once changes settle (cheap: only new text goes to the API);
  // changes inside shadow roots aren't seen.
  function watch() {
    if (S.observer) return;
    const tick = () => (S.busy ? (S.timer = setTimeout(tick, 1000)) : S.on && S.observer && run({ auto: true }));
    S.observer = new MutationObserver(() => {
      clearTimeout(S.timer);
      S.timer = setTimeout(tick, 1000);
    });
    S.observer.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden', 'class', 'style', 'aria-expanded'],
    });
  }

  async function run({ auto = false, selection = false } = {}) {
    S.busy = true;
    S.cancel = S.undoAfter = false;
    if (!auto) status('…');
    let items = [];
    try {
      let units = roots().flatMap((r) => [
        // A block holding text we already changed was done earlier: skip it, don't re-translate Hinglish.
        ...collectBlocks(r).map(serialize).filter((b) => !b.nodes.some((n) => S.orig.has(n.node))),
        ...collectAttrs(r),
      ]).filter((u) => /[a-z]/i.test(HL.strip(u.text)) && !/[ऀ-ॿ]/.test(u.text)); // skip Hindi text
      if (selection) {
        const sel = getSelection();
        units = units.filter((u) => sel.containsNode(u.el, true));
      }
      // What's on screen first: the reader starts there.
      for (const u of units) {
        const r = u.el.getBoundingClientRect();
        u.away = r.bottom < 0 || r.top > innerHeight;
      }
      units.sort((a, b) => a.away - b.away);
      items = units.map((u, id) => ({ id, text: u.text }));

      const cached = items.length ? await chrome.runtime.sendMessage({ type: 'cache-get', texts: items.map((it) => it.text) }) : {};
      let hits = 0;
      const misses = items.filter(({ id, text }) => {
        const hit = cached[text];
        if (hit) units[id].apply(hit), hits++;
        return !hit && !S.failed.has(text); // failures: retried after a reload, not on every click
      });
      if (auto && misses.length) status('…');

      let done = hits, fatal = '', seen = items.length - misses.length;
      const queue = [...HL.batches(misses)];
      const worker = async () => {
        for (let batch; !fatal && !S.cancel && (batch = queue.shift()); ) {
          const fresh = {};
          let todo = batch, apiError = false;
          for (let attempt = 0; attempt < 2 && todo.length && !fatal; attempt++) { // Q3: retry once
            const res = await chrome.runtime.sendMessage({ type: 'translate', items: todo });
            // One bad batch (overload, broken JSON) must not stop the rest of the page,
            // but a bad key, unknown model or used-up quota fails every batch: stop asking.
            if ((apiError = !!res.error)) {
              console.warn('[Hinglish]', res.error);
              if (res.fatal) fatal = res.error;
              continue;
            }
            const got = new Map(res.items.map((x) => [String(x.id), x.text]));
            todo = todo.filter(({ id, text }) => {
              const out = HL.normalize(String(got.get(String(id)) ?? ''));
              const err = HL.validate(text, out);
              if (err) return console.warn('[Hinglish]', err, { text, out }), true;
              units[id].apply(out);
              fresh[text] = out;
              done++;
              return false;
            });
          }
          // Left in English. API errors: retried on the next click.
          if (!apiError) todo.forEach(({ text }) => S.failed.add(text));
          if (Object.keys(fresh).length) await chrome.runtime.sendMessage({ type: 'cache-set', entries: fresh });
          seen += batch.length;
          if (queue.length && !fatal && !S.cancel) status(`${Math.floor((seen / items.length) * 100)}%`); // badge fits "99%"
        }
      };
      // Two batches in flight roughly halves the wait on long pages; post() backs off if a free tier objects.
      await Promise.all([worker(), worker()]);

      console.info(`[Hinglish] ${done}/${items.length} translated, ${hits} from cache`);
      if (auto && !misses.length) return;
      // Nothing to translate is not an error.
      status(
        fatal || (misses.length && !done && !S.cancel) ? '!' : '✓',
        fatal ? `Hinglish Reader stopped: ${fatal}` : S.cancel ? 'Hinglish Reader: stopped early. Click to undo.' : '',
      );
    } catch (e) {
      console.error('[Hinglish]', e);
      status('!', `Hinglish Reader: ${e.message}`);
    } finally {
      S.on = S.orig.size > 0 || S.attrs.size > 0; // nothing changed: the next click translates again
      S.busy = false;
      if (S.undoAfter) undo();
      else if (S.on && !selection && !S.cancel) watch(); // stopped by the user: don't quietly carry on
    }
  }

  if (!S.listening) {
    S.listening = true;
    addEventListener('click', onAltClick, true);
  }

  if (S.busy) {
    if (mode === 'selection') return;
    S.cancel = true;
    S.undoAfter = S.on; // clicked during a background pass for new text: the user wants undo
    return;
  }
  if (S.on && mode !== 'selection') return undo();
  run({ selection: mode === 'selection' });
})();
