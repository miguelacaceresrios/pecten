import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import * as https from 'node:https';
import { dependencies, walk } from './routes';
import { isLoopback } from './proxy';

export interface DevCommand { dir: string; command: string }
export interface Project { urls: string[]; commands: DevCommand[]; staticRoot?: string }

const COMMON = [5173, 3000, 4200, 4321, 8080, 5000, 8000, 5001, 7000, 4000, 3001, 5174, 8081];
const DEFAULTS: Array<[string, number]> = [['next', 3000], ['nuxt', 3000], ['astro', 4321], ['@angular/core', 4200], ['vite', 5173], ['react-scripts', 3000], ['@vue/cli-service', 8080]];

/** Qué dice el propio proyecto sobre su servidor: puertos, comando y carpeta estática. */
export async function inspect(root: string): Promise<Project> {
  const urls: string[] = [], commands: DevCommand[] = [];
  const files = (await walk(root)).filter(f => path.relative(root, f).split(path.sep).length <= 4);
  const text = (f: string) => fs.promises.readFile(f, 'utf8').catch(() => '');

  for (const f of files) {
    const name = path.basename(f), dir = path.dirname(f);
    if (name === 'launchSettings.json') {
      for (const m of (await text(f)).matchAll(/"applicationUrl"\s*:\s*"([^"]+)"/g))
        for (const u of m[1]!.split(';')) if (/^https?:\/\//.test(u)) urls.push(u.replace(/\/\/(\*|\+|0\.0\.0\.0)/, '//localhost'));
    } else if (/^(vite|astro|nuxt)\.config\.[cm]?[tj]s$/.test(name)) {
      const p = (await text(f)).match(/\bport\s*:\s*(\d{2,5})/);
      if (p) urls.push(`http://localhost:${p[1]}`);
    } else if (name === 'package.json') {
      let scripts: Record<string, string> = {};
      try { scripts = JSON.parse(await text(f)).scripts ?? {}; } catch { continue; }
      const script = ['dev', 'start', 'serve'].find(s => scripts[s]);
      if (!script) continue;
      const has = (n: string) => fs.existsSync(path.join(dir, n));
      const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm';
      commands.push({ dir, command: `${pm} run ${script}` });
      const p = scripts[script]!.match(/(?:--port[ =]|-p )(\d{2,5})/);
      const deps = await dependencies(f);
      const port = p?.[1] ?? DEFAULTS.find(([d]) => deps[d])?.[1];
      if (port) urls.push(`http://localhost:${port}`);
    } else if (name.endsWith('.csproj') && /Sdk="Microsoft\.NET\.Sdk\.(Web|BlazorWebAssembly)"/.test(await text(f))) {
      commands.push({ dir, command: 'dotnet watch' });
    }
  }
  const staticRoot = ['', 'public', 'wwwroot', 'src', 'docs', 'dist'].map(d => path.join(root, d)).find(d => fs.existsSync(path.join(d, 'index.html')))
    ?? files.filter(f => /\.html$/i.test(f)).map(f => path.dirname(f)).sort((a, b) => a.length - b.length)[0];
  return { urls: [...new Set(urls)], commands, staticRoot };
}

export function alive(url: string, timeout = 900): Promise<boolean> {
  return new Promise(ok => {
    let u: URL;
    try { u = new URL(url); } catch { ok(false); return; }
    const secure = u.protocol === 'https:';
    const req = (secure ? https : http).get(u, { timeout, headers: { accept: 'text/html' }, ...(secure && isLoopback(u.hostname) ? { rejectUnauthorized: false } : {}) },
      r => { r.destroy(); ok(true); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => ok(false));
  });
}

export async function running(urls: string[]): Promise<string[]> {
  const up = await Promise.all(urls.map(u => alive(u)));
  return urls.filter((_, i) => up[i]);
}
export const commonUrls = COMMON.map(p => `http://localhost:${p}`);
