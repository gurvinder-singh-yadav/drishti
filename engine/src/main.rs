//! drishti: builds the Drishti graph (changed symbols, call edges, per-symbol diffs,
//! review threads) for a GitHub PR or a local base..head range.

mod cache;
mod diff;
mod gh;
mod git;
mod lang;
mod model;
mod resolve;
mod serve;

use anyhow::{bail, Context, Result};
use clap::Parser as _;
use model::{FileInfo, Kind, Lang};
use rayon::prelude::*;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::time::Instant;

const MAX_CONTEXT_PER_TARGET: usize = 15;
const MAX_FILE_DIFF_LINES: usize = 3000;

#[derive(clap::Parser)]
#[command(about = "Graph of the code a pull request changes")]
struct Args {
    /// Local clone of the repository.
    #[arg(long)]
    repo: PathBuf,
    /// GitHub PR number (fetches the PR head, metadata and review threads with `gh`).
    #[arg(long)]
    pr: Option<u64>,
    /// owner/name; default: the repo's GitHub remote.
    #[arg(long)]
    gh_repo: Option<String>,
    /// Local mode (no GitHub): compare these revisions instead of a PR.
    #[arg(long, requires = "head", conflicts_with = "pr")]
    base: Option<String>,
    #[arg(long, requires = "base")]
    head: Option<String>,
    /// Write graph.json + diffs.json into this directory (diffs load on demand).
    #[arg(long)]
    out_dir: Option<PathBuf>,
    /// Write a self-contained HTML page (diffs inlined).
    #[arg(long)]
    html: Option<PathBuf>,
    /// Page template for --html (default: the template bundled at build time).
    #[arg(long)]
    template: Option<PathBuf>,
    /// Do not read or write the parse cache.
    #[arg(long)]
    no_cache: bool,
}

#[derive(Serialize, Clone)]
struct NodeOut {
    id: String,
    label: String,
    path: String,
    kind: &'static str,
    status: &'static str,
    context: bool,
    parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    diff: Option<String>,
    add: u32,
    rem: u32,
    comments: Vec<gh::Thread>,
    start: Option<u32>,
    end: Option<u32>,
}

#[derive(Serialize)]
struct PrOut {
    number: u64,
    title: String,
    url: String,
    author: String,
    base: String,
    head: String,
    sha: String,
    sha_full: String,
    node_id: String,
    state: String,
    additions: u64,
    deletions: u64,
    updated: String,
    repo: String,
}

#[derive(Serialize)]
struct EdgeOut {
    source: String,
    target: String,
}

#[derive(Serialize)]
struct Data {
    pr: PrOut,
    nodes: Vec<NodeOut>,
    edges: Vec<EdgeOut>,
}

/// Nodes in insertion order with id lookup (the page relies on stable order).
#[derive(Default)]
struct Nodes {
    list: Vec<NodeOut>,
    idx: HashMap<String, usize>,
}

impl Nodes {
    fn get_mut(&mut self, id: &str) -> Option<&mut NodeOut> {
        self.idx.get(id).map(|&i| &mut self.list[i])
    }
    fn contains(&self, id: &str) -> bool {
        self.idx.contains_key(id)
    }
    fn push(&mut self, n: NodeOut) {
        self.idx.insert(n.id.clone(), self.list.len());
        self.list.push(n);
    }
    fn file_node(&mut self, path: &str, status: &'static str, context: bool, kind: &'static str, diff: Option<String>) -> String {
        let id = format!("file:{path}");
        if let Some(n) = self.get_mut(&id) {
            if !context {
                n.context = false;
            }
        } else {
            self.push(NodeOut {
                id: id.clone(),
                label: path.to_string(),
                path: path.to_string(),
                kind,
                status,
                context,
                parent: None,
                diff,
                add: 0,
                rem: 0,
                comments: vec![],
                start: None,
                end: None,
            });
        }
        id
    }
}

