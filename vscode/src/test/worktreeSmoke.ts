// In a window opened on a PR-head worktree the map created, the map opens by itself and files open as real files.
import * as vscode from 'vscode';

export async function run(): Promise<void> {
  const pr = Number(process.env.PRG_PR);
  await vscode.extensions.getExtension('gurvinder-singh-yadav.drishti')!.activate();
  const debug = (m?: any) => vscode.commands.executeCommand<any>('drishti.debug', m);
  let state: any;
  for (let i = 0; i < 60 && !state?.ok; i++) { await new Promise(r => setTimeout(r, 1000)); try { state = await debug(); } catch { state = null; } }
  const folder = vscode.workspace.workspaceFolders![0].uri.fsPath;
  await debug({ type: 'open', path: process.env.PRG_FILE || String(state.firstChanged).split('::')[0], line: Number(process.env.PRG_LINE) || 1 });
  const ed = vscode.window.activeTextEditor;
  const steps = { title: state?.title, nodes: state?.nodes, opened: ed ? { scheme: ed.document.uri.scheme, inWorktree: ed.document.uri.fsPath.startsWith(folder), line: ed.selection.active.line + 1 } : null };
  console.log('WTSMOKE ' + JSON.stringify(steps));
  if (steps.title !== `PR #${pr} Change Map` || steps.opened?.scheme !== 'file' || !steps.opened.inWorktree) throw new Error('worktree smoke checks failed');
}
