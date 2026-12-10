//! Go: functions, methods (qualified by receiver type), types, top-level const/var; imports by path.

use super::{dedup, named_children, Src};
use crate::model::{FileInfo, Import, Kind, Lang, Ref, Sym};
use tree_sitter::Node;

pub fn extract(root: Node, src: &Src) -> FileInfo {
    let mut syms = Vec::new();
    let mut imports = Vec::new();
    let mut package = None;
    for child in named_children(root) {
        match child.kind() {
            "package_clause" => {
                package = named_children(child).first().map(|n| src.node(*n).to_string());
            }
            "import_declaration" => collect_imports(child, src, &mut imports),
            "function_declaration" => {
                let name = field_text(child, "name", src);
                let (start, end) = src.lines_of(child);
                syms.push(Sym {
                    qual: name,
                    kind: Kind::Function,
                    start,
                    end,
                    text: src.line_text(start, end),
                    cls: None,
                    refs: refs(child, None, src),
                });
            }
            "method_declaration" => {
                let name = field_text(child, "name", src);
                let (recv_name, recv_type) = receiver(child, src);
                let (start, end) = src.lines_of(child);
                syms.push(Sym {
                    qual: match &recv_type {
                        Some(t) => format!("{t}.{name}"),
                        None => name,
                    },
                    kind: Kind::Method,
                    start,
                    end,
                    text: src.line_text(start, end),
                    cls: recv_type,
                    refs: refs(child, recv_name.as_deref(), src),
                });
            }
            "type_declaration" => {
                let (start, end) = src.lines_of(child);
                for spec in named_children(child) {
                    if matches!(spec.kind(), "type_spec" | "type_alias") {
                        let name = field_text(spec, "name", src);
                        syms.push(Sym {
                            qual: name.clone(),
                            kind: Kind::Class,
                            start,
                            end,
                            text: src.line_text(start, end),
                            cls: Some(name),
                            refs: vec![],
                        });
                    }
                }
            }
            "const_declaration" | "var_declaration" => {
                let mut specs = named_children(child);
                // `var ( … )` wraps its specs in a var_spec_list.
                if specs.len() == 1 && specs[0].kind() == "var_spec_list" {
                    specs = named_children(specs[0]);
                }
                for spec in specs {
                    if !matches!(spec.kind(), "const_spec" | "var_spec") {
                        continue;
                    }
                    let mut cur = spec.walk();
                    for name in spec.children_by_field_name("name", &mut cur) {
                        // One spec per line inside `const ( … )`; a single-line decl gives the same line.
                        let (s, e) = src.lines_of(spec);
                        syms.push(Sym {
                            qual: src.node(name).to_string(),
                            kind: Kind::Const,
                            start: s,
                            end: e,
                            text: src.line_text(s, e),
                            cls: None,
                            refs: vec![],
                        });
                    }
                }
            }
            _ => {}
        }
    }
    FileInfo { lang: Lang::Go, syms, imports, package, file_refs: refs(root, None, src) }
}

fn field_text(n: Node, field: &str, src: &Src) -> String {
    n.child_by_field_name(field).map(|x| src.node(x).to_string()).unwrap_or_else(|| "?".into())
}

/// (receiver variable name, receiver type name without `*` or type args).
fn receiver(method: Node, src: &Src) -> (Option<String>, Option<String>) {
    let Some(list) = method.child_by_field_name("receiver") else { return (None, None) };
    let Some(param) = named_children(list).into_iter().find(|n| n.kind() == "parameter_declaration") else {
        return (None, None);
    };
    let name = param.child_by_field_name("name").map(|n| src.node(n).to_string());
    let mut ty = param.child_by_field_name("type");
    while let Some(t) = ty {
        match t.kind() {
            "pointer_type" | "generic_type" => ty = named_children(t).into_iter().next(),
            "type_identifier" => return (name, Some(src.node(t).to_string())),
            _ => break,
        }
    }
    (name, None)
}

fn collect_imports(decl: Node, src: &Src, out: &mut Vec<Import>) {
    let mut specs = Vec::new();
    for c in named_children(decl) {
        match c.kind() {
            "import_spec" => specs.push(c),
            "import_spec_list" => specs.extend(named_children(c).into_iter().filter(|n| n.kind() == "import_spec")),
            _ => {}
        }
    }
    for spec in specs {
        let Some(path) = spec.child_by_field_name("path") else { continue };
        let path = src.node(path).trim_matches(|c| c == '"' || c == '`').to_string();
        let local = match spec.child_by_field_name("name") {
            Some(n) if n.kind() == "package_identifier" => src.node(n).to_string(),
            Some(_) => continue, // `_` or `.` imports
            None => path.rsplit('/').next().unwrap_or(&path).to_string(),
        };
        out.push(Import::Go { local, path });
    }
}

fn refs(n: Node, recv: Option<&str>, src: &Src) -> Vec<Ref> {
    let mut out = Vec::new();
    let mut stack = vec![n];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "selector_expression" => {
                if let (Some(op), Some(field)) = (node.child_by_field_name("operand"), node.child_by_field_name("field")) {
                    let field = src.node(field).to_string();
                    if op.kind() == "identifier" {
                        let base = src.node(op);
                        if Some(base) == recv {
                            out.push(Ref::Member(field));
                        } else {
                            out.push(Ref::Name(base.to_string()));
                            out.push(Ref::Attr(base.to_string(), field));
                        }
                    } else {
                        stack.push(op);
                    }
                }
                continue;
            }
            "qualified_type" => {
                if let (Some(pkg), Some(name)) = (node.child_by_field_name("package"), node.child_by_field_name("name")) {
                    out.push(Ref::Attr(src.node(pkg).to_string(), src.node(name).to_string()));
                }
                continue;
            }
            "identifier" | "type_identifier" => {
                out.push(Ref::Name(src.node(node).to_string()));
                continue;
            }
            _ => {}
        }
        let mut cur = node.walk();
        if cur.goto_first_child() {
            loop {
                let skip = match cur.field_name() {
                    Some("receiver") => true,
                    Some("name") => matches!(
                        node.kind(),
                        "function_declaration" | "method_declaration" | "type_spec" | "type_alias" | "const_spec" | "var_spec" | "parameter_declaration"
                    ),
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
