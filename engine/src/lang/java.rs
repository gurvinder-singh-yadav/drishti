//! Java: top-level types, their methods/constructors and `static final` fields; class imports.

use super::{dedup, named_children, Src};
use crate::model::{FileInfo, Import, Kind, Lang, Ref, Sym};
use std::collections::HashSet;
use tree_sitter::Node;

const TYPE_DECLS: [&str; 4] = ["class_declaration", "interface_declaration", "enum_declaration", "record_declaration"];

pub fn extract(root: Node, src: &Src) -> FileInfo {
    let mut syms = Vec::new();
    let mut imports = Vec::new();
    let mut package = None;
    for child in named_children(root) {
        match child.kind() {
            "package_declaration" => {
                package = named_children(child)
                    .into_iter()
                    .find(|n| matches!(n.kind(), "scoped_identifier" | "identifier"))
                    .map(|n| src.node(n).to_string());
            }
            "import_declaration" => {
                let text = src.node(child);
                let is_static = text.trim_start().starts_with("import static");
                let wildcard = named_children(child).iter().any(|n| n.kind() == "asterisk");
                if let Some(id) = named_children(child).into_iter().find(|n| matches!(n.kind(), "scoped_identifier" | "identifier")) {
                    let fq = src.node(id).to_string();
                    if is_static && !wildcard {
                        // `import static a.b.C.member;` → member resolves inside class C.
                        if let Some((cls, member)) = fq.rsplit_once('.') {
                            imports.push(Import::Java { local: member.to_string(), fq: format!("{cls}#{member}"), wildcard: false });
                        }
                    } else {
                        let local = fq.rsplit('.').next().unwrap_or(&fq).to_string();
                        imports.push(Import::Java { local, fq, wildcard });
                    }
                }
            }
            k if TYPE_DECLS.contains(&k) => type_decl(child, src, &mut syms),
            _ => {}
        }
    }
    FileInfo { lang: Lang::Java, syms, imports, package, file_refs: refs(root, src) }
}

fn type_decl(decl: Node, src: &Src, out: &mut Vec<Sym>) {
    let name = decl.child_by_field_name("name").map(|n| src.node(n).to_string()).unwrap_or_else(|| "?".into());
    let (start, end) = src.lines_of(decl);
    let mut member_lines = HashSet::new();
    if let Some(body) = decl.child_by_field_name("body") {
        let mut members = named_children(body);
        // enum bodies keep their methods in an `enum_body_declarations` child.
        if let Some(decls) = members.iter().find(|n| n.kind() == "enum_body_declarations").copied() {
            members.extend(named_children(decls));
        }
        for m in members {
            let (s, e) = src.lines_of(m);
            match m.kind() {
                "method_declaration" | "constructor_declaration" | "compact_constructor_declaration" => {
                    let mname = m.child_by_field_name("name").map(|n| src.node(n).to_string()).unwrap_or_else(|| name.clone());
                    out.push(Sym {
                        qual: format!("{name}.{mname}"),
                        kind: Kind::Method,
                        start: s,
                        end: e,
                        text: src.line_text(s, e),
                        cls: Some(name.clone()),
                        refs: refs(m, src),
                    });
                    member_lines.extend(s..=e);
                }
                "field_declaration" | "constant_declaration" => {
                    let mods = named_children(m).into_iter().find(|n| n.kind() == "modifiers").map(|n| src.node(n)).unwrap_or("");
                    let is_const = m.kind() == "constant_declaration" || (mods.contains("static") && mods.contains("final"));
                    if !is_const {
                        continue;
                    }
                    let mut cur = m.walk();
                    for d in m.children_by_field_name("declarator", &mut cur) {
                        if let Some(n) = d.child_by_field_name("name") {
                            out.push(Sym {
                                qual: format!("{name}.{}", src.node(n)),
                                kind: Kind::Const,
                                start: s,
                                end: e,
                                text: src.line_text(s, e),
                                cls: Some(name.clone()),
                                refs: vec![],
                            });
                        }
                    }
                    member_lines.extend(s..=e);
                }
                _ => {}
            }
        }
    }
    out.push(Sym {
        qual: name.clone(),
        kind: Kind::Class,
        start,
        end,
        text: src.line_text_without(start, end, &member_lines),
        cls: Some(name),
        refs: vec![],
    });
}

fn refs(n: Node, src: &Src) -> Vec<Ref> {
    let mut out = Vec::new();
    let mut stack = vec![n];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "method_invocation" => {
                if let Some(name) = node.child_by_field_name("name") {
                    let name = src.node(name).to_string();
                    match node.child_by_field_name("object") {
                        None => out.push(Ref::Member(name)),
                        Some(o) if o.kind() == "this" => out.push(Ref::Member(name)),
                        Some(o) if o.kind() == "identifier" => {
                            out.push(Ref::Name(src.node(o).to_string()));
                            out.push(Ref::Attr(src.node(o).to_string(), name));
                        }
                        Some(o) => stack.push(o),
                    }
                }
                if let Some(args) = node.child_by_field_name("arguments") {
                    stack.push(args);
                }
                continue;
            }
            "field_access" => {
                if let (Some(o), Some(f)) = (node.child_by_field_name("object"), node.child_by_field_name("field")) {
                    let f = src.node(f).to_string();
                    match o.kind() {
                        "this" => out.push(Ref::Member(f)),
                        "identifier" => {
                            out.push(Ref::Name(src.node(o).to_string()));
                            out.push(Ref::Attr(src.node(o).to_string(), f));
                        }
                        _ => stack.push(o),
                    }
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
                    Some("parameters") => false,
                    Some("name") => matches!(
                        node.kind(),
                        "method_declaration" | "constructor_declaration" | "class_declaration" | "interface_declaration"
                            | "enum_declaration" | "record_declaration" | "variable_declarator" | "formal_parameter"
                            | "catch_formal_parameter" | "enhanced_for_statement"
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
