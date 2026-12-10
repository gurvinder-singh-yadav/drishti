// Client for `drishti serve`: one long-running code index per panel (file text, definitions, usages, symbol search).
import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { toolEnv, log } from './env';
import { metric } from './metrics';

export class PrmapServer {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private seq = 0;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; op: string; t0: number }>();
  private buf = '';

  constructor(private bin: string, private repo: string, private rev: string, private pr: number) {}

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const t0 = Date.now();
    this.ready = new Promise((resolve, reject) => {
      const child = spawn(this.bin, ['serve', '--repo', this.repo, '--rev', this.rev], { cwd: this.repo, env: toolEnv() });
      this.child = child;
      child.stdout.on('data', d => {
        this.buf += d;
        const lines = this.buf.split('\n');
        this.buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let msg: any;
          try { msg = JSON.parse(line); } catch { continue; }
          const w = this.waiting.get(msg.id);
          if (!w) continue;
          this.waiting.delete(msg.id);
          metric({ name: 'serve', op: w.op, ms: Date.now() - w.t0, indexMs: msg.ms, ok: !msg.error, pr: this.pr });
          msg.error ? w.reject(new Error(msg.error)) : w.resolve(msg.result);
        }
      });
      child.stderr.on('data', d => {
        const text = String(d);
        log(`drishti serve: ${text.trim()}`);
        if (text.includes('drishti-serve ready')) { metric({ name: 'serve_start', ms: Date.now() - t0, pr: this.pr }); resolve(); }
      });
      child.on('error', err => { metric({ name: 'serve_failed', error: err.message, pr: this.pr }); reject(err); });
      child.on('close', code => {
        const err = new Error(`code index stopped (exit ${code})`);
        for (const w of this.waiting.values()) w.reject(err);
        this.waiting.clear();
        this.child = null;
        this.ready = null;
        reject(err);
      });
    });
    return this.ready;
  }

  async request(op: string, payload: Record<string, unknown>): Promise<any> {
    await this.start();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, op, t0: Date.now() });
      this.child!.stdin.write(JSON.stringify({ id, op, ...payload }) + '\n');
      setTimeout(() => {
        if (this.waiting.delete(id)) { metric({ name: 'serve_timeout', op, pr: this.pr }); reject(new Error(`code index did not answer "${op}" in 30 s`)); }
      }, 30000);
    });
  }

  dispose() {
    this.child?.kill();
    this.child = null;
    this.ready = null;
  }
}
