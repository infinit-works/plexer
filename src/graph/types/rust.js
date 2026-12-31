/** How Rust names, types and calls things. */
import { descendants, findDescendant } from "../extract/lang-helpers.js";
import { child, field, named, positionOf } from "./nodes.js";
import { always, COMMON_MEMBERS, each, element, elements, mapped, nothing, others, pairs, same } from "./outside.js";

const inner = (node, t) =>
    t.of(node.namedChildren.find((child) => child.type !== "mutable_specifier" && child.type !== "lifetime"));
const literal = (_node, t) => t.literal();
const typeArguments = (node) => named(field(node, "type_arguments")).filter(({ type }) => type !== "lifetime");
/** A name that starts with a capital is a type or a constant, never a variable. */
const isUpper = (text) => /^[A-Z]/.test(text);

/** A field can share its name with a method, so it is known as `.end`. Only `end()` means the method. */
const fieldName = ({ text }) => (/^\d/.test(text) ? text : `.${text}`);

/** Types with the members of what they hold. */
const DEREF_WRAPPERS = /^(?:Arc|Box|Cow|Lazy|LazyLock|MutexGuard|Pin|Rc|Ref|RefMut|RwLockReadGuard|RwLockWriteGuard)$/;
const WRAPPERS = /(?:^|::)(?:Arc|Box|Cow|Lazy|LazyLock|MutexGuard|Pin|Rc|Ref|RefMut|RwLockReadGuard|RwLockWriteGuard)$/;
const MAKES_WRAPPER = /(?:^|::)(?:Arc|Box|Cow|Pin|Rc)::(?:new|clone|from|pin|Borrowed|Owned)$/;
const MAKES_LAZY = /(?:^|::)(?:Lazy|LazyLock)::new$/;
const MAKES_HOLDER = /^(?:Some|Ok)$|(?:^|::)(Cell|Mutex|OnceCell|OnceLock|RefCell|RwLock)::new$/;
const MAKES_MAP =
    /(?:^|::)(?:BTreeMap|HashMap|IndexMap)::(?:new|with_capacity|default|from|with_hasher|with_capacity_and_hasher)$/;
/** Methods that a type mostly gets without a line of code, and that return the type itself. */
const KEEPS_TYPE = /(?:\.(?:as_mut|as_ref|borrow|borrow_mut|by_ref|clone|to_owned)|::(?:default|from|new))$/;
/** An `Option`, which `unwrap` opens. The guard of a lock and the entry of a map can also be the value itself. */
const opened = (value) => ({ ...elements(value), canBeElement: true });
/** The error of a `Result` comes before its value. See `generic_type`. */
const errorOf = ({ args }) => args.slice(0, -1);
/** What members of the standard library give beside the common names. */
const OUTSIDE_MEMBERS = {
    ...COMMON_MEMBERS,
    ...each(
        "borrow borrow_mut deref deref_mut expect get_or_init get_or_try_init into_inner or_default or_insert or_insert_with swap_remove unwrap unwrap_or unwrap_or_default",
        element,
    ),
    ...each(
        "first first_mut get insert last last_mut lock max min ok peek peek_mut pop pop_back pop_front read try_borrow try_borrow_mut try_lock try_read try_write write",
        opened,
    ),
    ...each("get_mut", (value) =>
        /^(?:Cell|Mutex|OnceCell|OnceLock|RefCell|RwLock)$/.test(value.name) ? element(value) : opened(value),
    ),
    ...each("find max_by max_by_key min_by min_by_key", (value) => ({ ...opened(value), takes: [element(value)] })),
    ...each("next next_back nth", (value) => ({ ...pairs(value), canBeElement: true })),
    ...each("values_mut", elements),
    ...each("drain into_iter iter iter_mut", pairs),
    ...each(
        "as_deref as_deref_mut by_ref chain cloned collect copied cycle default entry from fuse into_values new or peekable rev step_by take with_capacity",
        same,
    ),
    ...each("as_ref as_mut", (value) => (/^As(?:Ref|Mut)$/.test(value.name) ? element(value) : same(value))),
    ...each("and_then filter_map flat_map map", (value) => ({ ...others(), takes: [element(value)] })),
    ...each("and_modify filter inspect retain skip_while take_while", (value) => ({
        ...same(value),
        takes: [element(value)],
    })),
    ...each("all any for_each position rposition try_for_each", (value) => ({ ...nothing(), takes: [element(value)] })),
    ...each("expect_err unwrap_err", (value) => errorOf(value)[0] ?? null),
    ...each("map_err or_else", (value) => ({ ...same(value), takes: errorOf(value) })),
    ...each("unwrap_or_else", (value) => ({ ...element(value), takes: errorOf(value) })),
    ...each("contains_key is_empty is_err is_none is_ok is_some len", nothing),
};

/**
 * The arguments of a macro are plain tokens to the parser. Mostly they are expressions, so `assert!(a.b())` is read as
 * the call `assertǃ(a.b())`, with a letter that looks like "!", and `vec![a, b]` as the array `[a, b]`.
 */
