/**
 * High-precision Rust semantic drift detectors (D7, D8a):
 * - D7: `#[derive(...)]` / `#[cfg_attr(..., derive(...))]` trait removal OR undeclared derive crate absent from
 *   package `Cargo.toml`, flagging derived container structs, trait-bounded calls (`.clone()`, `serde_json::to_*`,
 *   `{:?}`, `Default::default()`, `==`), and explicit `S::trait_method` calls.
 * - D8a: Crate-local `Result<T>` -> qualified `other::Result<T>` error-type mismatch at `Err` / `?` callers.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { field, named } from "../../graph/types/nodes.js";
import { tryFsCall } from "../../util/fs.js";
import { escapeRegExp } from "../../util/spans.js";
import { cargoFeaturesFor, leadingAttributes, rustConcreteTypeHasTrait } from "../rust-cfg.js";
import { returnTypeOf, typeOfArg } from "../type-fit.js";

const lineOf = (node) => node.startPosition.row + 1;

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

const RUST_BUILTIN_CRATES = new Set(["std", "core", "alloc", "crate", "self", "super"]);
const RUST_DERIVE_SUPERTRAITS = {
    Copy: ["Clone"],
    Eq: ["PartialEq"],
    Ord: ["PartialOrd", "Eq", "PartialEq"],
    PartialOrd: ["PartialEq"],
};

const CARGO_DEPS_CACHE = new Map();
const MAX_CARGO_DEPS_CACHE = 64;
const TARGET_DEP_PREFIX = "(?:target\\.(?:'[^']*'|\"[^\"]*\"|[^.\\]]+)\\.)?(?:dev-|build-)?dependencies";
const DEP_SECTION_RE = new RegExp(`^\\[${TARGET_DEP_PREFIX}\\]$`);
const SUB_DEP_SECTION_RE = new RegExp(`^\\[${TARGET_DEP_PREFIX}\\.["']?([A-Za-z0-9_-]+)["']?\\]$`);

/** Parses declared crate dependency names (normalized `_`) from a package `Cargo.toml`. */
function parseCargoDeclaredDeps(tomlText) {
    const deps = new Set();
    let section = "";
    for (const raw of tomlText.split(/\r?\n/)) {
        const line = raw.replace(/#.*$/, "").trim();
        if (!line) continue;
        if (line.startsWith("[")) {
            section = line.replace(/\s+/g, "");
            const subDep = SUB_DEP_SECTION_RE.exec(section);
            if (subDep) deps.add(subDep[1].replace(/-/g, "_"));
            continue;
        }
        if (DEP_SECTION_RE.test(section)) {
            const m = /^["']?([A-Za-z0-9_-]+)["']?\s*(?:\.[A-Za-z0-9_.-]+)?\s*=/.exec(line);
            if (m) deps.add(m[1].replace(/-/g, "_"));
            const pkgM = /\bpackage\s*=\s*["']([^"']+)["']/.exec(line);
            if (pkgM) deps.add(pkgM[1].replace(/-/g, "_"));
        } else if (SUB_DEP_SECTION_RE.test(section)) {
            const pkgM = /^package\s*=\s*["']([^"']+)["']/.exec(line);
            if (pkgM) deps.add(pkgM[1].replace(/-/g, "_"));
        } else if (section === "[features]") {
            for (const dm of line.matchAll(/"dep:([A-Za-z0-9_-]+)"/g)) deps.add(dm[1].replace(/-/g, "_"));
        }
    }
    return deps;
}

/** Finds nearest package `Cargo.toml` for `relPath` and returns its declared crate dependency names, or null. */
function packageCargoDepsFor(root, relPath) {
    if (!root || !relPath) return null;
    let dir = posix.dirname(relPath);
    while (true) {
        const cargoPath = dir === "." ? join(root, "Cargo.toml") : join(root, dir, "Cargo.toml");
        if (existsSync(cargoPath)) {
            const st = tryFsCall(null, () => statSync(cargoPath));
            const key = `${cargoPath}::${st ? `${st.mtimeMs}:${st.size}` : "0"}`;
            if (CARGO_DEPS_CACHE.has(key)) {
                const hit = CARGO_DEPS_CACHE.get(key);
                CARGO_DEPS_CACHE.delete(key);
                CARGO_DEPS_CACHE.set(key, hit);
                return hit;
            }
            const text = tryFsCall(null, () => readFileSync(cargoPath, "utf8"));
            const parsed = text ? parseCargoDeclaredDeps(text) : null;
            if (CARGO_DEPS_CACHE.size >= MAX_CARGO_DEPS_CACHE) {
                const oldest = CARGO_DEPS_CACHE.keys().next().value;
                if (oldest !== undefined) CARGO_DEPS_CACHE.delete(oldest);
            }
            CARGO_DEPS_CACHE.set(key, parsed);
            return parsed;
        }
        if (dir === "." || dir === "/" || !dir) return null;
        dir = posix.dirname(dir);
    }
}

/** Recursively expands a Rust `use_tree` body (`{ base64, serde::{Serialize, Serializer} }`) into `Map<localName, rootCrate>`. */
function expandRustUseTree(prefix, body, out) {
    let depth = 0,
        cur = "";
    const parts = [];
    for (const ch of body) {
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
        else if (ch === "," && depth === 0) {
            if (cur.trim()) parts.push(cur.trim());
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) parts.push(cur.trim());
    for (const part of parts) {
        const braceIdx = part.indexOf("{");
        if (braceIdx >= 0 && part.endsWith("}")) {
            const head = part
                .slice(0, braceIdx)
                .replace(/::\s*$/, "")
                .trim();
            const nextPrefix = head ? (prefix ? `${prefix}::${head}` : head) : prefix;
            expandRustUseTree(nextPrefix, part.slice(braceIdx + 1, -1), out);
            continue;
        }
        const asM = /^([\w:]+)\s+as\s+([A-Za-z_]\w*)$/.exec(part);
        const full = asM ? (prefix ? `${prefix}::${asM[1]}` : asM[1]) : prefix ? `${prefix}::${part}` : part;
        const local = asM ? asM[2] : full.split("::").at(-1);
        const rootCrate = full.replace(/^::/, "").split("::")[0];
        if (local && local !== "*" && local !== "self" && rootCrate) out.set(local, rootCrate);
    }
}

/** Collects top-level `use ...;` root crate map `Map<localName, rootCrate>` from a Rust AST (skipping function-local uses). */
function rustFileUseCrateMap(root, source = "") {
    const out = new Map();
    if (root) {
        for (const stmt of root.namedChildren) {
            if (stmt.type !== "use_declaration") continue;
            const clean = stmt.text
                .replace(/\/\/[^\n]*/g, "")
                .replace(/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+/, "")
                .replace(/;\s*$/, "")
                .trim();
            if (clean) expandRustUseTree("", clean, out);
        }
        return out;
    }
    if (!source) return out;
    const clean = source.replace(/\/\/[^\n]*/g, "");
    for (const m of clean.matchAll(/^(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([\s\S]*?);/gm)) {
        expandRustUseTree("", m[1].trim(), out);
    }
    return out;
}

/** Extracts derived trait entries `Map<traitName, { crateRoot, cfgFeatures }>` from Rust attribute text. */
function parseRustDeriveEntries(attrText, useCrates) {
    const out = new Map();
    if (!attrText) return out;
    const record = (rawList, cfgFeatures) => {
        for (const raw of rawList.split(",")) {
            const cleaned = raw.trim().replace(/^::/, "");
            if (!cleaned) continue;
            const segs = cleaned.split("::").filter(Boolean);
            const traitName = segs.at(-1);
            if (!traitName) continue;
            const crateRoot = segs.length > 1 ? segs[0] : (useCrates.get(traitName) ?? null);
            out.set(traitName, { crateRoot, cfgFeatures });
            for (const sup of RUST_DERIVE_SUPERTRAITS[traitName] ?? []) {
                if (!out.has(sup)) out.set(sup, { crateRoot, cfgFeatures });
            }
        }
    };
    for (const m of attrText.matchAll(/#\[\s*derive\s*\(([^)]+)\)\s*\]/g)) record(m[1], []);
    for (const m of attrText.matchAll(/#\[\s*cfg_attr\s*\(([^,]+),\s*derive\s*\(([^)]+)\)\s*\)\s*\]/g)) {
        const feats = [...m[1].matchAll(/\bfeature\s*=\s*"([^"]+)"/g)].map((h) => h[1]);
        record(m[2], feats);
    }
    return out;
}

/** Collects `Map<structOrEnumName, Map<traitName, { crateRoot, cfgFeatures }>>` for Rust structs/enums in `root`. */
function collectRustDerivedTraits(root, text) {
    const out = new Map();
    if (!root || !text) return out;
    const lines = text.split("\n");
    const useCrates = rustFileUseCrateMap(root, text);
    for (const item of within(root, /^(?:struct_item|enum_item)$/)) {
        const name = field(item, "name")?.text;
        if (!name) continue;
        const attrs = leadingAttributes(lines, lineOf(item));
        const derives = parseRustDeriveEntries(attrs, useCrates);
        if (derives.size) out.set(name, derives);
    }
    return out;
}

/**
 * D7 Detect: finds Rust `struct` / `enum` items that lost a `#[derive(T)]` trait (explicitly removed OR
 * switched to an undeclared derive crate absent from the package's `Cargo.toml`).
 * Returns `Map<typeName, Map<traitName, { reason }>>`.
 */
export function lostRustDerivedTraits(beforeRoot, afterRoot, beforeText, afterText, path, after, typeCtx) {
    const out = new Map();
    if (!beforeRoot || !afterRoot) return out;
    const oldMap = collectRustDerivedTraits(beforeRoot, beforeText);
    const newMap = collectRustDerivedTraits(afterRoot, afterText);
    const rootDir = after?.options?.root;
    const declaredCrates = packageCargoDepsFor(rootDir, path);
    const featInfo = cargoFeaturesFor(rootDir, path);
    const blanket = typeCtx?.rustBlanketTraits?.() ?? new Set();

    for (const [typeName, oldDerives] of oldMap) {
        const afterNodes = (after?.linker?.repository?.named(typeName) ?? []).filter(
            (n) => n.path === path && (n.kind === "struct" || n.kind === "enum"),
        );
        if (!afterNodes.length) continue;
        const newDerives = newMap.get(typeName) ?? new Map();
        const lost = new Map();
        for (const [traitName, prev] of oldDerives) {
            if (prev.cfgFeatures.length && featInfo && prev.cfgFeatures.some((f) => !featInfo.defaults.has(f)))
                continue;
            const now = newDerives.get(traitName);
            if (!now) {
                if (!rustConcreteTypeHasTrait(afterNodes[0], traitName, after, blanket)) {
                    lost.set(traitName, { reason: `no longer derives \`${traitName}\`` });
                }
                continue;
            }
            if (
                now.crateRoot &&
                now.crateRoot !== prev.crateRoot &&
                !RUST_BUILTIN_CRATES.has(now.crateRoot) &&
                declaredCrates &&
                !declaredCrates.has(now.crateRoot)
            ) {
                lost.set(traitName, {
                    reason: `\`${traitName}\` derive uses undeclared crate \`${now.crateRoot}\``,
                });
            }
        }
        if (lost.size) out.set(typeName, lost);
    }
    return out;
}

const SERDE_SER_CALL_RE =
    /(?:^|::)(?:to_writer|to_writer_pretty|to_string|to_string_pretty|to_vec|to_vec_pretty|serialize|serialize_pretty)$/;
const SERDE_DE_CALL_RE = /(?:^|::)(?:from_str|from_slice|from_reader|deserialize)$/;

/** True when a Rust field type text mentions `typeName` outside `PhantomData<...>`. */
function fieldTypeUsesStruct(typeText, typeName) {
    if (!typeText || typeText.includes("PhantomData")) return false;
    return new RegExp(`(?<!\\w)${escapeRegExp(typeName)}(?!\\w)`).test(typeText);
}

/** Checks derived container structs/enums in `userTree` whose fields contain a type that lost a derived trait. */
function checkDerivedContainerStructs(userTree, userText, lostMap, found) {
    const lines = userText.split("\n");
    const useCrates = rustFileUseCrateMap(userTree, userText);
    for (const item of within(userTree, /^(?:struct_item|enum_item)$/)) {
        const attrs = leadingAttributes(lines, lineOf(item));
        const derives = parseRustDeriveEntries(attrs, useCrates);
        if (!derives.size) continue;
        const body = field(item, "body");
        if (!body) continue;
        for (const f of within(body, /^(?:field_declaration|ordered_field_declaration_list)$/)) {
            const fAttrs = leadingAttributes(lines, lineOf(f));
            const fText = f.type === "field_declaration" ? (field(f, "type")?.text ?? "") : f.text;
            for (const [typeName, lostTraits] of lostMap) {
                if (!fieldTypeUsesStruct(fText, typeName)) continue;
                for (const [traitName, detail] of lostTraits) {
                    if (!derives.has(traitName)) continue;
                    if (
                        (traitName === "Serialize" || traitName === "Deserialize") &&
                        /#\[\s*serde\s*\([^)]*\bskip\b/.test(fAttrs)
                    )
                        continue;
                    found.push({
                        line: lineOf(item),
                        name: typeName,
                        symbol: typeName,
                        reason: detail.reason,
                    });
                    break;
                }
            }
        }
    }
}

/** Resolves an argument's Rust nominal type name (stripping `&`/`&mut`/generics), or null. */
function rustExprNominalName(expr, siteNode, userTree, callCtx) {
    const cls = typeOfArg(expr, siteNode, "rs", userTree, callCtx);
    if (cls?.kind === "nominal" && cls.name) return cls.name;
    return null;
}

/** Checks one Rust `call_expression` for lost Clone/Default/Debug/Serialize/Deserialize derives. */
function checkOneLostDeriveCall(call, userTree, lostMap, callCtx, found) {
    const fn = field(call, "function");
    const args = named(field(call, "arguments"));
    if (!fn) return;
    if (fn.type === "field_expression" && field(fn, "field")?.text === "clone" && args.length === 0) {
        const nm = rustExprNominalName(field(fn, "value"), call, userTree, callCtx);
        const hit = nm && lostMap.get(nm)?.get("Clone");
        if (hit) found.push({ line: lineOf(call), name: nm, symbol: nm, reason: hit.reason });
        return;
    }
    if (fn.type === "scoped_identifier") {
        const pathSeg = field(fn, "path")?.text?.split("::").at(-1);
        const mName = field(fn, "name")?.text;
        const traitForMethod =
            mName === "default" ? "Default" : mName === "clone" ? "Clone" : mName === "fmt" ? "Debug" : null;
        const hit = pathSeg && traitForMethod && lostMap.get(pathSeg)?.get(traitForMethod);
        if (hit) {
            found.push({ line: lineOf(call), name: pathSeg, symbol: pathSeg, reason: hit.reason });
            return;
        }
    }
    const fnText = fn.type === "generic_function" ? (field(fn, "function")?.text ?? "") : fn.text;
    if (SERDE_SER_CALL_RE.test(fnText)) {
        for (const arg of args) {
            const nm = rustExprNominalName(arg, call, userTree, callCtx);
            const hit = nm && lostMap.get(nm)?.get("Serialize");
            if (hit) {
                found.push({ line: lineOf(call), name: nm, symbol: nm, reason: hit.reason });
                return;
            }
        }
    } else if (SERDE_DE_CALL_RE.test(fnText) && fn.type === "generic_function") {
        const ta = field(fn, "type_arguments")?.text ?? "";
        for (const [typeName, lostTraits] of lostMap) {
            const hit = lostTraits.get("Deserialize");
            if (hit && new RegExp(`(?<!\\w)${escapeRegExp(typeName)}(?!\\w)`).test(ta)) {
                found.push({ line: lineOf(call), name: typeName, symbol: typeName, reason: hit.reason });
            }
        }
    }
}

/** Checks `==`/`!=` comparisons and `{:?}`/`dbg!`/`assert_eq!` macros for lost PartialEq/Debug derives. */
function checkLostDeriveOpsAndMacros(userTree, lostMap, callCtx, found) {
    for (const bin of within(userTree, /^binary_expression$/)) {
        const op = field(bin, "operator")?.text;
        if (op !== "==" && op !== "!=") continue;
        for (const side of [field(bin, "left"), field(bin, "right")]) {
            const nm = side && rustExprNominalName(side, bin, userTree, callCtx);
            const hit = nm && lostMap.get(nm)?.get("PartialEq");
            if (hit) {
                found.push({ line: lineOf(bin), name: nm, symbol: nm, reason: hit.reason });
                break;
            }
        }
    }
    for (const mac of within(userTree, /^macro_invocation$/)) {
        const mName = field(mac, "macro")?.text ?? "";
        const body = mac.namedChildren.find((c) => c.type === "token_tree");
        if (!body) continue;
        const needsDebug =
            mName === "dbg" ||
            mName === "assert_eq" ||
            mName === "assert_ne" ||
            (/^(?:format|print|println|eprint|eprintln|write|writeln)$/.test(mName) && /\{:#?\?\}/.test(body.text));
        const needsEq = mName === "assert_eq" || mName === "assert_ne";
        if (!needsDebug && !needsEq) continue;
        for (const id of within(body, /^identifier$/)) {
            const nm = rustExprNominalName(id, mac, userTree, callCtx);
            const traits = nm && lostMap.get(nm);
            const hit = traits && ((needsDebug && traits.get("Debug")) || (needsEq && traits.get("PartialEq")));
            if (hit) {
                found.push({ line: lineOf(mac), name: nm, symbol: nm, reason: hit.reason });
                break;
            }
        }
    }
}

/** Checks trait-bounded calls (`.clone()`, `serde_json::to_*`, `Default::default()`, `{:?}`, `==`) for lost derives. */
function checkLostDeriveCallSites(userTree, lostMap, callCtx, found) {
    for (const call of within(userTree, /^call_expression$/))
        checkOneLostDeriveCall(call, userTree, lostMap, callCtx, found);
    checkLostDeriveOpsAndMacros(userTree, lostMap, callCtx, found);
}

/** D7 Check: checks derived container structs and trait-bounded calls in `userTree` against lost derives. */
export function checkRustLostDeriveUses(userTree, userText, lostMap, callCtx) {
    if (!lostMap?.size || !userTree) return [];
    const found = [];
    checkDerivedContainerStructs(userTree, userText, lostMap, found);
    checkLostDeriveCallSites(userTree, lostMap, callCtx, found);
    return found;
}

// ---------------------------------------------------------------------------
// D8a: Rust crate-local `Result<T>` -> qualified `other::Result<T>` error-type mismatch
// ---------------------------------------------------------------------------

/** Extracts the Result qualifier (`"Result"` vs `"anyhow::Result"` vs `"io::Result"`) from a 1-arg Result type node, or null. */
function rustSingleArgResultQualifier(typeNode) {
    if (!typeNode) return null;
    const raw = typeNode.text.replace(/\s+/g, " ").trim();
    const m = /^((?:[A-Za-z_]\w*::)*Result)\s*<([\s\S]+)>$/.exec(raw);
    if (!m) return null;
    // Ensure it is a 1-arg Result alias (no top-level comma separating Ok and Err).
    let depth = 0;
    for (const ch of m[2]) {
        if (ch === "<" || ch === "(" || ch === "[") depth++;
        else if (ch === ">" || ch === ")" || ch === "]") depth--;
        else if (ch === "," && depth === 0) return null;
    }
    return m[1];
}

/** Finds enclosing function's 1-arg Result qualifier around `node`, or null. */
function enclosingRustResultQualifier(node) {
    for (let at = node?.parent; at; at = at.parent) {
        if (at.type === "function_item") {
            return rustSingleArgResultQualifier(returnTypeOf(at, "a.rs"));
        }
    }
    return null;
}

/** Collects `Map<fnOrMethodSuffix, { oldQual, newQual }>` for Rust fns whose 1-arg `Result<T>` alias changed crate qualifier. */
export function rustResultAliasChanges(beforeRoot, afterRoot, beforeText, afterText) {
    const out = new Map();
    if (!beforeRoot || !afterRoot) return out;
    const oldUses = rustFileUseCrateMap(beforeRoot, beforeText);
    const newUses = rustFileUseCrateMap(afterRoot, afterText);
    const resolveQual = (qual, uses) => {
        if (qual.includes("::")) return qual;
        const root = uses.get(qual);
        return root ? `${root}::${qual}` : qual;
    };
    const collect = (root) => {
        const map = new Map();
        for (const fn of within(root, /^function_item$/)) {
            const nm = field(fn, "name")?.text;
            const qual = nm && rustSingleArgResultQualifier(returnTypeOf(fn, "a.rs"));
            if (!qual) continue;
            let owner = "";
            for (let at = fn.parent; at; at = at.parent) {
                if (at.type === "impl_item") {
                    owner = field(at, "type")?.text?.replace(/<.*$/, "").split("::").at(-1) ?? "";
                    break;
                }
            }
            map.set(owner ? `${owner}.${nm}` : nm, qual);
        }
        return map;
    };
    const oldM = collect(beforeRoot);
    const newM = collect(afterRoot);
    for (const [suf, newQual] of newM) {
        const oldQual = oldM.get(suf);
        if (!oldQual) continue;
        const rOld = resolveQual(oldQual, oldUses);
        const rNew = resolveQual(newQual, newUses);
        if (rOld === rNew) continue;
        // Only trigger when switching between distinct Result aliases (e.g. `crate::Result` -> `anyhow::Result`).
        out.set(suf, { oldQual, newQual, resolvedOld: rOld, resolvedNew: rNew });
    }
    return out;
}

/** True when `node` matches `Err(varName)` inside a `match` arm or `if let` and assigns/returns `varName`. */
function isErrBranchIncompatible(callNode, userTree, change, userText) {
    let at = callNode;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const p = at.parent;
    if (!p) return false;
    const encQual = enclosingRustResultQualifier(at);
    const userUses = rustFileUseCrateMap(userTree, userText);
    const encResolved =
        encQual && !encQual.includes("::") && userUses.get(encQual) ? `${userUses.get(encQual)}::${encQual}` : encQual;
    const encMatchesOld = Boolean(encQual && (encQual === change.oldQual || encResolved === change.resolvedOld));
    if (!encMatchesOld) return false;
    // Case 1: `call()?` inside a function returning the old `Result<...>` alias.
    if (p.type === "try_expression") {
        // `anyhow::Result` / `eyre::Result` / non-matching error types fail `?` into crate `Result<T>` (or concrete Error).
        if (
            /^(?:anyhow|eyre|color_eyre)::/i.test(change.resolvedNew) ||
            !/^(?:std::io|io)::/i.test(change.resolvedNew)
        ) {
            return true;
        }
    }
    // Case 2: `match call() { ..., Err(err) => ... }` where `err` is directly stored/returned as the enclosing `Result` error.
    if (p.type === "match_expression" && field(p, "value")?.id === at.id) {
        const body = field(p, "body");
        for (const arm of named(body)) {
            if (arm.type !== "match_arm") continue;
            const patText = field(arm, "pattern")?.text ?? "";
            const errM = /\bErr\s*\(\s*(?:mut\s+)?([A-Za-z_]\w*)\s*\)/.exec(patText);
            if (!errM) continue;
            const errVar = errM[1];
            const armBody = field(arm, "value")?.text ?? "";
            if (
                new RegExp(`\\b(?:Err|Some)\\s*\\(\\s*${escapeRegExp(errVar)}\\s*\\)`).test(armBody) ||
                new RegExp(`=\\s*${escapeRegExp(errVar)}\\b`).test(armBody)
            ) {
                return true;
            }
        }
    }
    return false;
}

/** D8a Check: checks Rust call sites of functions whose 1-arg `Result<T>` alias changed to a different crate's `Result<T>`. */
export function checkRustResultAliasUses(before, path, file, userTree, userText, resChanges) {
    if (!resChanges?.size || !file || !userTree) return [];
    const { evaluator } = before.linker;
    const found = [];
    for (const uses of Object.values(file.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            const line = uses[i];
            const flags = uses[i + 1];
            const term = uses[i + 2];
            if (!(flags & 1)) continue;
            const val = evaluator.evaluate(file, term);
            const node = val?.node;
            if (!node || node.path !== path || before.linker.isGuess(val, file)) continue;
            const suf = node.id.slice(path.length + 1).replace(/~\d+$/, "");
            const change = resChanges.get(suf);
            if (!change) continue;
            for (const call of within(userTree, /^call_expression$/)) {
                if (lineOf(call) !== line) continue;
                if (isErrBranchIncompatible(call, userTree, change, userText)) {
                    found.push({
                        line,
                        name: node.name.split(".").at(-1),
                        symbol: suf,
                        reason: `returns ${change.newQual}, not ${change.oldQual}`,
                    });
                    break;
                }
            }
        }
    }
    return found;
}
