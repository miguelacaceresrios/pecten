import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import * as zlib from 'node:zlib';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';

export type Source = { kind: 'url'; url: string } | { kind: 'static'; root: string };
export interface Identity { host: string; port: number }

const CLIENT = '/__pecten/client.js';
const PING = '/__pecten/ping';
const HMR = /vite-hmr|webpack-hmr|_next\/|\/ws\b|sockjs-node|hot|__vite/i;
const HMR_MARKUP = /\/@vite\/client|aspnetcore-browser-refresh|webpack-dev-server|livereload\.js/;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml',
};

export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h);
}

/**
 * Deja la CSP del proyecto como está, salvo lo que impide incrustar la página
 * (frame-ancestors) o cargar el script de Pecten.
 */
export function adaptCsp(csp: string, scriptUrl: string): { value: string; nonce?: string } {
  const dirs = csp.split(';').map(d => d.trim()).filter(Boolean)
    .filter(d => !/^(frame-ancestors|upgrade-insecure-requests|sandbox)\b/i.test(d));
  const find = (n: string) => dirs.findIndex(d => d.split(/\s+/)[0]!.toLowerCase() === n);
  let i = find('script-src-elem');
  if (i < 0) i = find('script-src');
  const nonce = (i >= 0 ? dirs[i]! : dirs[find('default-src')] ?? '').match(/'nonce-([^']+)'/)?.[1];
  if (nonce) return { value: dirs.join('; '), nonce };
  const allow = (d: string) => `${d.replace(/\s*'none'/i, '')} ${scriptUrl}`;
  if (i >= 0) dirs[i] = allow(dirs[i]!);
  else {
    const d = find('default-src');
    if (d >= 0) dirs.push(allow(dirs[d]!.replace(/^default-src/i, 'script-src')));
  }
  return { value: dirs.join('; ') };
}

/** Cookies compartidas por todos los paneles: inicias sesión en uno y sirve en todos. */
class CookieJar {
  private readonly map = new Map<string, string>();

  store(lines: string[]): void {
    for (const line of lines) {
      const [pair = '', ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const attr = (n: string) => attrs.map(a => a.trim()).find(a => a.toLowerCase().startsWith(n + '='))?.slice(n.length + 1);
      const age = attr('max-age'), expires = attr('expires');
      const dead = age !== undefined ? Number(age) <= 0 : expires !== undefined && Date.parse(expires) <= Date.now();
      if (dead) this.map.delete(name); else this.map.set(name, pair.slice(eq + 1).trim());
    }
  }

  header(fromBrowser: string | undefined): string | undefined {
    const all = new Map<string, string>();
    for (const p of (fromBrowser ?? '').split(';')) {
      const eq = p.indexOf('=');
      if (eq > 0) all.set(p.slice(0, eq).trim(), p.slice(eq + 1).trim());
    }
    for (const [k, v] of this.map) all.set(k, v);
    return all.size ? [...all].map(([k, v]) => `${k}=${v}`).join('; ') : undefined;
  }
}

/**
 * Proxy local entre los paneles y el servidor de desarrollo.
 * Solo responde a un subdominio secreto de localhost, así ninguna otra web
 * abierta en el navegador puede usarlo.
 */
export class PreviewProxy {
  /** El servidor ya recarga solo; Pecten no debe recargar encima. */
  hot = false;
  identity!: Identity;
  private target?: URL;
  private monitor?: NodeJS.Timeout;
  private readonly server = http.createServer((q, s) => this.handle(q, s));
  private readonly sockets = new Set<net.Socket>();
  private readonly jar = new CookieJar();
  private readonly agents = {
    'http:': new http.Agent({ keepAlive: true }),
    'https:': new https.Agent({ keepAlive: true }),
  };

  constructor(private readonly source: Source, private readonly clientFile: string) {
    if (source.kind === 'url') this.target = new URL(source.url);
    this.server.on('connection', s => this.track(s));
    this.server.on('upgrade', (q, s, h) => this.upgrade(q, s as net.Socket, h));
  }

