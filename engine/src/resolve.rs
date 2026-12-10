//! Turns a symbol's references into `(file, qual)` targets, using the file's imports and a
//! repo-wide index. Name-based with import scoping; no type inference (calls through a
//! variable of some class type are not resolved).

use crate::model::{FileInfo, Import, Lang, Ref};
use std::collections::{HashMap, HashSet};

pub type Target = (String, String);

pub struct Index<'a> {
    files: &'a HashMap<String, FileInfo>,
    py_files: HashSet<&'a str>,
    go_module: Option<String>,
    /// Go package dir → top-level name (and `Type.Method`) → file.
    go_dirs: HashMap<String, HashMap<String, String>>,
    /// Java package → class → file.
    java_pkgs: HashMap<String, HashMap<String, String>>,
}

enum Bound {
    PyModule(String),
    PyName(String, String),
    GoDir(String),
    JavaClass(String, String),
    JavaMember(String, String, String),
}

pub struct Scope<'a> {
    path: &'a str,
    info: &'a FileInfo,
    defs: HashSet<&'a str>,
    bound: HashMap<String, Bound>,
    wildcard_pkgs: Vec<String>,
}

fn dir_of(path: &str) -> &str {
    path.rsplit_once('/').map(|(d, _)| d).unwrap_or("")
}

impl<'a> Index<'a> {
    pub fn new(files: &'a HashMap<String, FileInfo>, go_mod: Option<&str>) -> Self {
        let mut idx = Index {
            files,
            py_files: HashSet::new(),
            go_module: go_mod.and_then(parse_go_module),
            go_dirs: HashMap::new(),
            java_pkgs: HashMap::new(),
        };
        for (path, info) in files {
            match info.lang {
                Lang::Python => {
                    idx.py_files.insert(path.as_str());
                }
                Lang::Go => {
                    let names = idx.go_dirs.entry(dir_of(path).to_string()).or_default();
                    for s in &info.syms {
                        names.entry(s.qual.clone()).or_insert_with(|| path.clone());
                    }
                }
                Lang::Java => {
                    if let Some(pkg) = &info.package {
                        let classes = idx.java_pkgs.entry(pkg.clone()).or_default();
                        for s in info.syms.iter().filter(|s| s.kind == crate::model::Kind::Class) {
                            classes.entry(s.qual.clone()).or_insert_with(|| path.clone());
                        }
                    }
                }
            }
        }
        idx
    }

    fn py_module_file(&self, module: &str) -> Option<String> {
        let base = module.replace('.', "/");
        [format!("{base}.py"), format!("{base}/__init__.py")].into_iter().find(|cand| self.py_files.contains(cand.as_str()))
    }

    fn java_class(&self, fq: &str) -> Option<(String, String)> {
        let (pkg, cls) = fq.rsplit_once('.')?;
        self.java_pkgs.get(pkg)?.get(cls).map(|p| (p.clone(), cls.to_string()))
    }

