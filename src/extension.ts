import * as vscode from 'vscode';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { PreviewProxy, type Identity, type Source } from './proxy';
import { excluded, findHtml, findRoutes, isDynamic, normalize, type Route } from './routes';
import { alive, commonUrls, inspect, running, type DevCommand } from './servers';

type FromPanel =
  | { type: 'ready' } | { type: 'server' } | { type: 'window' } | { type: 'rescan' }
  | { type: 'state'; state: unknown }
  | { type: 'browser'; path: string } | { type: 'source'; path: string };

let view: View | undefined;

export function activate(ctx: vscode.ExtensionContext): void {
  const run = (pick: boolean) => async () => {
    try { await open(ctx, pick); }
    catch (e) { void vscode.window.showErrorMessage(`Pecten: ${e instanceof Error ? e.message : String(e)}`); }
  };
  ctx.subscriptions.push(
    vscode.commands.registerCommand('pecten.open', run(false)),
    vscode.commands.registerCommand('pecten.server', run(true)),
    { dispose: () => view?.dispose() },
  );
}

async function open(ctx: vscode.ExtensionContext, pick: boolean): Promise<void> {
  if (view && !pick) { view.panel.reveal(); return; }
  const active = vscode.window.activeTextEditor?.document.uri;
  const folder = view?.folder ?? (active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0];
  if (!folder || folder.uri.scheme !== 'file') { void vscode.window.showWarningMessage('Pecten: abre primero la carpeta del proyecto.'); return; }
  const source = await chooseSource(folder, pick);
  if (!source) return;
  view?.dispose();
  view = await View.create(ctx, folder, source);
}

async function chooseSource(folder: vscode.WorkspaceFolder, pick: boolean): Promise<Source | undefined> {
  const root = folder.uri.fsPath;
  const fixed = vscode.workspace.getConfiguration('pecten', folder.uri).get<string>('url', '').trim();
  if (fixed && !pick) return { kind: 'url', url: checkUrl(fixed) };

  const project = await inspect(root);
  const own = await running(project.urls);
  if (!pick) {
    if (own[0]) return { kind: 'url', url: own[0] };
    if (!project.commands.length && project.staticRoot) return { kind: 'static', root: project.staticRoot };
  }

  type Item = vscode.QuickPickItem & { go: () => Promise<Source | undefined> };
  const others = await running(commonUrls.filter(u => !own.includes(u)));
  const items: Item[] = [
    ...own.map(u => ({ label: u, description: 'servidor de este proyecto, encendido', go: async () => ({ kind: 'url' as const, url: u }) })),
    ...project.commands.map(c => ({
      label: c.command, description: path.relative(root, c.dir) || folder.name, detail: 'Enciende el servidor en una terminal y abre las páginas',
      go: () => launch(c, project.urls),
    })),
    ...others.map(u => ({ label: u, description: 'encendido, puede ser de otro proyecto', go: async () => ({ kind: 'url' as const, url: u }) })),
    ...(project.staticRoot ? [{
      label: 'Servir los HTML de la carpeta', description: path.relative(root, project.staticRoot) || folder.name,
      go: async () => ({ kind: 'static' as const, root: project.staticRoot! }),
    }] : []),
    { label: 'Escribir la URL', go: askUrl },
  ];
  const choice = await vscode.window.showQuickPick(items, { title: 'Pecten: ¿de dónde salen las páginas?' });
  return choice?.go();
}

function checkUrl(text: string): string {
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(text) ? text : `http://${/^\d+$/.test(text) ? 'localhost:' : ''}${text}`); }
  catch { throw new Error(`"${text}" no es una URL válida.`); }
  return u.origin;
}

async function askUrl(): Promise<Source | undefined> {
  const text = await vscode.window.showInputBox({ prompt: 'URL o puerto del servidor', placeHolder: 'http://localhost:5173 o 5173' });
  return text?.trim() ? { kind: 'url', url: checkUrl(text.trim()) } : undefined;
}

