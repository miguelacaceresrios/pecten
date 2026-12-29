// Corre dentro de cada página. Informa a Pecten y obedece recarga, CSS y scroll.
(() => {
  const me = document.currentScript;
  const status = Number(me.dataset.status), waiting = 'waiting' in me.dataset;
  me.remove();
  if (window.parent === window) return;
  try { if (window.parent.location.origin === location.origin) return; } catch { /* el padre es Pecten */ }

  const send = m => window.parent.postMessage({ pecten: 1, ...m }, '*');
  const here = () => location.pathname + location.search;

  let errors = 0;
  const fail = msg => send({ type: 'error', count: ++errors, message: String(msg).slice(0, 300) });
  addEventListener('error', e => {
    if (e.message) fail(e.message);
    else if (e.target?.src || e.target?.href) fail(`No cargó ${e.target.src || e.target.href}`);
  }, true);
  addEventListener('unhandledrejection', e => fail(e.reason?.message ?? e.reason));
  const original = console.error;
  console.error = (...a) => { fail(a.map(x => x?.message ?? x).join(' ')); original.apply(console, a); };

  const route = () => send({ type: 'route', path: here() });
  for (const k of ['pushState', 'replaceState']) {
    const f = history[k];
    history[k] = function (...a) { const r = f.apply(this, a); route(); return r; };
  }
  addEventListener('popstate', route);

  const links = () => {
    const out = new Set();
    for (const a of document.querySelectorAll('a[href]')) {
      let u; try { u = new URL(a.href); } catch { continue; }
      if (u.origin === location.origin && !a.hasAttribute('download')) out.add(u.pathname);
      if (out.size >= 200) break;
    }
    send({ type: 'links', links: [...out] });
  };
  send({ type: 'start', path: here(), status });
  addEventListener('load', () => { send({ type: 'load' }); links(); setTimeout(links, 1500); });

  let quiet = 0;
  const max = () => document.documentElement.scrollHeight - innerHeight;
  addEventListener('scroll', () => {
    send({ type: 'scroll', y: scrollY, ratio: max() > 0 ? scrollY / max() : 0, own: performance.now() > quiet });
  }, { passive: true });

  addEventListener('message', e => {
    if (e.source !== window.parent || !e.data?.pecten) return;
    if (e.data.type === 'reload') location.reload();
    if (e.data.type === 'scroll') { quiet = performance.now() + 150; scrollTo({ top: e.data.ratio * max(), behavior: 'instant' }); }
    if (e.data.type === 'restore') { quiet = performance.now() + 150; scrollTo({ top: e.data.y, behavior: 'instant' }); }
    if (e.data.type === 'css') {
      for (const l of document.querySelectorAll('link[rel~="stylesheet"]')) {
        const u = new URL(l.href);
        if (u.origin !== location.origin) continue;
        u.searchParams.set('pecten', Date.now());
        const n = l.cloneNode(); n.href = u.href;
        n.onload = n.onerror = () => l.remove();
        l.after(n);
      }
    }
  });

  if (waiting) {
    const retry = async () => {
      try { if ((await fetch('/__pecten/ping')).ok) return location.reload(); } catch { /* sigue apagado */ }
      setTimeout(retry, 1200);
    };
    setTimeout(retry, 1200);
  }
})();
