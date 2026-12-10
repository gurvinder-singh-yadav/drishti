use super::parse;
use crate::model::{FileInfo, Import, Kind, Lang, Ref};
use crate::resolve::Index;
use std::collections::HashMap;

fn quals(info: &FileInfo) -> Vec<(&str, Kind, u32, u32)> {
    info.syms.iter().filter(|s| s.kind != Kind::Module).map(|s| (s.qual.as_str(), s.kind, s.start, s.end)).collect()
}

fn refs_of<'a>(info: &'a FileInfo, qual: &str) -> &'a [Ref] {
    &info.sym(qual).unwrap().refs
}

const PY: &str = r#"import os
from .models import errors as ge
from services.util import helper

LIMIT = 10


@decorator
def top(x):
    return helper(x) + ge.parse(x) + LIMIT


class Thing:
    kind = "a"

    def run(self, y):
        return self.step(y) + os.path.join("a", y)

    @staticmethod
    def step(y):
        return y
"#;

#[test]
fn python_symbols_ranges_and_refs() {
    let info = parse(Lang::Python, PY).unwrap();
    assert_eq!(
        quals(&info),
        vec![
            ("LIMIT", Kind::Const, 5, 5),
            ("top", Kind::Function, 8, 10),
            ("Thing.run", Kind::Method, 16, 17),
            ("Thing.step", Kind::Method, 19, 21),
            ("Thing", Kind::Class, 13, 21),
        ]
    );
    // The class text excludes its methods; decorators belong to the function.
    let class = info.sym("Thing").unwrap();
    assert!(class.text.contains("kind = \"a\"") && !class.text.contains("def run"));
    assert!(info.sym("top").unwrap().text.starts_with("@decorator"));
    let r = refs_of(&info, "top");
    assert!(r.contains(&Ref::Name("helper".into())));
    assert!(r.contains(&Ref::Attr("ge".into(), "parse".into())));
    assert!(r.contains(&Ref::Name("LIMIT".into())));
    assert!(!r.contains(&Ref::Name("top".into())), "definition name is not a reference");
    assert!(refs_of(&info, "Thing.run").contains(&Ref::Member("step".into())));
    assert!(matches!(&info.imports[1], Import::PyFrom { local, level: 1, module, name } if local == "ge" && module == "models" && name == "errors"));
    let module = info.sym("<module>").unwrap();
    assert!(module.text.contains("import os") && !module.text.contains("LIMIT"));
}

const GO: &str = r#"package svc

import (
	"fmt"
	cfg "example.com/app/internal/config"
)

const Timeout = 5

type Server struct{ name string }

func New(name string) *Server {
	return &Server{name: cfg.Prefix + name}
}

func (s *Server) Run() error {
	fmt.Println(Timeout)
	return s.stop()
}

func (s *Server) stop() error { return nil }
"#;

#[test]
fn go_symbols_receivers_and_refs() {
    let info = parse(Lang::Go, GO).unwrap();
    assert_eq!(info.package.as_deref(), Some("svc"));
    let q: Vec<&str> = quals(&info).iter().map(|x| x.0).collect();
    assert_eq!(q, vec!["Timeout", "Server", "New", "Server.Run", "Server.stop"]);
    let run = info.sym("Server.Run").unwrap();
    assert_eq!(run.cls.as_deref(), Some("Server"));
    assert!(run.refs.contains(&Ref::Member("stop".into())));
    assert!(run.refs.contains(&Ref::Name("Timeout".into())));
    assert!(refs_of(&info, "New").contains(&Ref::Attr("cfg".into(), "Prefix".into())));
    assert!(matches!(&info.imports[1], Import::Go { local, path } if local == "cfg" && path == "example.com/app/internal/config"));
}

const JAVA: &str = r#"package com.example.support;

import com.example.support.util.Helper;
import static com.example.support.util.Consts.LIMIT;

public class Handler {
    private static final int MAX = 3;
    private int count;

    public Handler() {}

    public int handle(int x) {
        return Helper.clean(x) + process(x) + this.count + LIMIT + MAX;
    }

    private int process(int x) { return x; }
}
"#;

#[test]
fn java_symbols_consts_and_refs() {
    let info = parse(Lang::Java, JAVA).unwrap();
    assert_eq!(info.package.as_deref(), Some("com.example.support"));
    let q: Vec<&str> = quals(&info).iter().map(|x| x.0).collect();
    assert_eq!(q, vec!["Handler.MAX", "Handler.Handler", "Handler.handle", "Handler.process", "Handler"]);
    let r = refs_of(&info, "Handler.handle");
    assert!(r.contains(&Ref::Attr("Helper".into(), "clean".into())));
    assert!(r.contains(&Ref::Member("process".into())));
    assert!(r.contains(&Ref::Member("count".into())));
    assert!(r.contains(&Ref::Name("LIMIT".into())));
    let class = info.sym("Handler").unwrap();
    assert!(class.text.contains("private int count") && !class.text.contains("handle("));
}

#[test]
fn resolver_follows_imports_across_files() {
    let mut files = HashMap::new();
    files.insert("services/models/errors.py".to_string(), parse(Lang::Python, "def parse(x):\n    return x\n").unwrap());
    files.insert("services/util.py".to_string(), parse(Lang::Python, "def helper(x):\n    return x\n").unwrap());
    files.insert("services/api.py".to_string(), parse(Lang::Python, PY).unwrap());
    files.insert("internal/config/config.go".to_string(), parse(Lang::Go, "package config\n\nconst Prefix = \"p\"\n").unwrap());
    files.insert("internal/svc/server.go".to_string(), parse(Lang::Go, GO).unwrap());
    files.insert(
        "src/main/java/com/example/support/util/Helper.java".to_string(),
        parse(Lang::Java, "package com.example.support.util;\npublic class Helper { public static int clean(int x) { return x; } }\n").unwrap(),
    );
    files.insert("src/main/java/com/example/support/Handler.java".to_string(), parse(Lang::Java, JAVA).unwrap());
    let idx = Index::new(&files, Some("module example.com/app\n\ngo 1.22\n"));

    let py = idx.scope("services/api.py").unwrap();
    let t = |r: Ref| idx.resolve(&py, None, &r);
    assert_eq!(t(Ref::Name("helper".into())), vec![("services/util.py".into(), "helper".into())]);
    assert_eq!(t(Ref::Attr("ge".into(), "parse".into())), vec![("services/models/errors.py".into(), "parse".into())]);
    assert_eq!(t(Ref::Name("LIMIT".into())), vec![("services/api.py".into(), "LIMIT".into())]);

    let go = idx.scope("internal/svc/server.go").unwrap();
    assert_eq!(idx.resolve(&go, None, &Ref::Attr("cfg".into(), "Prefix".into())), vec![("internal/config/config.go".into(), "Prefix".into())]);
    assert_eq!(idx.resolve(&go, Some("Server"), &Ref::Member("stop".into())), vec![("internal/svc/server.go".into(), "Server.stop".into())]);

    let java = idx.scope("src/main/java/com/example/support/Handler.java").unwrap();
    assert_eq!(
        idx.resolve(&java, Some("Handler"), &Ref::Attr("Helper".into(), "clean".into())),
        vec![("src/main/java/com/example/support/util/Helper.java".into(), "Helper.clean".into())]
    );
    assert_eq!(
        idx.resolve(&java, Some("Handler"), &Ref::Member("process".into())),
        vec![("src/main/java/com/example/support/Handler.java".into(), "Handler.process".into())]
    );
}