async function launch(c: DevCommand, urls: string[]): Promise<Source | undefined> {
  const candidates = [...new Set([...urls, ...commonUrls])];
  const before = new Set(await running(candidates));
  const terminal = vscode.window.createTerminal({ name: 'Pecten', cwd: c.dir });
  terminal.show(true);
  terminal.sendText(c.command);
  const url = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Esperando a "${c.command}"`, cancellable: true },
    async (_p, token) => {
      for (let i = 0; i < 90 && !token.isCancellationRequested && terminal.exitStatus === undefined; i++) {
        const now = (await running(candidates)).find(u => !before.has(u));
        if (now) return now;
        await new Promise(r => setTimeout(r, 1000));
      }
      return undefined;
    });
  if (url) return { kind: 'url', url };
  void vscode.window.showWarningMessage('Pecten: no encontré el puerto del servidor. Escríbelo si ya está encendido.');
  return askUrl();
}

class View {
  private readonly disposables: vscode.Disposable[] = [];
  private routes: Route[] = [];
  private timer?: NodeJS.Timeout;
  private rescan?: NodeJS.Timeout;
  private changed = new Set<string>();
  private closed = false;

  static async create(ctx: vscode.ExtensionContext, folder: vscode.WorkspaceFolder, source: Source): Promise<View> {
    if (source.kind === 'url' && !(await alive(source.url, 3000)))
      void vscode.window.showWarningMessage(`Pecten: ${source.url} no responde todavía. Las páginas cargarán solas cuando encienda.`);
    const proxy = new PreviewProxy(source, path.join(ctx.extensionPath, 'media', 'client.js'));
    const key = `identity:${source.kind === 'url' ? source.url : source.root}`;
    await proxy.start(ctx.workspaceState.get<Identity>(key));
    await ctx.workspaceState.update(key, proxy.identity);
    return new View(ctx, folder, source, proxy);
  }

  readonly panel: vscode.WebviewPanel;

  private constructor(private readonly ctx: vscode.ExtensionContext, readonly folder: vscode.WorkspaceFolder,
    private readonly source: Source, private readonly proxy: PreviewProxy) {
    const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel('pecten', `Páginas: ${folder.name}`, vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
    this.panel.iconPath = vscode.Uri.joinPath(media, 'icon.png');

    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'));
    this.disposables.push(watcher,
      watcher.onDidChange(u => this.onFile(u)), watcher.onDidCreate(u => this.onFile(u, true)), watcher.onDidDelete(u => this.onFile(u, true)),
      vscode.window.onDidChangeActiveTextEditor(e => this.follow(e)),
      this.panel.webview.onDidReceiveMessage((m: FromPanel) => void this.onMessage(m)),
      this.panel.onDidDispose(() => this.dispose()));
    proxy.onRestart(() => this.post({ type: 'reload' }));
    this.panel.webview.html = this.html(media);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    if (view === this) view = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.rescan);
    for (const d of this.disposables) d.dispose();
    this.proxy.dispose();
    this.panel.dispose();
  }

  private async scan(): Promise<Route[]> {
    const cfg = vscode.workspace.getConfiguration('pecten', this.folder.uri);
    const root = this.folder.uri.fsPath;
    const found = this.source.kind === 'static' ? await findHtml(this.source.root) : await findRoutes(root);
    const extra = cfg.get<string[]>('routes', []).map(p => ({ path: normalize(p), dynamic: isDynamic(p) }));
    const all = new Map<string, Route>();
    if (this.source.kind === 'url') all.set('/', { path: '/', dynamic: false });
    for (const r of [...extra, ...found]) if (!all.get(r.path)?.file) all.set(r.path, r);
    const rules = cfg.get<string[]>('exclude', []);
    return (this.routes = [...all.values()].filter(r => !excluded(r.path, rules)));
  }

  private stateKey(): string { return `state:${this.folder.uri.toString()}`; }

  private async onMessage(m: FromPanel): Promise<void> {
    switch (m.type) {
      case 'ready': case 'rescan': await this.init(); break;
      case 'state': await this.ctx.workspaceState.update(this.stateKey(), m.state); break;
      case 'server': await vscode.commands.executeCommand('pecten.server'); break;
      case 'window':
        this.panel.reveal();
        await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
        break;
      case 'browser': await vscode.env.openExternal(vscode.Uri.parse(this.proxy.publicOrigin + m.path)); break;
      case 'source': {
        const file = this.routes.find(r => r.path === m.path)?.file;
        if (file) await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.One });
        break;
      }
    }
  }

  private async init(): Promise<void> {
    this.post({
      type: 'init', origin: this.proxy.origin,
      label: this.source.kind === 'url' ? this.proxy.publicOrigin : path.basename(this.source.root),
      routes: (await this.scan()).map(r => ({ path: r.path, dynamic: r.dynamic, source: !!r.file })),
      state: this.ctx.workspaceState.get(this.stateKey()),
    });
    this.follow(vscode.window.activeTextEditor);
  }

  /** Señala en el panel la página del archivo que se está editando. */
  private follow(editor: vscode.TextEditor | undefined): void {
    if (!editor) return;
    const file = editor.document.uri.fsPath.replace(/\.cshtml\.cs$|\.razor\.(cs|css)$/i, m => m.replace(/\.(cs|css)$/i, ''));
    this.post({ type: 'active', routes: this.routes.filter(r => r.file === file).map(r => r.path) });
  }

  private onFile(uri: vscode.Uri, listChanged = false): void {
    const rel = path.relative(this.folder.uri.fsPath, uri.fsPath);
    if (/(^|[\\/])(node_modules|\.[^\\/]+|bin|obj)[\\/]/.test(rel)) return;
    if (listChanged && /\.(html?|cshtml|razor|astro|vue|svelte|mdx?|[tj]sx?)$|Controller\.cs$/i.test(rel)) {
      clearTimeout(this.rescan);
      this.rescan = setTimeout(() => void this.init(), 500);
    }
    // Si el servidor ya recarga solo, Pecten no recarga encima.
    if (this.proxy.hot) return;
    if (!/\.(html?|css|m?js|json|cshtml|razor|php|twig|blade|ejs|hbs|pug|liquid|tmpl|gohtml|templ|svg|png|jpe?g|webp|avif|gif|woff2?)$/i.test(rel)) return;
    this.changed.add(path.extname(rel).toLowerCase());
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.post({ type: [...this.changed].every(e => e === '.css') ? 'css' : 'reload' });
      this.changed.clear();
    }, 120);
  }

  private post(m: unknown): void { if (!this.closed) void this.panel.webview.postMessage(m); }

  private html(media: vscode.Uri): string {
    const w = this.panel.webview, nonce = randomBytes(16).toString('base64');
    const uri = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
    return `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-src http: https:">
<link rel="stylesheet" href="${uri('panel.css')}"></head><body><div id="app"></div><script nonce="${nonce}" src="${uri('panel.js')}"></script></body></html>`;
  }
}
