import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { currentBranchPr, listOpenPrs, PrSummary } from './github';
import { ChangeMapPanel, git, Target, worktreeMarker } from './panel';
import { log, showLog } from './env';
import { initMetrics, metric, metricsFile, summary, timed } from './metrics';

/** Read-only view of a file at the PR head, for when the working tree is on another commit. */
class HeadFileProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const q = new URLSearchParams(uri.query);
    const repo = q.get('repo') || '', sha = q.get('sha') || '';
    return git(repo, ['show', `${sha}:${uri.path.replace(/^\//, '')}`]);
  }
}

async function repoRootOf(dir: string): Promise<string | null> {
  try {
    return (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
  } catch (err: any) {
    log(`not a git repo: ${dir} (${err.message})`);
    return null;
  }
}

/** Repos one level below `dir` (for a folder like ~/Documents/GitHub that holds many repos). */
async function childRepos(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const sub = path.join(dir, e.name);
    if (await fs.stat(path.join(sub, '.git')).then(() => true, () => false)) out.push(sub);
  }
  return out;
}

async function candidateRepos(): Promise<string[]> {
  const found: string[] = [];
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active?.scheme === 'file') {
    const root = await repoRootOf(path.dirname(active.fsPath));
    if (root) found.push(root);
  }
  for (const f of vscode.workspace.workspaceFolders || []) {
    if (f.uri.scheme !== 'file') continue;
    const root = await repoRootOf(f.uri.fsPath);
    if (root) found.push(root);
    else found.push(...(await childRepos(f.uri.fsPath)));
  }
  return [...new Set(found)];
}

async function chooseFolder(): Promise<string | null> {
  const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Use this repository', title: 'Drishti: choose the repository the PR is in' });
  if (!picked?.[0]) return null;
  const root = await repoRootOf(picked[0].fsPath);
  if (!root) {
    vscode.window.showErrorMessage(`Drishti: ${picked[0].fsPath} is not inside a git repository.`, 'Show log').then(c => c && showLog());
  }
  return root;
}

async function pickRepo(): Promise<string | null> {
  const repos = await timed('repo_discovery', {}, candidateRepos);
  log(`candidate repos: ${repos.join(', ') || '(none)'}`);
  if (repos.length === 1) return repos[0];
  if (!repos.length) return chooseFolder();
  const other = { label: '$(folder-opened) Choose another folder…', description: '' };
  const pick = await vscode.window.showQuickPick([...repos.map(r => ({ label: path.basename(r), description: r })), other], { placeHolder: 'Which repository is the PR in?', matchOnDescription: true });
  if (!pick) return null;
  return pick === other ? chooseFolder() : pick.description;
}

