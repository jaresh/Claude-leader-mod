#!/usr/bin/env python3
"""Mutation testing for the mods and their helper programs, standard library only.

Each mutant is one small change to the source: a comparison flipped, && and ||
swapped, an `if` negated, true and false swapped, a number nudged, a statement
dropped. The tests run against every mutant in a copy of the mod. A mutant the
tests fail on is killed; one they pass on survived, which shows code no test
pins down; one that does not parse is invalid and not counted.

  tools/mutate.py jobdesk [--files hooks/budget.ts,...] [--jobs 4] [--out report.txt]
  tools/mutate.py bins    [--jobs 4]              # jobdesk-cred and jobdesk-bridge, against the Python tests

Comments and the text of strings and templates are never changed (code inside
${...} is). Lines between `// mutate: off` and `// mutate: on` are skipped:
drawing code, whose colours and layout no test should pin down.
"""
import argparse, concurrent.futures as cf, os, re, shutil, subprocess, sys, tempfile, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# ---- finding code: the spans of a file that are code, not comments or string text


def code_spans(src, py=False):
    """Yields (start, end) spans of code. Skips comments and string/template text; template ${...} is code."""
    spans, i, n, start = [], 0, len(src), 0
    stack = []  # for TS templates: '`' text, '{' code inside ${}
    while i < n:
        c = src[i]
        in_template_text = stack and stack[-1] == '`'
        if in_template_text:
            if c == '\\':
                i += 2
                continue
            if c == '`':
                stack.pop()
                i += 1
                start = i
                continue
            if c == '$' and src[i + 1:i + 2] == '{':
                stack.append('{')
                i += 2
                start = i
                continue
            i += 1
            continue
        if py:
            if c == '#':
                spans.append((start, i))
                i = src.find('\n', i)
                i = n if i < 0 else i
                start = i
                continue
            if src.startswith('"""', i) or src.startswith("'''", i):
                spans.append((start, i))
                q = src[i:i + 3]
                i = src.find(q, i + 3)
                i = n if i < 0 else i + 3
                start = i
                continue
        else:
            if src.startswith('//', i):
                spans.append((start, i))
                i = src.find('\n', i)
                i = n if i < 0 else i
                start = i
                continue
            if src.startswith('/*', i):
                spans.append((start, i))
                i = src.find('*/', i + 2)
                i = n if i < 0 else i + 2
                start = i
                continue
            if c == '`':
                spans.append((start, i))
                stack.append('`')
                i += 1
                continue
            if c == '{' and stack:
                stack.append('{{')
            elif c == '}' and stack:
                top = stack.pop()
                if top == '{':  # end of ${...}: back to template text
                    spans.append((start, i))
                    i += 1
                    continue
            if c == '/' and is_regex_start(src, i):
                spans.append((start, i))
                i = skip_regex(src, i)
                start = i
                continue
        if c in '\'"':
            spans.append((start, i))
            j = i + 1
            while j < n and src[j] != c:
                if src[j] == '\\':
                    j += 1
                if src[j] == '\n' and not py:
                    break
                j += 1
            i = j + 1
            start = i
            continue
        i += 1
    spans.append((start, n))
    return [(a, b) for a, b in spans if b > a]


def is_regex_start(src, i):
    j = i - 1
    while j >= 0 and src[j] in ' \t':
        j -= 1
    prev = src[j] if j >= 0 else '('
    if prev in '(,=:[!&|?{};+-*%<>~^\n':
        return src[i + 1:i + 2] not in ('/', '*')
    return src[max(0, j - 5):j + 1].endswith('return')


def skip_regex(src, i):
    j, cls = i + 1, False
    while j < len(src):
        ch = src[j]
        if ch == '\\':
            j += 2
            continue
        if ch == '[':
            cls = True
        elif ch == ']':
            cls = False
        elif ch == '/' and not cls:
            j += 1
            while j < len(src) and src[j].isalpha():
                j += 1
            return j
        elif ch == '\n':
            return j
        j += 1
    return j