  get origin(): string { return `http://${this.identity.host}:${this.identity.port}`; }
  /** URL real del proyecto, para abrirla en el navegador. */
  get publicOrigin(): string { return this.target?.origin ?? this.origin; }

  /** Reutilizar la identidad conserva el localStorage entre sesiones. */
  async start(previous?: Identity): Promise<void> {
    const host = previous?.host ?? `pecten-${randomBytes(12).toString('hex')}.localhost`;
    const listen = (port: number) => new Promise<void>((ok, fail) => {
      this.server.once('error', fail);
      this.server.listen(port, '127.0.0.1', () => { this.server.off('error', fail); ok(); });
    });
    try { await listen(previous?.port ?? 0); } catch { await listen(0); }
    this.identity = { host, port: (this.server.address() as AddressInfo).port };
  }

  dispose(): void {
    clearInterval(this.monitor);
    this.server.close();
    for (const s of this.sockets) s.destroy();
    this.agents['http:'].destroy();
    this.agents['https:'].destroy();
  }

  private track(s: net.Socket): void {
    this.sockets.add(s);
    s.on('error', () => s.destroy());
    s.on('close', () => this.sockets.delete(s));
  }

  private allowed(req: http.IncomingMessage): boolean {
    return req.headers.host === `${this.identity.host}:${this.identity.port}`;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!this.allowed(req)) { res.writeHead(403).end(); return; }
    const url = req.url ?? '/';
    if (url.startsWith(CLIENT)) {
      res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
      fs.createReadStream(this.clientFile).pipe(res);
    } else if (url === PING) this.ping(res);
    else if (this.source.kind === 'static') void this.serveFile(this.source.root, req, res);
    else this.forward(this.target!, req, res);
  }

  /** Avisa cuando el servidor vuelve después de haberse apagado. */
  onRestart(notify: () => void): void {
    let up = true;
    this.monitor = setInterval(() => void this.reachable().then(now => {
      if (now && !up && !this.hot) notify();
      up = now;
    }), 2000);
  }

  private ping(res: http.ServerResponse): void {
    void this.reachable().then(up => res.writeHead(up ? 204 : 503).end());
  }

  private reachable(): Promise<boolean> {
    const target = this.target;
    if (!target) return Promise.resolve(true);
    return new Promise(done => {
      const s = net.connect({ host: target.hostname.replace(/^\[|\]$/g, ''), port: portOf(target) });
      s.setTimeout(1000, () => s.destroy());
      s.once('connect', () => { done(true); s.destroy(); });
      s.on('error', () => done(false));
      s.once('close', () => done(false));
    });
  }

  private headersFor(target: URL, req: http.IncomingMessage): http.OutgoingHttpHeaders {
    const h: http.OutgoingHttpHeaders = { ...req.headers, host: target.host };
    if (req.headers.origin === this.origin) h.origin = target.origin;
    if (req.headers.referer?.startsWith(this.origin)) h.referer = target.origin + req.headers.referer.slice(this.origin.length);
    const cookie = this.jar.header(req.headers.cookie);
    if (cookie) h.cookie = cookie;
    return h;
  }