function ago(iso: string): string {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

type PrItem = vscode.QuickPickItem & { pr?: number };

/** Picker of the most recently opened PRs (current branch's PR first); typing a number opens that PR. */
async function pickPr(repo: string): Promise<number | null> {
  const qp = vscode.window.createQuickPick<PrItem>();
  qp.title = `Drishti · ${path.basename(repo)}`;
  qp.placeholder = 'Pick a recently opened PR, or type a PR number';
  qp.matchOnDescription = true;
  qp.matchOnDetail = true;
  qp.busy = true;
  let listed: PrItem[] = [];
  const typedItem = (): PrItem[] => {
    const v = qp.value.trim().replace(/^#/, '');
    if (!/^\d+$/.test(v) || listed.some(i => i.pr === Number(v))) return [];
    return [{ label: `$(git-pull-request) Open PR #${v}`, description: 'typed number', pr: Number(v), alwaysShow: true }];
  };
  const refresh = () => { qp.items = [...typedItem(), ...listed]; };
  qp.onDidChangeValue(refresh);
  qp.show();
  Promise.all([
    timed('pr_list', { repo: path.basename(repo) }, () => listOpenPrs(repo)).catch(err => { log(`gh pr list failed: ${err.message}`); return [] as PrSummary[]; }),
    timed('current_branch_pr', {}, () => currentBranchPr(repo)),
  ])
    .then(([prs, current]) => {
      const item = (p: PrSummary, mine: boolean): PrItem => ({
        label: `${mine ? '$(git-branch) ' : ''}#${p.number} ${p.title}`,
        description: `${p.author}${p.isDraft ? ' · draft' : ''}`,
        detail: `${p.branch} · opened ${ago(p.createdAt)}${mine ? ' · your current branch' : ''}`,
        pr: p.number,
      });
      const cur = current ? prs.find(p => p.number === current) : undefined;
      listed = [
        ...(cur ? [item(cur, true)] : current ? [{ label: `$(git-branch) #${current}`, detail: 'your current branch', pr: current }] : []),
        ...(prs.length ? [{ label: 'Recently opened', kind: vscode.QuickPickItemKind.Separator } as PrItem] : []),
        ...prs.filter(p => p.number !== current).map(p => item(p, false)),
      ];
      if (!prs.length && !current) qp.placeholder = 'No open PRs found with gh. Type a PR number';
      qp.busy = false;
      refresh();
    });
  return new Promise(resolve => {
    let done = false;
    qp.onDidAccept(() => {
      const sel = qp.selectedItems[0] || qp.activeItems[0];
      const typed = qp.value.trim().replace(/^#/, '');
      const pr = sel?.pr ?? (/^\d+$/.test(typed) ? Number(typed) : undefined);
      if (!pr) return;
      done = true; resolve(pr); qp.hide();
    });
    qp.onDidHide(() => { if (!done) resolve(null); qp.dispose(); });
  });
}

type BaseItem = vscode.QuickPickItem & { base?: string; other?: boolean };

/** Base for a local self-review: the remote default branch first, then other remote branches, HEAD (uncommitted only) or any ref. */
async function pickBase(repo: string): Promise<{ base: string; label: string } | null> {
  const branch = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'HEAD')).trim();
  const def = (await git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')).trim();
  const remotes = (await git(repo, ['for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', 'refs/remotes/origin']).catch(() => ''))
    .split('\n').map(s => s.trim()).filter(r => r && r !== 'origin/HEAD' && r !== 'origin');
  const preferred = [def, 'origin/develop', 'origin/main', 'origin/master'].filter((r, i, a) => r && remotes.includes(r) && a.indexOf(r) === i);
  const items: BaseItem[] = [
    ...preferred.map(r => ({ label: `$(git-merge) ${r}`, description: r === def ? 'default branch' : '', detail: `Everything on ${branch} (committed and uncommitted) since it forked from ${r}`, base: r })),
    { label: '$(edit) Uncommitted changes only', description: 'vs HEAD', detail: 'Only what you have not committed yet', base: 'HEAD' },
    { label: 'Other branches', kind: vscode.QuickPickItemKind.Separator },
    ...remotes.filter(r => !preferred.includes(r)).slice(0, 30).map(r => ({ label: r, base: r })),
    { label: '$(pencil) Type a branch, tag or commit…', other: true },
  ];
  const pick = await vscode.window.showQuickPick(items, { title: `Self-review · ${path.basename(repo)} · ${branch}`, placeHolder: 'Compare your working tree against…', matchOnDescription: true });
  if (!pick) return null;
  let base = pick.base;
  if (pick.other) {
    base = (await vscode.window.showInputBox({ prompt: 'Base branch, tag or commit', value: def || 'origin/develop' }))?.trim();
    if (!base) return null;
    try { await git(repo, ['rev-parse', '--verify', `${base}^{commit}`]); } catch { vscode.window.showErrorMessage(`Drishti: ${base} is not a branch, tag or commit here.`); return null; }
  }
  return base ? { base, label: branch } : null;
}

/**
 * This window is a PR-head worktree the map created ("Open in editor" → separate worktree): open the same map here.
 * Its repo is the worktree itself, which sits at the PR head, so files open as real files with go to definition.
 */
async function openWorktreeMap(ctx: vscode.ExtensionContext) {
  const root = path.join(ctx.globalStorageUri.fsPath, 'worktrees');
  for (const f of vscode.workspace.workspaceFolders || []) {
    if (path.dirname(f.uri.fsPath) !== root) continue;
    try {
      const m = JSON.parse(await fs.readFile(worktreeMarker(f.uri.fsPath), 'utf8'));
      metric({ name: 'worktree_window', target: m.target?.kind });
      await ChangeMapPanel.open(ctx, f.uri.fsPath, m.target as Target);
    } catch (err: any) {
      log(`worktree window: no map to open for ${f.uri.fsPath}: ${err.message || err}`);
    }
  }
}

export function activate(ctx: vscode.ExtensionContext) {
  initMetrics(ctx.globalStorageUri.fsPath);
  metric({ name: 'activate', version: ctx.extension.packageJSON.version });
  void openWorktreeMap(ctx);
  ctx.subscriptions.push(
    vscode.commands.registerCommand('drishti.diagnostics', async () => {
      const doc = await vscode.workspace.openTextDocument({ content: await summary(), language: 'plaintext' });
      await vscode.window.showTextDocument(doc, { preview: true });
      showLog();
    }),
    vscode.commands.registerCommand('drishti.openMetrics', async () => {
      await vscode.window.showTextDocument(vscode.Uri.file(metricsFile()));
    }),
    vscode.workspace.registerTextDocumentContentProvider('drishti', new HeadFileProvider()),
    vscode.commands.registerCommand('drishti.open', async () => {
      const repo = await pickRepo();
      if (!repo) return;
      const pr = await pickPr(repo);
      if (pr) await ChangeMapPanel.open(ctx, repo, pr);
    }),
    // Hidden: open a PR without prompts (scripts and the smoke test), and inspect the open panel.
    vscode.commands.registerCommand('drishti.reviewLocal', async () => {
      const repo = await pickRepo();
      if (!repo) return;
      const b = await pickBase(repo);
      if (b) await ChangeMapPanel.open(ctx, repo, { kind: 'local', base: b.base, label: b.label });
    }),
    vscode.commands.registerCommand('drishti.openFor', (repo: string, target: number | Target) => ChangeMapPanel.open(ctx, repo, target)),
    vscode.commands.registerCommand('drishti.debug', async (message?: any) => {
      if (message === 'candidates') return candidateRepos();
      if (message === 'summary') return summary();
      if (message && typeof message === 'object' && message.type === 'prs') return listOpenPrs(message.repo);
      const p = ChangeMapPanel.current;
      if (!p) return null;
      return message ? p.simulate(message) : p.debugState();
    }),
    vscode.commands.registerCommand('drishti.refresh', async () => {
      if (ChangeMapPanel.active) await ChangeMapPanel.active.load();
      else vscode.window.showInformationMessage('Drishti: open a PR first.');
    }),
  );
}

export function deactivate() {}
