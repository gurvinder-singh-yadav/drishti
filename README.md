# Drishti

> *Drishti* (दृष्टि): focused sight. In Indian thought, *divya drishti* is the sight that takes in the whole field at once.

Drishti shows a pull request, or your uncommitted work, as a **graph of the code it changes**. Each changed function, method, class or constant is a node. Calls between them are edges. Each symbol has its own diff, and the PR's review threads sit on the symbols they belong to. Review in VS Code: comment on lines, reply to threads, and submit one GitHub review. You can also discuss the change with a running Claude Code session.

- **Fast on big PRs:** a Rust + tree-sitter engine (Python, Go, Java), parse cache per git blob, and a virtualized graph. A 155k-line PR opens in about 1 s.
- **Code navigation:** whole files, go to definition, find usages, and repo-wide symbol search inside the map.
- **Self-review without a PR:** compare your working tree with any base branch. Your index and files are never touched.
- **Claude session-to-session review:** threads go to a Claude Code session over a local [agent-bus](#claude-sessions) MCP channel, and the replies come back into the map.
- **Real IntelliSense at the PR head:** "Open in editor" can open a detached git worktree of the PR head in its own window, with the map open there too.


![The change map of a pull request](docs/images/overview.png)

## Install in VS Code

Drishti isn't on the VS Code Marketplace yet. Install it from a release:

1. Download `drishti-0.1.0.vsix` from the [latest release](https://github.com/gurvinder-singh-yadav/drishti/releases/latest).
2. Install it in one of these ways:
   - **Extensions** view → `···` menu → **Install from VSIX…** → pick the file, or
   - from a terminal:
     ```bash
     code --install-extension drishti-0.1.0.vsix
     ```
3. Reload VS Code (**Developer: Reload Window**).

**Requirements:**
- macOS on Apple silicon (the release has a prebuilt `darwin-arm64` engine). For other platforms, [build from source](#build-from-source).
- `git`.
- The [GitHub CLI](https://cli.github.com/) `gh`, logged in (`gh auth login`), for pull requests. Local self-review doesn't need it.
- `python3`, only for the Claude review threads.

## How to use it

### Review a pull request

1. Open a folder that is a git clone, or a parent folder of several clones.
2. Command Palette (`⇧⌘P`) → **Drishti: Open PR…**.
3. Pick an open PR from the list, or type its number. The PR of your current branch comes first.

The map opens in a few seconds. Every changed function, method, class and constant is a box, grouped by file:

| Color | Meaning |
|---|---|
| Green | added |
| Amber | modified |
| Red | deleted |
| Dashed | unchanged code that calls a changed symbol (turn on **Callers**) |

Arrows are calls. Hover a box to highlight what it calls (out) and what calls it (in).

### Read a change and comment on it

Click a box. The side panel shows the symbol's own diff, its callers and tests, and the PR's review threads on it.

- Click a line in the diff, write a comment, then click **Add to review**.
- Reply to an existing thread from the thread itself.
- **Mark file as reviewed** (`V`) dims the file. Turn on **Hide reviewed** to show only what is left.

![A changed function with its diff, a review thread and a new comment](docs/images/diff-and-comment.png)

### Navigate the code

- **View file** shows the whole file at the PR head, with its outline.
- Click any name for **Go to definition** or **Find usages**; `⌘`-click jumps straight to the definition. **← Back** returns.
- Search (`/`) finds files and symbols in the PR. **Search the whole repo** finds definitions anywhere.

![The whole file, with go to definition and find usages](docs/images/code-navigation.png)

![Callers, tests and usages of a new function](docs/images/find-usages.png)

**Open in editor** opens the file in VS Code at that line. If your checkout isn't at the PR head, Drishti asks how to open files:
- **Separate worktree (recommended):** a detached `git worktree` of the PR head opens in its own window, with full go to definition, and the same map opens there too. Your checkout is never touched.
- **Read-only at the PR head:** fast, but language servers don't run on it.
- **Your checkout:** language servers work, but you see your branch's version of the file.

### Submit the review

**Review (N)** in the toolbar lists your pending comments. Add a summary, then choose **Comment**, **Approve** or **Request changes**; each needs a second click to confirm. Everything goes to GitHub as **one review** through your `gh` login, and nothing is sent before that. Pending comments survive a reload of VS Code.

![The pending review before it is submitted](docs/images/review.png)

### Find anything

Press `/` to search files and symbols. Press `F` for the file index; you can pin it as a side panel. The **Callers**, **Tests** and **Minor** filters add or remove context.

![Search across files and symbols](docs/images/search-and-index.png)

### Review your own changes before a PR

Command Palette → **Drishti: Review Local Changes…**, then pick a base: the remote's default branch, **Uncommitted changes only**, another branch, or any ref. The map shows everything on your branch, committed, staged, unstaged and untracked, against that base. Drishti snapshots your working tree into a temporary commit; your index, stash and files are never touched. Click **Re-scan changes** after you edit.

### Discuss the change with a Claude Code session

From any line, press **Ask Claude**. The comment, the file, the line and the code around it go to a Claude Code session, usually the one that wrote the change. Its answer comes back into the thread in the map, and you can follow up there. If you ask for a fix, the session makes it, and **Re-scan changes** shows the new diff.

![Review threads with a Claude Code session (demo data)](docs/images/claude-review.png)

Setup, once:

1. Run an **agent-bus** MCP server: a small SQLite message bus that Claude Code sessions use through MCP tools (`wait_for_message`, `reply`, ...). Register it in `~/.claude.json` as `agent-bus`, with an `AGENT_BUS_DB` env var for its database file. Drishti reads that path. You can also set it with the setting `drishti.agentBusDb`. The schema Drishti writes is in [`vscode/scripts/bus.py`](vscode/scripts/bus.py).
2. In the map, open **Claude** → **Copy instructions**, and paste them into the Claude Code session that should answer. It listens on the review's channel until you tell it to stop.

The bus is pull-based: the session sees a message only while it waits on the channel.

### Large pull requests

Above 150 changed symbols the map starts grouped: one box per file, with merged edges marked ×N. Click a file to expand it, or click **Group by file** to switch. Above 400 files the smallest ones stay out of the graph, but search and the file index still find them. A 155k-line PR opens in about a second (see [performance](#measured-performance-this-laptop)).

### Diagnostics

Every step is timed and written to `metrics.jsonl` in the extension's storage, and to **View → Output → Drishti**. **Drishti: Show Diagnostics** summarizes the slowest steps, recent opens, stalls and errors. **Drishti: Open Metrics File** opens the raw log.

## Build from source

You need Rust (stable) and Node 20+.

```bash
git clone https://github.com/gurvinder-singh-yadav/drishti && cd drishti
cd engine && cargo build --release && cd ../vscode
npm ci
npm run package                 # copies template.html + the engine into the extension, builds drishti-<version>.vsix
code --install-extension drishti-0.1.0.vsix --force
```

For another platform, change `--target darwin-arm64` in `vscode/package.json` to [your target](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#platformspecific-extensions) (for example `linux-x64` or `win32-x64`).

Tests:

```bash
cd engine && cargo test && cargo clippy
cd vscode && npm run smoke -- <path to a clone> <open PR number>   # extension-host smoke test, no GitHub writes
```

## Repository layout

| Part | What it is |
|---|---|
| `engine/` | Rust engine (tree-sitter). Reads git and `gh`, writes the graph; `drishti serve` answers code-navigation queries. |
| `template.html` | The page (Cytoscape + ELK). The same file for the browser and for VS Code. |
| `vscode/` | The VS Code extension. |
| `bench/` | Large-PR generator, headless-Chrome measurements, review-flow checks and the README screenshot script. |
| `docs/images/` | README screenshots, made from a small demo repo with `bench/screenshots.mjs`. |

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

## License

MIT