def off_ranges(src, py=False):
    mark = '#' if py else '//'
    out, start = [], None
    for m in re.finditer(rf'{re.escape(mark)} mutate: (off|on)', src):
        if m.group(1) == 'off':
            start = m.start()
        elif start is not None:
            out.append((start, m.end()))
            start = None
    if start is not None:
        out.append((start, len(src)))
    return out


# ---- mutation operators

TS_OPS = [
    (r'===', '!=='), (r'!==', '==='),
    (r'(?<![<>=!])<=(?!=)', '<'), (r'(?<![<>=!])>=(?!=)', '>'),
    (r'(?<![<>=!\-])<(?![<=])', '<='), (r'(?<![<>=\-])>(?![>=])', '>='),
    (r'&&', '||'), (r'\|\|', '&&'), (r'\?\?', '&&'),
    (r'\btrue\b', 'false'), (r'\bfalse\b', 'true'),
    (r'(?<![\w.$])(\d+(?:_\d+)*(?:\.\d+)?)\b', None),  # numbers: n -> n+1, 0 -> 1, 1 -> 0
    (r'(?<=[\s(])!(?=[\w(])', ''),
    (r' \+ 1\b', ' - 1'), (r' - 1\b', ' + 1'),
]
PY_OPS = [
    (r'==', '!='), (r'!=', '=='), (r'<=', '<'), (r'>=', '>'), (r'(?<![<>=-])<(?![<=])', '<='), (r'(?<![<>=-])>(?![>=])', '>='),
    (r'\band\b', 'or'), (r'\bor\b', 'and'), (r'\bTrue\b', 'False'), (r'\bFalse\b', 'True'),
    (r'\bnot ', ''), (r'(?<![\w.])(\d+)\b', None), (r' \+ 1\b', ' - 1'), (r' - 1\b', ' + 1'),
]


def number_mutant(text):
    v = text.replace('_', '')
    if '.' in v:
        return str(float(v) + 0.1)
    n = int(v)
    return '1' if n == 0 else '0' if n == 1 else str(n + 1)


def mutants(src, py=False):
    """Every one-change mutant: (offset, length, replacement, description)."""
    spans = code_spans(src, py)
    off = off_ranges(src, py)
    inside = lambda pos: any(a <= pos < b for a, b in spans) and not any(a <= pos < b for a, b in off)
    out = []
    for pattern, repl in (PY_OPS if py else TS_OPS):
        for m in re.finditer(pattern, src):
            if not inside(m.start()) or not inside(m.end() - 1):
                continue
            line = src.count('\n', 0, m.start())
            text = src[src.rfind('\n', 0, m.start()) + 1:src.find('\n', m.start())]
            if not py and re.match(r'\s*(import|export type|type |interface |\w+\??:\s|\|\s)', text):
                continue  # types and imports (a union's `| …` lines too): erased before anything runs
            if repl is None:
                if not py and re.search(r'\.slice\(|\.padStart\(|\.padEnd\(|\[\d\]|timeoutMs|_000\b', text) and False:
                    continue
                new = number_mutant(m.group(1))
            else:
                new = repl
            out.append((m.start(), len(m.group(0)), new, f'{line + 1}: {m.group(0)!r} -> {new!r}'))
    # negate a condition: if (x) -> if (!(x)); `if x:` -> `if not (x):`
    if py:
        for m in re.finditer(r'(?m)^(\s*(?:el)?if )(.+):\s*$', src):
            if inside(m.start(2)):
                out.append((m.start(2), len(m.group(2)), f'not ({m.group(2)})', f'{src.count(chr(10), 0, m.start()) + 1}: negate if'))
    else:
        for m in re.finditer(r'\bif \(', src):
            if not inside(m.start()):
                continue
            j = close_paren(src, m.end() - 1)
            if j is None:
                continue
            cond = src[m.end():j]
            out.append((m.end(), len(cond), f'!({cond})', f'{src.count(chr(10), 0, m.start()) + 1}: negate if'))
    # drop a statement that only has an effect: `await x(...)` or `void x(...)` on its own line
    pat = r'(?m)^(\s*)((?:await|void) [^\n;]*\))$' if not py else r'(?m)^(\s*)((?:self\.)?\w+(?:\.\w+)*\([^\n]*\))\s*$'
    for m in re.finditer(pat, src):
        if inside(m.start(2)) and (py or balanced(m.group(2))):
            out.append((m.start(2), len(m.group(2)), 'pass' if py else 'undefined', f'{src.count(chr(10), 0, m.start()) + 1}: drop {m.group(2).strip()[:50]!r}'))
    return out


