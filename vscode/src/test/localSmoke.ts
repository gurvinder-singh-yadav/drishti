// Local self-review + Claude conversation smoke test, on a throwaway repo and a throwaway agent-bus DB.
// A fake "Claude session" answers over the bus with the same reply() the agent-bus MCP tool uses.
import * as vscode from 'vscode';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

export async function run(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-local-'));
  const repo = path.join(dir, 'repo'), bus = path.join(dir, 'bus.db');
  fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main'); sh(repo, 'config', 'user.email', 't@t'); sh(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'pkg', '__init__.py'), '');
  fs.writeFileSync(path.join(repo, 'pkg', 'calc.py'), 'def add(a, b):\n    return a + b\n\n\ndef total(xs):\n    return sum(xs)\n');
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'base');
  // Uncommitted edit + an untracked file that calls it.
  fs.writeFileSync(path.join(repo, 'pkg', 'calc.py'), 'def add(a, b):\n    return int(a) + int(b)\n\n\ndef total(xs):\n    return sum(xs)\n');
  fs.writeFileSync(path.join(repo, 'pkg', 'api.py'), 'from pkg.calc import add\n\n\ndef handler(x):\n    return add(x, 1)\n');
  const statusBefore = sh(repo, 'status', '--porcelain'), stagedBefore = sh(repo, 'diff', '--cached', '--name-only');

  await vscode.workspace.getConfiguration('drishti').update('agentBusDb', bus, vscode.ConfigurationTarget.Global);
  await vscode.extensions.getExtension('gurvinder-singh-yadav.drishti')!.activate();
  const debug = (m?: any) => vscode.commands.executeCommand<any>('drishti.debug', m);
  await vscode.commands.executeCommand('drishti.openFor', repo, { kind: 'local', base: 'HEAD', label: 'main' });
  const state = await debug();
  const steps: Record<string, unknown> = { state };
  if (!state?.ok) throw new Error('local panel did not build: ' + JSON.stringify(state));
  steps.untouched = sh(repo, 'status', '--porcelain') === statusBefore && sh(repo, 'diff', '--cached', '--name-only') === stagedBefore;

  const asked = await debug({ type: 'askClaude', path: 'pkg/calc.py', line: 2, side: 'RIGHT', nodeId: 'pkg/calc.py::add', body: 'Why int() here? Strings?' });
  const thread = asked.result?.[0];
  steps.asked = { thread: thread?.id, waiting: thread?.waiting, requestIds: thread?.requestIds?.length, error: asked.error };
  // The "Claude session": read the ask from the bus like wait_for_message would, then reply().
  const script = path.join(vscode.extensions.getExtension('gurvinder-singh-yadav.drishti')!.extensionPath, 'scripts', 'bus.py');
  const call = (req: object) => JSON.parse(execFileSync('python3', [script], { input: JSON.stringify({ db: bus, ...req }), encoding: 'utf8' }));
  const inbox = call({ op: 'poll', channel: (await debug({ type: 'claudeState' })).result.channel, agent: 'claude-impl', since: 0 });
  steps.sessionSaw = inbox.messages.map((m: any) => ({ kind: m.kind, from: m.from, firstLine: m.body.split('\n')[0], hasDiff: m.body.includes('```diff') }));
  call({ op: 'reply', request_id: inbox.messages[0].request_id, from: 'claude-impl', body: 'Callers pass query-string values; int() makes add() total. I added a test.' });
  await new Promise(r => setTimeout(r, 4500));
  const after = (await debug({ type: 'claudeState' })).result.threads[0];
  steps.reply = { waiting: after.waiting, messages: after.messages.map((m: any) => `${m.mine ? 'you' : m.from}: ${m.body.slice(0, 50)}`) };
  const answered = !after.waiting && after.messages.some((m: any) => m.from === 'claude-impl');
  const follow = await debug({ type: 'askClaude', threadId: after.id, body: 'Thanks. Also guard None?' });
  steps.followUp = { requestIds: follow.result?.[0]?.requestIds?.length, waiting: follow.result?.[0]?.waiting };
  const submit = await debug({ type: 'submit', event: 'COMMENT', body: 'x' });
  steps.submitRefused = submit.error;
  console.log('LOCALSMOKE ' + JSON.stringify(steps));
  if (!steps.untouched || !answered || steps.followUp === undefined || !steps.submitRefused) throw new Error('local smoke checks failed');
}
