// README screenshots: drives the VS Code-mode demo pages (built by vscode_sim.py, served by sim_server.mjs)
// in headless Chrome and saves PNGs.
// Usage: node screenshots.mjs <PR-mode page url> <self-review page url> <out dir>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [prUrl, localUrl, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const port = 9900 + Math.floor(Math.random() * 90);
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, '--window-size=1440,860', '--hide-scrollbars',
    '--user-data-dir=' + process.env.TMPDIR + '/drishti-shots-' + port, 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let targets; for (let i = 0; i < 50 && !targets; i++) { await sleep(200); try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch {} }
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 0; const waiting = {}; const errors = [];
ws.addEventListener('message', e => { const m = JSON.parse(e.data);
  if (m.id && waiting[m.id]) { waiting[m.id](m); delete waiting[m.id]; }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); });
const send = (method, params = {}) => new Promise(r => { const i = ++id; waiting[i] = r; ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result?.exceptionDetails ? 'EXC: ' + r.result.exceptionDetails.exception?.description : r.result?.result?.value; };
const shot = async name => { await sleep(500); const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(outDir, name), Buffer.from(r.result.data, 'base64')); console.log('saved', name); };
const open = async url => {
  await send('Page.navigate', { url });
  let first; for (let i = 0; i < 200 && !first; i++) { await sleep(100); first = await ev('window.__prgFirstView'); }
  await sleep(900);
};
const click = sel => ev(`(() => { const el = ${sel}; if (!el) return 'missing'; el.click(); return 'ok'; })()`);
const byText = (sel, text) => `[...document.querySelectorAll(${JSON.stringify(sel)})].find(b => b.textContent.trim() === ${JSON.stringify(text)})`;

await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 860, deviceScaleFactor: 2, mobile: false });

// 1. The map
await open(prUrl);
await shot('overview.png');

// 2. A changed function: its diff, the existing thread, a comment being written on a picked line
await ev(`focusNode('shop/api.py::checkout')`); await sleep(400);
await click(`[...document.querySelectorAll('#diffSlot .ln')].filter(x => x.dataset.side === 'RIGHT' && x.closest('.add, .dl-add, [class*=add]'))[1] || [...document.querySelectorAll('#diffSlot .ln')].find(x => x.dataset.side === 'RIGHT')`);
await ev(`document.getElementById('cBody').value = 'Nit: apply the coupon before the empty-cart check? Then the error names both problems.'`);
await shot('diff-and-comment.png');
await click(`document.querySelector('[data-addc]')`); await sleep(200);

// 3. Code navigation: the whole file, and the menu on a symbol
await click(byText('#dbody button, #dmeta button, .btn', 'View file')); await sleep(600);
const tok = await ev(`(() => { const t = [...document.querySelectorAll('#codePre .cl .tk')].find(t => t.textContent === 'apply_coupon'); if (!t) return 'no token'; t.scrollIntoView({ block: 'center' }); t.click(); return 'ok'; })()`);
console.log('token', tok); await sleep(400);
await shot('code-navigation.png');
await ev(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

// 4. Usages of a function across the repo
await ev(`focusNode('shop/coupons.py::validate_coupon')`); await sleep(300);
await click(byText('#dbody button, #dmeta button, .btn', 'Find usages')); await sleep(700);
await shot('find-usages.png');

// 5. The pending review
await ev(`focusNode('shop/pricing.py::apply_discount')`); await sleep(300);
await click(`[...document.querySelectorAll('#diffSlot .ln')].find(x => x.dataset.side === 'RIGHT' && /raise/.test(x.parentElement?.textContent || x.textContent))`);
await ev(`document.getElementById('cBody').value = 'Should 100% be allowed? MAX_PERCENT in coupons.py caps it at 50.'`);
await click(`document.querySelector('[data-addc]')`); await sleep(200);
await click(`document.getElementById('reviewBtn')`); await sleep(300);
await ev(`(() => { const t = document.querySelector('#dbody textarea'); if (t) t.value = 'Looks good overall. Two small questions inline.'; })()`);
await shot('review.png');

// 6. Self-review with a Claude Code session
await open(localUrl);
await ev(`window.postMessage({ type: 'claude', channel: 'review/shopcart/feature/coupons', feed: [], prompt: 'Please act as the implementer for my review of shopcart (Self-review · feature/coupons). ...\\nListen on agent-bus channel "review/shopcart/feature/coupons" as agent "claude-impl": ...', threads: [
  { id: 'T1', path: 'shop/coupons.py', line: 19, nodeId: 'shop/coupons.py::validate_coupon', label: 'validate_coupon', waiting: false, requestIds: ['a'], messages: [
    { from: 'you', mine: true, at: '2026-12-10T09:12:00Z', body: 'code.upper() fails when code is None. Can checkout pass None here?' },
    { from: 'claude-impl', mine: false, at: '2026-12-10T09:12:40Z', body: 'Not from checkout: it only calls apply_coupon when coupon is truthy. Cart.apply_coupon is public though, so I added a guard that raises ValueError("coupon code is required") and a test for it.\\n\\nChanged: shop/coupons.py, tests/test_coupons.py' } ] },
  { id: 'T2', path: 'shop/pricing.py', line: 9, nodeId: 'shop/pricing.py::apply_discount', label: 'apply_discount', waiting: true, requestIds: ['b'], messages: [
    { from: 'you', mine: true, at: '2026-12-10T09:14:00Z', body: 'Is round(..., 2) safe for totals? Should we use Decimal?' } ] } ] }, '*')`);
await sleep(300);
await click(`document.getElementById('claudeBtn')`); await sleep(400);
await shot('claude-review.png');

// 7. Search + file index
await open(prUrl);
await ev(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }))`); await sleep(300);
await ev(`(() => { const s = document.getElementById('search') || document.querySelector('input[type=search], #q'); if (!s) return; s.focus(); s.value = 'coupon'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
await sleep(500);
await shot('search-and-index.png');

console.log('errors', JSON.stringify(errors));
chrome.kill();
process.exit(0);