def close_paren(src, i):
    depth = 0
    for j in range(i, min(len(src), i + 2000)):
        if src[j] == '(':
            depth += 1
        elif src[j] == ')':
            depth -= 1
            if depth == 0:
                return j
    return None


def balanced(text):
    return text.count('(') == text.count(')') and text.count('{') == text.count('}')


# ---- running


# Test files that run in a second or two: a mutant is tried on these first, and on the whole suite only when they pass.
FAST = ('units.test.tsx', 'properties.test.tsx', 'budget.test.tsx', 'toolbox.test.tsx', 'copilot.test.tsx')


def run_staged(kind, workdir, timeout):
    """The fast tests first (in workdir + '-fast', which holds only those), then the whole suite."""
    fast = workdir + '-fast'
    if kind != 'bins' and os.path.isdir(fast):
        status, why = run_tests(kind, fast, timeout)
        if status != 'survived':
            return status, why
    return run_tests(kind, workdir, timeout)


def run_tests(kind, workdir, timeout):
    if kind == 'bins':
        argv = [sys.executable, '-m', 'unittest', 'discover', '-s', os.path.join(workdir, 'tests')]
    else:
        argv = ['claude', 'plugin', 'test', workdir]
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return 'killed', 'timeout'
    out = r.stdout + r.stderr
    if 'does not parse' in out or 'SyntaxError' in out or ('did not load' in out and 'parse' in out) or 'no hooks module' in out:
        return 'invalid', out.strip().splitlines()[-1][:120] if out.strip() else ''
    if r.returncode == 0:
        return 'survived', ''
    failed = re.findall(r'\(fail\) (.*?) \[', out) or re.findall(r'(?m)^(?:FAIL|ERROR): (\S+)', out)
    return 'killed', failed[0][:70] if failed else 'failed'


ACCEPTED = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'mutants-accepted.txt')


