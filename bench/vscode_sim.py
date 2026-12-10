"""Builds the page exactly like the extension's panel (CSP, nonces, local scripts, ELK worker, host state)
plus a fake acquireVsCodeApi host, so VS Code mode can be tested in a plain browser.
Usage: python3 vscode_sim.py TEMPLATE OUT_DIR(graph.json+diffs.json) DEST_DIR"""
import json, re, secrets, sys

tpl, out, dest = sys.argv[1:4]
html = open(tpl).read()
graph = open(f'{out}/graph.json').read()
diffs = open(f'{out}/diffs.json').read()
def swap(a, b):
    global html
    n = html.replace(a, b) if isinstance(a, str) else re.sub(a, b, html)
    assert n != html, a
    html = n
swap('<script src="https://cdnjs.cloudflare.com/ajax/libs/cytoscape/3.30.2/cytoscape.min.js"></script>', '<script src="cytoscape.min.js"></script>')
swap('<script src="https://cdnjs.cloudflare.com/ajax/libs/elkjs/0.9.3/elk.bundled.js"></script>', '<meta id="host-elk-worker" data-src="elk-worker.min.js"><script src="elk-api.js"></script>')
swap(re.compile(r'<script src="https://cdn\.jsdelivr\.net/npm/cytoscape-elk[^"]*"></script>'), '')
nonce = secrets.token_urlsafe(16)
html = re.sub(r'<script(?=[\s>])', f'<script nonce="{nonce}"', html)
safe = lambda s: s.replace('</', '<\\/')
html = html.replace('__TITLE__', 'Drishti').replace('__HOST_STATE__', '{}').replace('__DATA__', safe(graph), 1)
host = f'''<script nonce="{nonce}">
window.__sent = []; window.__pending = []; const __diffs = {safe(diffs)};
const __reply = (m, result, error) => window.postMessage({{ reqId: m.reqId, result, error }}, '*');
window.acquireVsCodeApi = () => ({{ postMessage(m) {{ window.__sent.push(m); setTimeout(() => {{
  if (m.type === 'getDiff') __reply(m, __diffs[m.id] || '');
  else if (m.type === 'addComment' || m.type === 'addReply') {{ window.__pending.push({{ id: 'p' + window.__pending.length, kind: m.type === 'addReply' ? 'reply' : 'comment', ...m }}); __reply(m, window.__pending.slice()); }}
  else if (m.type === 'removePending') {{ window.__pending = window.__pending.filter(p => p.id !== m.id); __reply(m, window.__pending.slice()); }}
  else if (m.type === 'discard') {{ window.__pending = []; __reply(m, []); }}
  else if (m.type === 'submit') __reply(m, 'Submitted (simulated).');
  else if (m.type === 'ready') window.postMessage({{ type: 'pending', items: window.__pending }}, '*');
  else if (['code', 'definition', 'usages', 'symbols'].includes(m.type)) {{
    const op = {{ code: 'file', definition: 'def', usages: 'usages', symbols: 'symbols' }}[m.type];
    const {{ type, reqId, ...rest }} = m;
    fetch('/serve', {{ method: 'POST', body: JSON.stringify({{ op, ...rest }}) }}).then(r => r.json()).then(r => {{
      if (r.error) return __reply(m, undefined, r.error);
      if (m.type === 'code') {{ const added = []; for (const [id, d] of Object.entries(__diffs)) {{ if (id !== 'file:' + m.path && !id.startsWith(m.path + '::')) continue; let n = 0;
        for (const l of d.split('\\n')) {{ const h = /^@@ -\\d+(?:,\\d+)? \\+(\\d+)/.exec(l); if (h) {{ n = +h[1]; continue; }} if (!n || l.startsWith('+++') || l.startsWith('---')) continue; if (l.startsWith('+')) added.push(n++); else if (!l.startsWith('-')) n++; }} }}
        r.result.added = added; }}
      __reply(m, r.result);
    }});
  }}
}}, 5); }}, getState() {{}}, setState() {{}} }});
</script>'''
csp = "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'nonce-%s' 'self'; connect-src 'self'; worker-src blob:" % nonce
open(f'{dest}/index.html', 'w').write(f'<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="{csp}"><style>body{{margin:0;padding:0}}</style></head><body class="vscode-dark">{host}{html}</body></html>')
print('ok')
