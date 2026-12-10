// Smoke test: open a real PR through the panel code, then exercise the host side of the review flow.
// Nothing is sent to GitHub (no submit).
import * as vscode from 'vscode';
import { execFileSync } from 'node:child_process';

export async function run(): Promise<void> {
  const repo = process.env.PRG_REPO!, pr = Number(process.env.PRG_PR);
  const debug = (m?: any) => vscode.commands.executeCommand<any>('drishti.debug', m);
  // Hidden commands are not contributed, so activate the extension explicitly first.
  await vscode.extensions.getExtension('gurvinder-singh-yadav.drishti')!.activate();
  // Repo discovery from the opened folder (a parent folder of many repos must still find them).
  const candidates = await vscode.commands.executeCommand<string[]>('drishti.debug', 'candidates');
  console.log('CANDIDATES ' + (candidates || []).length + ' ' + (candidates || []).slice(0, 5).join(', '));
  if (!candidates?.length) throw new Error('no repos found from the opened folder');
  const prs = await vscode.commands.executeCommand<any[]>('drishti.debug', { type: 'prs', repo });
  console.log('PRS ' + (prs || []).length + ' ' + (prs || []).slice(0, 3).map(p => `#${p.number} ${p.createdAt}`).join(', '));
  if (!prs?.length) throw new Error('no open PRs listed');
  const t0 = Date.now();
  await vscode.commands.executeCommand('drishti.openFor', repo, pr);
  const state = await debug();
  const steps: Record<string, unknown> = { openMs: Date.now() - t0, state };
  if (!state?.ok) throw new Error('panel did not build: ' + JSON.stringify(state));
  // A file the PR changes: PRG_FILE/PRG_LINE, else the first changed symbol's file.
  const file = process.env.PRG_FILE || String(state.firstChanged).split('::')[0], line = Number(process.env.PRG_LINE) || 1;

  const diff = await debug({ type: 'getDiff', id: state.firstChanged });
  steps.getDiff = { bytes: String(diff?.result || '').length, error: diff?.error };
  const bad = await debug({ type: 'addComment', path: 'x.py', line: 0, side: 'RIGHT', body: 'x' });
  steps.rejectsLineZero = bad?.error;
  const traversal = await debug({ type: 'addComment', path: '../etc/passwd', line: 3, side: 'RIGHT', body: 'x' });
  steps.rejectsTraversal = traversal?.error;
  const added = await debug({ type: 'addComment', path: file, line, side: 'RIGHT', body: 'smoke test comment' });
  steps.added = (added?.result || []).length;
  const removed = await debug({ type: 'removePending', id: added.result[0].id });
  steps.afterRemove = (removed?.result || []).length;
  const emptySubmit = await debug({ type: 'submit', event: 'COMMENT', body: '' });
  steps.emptySubmitRefused = emptySubmit?.error;
  const wt = await debug({ type: 'prepareWorktree' });
  steps.worktree = wt?.result ? { atHead: wt.result.head === state.headSha, checkoutBranch: execFileSync('git', ['branch', '--show-current'], { cwd: repo, encoding: 'utf8' }).trim() } : wt?.error;
  await debug({ type: 'setOpenMode', mode: 'readonly' });
  await debug({ type: 'open', path: file, line });
  const ed = vscode.window.activeTextEditor;
  steps.opened = ed ? { scheme: ed.document.uri.scheme, path: ed.document.uri.path, line: ed.selection.active.line + 1, text: ed.document.lineAt(ed.selection.active.line).text.trim() } : null;
  // Let the page lay out, report its first view and answer a ping, then print the diagnostics.
  await new Promise(r => setTimeout(r, 12000));
  console.log('SUMMARY\n' + await vscode.commands.executeCommand<string>('drishti.debug', 'summary'));
  console.log('SMOKE ' + JSON.stringify(steps));
  if (steps.added !== 1 || steps.afterRemove !== 0 || !steps.rejectsLineZero || !steps.rejectsTraversal || !steps.emptySubmitRefused || !steps.opened || !(steps.worktree as any)?.atHead) {
    throw new Error('smoke checks failed');
  }
}
