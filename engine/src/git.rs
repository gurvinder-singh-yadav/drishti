//! Thin wrappers over the `git` CLI.

use anyhow::{bail, Context, Result};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

/// `git` that can never block on a prompt (no terminal when run from the extension):
/// HTTPS credential prompts are off and SSH runs in batch mode unless the user set their own SSH command.
fn git_cmd(repo: &Path) -> Command {
    let mut c = Command::new("git");
    c.current_dir(repo).env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "never");
    if std::env::var_os("GIT_SSH_COMMAND").is_none() {
        c.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }
    c
}

pub fn run(repo: &Path, args: &[&str]) -> Result<String> {
    let out = git_cmd(repo).args(args).output().context("running git")?;
    if !out.status.success() {
        bail!("git {} failed: {}", args.join(" "), String::from_utf8_lossy(&out.stderr));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// path → blob SHA for every blob at `rev`.
pub fn ls_tree(repo: &Path, rev: &str) -> Result<HashMap<String, String>> {
    let out = run(repo, &["ls-tree", "-r", "--full-tree", rev])?;
    Ok(out
        .lines()
        .filter_map(|l| {
            let (meta, path) = l.split_once('\t')?;
            let mut it = meta.split_whitespace();
            let (_mode, kind, sha) = (it.next()?, it.next()?, it.next()?);
            (kind == "blob").then(|| (path.to_string(), sha.to_string()))
        })
        .collect())
}

/// Contents of many blobs with one `git cat-file --batch` process.
pub fn read_blobs(repo: &Path, shas: &[String]) -> Result<HashMap<String, String>> {
    if shas.is_empty() {
        return Ok(HashMap::new());
    }
    let mut child = git_cmd(repo)
        .args(["cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .context("spawning git cat-file")?;
    let mut stdin = child.stdin.take().unwrap();
    let input: String = shas.iter().map(|s| format!("{s}\n")).collect();
    let writer = std::thread::spawn(move || stdin.write_all(input.as_bytes()));
    let mut out = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut out)?;
    writer.join().ok();
    child.wait()?;

    let mut res = HashMap::new();
    let mut i = 0;
    for sha in shas {
        let Some(nl) = out[i..].iter().position(|&b| b == b'\n') else { break };
        let header = String::from_utf8_lossy(&out[i..i + nl]).into_owned();
        i += nl + 1;
        let parts: Vec<&str> = header.split_whitespace().collect();
        if parts.len() < 3 {
            continue; // "<sha> missing"
        }
        let size: usize = parts[2].parse().unwrap_or(0);
        res.insert(sha.clone(), String::from_utf8_lossy(&out[i..i + size]).into_owned());
        i += size + 1;
    }
    Ok(res)
}

pub struct Change {
    pub status: char,
    pub old: String,
    pub new: String,
}

pub fn name_status(repo: &Path, base: &str, head: &str) -> Result<Vec<Change>> {
    let out = run(repo, &["diff", "--name-status", "-M", base, head])?;
    Ok(out
        .lines()
        .filter_map(|l| {
            let parts: Vec<&str> = l.split('\t').collect();
            let status = parts.first()?.chars().next()?;
            let (old, new) = match (status, parts.len()) {
                ('R' | 'C', 3) => (parts[1], parts[2]),
                (_, n) if n >= 2 => (parts[1], parts[1]),
                _ => return None,
            };
            Some(Change { status, old: old.to_string(), new: new.to_string() })
        })
        .collect())
}

/// The whole `base..head` diff in one git call, split per file and keyed by the new path.
pub fn file_diffs(repo: &Path, base: &str, head: &str) -> Result<std::collections::HashMap<String, String>> {
    let out = run(repo, &["diff", "-M", base, head])?;
    let mut res = std::collections::HashMap::new();
    let mut cur: Option<(String, String)> = None;
    for line in out.split_inclusive('\n') {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            if let Some((p, d)) = cur.take() {
                res.insert(p, d);
            }
            // "a/<old> b/<new>": the new path is after the last " b/".
            let path = rest.trim_end().rsplit_once(" b/").map(|(_, n)| n.to_string()).unwrap_or_default();
            cur = Some((path, String::new()));
        }
        if let Some((_, d)) = cur.as_mut() {
            d.push_str(line);
        }
    }
    if let Some((p, d)) = cur {
        res.insert(p, d);
    }
    Ok(res)
}
