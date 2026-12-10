// Child processes (git, gh, drishti) need Homebrew's bin dirs even when VS Code was started from the Dock
// with a minimal PATH. Also a shared log channel so failures show their real cause.
import * as vscode from 'vscode';

let channel: vscode.OutputChannel | undefined;
export function log(line: string) {
  channel ??= vscode.window.createOutputChannel('Drishti');
  channel.appendLine(`[${new Date().toISOString()}] ${line}`);
}
export function showLog() { channel?.show(true); }

export function toolEnv(): NodeJS.ProcessEnv {
  const parts = (process.env.PATH || '').split(':').filter(Boolean);
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']) if (!parts.includes(dir)) parts.push(dir);
  return { ...process.env, PATH: parts.join(':') };
}
