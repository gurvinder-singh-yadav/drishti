//! Per-language symbol extraction on top of tree-sitter.

pub mod go;
pub mod java;
pub mod python;

use crate::model::{FileInfo, Kind, Lang, Sym};
use std::collections::HashSet;
use tree_sitter::{Language, Node, Parser};

pub fn parse(lang: Lang, src: &str) -> Option<FileInfo> {
    let language: Language = match lang {
        Lang::Python => tree_sitter_python::LANGUAGE.into(),
        Lang::Go => tree_sitter_go::LANGUAGE.into(),
        Lang::Java => tree_sitter_java::LANGUAGE.into(),
    };
    let mut parser = Parser::new();
    parser.set_language(&language).ok()?;
    let tree = parser.parse(src, None)?;
    let root = tree.root_node();
    let ctx = Src::new(src);
    let mut info = match lang {
        Lang::Python => python::extract(root, &ctx),
        Lang::Go => go::extract(root, &ctx),
        Lang::Java => java::extract(root, &ctx),
    };
    add_module_scope(&mut info, &ctx);
    Some(info)
}

/// Source text plus its line table.
pub struct Src<'a> {
    pub text: &'a str,
    lines: Vec<&'a str>,
}

impl<'a> Src<'a> {
    pub fn new(text: &'a str) -> Self {
        Src { text, lines: text.split_inclusive('\n').collect() }
    }

    pub fn node(&self, n: Node) -> &'a str {
        &self.text[n.byte_range()]
    }

    /// 1-based inclusive lines of `n`.
    pub fn lines_of(&self, n: Node) -> (u32, u32) {
        let start = n.start_position().row as u32 + 1;
        let end_pos = n.end_position();
        let mut end = end_pos.row as u32 + 1;
        if end_pos.column == 0 && end > start {
            end -= 1;
        }
        (start, end)
    }

    pub fn line_text(&self, start: u32, end: u32) -> String {
        let s = (start as usize).saturating_sub(1).min(self.lines.len());
        let e = (end as usize).min(self.lines.len());
        self.lines[s..e].concat()
    }

    /// Lines in `start..=end` that are not in `skip`.
    pub fn line_text_without(&self, start: u32, end: u32, skip: &HashSet<u32>) -> String {
        let mut out = String::new();
        for ln in start..=end {
            if skip.contains(&ln) {
                continue;
            }
            if let Some(l) = self.lines.get(ln as usize - 1) {
                out.push_str(l);
            }
        }
        out
    }

    pub fn line_count(&self) -> u32 {
        self.lines.len() as u32
    }
}

pub fn named_children(n: Node) -> Vec<Node> {
    let mut cur = n.walk();
    n.named_children(&mut cur).collect()
}

/// Module scope = non-blank lines not covered by any top-level symbol (imports, `if __name__`, …).
fn add_module_scope(info: &mut FileInfo, src: &Src) {
    let mut covered = HashSet::new();
    for s in &info.syms {
        if matches!(s.kind, Kind::Method) {
            continue;
        }
        for l in s.start..=s.end {
            covered.insert(l);
        }
    }
    let mut text = String::new();
    for ln in 1..=src.line_count() {
        if covered.contains(&ln) {
            continue;
        }
        let l = src.line_text(ln, ln);
        if !l.trim().is_empty() {
            text.push_str(&l);
        }
    }
    info.syms.push(Sym {
        qual: "<module>".into(),
        kind: Kind::Module,
        start: 1,
        end: src.line_count().max(1),
        text,
        cls: None,
        refs: vec![],
    });
}

/// Order-preserving de-duplication.
pub fn dedup<T: std::hash::Hash + Eq + Clone>(v: Vec<T>) -> Vec<T> {
    let mut seen = HashSet::new();
    v.into_iter().filter(|x| seen.insert(x.clone())).collect()
}

#[cfg(test)]
mod tests;
