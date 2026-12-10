// Static server for the VS Code-mode simulation, plus POST /serve → a live `drishti serve` (the code index).
// Usage: node sim_server.mjs DIR PORT PRMAP REPO REV
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const [dir, port, drishti, repo, rev] = process.argv.slice(2);
const child = spawn(drishti, ['serve', '--repo', repo, '--rev', rev]);
let buf = '', seq = 0; const waiting = new Map();
child.stdout.on('data', d => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines) { if (!l) continue; const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); } });
child.stderr.pipe(process.stderr);
const types = { '.html': 'text/html', '.js': 'text/javascript' };
http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/serve') {
    let body = ''; req.on('data', d => body += d); req.on('end', () => {
      const id = ++seq; waiting.set(id, m => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(m)); });
      child.stdin.write(JSON.stringify({ id, ...JSON.parse(body) }) + '\n');
    });
    return;
  }
  const f = path.join(dir, req.url === '/' ? 'index.html' : req.url.split('?')[0]);
  fs.readFile(f, (err, data) => { if (err) { res.statusCode = 404; return res.end(); } res.setHeader('content-type', types[path.extname(f)] || 'application/octet-stream'); res.end(data); });
}).listen(Number(port), '127.0.0.1');