  private forward(target: URL, req: http.IncomingMessage, res: http.ServerResponse): void {
    const page = isPage(req);
    const headers = this.headersFor(target, req);
    delete headers.connection;
    if (page) headers['accept-encoding'] = 'identity';
    const secure = target.protocol === 'https:';
    const up = (secure ? https : http).request({
      hostname: target.hostname.replace(/^\[|\]$/g, ''), port: portOf(target), path: req.url, method: req.method, headers,
      agent: this.agents[secure ? 'https:' : 'http:'],
      ...(secure && isLoopback(target.hostname) ? { rejectUnauthorized: false } : {}),
    });
    up.on('response', r => this.relay(target, req, res, r, page));
    up.on('error', e => {
      if (res.headersSent) { res.destroy(); return; }
      this.unavailable(res, page, target, e);
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
  }

  private relay(target: URL, req: http.IncomingMessage, res: http.ServerResponse, r: http.IncomingMessage, page: boolean): void {
    const h: http.OutgoingHttpHeaders = { ...r.headers };
    for (const k of ['x-frame-options', 'strict-transport-security', 'connection', 'keep-alive', 'transfer-encoding']) delete h[k];

    const cookies = r.headers['set-cookie'];
    if (cookies) {
      this.jar.store(cookies);
      h['set-cookie'] = cookies.map(c => c.split(';').filter(a => !/^\s*(samesite|secure|domain)\b/i.test(a)).join(';') + '; SameSite=None; Secure');
    }
    if (r.headers.location) h.location = this.rewriteLocation(target, req.url ?? '/', r.headers.location);

    let nonce: string | undefined;
    for (const k of ['content-security-policy', 'content-security-policy-report-only']) {
      if (typeof h[k] !== 'string') continue;
      const c = adaptCsp(h[k] as string, this.origin + CLIENT);
      nonce ??= c.nonce;
      if (c.value) h[k] = c.value; else delete h[k];
    }

    const status = r.statusCode ?? 502;
    r.on('error', () => res.destroy());
    const html = page && req.method === 'GET' && /text\/html/i.test(r.headers['content-type'] ?? '');
    if (!html) { res.writeHead(status, h); r.pipe(res); return; }

    delete h['content-length']; delete h['content-encoding']; delete h.etag;
    h['cache-control'] = 'no-store';
    res.writeHead(status, h);
    this.inject(decode(r, r.headers['content-encoding']), res, status, nonce);
  }

  /** Añade el script al comienzo del head sin esperar el resto (respeta SSR en streaming). */
  private inject(body: Readable, res: http.ServerResponse, status: number, nonce?: string): void {
    const tag = `<script src="${CLIENT}" data-status="${status}"${nonce ? ` nonce="${nonce}"` : ''}></script>`;
    let pending = '', done = false;
    const flush = () => {
      const at = pending.match(/<head(\s[^>]*)?>/i) ?? pending.match(/<html(\s[^>]*)?>/i) ?? pending.match(/<!doctype[^>]*>/i);
      const pos = at ? at.index! + at[0].length : 0;
      res.write(pending.slice(0, pos) + tag + pending.slice(pos), 'latin1');
      if (HMR_MARKUP.test(pending)) this.hot = true;
      pending = ''; done = true;
    };
    body.on('data', (b: Buffer) => {
      const s = b.toString('latin1');
      if (done) { if (HMR_MARKUP.test(s)) this.hot = true; if (!res.write(b)) { body.pause(); res.once('drain', () => body.resume()); } return; }
      pending += s;
      if (/<head(\s[^>]*)?>/i.test(pending) || pending.length > 65536) flush();
    });
    body.on('end', () => { if (!done) flush(); res.end(); });
    body.on('error', () => res.destroy());
  }

  private rewriteLocation(target: URL, from: string, location: string): string {
    let to: URL;
    try { to = new URL(location, target.origin + from); } catch { return location; }
    // UseHttpsRedirection y similares: mismo recurso, otro puerto local. Se sigue al destino.
    if (to.origin !== target.origin && isLoopback(to.hostname) && isLoopback(target.hostname)
      && target.protocol === 'http:' && to.protocol === 'https:' && to.pathname + to.search === from) {
      this.target = new URL(to.origin);
      return from;
    }
    return to.origin === target.origin ? to.pathname + to.search + to.hash : location;
  }

  private unavailable(res: http.ServerResponse, page: boolean, target: URL, e: Error): void {
    res.writeHead(502, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
    if (!page) { res.end(); return; }
    res.end(`<!doctype html><html lang="es"><head><meta charset="utf-8"><script src="${CLIENT}" data-status="502" data-waiting></script>`
      + `<style>body{font:28px/1.5 system-ui;margin:12vh 8vw;color:#222;background:#fff}code{font-size:22px;color:#666}</style></head>`
      + `<body><p>El servidor no responde en ${escapeHtml(target.origin)}.<br>La página cargará sola cuando vuelva.</p><code>${escapeHtml(e.message)}</code></body></html>`);
  }

  private async serveFile(root: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const fail = (code: number, text: string) => {
      res.writeHead(code, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
      res.end(`<!doctype html><html><head><script src="${CLIENT}" data-status="${code}"></script></head><body style="font:28px system-ui;margin:12vh 8vw">${text}</body></html>`);
    };
    try {
      const url = new URL(req.url ?? '/', this.origin);
      const rel = decodeURIComponent(url.pathname);
      if (rel.includes('\0') || rel.split(/[\\/]/).some(p => p.startsWith('.') && p !== '.well-known')) return fail(404, 'No existe');
      const base = await fs.promises.realpath(root);
      let file = path.join(base, rel);
      let st = await stat(file);
      if (st?.isDirectory()) {
        if (!url.pathname.endsWith('/')) { res.writeHead(302, { location: url.pathname + '/' + url.search }).end(); return; }
        file = path.join(file, 'index.html'); st = await stat(file);
      } else if (!st && !path.extname(file)) { file += '.html'; st = await stat(file); }
      if (!st?.isFile()) return fail(404, `No existe ${escapeHtml(rel)}`);
      const real = await fs.promises.realpath(file);
      if (real !== base && !real.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) return fail(404, 'No existe');

      const type = MIME[path.extname(real).toLowerCase()] ?? 'application/octet-stream';
      const h: http.OutgoingHttpHeaders = { 'content-type': type, 'cache-control': 'no-store' };
      if (type.startsWith('text/html') && isPage(req)) {
        res.writeHead(200, h);
        this.inject(fs.createReadStream(real), res, 200);
        return;
      }
      // Safari y Chromium piden rangos para poder adelantar video.
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (range && (start >= st.size || start > end)) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }).end(); return; }
      h['accept-ranges'] = 'bytes';
      h['content-length'] = st.size ? end - start + 1 : 0;
      if (range) h['content-range'] = `bytes ${start}-${end}/${st.size}`;
      res.writeHead(range ? 206 : 200, h);
      if (!st.size || req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(real, { start, end }).on('error', () => res.destroy()).pipe(res);
    } catch {
      if (res.headersSent) res.destroy(); else fail(400, 'Petición no válida');
    }
  }

  private upgrade(req: http.IncomingMessage, client: net.Socket, head: Buffer): void {
    const target = this.target;
    if (!target || !this.allowed(req) || (req.headers.origin && req.headers.origin !== this.origin)) { client.destroy(); return; }
    if (HMR.test(`${req.url} ${req.headers['sec-websocket-protocol'] ?? ''}`)) this.hot = true;
    const to = { host: target.hostname.replace(/^\[|\]$/g, ''), port: portOf(target) };
    const secure = target.protocol === 'https:';
    const up = secure
      ? tls.connect({ ...to, servername: net.isIP(to.host) ? undefined : to.host, rejectUnauthorized: !isLoopback(target.hostname) })
      : net.connect(to);
    this.track(up);
    up.once(secure ? 'secureConnect' : 'connect', () => {
      const lines = Object.entries(this.headersFor(target, req)).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map(x => `${k}: ${x}`));
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      up.pipe(client).pipe(up);
    });
    up.on('close', () => client.destroy());
    client.on('close', () => up.destroy());
  }
}

function isPage(req: http.IncomingMessage): boolean {
  const dest = req.headers['sec-fetch-dest'];
  return dest ? dest === 'iframe' || dest === 'document' : /text\/html/.test(req.headers.accept ?? '');
}
function portOf(u: URL): number { return Number(u.port) || (u.protocol === 'https:' ? 443 : 80); }
function escapeHtml(s: string): string { return s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`); }
async function stat(f: string): Promise<fs.Stats | undefined> { try { return await fs.promises.stat(f); } catch { return undefined; } }
function decode(r: http.IncomingMessage, enc?: string): Readable {
  const z = enc === 'gzip' ? zlib.createGunzip() : enc === 'br' ? zlib.createBrotliDecompress() : enc === 'deflate' ? zlib.createInflate() : undefined;
  if (!z) return r;
  r.on('error', e => z.destroy(e));
  return r.pipe(z);
}
