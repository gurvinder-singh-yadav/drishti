// One webview panel per PR or per local self-review: runs drishti, renders template.html, serves diffs and code on demand,
// keeps page state and the pending GitHub review, and carries review threads with Claude sessions over the agent-bus.

import * as vscode from 'vscode';
import { execFile, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PendingItem, ReviewEvent, submitReview } from './github';
import { log, toolEnv } from './env';
import { metric, timed } from './metrics';
import { repoName } from './github';
import { PrmapServer } from './serve';
import { AGENT, busCall, ClaudeState, ClaudeThread, listenerPrompt, SESSION_AGENT } from './claude';

/** What a panel shows: a GitHub PR, or the working tree of a local branch against a base ref (no PR needed). */
export type Target = { kind: 'pr'; pr: number } | { kind: 'local'; base: string; label: string };

/** UI preferences shared by every PR; everything else the page stores is per PR. */
const GLOBAL_KEYS = new Set(['prg.filters2', 'prg.sort', 'prg.index', 'prg.pin']);
const EVENTS: ReviewEvent[] = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'];

interface PendingState { headSha: string; items: PendingItem[] }

export function git(cwd: string, args: string[], extraEnv: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: { ...toolEnv(), ...extraEnv }, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)));
  });
}

/**
 * A commit object holding the working tree as it is now (committed + staged + unstaged + untracked, minus ignored),
 * built through a temporary copy of the index: the real index, stash and working tree are never touched.
 * Returns HEAD itself when nothing is uncommitted.
 */
