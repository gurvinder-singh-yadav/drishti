//! Per-symbol unified diffs whose hunk headers carry real file line numbers.

use similar::{ChangeTag, TextDiff};

fn with_newline(s: &str) -> String {
    if s.is_empty() || s.ends_with('\n') {
        s.to_string()
    } else {
        format!("{s}\n")
    }
}

/// `-start,len` in unified-diff form (difflib style: no `,len` when len == 1; start 0 when empty).
fn range(start0: usize, len: usize, file_offset: u32) -> String {
    let off = file_offset.saturating_sub(1) as usize;
    let start = if len == 0 { start0 } else { start0 + 1 } + off;
    if len == 1 {
        format!("{start}")
    } else {
        format!("{start},{len}")
    }
}

/// Diff of a symbol's old text (starting at file line `a_start`) against its new text (`b_start`).
pub fn symbol_diff(old: &str, new: &str, a_start: u32, b_start: u32, label: &str) -> String {
    let (old, new) = (with_newline(old), with_newline(new));
    let diff = TextDiff::from_lines(&old, &new);
    let groups = diff.grouped_ops(3);
    if groups.is_empty() {
        return String::new();
    }
    let mut out = format!("--- a/{label}\n+++ b/{label}\n");
    for group in groups {
        let (first, last) = (&group[0], &group[group.len() - 1]);
        let (os, oe) = (first.old_range().start, last.old_range().end);
        let (ns, ne) = (first.new_range().start, last.new_range().end);
        out.push_str(&format!("@@ -{} +{} @@\n", range(os, oe - os, a_start), range(ns, ne - ns, b_start)));
        for op in &group {
            for change in diff.iter_changes(op) {
                let sign = match change.tag() {
                    ChangeTag::Delete => '-',
                    ChangeTag::Insert => '+',
                    ChangeTag::Equal => ' ',
                };
                out.push(sign);
                let v = change.value();
                out.push_str(v);
                if !v.ends_with('\n') {
                    out.push('\n');
                }
            }
        }
    }
    out
}

pub fn count_changes(diff: &str) -> (u32, u32) {
    let mut add = 0;
    let mut rem = 0;
    for l in diff.lines() {
        if l.starts_with('+') && !l.starts_with("+++") {
            add += 1;
        } else if l.starts_with('-') && !l.starts_with("---") {
            rem += 1;
        }
    }
    (add, rem)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hunk_headers_use_file_line_numbers() {
        let d = symbol_diff("def f():\n    return 1\n", "def f():\n    return 2\n", 10, 12, "a.py::f");
        assert!(d.contains("@@ -10,2 +12,2 @@"), "{d}");
        assert_eq!(count_changes(&d), (1, 1));
    }

    #[test]
    fn added_symbol_starts_from_zero_on_the_old_side() {
        let d = symbol_diff("", "X = 1\n", 0, 5, "a.py::X");
        assert!(d.contains("@@ -0,0 +5 @@"), "{d}");
    }
}
