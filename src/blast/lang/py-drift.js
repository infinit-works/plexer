/**
 * High-precision Python semantic drift detectors (D3-Py, D4-Py, D5-Py, D8c-Py):
 * - D3-Py: Callable type-alias sync -> sync|Awaitable return widening checked at sync callers & container loops
 * - D4-Py: Decorator `@overload` / fixed-arity `Callable[[A1..Ak], R]` return narrowing checked at decorated fn calls
 * - D5-Py: Removed explicit re-exports NOT handled by closed `__getattr__` + unannotated `__getattr__` returning non-callable
 * - D8c-Py: `@property` <-> method flip + `__all__` removal breaking `from mod import *`
 */
import { field, named } from "../../graph/types/nodes.js";
import { escapeRegExp, plural } from "../../util/spans.js";
import { GONE } from "../shape-fit.js";

const lineOf = (node) => node.startPosition.row + 1;

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

const PY_AWAITABLE_RE = /\b(?:Awaitable|Coroutine|AsyncGenerator|AsyncIterator|AsyncIterable)\b/;
const PY_CALLABLE_RE = /\bCallable\s*\[/;
const PY_ASYNC_GUARD_RE = /\b(?:ensure_sync|isawaitable|iscoroutine|iscoroutinefunction|async_to_sync|asyncio\.run)\b/;
const PY_SYNC_METHOD_RE =
    /^(?:update|extend|append|insert|remove|pop|sort|strip|lstrip|rstrip|split|join|replace|lower|upper|encode|decode|keys|values|items|get|setdefault)$/;
const PY_SYNC_BUILTIN_RE =
    /^(?:len|int|float|str|bytes|list|dict|set|tuple|sorted|sum|min|max|enumerate|zip|next|iter|abs|round|json\.dumps|json\.loads)$/;
const PY_PROPERTY_DEC_RE = /^@(?:(?:functools|werkzeug\.utils)\.)?(?:cached_)?property\b/;

// ---------------------------------------------------------------------------
// D3-Py: Callable type-alias sync -> sync | Awaitable return widening
// ---------------------------------------------------------------------------

/** Collects module-level Python type-alias assignments containing `Callable[...]` (`Map<name, rhsText>`). */
function collectPyCallableAliases(root) {
    const out = new Map();
    if (!root) return out;
    for (const stmt of root.namedChildren) {
        if (stmt.type !== "expression_statement") continue;
        const asgn = stmt.namedChildren[0];
        if (asgn?.type !== "assignment") continue;
        const lhs = field(asgn, "left");
        const rhs = field(asgn, "right");
        if (lhs?.type === "identifier" && rhs && PY_CALLABLE_RE.test(rhs.text)) {
            out.set(lhs.text, rhs.text.replace(/\s+/g, " ").trim());
        }
    }
    return out;
}

/**
 * D3-Py Detect: finds Python callable type aliases that widened from sync-only `Callable[...]`
 * to include `Awaitable` / `Coroutine` return branches.
 */
export function widenedPyCallableAliases(beforeRoot, afterRoot) {
    const oldMap = collectPyCallableAliases(beforeRoot);
    const newMap = collectPyCallableAliases(afterRoot);
    const out = new Map();
    for (const [name, afterText] of newMap) {
        const beforeText = oldMap.get(name);
        if (!beforeText || beforeText === afterText) continue;
        if (!PY_AWAITABLE_RE.test(beforeText) && PY_AWAITABLE_RE.test(afterText)) {
            out.set(name, { beforeText, afterText });
        }
    }
    return out;
}

/** Collects variable/attribute names in `userTree` whose type annotation mentions any alias in `aliasNames`. */
function pyTypedAliasHolders(userTree, aliasNames) {
    const directVars = new Map(); // varName -> aliasName
    const containerVars = new Map(); // varName or `self.attr` -> aliasName
    const aliasRe = new RegExp(`(?<!\\w)(${[...aliasNames].map(escapeRegExp).join("|")})(?!\\w)`);
    const record = (name, annText) => {
        const m = aliasRe.exec(annText);
        if (!m) return;
        const alias = m[1];
        const isContainer =
            /\b(?:list|List|dict|Dict|set|Set|tuple|Tuple|Sequence|Iterable|Mapping|MutableMapping|Collection|defaultdict|deque)\s*\[/.test(
                annText,
            );
        if (isContainer) containerVars.set(name, alias);
        else directVars.set(name, alias);
    };
    for (const node of within(userTree, /^(?:assignment|typed_parameter|typed_default_parameter)$/)) {
        if (node.type === "assignment") {
            const lhs = field(node, "left");
            const tNode = field(node, "type");
            if (!lhs || !tNode) continue;
            if (lhs.type === "identifier" || (lhs.type === "attribute" && field(lhs, "object")?.text === "self")) {
                record(lhs.text, tNode.text);
            }
        } else {
            const pName =
                node.type === "typed_default_parameter" ? field(node, "name")?.text : node.namedChildren[0]?.text;
            const tNode = field(node, "type");
            if (pName && tNode) record(pName, tNode.text);
        }
    }
    return { directVars, containerVars };
}

/** True when a Python `call` node is consumed synchronously (without `await` or async guard). */
function isPyCallConsumedSync(callNode) {
    let at = callNode;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const p = at.parent;
    if (!p || p.type === "await") return false;
    if (p.type === "argument_list" && p.parent?.type === "call") {
        const fn = field(p.parent, "function");
        const fnText = fn?.text ?? "";
        if (PY_ASYNC_GUARD_RE.test(fnText)) return false;
        if (PY_SYNC_BUILTIN_RE.test(fnText)) return true;
        if (fn?.type === "attribute" && PY_SYNC_METHOD_RE.test(field(fn, "attribute")?.text ?? "")) return true;
    }
    if (p.type === "subscript" && field(p, "value")?.id === at.id) return true;
    if (p.type === "attribute" && field(p, "object")?.id === at.id) return true;
    if (/^(?:binary_operator|comparison_operator|augmented_assignment)$/.test(p.type)) return true;
    return false;
}

/** Resolves a container expression `self.x[k]` / `self.x` / `xs` to its key in `containerVars`. */
function pyContainerKey(expr, containerVars) {
    let cur = expr;
    while (cur && (cur.type === "subscript" || cur.type === "call")) {
        if (cur.type === "subscript") cur = field(cur, "value");
        else if (cur.type === "call") {
            const fn = field(cur, "function");
            if (fn?.type === "attribute" && /^(?:get|values|items|copy)$/.test(field(fn, "attribute")?.text ?? ""))
                cur = field(fn, "object");
            else break;
        }
    }
    if (!cur) return null;
    return containerVars.has(cur.text) ? cur.text : null;
}

/** Extracts `self.<attr>` container attribute names typed with a widened callable alias across loaded Python files. */
export function collectPyAliasContainerAttrs(before, users, widenedAliases) {
    const out = new Map(); // `self.attr` -> aliasName
    if (!widenedAliases?.size) return out;
    const aliasNames = new Set(widenedAliases.keys());
    for (const u of users) {
        if (!u.endsWith(".py")) continue;
        const text = before.text(u);
        if (![...aliasNames].some((a) => text.includes(a))) continue;
        const { containerVars } = pyTypedAliasHolders(before.tree(u), aliasNames);
        for (const [k, alias] of containerVars) {
            if (k.startsWith("self.")) out.set(k, alias);
        }
    }
    return out;
}

/** D3-Py Check: finds unawaited sync calls to variables or container-loop items typed with a widened callable alias. */
export function checkPyCallableAliasUses(userTree, widenedAliases, inheritedContainerAttrs = null) {
    if (!widenedAliases?.size || !userTree) return [];
    const { directVars, containerVars } = pyTypedAliasHolders(userTree, new Set(widenedAliases.keys()));
    if (inheritedContainerAttrs?.size) {
        for (const [k, alias] of inheritedContainerAttrs) {
            if (!containerVars.has(k)) containerVars.set(k, alias);
        }
    }
    if (!directVars.size && !containerVars.size) return [];
    const found = [];
    const enclosingFnGuarded = (node) => {
        for (let at = node.parent; at; at = at.parent) {
            if (at.type === "function_definition") return PY_ASYNC_GUARD_RE.test(at.text);
        }
        return false;
    };
    const checkCallsOfVar = (scopeNode, varName, aliasName) => {
        for (const call of within(scopeNode, /^call$/)) {
            if (field(call, "function")?.text !== varName) continue;
            if (!isPyCallConsumedSync(call) || enclosingFnGuarded(call)) continue;
            found.push({
                line: lineOf(call),
                name: aliasName,
                symbol: aliasName,
                reason: "may return an Awaitable now",
            });
            return;
        }
    };
    // 1. Container loops: `for func in self.processors[name]: context.update(func())`
    if (containerVars.size) {
        for (const loop of within(userTree, /^for_statement$/)) {
            const left = field(loop, "left");
            const right = field(loop, "right");
            const body = field(loop, "body");
            if (left?.type !== "identifier" || !right || !body) continue;
            const cKey = pyContainerKey(right, containerVars);
            if (cKey) checkCallsOfVar(body, left.text, containerVars.get(cKey));
        }
    }
    // 2. Direct typed variables / params
    for (const [varName, aliasName] of directVars) checkCallsOfVar(userTree, varName, aliasName);
    return found;
}

// ---------------------------------------------------------------------------
// D4-Py: Decorator `@overload` / fixed-arity `Callable[[A1..Ak], R]` return narrowing
// ---------------------------------------------------------------------------

/** Counts fixed positional parameters in `Callable[[P1, P2, ...], R]`, handling nested generics like `Iterator[AnyStr]`. */
function fixedCallableReturnArity(retNode) {
    if (!retNode) return null;
    const raw = retNode.text.replace(/\s+/g, " ").trim();
    const head = /(?:^|[.\s])Callable\s*\[\s*\[/.exec(raw);
    if (!head) return null;
    const start = head.index + head[0].length;
    let depth = 1,
        end = -1;
    for (let i = start; i < raw.length; i++) {
        if (raw[i] === "[") depth++;
        else if (raw[i] === "]") {
            depth--;
            if (depth === 0) {
                end = i;
                break;
            }
        }
    }
    if (end < 0) return null;
    const inner = raw.slice(start, end).trim();
    if (!inner) return 0;
    if (inner.includes("...") || /\b(?:ParamSpec|Concatenate)\b/.test(inner)) return null;
    let pDepth = 0,
        count = 1;
    for (const ch of inner) {
        if (ch === "[" || ch === "(") pDepth++;
        else if (ch === "]" || ch === ")") pDepth--;
        else if (ch === "," && pDepth === 0) count++;
    }
    return count;
}

/** Extracts fixed-arity `Callable[[...], R]` return arity for Python functions accepting a `Callable` as param 0. */
function collectPyDecoratorReturnArities(root) {
    const out = new Map();
    if (!root) return out;
    for (const fn of within(root, /^function_definition$/)) {
        const name = field(fn, "name")?.text;
        const params = named(field(fn, "parameters"));
        const ret = field(fn, "return_type");
        if (!name || !params.length || !ret) continue;
        const firstParam = params[0];
        if (!PY_CALLABLE_RE.test(firstParam.text)) continue;
        const arity = fixedCallableReturnArity(ret);
        if (arity !== null) {
            const cur = out.get(name) ?? new Set();
            cur.add(arity);
            out.set(name, cur);
        }
    }
    return out;
}

/**
 * D4-Py Detect: finds Python decorator functions that newly return a fixed-arity `Callable[[A1..Ak], R]`
 * (for example via a new `@overload` stub). Returns `Map<decName, { arity: number }>`.
 */
export function pyDecoratorReturnArityChanges(beforeRoot, afterRoot) {
    const oldMap = collectPyDecoratorReturnArities(beforeRoot);
    const newMap = collectPyDecoratorReturnArities(afterRoot);
    const out = new Map();
    for (const [name, newSet] of newMap) {
        if (newSet.size !== 1) continue;
        const [newArity] = newSet;
        const oldSet = oldMap.get(name);
        if (oldSet?.has(newArity)) continue;
        out.set(name, { arity: newArity });
    }
    return out;
}

/** Computes `[min, max]` positional arity of a Python `function_definition` `def f(...)`. */
function pyDefPositionalArity(fnDef) {
    const params = named(field(fnDef, "parameters"));
    let min = 0,
        max = 0,
        isOpen = false;
    for (const p of params) {
        if (p.type === "list_splat_pattern") {
            isOpen = true;
            break;
        }
        if (p.type === "dictionary_splat_pattern" || p.type === "keyword_separator") break;
        if (p.type === "positional_separator") continue;
        max++;
        if (p.type !== "default_parameter" && p.type !== "typed_default_parameter") min++;
    }
    return { min, max: isOpen ? Infinity : max };
}

/** D4-Py Check: flags calls `gen()` to functions decorated with `@dec` when `dec` now returns a fixed-arity callable. */
export function checkPyDecoratorReturnArityUses(userTree, decArityMap) {
    if (!decArityMap?.size || !userTree) return [];
    const found = [];
    for (const decDef of within(userTree, /^decorated_definition$/)) {
        const fnDef = field(decDef, "definition");
        if (fnDef?.type !== "function_definition") continue;
        const fnName = field(fnDef, "name")?.text;
        if (!fnName) continue;
        let matched = null;
        for (const c of decDef.namedChildren) {
            if (c.type !== "decorator") continue;
            const expr = c.namedChildren[0];
            if (!expr || (expr.type !== "identifier" && expr.type !== "attribute")) continue;
            const decName = expr.type === "attribute" ? field(expr, "attribute")?.text : expr.text;
            if (decName && decArityMap.has(decName)) {
                matched = { decName, arity: decArityMap.get(decName).arity };
                break;
            }
        }
        if (!matched) continue;
        const origArity = pyDefPositionalArity(fnDef);
        const block = decDef.parent;
        if (!block) continue;
        const kids = block.namedChildren;
        const startIdx = kids.findIndex((c) => c.id === decDef.id);
        for (let i = startIdx + 1; i < Math.min(kids.length, startIdx + 80); i++) {
            for (const call of within(kids[i], /^call$/)) {
                if (field(call, "function")?.text !== fnName) continue;
                const args = named(field(call, "arguments"));
                if (args.some((a) => a.type === "list_splat" || a.type === "dictionary_splat")) continue;
                const posCount = args.filter((a) => a.type !== "keyword_argument").length;
                if (posCount < origArity.min || posCount > origArity.max) continue;
                if (posCount !== matched.arity) {
                    found.push({
                        line: lineOf(call),
                        name: matched.decName,
                        symbol: matched.decName,
                        reason:
                            posCount < matched.arity
                                ? `decorated \`${fnName}\` now needs ${plural(matched.arity, "argument")}, not ${posCount}`
                                : `decorated \`${fnName}\` now takes ${plural(matched.arity, "argument")}, not ${posCount}`,
                    });
                }
            }
        }
    }
    return found;
}

// ---------------------------------------------------------------------------
// D5-Py: Closed `__getattr__` unhandled removed re-exports + unannotated non-callable returns
// ---------------------------------------------------------------------------

const PY_NON_CALLABLE_LIT_TYPES = new Set([
    "true",
    "false",
    "none",
    "integer",
    "float",
    "string",
    "list",
    "dictionary",
    "set",
    "tuple",
]);

/** Extracts string literal content from a Python `string` AST node. */
function pyStrVal(node) {
    if (node?.type !== "string") return null;
    const raw = node.text.trim();
    const m = /^[rRuUbBfF]*(?:"""([\s\S]*)"""|'''([\s\S]*)'''|"([^"]*)"|'([^']*)')$/.exec(raw);
    return m ? (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "") : null;
}

/** Collects top-level explicitly exported names (imports, defs, classes, assignments) in a Python module AST. */
function collectPyTopLevelExports(root) {
    const out = new Set();
    if (!root) return out;
    for (const stmt of root.namedChildren) {
        const inner = stmt.type === "decorated_definition" ? field(stmt, "definition") : stmt;
        if (!inner) continue;
        if (inner.type === "function_definition" || inner.type === "class_definition") {
            const nm = field(inner, "name")?.text;
            if (nm && nm !== "__getattr__") out.add(nm);
        } else if (inner.type === "import_from_statement") {
            for (const c of inner.namedChildren.slice(1)) {
                if (c.type === "aliased_import") {
                    const alias = field(c, "alias")?.text;
                    if (alias) out.add(alias);
                } else if (c.type === "dotted_name" || c.type === "identifier") {
                    out.add(c.text.split(".").at(-1));
                }
            }
        } else if (inner.type === "expression_statement" && inner.namedChildren[0]?.type === "assignment") {
            const lhs = field(inner.namedChildren[0], "left");
            if (lhs?.type === "identifier") out.add(lhs.text);
        }
    }
    return out;
}

/** Inspects module-level `def __getattr__(name)` for closed handled names and non-callable literal returns. */
function inspectPyGetattr(root) {
    if (!root) return null;
    let fn = null;
    for (const stmt of root.namedChildren) {
        const inner = stmt.type === "decorated_definition" ? field(stmt, "definition") : stmt;
        if (inner?.type === "function_definition" && field(inner, "name")?.text === "__getattr__") {
            fn = inner;
            break;
        }
    }
    if (!fn) return null;
    const params = named(field(fn, "parameters"));
    const paramName = params[0]?.type === "identifier" ? params[0].text : params[0]?.namedChildren?.[0]?.text;
    const body = field(fn, "body");
    if (!paramName || !body) return null;
    const bodyText = body.text;
    const isDynamic =
        /\b(?:getattr|globals|locals)\s*\(|\b(?:importlib|sys\.modules)\b/.test(bodyText) ||
        new RegExp(`\\[\\s*${escapeRegExp(paramName)}\\s*\\]|\\.get\\s*\\(\\s*${escapeRegExp(paramName)}\\b`).test(
            bodyText,
        );
    const hasTopLevelUnconditionalReturn = body.namedChildren.some((stmt) => stmt.type === "return_statement");
    const handledNames = new Set();
    for (const cmp of within(body, /^comparison_operator$/)) {
        const kids = cmp.namedChildren;
        if (kids.length !== 2) continue;
        const [a, b] = kids;
        const str = a.text === paramName ? pyStrVal(b) : b.text === paramName ? pyStrVal(a) : null;
        if (str !== null) handledNames.add(str);
        if (a.text === paramName && /^(?:tuple|list|set)$/.test(b.type)) {
            for (const el of b.namedChildren) {
                const s = pyStrVal(el);
                if (s !== null) handledNames.add(s);
            }
        }
    }
    const nonCallableLitReturns = new Set();
    for (const ret of within(body, /^return_statement$/)) {
        const val = ret.namedChildren[0];
        if (val && PY_NON_CALLABLE_LIT_TYPES.has(val.type)) nonCallableLitReturns.add(val.text.trim());
    }
    return {
        isClosed:
            !isDynamic &&
            !hasTopLevelUnconditionalReturn &&
            handledNames.size > 0 &&
            /\braise\s+AttributeError\b/.test(bodyText),
        handledNames,
        isUnannotated: !field(fn, "return_type"),
        nonCallableLitReturns,
    };
}

/**
 * D5-Py Detect:
 * 1. Explicit re-exports/symbols removed from `path` that are NOT handled by a closed `__getattr__` (e.g. typo/omission)
 * 2. Unannotated `__getattr__` newly returning a non-callable literal (e.g. `return True`), poisoning callable dynamic imports
 */
export function pyGetattrDrift(beforeRoot, afterRoot) {
    const afterGa = inspectPyGetattr(afterRoot);
    if (!afterGa) return null;
    const beforeGa = inspectPyGetattr(beforeRoot);
    const beforeExports = collectPyTopLevelExports(beforeRoot);
    const afterExports = collectPyTopLevelExports(afterRoot);
    const unhandledRemoved = new Set();
    if (afterGa.isClosed) {
        for (const sym of beforeExports) {
            if (!afterExports.has(sym) && !afterGa.handledNames.has(sym)) unhandledRemoved.add(sym);
        }
    }
    const addedNonCallableLits = [];
    if (afterGa.isUnannotated) {
        const prevLits = beforeGa?.nonCallableLitReturns ?? new Set();
        for (const lit of afterGa.nonCallableLitReturns) {
            if (!prevLits.has(lit)) addedNonCallableLits.push(lit);
        }
    }
    if (!unhandledRemoved.size && !addedNonCallableLits.length) return null;
    return { unhandledRemoved, addedNonCallableLits, afterExports };
}

/** D5-Py Check: flags callers of unhandled removed exports and callable dynamic imports poisoned by unannotated `__getattr__`. */
export function checkPyGetattrUses(before, path, file, userTree, gaDrift) {
    if (!gaDrift || !file || !userTree) return [];
    const { repository: repo } = before.linker;
    const found = [];
    const modAliases = new Set(); // `import pkg` / `import pkg as p`
    const dynamicImportedLocals = new Map(); // localName -> importedName (not in `afterExports`)
    for (const [localName, imp] of file.imports ?? []) {
        const target = repo.target(file, imp.specifier);
        if (target?.path !== path) continue;
        if (!imp.name) {
            modAliases.add(localName);
        } else {
            if (gaDrift.unhandledRemoved.has(imp.name)) {
                // Find the import line in `userTree`.
                for (const impStmt of within(userTree, /^import_from_statement$/)) {
                    if (new RegExp(`(?<!\\w)${escapeRegExp(imp.name)}(?!\\w)`).test(impStmt.text)) {
                        found.push({ line: lineOf(impStmt), name: imp.name, symbol: imp.name, reason: GONE });
                        break;
                    }
                }
            }
            if (gaDrift.addedNonCallableLits.length && !gaDrift.afterExports.has(imp.name)) {
                dynamicImportedLocals.set(localName, imp.name);
            }
        }
    }
    // Check `mod.RemovedAttr` accesses on imported module aliases.
    if (gaDrift.unhandledRemoved.size && modAliases.size) {
        for (const attr of within(userTree, /^attribute$/)) {
            const obj = field(attr, "object");
            const prop = field(attr, "attribute")?.text;
            if (obj?.type === "identifier" && modAliases.has(obj.text) && prop && gaDrift.unhandledRemoved.has(prop)) {
                found.push({ line: lineOf(attr), name: prop, symbol: prop, reason: GONE });
            }
        }
    }
    // Check calls `Sym(...)` on dynamic `__getattr__`-backed imports when `__getattr__` newly returns a non-callable literal.
    if (gaDrift.addedNonCallableLits.length && dynamicImportedLocals.size) {
        const lit = gaDrift.addedNonCallableLits[0];
        for (const call of within(userTree, /^call$/)) {
            const fn = field(call, "function");
            if (fn?.type === "identifier" && dynamicImportedLocals.has(fn.text)) {
                const orig = dynamicImportedLocals.get(fn.text);
                found.push({
                    line: lineOf(call),
                    name: orig,
                    symbol: orig,
                    reason: `__getattr__ now returns non-callable \`${lit}\``,
                });
            }
        }
    }
    return found;
}

// ---------------------------------------------------------------------------
// D8c-Py: `@property` <-> method flip & `__all__` removal
// ---------------------------------------------------------------------------

/** Collects `Map<"Cls.member", { cls, member, isProperty, mayBeCallable }>` for Python class methods/properties. */
function collectPyClassMembers(root) {
    const out = new Map();
    if (!root) return out;
    for (const cls of within(root, /^class_definition$/)) {
        const clsName = field(cls, "name")?.text;
        const body = field(cls, "body");
        if (!clsName || !body) continue;
        for (const stmt of body.namedChildren) {
            const isDec = stmt.type === "decorated_definition";
            const fn = isDec ? field(stmt, "definition") : stmt;
            if (fn?.type !== "function_definition") continue;
            const mName = field(fn, "name")?.text;
            if (!mName || mName.startsWith("__")) continue;
            const decs = isDec
                ? stmt.namedChildren.filter((c) => c.type === "decorator").map((c) => c.text.trim())
                : [];
            if (decs.some((d) => d.includes(".setter") || d.includes(".deleter"))) continue;
            const isProperty = decs.some((d) => PY_PROPERTY_DEC_RE.test(d));
            const retText = field(fn, "return_type")?.text ?? "";
            const bodyText = field(fn, "body")?.text ?? "";
            const mayBeCallable =
                /\b(?:Callable|Any|object)\b/.test(retText) || (!retText && /\b(?:lambda|def)\b/.test(bodyText));
            out.set(`${clsName}.${mName}`, { cls: clsName, member: mName, isProperty, mayBeCallable });
        }
    }
    return out;
}

/** D8c-Py Detect: finds Python class members that flipped between `@property` and regular method. */
export function pyPropertyFlips(beforeRoot, afterRoot) {
    const oldMap = collectPyClassMembers(beforeRoot);
    const newMap = collectPyClassMembers(afterRoot);
    const out = new Map();
    for (const [key, now] of newMap) {
        const prev = oldMap.get(key);
        if (!prev || prev.isProperty === now.isProperty) continue;
        if (now.isProperty && now.mayBeCallable) continue;
        out.set(key, {
            cls: now.cls,
            member: now.member,
            becameProperty: now.isProperty,
        });
    }
    return out;
}

/** True when a Python attribute access `obj.prop` (not called) is consumed in a way incompatible with a bound method. */
function isPyNonCallableValueUse(attrNode) {
    let at = attrNode;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const p = at.parent;
    if (!p) return false;
    if (p.type === "call" && field(p, "function")?.id === at.id) return false;
    if (p.type === "subscript" && field(p, "value")?.id === at.id) return true;
    if (p.type === "attribute" && field(p, "object")?.id === at.id) {
        const m = field(p, "attribute")?.text ?? "";
        return PY_SYNC_METHOD_RE.test(m);
    }
    if (p.type === "assignment" && field(p, "left")?.id === at.id) return true;
    if (/^(?:binary_operator|augmented_assignment)$/.test(p.type)) return true;
    if (p.type === "argument_list" && p.parent?.type === "call") {
        const fnText = field(p.parent, "function")?.text ?? "";
        if (PY_SYNC_BUILTIN_RE.test(fnText)) return true;
    }
    return false;
}

/** D8c-Py Check: validates caller attribute uses against `@property` <-> method flips. */
export function checkPyPropertyFlipUses(before, path, file, userTree, flips) {
    if (!flips?.size || !file || !userTree) return [];
    const { evaluator } = before.linker;
    const found = [];
    for (const uses of Object.values(file.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            const line = uses[i];
            const flags = uses[i + 1];
            const term = uses[i + 2];
            const isCall = Boolean(flags & 1);
            const [op, recv, prop] = file.terms[term] ?? [];
            if (op !== "get" || !prop) continue;
            const held = evaluator.held(evaluator.evaluate(file, recv));
            if (held?.node?.path !== path) continue;
            const clsName = held.node.name.split(".").at(-1);
            const flip = flips.get(`${clsName}.${prop}`);
            if (!flip) continue;
            if (flip.becameProperty && isCall) {
                found.push({
                    line,
                    name: prop,
                    symbol: `${clsName}.${prop}`,
                    reason: "is a @property now (not callable)",
                });
            } else if (!flip.becameProperty && !isCall) {
                for (const attr of within(userTree, /^attribute$/)) {
                    if (
                        lineOf(attr) === line &&
                        field(attr, "attribute")?.text === prop &&
                        isPyNonCallableValueUse(attr)
                    ) {
                        found.push({
                            line,
                            name: prop,
                            symbol: `${clsName}.${prop}`,
                            reason: "is a method now (must be called)",
                        });
                        break;
                    }
                }
            }
        }
    }
    return found;
}

/** Extracts static string literal list from module-level `__all__ = [...]` / `(...)`, or null if dynamic/absent. */
function pyStaticAllList(root) {
    if (!root) return null;
    for (const stmt of root.namedChildren) {
        if (stmt.type !== "expression_statement") continue;
        const asgn = stmt.namedChildren[0];
        if (asgn?.type !== "assignment" || field(asgn, "left")?.text !== "__all__") continue;
        const rhs = field(asgn, "right");
        if (!rhs || (rhs.type !== "list" && rhs.type !== "tuple")) return null;
        const out = new Set();
        for (const el of rhs.namedChildren) {
            const s = pyStrVal(el);
            if (s === null) return null;
            out.add(s);
        }
        return out;
    }
    return null;
}

/** D8c-Py Detect: finds symbols removed from a static `__all__` list (or excluded by a newly added static `__all__`). */
export function pyAllRemovals(beforeRoot, afterRoot) {
    const afterAll = pyStaticAllList(afterRoot);
    if (!afterAll) return new Set();
    const beforeAll = pyStaticAllList(beforeRoot);
    const prevVisible =
        beforeAll ?? new Set([...collectPyTopLevelExports(beforeRoot)].filter((n) => !n.startsWith("_")));
    const removed = new Set();
    for (const sym of prevVisible) {
        if (!afterAll.has(sym)) removed.add(sym);
    }
    return removed;
}

/** D8c-Py Check: flags callers using `from mod import *` that reference a symbol removed from `__all__`. */
export function checkPyAllRemovalUses(before, path, file, userTree, removedAll) {
    if (!removedAll?.size || !file || !userTree) return [];
    const { repository: repo } = before.linker;
    let hasStarImport = false;
    for (const stmt of userTree.namedChildren) {
        if (stmt.type !== "import_from_statement") continue;
        if (!stmt.namedChildren.some((c) => c.type === "wildcard_import")) continue;
        const modNode = field(stmt, "module_name");
        const spec = modNode?.text;
        if (spec && repo.target(file, spec)?.path === path) {
            hasStarImport = true;
            break;
        }
    }
    if (!hasStarImport) return [];
    const localDefs = collectPyTopLevelExports(userTree);
    const found = [];
    const seen = new Set();
    for (const id of within(userTree, /^identifier$/)) {
        if (!removedAll.has(id.text) || localDefs.has(id.text) || seen.has(id.text)) continue;
        const p = id.parent;
        if (p?.type === "attribute" && field(p, "attribute")?.id === id.id) continue;
        if (p?.type === "keyword_argument" && field(p, "name")?.id === id.id) continue;
        seen.add(id.text);
        found.push({
            line: lineOf(id),
            name: id.text,
            symbol: id.text,
            reason: "was removed from `__all__`",
        });
    }
    return found;
}
