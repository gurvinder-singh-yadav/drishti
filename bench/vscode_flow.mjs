// Drives the VS Code-mode page (built by vscode_sim.py) through the review flow and prints what happened.
import { spawn } from 'node:child_process';
const url = process.argv[2];
const port = 9900 + Math.floor(Math.random() * 90);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, '--window-size=1600,1000', '--user-data-dir=' + process.env.TMPDIR + '/prg-flow-' + port, 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let targets; for (let i = 0; i < 50 && !targets; i++) { await sleep(200); try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch {} }
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 0; const waiting = {}; const errors = [];
ws.addEventListener('message', ev => { const m = JSON.parse(ev.data);
  if (m.id && waiting[m.id]) { waiting[m.id](m); delete waiting[m.id]; }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value ?? a.description).join(' ')); });
const send = (method, params = {}) => new Promise(r => { const i = ++id; waiting[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result?.exceptionDetails ? 'EXC: ' + r.result.exceptionDetails.exception?.description : r.result?.result?.value; };
await send('Runtime.enable'); await send('Page.enable');
await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__csp = []; document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));` });
await send('Page.navigate', { url });
let first; for (let i = 0; i < 200 && !first; i++) { await sleep(100); first = await ev('window.__prgFirstView'); }
const out = { firstViewMs: first };
out.theme = await ev('document.documentElement.dataset.theme');
out.vscClass = await ev(`document.documentElement.classList.contains('vsc')`);
out.workerFetched = await ev(`performance.getEntriesByType('resource').some(r => r.name.endsWith('elk-worker.min.js'))`);
out.reviewBtnVisible = await ev(`getComputedStyle(document.getElementById('reviewBtn')).display !== 'none'`);
// A modified symbol with a diff (override with TARGET=<node id>).
const target = process.env.TARGET || await ev(`(D.nodes.find(n => n.status === 'modified' && n.parent && !n.context) || D.nodes.find(n => n.parent && !n.context)).id`);
await ev(`focusNode(${JSON.stringify(target)})`); await sleep(300);
out.lazyDiffRequested = await ev(`window.__sent.some(m => m.type === 'getDiff')`);
out.diffLines = await ev(`document.querySelectorAll('#diffSlot .ln').length`);
out.openInEditorBtn = await ev(`!!document.querySelector('[data-open]')`);
out.addWithoutLine = await ev(`(async () => { document.querySelector('[data-addc]').click(); await new Promise(r => setTimeout(r, 50)); return document.getElementById('cMsg').textContent; })()`);
out.pickedLine = await ev(`(async () => { const l = [...document.querySelectorAll('#diffSlot .ln')].find(x => x.dataset.side === 'RIGHT'); l.click(); return document.getElementById('cTarget').textContent; })()`);
out.addComment = await ev(`(async () => { document.getElementById('cBody').value = 'Nit: name this from_upstream_body?'; document.querySelector('[data-addc]').click(); await new Promise(r => setTimeout(r, 80)); return [document.getElementById('cMsg').textContent, document.getElementById('reviewBtn').textContent]; })()`);
out.sentComment = await ev(`(({ type, path, line, side, body }) => ({ type, path, line, side, body }))(window.__sent.find(m => m.type === 'addComment'))`);
out.reply = await ev(`(async () => { const b = document.querySelector('[data-replybody="0"]'); if (!b) return 'no reply box'; b.value = 'Thanks, done.'; document.querySelector('[data-reply="0"]').click(); await new Promise(r => setTimeout(r, 80)); return [document.getElementById('rMsg0').textContent, (({ type, threadId }) => ({ type, threadId }))(window.__sent.find(m => m.type === 'addReply'))]; })()`);
out.typingShortcutSafe = await ev(`(() => { const ta = document.getElementById('cBody'); ta.focus(); const before = document.getElementById('index').hidden; ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true })); return document.getElementById('index').hidden === before; })()`);
out.reviewPanel = await ev(`(async () => { document.getElementById('reviewBtn').click(); await new Promise(r => setTimeout(r, 50)); return [document.querySelector('#dmeta .name').textContent, document.querySelectorAll('.pend .it').length]; })()`);
out.submitFirstClick = await ev(`(async () => { const b = document.querySelector('[data-submit="COMMENT"]'); b.click(); await new Promise(r => setTimeout(r, 30)); return [b.textContent, window.__sent.some(m => m.type === 'submit')]; })()`);
out.submitSecondClick = await ev(`(async () => { document.querySelector('[data-submit="COMMENT"]').click(); await new Promise(r => setTimeout(r, 80)); return [document.getElementById('rvMsg').textContent, (({ type, event }) => ({ type, event }))(window.__sent.find(m => m.type === 'submit'))]; })()`);
const counts = () => ev(`({ nodes: cy.nodes().length, leaves: cy.nodes().filter(n => !n.isParent()).length, edges: cy.edges().length })`);
out.hoverFileBox = await ev(`(() => { const p = cy.nodes(':parent')[0]; p.emit('mouseover'); const r = cy.edges('.hl').length + ' highlighted, ' + cy.edges('.hl-in').length + ' incoming'; p.emit('mouseout'); return r + ', dim after mouseout: ' + cy.edges('.dim').length; })()`);
out.hoverSymbol = await ev(`(() => { const n = cy.nodes().filter(x => !x.isParent())[0]; n.emit('mouseover'); const r = cy.edges('.hl').length; n.emit('mouseout'); return r + ' highlighted, dim after mouseout: ' + cy.edges('.dim').length; })()`);
const before = await counts();
await ev(`(async () => { document.getElementById('groupBtn').click(); await new Promise(r => setTimeout(r, 800)); })()`);
const grouped = await counts();
await ev(`(async () => { document.getElementById('groupBtn').click(); await new Promise(r => setTimeout(r, 800)); })()`);
const ungrouped = await counts();
out.groupToggle = { before, grouped, ungrouped, layoutSawAll: await ev(`window.__lastLayoutLeaves`) };
out.cspViolations = await ev('window.__csp');
out.jsErrors = errors;
console.log(JSON.stringify(out, null, 1));
if (errors.length || (out.cspViolations || []).length || JSON.stringify(before) !== JSON.stringify(ungrouped)) { console.log('FLOW FAILED'); chrome.kill(); process.exit(1); }
chrome.kill(); process.exit(0);
