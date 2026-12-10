// Runs the smoke test inside a real VS Code extension host, with a throwaway profile.
// Usage: node out/test/runSmoke.js <repo> <pr>
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main() {
  // argv: <repo> <pr> [folder to open in VS Code, default: the repo]
  const [repo, pr, open] = process.argv.slice(2);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prg-smoke-'));
  let folder = open || repo;
  if (process.env.PRG_SUITE === 'worktree') {
    // What "Open in editor → separate worktree" leaves behind: a PR-head worktree in the extension's storage + its marker.
    const { execFileSync } = await import('node:child_process');
    const head = execFileSync('gh', ['pr', 'view', pr, '--json', 'headRefOid', '-q', '.headRefOid'], { cwd: repo, encoding: 'utf8' }).trim();
    const dir = path.join(tmp, 'user', 'User', 'globalStorage', 'gurvinder-singh-yadav.drishti', 'worktrees', `${path.basename(repo)}-pr-${pr}`);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', '--force', dir, head], { cwd: repo });
    fs.writeFileSync(`${dir}.drishti.json`, JSON.stringify({ repo, target: { kind: 'pr', pr: Number(pr) }, head }));
    folder = dir;
  }
  await runTests({
    vscodeExecutablePath: '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
    extensionDevelopmentPath: path.resolve(__dirname, '../..'),
    extensionTestsPath: path.resolve(__dirname, process.env.PRG_SUITE === 'local' ? './localSmoke' : process.env.PRG_SUITE === 'worktree' ? './worktreeSmoke' : './smoke'),
    launchArgs: [folder, '--disable-extensions', '--user-data-dir', path.join(tmp, 'user'), '--extensions-dir', path.join(tmp, 'ext')],
    extensionTestsEnv: { PRG_REPO: repo, PRG_PR: pr },
  });
}
main().catch(err => { console.error(err); process.exit(1); }).finally(() => {
  if (process.env.PRG_SUITE !== 'worktree') return;
  const { execFileSync } = require('node:child_process');
  // Remove the test's worktree again.
  const list: string = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: process.argv[2], encoding: 'utf8' });
  for (const l of list.split('\n')) if (l.startsWith('worktree ') && l.includes('prg-smoke-')) execFileSync('git', ['worktree', 'remove', '--force', l.slice(9)], { cwd: process.argv[2] });
});
