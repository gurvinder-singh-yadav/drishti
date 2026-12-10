// Review conversations with running Claude Code sessions over the local agent-bus
// (the same SQLite bus the `agent-bus` MCP server serves to Claude sessions).
// Each review thread is an `ask` on the review's channel; a session listening there answers with `reply`.

import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { toolEnv } from './env';

export const AGENT = 'drishti';
export const SESSION_AGENT = 'claude-impl';

export interface ClaudeMsg { from: string; body: string; at: string; mine: boolean }
export interface ClaudeThread {
  id: string;
  path: string;
  line: number | null;
  side?: string;
  nodeId?: string | null;
  label: string;
  messages: ClaudeMsg[];
  requestIds: string[];
  waiting: boolean;
}
export interface ClaudeState { channel: string; lastId: number; threads: ClaudeThread[]; feed: (ClaudeMsg & { id: number })[] }

/** The bus DB: setting, else the agent-bus MCP server's AGENT_BUS_DB from ~/.claude.json, else its default. */
export function busDbPath(): string {
  const configured = vscode.workspace.getConfiguration('drishti').get<string>('agentBusDb');
  if (configured) return configured.replace(/^~(?=\/)/, os.homedir());
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    const db = cfg?.mcpServers?.['agent-bus']?.env?.AGENT_BUS_DB;
    if (db) return db;
  } catch { /* no config: use the default */ }
  return path.join(os.homedir(), 'mcp-agent-bus', 'bus.db');
}

export function busCall(script: string, req: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [script], { env: toolEnv() });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`agent-bus: ${(err || `exit ${code}`).trim()}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`agent-bus: bad output ${out.slice(0, 200)}`)); }
    });
    child.stdin.end(JSON.stringify({ db: busDbPath(), ...req }));
  });
}

/** What to paste into the Claude Code session that should answer this review. */
export function listenerPrompt(channel: string, what: string): string {
  return [
    `Please act as the implementer for my review of ${what}. I review in the Drishti panel in VS Code and talk to you over the agent-bus.`,
    `Listen on agent-bus channel "${channel}" as agent "${SESSION_AGENT}":`,
    `1. Call agent-bus wait_for_message(channel="${channel}", agent="${SESSION_AGENT}"). It blocks until I write; when it times out, call it again.`,
    `2. Each message with kind "ask" is one review comment. It names the file, the line and the code. Read the code in this repo, then answer.`,
    `   If I ask for a change, make it in this repo, run the relevant tests, and list the files you changed. I will re-scan the map to see the new diff.`,
    `3. Answer with agent-bus reply(request_id=<that message's request_id>, from_agent="${SESSION_AGENT}", body=<your answer>).`,
    `4. Go back to step 1. Keep listening until I say "stop".`,
  ].join('\n');
}