const MACRO_MARK = "\u01c3";
const MACRO_CALL =
    /\/\/.*|\/\*[^]*?\*\/|\b[bc]?r(#*)"[^]*?"\1|"(?:\\[^]|[^"\\])*"|'(?:\\[^']+|[^'\\])'|\b(?!include!)(\w+)!(?=\s*([([]))/g;

const FIRST_CALL = new RegExp(MACRO_CALL.source);
const asCall = (all, _hashes, name, bracket) =>
    !name ? all : bracket === "[" ? " ".repeat(all.length) : name + MACRO_MARK;

const BLOCK_MACRO_RE = /(?:^|::)(?:cfg_if|lazy_static|thread_local)$/;
const REMAINING_MACRO_RE = /\w\s*!\s*[([{]/;
const TOKEN_IDENT_RE = /[A-Za-z_]\w*/;

/** Walks only `hasError` branches to collect `ERROR` / missing-token byte spans without traversing clean subtrees. */
function collectErrorSpans(node, out = []) {
    if (!node?.hasError) return out;
    if (node.type === "ERROR" || node.isMissing) {
        out.push([node.startIndex, node.endIndex]);
        return out;
    }
    const kids = node.children;
    if (!kids?.length) {
        out.push([node.startIndex, node.endIndex]);
        return out;
    }
    let pushedChild = false;
    for (let i = 0; i < kids.length; i++) {
        if (kids[i].hasError) {
            pushedChild = true;
            collectErrorSpans(kids[i], out);
        }
    }
    if (!pushedChild) out.push([node.startIndex, node.endIndex]);
    return out;
}

/**
 * Reverts `MACRO_CALL` rewrites only on the lines enclosing syntax errors so one item-level or non-expression
 * macro does not force re-parsing every other macro in a large Rust file.
 */
function repairMacroRewriteErrors(source, rewritten, root) {
    if (source.length !== rewritten.length) return null;
    const spans = collectErrorSpans(root);
    if (!spans.length || spans.length > 64) return null;
    const ranges = [];
    for (const [rawStart, rawEnd] of spans) {
        // Walk back up to 2 lines to include the macro header when the error starts inside its arguments.
        let lo = source.lastIndexOf("\n", Math.max(0, rawStart - 1));
        lo = lo < 0 ? 0 : lo + 1;
        const prev = lo > 1 ? source.lastIndexOf("\n", lo - 2) : -1;
        lo = prev < 0 ? 0 : prev + 1;
        let hi = source.indexOf("\n", rawEnd);
        hi = hi < 0 ? source.length : hi;
        if (ranges.length && lo <= ranges.at(-1)[1]) ranges.at(-1)[1] = Math.max(ranges.at(-1)[1], hi);
        else ranges.push([lo, hi]);
    }
    const parts = [];
    let pos = 0,
        changed = false;
    for (const [lo, hi] of ranges) {
        if (lo > pos) parts.push(rewritten.slice(pos, lo));
        const orig = source.slice(lo, hi);
        if (orig !== rewritten.slice(lo, hi)) changed = true;
        parts.push(orig);
        pos = hi;
    }
    if (!changed) return null;
    if (pos < rewritten.length) parts.push(rewritten.slice(pos));
    const repaired = parts.join("");
    return repaired === source ? null : repaired;
}

/** Applies disjoint sorted `[start, end, replacement]` patches to `source` in a single O(N) pass. */
function applySourcePatches(source, patches) {
    if (!patches.length) return source;
    patches.sort((a, b) => a[0] - b[0]);
    const out = [];
    let pos = 0;
    for (const [start, end, rep] of patches) {
        if (start < pos) continue;
        if (start > pos) out.push(source.slice(pos, start));
        out.push(rep);
        pos = end;
    }
    if (pos < source.length) out.push(source.slice(pos));
    return out.join("");
}

/** Parses with macro calls as calls, except for the macros whose arguments turn out not to be expressions. */
export function parseMacroCalls(parse, source) {
    const rewritten = source.replace(MACRO_CALL, asCall);
    const root = parse(rewritten);
    if (!root?.hasError) return parseMacros(parse, root);
    const repaired = repairMacroRewriteErrors(source, rewritten, root);
    if (repaired) {
        const fixed = parse(repaired);
        if (fixed && !fixed.hasError) return parseMacros(parse, fixed);
    }
    return parseMacros(parse, parse(source) || root);
}

/** The path in `include!("gen.rs")`. */
export function includedPath(node) {
    if (field(node, "macro")?.text !== "include" || descendants(node, "identifier").length > 1) return null;
    const path = (findDescendant(node, "string_literal") ?? findDescendant(node, "raw_string_literal"))?.text
        .replace(/^r?#*"|"#*$/g, "")
        .trim();
    return path && (path.startsWith(".") ? path : `./${path}`);
}

const FORMAT_MACROS = new Map([
    ["format", 0],
    ["format_args", 0],
    ["print", 0],
    ["println", 0],
    ["eprint", 0],
    ["eprintln", 0],
    ["panic", 0],
    ["todo", 0],
    ["unimplemented", 0],
    ["unreachable", 0],
    ["write", 1],
    ["writeln", 1],
    ["assert", 1],
    ["debug_assert", 1],
    ["assert_eq", 2],
    ["assert_ne", 2],
    ["debug_assert_eq", 2],
    ["debug_assert_ne", 2],
]);

const STDLIB_DERIVES = new Set(["Debug", "Clone", "Copy", "PartialEq", "Eq", "PartialOrd", "Ord", "Hash", "Default"]);

const BUILTIN_ATTRS = new Set([
    "cfg",
    "cfg_attr",
    "derive",
    "allow",
    "warn",
    "deny",
    "forbid",
    "expect",
    "doc",
    "inline",
    "cold",
    "must_use",
    "deprecated",
    "test",
    "ignore",
    "should_panic",
    "repr",
    "path",
    "macro_export",
    "macro_use",
    "no_mangle",
    "export_name",
    "link",
    "link_name",
    "link_section",
    "target_feature",
    "track_caller",
    "non_exhaustive",
    "automatically_derived",
    "proc_macro",
    "proc_macro_derive",
    "proc_macro_attribute",
    "feature",
    "recursion_limit",
    "windows_subsystem",
    "no_std",
    "no_main",
    "global_allocator",
    "panic_handler",
    "used",
    "bench",
    "diagnostic",
]);

const BUILTIN_ATTR_PREFIXES = new Set(["std", "core", "alloc", "clippy", "rustfmt", "rustdoc"]);

const MACRO_BATCH_SIZE = 32;

/** Parses one macro invocation node as a call expression, or falls back to `parseBlockMacro`. */
function parseSingleMacro(parse, node, root, patches) {
    const { startIndex, endIndex, parent } = node;
    const text = `${node.text.replace(/^([\w:]*!\s*)\{([^]*)\}$/, "$1($2)")};`;
    let call = parse(text.replace(MACRO_CALL, asCall));
    if (call?.hasError) call = parse(text.replace(FIRST_CALL, asCall));
    const value = call?.hasError ? null : call?.namedChildren[0]?.namedChildren[0];
    if (
        value &&
        value.parent.type === "expression_statement" &&
        value.type !== "macro_invocation" &&
        call.tree.source.length - 1 === endIndex - startIndex
    ) {
        parseMacros(parse, call);
        const rep = call.tree.source.slice(0, -1);
        if (rep.length === endIndex - startIndex) {
            patches.push([startIndex, endIndex, rep]);
            parent.children[parent.children.indexOf(node)] = move(value, parent, startIndex);
            parent.named = null;
            return;
        }
    }
    parseBlockMacro(parse, node, root, patches);
}

/** Parses a chunk of expression-candidate macros in one WASM call when error-free, else falls back per macro. */
function parseMacroChunk(parse, chunk, root, patches) {
    if (chunk.length < 4) {
        for (const node of chunk) parseSingleMacro(parse, node, root, patches);
        return;
    }
    const rewritten = chunk.map(
        (node) => `${node.text.replace(/^([\w:]*!\s*)\{([^]*)\}$/, "$1($2)").replace(MACRO_CALL, asCall)};`,
    );
    const prefix = "fn _(){\n";
    const offsets = [];
    let cursor = prefix.length;
    for (const r of rewritten) {
        offsets.push(cursor);
        cursor += r.length + 1;
    }
    const wrapped = `${prefix}${rewritten.join("\n")}\n}`;
    const parsed = parse(wrapped);
    if (parsed && !parsed.hasError && REMAINING_MACRO_RE.test(wrapped)) parseMacros(parse, parsed);
    const block = parsed && !parsed.hasError ? field(parsed.namedChildren[0], "body") : null;
    const stmts = block?.namedChildren;
    if (!stmts || stmts.length !== chunk.length || parsed.tree.source.length !== wrapped.length) {
        for (const node of chunk) parseSingleMacro(parse, node, root, patches);
        return;
    }
    for (let i = 0; i < chunk.length; i++) {
        const node = chunk[i];
        const stmt = stmts[i];
        const value = stmt.type === "expression_statement" ? stmt.namedChildren[0] : null;
        if (!value || value.type === "macro_invocation") {
            parseSingleMacro(parse, node, root, patches);
            continue;
        }
        const { startIndex, endIndex, parent } = node;
        const idx = parent.children.indexOf(node);
        if (idx < 0) continue;
        const rep = parsed.tree.source.slice(offsets[i], offsets[i] + rewritten[i].length - 1);
        if (rep.length !== endIndex - startIndex) {
            parseSingleMacro(parse, node, root, patches);
            continue;
        }
        patches.push([startIndex, endIndex, rep]);
        parent.children[idx] = move(value, parent, startIndex - offsets[i]);
        parent.named = null;
    }
}

/**
 * Reads each macro that is left in the tree by itself: those between items or in braces, and all when one was no call.
 */
function parseMacros(parse, root) {
    if (!root?.tree?.source || !REMAINING_MACRO_RE.test(root.tree.source)) return root;
    const patches = [],
        candidates = [];
    let outerEnd = -1;
    for (const node of descendants(root, "macro_invocation")) {
        if (node.startIndex < outerEnd) continue;
        const { parent } = node;
        if (!parent || parent.children.indexOf(node) < 0 || includedPath(node)) continue;
        const macroName = field(node, "macro")?.text ?? "";
        if (BLOCK_MACRO_RE.test(macroName)) {
            outerEnd = node.endIndex;
            parseBlockMacro(parse, node, root, patches);
            continue;
        }
        const tt = node.children.at(-1);
        if (tt?.type === "token_tree" && !TOKEN_IDENT_RE.test(tt.text)) continue;
        outerEnd = node.endIndex;
        candidates.push(node);
    }
    for (let i = 0; i < candidates.length; i += MACRO_BATCH_SIZE) {
        parseMacroChunk(parse, candidates.slice(i, i + MACRO_BATCH_SIZE), root, patches);
    }
    if (patches.length) root.tree.source = applySourcePatches(root.tree.source, patches);
    return root;
}

function spliceGrafted(node, grafted, root, matches) {
    const { parent } = node;
    const targetParent = parent.type === "expression_statement" && grafted.length > 1 ? parent.parent : parent;
    const replaceTarget = targetParent === parent ? node : parent;
    const idx = targetParent?.children.indexOf(replaceTarget) ?? -1;
    if (idx < 0) return;
    for (const one of grafted) one.parent = targetParent;
    targetParent.children.splice(idx, 1, ...grafted);
    targetParent.named = null;
    if (root.matches && matches?.length) root.matches.push(...matches);
}

/** Grafts parsed Rust items/blocks inside `cfg_if!`, `lazy_static!`, and `thread_local!` macro invocations. */
function parseBlockMacro(parse, node, root, patches) {
    const macroName = field(node, "macro")?.text ?? "";
    const outerTree = node.children.at(-1);
    if (!outerTree || outerTree.type !== "token_tree") return;
    const parseWithMacros = (src) => {
        const rewritten = src.replace(MACRO_CALL, asCall);
        const p = parse(rewritten);
        return p?.hasError ? parse(src) : p;
    };
    const applyMacroMarks = (parsedSrc, offset) => {
        const orig = root.tree.source;
        for (let i = 0; i < parsedSrc.length; i++) {
            if (parsedSrc[i] === MACRO_MARK && orig[offset + i] === "!") {
                patches.push([offset + i, offset + i + 1, MACRO_MARK]);
            }
        }
    };
    if (/(?:^|::)(?:lazy_static|thread_local)$/.test(macroName)) {
        const rawInner = outerTree.text.slice(1, -1);
        const masked = macroName.endsWith("lazy_static")
            ? rawInner.replace(/\bstatic\s+ref\b/g, (m) => `${m.slice(0, -3)}   `)
            : rawInner;
        const parsed = parseWithMacros(masked);
        if (!parsed || parsed.hasError || !parsed.namedChildren.length) return;
        parseMacros(parse, parsed);
        const offset = outerTree.startIndex + 1;
        if (parsed.tree.source.length === rawInner.length) applyMacroMarks(parsed.tree.source, offset);
        const grafted = parsed.namedChildren.map((ch) => move(ch, node.parent, offset));
        spliceGrafted(node, grafted, root, parsed.matches);
        return;
    }
    if (!/(?:^|::)cfg_if$/.test(macroName)) return;
    const grafted = [],
        matches = [];
    for (let i = 0; i < outerTree.children.length; i++) {
        const ch = outerTree.children[i];
        if (ch.type !== "token_tree" || !ch.text.startsWith("{") || outerTree.children[i - 1]?.type === "#") continue;
        const rawInner = ch.text.slice(1, -1);
        const asItems = parseWithMacros(rawInner);
        if (asItems && !asItems.hasError && asItems.namedChildren.length) {
            parseMacros(parse, asItems);
            const offset = ch.startIndex + 1;
            if (asItems.tree.source.length === rawInner.length) applyMacroMarks(asItems.tree.source, offset);
            for (const item of asItems.namedChildren) grafted.push(move(item, node.parent, offset));
            if (asItems.matches) matches.push(...asItems.matches);
            continue;
        }
        const prefix = "fn _()";
        const asBlock = parseWithMacros(`${prefix}${ch.text}`);
        const fnNode = asBlock && !asBlock.hasError ? asBlock.namedChildren[0] : null;
        const blockNode = fnNode ? field(fnNode, "body") : null;
        if (!blockNode) continue;
        parseMacros(parse, asBlock);
        const offset = ch.startIndex - prefix.length;
        if (asBlock.tree.source.length === prefix.length + ch.text.length)
            applyMacroMarks(asBlock.tree.source.slice(prefix.length), ch.startIndex);
        grafted.push(move(blockNode, node.parent, offset));
        if (asBlock.matches)
            matches.push(...asBlock.matches.filter((caps) => !caps.some((cap) => cap.node === fnNode)));
    }
    if (grafted.length) spliceGrafted(node, grafted, root, matches);
}

/** Puts a node into the tree of another one, `by` characters further on. */
function move(node, parent, by) {
    Object.assign(node, { parent, tree: parent.tree, startIndex: node.startIndex + by, endIndex: node.endIndex + by });
    for (const child of node.children) move(child, node, by);
    return node;
}

const isPathSeg = (tok) =>
    tok && (tok.type === "identifier" || tok.type === "crate" || tok.type === "self" || tok.type === "super");

/** The types and scoped paths among the arguments of a macro that are no expressions, without those that it defines. */
function typesIn(tree) {
    const out = [],
        kids = tree.children;
    for (let i = 0; i < kids.length; i++) {
        const one = kids[i],
            before = kids[i - 1];
        if (one.type === "token_tree") {
            if (before?.type !== "#") out.push(...typesIn(one));
            continue;
        }
        if (
            !isPathSeg(one) ||
            before?.type === "::" ||
            before?.type === "." ||
            /^(?:const|enum|fn|mod|ref|static|struct|trait|type)$/.test(before?.text)
        )
            continue;
        if (kids[i + 1]?.type === "::") {
            const toks = [one];
            let j = i;
            while (kids[j + 1]?.type === "::" && isPathSeg(kids[j + 2])) {
                toks.push(kids[j + 2]);
                j += 2;
            }
            if (toks.length > 1) {
                out.push({ node: toks.at(-1), steps: toks.map((x) => x.text) });
                i = j;
                continue;
            }
        }
        if (one.type === "identifier" && isUpper(one.text)) out.push({ node: one, steps: [one.text] });
    }
    return out;
}

/** Resolves a Rust token path (`MyDerive`, `crate::Other`, `pkg::Sub`) strictly through lexical scope. */
function resolveTokenPath(steps, siteNode, scope, t, isType = false) {
    if (!steps.length) return null;
    if (steps.length === 1) {
        const binding = t.lookup(steps[0], scope, siteNode.startIndex, { isNarrowed: false, isType });
        if (t.isLocal(binding)) return null;
        return t.named(steps[0], scope, siteNode.startIndex, isType, false);
    }
    let start, rest;
    if (steps[0] === "crate") {
        start = t.module("crate");
        rest = steps.slice(1);
    } else if (steps[0] === "self") {
        start = outerModule(scope, t, 0);
        rest = steps.slice(1);
    } else if (steps[0] === "super") {
        let supers = 0;
        while (steps[supers] === "super") supers++;
        start = outerModule(scope, t, supers);
        rest = steps.slice(supers);
    } else {
        const binding = t.lookup(steps[0], scope, siteNode.startIndex, { isNarrowed: false, isType: true });
        if (t.isLocal(binding)) return null;
        start = t.named(steps[0], scope, siteNode.startIndex, true, false);
        rest = steps.slice(1);
    }
    return rest.reduce((of, seg) => t.get(of, seg), start);
}

/** Unescaped Rust 2021 `{IDENT}` / `{IDENT:spec}` captures inside a format string literal. */
function formatCaptures(strNode) {
    if (!strNode) return [];
    let content, baseOffset;
    if (strNode.type === "string_literal") {
        if (!strNode.text.startsWith('"')) return [];
        content = strNode.text.slice(1, -1);
        baseOffset = 1;
    } else if (strNode.type === "raw_string_literal") {
        const m = /^r(#*)"([\s\S]*)"\1$/.exec(strNode.text);
        if (!m) return [];
        content = m[2];
        baseOffset = 2 + m[1].length;
    } else return [];
    const out = [];
    for (let i = 0; i < content.length; i++) {
        if (content[i] === "{") {
            if (content[i + 1] === "{") {
                i++;
                continue;
            }
            const close = content.indexOf("}", i + 1);
            if (close < 0) break;
            const spec = content.slice(i + 1, close);
            const colon = spec.indexOf(":");
            const head = colon >= 0 ? spec.slice(0, colon) : spec;
            if (/^[A-Za-z_]\w*$/.test(head)) out.push({ name: head, offset: baseOffset + i + 1 });
            if (colon >= 0) {
                for (const wm of spec.slice(colon + 1).matchAll(/([A-Za-z_]\w*)\$/g))
                    out.push({ name: wm[1], offset: baseOffset + i + 1 + colon + 1 + wm.index });
            }
            i = close;
        } else if (content[i] === "}" && content[i + 1] === "}") {
            i++;
        }
    }
    return out;
}

function emitFormatCaptures(strNode, namedArgs, declare) {
    const { scope } = declare;
    for (const { name, offset } of formatCaptures(strNode)) {
        if (namedArgs.has(name)) continue;
        const startIndex = strNode.startIndex + offset;
        const site = { text: name, startIndex, startPosition: strNode.tree.positionAt(startIndex) };
        declare.use(
            site,
            (t) => {
                const binding = t.lookup(name, scope, startIndex, { isNarrowed: false });
                if (t.isLocal(binding)) return null;
                return t.named(name, scope, startIndex, false, false);
            },
            { isType: false },
        );
    }
}

/** Emits strictly lexical uses for each path in a `derive(...)` token tree, skipping stdlib builtins. */
function emitDeriveUses(tt, declare) {
    const { scope } = declare;
    const kids = tt.children;
    let cur = [];
    const flush = () => {
        if (cur.length && !(cur.length === 1 && STDLIB_DERIVES.has(cur[0].text))) {
            const steps = cur.map((x) => x.text),
                site = cur.at(-1);
            declare.use(site, (t) => resolveTokenPath(steps, site, scope, t, false), { isType: false });
        }
        cur = [];
    };
    for (const ch of kids) {
        if (ch.type === "," || ch.type === ")") flush();
        else if (isPathSeg(ch)) cur.push(ch);
    }
    flush();
}

/** Emits strictly lexical uses for an attribute value expression (`CONST`, `a::CONST`, `concat!(A, B)`). */
function emitAttrValueUses(val, declare) {
    if (!val) return;
    const { scope } = declare;
    if (val.type === "identifier" || val.type === "scoped_identifier") {
        const steps = stepsOf(val),
            site = field(val, "name") ?? val;
        if (steps.length) declare.use(site, (t) => resolveTokenPath(steps, site, scope, t, false), { isType: false });
        return;
    }
    if (val.type === "call_expression") {
        const args = named(field(val, "arguments"));
        for (const arg of args) emitAttrValueUses(arg, declare);
        return;
    }
    if (val.type === "macro_invocation" || val.type === "token_tree") {
        const tt = val.type === "macro_invocation" ? val.children.at(-1) : val;
        if (tt?.type === "token_tree") emitAttrExprUses(tt, declare, true);
    }
}

/** Scans a `cfg_attr(...)` token tree for nested `derive(...)`, `cfg_attr(...)`, `doc = ...`, and custom attrs. */
function emitCfgAttrUses(tt, declare) {
    const kids = tt.children;
    let pastCond = false;
    for (let i = 0; i < kids.length; i++) {
        if (!pastCond) {
            if (kids[i].type === ",") pastCond = true;
            continue;
        }
        const tok = kids[i];
        if (tok.type === "identifier" && kids[i + 1]?.type === "token_tree") {
            if (tok.text === "derive") emitDeriveUses(kids[i + 1], declare);
            else if (tok.text === "cfg_attr") emitCfgAttrUses(kids[i + 1], declare);
            else if (!BUILTIN_ATTRS.has(tok.text) && !BUILTIN_ATTR_PREFIXES.has(tok.text)) {
                emitAttrExprUses(kids[i + 1], declare);
            }
            i++;
        } else if (tok.type === "identifier" && tok.text === "doc" && kids[i + 1]?.type === "=") {
            emitAttrTokenRhs(kids, i + 2, declare);
            i += 2;
        }
    }
}

/** Emits strictly lexical path/const uses starting at `startIdx` after `=` inside a token tree. */
function emitAttrTokenRhs(kids, startIdx, declare) {
    const { scope } = declare;
    const first = kids[startIdx];
    if (!first) return startIdx;
    if (first.type === "token_tree") {
        emitAttrExprUses(first, declare, true);
        return startIdx;
    }
    if (!isPathSeg(first)) return startIdx;
    const toks = [first];
    let j = startIdx;
    while (kids[j + 1]?.type === "::" && isPathSeg(kids[j + 2])) {
        toks.push(kids[j + 2]);
        j += 2;
    }
    // `doc = concat!(A, B)` or `val = my_macro!(A)` inside a token tree (with or without MACRO_MARK rewrite).
    if (kids[j + 1]?.type === "!" && kids[j + 2]?.type === "token_tree") {
        emitAttrExprUses(kids[j + 2], declare, true);
        return j + 2;
    }
    if (toks.at(-1)?.text.endsWith(MACRO_MARK) && kids[j + 1]?.type === "token_tree") {
        emitAttrExprUses(kids[j + 1], declare, true);
        return j + 1;
    }
    const steps = toks.map((x) => x.text),
        site = toks.at(-1);
    declare.use(site, (t) => resolveTokenPath(steps, site, scope, t, false), { isType: false });
    return j;
}

/** Scans attribute token trees for `= <EXPR>`, scoped paths, and bare uppercase constants strictly via lexical scope. */
function emitAttrExprUses(tt, declare, insideValueMacro = false) {
    const { scope } = declare,
        kids = tt.children;
    for (let i = 0; i < kids.length; i++) {
        const ch = kids[i];
        if (ch.type === "token_tree") {
            emitAttrExprUses(ch, declare, insideValueMacro);
            continue;
        }
        if (ch.type === "=") {
            i = emitAttrTokenRhs(kids, i + 1, declare);
            continue;
        }
        if (!isPathSeg(ch) || kids[i - 1]?.type === "::" || kids[i - 1]?.type === ".") continue;
        if (kids[i + 1]?.type === "::") {
            const toks = [ch];
            let j = i;
            while (kids[j + 1]?.type === "::" && isPathSeg(kids[j + 2])) {
                toks.push(kids[j + 2]);
                j += 2;
            }
            if (kids[j + 1]?.type === "!" && kids[j + 2]?.type === "token_tree") {
                emitAttrExprUses(kids[j + 2], declare, true);
                i = j + 2;
                continue;
            }
            if (toks.at(-1)?.text.endsWith(MACRO_MARK) && kids[j + 1]?.type === "token_tree") {
                emitAttrExprUses(kids[j + 1], declare, true);
                i = j + 1;
                continue;
            }
            if (toks.length > 1 && kids[j + 1]?.type !== "=") {
                const steps = toks.map((x) => x.text),
                    site = toks.at(-1);
                declare.use(site, (t) => resolveTokenPath(steps, site, scope, t, false), { isType: false });
                i = j;
                continue;
            }
        }
        if (ch.type === "identifier" && kids[i + 1]?.type === "!" && kids[i + 2]?.type === "token_tree") {
            emitAttrExprUses(kids[i + 2], declare, true);
            i += 2;
            continue;
        }
        if (ch.type === "identifier" && ch.text.endsWith(MACRO_MARK) && kids[i + 1]?.type === "token_tree") {
            emitAttrExprUses(kids[i + 1], declare, true);
            i++;
            continue;
        }
        if (
            ch.type === "identifier" &&
            kids[i + 1]?.type !== "=" &&
            kids[i + 1]?.type !== ":" &&
            (insideValueMacro || /^[A-Z][A-Z0-9_]+$/.test(ch.text))
        ) {
            declare.use(ch, (t) => resolveTokenPath([ch.text], ch, scope, t, false), { isType: false });
        }
    }
}

function declareAttribute(node, declare) {
    const attr = node.namedChildren[0];
    if (attr?.type !== "attribute") return;
    const attrPath = attr.namedChildren[0];
    if (!attrPath) return;
    const args = field(attr, "arguments");
    const val = field(attr, "value");
    const steps = stepsOf(attrPath);
    if (!steps.length) return;
    const base = steps.at(-1);
    if (base === "derive" && args?.type === "token_tree") {
        emitDeriveUses(args, declare);
        return;
    }
    if (steps.length === 1 && base === "cfg_attr" && args?.type === "token_tree") {
        emitCfgAttrUses(args, declare);
        return;
    }
    if (steps.length === 1 && base === "doc") {
        if (val) emitAttrValueUses(val, declare);
        return;
    }
    if (steps.length === 1 && base === "deprecated" && args?.type === "token_tree") {
        emitAttrExprUses(args, declare);
        return;
    }
    if ((steps.length === 1 && BUILTIN_ATTRS.has(base)) || BUILTIN_ATTR_PREFIXES.has(steps[0])) return;
    const site = field(attrPath, "name") ?? attrPath;
    const { scope } = declare;
    declare.use(site, (t) => resolveTokenPath(steps, site, scope, t, false), { isType: false });
    if (args?.type === "token_tree") emitAttrExprUses(args, declare);
    if (val) emitAttrValueUses(val, declare);
}

const moduleScope = (scope) => scope.closest((s) => s.kind === "module");

/** What `super` names so many `steps` further out: a module of this file, or the file around it. */
function outerModule(scope, t, steps = 0) {
    let outside = 0;
    for (scope = moduleScope(scope); steps > 0; steps--) {
        if (scope.parent) scope = moduleScope(scope.parent);
        else outside++;
    }
    return outside ? t.module(Array(outside).fill("super").join("::")) : t.def(scope.suffix);
}

/** `<Widget as Runnable>` inside a UFCS scoped path. */
function qualified(node) {
    const innerNode = node?.type === "bracketed_type" ? node.namedChildren[0] : node;
    return innerNode?.type === "qualified_type" ? innerNode : null;
}

/** `name` in a path. Without a path, as in `::serde`, it is a crate. Preserves outside type names like `io::Error`. */
function within(path, name, t) {
    const q = qualified(path);
    if (q) return t.first([t.get(t.of(field(q, "type")), name), t.get(t.of(field(q, "alias")), name)]);
    const got = path ? t.get(t.of(path), name) : t.module(name);
    const last = path?.text.split("::").at(-1);
    return path && isUpper(name) && !isUpper(last) && !/^(?:crate|self|super)\b/.test(path.text)
        ? t.otherwise(got, t.literal(name))
        : got;
}

const stepsOf = (path) =>
    path
        ? path.text
              .split("::")
              .map((step) => step.trim())
              .filter(Boolean)
        : [];

/** The paths in `a::{self, b as c, d::*}`: the steps, the name that it gets, and whether it stands for all names. */
export function pathsIn(node, prefix = [], as = null) {
    switch (node?.type) {
        case "scoped_use_list":
            return named(field(node, "list")).flatMap((one) =>
                pathsIn(one, [...prefix, ...stepsOf(field(node, "path"))]),
            );
        case "use_list":
            return node.namedChildren.flatMap((one) => pathsIn(one, prefix));
        case "use_as_clause":
            return pathsIn(field(node, "path"), prefix, field(node, "alias").text);
        case "use_wildcard":
            return [{ steps: [...prefix, ...stepsOf(node.namedChildren[0])], star: true }];
        case "self":
            return [{ steps: prefix, as }];
        case "scoped_identifier":
        case "identifier":
        case "crate":
        case "super":
            return [{ steps: [...prefix, ...stepsOf(node)], as }];
        default:
            return [];
    }
}

/** What a path in a `use` names. Its start never means the name that the same `use` declares. */
function pathInUse(steps, use, t) {
    const { scope } = use,
        names = steps.filter((step) => !/^(?:crate|self|super)$/.test(step)),
        [first] = names;
    const from = (start, rest = names) => rest.reduce((of, name) => t.get(of, name), start);
    if (steps[0] === "crate") return from(t.module("crate"));
    if (steps[0] !== first) return from(outerModule(scope, t, steps.filter((step) => step === "super").length));
    const known = t.lookup(first, scope, use.startIndex, { isType: names.length > 1 });
    return from(
        known && known.use !== use ? t.bound(known) : t.module(rust.rootModule(first) ?? first),
        names.slice(1),
    );
}

function declareUse(use, declare) {
    for (const { steps, as, star } of pathsIn(field(use, "argument"))) {
        const { scope } = declare,
            name = as ?? steps.at(-1),
            value = (t) => pathInUse(steps, use, t);
        if (star) declare.star(value);
        else if (name !== "_") scope.bind(name, { start: 0, scope, value, use, isAlias: true });
    }
}

/**
 * Binds the names in a pattern to their part of the value. `after` is the last node that still sees the names before.
 */
function bind(pattern, value, declare, options) {
    const each = (parts, of = () => value) => {
        for (const part of parts) bind(part, of(positionOf(part)), declare, options);
    };
    switch (pattern?.type) {
        case "identifier":
        case "shorthand_field_identifier":
            if (!isUpper(pattern.text)) declare.variable(pattern, value, options);
            break;
        case "match_pattern":
            bind(pattern.namedChildren[0], value, declare, options);
            break;
        case "ref_pattern":
        case "mut_pattern":
        case "reference_pattern":
        case "or_pattern":
        case "captured_pattern":
            each(named(pattern));
            break;
        case "slice_pattern":
            each(named(pattern), () => (t) => t.item(value(t)));
            break;
        case "tuple_pattern":
            each(named(pattern), (i) => (t) => t.at(value(t), i));
            break;
        case "tuple_struct_pattern": {
            const [type, ...parts] = named(pattern);
            if (/^(?:Err|Ok|Some)$/.test(type.text))
                each(parts, () => (t) => t.call(t.get(value(t), type.text === "Err" ? "unwrap_err" : "unwrap")));
            else {
                const variant = type.type === "scoped_identifier" ? field(type, "name")?.text : null;
                each(
                    parts,
                    (i) => (t) =>
                        t.parameter(variant ? t.otherwise(t.get(value(t), variant), t.of(type)) : t.of(type), i),
                );
            }
            break;
        }
        case "struct_pattern": {
            const type = field(pattern, "type"),
                variant = /^scoped_(?:type_)?identifier$/.test(type?.type) ? field(type, "name")?.text : null;
            for (const part of named(pattern).slice(1)) {
                const name = field(part, "name");
                if (name)
                    bind(
                        field(part, "pattern") ?? name,
                        (t) =>
                            t.get(
                                variant
                                    ? t.otherwise(t.get(value(t), variant), t.of(type))
                                    : t.otherwise(value(t), t.of(type)),
                                fieldName(name),
                            ),
                        declare,
                        options,
                    );
            }
            break;
        }
    }
}

/** The name in `fmt::Display`, `Boxed<T>` or `&Point`. */
function nameIn(type) {
    const inside = field(type, "name") ?? field(type, "type");
    return inside ? nameIn(inside) : type;
}

/** The function type that is asked for where a closure is written: `run(|request| …)`. */
function closureParameter(closure, at, t) {
    const { parent } = closure;
    if (parent.type === "arguments")
        return t.parameter(t.of(field(parent.parent, "function")), parent.namedChildren.indexOf(closure), at);
    return parent.type === "let_declaration" ? t.parameter(t.type(field(parent, "type")), at) : null;
}

/** What a type parameter must implement, beside its name or after `where`. */
function boundOf(parameter, t) {
    const { text } = field(parameter, "name"),
        where = parameter.parent.parent?.namedChildren.find((c) => c.type === "where_clause");
    const later = named(where).filter((c) => field(c, "left")?.text === text);
    return t.any([parameter, ...later].flatMap((of) => named(field(of, "bounds"))).map((bound) => t.of(bound)));
}

function declareVariant(node, declare) {
    const body = field(node, "body"),
        { scope } = declare;
    const types = named(body).filter((c) => c.fieldName === "type"),
        fields = named(body).filter((c) => c.type === "field_declaration");
    declare.label(field(node, "name"));
    declare.field(field(node, "name").text, (t) => {
        if (fields.length) return t.object(fields.map((c) => [fieldName(field(c, "name")), t.type(field(c, "type"))]));
        return types.length
            ? t.function(
                  types.map((type) => t.of(type)),
                  t.self(scope),
              )
            : t.self(scope);
    });
}

function block(node, t) {
    const last = named(node).at(-1);
    if (last?.type === "expression_statement") return last.text.endsWith(";") ? null : inner(last, t);
    return last && last.type !== "let_declaration" ? t.of(last) : null;
}

export const rust = {
    scopes: {
        function_item: "function",
        function_signature_item: "function",
        closure_expression: "function",
        struct_item: "class",
        union_item: "class",
        enum_item: "class",
        trait_item: "class",
        type_item: "class",
        impl_item: "class",
        mod_item: "module",
        block: "block",
        match_arm: "block",
        if_expression: "block",
        while_expression: "block",
        for_expression: "block",
    },
    names: new Set(["identifier", "type_identifier"]),
    access: {
        field_expression: ["value", "field"],
        scoped_identifier: ["path", "name"],
        scoped_type_identifier: ["path", "name"],
    },
    calls: { call_expression: "function" },
    carriers: { generic_function: "function" },
    skip: new Set([
        "use_declaration",
        "extern_crate_declaration",
        "macro_rule",
        "attribute_item",
        "inner_attribute_item",
        "token_tree",
    ]),
    builtins: new Set(),
    isTypeName: (node) => node.type === "type_identifier" || node.fieldName === "path",
    outsideMembers: OUTSIDE_MEMBERS,
    outsideTypes: {},
    derefWrappers: DEREF_WRAPPERS,
    argumentsOf: (call) => named(field(call, "arguments")),
    choosesByTypes: true,
    replacesByName: true,
    /**
     * What a module has for itself can also be used in the modules below it, and with `pub(super)` in all of the one
     * around it.
     */
    seesMember(from, { path, exported, signature, kind }) {
        const module = path.replace(/(?:\/(?:lib|main|mod))?\.rs$/, "/"),
            isOuter = /^pub\(super\)/.test(signature);
        return (
            kind !== "method" ||
            (exported && !isOuter) ||
            from === path ||
            from.startsWith(isOuter ? module.replace(/[^/]+\/$/, "") : module)
        );
    },
    replaces: (node) => (field(node.parent.parent, "trait") ? "interface" : "nothing"),
    isType: (node) =>
        (node.fieldName === "type" && !/struct_pattern$/.test(node.parent.type)) ||
        node.fieldName === "return_type" ||
        node.type === "type_parameters" ||
        node.type === "where_clause",
    resultOf: (node) => field(node, "return_type"),
    returned: (node) => (node.type === "closure_expression" ? [field(node, "body")] : []),

    /** A path can start with a crate of the workspace, or a module beside the file, that nothing else declares. */
    rootModule: (name) =>
        /^(?!(?:bool|char|f\d+|[iu](?:\d+|size)|str)$)[a-z_]\w*$/.test(name) ? `${name}::self` : null,
    isModuleTree: true,
    macroName: (name) => (name.endsWith(MACRO_MARK) ? name.slice(0, -1) : null),

    declare: {
        use_declaration: declareUse,
        extern_crate_declaration(node, declare) {
            const { scope } = declare,
                name = field(node, "name").text;
            scope.bind((field(node, "alias") ?? field(node, "name")).text, {
                start: 0,
                scope,
                isAlias: true,
                value: (t) => t.name(name),
            });
        },
        macro_definition(node, declare) {
            const { scope } = declare,
                name = field(node, "name");
            declare.label(name);
            scope.bind(name.text + MACRO_MARK, {
                start: node.endIndex,
                end: Infinity,
                scope,
                isDefinition: true,
                suffix: declare.suffixOf(node),
            });
            if (/#\[\s*macro_export/.test(attributesOf(node))) declare.share((t) => t.def(declare.suffixOf(node)));
        },
        macro_invocation(node, declare) {
            const inc = includedPath(node);
            if (inc) {
                declare.star((t) => t.module(inc));
                return;
            }
            const macro = field(node, "macro"),
                name = field(macro, "name") ?? macro,
                called = name.text + MACRO_MARK;
            declare.label(name);
            declare.use(
                name,
                (t) =>
                    name === macro
                        ? t.named(called, node.scope, node.startIndex, false, true)
                        : within(field(macro, "path"), called, t),
                { count: 0 },
            );
            const tt = node.children.at(-1);
            for (const one of tt.children) {
                const suffix = declare.collector.definitions.byName.get(one);
                if (suffix)
                    declare.scope.bind(one.text, { start: 0, scope: declare.scope, isDefinition: true, suffix });
            }
            const fmtIdx = FORMAT_MACROS.get(name.text);
            if (fmtIdx !== undefined && tt.type === "token_tree") {
                const args = [[]];
                for (const ch of tt.children) {
                    if (
                        ch.type === "(" ||
                        ch.type === ")" ||
                        ch.type === "[" ||
                        ch.type === "]" ||
                        ch.type === "{" ||
                        ch.type === "}"
                    )
                        continue;
                    if (ch.type === ",") args.push([]);
                    else args.at(-1).push(ch);
                }
                const fmtArg = args[fmtIdx]?.find(
                    (c) => c.type === "string_literal" || c.type === "raw_string_literal",
                );
                if (fmtArg) {
                    const namedArgs = new Set();
                    for (const argToks of args.slice(fmtIdx + 1)) {
                        if (argToks[0]?.type === "identifier" && argToks[1]?.type === "=")
                            namedArgs.add(argToks[0].text);
                    }
                    emitFormatCaptures(fmtArg, namedArgs, declare);
                }
            }
            for (const { node: site, steps } of typesIn(node))
                declare.use(
                    site,
                    (t) =>
                        steps.length > 1
                            ? resolveTokenPath(steps, site, node.scope, t, false)
                            : t.guess(t.named(site.text, node.scope, site.startIndex)),
                    { isType: false },
                );
        },
        call_expression(node, declare) {
            const called = field(node, "function"),
                rawName = (field(called, "name") ?? called)?.text;
            if (rawName?.endsWith(MACRO_MARK)) {
                const fmtIdx = FORMAT_MACROS.get(rawName.slice(0, -1));
                if (fmtIdx === undefined) return;
                const args = named(field(node, "arguments")),
                    fmtArg = args[fmtIdx];
                if (!fmtArg || (fmtArg.type !== "string_literal" && fmtArg.type !== "raw_string_literal")) return;
                const namedArgs = new Set();
                for (const arg of args.slice(fmtIdx + 1)) {
                    if (arg.type === "assignment_expression" && field(arg, "left")?.type === "identifier")
                        namedArgs.add(field(arg, "left").text);
                }
                emitFormatCaptures(fmtArg, namedArgs, declare);
                return;
            }
            if (called?.type === "field_expression") {
                const recv = field(called, "value"),
                    mth = field(called, "field")?.text,
                    args = named(field(node, "arguments"));
                if (recv?.type !== "identifier") return;
                const known = declare.known(recv);
                if (!known || known.isTyped || known.isDefinition || !known._isRustMap) return;
                if (mth === "entry" && args.length === 1) {
                    const outerField =
                        node.parent?.type === "field_expression" && field(node.parent, "value") === node
                            ? node.parent
                            : null;
                    const outerCall =
                        outerField?.parent?.type === "call_expression" &&
                        field(outerField.parent, "function") === outerField
                            ? outerField.parent
                            : null;
                    const outerMth = outerField ? field(outerField, "field")?.text : null;
                    const outerArgs = outerCall ? named(field(outerCall, "arguments")) : [];
                    const valArg =
                        (outerMth === "or_insert" || outerMth === "or_insert_with") && outerArgs.length === 1
                            ? outerArgs[0]
                            : null;
                    declare.assign(
                        recv,
                        (t) =>
                            t.with(t.literal("Map"), [
                                t.of(args[0]),
                                valArg
                                    ? outerMth === "or_insert_with"
                                        ? t.call(t.of(valArg), 0)
                                        : t.of(valArg)
                                    : t.literal(),
                            ]),
                        { after: outerCall ?? node },
                    );
                } else if (mth === "insert" && args.length === 2) {
                    declare.assign(recv, (t) => t.with(t.literal("Map"), [t.of(args[0]), t.of(args[1])]), {
                        after: node,
                    });
                }
            }
        },
        attribute_item: declareAttribute,
        inner_attribute_item: declareAttribute,
        mod_item(node, declare) {
            if (/#\[\s*macro_use/.test(attributesOf(node))) declare.share((t) => t.def(declare.suffixOf(node)));
            if (field(node, "body")) {
                declare.namespace(declare.suffixOf(node));
                return;
            }
            const path = modulePath(node),
                outer = [];
            for (let scope = moduleScope(declare.scope.parent); scope.parent; scope = moduleScope(scope.parent))
                outer.unshift(field(scope.node, "name").text);
            declare.alias((t) => t.module(path ?? ["self", ...outer, field(node, "name").text, "self"].join("::")));
        },
        impl_item(node, declare) {
            const { scope } = declare,
                type = field(node, "type"),
                trait = field(node, "trait"),
                self = (t) => t.of(type);
            const target = /\bDeref(?:Mut)?$/.test(trait?.text)
                ? (named(field(node, "body")).find(
                      (c) => c.type === "type_item" && field(c, "name")?.text === "Target",
                  ) ?? child(field(node, "body"), "type_item"))
                : null;
            scope.self = (t) => t.type(type);
            declareSelf(scope);
            declare.reopen(nameIn(type));
            if (trait) declare.label(nameIn(trait));
            if (trait) declare.implement(trait, self, (t) => t.of(trait));
            if (target) declare.implement(target, self, (t) => t.of(field(target, "type")), null);
            const parameters = named(field(node, "type_parameters"));
            typeArguments(type).forEach((argument, i) => {
                const parameter = parameters.find((one) => field(one, "name")?.text === argument.text);
                if (parameter)
                    scope.bind(argument.text, {
                        start: 0,
                        scope,
                        isTypeParameter: true,
                        value: (t) => t.param(i, boundOf(parameter, t)),
                    });
            });
        },
        trait_item(node, declare) {
            declareSelf(declare.scope);
            for (const bound of named(field(node, "bounds")))
                if (bound.type !== "lifetime") declare.parent(bound, (t) => t.of(bound));
            const where = node.namedChildren.find((c) => c.type === "where_clause");
            for (const pred of named(where)) {
                if (field(pred, "left")?.text !== "Self") continue;
                for (const bound of named(field(pred, "bounds")))
                    if (bound.type !== "lifetime") declare.parent(bound, (t) => t.of(bound));
            }
        },
        function_item(node, declare) {
            const type = node.parent.parent?.type === "impl_item" ? field(node.parent.parent, "type") : null;
            if (type) {
                const isBoxedDyn =
                    type.type === "generic_type" &&
                    WRAPPERS.test(field(type, "type")?.text ?? "") &&
                    typeArguments(type)[0]?.type === "dynamic_type";
                declare.home((t) =>
                    isBoxedDyn ? t.otherwise(t.of(type), t.literal(`Box<${typeArguments(type)[0].text}>`)) : t.of(type),
                );
            }
            const deriveMatch = /#\[\s*(?:proc_macro::)?proc_macro_derive\s*\(\s*([A-Za-z_]\w*)/.exec(
                attributesOf(node),
            );
            if (deriveMatch) {
                const suffix = declare.suffixOf(node);
                if (suffix !== undefined) {
                    const modScope = moduleScope(declare.scope.parent ?? declare.scope);
                    modScope.bind(deriveMatch[1], {
                        start: 0,
                        scope: modScope,
                        isAlias: true,
                        value: (t) => t.def(suffix),
                    });
                }
            }
        },
        type_parameter(node, declare) {
            const isKnown = declare.scope.names.get(field(node, "name").text)?.some((b) => b.isTypeParameter);
            if (isKnown) declare.label(field(node, "name"));
            else declare.typeParameter(field(node, "name"), (t) => boundOf(node, t));
        },
        const_parameter: (node, declare) => declare.typeParameter(field(node, "name")),
        parameter(node, declare) {
            const pattern = field(node, "pattern"),
                type = field(node, "type");
            if (/^(?:closure_)?parameters$/.test(node.parent.type) && pattern.text !== "self")
                declare.parameter(null, (t) => t.type(type));
            bind(pattern, (t) => t.type(type), declare, { isTyped: true });
        },
        closure_parameters(node, declare) {
            node.namedChildren.forEach((pattern, i) => {
                if (pattern.type !== "parameter")
                    bind(pattern, (t) => closureParameter(node.parent, i, t), declare, { isTyped: true });
            });
        },
        let_declaration(node, declare) {
            const type = field(node, "type"),
                value = field(node, "value"),
                pattern = field(node, "pattern");
            bind(pattern, (t) => (type ? t.type(type) : t.of(value)), declare, {
                isTyped: Boolean(type),
                after: node,
            });
            if (!type && value?.type === "call_expression" && MAKES_MAP.test(field(value, "function")?.text ?? "")) {
                const ident = pattern?.type === "mut_pattern" ? pattern.namedChildren.at(-1) : pattern;
                if (ident?.type === "identifier") {
                    const bound = declare.scopeOf(ident.text).names.get(ident.text)?.at(-1);
                    if (bound) bound._isRustMap = true;
                }
            }
        },
        let_condition: (node, declare) =>
            bind(field(node, "pattern"), (t) => t.of(field(node, "value")), declare, { after: node }),
        for_expression: (node, declare) =>
            bind(field(node, "pattern"), (t) => t.item(t.of(field(node, "value")), "pair"), declare, {
                after: field(node, "value"),
            }),
        match_arm: (node, declare) =>
            bind(field(node, "pattern"), (t) => t.of(field(node.parent.parent, "value")), declare),
        assignment_expression(node, declare) {
            const left = field(node, "left");
            if (left.type === "identifier") declare.assign(left, (t) => t.of(field(node, "right")), { after: node });
        },
        field_declaration(node, declare) {
            if (node.parent.parent.type !== "enum_variant")
                declare.field(fieldName(field(node, "name")), (t) => t.type(field(node, "type")));
        },
        struct_item(node, declare) {
            const body = field(node, "body"),
                { scope } = declare;
            if (body?.type !== "ordered_field_declaration_list") return;
            const types = body.childrenForFieldName("type");
            types.forEach((type, i) => declare.field(String(i), (t) => t.type(type)));
            declare.signature(scope, (t) =>
                t.function(
                    types.map((type) => t.of(type)),
                    t.self(scope),
                ),
            );
        },
        enum_variant: declareVariant,
        associated_type: (node, declare) =>
            declare.field(field(node, "name").text, (t) => t.instance(boundOf(node, t))),
        type_binding: (node, declare) => declare.label(field(node, "name")), // `Item` in `Iterator<Item = User>`.
        type_item(node, declare) {
            const implNode = node.parent?.parent?.type === "impl_item" ? node.parent.parent : null;
            const implType = implNode ? field(implNode, "type") : null;
            if (implType && !isBlanketImplType(implNode, implType)) declare.home((t) => t.of(implType));
            declare.alias((t) => t.of(field(node, "type")));
        },
        ...always("const_item static_item", (node, declare) => {
            const implType = node.parent?.parent?.type === "impl_item" ? field(node.parent.parent, "type") : null;
            if (implType) declare.homeOf(node, (t) => t.of(implType));
            declare.variable(field(node, "name"), (t) => t.type(field(node, "type")), { isTyped: true });
        }),
    },

    terms: {
        ...always(
            "function_item function_signature_item closure_expression struct_item enum_item trait_item",
            (node, t) => t.definition(node),
        ),
        ...always(
            "reference_type pointer_type dynamic_type abstract_type removed_trait_bound higher_ranked_trait_bound bracketed_type",
            inner,
        ),
        qualified_type: (node, t) => t.first([t.of(field(node, "type")), t.of(field(node, "alias"))]),
        ...always(
            "parenthesized_expression await_expression reference_expression unary_expression unsafe_block async_block else_clause",
            inner,
        ),
        ...always(
            "char_literal boolean_literal integer_literal float_literal binary_expression range_expression macro_invocation",
            literal,
        ),
        ...always("unit_type unit_expression never_type", literal),
        ...always("string_literal raw_string_literal", (node, t) => t.literal(/^b/.test(node.text) ? "[]" : "str")),
        ...always("array_type array_expression", (node, t) =>
            t.with(t.literal("[]"), node.namedChildren[0] ? [inner(node, t)] : []),
        ),
        ...always("tuple_type tuple_expression", (node, t) => {
            const isGrouped = node.namedChildren.length === 1 && /[^,\s]\s*\)$/.test(node.text);
            return isGrouped ? inner(node, t) : t.tuple(node.namedChildren.map((part) => t.of(part)));
        }),
        primitive_type: (node, t) => t.literal(node.text),
        crate: (_node, t) => t.module("crate"),
        super: (node, t) => outerModule(node.scope, t, 1),
        self: (node, t) =>
            node.parent.type === "field_expression" || node.fieldName !== "path"
                ? t.self(node.scope)
                : outerModule(node.scope, t),
        field_expression: (node, t) =>
            t.get(
                t.of(field(node, "value")),
                t.callOf(node) ? field(node, "field").text : fieldName(field(node, "field")),
            ),
        scoped_identifier: (node, t) =>
            /^(?:super::)*super$/.test(node.text)
                ? outerModule(node.scope, t, node.text.split("::").length)
                : within(field(node, "path"), field(node, "name").text, t),
        scoped_type_identifier: (node, t) => within(field(node, "path"), field(node, "name").text, t),
        ...always("generic_type generic_type_with_turbofish", (node, t) => {
            const type = field(node, "type");
            const args = typeArguments(node).map((one) =>
                one.type === "integer_literal" ? t.literal(one.text) : t.of(one),
            );
            if (WRAPPERS.test(type.text)) return args[0];
            // The last argument is what a holder gives, so the error of a `Result` comes first.
            return t.with(t.of(type), args, /Result$/.test(type.text));
        }),
        /** `parse::<User>()` gives something with a user, and `collect::<Vec<_>>()` the same elements as before. */
        generic_function(node, t) {
            const called = t.of(field(node, "function"));
            return /\bcollect::/.test(node.text)
                ? called
                : t.with(
                      called,
                      typeArguments(node).map((type) => t.of(type)),
                  );
        },
        type_binding: (node, t) => t.of(field(node, "type")),
        bounded_type: (node, t) => t.any(node.namedChildren.map((type) => t.of(type))),
        function_type: (node, t) =>
            t.function(
                named(field(node, "parameters")).map((type) => t.of(type)),
                t.type(field(node, "return_type")),
            ),
        type_cast_expression: (node, t) => t.type(field(node, "type")),
        try_expression: (node, t) => t.item(inner(node, t)),
        index_expression: (node, t) =>
            node.namedChildren[1]?.type === "range_expression" ? inner(node, t) : t.item(inner(node, t)),
        struct_expression(node, t) {
            const name = field(node, "name"),
                path = field(name, "path");
            return t.type(path && isUpper(path.text.split("::").at(-1)) ? path : name);
        },
        call_expression(node, t) {
            const called = field(node, "function"),
                args = named(field(node, "arguments"));
            if (args.length && MAKES_WRAPPER.test(called.text)) return t.of(args[0]);
            if (args.length && MAKES_LAZY.test(called.text)) return t.call(t.of(args[0]), 0);
            if (called.type === "field_expression" && field(called, "field").text === "enumerate")
                return t.with(t.literal(), [t.tuple([t.literal(), t.item(t.of(field(called, "value")))])]);
            const holderMatch = args.length ? MAKES_HOLDER.exec(called.text) : null;
            if (holderMatch) return t.with(t.literal(holderMatch[1]), [t.of(args[0])]);
            const result = mapped(
                t.call(t.calledWith(t.of(called), node), args.length),
                field(called, "field")?.text,
                args[0],
                t,
            );
            const of = KEEPS_TYPE.test(called.text) && (field(called, "value") ?? field(called, "path"));
            return of ? t.otherwise(result, t.type(of)) : result;
        },
        block,
        if_expression: (node, t) => t.any([t.of(field(node, "consequence")), t.of(field(node, "alternative"))]),
        match_expression: (node, t) => t.any(named(field(node, "body")).map((arm) => t.of(field(arm, "value")))),
    },
};

function isBlanketImplType(implNode, implType) {
    const params = new Set(
        named(field(implNode, "type_parameters"))
            .map((p) => field(p, "name")?.text)
            .filter(Boolean),
    );
    if (!params.size) return false;
    let cur = implType;
    while (cur) {
        if (cur.type === "reference_type" || cur.type === "pointer_type") {
            cur = field(cur, "type");
            continue;
        }
        if (cur.type === "generic_type" && WRAPPERS.test(field(cur, "type")?.text ?? "")) {
            cur = typeArguments(cur)[0];
            continue;
        }
        break;
    }
    return Boolean(cur && params.has(cur.text));
}

function declareSelf(scope) {
    scope.bind("Self", { start: 0, scope, isTypeParameter: true, value: (t) => t.self(scope) });
}

/** The attributes above an item, one per line. */
function attributesOf(node) {
    const above = node.previousNamedSibling;
    return above?.type === "attribute_item" ? `${above.text}\n${attributesOf(above)}` : "";
}

/** The file in `#[path = "file.rs"]` above a module. */
export function modulePath(node) {
    const [, path] = /^#\[\s*path\s*=\s*"([^"]+)"/m.exec(attributesOf(node)) ?? [];
    return path && !path.startsWith(".") ? `./${path}` : (path ?? null);
}
