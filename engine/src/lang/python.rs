//! Python: top-level functions, classes (+ methods) and module constants; `import` / `from … import`.

use super::{dedup, named_children, Src};
use crate::model::{FileInfo, Import, Kind, Lang, Ref, Sym};
use std::collections::HashSet;
use tree_sitter::Node;

pub fn extract(root: Node, src: &Src) -> FileInfo {
    let mut syms = Vec::new();
    for child in named_children(root) {
        match child.kind() {
            "function_definition" => syms.push(function(child, child, None, src)),
            "class_definition" => class(child, child, src, &mut syms),
            "decorated_definition" => {
                if let Some(def) = child.child_by_field_name("definition") {
                    match def.kind() {
                        "function_definition" => syms.push(function(def, child, None, src)),
                        "class_definition" => class(def, child, src, &mut syms),
                        _ => {}
                    }
                }
            }
            "expression_statement" => {
                if let Some(asg) = named_children(child).into_iter().find(|n| n.kind() == "assignment") {
                    if let Some(left) = asg.child_by_field_name("left") {
                        if left.kind() == "identifier" {
                            let (start, end) = src.lines_of(child);
                            syms.push(Sym {
                                qual: src.node(left).to_string(),
                                kind: Kind::Const,
                                start,
                                end,
                                text: src.line_text(start, end),
                                cls: None,
                                refs: vec![],
                            });
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let mut imports = Vec::new();
    collect_imports(root, src, &mut imports);
    FileInfo { lang: Lang::Python, syms, imports, package: None, file_refs: refs(root, src) }
}

/// `def_node` is the `function_definition`; `outer` includes decorators (its range is the symbol's).
fn function(def_node: Node, outer: Node, cls: Option<&str>, src: &Src) -> Sym {
    let name = def_node.child_by_field_name("name").map(|n| src.node(n)).unwrap_or("?");
    let (start, end) = src.lines_of(outer);
    Sym {
        qual: match cls {
            Some(c) => format!("{c}.{name}"),
            None => name.to_string(),
        },
        kind: if cls.is_some() { Kind::Method } else { Kind::Function },
        start,
        end,
        text: src.line_text(start, end),
        cls: cls.map(str::to_string),
        refs: refs(outer, src),
    }
}

fn class(def_node: Node, outer: Node, src: &Src, out: &mut Vec<Sym>) {
    let name = def_node.child_by_field_name("name").map(|n| src.node(n)).unwrap_or("?").to_string();
    let (start, end) = src.lines_of(outer);
    let mut method_lines = HashSet::new();
    if let Some(body) = def_node.child_by_field_name("body") {
        for m in named_children(body) {
            let (def, outer_m) = match m.kind() {
                "function_definition" => (m, m),
                "decorated_definition" => match m.child_by_field_name("definition") {
                    Some(d) if d.kind() == "function_definition" => (d, m),
                    _ => continue,
                },
                _ => continue,
            };
            let sym = function(def, outer_m, Some(&name), src);
            for l in sym.start..=sym.end {
                method_lines.insert(l);
            }
            out.push(sym);
        }
    }
    out.push(Sym {
        qual: name.clone(),
        kind: Kind::Class,
        start,
        end,
        text: src.line_text_without(start, end, &method_lines),
        cls: Some(name),
        refs: vec![],
    });
}

fn collect_imports(n: Node, src: &Src, out: &mut Vec<Import>) {
    match n.kind() {
        "import_statement" => {
            for c in named_children(n) {
                let (module, alias) = match c.kind() {
                    "dotted_name" => (src.node(c).to_string(), None),
                    "aliased_import" => (
                        c.child_by_field_name("name").map(|x| src.node(x).to_string()).unwrap_or_default(),
                        c.child_by_field_name("alias").map(|x| src.node(x).to_string()),
                    ),
                    _ => continue,
                };
                let aliased = alias.is_some();
                let local = alias.unwrap_or_else(|| module.split('.').next().unwrap_or("").to_string());
                out.push(Import::PyModule { local, module, aliased });
            }
        }
        "import_from_statement" => {
            let (level, module) = match n.child_by_field_name("module_name") {
                Some(m) if m.kind() == "relative_import" => {
                    let mut level = 0;
                    let mut module = String::new();
                    for c in named_children(m) {
                        match c.kind() {
                            "import_prefix" => level = src.node(c).chars().filter(|&ch| ch == '.').count() as u32,
                            "dotted_name" => module = src.node(c).to_string(),
                            _ => {}
                        }
                    }
                    (level, module)
                }
                Some(m) => (0, src.node(m).to_string()),
                None => (0, String::new()),
            };
            let mut cur = n.walk();
            for c in n.children_by_field_name("name", &mut cur) {
                let (name, local) = match c.kind() {
                    "dotted_name" => (src.node(c).to_string(), src.node(c).to_string()),
                    "aliased_import" => {
                        let name = c.child_by_field_name("name").map(|x| src.node(x).to_string()).unwrap_or_default();
                        let local = c.child_by_field_name("alias").map(|x| src.node(x).to_string()).unwrap_or(name.clone());
                        (name, local)
                    }
                    _ => continue,
                };
                out.push(Import::PyFrom { local, level, module: module.clone(), name });
            }
        }
        _ => {
            for c in named_children(n) {
                collect_imports(c, src, out);
            }
        }
    }
}

/// Names and attribute accesses under `n` (definition names and parameters excluded).
pub fn refs(n: Node, src: &Src) -> Vec<Ref> {
    let mut out = Vec::new();
    let mut stack = vec![n];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "attribute" => {
                if let (Some(obj), Some(attr)) = (node.child_by_field_name("object"), node.child_by_field_name("attribute")) {
                    let attr = src.node(attr).to_string();
                    if obj.kind() == "identifier" {
                        let base = src.node(obj);
                        if base == "self" || base == "cls" {
                            out.push(Ref::Member(attr));
                        } else {
                            // `X.attr` also uses `X` itself (a module-level constant, class or import).
                            out.push(Ref::Name(base.to_string()));
                            out.push(Ref::Attr(base.to_string(), attr));
                        }
                    } else {
                        stack.push(obj);
                    }
                }
                continue;
            }
            "identifier" => {
                out.push(Ref::Name(src.node(node).to_string()));
                continue;
            }
            _ => {}
        }
        let mut cur = node.walk();
        if cur.goto_first_child() {
            loop {
                let skip = match cur.field_name() {
                    Some("parameters") => true,
                    Some("name") => matches!(node.kind(), "function_definition" | "class_definition" | "keyword_argument"),
                    _ => false,
                };
                if !skip && cur.node().is_named() {
                    stack.push(cur.node());
                }
                if !cur.goto_next_sibling() {
                    break;
                }
            }
        }
    }
    dedup(out)
}
