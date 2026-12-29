const { test } = require('node:test'); const assert = require('node:assert/strict');
const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), zlib = require('node:zlib'), net = require('node:net');
const { PreviewProxy, adaptCsp } = require('../out/proxy'); const { findRoutes, findHtml, excluded } = require('../out/routes'); const { inspect } = require('../out/servers');
const client = path.join(__dirname, '../media/client.js');
const tree = files => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pecten-')); for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), c); } return d; };
const get = (p, url, headers = {}, host) => new Promise((ok, no) => http.get({ host: '127.0.0.1', port: p.identity.port, path: url, headers: { host: host ?? `${p.identity.host}:${p.identity.port}`, 'sec-fetch-dest': 'iframe', ...headers } }, r => { const b = []; r.on('data', x => b.push(x)); r.on('end', () => ok({ status: r.statusCode, headers: r.headers, body: Buffer.concat(b).toString() })); }).on('error', no));
const up = async (h, t) => { const s = http.createServer(h); await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => { s.closeAllConnections(); s.close(); }); return s; };
const proxyTo = async (s, t) => { const p = new PreviewProxy({ kind: 'url', url: `http://127.0.0.1:${s.address().port}` }, client); await p.start(); t.after(() => p.dispose()); return p; };

test('rutas: Next app y pages, con grupos, privadas y api', async () => {
  const d = tree({ 'package.json': '{"dependencies":{"next":"15"}}', 'app/page.tsx': '', 'app/(web)/precios/page.tsx': '', 'app/blog/[slug]/page.tsx': '', 'app/_x/page.tsx': '', 'app/@modal/(.)foto/page.tsx': '', 'app/api/a/route.ts': '', 'pages/_app.tsx': '', 'pages/viejo/index.tsx': '', 'pages/api/z.ts': '' });
  assert.deepEqual((await findRoutes(d)).map(r => [r.path, r.dynamic]), [['/', false], ['/precios', false], ['/viejo', false], ['/blog/[slug]', true]]);
});
test('rutas: Razor Pages, Blazor y MVC', async () => {
  const d = tree({ 'W/Pages/Index.cshtml': '@page\n', 'W/Pages/Pedidos/Index.cshtml': '@page\n', 'W/Pages/Pedidos/Ver.cshtml': '\uFEFF@page "{id:int}"\r\n', 'W/Pages/Opt.cshtml': '@page "{id?}"', 'W/Pages/_Layout.cshtml': '', 'W/Pages/Parcial.cshtml': '<p>', 'W/Components/C.razor': '@page "/contador"\n@page "/c/{Id}"', 'V/Views/Home/Index.cshtml': '', 'V/Views/Caja/Index.cshtml': '', 'V/Views/Caja/Cierre.cshtml': '', 'V/Views/Shared/Error.cshtml': '' });
  assert.deepEqual((await findRoutes(d)).map(r => r.path).sort(), ['/', '/Caja', '/Caja/Cierre', '/Opt', '/Pedidos', '/Pedidos/Ver/{id:int}', '/c/{Id}', '/contador']);
});
test('rutas: routers de cliente, SvelteKit y Astro', async () => {
  const d = tree({ 'a.tsx': 'import {Route} from "react-router-dom"; <Route path="/uno" element={<A/>}/>; <Route path="*"/>; <Route path="dos"/>', 'b.ts': 'import {Routes} from "@angular/router"; [{path:"x",children:[{path:"y"}]}]', 'c.ts': 'const f={path:"/ruido"}', 'k/src/routes/(g)/info/+page.svelte': '', 's/src/pages/acerca.astro': '' });
  assert.deepEqual((await findRoutes(d)).map(r => r.path), ['/acerca', '/dos', '/info', '/uno']);
});
test('estático: rutas, URL limpia, 404, rangos y nada fuera de la carpeta', async t => {
  const d = tree({ 's/index.html': '<html><head></head>ñandú</html>', 's/sub/index.html': 'x', 's/mi pagina.html': 'y', 's/.env': 'CLAVE', 's/a.txt': '0123456789', 'secreto.txt': 'NO' });
  try { fs.symlinkSync(path.join(d, 'secreto.txt'), path.join(d, 's/link.txt')); } catch {}
  assert.deepEqual((await findHtml(path.join(d, 's'))).map(r => r.path), ['/', '/mi%20pagina.html', '/sub/']);
  const p = new PreviewProxy({ kind: 'static', root: path.join(d, 's') }, client); await p.start(); t.after(() => p.dispose());
  const home = await get(p, '/'); assert.match(home.body, /<head><script src="\/__pecten/); assert.match(home.body, /ñandú/);
  assert.equal((await get(p, '/mi%20pagina')).status, 200);
  assert.equal((await get(p, '/sub')).headers.location, '/sub/');
  for (const u of ['/nada', '/.env', '/%2e%2e/secreto.txt', '/..%5csecreto.txt', '/..%2fsecreto.txt', '/link.txt']) assert.equal((await get(p, u)).status, 404, u);
  const r = await get(p, '/a.txt', { range: 'bytes=2-4' }); assert.deepEqual([r.status, r.body], [206, '234']);
  assert.equal((await get(p, '/%zz')).status, 400);
});
test('proxy: quita bloqueos de iframe, inyecta en gzip, conserva cookies y rechaza otros hosts', async t => {
  const seen = [];
  const s = await up((q, r) => { seen.push(q.headers); r.writeHead(q.url === '/roto' ? 500 : 200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'set-cookie': 'sid=1; HttpOnly; SameSite=Strict' }); r.end(zlib.gzipSync('<!doctype html><html><head lang="es"><title>é</title></head></html>')); }, t);
  const p = await proxyTo(s, t); const r = await get(p, '/');
  assert.equal(r.headers['x-frame-options'], undefined); assert.doesNotMatch(r.headers['content-security-policy'], /frame-ancestors/);
  assert.match(r.body, /<head lang="es"><script[^>]*data-status="200"/); assert.match(r.body, /é/);
  assert.match((await get(p, '/roto')).body, /data-status="500"/);
  assert.equal(seen[1].cookie, 'sid=1'); assert.equal(seen[0].host, `127.0.0.1:${s.address().port}`);
  assert.equal((await get(p, '/', {}, `127.0.0.1:${p.identity.port}`)).status, 403);
  assert.doesNotMatch((await get(p, '/', { 'sec-fetch-dest': 'empty' })).body, /__pecten/);
});
test('proxy: redirecciones, servidor apagado e identidad estable', async t => {
  const s = await up((q, r) => r.writeHead(302, { location: `http://127.0.0.1:${s.address().port}/login?a=1` }).end(), t);
  const p = await proxyTo(s, t); assert.equal((await get(p, '/x')).headers.location, '/login?a=1');
  s.closeAllConnections(); await new Promise(r => s.close(r));
  const off = await get(p, '/x'); assert.equal(off.status, 502); assert.match(off.body, /data-waiting/); assert.equal((await get(p, '/__pecten/ping')).status, 503);
  const id = p.identity; p.dispose(); await new Promise(r => setTimeout(r, 50));
  const q = new PreviewProxy({ kind: 'url', url: 'http://127.0.0.1:1' }, client); await q.start(id); t.after(() => q.dispose()); assert.deepEqual(q.identity, id);
});
test('proxy: WebSocket pasa, reescribe origin, detecta HMR y rechaza orígenes ajenos', async t => {
  let origin; const s = await up((q, r) => r.end(), t);
  s.on('upgrade', (q, k) => { origin = q.headers.origin; k.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); k.pipe(k); });
  const p = await proxyTo(s, t), h = `${p.identity.host}:${p.identity.port}`;
  const ask = o => new Promise(ok => { let b = ''; const c = net.connect(p.identity.port, '127.0.0.1', () => c.write(`GET / HTTP/1.1\r\nHost: ${h}\r\nOrigin: ${o}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n`)); c.on('data', d => { b += d; if (b.endsWith('hola')) c.destroy(); else if (b.endsWith('\r\n\r\n')) c.write('hola'); }); c.on('error', () => {}); c.on('close', () => ok(b)); });
  assert.equal(await ask('https://otra.com'), ''); assert.equal(p.hot, false);
  assert.match(await ask(p.origin), /101[\s\S]*hola$/); assert.equal(p.hot, true); assert.equal(origin, `http://127.0.0.1:${s.address().port}`);
});
test('CSP: nonce, none y default-src', () => {
  assert.equal(adaptCsp("script-src 'nonce-ab' 'strict-dynamic'", 'U').nonce, 'ab');
  assert.equal(adaptCsp("script-src 'none'", 'U').value, 'script-src U');
  assert.equal(adaptCsp("default-src 'self'; upgrade-insecure-requests", 'U').value, "default-src 'self'; script-src 'self' U");
});
test('proyecto: puertos y comandos; exclusiones', async () => {
  const d = tree({ 'web/package.json': '{"scripts":{"dev":"vite --port 6001"},"devDependencies":{"vite":"6"}}', 'web/pnpm-lock.yaml': '', 'api/A.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web">', 'api/Properties/launchSettings.json': '{"applicationUrl":"https://localhost:7123;http://localhost:5123"}' });
  const p = await inspect(d); assert.deepEqual(p.commands.map(c => c.command).sort(), ['dotnet watch', 'pnpm run dev']);
  assert.deepEqual(p.urls.sort(), ['http://localhost:5123', 'http://localhost:6001', 'https://localhost:7123']);
  assert.ok(excluded('/admin/x', ['/admin*'])); assert.ok(!excluded('/a', ['/admin*']));
});
test('rutas: controladores MVC con [Route], [HttpGet], id obligatorio y acciones que no son páginas', async () => {
  const d = tree({ 'Controllers/TiendaController.cs': `[Route("tienda")]
public class TiendaController : Controller {
  [HttpGet("")] public IActionResult Index() => View();
  [HttpGet("{slug}")]
  public async Task<IActionResult> Ver([FromRoute] string slug) { return View(); }
  [HttpPost("comprar")] public IActionResult Comprar() { return View(); }
  [HttpGet("datos")] public IActionResult Datos() { return Json(1); }
  [HttpGet("/ofertas")] public IActionResult Ofertas() { return View("Index"); }
  // [HttpGet("viejo")] public IActionResult Viejo() => View();
}`, 'Controllers/CajaController.cs': 'public class CajaController(Db db) : Controller { public IActionResult Editar(int id) { return View(); } public IActionResult Lista(int id = 1) { return View(); } }',
    'Controllers/ApiController.cs': '[Route("api/[controller]")] public class ApiController : ControllerBase { public IActionResult X() { return View(); } }',
    'Views/Tienda/Index.cshtml': '', 'Views/Tienda/Ver.cshtml': '', 'Views/Caja/Editar.cshtml': '', 'Views/Caja/Lista.cshtml': '' });
  const r = await findRoutes(d);
  assert.deepEqual(r.map(x => x.path).sort(), ['/Caja/Editar/{id}', '/Caja/Lista', '/ofertas', '/tienda', '/tienda/{slug}']);
  assert.match(r.find(x => x.path === '/tienda').file, /Index\.cshtml$/);
});
test('proxy: avisa una vez cuando el servidor vuelve', async t => {
  const s = http.createServer((q, r) => r.end()); await new Promise(r => s.listen(0, '127.0.0.1', r)); const port = s.address().port;
  const p = new PreviewProxy({ kind: 'url', url: `http://127.0.0.1:${port}` }, client); await p.start(); t.after(() => p.dispose());
  let n = 0; p.onRestart(() => n++); s.closeAllConnections(); await new Promise(r => s.close(r)); await new Promise(r => setTimeout(r, 2600)); assert.equal(n, 0);
  const s2 = http.createServer((q, r) => r.end()); await new Promise(r => s2.listen(port, '127.0.0.1', r)); t.after(() => { s2.closeAllConnections(); s2.close(); }); await new Promise(r => setTimeout(r, 4600)); assert.equal(n, 1);
});
