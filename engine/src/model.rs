//! Language-neutral view of one source file: its top-level symbols, the references each
//! symbol makes, and its raw imports. Everything here depends only on the file's bytes, so a
//! `FileInfo` is cached by git blob SHA and reused across PRs.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Lang {
    Python,
    Go,
    Java,
}

impl Lang {
    pub fn of_path(path: &str) -> Option<Lang> {
        if path.ends_with(".py") {
            Some(Lang::Python)
        } else if path.ends_with(".go") {
            Some(Lang::Go)
        } else if path.ends_with(".java") {
            Some(Lang::Java)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Function,
    Method,
    Class,
    Const,
    Module,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Function => "function",
            Kind::Method => "method",
            Kind::Class => "class",
            Kind::Const => "const",
            Kind::Module => "module",
        }
    }
}

/// A reference made from inside a symbol, before it is resolved against imports.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Ref {
    /// A bare name: `foo()`, `FOO`, `Foo`.
    Name(String),
    /// A member of the enclosing class or receiver: `self.foo`, `this.foo()`, `r.Foo()`.
    Member(String),
    /// `base.attr` where `base` is a plain identifier (module alias, package, class).
    Attr(String, String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sym {
    /// `name` for top-level symbols, `Class.name` for methods, `<module>` for module scope.
    pub qual: String,
    pub kind: Kind,
    /// 1-based inclusive line range in the file.
    pub start: u32,
    pub end: u32,
    /// The symbol's own source text (for a class: without its methods' lines).
    pub text: String,
    /// Enclosing class or receiver type, for methods and classes.
    pub cls: Option<String>,
    /// References made by this symbol (functions and methods only).
    pub refs: Vec<Ref>,
}

/// One import statement, still in source form; resolved to repo files at link time.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Import {
    /// Python `import a.b [as x]`: local name → module.
    PyModule { local: String, module: String, aliased: bool },
    /// Python `from <level dots><module> import name [as local]`.
    PyFrom { local: String, level: u32, module: String, name: String },
    /// Go `import [alias] "path"`.
    Go { local: String, path: String },
    /// Java `import a.b.C;` (class) or `import a.b.*;` (package, `wildcard = true`).
    Java { local: String, fq: String, wildcard: bool },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileInfo {
    pub lang: Lang,
    pub syms: Vec<Sym>,
    pub imports: Vec<Import>,
    /// Go package name or Java package (`com.example.x`).
    pub package: Option<String>,
    /// Every reference in the file, used when a whole file counts as one caller (tests).
    pub file_refs: Vec<Ref>,
}

impl FileInfo {
    pub fn sym(&self, qual: &str) -> Option<&Sym> {
        self.syms.iter().find(|s| s.qual == qual)
    }

    /// Smallest symbol whose range contains `line`, else module scope.
    pub fn symbol_at(&self, line: u32) -> String {
        let mut best: Option<&Sym> = None;
        for s in &self.syms {
            if s.kind == Kind::Module {
                continue;
            }
            if s.start <= line && line <= s.end {
                let better = match best {
                    None => true,
                    Some(b) => (s.end - s.start) < (b.end - b.start),
                };
                if better {
                    best = Some(s);
                }
            }
        }
        best.map(|s| s.qual.clone()).unwrap_or_else(|| "<module>".to_string())
    }
}
