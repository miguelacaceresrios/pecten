import * as fs from 'node:fs';
import * as path from 'node:path';

export interface Route { path: string; file?: string; dynamic: boolean }

const SKIP = new Set(['node_modules', 'bin', 'obj', 'dist', 'build', 'out', 'coverage', 'vendor', 'target', '__tests__']);
const MAX_FILES = 8000;
const ROUTER = /react-router|vue-router|@angular\/router|@tanstack\/|wouter|createBrowserRouter|createRouter/;

export async function walk(root: string): Promise<string[]> {
  const files: string[] = [], queue: Array<[string, number]> = [[root, 0]];
  for (let i = 0; i < queue.length && files.length < MAX_FILES; i++) {
    const [dir, depth] = queue[i]!;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!e.name.startsWith('.') && !SKIP.has(e.name) && depth < 12) queue.push([full, depth + 1]); }
      else if (e.isFile()) files.push(full);
    }
  }
  return files;
}

/** Rutas declaradas en el código del proyecto. */
export async function findRoutes(root: string): Promise<Route[]> {
  const files = await walk(root);
  const found = new Map<string, Route>();
  const add = (route: string, file: string) => {
    const p = normalize(route);
    if (!found.has(p)) found.set(p, { path: p, file, dynamic: isDynamic(p) });
  };

  const actions = await controllerActions(files);
  const nextRoots: string[] = [], nuxtRoots: string[] = [];
  for (const f of files.filter(f => path.basename(f) === 'package.json')) {
    const deps = await dependencies(f);
    if (deps.next) nextRoots.push(path.dirname(f));
    if (deps.nuxt) nuxtRoots.push(path.dirname(f));
  }
  const under = (roots: string[], f: string) => {
    const r = roots.filter(r => f.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
    return r === undefined ? undefined : slash(path.relative(r, f));
  };

  for (const f of files) {
    const rel = slash(path.relative(root, f));
    let m: RegExpMatchArray | null | undefined;

    const next = under(nextRoots, f);
    if (next !== undefined) {
      if ((m = next.match(/^(?:src\/)?app\/(?:(.*)\/)?page\.(?:[tj]sx?|mdx)$/))) {
        const segs = (m[1] ?? '').split('/');
        if (!segs.some(s => /^\(\.+\)/.test(s) || s.startsWith('_'))) add(segs.filter(s => !/^\(.*\)$|^@/.test(s)).join('/'), f);
        continue;
      }
      if ((m = next.match(/^(?:src\/)?pages\/(.*)\.(?:[tj]sx?|mdx)$/)) && !/^(api\/|_)/.test(m[1]!)) { add(dropIndex(m[1]!), f); continue; }
    }
    if ((m = under(nuxtRoots, f)?.match(/^(?:app\/)?pages\/(.*)\.vue$/))) { add(dropIndex(m[1]!), f); continue; }
    if ((m = rel.match(/(?:^|\/)src\/pages\/(.*)\.(?:astro|mdx?)$/)) && !/(^|\/)_/.test(m[1]!)) { add(dropIndex(m[1]!), f); continue; }
    if ((m = rel.match(/(?:^|\/)src\/routes\/(?:(.*)\/)?\+page\.(?:svelte|md)$/))) {
      add((m[1] ?? '').split('/').filter(s => !/^\(.*\)$/.test(s)).join('/'), f); continue;
    }

    if (f.endsWith('.razor')) {
      for (const p of (await read(f)).matchAll(/^\s*@page\s+"([^"]+)"/gm)) add(p[1]!, f);
      continue;
    }
    if (f.endsWith('.cshtml')) {
      if (path.basename(f).startsWith('_')) continue;
      if ((m = rel.match(/(?:^|\/)(?:Areas\/([^/]+)\/)?Pages\/(.*)\.cshtml$/))) {
        const page = (await read(f)).match(/^\s*@page(?:[ \t]+"([^"]*)")?/m);
        if (!page) continue;
        const tpl = page[1] ?? '';
        if (/^~?\//.test(tpl)) add(tpl.replace(/^~/, ''), f);
        else add([m[1] ?? '', dropIndex(m[2]!), /^\{[^}]*\?\}$/.test(tpl) ? '' : tpl].filter(Boolean).join('/'), f);
      } else if ((m = rel.match(/(?:^|\/)(?:Areas\/([^/]+)\/)?Views\/([^/]+)\/([^/]+)\.cshtml$/)) && m[2] !== 'Shared') {
        const [, area, ctrl, action] = m;
        const own = actions.get(`${ctrl}/${action}`.toLowerCase());
        if (own) { own.view = f; if (own.route !== undefined) continue; }
        add([area, ctrl === 'Home' && action === 'Index' ? '' : ctrl, action === 'Index' && !own?.needsId ? '' : action, own?.needsId ? '{id}' : ''].filter(Boolean).join('/'), f);
      }
      continue;
    }

    if (/\.([tj]sx?|vue)$/.test(f) && !/\.(d|test|spec|stories)\./.test(f)) {
      const code = await read(f);
      if (!ROUTER.test(code)) continue;
      // Una ruta relativa dentro de otra no se puede resolver con certeza: se omite y la aportan los enlaces.
      const nested = /\bchildren\s*:|loadChildren/.test(code);
      for (const p of code.matchAll(/(?:\bpath\s*:\s*|<Route\b[^>]*?\bpath\s*=\s*\{?\s*)(["'`])([^"'`$]*)\1/g)) {
        const v = p[2]!;
        if (v.includes('*') || (!v.startsWith('/') && (nested || !v))) continue;
        add(v, f);
      }
    }
  }
  for (const a of actions.values()) if (a.route !== undefined) add(a.route, a.view ?? a.file);
  return sort([...found.values()]);
}

interface Action { file: string; view?: string; route?: string; needsId: boolean }

/** Acciones GET de controladores MVC que devuelven una vista, con su ruta si usa [Route] o [HttpGet("...")]. */
async function controllerActions(files: string[]): Promise<Map<string, Action>> {
  const out = new Map<string, Action>();
  const template = (attrs: string, name: string) => attrs.match(new RegExp(`\\b${name}\\s*\\(\\s*"([^"]*)"`))?.[1];
  for (const file of files.filter(f => f.endsWith('Controller.cs'))) {
    const code = (await read(file)).replace(/^\s*\/\/.*$/gm, '');
    const cls = code.match(/((?:\[(?:[^\]"]|"[^"]*")*\]\s*)*)public\s+(?:sealed\s+|partial\s+)*class\s+(\w+)Controller\b[^{]*:\s*[\w.]*Controller\b/);
    if (!cls) continue;
    const ctrl = cls[2]!, prefix = template(cls[1]!, 'Route'), area = template(cls[1]!, 'Area') ?? '';
    const methods = [...code.matchAll(/((?:\[(?:[^\]"]|"[^"]*")*\]\s*)*)public\s+(?:virtual\s+|override\s+|async\s+)*(?:Task<)?(?:IActionResult|ActionResult|ViewResult)>?\s+(\w+)\s*\(([^)]*)\)/g)];
    methods.forEach((m, i) => {
      const attrs = m[1]!, name = m[2]!.replace(/Async$/, '');
      if (/\bHttp(Post|Put|Delete|Patch)\b/.test(attrs) && !/\bHttpGet\b/.test(attrs)) return;
      if (!/\bView\s*\(/.test(code.slice(m.index! + m[0].length, methods[i + 1]?.index))) return;
      const own = template(attrs, 'HttpGet') ?? template(attrs, 'Route');
      let route: string | undefined;
      if (own !== undefined && /^~?\//.test(own)) route = own.replace(/^~/, '');
      else if (own !== undefined || prefix !== undefined) route = [prefix, own].filter(Boolean).join('/');
      route = route?.replace(/\[controller\]/gi, ctrl).replace(/\[action\]/gi, name).replace(/\[area\]/gi, area);
      const key = `${ctrl}/${name}`.toLowerCase();
      if (!out.has(key)) out.set(key, { file, route, needsId: /\b(?:int|long|Guid)\s+id\b(?!\s*=)/.test(m[3]!) });
    });
  }
  return out;
}

/** Páginas de un sitio estático, relativas a la carpeta que se sirve. */
export async function findHtml(root: string): Promise<Route[]> {
  const routes = (await walk(root)).filter(f => /\.html?$/i.test(f)).map(file => {
    const rel = slash(path.relative(root, file)).split('/').map(encodeURIComponent).join('/');
    return { path: '/' + rel.replace(/(^|\/)index\.html$/i, '$1'), file, dynamic: false };
  });
  return sort(routes);
}

export function isDynamic(p: string): boolean { return /[[{]|\/:/.test(p); }
export function normalize(p: string): string {
  const s = '/' + p.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  return s.length > 1 ? s.replace(/\/$/, '') : s;
}
export function excluded(p: string, rules: string[]): boolean {
  return rules.some(r => r.endsWith('*') ? p.startsWith(r.slice(0, -1)) : p === r);
}
function sort(r: Route[]): Route[] {
  return r.sort((a, b) => a.path.split('/').filter(Boolean).length - b.path.split('/').filter(Boolean).length || a.path.localeCompare(b.path));
}
function dropIndex(p: string): string { return p.replace(/(^|\/)index$/i, ''); }
function slash(p: string): string { return p.split(path.sep).join('/'); }
async function read(f: string): Promise<string> {
  try { return (await fs.promises.stat(f)).size > 1_000_000 ? '' : await fs.promises.readFile(f, 'utf8'); } catch { return ''; }
}
export async function dependencies(pkg: string): Promise<Record<string, string>> {
  try { const j = JSON.parse(await read(pkg)); return { ...j.dependencies, ...j.devDependencies }; } catch { return {}; }
}