fn is_test(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    let file = parts.last().copied().unwrap_or("");
    parts[..parts.len().saturating_sub(1)].iter().any(|d| matches!(*d, "test" | "tests" | "Test" | "Tests"))
        || (file.starts_with("test_") && file.ends_with(".py"))
        || file.ends_with("_test.py")
        || file.ends_with("_test.go")
        || path.contains("/src/test/")
}

fn status_word(c: char) -> &'static str {
    match c {
        'A' => "added",
        'D' => "deleted",
        _ => "modified",
    }
}

/// Parse many blobs: cache hits first, then one batched read + parallel parse for the rest.
fn parse_blobs(repo: &Path, cache: &cache::Cache, files: &[(String, String)]) -> Result<HashMap<String, FileInfo>> {
    let mut out: HashMap<String, FileInfo> = HashMap::new();
    let cached: Vec<Option<FileInfo>> = files.par_iter().map(|(_, sha)| cache.get(sha)).collect();
    let mut todo: Vec<&(String, String)> = Vec::new();
    for (f, c) in files.iter().zip(cached) {
        match c {
            Some(info) => {
                out.insert(f.0.clone(), info);
            }
            None => todo.push(f),
        }
    }
    let shas: Vec<String> = todo.iter().map(|(_, s)| s.clone()).collect::<BTreeSet<_>>().into_iter().collect();
    let blobs = git::read_blobs(repo, &shas)?;
    let parsed: Vec<(String, FileInfo)> = todo
        .par_iter()
        .filter_map(|(path, sha)| {
            let src = blobs.get(sha)?;
            let info = lang::parse(Lang::of_path(path)?, src)?;
            cache.put(sha, &info);
            Some((path.clone(), info))
        })
        .collect();
    out.extend(parsed);
    Ok(out)
}

fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("serve") {
        return serve::main();
    }
    let args = Args::parse();
    let repo = std::fs::canonicalize(&args.repo).with_context(|| format!("repo {:?}", args.repo))?;
    let cache = cache::Cache::new(args.no_cache);
    let t0 = Instant::now();
    let mut timings: Vec<(&str, u128)> = Vec::new();
    // Each stage prints `drishti-stage-start <name>` / `drishti-stage-end <name> <ms>` as it happens, so a caller
    // can show progress and tell which stage is stuck.
    let start = |name: &str| eprintln!("drishti-stage-start {name}");
    let mut lap = |name: &'static str, t: &mut Instant| {
        let ms = t.elapsed().as_millis();
        eprintln!("drishti-stage-end {name} {ms}");
        timings.push((name, ms));
        *t = Instant::now();
    };
    let mut t = Instant::now();

    // ---- revisions + PR metadata
    start("meta");
    let mut threads_job = None;
    let (base, head, pr_meta, gh_repo) = if let Some(pr) = args.pr {
        let gh_repo = match &args.gh_repo {
            Some(r) => r.clone(),
            None => gh::repo_name(&repo)?,
        };
        let meta = gh::pr_meta(&repo, &gh_repo, pr)?;
        // Review threads come from GitHub, independent of git: fetch them while we fetch and parse.
        {
            let (repo, gh_repo) = (repo.clone(), gh_repo.clone());
            threads_job = Some(std::thread::spawn(move || gh::review_threads(&repo, &gh_repo, pr)));
        }
        lap("meta", &mut t);
        start("fetch");
        let head_ref = format!("refs/pr-graph/{pr}");
        let have = git::run(&repo, &["rev-parse", "-q", "--verify", &format!("{head_ref}^{{commit}}")]).ok().map(|s| s.trim().to_string());
        let have_base = git::run(&repo, &["rev-parse", "-q", "--verify", &format!("origin/{}", meta.base_ref_name)]).is_ok();
        if have.as_deref() == Some(meta.head_ref_oid.as_str()) && have_base {
            eprintln!("drishti-note fetch skipped: PR head {} already local", &meta.head_ref_oid[..9]);
        } else {
            git::run(&repo, &["fetch", "-q", "origin", &format!("+pull/{pr}/head:{head_ref}"), &meta.base_ref_name])?;
        }
        let base = git::run(&repo, &["merge-base", &format!("origin/{}", meta.base_ref_name), &head_ref])?.trim().to_string();
        let head = git::run(&repo, &["rev-parse", &head_ref])?.trim().to_string();
        (base, head, Some(meta), gh_repo)
    } else {
        let (Some(b), Some(h)) = (&args.base, &args.head) else { bail!("give --pr, or --base and --head") };
        lap("meta", &mut t);
        start("fetch");
        let base = git::run(&repo, &["rev-parse", b])?.trim().to_string();
        let head = git::run(&repo, &["rev-parse", h])?.trim().to_string();
        (base, head, None, args.gh_repo.clone().unwrap_or_else(|| "local/repo".into()))
    };
    lap("fetch", &mut t);

    start("git");
    // ---- what changed, and every code file at head (callers come from anywhere in the repo)
    let changed = git::name_status(&repo, &base, &head)?;
    let head_tree = git::ls_tree(&repo, &head)?;
    let base_tree = git::ls_tree(&repo, &base)?;
    let mut head_code: Vec<(String, String)> =
        head_tree.iter().filter(|(p, _)| Lang::of_path(p).is_some()).map(|(p, s)| (p.clone(), s.clone())).collect();
    head_code.sort();
    lap("git", &mut t);

    start("parse");
    let head_infos = parse_blobs(&repo, &cache, &head_code)?;
    let base_code: Vec<(String, String)> = changed
        .iter()
        .filter(|c| c.status != 'A' && Lang::of_path(&c.old).is_some() && !is_test(&c.new))
        .filter_map(|c| base_tree.get(&c.old).map(|s| (c.old.clone(), s.clone())))
        .collect();
    let base_infos = parse_blobs(&repo, &cache, &base_code)?;
    lap("parse", &mut t);

    // ---- changed symbols
    start("symbols");
    let file_diffs = git::file_diffs(&repo, &base, &head)?;
    let mut nodes = Nodes::default();
    let mut changed_syms: BTreeSet<(String, String)> = BTreeSet::new();
    for c in &changed {
        let path = &c.new;
        let test = is_test(path);
        if Lang::of_path(path).is_none() || test {
            let mut d = file_diffs.get(path).cloned().unwrap_or_default();
            let lines: Vec<&str> = d.split_inclusive('\n').collect();
            if lines.len() > MAX_FILE_DIFF_LINES {
                d = format!("{}\n... {} more lines cut\n", lines[..MAX_FILE_DIFF_LINES].concat(), lines.len() - MAX_FILE_DIFF_LINES);
            }
            let (a, r) = diff::count_changes(&d);
            let id = nodes.file_node(path, status_word(c.status), false, if test { "test" } else { "file" }, Some(d));
            let n = nodes.get_mut(&id).unwrap();
            n.add = a;
            n.rem = r;
            continue;
        }
        let new_t = if c.status == 'D' { None } else { head_infos.get(path) };
        let old_t = base_infos.get(&c.old);
        let fid = nodes.file_node(path, status_word(c.status), false, "file", None);
        let mut quals: BTreeSet<&str> = BTreeSet::new();
        for info in [new_t, old_t].into_iter().flatten() {
            quals.extend(info.syms.iter().map(|s| s.qual.as_str()));
        }
        let (mut fa, mut fr) = (0, 0);
        for q in quals {
            let n = new_t.and_then(|i| i.sym(q));
            let o = old_t.and_then(|i| i.sym(q));
            if let (Some(n), Some(o)) = (n, o) {
                if n.text == o.text {
                    continue;
                }
            }
            if q == "<module>" && n.is_none_or(|s| s.text.trim().is_empty()) && o.is_none_or(|s| s.text.trim().is_empty()) {
                continue;
            }
            let status = match (n, o) {
                (Some(_), Some(_)) => "modified",
                (Some(_), None) => "added",
                _ => "deleted",
            };
            let label = format!("{path}::{q}");
            let d = diff::symbol_diff(
                o.map_or("", |s| s.text.as_str()),
                n.map_or("", |s| s.text.as_str()),
                o.map_or(0, |s| s.start),
                n.map_or(0, |s| s.start),
                &label,
            );
            let (a, r) = diff::count_changes(&d);
            fa += a;
            fr += r;
            let sym = n.or(o).unwrap();
            let is_module = q == "<module>";
            nodes.push(NodeOut {
                id: label,
                label: if is_module { "module scope".into() } else { q.to_string() },
                path: path.clone(),
                kind: sym.kind.as_str(),
                status,
                context: false,
                parent: Some(fid.clone()),
                diff: Some(d),
                add: a,
                rem: r,
                comments: vec![],
                start: n.filter(|_| !is_module).map(|s| s.start),
                end: n.filter(|_| !is_module).map(|s| s.end),
            });
            if n.is_some() {
                changed_syms.insert((path.clone(), q.to_string()));
            }
        }
        let f = nodes.get_mut(&fid).unwrap();
        f.add = fa;
        f.rem = fr;
    }
    lap("symbols", &mut t);

    // ---- edges: every function/method (or whole test file) at head that references a changed symbol
    start("edges");
    let go_mod = head_tree.get("go.mod").and_then(|sha| git::read_blobs(&repo, std::slice::from_ref(sha)).ok()?.remove(sha));
    let index = resolve::Index::new(&head_infos, go_mod.as_deref());
    struct Unit {
        path: String,
        qual: Option<String>, // None = whole (test) file
        targets: Vec<(String, String)>,
    }
    let units: Vec<Unit> = head_code
        .par_iter()
        .flat_map_iter(|(path, _)| {
            let mut out = Vec::new();
            let Some(scope) = index.scope(path) else { return out };
            let info = &head_infos[path];
            let mut emit = |qual: Option<String>, cls: Option<&str>, refs: &[model::Ref]| {
                let mut targets: Vec<(String, String)> = refs
                    .iter()
                    .flat_map(|r| index.resolve(&scope, cls, r))
                    .filter(|t| changed_syms.contains(t))
                    .filter(|t| qual.as_deref() != Some(t.1.as_str()) || t.0 != *path)
                    .collect();
                targets.sort();
                targets.dedup();
                if !targets.is_empty() {
                    out.push(Unit { path: path.clone(), qual, targets });
                }
            };
            if is_test(path) {
                emit(None, None, &info.file_refs);
            } else {
                for s in info.syms.iter().filter(|s| matches!(s.kind, Kind::Function | Kind::Method)) {
                    emit(Some(s.qual.clone()), s.cls.as_deref(), &s.refs);
                }
            }
            out
        })
        .collect();

    let mut edges: BTreeSet<(String, String)> = BTreeSet::new();
    let mut callers_per_target: HashMap<(String, String), usize> = HashMap::new();
    for u in units {
        let src = match &u.qual {
            None => format!("file:{}", u.path),
            Some(q) => format!("{}::{q}", u.path),
        };
        if !nodes.contains(&src) {
            if u.targets.iter().all(|t| callers_per_target.get(t).copied().unwrap_or(0) >= MAX_CONTEXT_PER_TARGET) {
                continue;
            }
            match &u.qual {
                None => {
                    nodes.file_node(&u.path, "unchanged", true, "test", None);
                }
                Some(q) => {
                    let s = head_infos[&u.path].sym(q).unwrap();
                    let fid = nodes.file_node(&u.path, "unchanged", true, "file", None);
                    nodes.push(NodeOut {
                        id: src.clone(),
                        label: q.clone(),
                        path: u.path.clone(),
                        kind: s.kind.as_str(),
                        status: "unchanged",
                        context: true,
                        parent: Some(fid),
                        diff: None,
                        add: 0,
                        rem: 0,
                        comments: vec![],
                        start: Some(s.start),
                        end: Some(s.end),
                    });
                }
            }
        }
        let src_is_context = nodes.get_mut(&src).map(|n| n.context).unwrap_or(false);
        for tgt in &u.targets {
            let tid = format!("{}::{}", tgt.0, tgt.1);
            if nodes.contains(&tid) {
                if src_is_context {
                    *callers_per_target.entry(tgt.clone()).or_default() += 1;
                }
                edges.insert((src.clone(), tid));
            }
        }
    }
    lap("edges", &mut t);

    // ---- review threads onto the symbol whose lines they comment on
    start("threads");
    let mut thread_count = 0;
    if let Some(job) = threads_job {
        let threads = job.join().map_err(|_| anyhow::anyhow!("review-thread fetch panicked"))??;
        thread_count = threads.len();
        for th in threads {
            let mut target = format!("file:{}", th.path);
            if let (Some(info), Some(line)) = (head_infos.get(&th.path), th.head_line) {
                let sym = format!("{}::{}", th.path, info.symbol_at(line as u32));
                if nodes.contains(&sym) {
                    target = sym;
                }
            }
            if !nodes.contains(&target) {
                target = nodes.file_node(&th.path, "unchanged", true, "file", None);
            }
            nodes.get_mut(&target).unwrap().comments.push(th);
        }
    }
    lap("threads", &mut t);

    start("write");
    // ---- output
    let pr = match pr_meta {
        Some(m) => PrOut {
            number: m.number,
            title: m.title,
            url: m.url,
            author: m.author["login"].as_str().unwrap_or_default().to_string(),
            base: m.base_ref_name,
            head: m.head_ref_name,
            sha: head[..9].to_string(),
            sha_full: head.clone(),
            node_id: m.id,
            state: m.state,
            additions: m.additions,
            deletions: m.deletions,
            updated: m.updated_at,
            repo: gh_repo,
        },
        None => PrOut {
            number: 0,
            title: format!("{}..{}", &base[..9], &head[..9]),
            url: String::new(),
            author: String::new(),
            base: base[..9].to_string(),
            head: head[..9].to_string(),
            sha: head[..9].to_string(),
            sha_full: head.clone(),
            node_id: String::new(),
            state: "LOCAL".into(),
            additions: nodes.list.iter().filter(|n| n.parent.is_none()).map(|n| n.add as u64).sum(),
            deletions: nodes.list.iter().filter(|n| n.parent.is_none()).map(|n| n.rem as u64).sum(),
            updated: String::new(),
            repo: gh_repo,
        },
    };
    let n_changed = nodes.list.iter().filter(|n| !n.context && n.parent.is_some()).count();
    let edges_out: Vec<EdgeOut> = edges.into_iter().map(|(source, target)| EdgeOut { source, target }).collect();
    let n_edges = edges_out.len();
    let title = if pr.number > 0 { format!("PR #{} Change Map", pr.number) } else { "Change Map".to_string() };

    if let Some(dir) = &args.out_dir {
        std::fs::create_dir_all(dir)?;
        let diffs: BTreeMap<String, String> =
            nodes.list.iter_mut().filter_map(|n| n.diff.take().map(|d| (n.id.clone(), d))).collect();
        std::fs::write(dir.join("diffs.json"), serde_json::to_vec(&diffs)?)?;
        let data = Data { pr, nodes: nodes.list, edges: edges_out };
        std::fs::write(dir.join("graph.json"), serde_json::to_vec(&data)?)?;
    } else if let Some(out) = &args.html {
        let tpl = match &args.template {
            Some(p) => std::fs::read_to_string(p)?,
            None => include_str!("../../template.html").to_string(),
        };
        let data = Data { pr, nodes: nodes.list, edges: edges_out };
        let payload = serde_json::to_string(&data)?.replace("</", "<\\/");
        std::fs::write(out, tpl.replace("__TITLE__", &title).replace("__HOST_STATE__", "{}").replace("__DATA__", &payload))?;
    } else {
        bail!("give --out-dir or --html");
    }
    lap("write", &mut t);

    let total = t0.elapsed().as_millis();
    let stages: Vec<String> = timings.iter().map(|(n, ms)| format!("{n}={ms}ms")).collect();
    eprintln!(
        "drishti: {n_changed} changed symbols, {n_edges} edges, {thread_count} threads, {} code files at head; {} total={total}ms",
        head_code.len(),
        stages.join(" ")
    );
    Ok(())
}
