//! `drishti serve --repo R --rev SHA`: a long-running code index for one revision.
//! Reads one JSON request per line on stdin and writes one JSON response per line on stdout:
//!   {"id":1,"op":"file","path":"a.py"}                                  → file text + its symbols
//!   {"id":2,"op":"def","path":"a.py","line":12,"name":"foo","qualifier":"mod"} → definitions
//!   {"id":3,"op":"usages","path":"a.py","qual":"foo"}  (or path+line+name)  → functions that use it
//!   {"id":4,"op":"symbols","q":"handle"}                                   → definitions by name
//! The index is built from the parse cache, so start-up after a normal drishti run is fast.

use crate::model::{FileInfo, Kind, Lang, Ref};
use crate::resolve::{Index, Target};
use crate::{git, parse_blobs};
use anyhow::{Context, Result};
use clap::Parser as _;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::time::Instant;

#[derive(clap::Parser)]
struct ServeArgs {
    #[arg(long)]
    repo: PathBuf,
    #[arg(long)]
    rev: String,
    #[arg(long)]
    no_cache: bool,
}

#[derive(Serialize, Clone)]
struct SymOut {
    path: String,
    qual: String,
    kind: &'static str,
    start: u32,
    end: u32,
}

const MAX_RESULTS: usize = 200;

pub fn main() -> Result<()> {
    let args = ServeArgs::parse_from(std::env::args().skip(1));
    let t0 = Instant::now();
    let repo = std::fs::canonicalize(&args.repo).with_context(|| format!("repo {:?}", args.repo))?;
    let rev = git::run(&repo, &["rev-parse", &args.rev])?.trim().to_string();
    let tree = git::ls_tree(&repo, &rev)?;
    let mut code: Vec<(String, String)> = tree.iter().filter(|(p, _)| Lang::of_path(p).is_some()).map(|(p, s)| (p.clone(), s.clone())).collect();
    code.sort();
    let cache = crate::cache::Cache::new(args.no_cache);
    let infos: HashMap<String, FileInfo> = parse_blobs(&repo, &cache, &code)?;
    let go_mod = tree.get("go.mod").and_then(|sha| git::read_blobs(&repo, std::slice::from_ref(sha)).ok()?.remove(sha));
    let index = Index::new(&infos, go_mod.as_deref());
    let mut reverse: Option<HashMap<Target, Vec<SymOut>>> = None;
    eprintln!("drishti-serve ready files={} ms={}", infos.len(), t0.elapsed().as_millis());

    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let t = Instant::now();
        let req: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                writeln!(out, "{}", json!({"id": null, "error": format!("bad request: {e}")}))?;
                continue;
            }
        };
        let id = req["id"].clone();
        let result = handle(&req, &repo, &tree, &infos, &index, &mut reverse);
        let resp = match result {
            Ok(v) => json!({"id": id, "result": v, "ms": t.elapsed().as_millis() as u64}),
            Err(e) => json!({"id": id, "error": e.to_string(), "ms": t.elapsed().as_millis() as u64}),
        };
        writeln!(out, "{resp}")?;
        out.flush()?;
    }
    Ok(())
}

fn sym_out(path: &str, info: &FileInfo, qual: &str) -> Option<SymOut> {
    let s = info.sym(qual)?;
    Some(SymOut { path: path.to_string(), qual: s.qual.clone(), kind: s.kind.as_str(), start: s.start, end: s.end })
}

fn str_field<'a>(req: &'a Value, k: &str) -> Result<&'a str> {
    req[k].as_str().with_context(|| format!("missing \"{k}\""))
}

/// Definitions of `name` as used at `path:line` (optionally `qualifier.name`). Exact (import-resolved) first;
/// if nothing resolves, every definition with that name in the repo.
fn definitions(req: &Value, infos: &HashMap<String, FileInfo>, index: &Index) -> Result<(Vec<SymOut>, bool)> {
    let path = str_field(req, "path")?;
    let name = str_field(req, "name")?;
    let line = req["line"].as_u64().unwrap_or(1) as u32;
    let qualifier = req["qualifier"].as_str().filter(|q| !q.is_empty());
    let mut found: Vec<SymOut> = Vec::new();
    if let (Some(info), Some(scope)) = (infos.get(path), index.scope(path)) {
        // The token may itself be a definition (`def foo`, `func (s *S) Foo`, `class Foo`).
        let here = info.symbol_at(line);
        if let Some(s) = info.sym(&here) {
            if s.start == line && (s.qual == name || s.qual.ends_with(&format!(".{name}"))) {
                found.extend(sym_out(path, info, &s.qual));
            }
        }
        let cls = info.sym(&here).and_then(|s| s.cls.clone());
        let refs: Vec<Ref> = match qualifier {
            Some("self" | "cls" | "this") => vec![Ref::Member(name.to_string())],
            Some(q) => vec![Ref::Attr(q.to_string(), name.to_string()), Ref::Member(name.to_string())],
            None => vec![Ref::Name(name.to_string()), Ref::Member(name.to_string())],
        };
        for r in &refs {
            for (p, q) in index.resolve(&scope, cls.as_deref(), r) {
                if let Some(i) = infos.get(&p) {
                    found.extend(sym_out(&p, i, &q));
                }
            }
        }
    }
    dedup_syms(&mut found);
    if !found.is_empty() {
        return Ok((found, true));
    }
    let suffix = format!(".{name}");
    let mut all: Vec<SymOut> = infos
        .iter()
        .flat_map(|(p, i)| i.syms.iter().filter(|s| s.kind != Kind::Module && (s.qual == name || s.qual.ends_with(&suffix))).map(move |s| (p, s)))
        .map(|(p, s)| SymOut { path: p.clone(), qual: s.qual.clone(), kind: s.kind.as_str(), start: s.start, end: s.end })
        .collect();
    all.sort_by(|a, b| a.path.cmp(&b.path).then(a.start.cmp(&b.start)));
    all.truncate(MAX_RESULTS);
    Ok((all, false))
}

