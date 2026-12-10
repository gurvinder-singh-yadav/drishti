//! GitHub data through the `gh` CLI (the user's existing login).

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::process::Command;

fn gh(repo: &Path, args: &[&str]) -> Result<String> {
    // Never wait for an interactive prompt: there is no terminal when called from the extension.
    let out = Command::new("gh").args(args).current_dir(repo).env("GH_PROMPT_DISABLED", "1").env("GIT_TERMINAL_PROMPT", "0")
        .output().context("running gh")?;
    if !out.status.success() {
        bail!("gh {} failed: {}", args.join(" "), String::from_utf8_lossy(&out.stderr));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub fn repo_name(repo: &Path) -> Result<String> {
    let v: Value = serde_json::from_str(&gh(repo, &["repo", "view", "--json", "nameWithOwner"])?)?;
    Ok(v["nameWithOwner"].as_str().unwrap_or_default().to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrMeta {
    pub id: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub author: Value,
    pub base_ref_name: String,
    pub head_ref_oid: String,
    pub head_ref_name: String,
    pub additions: u64,
    pub deletions: u64,
    pub state: String,
    pub updated_at: String,
}

pub fn pr_meta(repo: &Path, gh_repo: &str, pr: u64) -> Result<PrMeta> {
    let out = gh(
        repo,
        &[
            "pr", "view", &pr.to_string(), "--repo", gh_repo, "--json",
            "id,number,title,url,author,baseRefName,headRefName,headRefOid,additions,deletions,state,updatedAt",
        ],
    )?;
    Ok(serde_json::from_str(&out)?)
}

#[derive(Debug, Clone, Serialize)]
pub struct ThreadItem {
    pub id: Option<u64>,
    pub author: String,
    pub body: String,
    pub at: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Thread {
    pub thread_id: String,
    pub resolved: bool,
    pub outdated: bool,
    pub line: Option<u64>,
    pub items: Vec<ThreadItem>,
    #[serde(skip)]
    pub path: String,
    #[serde(skip)]
    pub head_line: Option<u64>,
}

pub fn review_threads(repo: &Path, gh_repo: &str, pr: u64) -> Result<Vec<Thread>> {
    let (owner, name) = gh_repo.split_once('/').context("repo must be owner/name")?;
    let q = "query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){\
             reviewThreads(first:100){nodes{id isResolved isOutdated path line originalLine \
             comments(first:50){nodes{databaseId author{login} body createdAt url}}}}}}}";
    let out = gh(
        repo,
        &["api", "graphql", "-f", &format!("query={q}"), "-f", &format!("o={owner}"), "-f", &format!("n={name}"), "-F", &format!("p={pr}")],
    )?;
    let v: Value = serde_json::from_str(&out)?;
    let nodes = v["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"].as_array().cloned().unwrap_or_default();
    Ok(nodes
        .into_iter()
        .map(|t| {
            let head_line = t["line"].as_u64();
            Thread {
                thread_id: t["id"].as_str().unwrap_or_default().to_string(),
                resolved: t["isResolved"].as_bool().unwrap_or(false),
                outdated: t["isOutdated"].as_bool().unwrap_or(false),
                line: head_line.or_else(|| t["originalLine"].as_u64()),
                path: t["path"].as_str().unwrap_or_default().to_string(),
                head_line,
                items: t["comments"]["nodes"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|c| ThreadItem {
                        id: c["databaseId"].as_u64(),
                        author: c["author"]["login"].as_str().unwrap_or("ghost").to_string(),
                        body: c["body"].as_str().unwrap_or_default().to_string(),
                        at: c["createdAt"].as_str().unwrap_or_default().to_string(),
                        url: c["url"].as_str().unwrap_or_default().to_string(),
                    })
                    .collect(),
            }
        })
        .collect())
}
