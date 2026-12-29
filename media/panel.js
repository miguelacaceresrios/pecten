(() => {
  const api = acquireVsCodeApi();
  const DEVICES = { movil: ['Móvil', 390, 844], tablet: ['Tablet', 820, 1180], pc: ['PC', 1440, 900] };
  const ICONS = {
    code: 'M6 4 2 8l4 4M10 4l4 4-4 4', back: 'M7 3 2.5 8 7 13M3 8h10.5', open: 'M9 2.5h4.5V7M13 3 7.5 8.5M7 3.5H2.5v10h10V9',
    reload: 'M13 8a5 5 0 1 1-1.5-3.6M13 2v3.2H9.8', close: 'M4 4l8 8M12 4l-8 8',
  };
  const PARALLEL = 4;
  // Abrir estas rutas tiene efectos, así que nunca se añaden solas.
  const RISKY = /(log|sign)-?_?(out|off)|salir|cerrar-?sesion|delete|eliminar|borrar|remove|unsubscribe/i;
  const ASSET = /\.(?!html?$|php$|aspx?$)[a-z0-9]{2,5}$/i;

  let origin = '', state = { device: 'pc', size: 420, sync: false, follow: true, dark: false, compare: false, added: [], hidden: [] };
  let focused = null, active = [], dynamic = [], loading = 0, grown = false, first = true;
  const cards = new Map(), queue = [], suggested = new Set();

  const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    n.append(...kids);
    return n;
  };
  const icon = (name, title, onclick) => {
    const b = el('button', { title, onclick });
    b.setAttribute('aria-label', title);
    b.innerHTML = `<svg viewBox="0 0 16 16"><path d="${ICONS[name]}"/></svg>`;
    return b;
  };
  const save = () => api.postMessage({ type: 'state', state });
  /** Convierte /blog/[slug], /Ver/{id:int} o /u/:id en una expresión que reconoce /blog/hola. */
  const pattern = p => new RegExp('^' + p.split('/').filter(Boolean).map(s => {
    if (/^\[\[\.\.\./.test(s)) return '(/.*)?';
    if (/^\[\.\.\.|^\{\*/.test(s)) return '/.+';
    if (/^(\{.*\?\}|:.*\?|\[\[.*\]\])$/.test(s)) return '(/[^/]+)?';
    return '/' + s.split(/(\[[^\]]*\]|\{[^}]*\}|^:.+)/).map((x, i) => i % 2 ? '[^/]+' : x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
  }).join('') + '/?$', 'i');
  const clean = p => { const s = '/' + p.trim().replace(/^https?:\/\/[^/]+/i, '').replace(/^\/+/, ''); return s; };

  // ---- barra
  const devices = Object.entries(DEVICES).map(([id, [label, w]]) => {
    const b = el('button', { textContent: label, title: `${w} px de ancho`, onclick: () => { state.device = id; save(); paint(); } });
    b.dataset.id = id;
    return b;
  });
  const size = el('input', { type: 'range', min: 160, max: 1200, step: 10, title: 'Tamaño de las páginas', oninput: () => { state.size = +size.value; paint(); }, onchange: save });
  const sizeLabel = el('label', {}, 'Tamaño', size);
  const sync = el('button', { textContent: 'Scroll junto', title: 'Al bajar en una página, bajan todas', onclick: () => { state.sync = !state.sync; save(); paint(); } });
  sync.dataset.key = 'sync';
  const toggle = (key, textContent, title, after) => {
    const b = el('button', { textContent, title, onclick: () => { state[key] = !state[key]; save(); paint(); after?.(); } });
    b.dataset.key = key;
    return b;
  };
  const toggles = [
    toggle('dark', 'Oscuro', 'Muestra las páginas con prefers-color-scheme: dark'), sync,
    toggle('follow', 'Seguir archivo', 'Va a la página del archivo que editas', () => follow()),
  ];
  const compare = toggle('compare', 'Comparar tamaños', 'Móvil, tablet y PC a la vez', () => extras());
  const input = el('input', { type: 'text', placeholder: 'Filtrar, o /ruta y Enter', oninput: () => filter(), onkeydown: e => {
    if (e.key === 'Escape') { input.value = ''; filter(); e.stopPropagation(); return; }
    if (e.key !== 'Enter' || !input.value.trim().startsWith('/')) return;
    const p = clean(input.value);
    if (/[[{]|\/:/.test(p)) { input.select(); return; }
    addByUser(p); input.value = ''; filter(); if (focused) focus(null);
    cards.get(p).root.scrollIntoView({ block: 'nearest' });
  } });
  const server = el('button', { title: 'Cambiar servidor', onclick: () => api.postMessage({ type: 'server' }) });
  const all = el('button', { textContent: 'Ver todas', title: 'Esc', hidden: true, onclick: () => focus(null) });
  const more = el('div', { className: 'more' });
  const none = el('div', { className: 'more', hidden: true });
  const main = el('main');
  document.getElementById('app').append(
    el('div', { className: 'bar' }, all, el('div', { className: 'group' }, ...devices), compare, sizeLabel, el('div', { className: 'group' }, ...toggles), input,
      el('div', { className: 'group push' }, server,
        el('button', { textContent: 'Recargar', onclick: () => refresh('reload') }),
        el('button', { textContent: 'Buscar rutas', title: 'Vuelve a leer el proyecto', onclick: () => api.postMessage({ type: 'rescan' }) }),
        el('button', { textContent: 'Ventana aparte', title: 'Para otro monitor', onclick: () => api.postMessage({ type: 'window' }) }))),
    more, none, main);

  // ---- páginas
  const visible = new IntersectionObserver(es => {
    for (const e of es) {
      const c = e.target.card;
      c.visible = e.isIntersecting;
      if (c.visible) wake(c);
    }
  }, { root: main, rootMargin: '300px' });
  const resized = new ResizeObserver(() => layout());
  resized.observe(main);

  function add(path, source) {
    if (cards.has(path)) { const c = cards.get(path); c.source = source; c.code.hidden = !source; return; }
    const c = { path, source, now: path, y: 0, extras: [], log: [], errors: 0, status: 200, visible: false, loaded: false, dirty: false, busy: false };
    c.name = el('button', { className: 'name', textContent: path, title: 'Ampliar', onclick: () => focus(focused === c ? null : c) });
    c.note = el('button', { className: 'note', title: 'Ver el detalle', hidden: true, onclick: () => { c.list.hidden = !c.list.hidden; } });
    c.list = el('div', { className: 'log', hidden: true });
    c.back = icon('back', `Volver a ${path}`, () => load(c));
    c.back.hidden = true;
    c.code = icon('code', 'Abrir el archivo', () => api.postMessage({ type: 'source', path: c.source }));
    c.code.hidden = !source;
    c.frame = el('iframe', { title: path });
    c.box = el('div', { className: 'box' }, c.frame);
    c.row = el('div', { className: 'row' }, c.box);
    c.root = el('section', { className: 'card' }, el('div', { className: 'head' }, c.name, c.note, el('div', { className: 'tools' },
      c.back, c.code, icon('reload', 'Recargar', () => load(c, c.now)),
      icon('open', 'Abrir en el navegador', () => api.postMessage({ type: 'browser', path: c.now })),
      icon('close', 'Quitar', () => remove(c)))), c.list, c.row);
    c.root.card = c;
    cards.set(path, c);
    main.querySelector('.empty')?.remove();
    main.append(c.root);
    c.frame.style.colorScheme = state.dark ? 'dark' : 'light';
    fit(c);
    visible.observe(c.root);
  }
  function addByUser(path) {
    state.hidden = state.hidden.filter(p => p !== path);
    if (!state.added.includes(path)) state.added.push(path);
    suggested.delete(path);
    add(path, sourceOf(path)); save(); paintMore(); mark();
  }
  const sourceOf = path => dynamic.find(d => d.source && d.re.test(path))?.path ?? false;
  function drop(c) {
    release(c); visible.unobserve(c.root); c.root.remove(); cards.delete(c.path);
    if (focused === c) focus(null);
  }
  function remove(c) {
    drop(c);
    state.added = state.added.filter(p => p !== c.path);
    if (!state.hidden.includes(c.path)) state.hidden.push(c.path);
    save(); paintMore();
  }

  // Carga pocas a la vez y solo lo que se ve: abrir 40 rutas no tumba el servidor.
  function wake(c) {
    if (c.loaded && !c.dirty) return;
    if (!queue.includes(c)) queue.push(c);
    pump();
  }
  function pump() {
    while (loading < PARALLEL && queue.length) {
      const c = queue.shift();
      if (!cards.has(c.path) || !c.visible) continue;
      load(c, c.now);
    }
  }
  function load(c, path = c.path) {
    c.loaded = true; c.dirty = false;
    if (!c.busy) { c.busy = true; loading++; }
    clearTimeout(c.timer);
    c.timer = setTimeout(() => release(c), 8000);
    c.restore = path === c.now ? c.y : 0;
    c.frame.src = origin + path;
    for (const x of c.extras) x.frame.src = origin + path;
  }
  function release(c) {
    if (!c.busy) return;
    c.busy = false; loading--; clearTimeout(c.timer); pump();
  }
  function refresh(type) {
    for (const c of cards.values()) {
      if (!c.loaded) continue;
      if (type === 'css') tell(c, { type: 'css' });
      else { c.dirty = true; if (c.visible) wake(c); }
    }
  }
  const frames = c => [c.frame, ...c.extras.map(x => x.frame)];
  const say = (frame, m) => frame.contentWindow?.postMessage({ pecten: 1, ...m }, origin);
  const tell = (c, m) => frames(c).forEach(f => say(f, m));

  // Los otros dos tamaños de la página ampliada; solo existen mientras se comparan.
  function extras() {
    for (const c of cards.values()) { c.extras.forEach(x => x.box.remove()); c.extras = []; }
    const c = focused;
    if (c && state.compare) for (const id of Object.keys(DEVICES).filter(d => d !== state.device)) {
      const frame = el('iframe', { title: `${c.path} en ${DEVICES[id][0]}` }), box = el('div', { className: 'box' }, frame);
      frame.style.colorScheme = state.dark ? 'dark' : 'light';
      c.row.append(box);
      c.extras.push({ id, frame, box });
      frame.src = origin + c.now;
    }
    layout();
  }

  // ---- pintado
  function fit(c) {
    const place = (box, frame, id, k) => {
      const [, w, h] = DEVICES[id];
      Object.assign(box.style, { width: `${w * k}px`, height: `${h * k}px`, order: Object.keys(DEVICES).indexOf(id) });
      Object.assign(frame.style, { width: `${w}px`, height: `${h}px`, transform: `scale(${k})` });
    };
    if (c.extras.length) {
      const all = Object.values(DEVICES), room = main.clientHeight - c.row.offsetTop + main.offsetTop - 14;
      const k = Math.min(1, (c.root.clientWidth - 24) / all.reduce((s, d) => s + d[1], 0), room / Math.max(...all.map(d => d[2])));
      if (k > 0) { place(c.box, c.frame, state.device, k); for (const x of c.extras) place(x.box, x.frame, x.id, k); }
      return;
    }
    const [, w, h] = DEVICES[state.device];
    const style = getComputedStyle(main);
    let width = c.root.clientWidth;
    if (focused === c) width = Math.min(width, w, (main.clientHeight - parseFloat(style.paddingTop) * 2 - 30) * w / h);
    if (width <= 0) return;
    place(c.box, c.frame, state.device, width / w);
  }
  const layout = () => cards.forEach(fit);
  function paint() {
    const comparing = !!focused && state.compare;
    for (const b of devices) { b.setAttribute('aria-pressed', String(b.dataset.id === state.device)); b.disabled = comparing; }
    for (const b of [...toggles, compare]) b.setAttribute('aria-pressed', String(state[b.dataset.key]));
    compare.hidden = !focused;
    sizeLabel.hidden = !!focused;
    for (const c of cards.values()) for (const f of frames(c)) f.style.colorScheme = state.dark ? 'dark' : 'light';
    size.value = state.size;
    main.style.setProperty('--size', `${state.size}px`);
    layout();
  }
  function describe(c) {
    c.name.textContent = c.now;
    c.back.hidden = c.now === c.path;
    const parts = [];
    if (c.status >= 400) parts.push(c.status === 502 ? 'sin servidor' : `error ${c.status}`);
    if (c.errors) parts.push(c.errors === 1 ? '1 error de consola' : `${c.errors} errores de consola`);
    c.note.textContent = parts.join(', ');
    c.note.hidden = !parts.length;
    c.note.disabled = !c.log.length;
    c.list.replaceChildren(...c.log.map(t => el('div', { textContent: t })));
    if (!c.log.length) c.list.hidden = true;
    c.root.classList.toggle('bad', c.status >= 400);
  }
  function paintMore() {
    more.replaceChildren();
    if (suggested.size) {
      const list = [...suggested];
      more.append(el('button', { textContent: `Añadir ${list.length} ${list.length === 1 ? 'página enlazada' : 'páginas enlazadas'}`, title: list.join('\n'), onclick: () => list.forEach(addByUser) }));
    }
    if (state.hidden.length) more.append(el('button', { textContent: `Mostrar ${state.hidden.length} ${state.hidden.length === 1 ? 'quitada' : 'quitadas'}`, title: state.hidden.join('\n'), onclick: () => {
      state.hidden = []; save(); api.postMessage({ type: 'rescan' });
    } }));
    const pending = dynamic.filter(d => ![...cards.keys()].some(p => d.re.test(p))).map(d => d.path);
    if (pending.length) more.append('Necesitan un valor:', ...pending.map(p => el('button', { textContent: p, onclick: () => {
      input.value = p; input.focus();
      const m = p.match(/\[[^\]]*\]+|\{[^}]*\}|:[^/]+/);
      input.setSelectionRange(m.index, m.index + m[0].length);
    } })));
  }
  function focus(c) {
    focused?.root.classList.remove('on');
    focused = c;
    c?.root.classList.add('on');
    main.classList.toggle('focus', !!c);
    all.hidden = !c;
    input.hidden = !!c;
    extras(); paint();
    if (!c) return;
    c.visible = true; wake(c);
  }
  addEventListener('keydown', e => {
    if (e.key === 'Escape') focus(null);
    if (!focused || e.target.matches?.('input') || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    const list = [...cards.values()], i = list.indexOf(focused) + (e.key === 'ArrowRight' ? 1 : -1);
    focus(list[(i + list.length) % list.length]);
  });

  function filter() {
    const text = input.value.trim().toLowerCase(), skip = /[[{]|\/:/.test(text);
    let shown = 0;
    for (const c of cards.values()) { const ok = !text || skip || c.path.toLowerCase().includes(text); c.root.hidden = !ok; if (ok) shown++; }
    none.hidden = shown > 0 || !text;
    none.textContent = text.startsWith('/') ? `Enter para añadir ${clean(input.value)}` : 'Ninguna ruta coincide.';
    layout();
  }

  // ---- archivo en edición
  function mark() {
    const res = active.map(pattern);
    const hits = [...cards.values()].filter(c => active.includes(c.path) || res.some(r => r.test(c.path)));
    for (const c of cards.values()) c.root.classList.toggle('current', hits.includes(c));
    return hits;
  }
  function follow() {
    const hits = mark();
    if (!state.follow || !hits.length) return;
    if (focused) { if (!hits.includes(focused)) focus(hits[0]); }
    else hits[0].root.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // ---- mensajes
  const same = p => p.length > 1 ? p.replace(/\/$/, '') : p;
  function onLinks(links) {
    const known = new Set([...cards.keys(), ...state.hidden].map(same));
    for (const l of links) {
      const p = same(l);
      if (known.has(p) || ASSET.test(p) || RISKY.test(p)) continue;
      suggested.add(l); known.add(p);
    }
    // Sin rutas en el código, los enlaces de la portada son la mejor pista.
    if (cards.size === 1 && !grown && suggested.size) {
      grown = true;
      for (const p of [...suggested].slice(0, 11)) { suggested.delete(p); add(p); }
    }
    paintMore();
  }

  addEventListener('message', e => {
    const m = e.data;
    if (m?.pecten) {
      const c = [...cards.values()].find(c => frames(c).some(f => f.contentWindow === e.source));
      if (!c || e.origin !== origin) return;
      if (m.type === 'scroll' && m.own && c.extras.length)
        for (const f of frames(c)) if (f.contentWindow !== e.source) say(f, { type: 'scroll', ratio: m.ratio });
      if (c.frame.contentWindow !== e.source) return;
      if ((m.type === 'start' || m.type === 'route') && m.path !== c.now) for (const x of c.extras) x.frame.src = origin + m.path;
      if (m.type === 'start') { c.now = m.path; c.status = m.status; c.errors = 0; c.log = []; c.y = 0; describe(c); }
      if (m.type === 'load') { release(c); if (c.restore) say(c.frame, { type: 'restore', y: c.restore }); c.restore = 0; }
      if (m.type === 'route') { c.now = m.path; describe(c); }
      if (m.type === 'error') { c.errors = m.count; if (c.log.length < 50) c.log.push(m.message); describe(c); }
      if (m.type === 'links') onLinks(m.links);
      if (m.type === 'scroll') c.y = m.y;
      if (m.type === 'scroll' && m.own && state.sync && !focused) for (const o of cards.values()) if (o !== c && o.loaded) tell(o, { type: 'scroll', ratio: m.ratio });
      return;
    }
    // Una página incrustada no puede hacerse pasar por la extensión.
    if (/^https?:/.test(e.origin)) return;
    if (m?.type === 'init') {
      origin = m.origin;
      if (first) { state = { ...state, ...m.state }; if (!DEVICES[state.device]) state.device = 'pc'; first = false; }
      server.textContent = m.label;
      dynamic = m.routes.filter(r => r.dynamic).map(r => ({ ...r, re: pattern(r.path) }));
      const wanted = new Map(m.routes.filter(r => !r.dynamic).map(r => [r.path, r.source && r.path]));
      for (const p of state.added) if (!wanted.has(p)) wanted.set(p, sourceOf(p));
      for (const c of [...cards.values()]) if (c.source && !wanted.has(c.path)) drop(c);
      for (const [p, source] of wanted) if (!state.hidden.includes(p)) add(p, source);
      if (!cards.size) main.replaceChildren(el('p', { className: 'empty', textContent: 'No encontré páginas. Escribe una ruta arriba para añadirla.' }));
      paint(); paintMore(); filter(); mark();
    }
    if (m?.type === 'active') { active = m.routes; follow(); }
    if (m?.type === 'reload' || m?.type === 'css') refresh(m.type);
  });
  api.postMessage({ type: 'ready' });
})();
