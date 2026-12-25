"""Prints named function ranges and import ranges of Python files as JSON: python3 -I scopes.py ROOT < files."""
import ast, json, os, sys

out = {}
for rel in sys.stdin.read().split("\n"):
    functions, imports = [], []
    try:
        with open(os.path.join(sys.argv[1], rel), encoding="utf-8-sig") as handle:
            tree = ast.parse(handle.read())
    except (SyntaxError, UnicodeDecodeError, IsADirectoryError):
        continue
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            start = min([node.lineno] + [d.lineno for d in node.decorator_list])
            functions.append([start, node.end_lineno, node.lineno])
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            imports.append([node.lineno, node.end_lineno])
    out[rel] = {"functions": functions, "imports": imports}
json.dump(out, sys.stdout)
