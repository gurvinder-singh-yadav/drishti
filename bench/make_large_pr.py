"""Builds a throwaway git repo whose base..head diff is a large, realistic PR:
Python, Go and Java files with real cross-file calls, every function body changed,
plus new functions. Prints the repo path and the diff size.

Usage: python3 make_large_pr.py OUT_DIR [--files 600] [--funcs 24]
"""
import argparse
import os
import subprocess


def git(repo, *args):
    subprocess.run(['git', *args], cwd=repo, check=True, capture_output=True)


def py_file(i, n, funcs, version):
    j, k = (i + 1) % n, (i * 7 + 3) % n
    out = [f'from pkg import mod_{j}', f'from pkg.mod_{k} import func_{k}_0', '', f'LIMIT_{i} = {10 + version}', '']
    for f in range(funcs + (4 if version else 0)):
        out += [f'def func_{i}_{f}(x):',
                f'    """Step {f} of module {i} (v{version})."""',
                f'    y = mod_{j}.func_{j}_{f % funcs}(x) + LIMIT_{i}',
                f'    z = func_{k}_0(y) * {version + 2}',
                f'    if z > {f * 3 + version}:',
                f'        return z - {version}',
                f'    return y + {f}', '', '']
    return '\n'.join(out)


def go_file(i, n, funcs, version, pkgs):
    p, j = i % pkgs, (i + 1) % n
    q = j % pkgs
    imp = f'\t"example.com/bench/svc{q}"\n' if q != p else ''
    out = [f'package svc{p}', '', 'import (', '\t"fmt"', imp.rstrip('\n'), ')', '', f'const Limit{i} = {10 + version}', '',
           f'type Worker{i} struct{{ n int }}', '']
    call = f'svc{q}.Func{j}_' if q != p else f'Func{j}_'
    for f in range(funcs + (4 if version else 0)):
        out += [f'func Func{i}_{f}(x int) int {{',
                f'\ty := {call}{f % funcs}(x) + Limit{i}',
                f'\tif y > {f * 3 + version} {{', f'\t\tfmt.Println(y)', '\t}',
                f'\treturn y * {version + 2}', '}', '',
                f'func (w *Worker{i}) Step{f}() int {{ return w.n + Func{i}_{f}({version}) }}', '']
    return '\n'.join(l for l in out if l is not None)


def java_file(i, n, funcs, version, pkgs):
    p, j = i % pkgs, (i + 1) % n
    out = [f'package com.bench.p{p};', '', f'import com.bench.p{j % pkgs}.C{j};', '', f'public class C{i} {{',
           f'    public static final int LIMIT = {10 + version};', '']
    for f in range(funcs + (4 if version else 0)):
        out += [f'    public static int m{f}(int x) {{',
                f'        int y = C{j}.m{f % funcs}(x) + LIMIT;',
                f'        if (y > {f * 3 + version}) {{', f'            return y - {version};', '        }',
                f'        return helper{f}(y) * {version + 2};', '    }', '',
                f'    private static int helper{f}(int y) {{ return y + {f}; }}', '']
    out.append('}')
    return '\n'.join(out)


def write_all(repo, files, funcs, version):
    n_py, n_go, n_java = files // 2, files // 4, files - files // 2 - files // 4
    os.makedirs(os.path.join(repo, 'pkg'), exist_ok=True)
    open(os.path.join(repo, 'pkg', '__init__.py'), 'w').close()
    for i in range(n_py):
        open(os.path.join(repo, 'pkg', f'mod_{i}.py'), 'w').write(py_file(i, n_py, funcs, version))
    open(os.path.join(repo, 'go.mod'), 'w').write('module example.com/bench\n\ngo 1.22\n')
    for i in range(n_go):
        d = os.path.join(repo, f'svc{i % 30}')
        os.makedirs(d, exist_ok=True)
        open(os.path.join(d, f'f_{i}.go'), 'w').write(go_file(i, n_go, funcs, version, 30))
    for i in range(n_java):
        d = os.path.join(repo, 'src', 'main', 'java', 'com', 'bench', f'p{i % 20}')
        os.makedirs(d, exist_ok=True)
        open(os.path.join(d, f'C{i}.java'), 'w').write(java_file(i, n_java, funcs, version, 20))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('out')
    ap.add_argument('--files', type=int, default=600)
    ap.add_argument('--funcs', type=int, default=24)
    a = ap.parse_args()
    repo = os.path.abspath(a.out)
    os.makedirs(repo, exist_ok=True)
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'config', 'user.email', 'bench@example.com')
    git(repo, 'config', 'user.name', 'bench')
    write_all(repo, a.files, a.funcs, 0)
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base')
    git(repo, 'tag', '-f', 'base')
    write_all(repo, a.files, a.funcs, 1)
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'head')
    git(repo, 'tag', '-f', 'head')
    stat = subprocess.run(['git', 'diff', '--shortstat', 'base', 'head'], cwd=repo, capture_output=True, text=True).stdout.strip()
    print(repo)
    print(stat)


if __name__ == '__main__':
    main()