def split_accepted(survivors, sources):
    """Survivors listed in mutants-accepted.txt (file | text of the line | mutation | why) and the rest.
    A line is named by its text, not its number, so an entry outlives edits elsewhere in the file."""
    rules = []
    if os.path.exists(ACCEPTED):
        for line in open(ACCEPTED):
            if line.strip() and not line.startswith('#'):
                f, text, mutation, _why = [x.strip() for x in line.split(' | ', 3)]
                rules.append((f, text, mutation))
    accepted, rest = [], []
    for sv in survivors:
        f, desc = sv.split(':', 1)
        n, mutation = desc.split(': ', 1)
        lines = sources[f].split('\n')
        text = lines[int(n) - 1].strip() if int(n) <= len(lines) else ''
        if any(f == rf and text.startswith(rt) and mutation == rm for rf, rt, rm in rules):
            accepted.append(sv)
        else:
            rest.append(sv)
    return accepted, rest


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('target', choices=['jobdesk', 'reviewdesk', 'bins'])
    ap.add_argument('--files', default='')
    ap.add_argument('--jobs', type=int, default=4)
    ap.add_argument('--timeout', type=int, default=90)
    ap.add_argument('--out', default='')
    ap.add_argument('--limit', type=int, default=0)
    a = ap.parse_args()

    mod = os.path.join(ROOT, 'mods', 'jobdesk' if a.target == 'bins' else a.target)
    if a.files:
        files = a.files.split(',')
    elif a.target == 'bins':
        files = ['bin/jobdesk-cred', 'bin/jobdesk-bridge']
    else:
        files = sorted(os.path.relpath(os.path.join(d, f), mod) for d, _, fs in os.walk(os.path.join(mod, 'hooks')) for f in fs if f.endswith(('.ts', '.tsx')))
    py = a.target == 'bins'

    work = []
    for f in files:
        src = open(os.path.join(mod, f)).read()
        for (pos, length, new, desc) in mutants(src, py):
            work.append((f, src, pos, length, new, desc))
    if a.limit:
        work = work[:a.limit]
    print(f'{len(work)} mutants in {len(files)} files, {a.jobs} at a time', flush=True)

    base = tempfile.mkdtemp(prefix='jobdesk-mutants-')
    slots = []
    for k in range(a.jobs):
        d = os.path.join(base, f'w{k}')
        shutil.copytree(mod, d, ignore=shutil.ignore_patterns('__pycache__', 'node_modules'))
        if not py:
            # The same mod with only the fast test files. Its hooks are a copy (Claude Code does not load
            # a hooks folder reached through a link), so each mutant is written to both.
            f = d + '-fast'
            shutil.copytree(mod, f, ignore=shutil.ignore_patterns('__pycache__', 'node_modules', '*.test.tsx', '*.test.ts'))
            for t in FAST:
                if os.path.exists(os.path.join(mod, t)):
                    shutil.copy(os.path.join(mod, t), f)
        slots.append(d)
    # Every copy must pass as it is: a copy that always fails would count every mutant as killed.
    for d in [slots[0]] + ([slots[0] + '-fast'] if not py else []):
        status, why = run_tests(a.target, d, a.timeout)
        if status != 'survived':
            print(f'the tests fail without any mutant in {d} ({status}: {why}): fix that first')
            sys.exit(1)

    import queue as q
    free = q.Queue()
    for d in slots:
        free.put(d)

    def one(item):
        f, src, pos, length, new, desc = item
        d = free.get()
        paths = [os.path.join(x, f) for x in (d, d + '-fast') if os.path.isdir(x)]
        try:
            for path in paths:
                with open(path, 'w') as fh:
                    fh.write(src[:pos] + new + src[pos + length:])
            try:
                return item, run_staged(a.target, d, a.timeout)
            finally:
                for path in paths:
                    with open(path, 'w') as fh:
                        fh.write(src)
        finally:
            free.put(d)

    results = {'killed': 0, 'survived': 0, 'invalid': 0}
    survivors = []
    t0 = time.time()
    with cf.ThreadPoolExecutor(a.jobs) as ex:
        for i, (item, (status, why)) in enumerate(ex.map(one, work), 1):
            results[status] += 1
            if status == 'survived':
                survivors.append(f'{item[0]}:{item[5]}')
            if i % 25 == 0:
                print(f'  {i}/{len(work)} · {results} · {int(time.time() - t0)}s', flush=True)
    shutil.rmtree(base, ignore_errors=True)
    accepted, open_ = split_accepted(survivors, {f: open(os.path.join(mod, f)).read() for f in files})
    valid = results['killed'] + results['survived']
    score = 100 * results['killed'] / valid if valid else 100
    report = [
        f'mutation score {score:.1f}%: {results["killed"]} killed, {results["survived"]} survived '
        f'({len(accepted)} of them accepted as equivalent, see tools/mutants-accepted.txt), {results["invalid"]} invalid',
        *sorted(open_),
        *([''] + ['accepted: ' + a for a in sorted(accepted)] if accepted else []),
    ]
    print('\n'.join(report))
    if a.out:
        open(a.out, 'w').write('\n'.join(report) + '\n')


if __name__ == '__main__':
    main()
