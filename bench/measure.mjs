// Opens a generated Change Map page in headless Chrome and measures, via the DevTools protocol:
// time to first laid-out view, time to open a node's details, and main-thread long tasks.
// Usage: node measure.mjs PAGE.html
import { spawn } from 'node:child_process';

const page = process.argv[2];
const port = 9333 + Math.floor(Math.random() * 500);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, '--window-size=1600,1000', '--user-data-dir=' + process.env.TMPDIR + '/prg-bench-' + port, 'about:blank'],
  { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let targets;
for (let i = 0; i < 50 && !targets; i++) { await sleep(200); try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch {} }
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 0; const waiting = {};
ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && waiting[m.id]) { waiting[m.id](m); delete waiting[m.id]; } });
const send = (method, params = {}) => new Promise(r => { const i = ++id; waiting[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;

await send('Page.enable');
await send('Page.addScriptToEvaluateOnNewDocument', { source: `
  window.__longTasks = [];
  new PerformanceObserver(l => l.getEntries().forEach(e => window.__longTasks.push(Math.round(e.duration)))).observe({ type: 'longtask', buffered: true });` });
const t0 = Date.now();
await send('Page.navigate', { url: page.startsWith('http') ? page : 'file://' + page });
let first;
for (let i = 0; i < 600 && !first; i++) { await sleep(100); first = await ev('window.__prgFirstView'); }
const wall = Date.now() - t0;
const stats = await ev(`({ nodes: cy.nodes(':visible').length, edges: cy.edges(':visible').length, total: cy.elements().length, grouped: collapsed.size })`);
const frame = 'await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))';
const startupLong = await ev('window.__longTasks.slice()');
// 1) open a node that is already on screen (drawer only), 2) open a symbol inside a grouped file (expand + layout)
const visibleId = await ev(`cy.nodes()[0].id()`);
const openVisible = await ev(`(async () => { const t = performance.now(); focusNode(${JSON.stringify(visibleId)}, { center: false }); ${frame}; return Math.round(performance.now() - t); })()`);
const target = await ev(`(D.nodes.find(n => n.parent && !n.context && collapsed.has(n.parent)) || {}).id`);
const mark = await ev('window.__longTasks.length');
const expand = await ev(`(async () => { const t = performance.now(); focusNode(${JSON.stringify(target)}); await new Promise(r => setTimeout(r, 50)); while (layoutSeq && cy.getElementById(${JSON.stringify(target)}).empty()) await new Promise(r => setTimeout(r, 20)); ${frame}; return Math.round(performance.now() - t); })()`);
const parseMs = await ev(`(() => { const t = performance.now(); JSON.parse(document.getElementById('pr-data').textContent); return Math.round(performance.now() - t); })()`);
const all = await ev('window.__longTasks');
console.log(JSON.stringify({ firstViewMs: first, wallMs: wall, ...stats, dataParseMs: parseMs, openVisibleMs: openVisible, expandFileMs: expand,
  startupLongTasks: startupLong.filter(x => x > 50), interactionLongTasks: all.slice(mark).filter(x => x > 50) }));
chrome.kill();
process.exit(0);