    pub fn scope(&'a self, path: &'a str) -> Option<Scope<'a>> {
        let info = self.files.get(path)?;
        let defs = info.syms.iter().map(|s| s.qual.as_str()).collect();
        let mut bound = HashMap::new();
        let mut wildcard_pkgs = Vec::new();
        let pkg_parts: Vec<&str> = dir_of(path).split('/').filter(|s| !s.is_empty()).collect();
        for imp in &info.imports {
            match imp {
                Import::PyModule { local, module, aliased } => {
                    if let Some(f) = self.py_module_file(module) {
                        if *aliased || !module.contains('.') {
                            bound.insert(local.clone(), Bound::PyModule(f));
                        }
                    }
                }
                Import::PyFrom { local, level, module, name } => {
                    let full = if *level > 0 {
                        let keep = pkg_parts.len().saturating_sub(*level as usize - 1);
                        let mut parts: Vec<&str> = pkg_parts[..keep].to_vec();
                        if !module.is_empty() {
                            parts.push(module);
                        }
                        parts.join(".")
                    } else {
                        module.clone()
                    };
                    let sub = if full.is_empty() { name.clone() } else { format!("{full}.{name}") };
                    if let Some(f) = self.py_module_file(&sub) {
                        bound.insert(local.clone(), Bound::PyModule(f));
                    } else if let Some(f) = self.py_module_file(&full) {
                        bound.insert(local.clone(), Bound::PyName(f, name.clone()));
                    }
                }
                Import::Go { local, path: ipath } => {
                    if let Some(m) = &self.go_module {
                        if let Some(rest) = ipath.strip_prefix(m.as_str()) {
                            let dir = rest.trim_start_matches('/').to_string();
                            if self.go_dirs.contains_key(&dir) {
                                bound.insert(local.clone(), Bound::GoDir(dir));
                            }
                        }
                    }
                }
                Import::Java { local, fq, wildcard } => {
                    if *wildcard {
                        wildcard_pkgs.push(fq.clone());
                    } else if let Some((cls_fq, member)) = fq.split_once('#') {
                        if let Some((p, cls)) = self.java_class(cls_fq) {
                            bound.insert(local.clone(), Bound::JavaMember(p, cls, member.to_string()));
                        }
                    } else if let Some((p, cls)) = self.java_class(fq) {
                        bound.insert(local.clone(), Bound::JavaClass(p, cls));
                    }
                }
            }
        }
        Some(Scope { path, info, defs, bound, wildcard_pkgs })
    }

    /// Possible targets of `r` made inside a symbol of class `cls` in `scope`.
    pub fn resolve(&self, scope: &Scope, cls: Option<&str>, r: &Ref) -> Vec<Target> {
        let here = |q: String| (scope.path.to_string(), q);
        match scope.info.lang {
            Lang::Python => match r {
                Ref::Member(a) => cls.map(|c| vec![here(format!("{c}.{a}"))]).unwrap_or_default(),
                Ref::Name(n) => {
                    if scope.defs.contains(n.as_str()) {
                        vec![here(n.clone())]
                    } else if let Some(Bound::PyName(f, name)) = scope.bound.get(n) {
                        vec![(f.clone(), name.clone())]
                    } else {
                        vec![]
                    }
                }
                Ref::Attr(b, a) => match scope.bound.get(b) {
                    Some(Bound::PyModule(f)) => vec![(f.clone(), a.clone())],
                    _ if scope.defs.contains(b.as_str()) => vec![here(format!("{b}.{a}"))],
                    _ => vec![],
                },
            },
            Lang::Go => {
                let dir = dir_of(scope.path);
                let in_dir = |d: &str, q: &str| -> Option<Target> {
                    self.go_dirs.get(d).and_then(|m| m.get(q)).map(|p| (p.clone(), q.to_string()))
                };
                match r {
                    Ref::Member(a) => cls.and_then(|c| in_dir(dir, &format!("{c}.{a}"))).into_iter().collect(),
                    Ref::Name(n) => in_dir(dir, n).into_iter().collect(),
                    Ref::Attr(b, a) => match scope.bound.get(b) {
                        Some(Bound::GoDir(d)) => in_dir(d, a).into_iter().collect(),
                        _ => in_dir(dir, &format!("{b}.{a}")).into_iter().collect(),
                    },
                }
            }
            Lang::Java => {
                let class_of = |n: &str| -> Option<(String, String)> {
                    if scope.defs.contains(n) {
                        return Some((scope.path.to_string(), n.to_string()));
                    }
                    if let Some(Bound::JavaClass(p, c)) = scope.bound.get(n) {
                        return Some((p.clone(), c.clone()));
                    }
                    let pkgs = scope.info.package.iter().chain(scope.wildcard_pkgs.iter());
                    for pkg in pkgs {
                        if let Some(p) = self.java_pkgs.get(pkg).and_then(|m| m.get(n)) {
                            return Some((p.clone(), n.to_string()));
                        }
                    }
                    None
                };
                match r {
                    Ref::Member(a) => match (cls, scope.bound.get(a)) {
                        (_, Some(Bound::JavaMember(p, c, m))) => vec![(p.clone(), format!("{c}.{m}"))],
                        (Some(c), _) => vec![here(format!("{c}.{a}"))],
                        _ => vec![],
                    },
                    Ref::Name(n) => match scope.bound.get(n) {
                        Some(Bound::JavaMember(p, c, m)) => vec![(p.clone(), format!("{c}.{m}"))],
                        _ => class_of(n).into_iter().collect(),
                    },
                    Ref::Attr(b, a) => class_of(b).map(|(p, c)| vec![(p, format!("{c}.{a}"))]).unwrap_or_default(),
                }
            }
        }
    }
}

fn parse_go_module(go_mod: &str) -> Option<String> {
    go_mod
        .lines()
        .find_map(|l| l.trim().strip_prefix("module ").map(|m| m.trim().trim_matches('"').to_string()))
}
