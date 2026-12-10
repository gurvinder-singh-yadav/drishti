# Drishti

> *Drishti* (दृष्टि): focused sight. In Indian thought, *divya drishti* is the sight that takes in the whole field at once.

Drishti shows a pull request, or your uncommitted work, as a **graph of the code it changes**. Each changed function, method, class or constant is a node. Calls between them are edges. Each symbol has its own diff, and the PR's review threads sit on the symbols they belong to. Review in VS Code: comment on lines, reply to threads, and submit one GitHub review. You can also discuss the change with a running Claude Code session.

- **Fast on big PRs:** a Rust + tree-sitter engine (Python, Go, Java), parse cache per git blob, and a virtualized graph. A 155k-line PR opens in about 1 s.
- **Code navigation:** whole files, go to definition, find usages, and repo-wide symbol search inside the map.
- **Self-review without a PR:** compare your working tree with any base branch. Your index and files are never touched.
- **Claude session-to-session review:** threads go to a Claude Code session over a local [agent-bus](#claude-sessions) MCP channel, and the replies come back into the map.
- **Real IntelliSense at the PR head:** "Open in editor" can open a detached git worktree of the PR head in its own window, with the map open there too.


| Part | What it is |
|---|---|
| `engine/` | Rust engine (tree-sitter). Reads git + `gh`, writes the graph. |
| `template.html` | The page (Cytoscape + ELK). Same file for the browser and for VS Code. |
| `vscode/` | VS Code extension: the page in a panel, diffs on demand, batched review comments. |
| `bench/` | Synthetic large-PR generator and headless-Chrome measurements. |

## VS Code

Command palette → **Drishti: Open PR…** (the PR of the current branch is pre-filled).

- Search (`/`), file index (`F`), mark files reviewed (`V`), Callers / Tests / Minor / Hide reviewed filters.
- Large PRs open grouped by file (one node per file, edges merged as ×N); click a file to expand it. Above 400 files the smallest ones are left out of the graph but stay in search and the file index.
- **Comment:** open a node, click a line in its diff, write, **Add to review**. Reply to existing threads from the thread itself. Double-click a diff line or use **Open in editor** to jump to the file (read-only at the PR head when your checkout is on another commit).
- **Review (N)** in the toolbar lists the pending comments. Submit as Comment, Approve or Request changes (each needs a second click). Everything goes to GitHub as **one review** through your `gh` login; nothing is sent before that. If a comment fails (for example, a line outside the PR's diff), the rest stay on the pending review and the failed one is named so you can fix and resubmit.
- Pending comments survive reloads (kept per repo + PR). If the PR gets new commits, they are kept and you are warned that lines may have moved.

Diagnostics: every step is timed and appended to `metrics.jsonl` in the extension's global storage (`~/Library/Application Support/Code/User/globalStorage/gurvinder-singh-yadav.drishti/`), and mirrored to **View → Output → Drishti**. **Drishti: Show Diagnostics** summarises them: slowest steps (p50/p95/max), recent opens with the engine's stage breakdown and the page's first view, stalls (an engine stage over 15 s, the webview not answering its 5 s ping, page tasks over 100 ms with the action that caused them) and errors. **Drishti: Open Metrics File** opens the raw log. While the engine runs, the progress notice shows the current stage and how long it has taken.

Build and install:

```bash
cd engine && cargo build --release && cd ../vscode
npm ci
npm run package     # copies template.html + drishti into the extension, compiles, builds the .vsix
"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" --install-extension drishti-0.1.0.vsix --force
npm run smoke -- <path to a clone> <open PR number>   # extension-host smoke test (no GitHub writes)
```

## drishti (CLI)

```bash
drishti --repo <clone> --pr <n> --out-dir <dir>            # graph.json + diffs.json (what the extension uses)
drishti --repo <clone> --pr <n> --html pr.html             # self-contained page to open in a browser
drishti --repo <clone> --base <rev> --head <rev> --html x.html   # local range, no GitHub
```

Parse results are cached per git blob in `~/.cache/drishti/`, so a second run, a new push or another PR only parses files that changed. Timings per stage are printed to stderr.

How references are linked: by name, scoped by each file's imports (Python `import`/`from`, Go import paths via `go.mod`, Java imports + same package). There is no type inference, so a call through a variable (`adapter.initial_buffer`) is not linked.

Tests: `cd engine && cargo test && cargo clippy`.

## Measured performance (this laptop)

Synthetic PR from `bench/make_large_pr.py --files 700 --funcs 26`: 155,400 changed lines, 700 files, 28,000 changed symbols, 58,446 edges.

| | Target | Measured |
|---|---|---|
| `drishti`, cold | < 3 s | 1.39 s |
| `drishti`, cached | < 0.5 s | 0.41 s |
| First view (VS Code build, ELK in a worker) | < 2 s | 1.02–1.04 s |
| Open a visible node | < 200 ms | 32 ms |
| Expand a grouped file | | 125–134 ms |
| UI freeze while interacting | < 100 ms | none over 50 ms |
| UI freeze at startup | < 100 ms | two tasks of 105–109 ms |

Browser build (ELK on the main thread): first view about 1.1 s, expanding a file about 440 ms with a main-thread task of about 225 ms.

Real PRs: a Python service PR touching 1,478 code files takes about 6 s, almost all of it `git fetch` and `gh` over the network; parsing is 35 ms cached.

Re-measure: `node bench/measure.mjs <page>` (headless Chrome over the DevTools protocol), `node bench/vscode_flow.mjs <url>` for the VS Code-mode review flow (page built with `bench/vscode_sim.py`).

## Claude sessions

**Review with Claude** needs an agent-bus MCP server: a small SQLite message bus that Claude Code sessions reach through MCP tools (`wait_for_message`, `reply`, ...). The extension writes to the same SQLite file (`vscode/scripts/bus.py` documents the schema). Point the setting `drishti.agentBusDb` at it, or register the server as `agent-bus` in `~/.claude.json` with an `AGENT_BUS_DB` env var. In the map, open **Claude**, copy the instructions into the Claude Code session that should answer, and press **Ask Claude** on any line.

## Requirements

`git`, the GitHub CLI `gh` (logged in) for PRs, `python3` for the Claude bus, and Rust + Node 20+ to build. The packaged extension targets macOS arm64; build the engine for your platform and change `--target` in `vscode/package.json` for others.

## License

MIT
