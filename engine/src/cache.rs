//! On-disk parse cache keyed by git blob SHA: a file's symbols depend only on its bytes,
//! so a blob parsed once is never parsed again (re-opening a PR, a new push, another PR).

use crate::model::FileInfo;
use std::path::PathBuf;

pub struct Cache {
    dir: Option<PathBuf>,
}

impl Cache {
    pub fn new(disabled: bool) -> Self {
        if disabled {
            return Cache { dir: None };
        }
        let base = std::env::var_os("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")));
        let dir = base.map(|b| b.join("drishti").join(concat!("v", env!("CARGO_PKG_VERSION"))));
        if let Some(d) = &dir {
            let _ = std::fs::create_dir_all(d);
        }
        Cache { dir }
    }

    fn path(&self, sha: &str) -> Option<PathBuf> {
        let d = self.dir.as_ref()?;
        Some(d.join(&sha[..2.min(sha.len())]).join(format!("{sha}.json")))
    }

    pub fn get(&self, sha: &str) -> Option<FileInfo> {
        let bytes = std::fs::read(self.path(sha)?).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    pub fn put(&self, sha: &str, info: &FileInfo) {
        let Some(p) = self.path(sha) else { return };
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(bytes) = serde_json::to_vec(info) {
            // Write to a temp name first so a concurrent reader never sees half a file.
            let tmp = p.with_extension(format!("tmp{}", std::process::id()));
            if std::fs::write(&tmp, bytes).is_ok() {
                let _ = std::fs::rename(tmp, p);
            }
        }
    }
}