export async function snapshotWorkingTree(repo: string): Promise<string> {
  const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  const realIndex = path.resolve(repo, (await git(repo, ['rev-parse', '--git-path', 'index'])).trim());
  const tmp = path.join(os.tmpdir(), `drishti-index-${process.pid}-${Date.now()}`);
  try {
    await fs.copyFile(realIndex, tmp).catch(() => undefined); // keeps git's stat cache: no full rehash
    const env = { GIT_INDEX_FILE: tmp, GIT_AUTHOR_NAME: 'drishti', GIT_AUTHOR_EMAIL: 'drishti@localhost',
      GIT_COMMITTER_NAME: 'drishti', GIT_COMMITTER_EMAIL: 'drishti@localhost' };
    await git(repo, ['add', '-A'], env);
    const tree = (await git(repo, ['write-tree'], env)).trim();
    if (tree === (await git(repo, ['rev-parse', 'HEAD^{tree}'])).trim()) return head;
    return (await git(repo, ['commit-tree', tree, '-p', head, '-m', 'drishti: working tree snapshot'], env)).trim();
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/** `<worktree>.drishti.json`, next to a worktree the map created. */
export const worktreeMarker = (dir: string) => `${dir}.drishti.json`;

export class ChangeMapPanel {
  private static panels = new Map<string, ChangeMapPanel>();
  static active: ChangeMapPanel | undefined;

  private data: any = null;
  private diffs: Record<string, string> | null = null;
  private loading: Promise<void> | null = null;
  /** The open being measured; completed when the page reports its first laid-out view. */
  private openRecord: Record<string, unknown> | null = null;
  private pingTimer: NodeJS.Timeout | undefined;
  /** Code index at the PR head (whole files, definitions, usages); started on first use. */
  private server: PrmapServer | null = null;
  private ping = { seq: 0, sentAt: 0, waiting: false, firstMissedAt: 0 };
  private busTimer: NodeJS.Timeout | undefined;
  private busPolling = false;

  private constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly repoRoot: string,
    private readonly target: Target,
    private readonly panel: vscode.WebviewPanel,
  ) {
    panel.onDidDispose(() => {
      clearInterval(this.pingTimer);
      clearInterval(this.busTimer);
      this.server?.dispose();
      ChangeMapPanel.panels.delete(this.key);
      if (ChangeMapPanel.active === this) ChangeMapPanel.active = undefined;
    });
    panel.onDidChangeViewState(e => { if (e.webviewPanel.active) ChangeMapPanel.active = this; });
    panel.webview.onDidReceiveMessage(m => this.onMessage(m));
    // Every 5 s ask the page to answer; no answer means its main thread is blocked (a freeze), and we record how long.
    this.pingTimer = setInterval(() => this.sendPing(), 5000);
    // Replies from Claude sessions on the review channel (the bus is pull-based).
    this.busTimer = setInterval(() => this.pollBus(), 2000);
  }

  private get pr() { return this.target.kind === 'pr' ? this.target.pr : 0; }
  private get isLocal() { return this.target.kind === 'local'; }
  /** "PR #123" or "Self-review · feature/x". */
  get name() { return this.target.kind === 'pr' ? `PR #${this.target.pr}` : `Self-review · ${this.target.label}`; }
  private get idPart() {
    return this.target.kind === 'pr' ? `pr-${this.target.pr}` : `local-${this.target.base.replace(/[^A-Za-z0-9._-]+/g, '_')}`;
  }

  private sendPing() {
    if (!this.panel.visible || !this.data) return;
    const now = Date.now();
    if (this.ping.waiting) {
      if (!this.ping.firstMissedAt) this.ping.firstMissedAt = this.ping.sentAt;
      log(`webview has not answered for ${now - this.ping.firstMissedAt} ms`);
      return;
    }
    this.ping = { ...this.ping, seq: this.ping.seq + 1, sentAt: now, waiting: true };
    this.panel.webview.postMessage({ type: 'ping', id: this.ping.seq });
  }

  private onPong() {
    const now = Date.now();
    if (this.ping.firstMissedAt) metric({ name: 'webview_unresponsive', ms: now - this.ping.firstMissedAt, pr: this.pr });
    else if (now - this.ping.sentAt > 1000) metric({ name: 'webview_slow_pong', ms: now - this.ping.sentAt, pr: this.pr });
    this.ping = { ...this.ping, waiting: false, firstMissedAt: 0 };
  }

  static async open(ctx: vscode.ExtensionContext, repoRoot: string, target: Target | number): Promise<void> {
    const t: Target = typeof target === 'number' ? { kind: 'pr', pr: target } : target;
    const idPart = t.kind === 'pr' ? `pr-${t.pr}` : `local-${t.base.replace(/[^A-Za-z0-9._-]+/g, '_')}`;
    const key = `${repoRoot}#${idPart}`;
    const existing = ChangeMapPanel.panels.get(key);
    if (existing) { existing.panel.reveal(); if (t.kind === 'local') await existing.load(); return; }
    const title = t.kind === 'pr' ? `PR #${t.pr} Change Map` : `Self-review · ${t.label}`;
    const panel = vscode.window.createWebviewPanel('drishti', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')],
    });
    const p = new ChangeMapPanel(ctx, repoRoot, t, panel);
    ChangeMapPanel.panels.set(key, p);
    ChangeMapPanel.active = p;
    await p.load();
  }

  private get key() { return `${this.repoRoot}#${this.idPart}`; }
  private get outDir() {
    const id = crypto.createHash('sha1').update(this.repoRoot).digest('hex').slice(0, 10);
    return vscode.Uri.joinPath(this.ctx.globalStorageUri, `${path.basename(this.repoRoot)}-${id}`, this.idPart).fsPath;
  }

  /** Runs drishti and (re)renders the page. */
  load(): Promise<void> {
    if (!this.loading) this.loading = this.doLoad().finally(() => { this.loading = null; });
    return this.loading;
  }

  private async doLoad() {
    this.panel.webview.html = `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:24px">Building the change map for ${this.name}…</body></html>`;
    const t0 = Date.now(), rec: Record<string, unknown> = { name: 'open', pr: this.pr, local: this.isLocal, repo: path.basename(this.repoRoot) };
    try {
      const stages = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `${this.name} Change Map`, cancellable: true },
        (progress, token) => this.runPrmap(progress, token),
      );
      rec.drishtiMs = Date.now() - t0;
      rec.stages = Object.entries(stages).map(([k, v]) => `${k}=${v}`).join(' ');
      let t = Date.now();
      let raw = await fs.readFile(path.join(this.outDir, 'graph.json'), 'utf8');
      this.data = JSON.parse(raw);
      if (this.target.kind === 'local') {
        // drishti's local mode has no PR: name it after the branch and base for the page header.
        Object.assign(this.data.pr, { title: `Self-review: ${this.target.label} vs ${this.target.base}`, head: this.target.label, base: this.target.base });
        raw = JSON.stringify(this.data);
      }
      this.server?.dispose();
      this.server = null;
      rec.readMs = Date.now() - t; rec.graphBytes = raw.length;
      rec.nodes = this.data.nodes.length; rec.edges = this.data.edges.length;
      this.diffs = null;
      await this.checkPendingHead();
      this.panel.title = this.isLocal ? this.name : `${this.name} Change Map`;
      t = Date.now();
      const html = await this.html(raw);
      rec.htmlMs = Date.now() - t;
      this.openRecord = { ...rec, t0 };
      this.panel.webview.html = html;
      // If the page never reports its first view, record the open anyway (that itself is the clue).
      setTimeout(() => this.finishOpen(null), 60000);
    } catch (err: any) {
      metric({ ...rec, name: 'open', ms: Date.now() - t0, ok: false, error: String(err.message || err).slice(0, 400) });
      log(`build failed for ${this.name}: ${err.message || err}`);
      const text = String(err.message || err).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
      this.panel.webview.html = `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:24px"><h3>Could not build the change map</h3><pre style="white-space:pre-wrap">${text}</pre><p>Check that <code>gh auth status</code> works in this repo, then run “Drishti: Refresh”.</p></body></html>`;
    }
  }

  private async drishtiBin(): Promise<string> {
    const configured = vscode.workspace.getConfiguration('drishti').get<string>('drishtiPath');
    if (configured) return configured;
    const bundled = vscode.Uri.joinPath(this.ctx.extensionUri, 'bin', 'drishti').fsPath;
    await fs.chmod(bundled, 0o755).catch(() => undefined);
    return bundled;
  }

  private finishOpen(firstViewMs: number | null) {
    const r = this.openRecord;
    if (!r) return;
    this.openRecord = null;
    const { t0, ...rest } = r as any;
    metric({ ...rest, name: 'open', ms: Date.now() - t0, firstViewMs, ok: firstViewMs !== null });
  }

  /** GitHub owner/name of the repo, cached (saves one `gh` call per open). */
  private async ghRepo(): Promise<string | null> {
    const cache = this.ctx.globalState.get<Record<string, string>>('drishti.ghRepo', {});
    if (cache[this.repoRoot]) return cache[this.repoRoot];
    const name = await timed('gh_repo_name', {}, () => repoName(this.repoRoot)).catch(() => null);
    if (name) await this.ctx.globalState.update('drishti.ghRepo', { ...cache, [this.repoRoot]: name });
    return name;
  }

  /** Runs drishti, showing its live stage in the progress notice; returns stage → ms. */
  private async runPrmap(progress: vscode.Progress<{ message?: string }>, token: vscode.CancellationToken): Promise<Record<string, number>> {
    await fs.mkdir(this.outDir, { recursive: true });
    const bin = await this.drishtiBin();
    const ghRepo = this.isLocal ? null : await this.ghRepo();
    const label: Record<string, string> = {
      meta: 'reading the PR from GitHub', fetch: 'fetching the PR commits', git: 'listing changed files', parse: 'parsing code',
      symbols: 'diffing changed symbols', edges: 'linking callers', threads: 'loading review threads', write: 'writing the graph',
    };
    let args: string[];
    if (this.target.kind === 'local') {
      progress.report({ message: 'snapshotting your working tree…' });
      const t = Date.now();
      const head = await snapshotWorkingTree(this.repoRoot);
      const base = (await git(this.repoRoot, ['merge-base', this.target.base, head])).trim();
      metric({ name: 'local_snapshot', ms: Date.now() - t, base: this.target.base });
      args = ['--repo', this.repoRoot, '--base', base, '--head', head, '--out-dir', this.outDir];
    } else {
      args = ['--repo', this.repoRoot, '--pr', String(this.pr), '--out-dir', this.outDir, ...(ghRepo ? ['--gh-repo', ghRepo] : [])];
    }
    log(`drishti ${bin} ${args.join(' ')}`);
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd: this.repoRoot, env: toolEnv() });
      const stages: Record<string, number> = {};
      let stderr = '', buf = '', stage = 'start', stageAt = Date.now(), lastSlowLog = 0;
      const onLine = (line: string) => {
        log(`drishti: ${line}`);
        const st = /^drishti-stage-start (\S+)/.exec(line), en = /^drishti-stage-end (\S+) (\d+)/.exec(line);
        if (st) { stage = st[1]; stageAt = Date.now(); lastSlowLog = 0; progress.report({ message: `${label[stage] || stage}…` }); }
        if (en) { stages[en[1]] = Number(en[2]); metric({ name: 'drishti_stage', stage: en[1], ms: Number(en[2]), pr: this.pr }); }
        if (line.startsWith('drishti-note')) metric({ name: 'drishti_note', note: line.slice(11), pr: this.pr });
      };
      child.stderr.on('data', d => {
        stderr += d; buf += d;
        const lines = buf.split('\n'); buf = lines.pop() || '';
        lines.filter(Boolean).forEach(onLine);
      });
      // Watchdog: say which stage is slow (in the notice, the log and the metrics) instead of looking hung.
      const watchdog = setInterval(() => {
        const secs = Math.round((Date.now() - stageAt) / 1000);
        if (secs >= 10) progress.report({ message: `${label[stage] || stage}… ${secs}s` });
        for (const mark of [15, 30, 60, 120, 300]) {
          if (secs >= mark && lastSlowLog < mark) { lastSlowLog = mark; metric({ name: 'drishti_slow_stage', stage, secs: mark, pr: this.pr }); }
        }
        if (secs >= 600) { child.kill(); }
      }, 1000);
      token.onCancellationRequested(() => { metric({ name: 'drishti_cancelled', stage, pr: this.pr }); child.kill(); });
      child.on('error', err => { clearInterval(watchdog); reject(err); });
      child.on('close', code => {
        clearInterval(watchdog);
        if (buf) onLine(buf);
        if (code === 0) return resolve(stages);
        metric({ name: 'drishti_failed', stage, code, pr: this.pr, error: stderr.trim().split('\n').pop()?.slice(0, 300) });
        reject(new Error(stderr.split('\n').filter(l => !l.startsWith('drishti-stage')).join('\n').trim() || `drishti stopped during "${stage}" (exit ${code})`));
      });
    });
  }

  private async html(graphJson: string): Promise<string> {
    const w = this.panel.webview;
    const media = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'media', f)).toString();
    let html = await fs.readFile(vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'template.html').fsPath, 'utf8');
    const swap = (from: string | RegExp, to: string) => {
      const before = html;
      html = html.replace(from, () => to);
      if (html === before) throw new Error(`template.html changed: could not find ${from}`);
    };
    swap('<script src="https://cdnjs.cloudflare.com/ajax/libs/cytoscape/3.30.2/cytoscape.min.js"></script>', `<script src="${media('cytoscape.min.js')}"></script>`);
    swap('<script src="https://cdnjs.cloudflare.com/ajax/libs/elkjs/0.9.3/elk.bundled.js"></script>',
      `<meta id="host-elk-worker" data-src="${media('elk-worker.min.js')}"><script src="${media('elk-api.js')}"></script>`);
    swap(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/cytoscape-elk[^"]*"><\/script>/, '');
    const nonce = crypto.randomBytes(16).toString('base64');
    html = html.replace(/<script(?=[\s>])/g, `<script nonce="${nonce}"`);
    const state = { ...this.ctx.globalState.get<Record<string, string>>('drishti.ui', {}), ...this.ctx.workspaceState.get<Record<string, string>>(this.stateKey, {}),
      '__claude': JSON.stringify(this.claudeView()) };
    const safe = (s: string) => s.replace(/<\//g, '<\\/');
    html = html
      .replace('__TITLE__', () => `${this.name} Change Map`)
      .replace('__HOST_STATE__', () => safe(JSON.stringify(state)))
      .replace('__DATA__', () => safe(graphJson));
    const csp = [
      `default-src 'none'`,
      `img-src ${w.cspSource} data:`,
      `style-src ${w.cspSource} 'unsafe-inline' https://fonts.googleapis.com`,
      `font-src https://fonts.gstatic.com`,
      `script-src 'nonce-${nonce}' ${w.cspSource}`,
      `connect-src ${w.cspSource}`,
      `worker-src blob:`,
    ].join('; ');
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;padding:0}</style></head><body>${html}</body></html>`;
  }

  // ---------- state
  private get stateKey() { return `drishti.state.${this.key}`; }
  private get pendingKey() { return `drishti.pending.${this.key}`; }
  private pending(): PendingState { return this.ctx.workspaceState.get<PendingState>(this.pendingKey, { headSha: '', items: [] }); }
  private async savePending(p: PendingState) { await this.ctx.workspaceState.update(this.pendingKey, p); }
  private postPending() { this.panel.webview.postMessage({ type: 'pending', items: this.pending().items }); }

  /** New commits since the review was started: keep the comments, tell the user lines may have moved. */
  private async checkPendingHead() {
    if (this.isLocal) return;
    const p = this.pending(), head = this.data.pr.sha_full;
    if (p.items.length && p.headSha && p.headSha !== head) {
      vscode.window.showWarningMessage(`${this.name} has new commits since you started this review. Your ${p.items.length} pending comment(s) were kept; check their lines before submitting.`);
    }
    if (p.headSha !== head) await this.savePending({ ...p, headSha: head });
  }

  private async codeIndex(): Promise<PrmapServer> {
    if (!this.server) this.server = new PrmapServer(await this.drishtiBin(), this.repoRoot, this.data.pr.sha_full, this.pr);
    return this.server;
  }

  /** New-side line numbers that the PR adds or changes in `rel` (from the per-symbol and per-file diffs). */
  private async addedLines(rel: string): Promise<number[]> {
    const diffs = await this.getDiffs(), lines = new Set<number>();
    for (const [id, d] of Object.entries(diffs)) {
      if (id !== `file:${rel}` && !id.startsWith(`${rel}::`)) continue;
      let n = 0;
      for (const l of d.split('\n')) {
        const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
        if (h) { n = Number(h[1]); continue; }
        if (!n || l.startsWith('+++') || l.startsWith('---')) continue;
        if (l.startsWith('+')) lines.add(n++);
        else if (!l.startsWith('-') && !l.startsWith('\\')) n++;
      }
    }
    return [...lines].sort((a, b) => a - b);
  }

  // ---------- Claude conversations (agent-bus)
  private get claudeKey() { return `drishti.claude.${this.key}`; }
  private claude(): ClaudeState {
    const label = this.target.kind === 'pr' ? `pr-${this.target.pr}` : this.target.label;
    return this.ctx.workspaceState.get<ClaudeState>(this.claudeKey, { channel: `review/${path.basename(this.repoRoot)}/${label}`, lastId: -1, threads: [], feed: [] });
  }
  private async saveClaude(st: ClaudeState) { await this.ctx.workspaceState.update(this.claudeKey, st); }
  private claudeView() {
    const st = this.claude();
    const what = `${path.basename(this.repoRoot)} (${this.name})`;
    return { channel: st.channel, threads: st.threads, feed: st.feed.slice(-50), agent: AGENT, sessionAgent: SESSION_AGENT, prompt: listenerPrompt(st.channel, what) };
  }
  private postClaude() { this.panel.webview.postMessage({ type: 'claude', ...this.claudeView() }); }

  /** The code a thread is about: the symbol's diff if it has one, else the lines around `line` at the head. */
  private async threadContext(rel: string, line: number | null, nodeId?: string | null): Promise<string> {
    if (nodeId) {
      const d = (await this.getDiffs())[nodeId];
      if (d) return '```diff\n' + d.split('\n').slice(0, 80).join('\n') + '\n```';
    }
    if (!line) return '';
    try {
      const f = await (await this.codeIndex()).request('file', { path: rel });
      const lines: string[] = f.content.split('\n');
      const a = Math.max(1, line - 8), b = Math.min(lines.length, line + 8);
      return '```\n' + lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(5)}${a + i === line ? ' >' : '  '} ${l}`).join('\n') + '\n```';
    } catch { return ''; }
  }

  private async askClaude(m: any): Promise<ClaudeThread[]> {
    const body = String(m.body || '').trim();
    if (!body) throw new Error('Write the message first.');
    const st = this.claude();
    let th = m.threadId ? st.threads.find(t => t.id === m.threadId) : undefined;
    const head = this.data?.pr?.sha_full?.slice(0, 9) || '';
    let text: string;
    if (th) {
      text = `[Drishti · ${this.name} · thread ${th.id}] Follow-up on ${th.path}${th.line ? ':' + th.line : ''} (${th.label}):\n\n${body}`;
    } else {
      const rel = this.safeRelPath(m.path), line = Number(m.line) || null;
      const n = m.nodeId ? this.data.nodes.find((x: any) => x.id === m.nodeId) : null;
      th = { id: `T${st.threads.length + 1}`, path: rel, line, side: m.side, nodeId: m.nodeId || null, label: n?.label || path.basename(rel),
        messages: [], requestIds: [], waiting: false };
      st.threads.push(th);
      const range = this.target.kind === 'local' ? `${this.target.base} → working tree (${head})` : `${this.name} at ${head}`;
      text = [
        `[Drishti · ${path.basename(this.repoRoot)} · ${range} · thread ${th.id}]`,
        `File: ${rel}${line ? ':' + line : ''}${n ? ` (${n.kind} ${n.label})` : ''}`,
        await this.threadContext(rel, line, m.nodeId),
        `Comment: ${body}`,
        `Reply with agent-bus reply(request_id=<this message's request_id>, from_agent="${SESSION_AGENT}", body=...). If you change code, list the files.`,
      ].filter(Boolean).join('\n\n');
    }
    const r = await busCall(this.busScript, { op: 'ask', channel: st.channel, from: AGENT, body: text });
    th.requestIds.push(r.request_id);
    th.messages.push({ from: 'you', body, at: new Date().toISOString(), mine: true });
    th.waiting = true;
    if (st.lastId < 0) st.lastId = Math.max(0, Number(r.id) - 1);
    await this.saveClaude(st);
    metric({ name: 'claude_ask', thread: th.id, followUp: !!m.threadId, pr: this.pr, local: this.isLocal });
    this.pollBus();
    return st.threads;
  }

  private get busScript() { return vscode.Uri.joinPath(this.ctx.extensionUri, 'scripts', 'bus.py').fsPath; }

  /** New messages on the channel: replies go to their thread; anything else lands in the feed. */
  private async pollBus() {
    if (this.busPolling) return;
    const st = this.claude();
    if (st.lastId < 0 || (!st.threads.some(t => t.waiting) && !this.panel.visible)) return;
    this.busPolling = true;
    try {
      const r = await busCall(this.busScript, { op: 'poll', channel: st.channel, agent: AGENT, since: st.lastId });
      if (!r.messages.length) return;
      for (const msg of r.messages) {
        const th = msg.request_id ? st.threads.find(t => t.requestIds.includes(msg.request_id)) : undefined;
        const entry = { from: msg.from, body: msg.body, at: msg.ts, mine: false };
        if (th && msg.kind === 'reply') {
          th.messages.push(entry);
          th.waiting = false;
          const asked = st.threads.indexOf(th);
          metric({ name: 'claude_reply', thread: th.id, from: msg.from, pr: this.pr, local: this.isLocal, asked });
        } else if (msg.kind !== 'ask' || !th) {
          st.feed.push({ ...entry, id: msg.id });
        }
        st.lastId = Math.max(st.lastId, msg.id);
      }
      await this.saveClaude(st);
      this.postClaude();
    } catch (err: any) {
      log(`agent-bus poll failed: ${err.message}`);
    } finally {
      this.busPolling = false;
    }
  }

  private async getDiffs(): Promise<Record<string, string>> {
    if (!this.diffs) {
      const t = Date.now(), raw = await fs.readFile(path.join(this.outDir, 'diffs.json'), 'utf8');
      this.diffs = JSON.parse(raw);
      metric({ name: 'diffs_load', ms: Date.now() - t, bytes: raw.length, pr: this.pr });
    }
    return this.diffs!;
  }

  private safeRelPath(p: unknown): string {
    const rel = path.posix.normalize(String(p || ''));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Invalid path: ${p}`);
    return rel;
  }

  /** How "Open in editor" shows files when the checkout is not at the PR head; asked once per panel. */
  private openMode: 'worktree' | 'readonly' | 'local' | undefined;
  private worktreeNoted = false;

  /** A detached git worktree at the PR head (outside the user's checkout), so language servers see real files. */
  private async headWorktree(head: string): Promise<string> {
    const dir = vscode.Uri.joinPath(this.ctx.globalStorageUri, 'worktrees', `${path.basename(this.repoRoot)}-${this.idPart}`).fsPath;
    const at = (await git(dir, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    if (at === head) return dir;
    if (at) await git(dir, ['-c', 'core.hooksPath=/dev/null', 'checkout', '--detach', '--force', head]);
    else {
      await fs.mkdir(path.dirname(dir), { recursive: true });
      await git(this.repoRoot, ['worktree', 'prune']).catch(() => undefined);
      await git(this.repoRoot, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', '--force', dir, head]);
    }
    // Tells the extension in the worktree's own window which map to open there (kept outside the worktree: no git noise).
    await fs.writeFile(worktreeMarker(dir), JSON.stringify({ repo: this.repoRoot, target: this.target, head }));
    metric({ name: 'worktree', pr: this.pr, reused: !!at });
    return dir;
  }

  private async openFile(relPath: string, line: number) {
    const rel = this.safeRelPath(relPath);
    const head = this.data.pr.sha_full;
    const local = (await git(this.repoRoot, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    const pos = new vscode.Position(Math.max(0, (line || 1) - 1), 0);
    const show = async (uri: vscode.Uri) => {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, selection: new vscode.Range(pos, pos), preview: true });
    };
    const realFile = vscode.Uri.file(path.join(this.repoRoot, rel));
    // Local self-review, or the checkout is the PR head: the real file is the reviewed file.
    if (this.isLocal || local === head) return show(realFile);
    // The file in the checkout is byte-identical to the PR head: open it, language servers work there.
    const [atHead, onDisk] = await Promise.all([
      git(this.repoRoot, ['rev-parse', `${head}:${rel}`]).then(x => x.trim()).catch(() => ''),
      git(this.repoRoot, ['hash-object', '--', rel]).then(x => x.trim()).catch(() => ''),
    ]);
    if (atHead && atHead === onDisk) return show(realFile);

    if (!this.openMode) {
      const pick = await vscode.window.showQuickPick([
        { label: '$(repo-clone) PR head in a separate worktree', description: 'recommended', detail: 'Go to definition and usages work. Your checkout is not touched. Opens a new window the first time.', mode: 'worktree' as const },
        { label: '$(lock) PR head, read-only', detail: 'Fast, but no go to definition (the file is not on disk). Use View file in the map for navigation.', mode: 'readonly' as const },
        { label: '$(file) My checkout', detail: `Language servers work, but the file is from ${local.slice(0, 9)}, not the PR head`, mode: 'local' as const },
      ], { title: `${rel} differs between your checkout and ${this.name}`, placeHolder: 'How should files open from this map?' });
      if (!pick) return;
      this.openMode = pick.mode;
    }
    if (this.openMode === 'local') return show(realFile);
    if (this.openMode === 'readonly') {
      return show(vscode.Uri.from({ scheme: 'drishti', path: '/' + rel, query: new URLSearchParams({ repo: this.repoRoot, sha: head }).toString() }));
    }
    const dir = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Preparing a worktree at ${this.name} head…` }, () => this.headWorktree(head));
    const file = vscode.Uri.file(path.join(dir, rel));
    if (vscode.workspace.getWorkspaceFolder(file)) return show(file);
    // Language servers resolve imports from a workspace folder: show the file in a window on the worktree
    // (the CLI reuses that window when it is already open) at the right line.
    const cli = path.join(vscode.env.appRoot, 'bin', process.platform === 'win32' ? 'code.cmd' : 'code');
    await new Promise<void>((resolve, reject) =>
      execFile(cli, [dir, '--goto', `${file.fsPath}:${line || 1}`], { env: toolEnv() }, err => (err ? reject(new Error(`could not open the worktree window: ${err.message}`)) : resolve())));
    if (!this.worktreeNoted) {
      this.worktreeNoted = true;
      vscode.window.showInformationMessage(`${this.name} head is open in its own window (worktree ${dir}). Files you open from the map go there, with go to definition and usages.`);
    }
  }

  // ---------- messages from the page
  private async onMessage(m: any) {
    const reply = (result?: unknown, error?: string) => this.panel.webview.postMessage({ reqId: m.reqId, result, error });
    const t0 = Date.now();
    try {
      switch (m.type) {
        case 'pong':
          this.onPong();
          return;
        case 'metric': {
          const { type, ...rest } = m;
          metric({ ...rest, name: 'page', metric: m.name, pr: this.pr });
          if (m.name === 'first_view') this.finishOpen(Number(m.ms));
          return;
        }
        case 'ready': {
          this.postPending();
          const st = this.claude();
          if (st.lastId < 0) {
            const r = await busCall(this.busScript, { op: 'last_id', channel: st.channel }).catch(() => null);
            if (r) await this.saveClaude({ ...st, lastId: Number(r.last_id) });
          }
          this.postClaude();
          break;
        }
        case 'store': {
          const k = String(m.key), v = String(m.value ?? '');
          if (GLOBAL_KEYS.has(k)) await this.ctx.globalState.update('drishti.ui', { ...this.ctx.globalState.get('drishti.ui', {}), [k]: v });
          else await this.ctx.workspaceState.update(this.stateKey, { ...this.ctx.workspaceState.get(this.stateKey, {}), [k]: v });
          break;
        }
        case 'code': {
          const rel = this.safeRelPath(m.path);
          const file = await (await this.codeIndex()).request('file', { path: rel });
          reply({ ...file, added: await this.addedLines(rel) });
          break;
        }
        case 'definition':
          reply(await (await this.codeIndex()).request('def', { path: this.safeRelPath(m.path), line: Number(m.line) || 1, name: String(m.name || ''), qualifier: m.qualifier ? String(m.qualifier) : '' }));
          break;
        case 'usages': {
          const q = m.qual
            ? { path: this.safeRelPath(m.path), qual: String(m.qual) }
            : { path: this.safeRelPath(m.path), line: Number(m.line) || 1, name: String(m.name || ''), qualifier: m.qualifier ? String(m.qualifier) : '' };
          reply(await (await this.codeIndex()).request('usages', q));
          break;
        }
        case 'symbols':
          reply(await (await this.codeIndex()).request('symbols', { q: String(m.q || '') }));
          break;
        case 'askClaude':
          reply(await this.askClaude(m));
          break;
        case 'claudeState':
          reply(this.claudeView());
          break;
        case 'setChannel': {
          const ch = String(m.channel || '').trim();
          if (!/^[\w./:@-]{1,120}$/.test(ch)) throw new Error('Use letters, digits and . / : @ - _ only.');
          const st = this.claude();
          await this.saveClaude({ ...st, channel: ch, lastId: -1 });
          const r = await busCall(this.busScript, { op: 'last_id', channel: ch }).catch(() => null);
          if (r) await this.saveClaude({ ...this.claude(), lastId: Number(r.last_id) });
          reply(this.claudeView());
          break;
        }
        case 'copy':
          await vscode.env.clipboard.writeText(String(m.text || ''));
          vscode.window.showInformationMessage('Copied. Paste it into the Claude Code session that should answer this review.');
          break;
        case 'refreshMap':
          setTimeout(() => this.load(), 0);
          break;
        case 'getDiff':
          reply((await this.getDiffs())[String(m.id)] ?? '');
          break;
        case 'open':
          await this.openFile(m.path, Number(m.line) || 1);
          break;
        case 'setOpenMode':
          this.openMode = ['worktree', 'readonly', 'local'].includes(m.mode) ? m.mode : undefined;
          reply(this.openMode);
          break;
        case 'prepareWorktree': {
          const dir = await this.headWorktree(this.data.pr.sha_full);
          reply({ dir, head: (await git(dir, ['rev-parse', 'HEAD'])).trim() });
          break;
        }
        case 'addComment': {
          const line = Number(m.line), body = String(m.body || '').trim();
          if (!Number.isInteger(line) || line < 1) throw new Error('Pick a line in the diff first.');
          if (!body) throw new Error('The comment is empty.');
          const side = m.side === 'LEFT' ? 'LEFT' : 'RIGHT';
          const p = this.pending();
          p.items.push({ id: crypto.randomUUID(), kind: 'comment', body, path: this.safeRelPath(m.path), line, side, nodeId: m.nodeId });
          await this.savePending(p);
          reply(p.items);
          break;
        }
        case 'addReply': {
          const body = String(m.body || '').trim();
          if (!body) throw new Error('The reply is empty.');
          if (!m.threadId) throw new Error('This thread cannot be replied to from here.');
          const p = this.pending();
          p.items.push({ id: crypto.randomUUID(), kind: 'reply', body, path: String(m.path || ''), line: Number(m.line) || null, threadId: String(m.threadId), nodeId: m.nodeId });
          await this.savePending(p);
          reply(p.items);
          break;
        }
        case 'removePending': {
          const p = this.pending();
          p.items = p.items.filter(i => i.id !== m.id);
          await this.savePending(p);
          reply(p.items);
          break;
        }
        case 'discard': {
          const p = this.pending();
          await this.savePending({ ...p, items: [] });
          reply([]);
          break;
        }
        case 'submit':
          reply(await this.submit(m.event, String(m.body || '').trim()));
          break;
      }
      const ms = Date.now() - t0;
      if (ms > 300) metric({ name: 'host_slow', type: m.type, ms, pr: this.pr });
    } catch (err: any) {
      metric({ name: 'host_error', type: m.type, ms: Date.now() - t0, error: String(err.message || err).slice(0, 300), pr: this.pr });
      if (m.reqId) reply(undefined, String(err.message || err));
      else vscode.window.showErrorMessage(`Drishti: ${err.message || err}`);
    }
  }

  /** For the smoke test: page/build health and a message round-trip without the webview. */
  static get current() { return ChangeMapPanel.active; }
  async debugState() {
    const html = this.panel.webview.html;
    const firstChanged = this.data?.nodes?.find((n: any) => n.parent && !n.context)?.id;
    return {
      ok: !!this.data && html.includes('id="pr-data"') && /<script nonce="/.test(html) && html.includes('Content-Security-Policy') && html.includes('host-elk-worker'),
      title: this.panel.title,
      htmlBytes: html.length,
      nodes: this.data?.nodes?.length ?? 0,
      edges: this.data?.edges?.length ?? 0,
      headSha: this.data?.pr?.sha_full,
      firstChanged,
      firstDiffBytes: firstChanged ? ((await this.getDiffs())[firstChanged] || '').length : 0,
      pending: this.pending().items.length,
    };
  }
  async simulate(m: any): Promise<any> {
    const post = this.panel.webview.postMessage.bind(this.panel.webview);
    let captured: any;
    (this.panel.webview as any).postMessage = async (x: any) => { captured = x; return true; };
    try { await this.onMessage({ reqId: 1, ...m }); } finally { (this.panel.webview as any).postMessage = post; }
    return captured;
  }

  private async submit(event: ReviewEvent, body: string): Promise<string> {
    if (this.isLocal) throw new Error('A self-review has no GitHub PR to submit to. Use Ask Claude, or open the PR once it exists.');
    if (!EVENTS.includes(event)) throw new Error(`Unknown review action: ${event}`);
    const p = this.pending();
    if (!p.items.length && !body && event !== 'APPROVE') throw new Error('Add a comment or a summary first.');
    if (!this.data?.pr?.node_id) throw new Error('This map has no PR id. Refresh it and try again.');
    const res = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Submitting your review on ${this.name}` },
      () => timed('submit', { pr: this.pr, event, items: p.items.length }, () => submitReview(this.repoRoot, this.data.pr.node_id, this.data.pr.sha_full, p.items, event, body,
        items => this.savePending({ ...p, items }))),
    );
    await this.savePending({ headSha: p.headSha, items: [] });
    await this.ctx.workspaceState.update(this.stateKey, { ...this.ctx.workspaceState.get(this.stateKey, {}), 'prg.rvsummary': '' });
    const label = event === 'APPROVE' ? 'approval' : event === 'REQUEST_CHANGES' ? 'request for changes' : 'review';
    vscode.window.showInformationMessage(`Submitted your ${label} on ${this.name} with ${res.submitted} comment(s).`, 'Open on GitHub')
      .then(choice => { if (choice) vscode.env.openExternal(vscode.Uri.parse(res.url)); });
    setTimeout(() => this.load(), 500); // show the new threads
    return `Submitted with ${res.submitted} comment(s).`;
  }
}