fn dedup_syms(v: &mut Vec<SymOut>) {
    let mut seen = std::collections::HashSet::new();
    v.retain(|s| seen.insert((s.path.clone(), s.qual.clone())));
}

/// target → every function/method (or whole test file) that references it. Built once, on the first usages query.
fn build_reverse(infos: &HashMap<String, FileInfo>, index: &Index) -> HashMap<Target, Vec<SymOut>> {
    use rayon::prelude::*;
    let mut paths: Vec<&String> = infos.keys().collect();
    paths.sort();
    let pairs: Vec<(Target, SymOut)> = paths
        .par_iter()
        .flat_map_iter(|path| {
            let mut out = Vec::new();
            let Some(scope) = index.scope(path) else { return out };
            let info = &infos[*path];
            for s in info.syms.iter().filter(|s| matches!(s.kind, Kind::Function | Kind::Method)) {
                let mut targets: Vec<Target> = s.refs.iter().flat_map(|r| index.resolve(&scope, s.cls.as_deref(), r)).collect();
                targets.sort();
                targets.dedup();
                for t in targets {
                    if t.0 == **path && t.1 == s.qual {
                        continue;
                    }
                    out.push((t, SymOut { path: (*path).clone(), qual: s.qual.clone(), kind: s.kind.as_str(), start: s.start, end: s.end }));
                }
            }
            // Module-level code and tests: attribute references made outside any function to the file itself.
            let module_refs: Vec<Target> = {
                let mut v: Vec<Target> = info.file_refs.iter().flat_map(|r| index.resolve(&scope, None, r)).collect();
                v.sort();
                v.dedup();
                v
            };
            let n_lines = info.syms.iter().find(|s| s.kind == Kind::Module).map(|s| s.end).unwrap_or(1);
            for t in module_refs {
                if out.iter().any(|(tt, _)| *tt == t) {
                    continue;
                }
                out.push((t, SymOut { path: (*path).clone(), qual: "<module>".into(), kind: "module", start: 1, end: n_lines }));
            }
            out
        })
        .collect();
    let mut map: HashMap<Target, Vec<SymOut>> = HashMap::new();
    for (t, s) in pairs {
        map.entry(t).or_default().push(s);
    }
    map
}

fn handle(
    req: &Value,
    repo: &std::path::Path,
    tree: &HashMap<String, String>,
    infos: &HashMap<String, FileInfo>,
    index: &Index,
    reverse: &mut Option<HashMap<Target, Vec<SymOut>>>,
) -> Result<Value> {
    match str_field(req, "op")? {
        "file" => {
            let path = str_field(req, "path")?;
            let sha = tree.get(path).with_context(|| format!("{path} is not in this revision"))?;
            let content = git::read_blobs(repo, std::slice::from_ref(sha))?.remove(sha).unwrap_or_default();
            let symbols: Vec<SymOut> = infos
                .get(path)
                .map(|i| i.syms.iter().filter(|s| s.kind != Kind::Module).map(|s| SymOut { path: path.to_string(), qual: s.qual.clone(), kind: s.kind.as_str(), start: s.start, end: s.end }).collect())
                .unwrap_or_default();
            Ok(json!({"path": path, "content": content, "symbols": symbols, "lang": Lang::of_path(path).map(|l| format!("{l:?}").to_lowercase())}))
        }
        "def" => {
            let (defs, exact) = definitions(req, infos, index)?;
            Ok(json!({"definitions": defs, "exact": exact}))
        }
        "usages" => {
            // Target: an explicit symbol, or whatever the token at path:line resolves to.
            let target: Option<SymOut> = match req["qual"].as_str() {
                Some(q) => {
                    let p = str_field(req, "path")?;
                    infos.get(p).and_then(|i| sym_out(p, i, q))
                }
                None => definitions(req, infos, index)?.0.into_iter().next(),
            };
            let Some(target) = target else { return Ok(json!({"target": null, "usages": []})) };
            let rev = reverse.get_or_insert_with(|| build_reverse(infos, index));
            let mut usages = rev.get(&(target.path.clone(), target.qual.clone())).cloned().unwrap_or_default();
            usages.sort_by(|a, b| a.path.cmp(&b.path).then(a.start.cmp(&b.start)));
            let total = usages.len();
            usages.truncate(MAX_RESULTS);
            Ok(json!({"target": target, "usages": usages, "total": total}))
        }
        "symbols" => {
            let q = str_field(req, "q")?.to_lowercase();
            let mut hits: BTreeMap<(u8, String, u32), SymOut> = BTreeMap::new();
            for (p, i) in infos {
                for s in i.syms.iter().filter(|s| s.kind != Kind::Module) {
                    let name = s.qual.rsplit('.').next().unwrap_or(&s.qual).to_lowercase();
                    let rank = if name == q { 0 } else if name.starts_with(&q) { 1 } else if s.qual.to_lowercase().contains(&q) { 2 } else { continue };
                    hits.insert((rank, p.clone(), s.start), SymOut { path: p.clone(), qual: s.qual.clone(), kind: s.kind.as_str(), start: s.start, end: s.end });
                    if hits.len() > 2000 {
                        break;
                    }
                }
            }
            Ok(json!({"symbols": hits.into_values().take(50).collect::<Vec<_>>()}))
        }
        other => anyhow::bail!("unknown op {other}"),
    }
}
