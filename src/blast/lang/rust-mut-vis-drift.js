/**
 * Witness-based Rust mutability & visibility tightening detectors:
 * 1. Mutability tightening:
 *    - Parameter `&T` -> `&mut T` when cross-file callers pass immutable `&expr` or immutable `&T` local/param
 *    - Receiver `&self` (or owned `self`) -> `&mut self` when cross-file callers invoke `.method()` on a non-`mut`
 *      binding, `&T` parameter, or `&self` receiver (never flagging `&mut T` bindings or unknown call returns)
 * 2. Visibility narrowing (`pub` -> `pub(crate)` / `pub(super)` / `pub(in ...)` / private) on functions,
 *    structs, enums, traits, type aliases, consts, statics, and inherent `impl` methods, respecting Cargo
 *    package roots (`Cargo.toml` `[package]`), compilation units (`lib`/`bin`/`tests`/`examples`/`benches`),
 *    and Rust module tree paths.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { field, named } from "../../graph/types/nodes.js";
import { tryFsCall } from "../../util/fs.js";
import { escapeRegExp } from "../../util/spans.js";
import { lastName, suffixOf } from "../project.js";
import { isInCfgTest, rustCfgTestRanges } from "../rust-cfg.js";

const lineOf = (node) => node.startPosition.row + 1;

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

// ---------------------------------------------------------------------------
// Part A: Rust Mutability Tightening (`&T -> &mut T`, `&self/self -> &mut self`)
// ---------------------------------------------------------------------------

/** Classifies a Rust `reference_type` node into `{ isMut, innerNorm }`, or null if not a reference. */
function parseRustRefType(typeNode) {
    if (!typeNode || typeNode.type !== "reference_type") return null;
    const isMut = typeNode.namedChildren.some((c) => c.type === "mutable_specifier");
    const inner = field(typeNode, "type") ?? typeNode.namedChildren.at(-1);
    const innerNorm = inner
        ? inner.text
              .replace(/'\w+\s*/g, "")
              .replace(/\s+/g, " ")
              .trim()
        : "";
    return { isMut, innerNorm, raw: typeNode.text.replace(/\s+/g, " ").trim() };
}

/** Classifies a Rust `self_parameter` node into `"&self" | "&mut self" | "self" | "mut_self" | "other"`. */
function parseRustSelfKind(selfNode) {
    if (!selfNode) return "none";
    const t = selfNode.text
        .replace(/'\w+\s*/g, "")
        .replace(/\s+/g, " ")
        .trim();
    if (t === "&self" || t === "& self") return "&self";
    if (t === "&mut self" || t === "& mut self") return "&mut self";
    if (t === "self") return "self";
    if (t === "mut self") return "mut_self";
    return "other";
}

/** Collects `Map<suffix, { count, selfKind, params }>` for Rust functions and inherent `impl` methods. */
function collectRustFnMutability(root) {
    const out = new Map();
    if (!root) return out;
    const record = (fnNode, owner) => {
        const nm = field(fnNode, "name")?.text;
        const pList = field(fnNode, "parameters");
        if (!nm || !pList) return;
        const key = owner ? `${owner}.${nm}` : nm;
        let selfKind = "none";
        const params = [];
        for (const p of named(pList)) {
            if (p.type === "self_parameter") {
                selfKind = parseRustSelfKind(p);
            } else if (p.type === "parameter") {
                params.push({
                    name: field(p, "pattern")?.text?.replace(/^mut\s+/, "") ?? "",
                    ref: parseRustRefType(field(p, "type")),
                });
            }
        }
        const prev = out.get(key);
        out.set(key, { count: (prev?.count ?? 0) + 1, selfKind, params });
    };
    const visit = (node, owner = "") => {
        if (node.type === "function_item") {
            record(node, owner);
            return;
        }
        if (node.type === "impl_item") {
            if (field(node, "trait")) return;
            const ty = field(node, "type")?.text?.replace(/<.*$/, "").split("::").at(-1) ?? "";
            const body = field(node, "body");
            if (ty && body) for (const c of body.namedChildren) visit(c, ty);
            return;
        }
        if (node === root || node.type === "mod_item" || node.type === "declaration_list") {
            for (const c of node.namedChildren) visit(c, owner);
        }
    };
    visit(root);
    return out;
}

/**
 * Detects Rust functions/methods whose parameter tightened `&T -> &mut T` or whose receiver
 * tightened `&self`/`self` -> `&mut self`. Returns `Map<suffix, { receiverMutated, mutatedParams }>`.
 */
export function rustMutabilityTightenings(beforeRoot, afterRoot) {
    if (!beforeRoot || !afterRoot) return null;
    const oldMap = collectRustFnMutability(beforeRoot);
    const newMap = collectRustFnMutability(afterRoot);
    const out = new Map();
    for (const [key, now] of newMap) {
        const prev = oldMap.get(key);
        if (!prev || prev.count !== 1 || now.count !== 1) continue;
        const receiverMutated =
            now.selfKind === "&mut self" &&
            (prev.selfKind === "&self" || prev.selfKind === "self" || prev.selfKind === "mut_self")
                ? { oldSelf: prev.selfKind === "mut_self" ? "mut self" : prev.selfKind, newSelf: "&mut self" }
                : null;
        const mutatedParams = [];
        const len = Math.min(prev.params.length, now.params.length);
        for (let i = 0; i < len; i++) {
            const op = prev.params[i].ref;
            const np = now.params[i].ref;
            if (op && np && !op.isMut && np.isMut && op.innerNorm && op.innerNorm === np.innerNorm) {
                mutatedParams.push({
                    index: i,
                    name: now.params[i].name,
                    oldRaw: op.raw,
                    newRaw: np.raw,
                });
            }
        }
        if (receiverMutated || mutatedParams.length) {
            out.set(key, { receiverMutated, mutatedParams });
        }
    }
    return out.size ? out : null;
}

/** Extracts declared generic type parameter names in enclosing Rust fn/impl scopes. */
function enclosingRustTypeParams(node) {
    const out = new Set();
    for (let at = node?.parent; at; at = at.parent) {
        if (at.type !== "function_item" && at.type !== "impl_item") continue;
        const tp = field(at, "type_parameters");
        if (!tp) continue;
        for (const m of tp.text.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) out.add(m[1]);
    }
    return out;
}

/** True when a Rust `let_declaration` or `parameter` binds `varName`, returning `{ isMut }` or null. */
function matchRustLetBinding(ownerNode, pat, varName) {
    if (!pat) return null;
    const ownerMut = Boolean(ownerNode?.namedChildren?.some((c) => c.type === "mutable_specifier"));
    if (pat.type === "identifier" && pat.text === varName) return { isMut: ownerMut };
    if (pat.type === "mut_pattern" && pat.namedChildren[0]?.text === varName) return { isMut: true };
    return null;
}

/** Resolves mutability state of a local/parameter identifier `varName` at `siteNode`. */
function rustBindingState(varName, siteNode) {
    const genericParams = enclosingRustTypeParams(siteNode);
    for (let scope = siteNode.parent; scope; scope = scope.parent) {
        if (scope.type === "function_item") {
            for (const p of named(field(scope, "parameters"))) {
                if (p.type !== "parameter") continue;
                const hit = matchRustLetBinding(p, field(p, "pattern"), varName);
                if (!hit) continue;
                const ty = field(p, "type");
                const ref = parseRustRefType(ty);
                if (ref) return { kind: ref.isMut ? "mut_ref" : "imm_ref" };
                const raw = ty?.text?.trim() ?? "";
                if (genericParams.has(raw)) return { kind: "unknown" };
                return { kind: hit.isMut ? "mut_owned" : "imm_owned" };
            }
            return null;
        }
        if (scope.type !== "block") continue;
        const prior = scope.namedChildren.filter((s) => s.startIndex < siteNode.startIndex);
        for (let i = prior.length - 1; i >= 0; i--) {
            const stmt = prior[i];
            if (stmt.type !== "let_declaration") continue;
            const hit = matchRustLetBinding(stmt, field(stmt, "pattern"), varName);
            if (!hit) continue;
            if (hit.isMut) return { kind: "mut_owned" };
            const ty = field(stmt, "type");
            if (ty) {
                const ref = parseRustRefType(ty);
                if (ref) return { kind: ref.isMut ? "mut_ref" : "imm_ref" };
                return genericParams.has(ty.text.trim()) ? { kind: "unknown" } : { kind: "imm_owned" };
            }
            const val = field(stmt, "value");
            if (!val) return { kind: "unknown" };
            if (val.type === "reference_expression") {
                const isMut = val.namedChildren.some((c) => c.type === "mutable_specifier");
                return { kind: isMut ? "mut_ref" : "imm_ref" };
            }
            if (val.type === "struct_expression") return { kind: "imm_owned" };
            if (val.type === "call_expression") {
                const fnText = field(val, "function")?.text ?? "";
                if (/::(?:new|default|from|with_capacity|builder)$/.test(fnText)) return { kind: "imm_owned" };
            }
            return { kind: "unknown" };
        }
    }
    return null;
}

/** True when `arg` is provably an immutable reference (`&expr` or identifier bound to `&T`). */
function isImmutableRefArg(arg, callNode) {
    let cur = arg;
    while (cur?.type === "parenthesized_expression") cur = cur.namedChildren[0];
    if (!cur) return false;
    if (cur.type === "reference_expression") {
        return !cur.namedChildren.some((c) => c.type === "mutable_specifier");
    }
    if (cur.type === "identifier") {
        return rustBindingState(cur.text, callNode)?.kind === "imm_ref";
    }
    return false;
}

/** Enclosing Rust `function_item`'s self receiver kind around `node`. */
function enclosingRustSelfKind(node) {
    for (let at = node?.parent; at; at = at.parent) {
        if (at.type === "function_item") {
            const selfP = named(field(at, "parameters")).find((p) => p.type === "self_parameter");
            return parseRustSelfKind(selfP);
        }
    }
    return "none";
}

/** True when method call receiver `recv` cannot be mutably borrowed for `&mut self`. */
function isImmutableMethodReceiver(recv, callNode) {
    let cur = recv;
    while (cur?.type === "parenthesized_expression") cur = cur.namedChildren[0];
    if (!cur) return false;
    if (cur.type === "self") {
        const sk = enclosingRustSelfKind(callNode);
        return sk === "&self" || sk === "self";
    }
    if (cur.type === "field_expression" && field(cur, "value")?.type === "self") {
        return enclosingRustSelfKind(callNode) === "&self";
    }
    if (cur.type === "identifier") {
        const st = rustBindingState(cur.text, callNode);
        return st?.kind === "imm_ref" || st?.kind === "imm_owned";
    }
    return false;
}

/** Checks one Rust `call_expression` against mutability tightening `info`. */
function checkOneRustMutCall(call, suf, fnName, info) {
    const fnExpr = field(call, "function");
    const args = named(field(call, "arguments"));
    if (info.receiverMutated) {
        if (fnExpr?.type === "field_expression" && field(fnExpr, "field")?.text === fnName) {
            if (isImmutableMethodReceiver(field(fnExpr, "value"), call)) {
                return {
                    line: lineOf(call),
                    name: fnName,
                    symbol: suf,
                    reason: `takes \`&mut self\`, not \`${info.receiverMutated.oldSelf}\``,
                };
            }
        } else if (fnExpr?.type === "scoped_identifier" && args[0] && isImmutableRefArg(args[0], call)) {
            return {
                line: lineOf(call),
                name: fnName,
                symbol: suf,
                reason: `takes \`&mut self\`, not \`${info.receiverMutated.oldSelf}\``,
            };
        }
    }
    const argOffset = fnExpr?.type === "scoped_identifier" && info.receiverMutated ? 1 : 0;
    for (const mp of info.mutatedParams) {
        const arg = args[mp.index + argOffset];
        if (arg && isImmutableRefArg(arg, call)) {
            const label = mp.name ? ` for \`${mp.name}\`` : ` for parameter ${mp.index + 1}`;
            return {
                line: lineOf(call),
                name: fnName,
                symbol: suf,
                reason: `takes ${mp.newRaw}${label}, not ${mp.oldRaw}`,
            };
        }
    }
    return null;
}

/** Checks cross-file Rust call sites in `userTree` against `mutChanges`. */
export function checkRustMutabilityUses(before, path, file, userTree, mutChanges) {
    if (!mutChanges?.size || !file || !userTree) return [];
    const { evaluator } = before.linker;
    const found = [];
    const seen = new Set();
    for (const uses of Object.values(file.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            const [line, flags, term] = [uses[i], uses[i + 1], uses[i + 2]];
            if (!(flags & 1)) continue;
            const val = evaluator.evaluate(file, term);
            const node = val?.node;
            if (!node || node.path !== path || before.linker.isGuess(val, file)) continue;
            const suf = suffixOf(node.id);
            const info = mutChanges.get(suf);
            if (!info) continue;
            const fnName = lastName(suf);
            const dedupe = `${line} ${fnName}`;
            if (seen.has(dedupe)) continue;
            for (const call of within(userTree, /^call_expression$/)) {
                if (lineOf(call) !== line) continue;
                const hit = checkOneRustMutCall(call, suf, fnName, info);
                if (hit) {
                    seen.add(dedupe);
                    found.push(hit);
                    break;
                }
            }
        }
    }
    return found;
}

// ---------------------------------------------------------------------------
// Part B: Rust Visibility Tightening (Cargo.toml package roots + module tree)
// ---------------------------------------------------------------------------

const CARGO_PKG_CACHE = new Map();
const MAX_CARGO_PKG_CACHE = 128;

function readCargoPackageInfo(cargoPath) {
    const st = tryFsCall(null, () => statSync(cargoPath));
    const key = `${cargoPath}::${st ? `${st.mtimeMs}:${st.size}` : "0"}`;
    if (CARGO_PKG_CACHE.has(key)) {
        const hit = CARGO_PKG_CACHE.get(key);
        CARGO_PKG_CACHE.delete(key);
        CARGO_PKG_CACHE.set(key, hit);
        return hit;
    }
    const text = tryFsCall(null, () => readFileSync(cargoPath, "utf8"));
    const isPackage = Boolean(text && /^\s*\[package\]\s*$/m.test(text));
    const libPathM = text ? /^\s*\[lib\][\s\S]*?^\s*path\s*=\s*["']([^"']+)["']/m.exec(text) : null;
    const res = { isPackage, libPath: libPathM ? libPathM[1].replace(/^\.\//, "") : "src/lib.rs" };
    if (CARGO_PKG_CACHE.size >= MAX_CARGO_PKG_CACHE) {
        const oldest = CARGO_PKG_CACHE.keys().next().value;
        if (oldest !== undefined) CARGO_PKG_CACHE.delete(oldest);
    }
    CARGO_PKG_CACHE.set(key, res);
    return res;
}

/** Finds nearest Cargo package root `{ pkgPrefix, hasLib, srcRoot }` for `relPath` via `Cargo.toml` `[package]`. */
function cargoPackageFor(root, relPath, repo = null) {
    const fallbackPrefix = (/^(.*?\/)?(?:src|tests|benches|examples)\//.exec(relPath ?? "") ?? [])[1] ?? "";
    if (root && relPath) {
        let dir = posix.dirname(relPath);
        while (true) {
            const cargoPath = dir === "." ? join(root, "Cargo.toml") : join(root, dir, "Cargo.toml");
            if (existsSync(cargoPath)) {
                const info = readCargoPackageInfo(cargoPath);
                if (info.isPackage) {
                    const pkgPrefix = dir === "." ? "" : `${dir}/`;
                    const libRel = `${pkgPrefix}${info.libPath}`;
                    const hasLib = Boolean(repo?.files?.has(libRel) || existsSync(join(root, libRel)));
                    const srcRoot = relPath.startsWith(`${pkgPrefix}src/`) ? `${pkgPrefix}src/` : pkgPrefix;
                    return { pkgPrefix, hasLib, srcRoot };
                }
            }
            if (dir === "." || dir === "/" || !dir) break;
            dir = posix.dirname(dir);
        }
    }
    const libRel = `${fallbackPrefix}src/lib.rs`;
    const hasLib = Boolean(repo?.files?.has(libRel) || (root && existsSync(join(root, libRel))));
    const srcRoot = relPath.startsWith(`${fallbackPrefix}src/`) ? `${fallbackPrefix}src/` : fallbackPrefix;
    return { pkgPrefix: fallbackPrefix, hasLib, srcRoot };
}

function rustModuleDir(relPath) {
    const stripped = relPath.replace(/(?:(?:^|(?<=\/))(?:lib|main|mod)|(?<=\w))\.rs$/, "");
    return stripped ? stripped.replace(/\/?$/, "/") : "";
}

function rustUnitId(relPath, pkg) {
    const rest = relPath.startsWith(pkg.pkgPrefix) ? relPath.slice(pkg.pkgPrefix.length) : relPath;
    if (rest.startsWith("tests/")) return `test:${pkg.pkgPrefix}:${rest.slice(6).split("/")[0].replace(/\.rs$/, "")}`;
    if (rest.startsWith("examples/"))
        return `example:${pkg.pkgPrefix}:${rest.slice(9).split("/")[0].replace(/\.rs$/, "")}`;
    if (rest.startsWith("benches/"))
        return `bench:${pkg.pkgPrefix}:${rest.slice(8).split("/")[0].replace(/\.rs$/, "")}`;
    if (rest.startsWith("src/bin/")) return `bin:${pkg.pkgPrefix}:${rest.slice(8).split("/")[0].replace(/\.rs$/, "")}`;
    if (rest === "src/main.rs" && pkg.hasLib) return `bin:${pkg.pkgPrefix}:main`;
    return `lib:${pkg.pkgPrefix}`;
}

function isMainDeclaringMod(root, pkgPrefix, modFilePath) {
    const srcPrefix = `${pkgPrefix}src/`;
    if (
        !root ||
        !modFilePath.startsWith(srcPrefix) ||
        modFilePath === `${srcPrefix}lib.rs` ||
        modFilePath === `${srcPrefix}main.rs`
    )
        return false;
    const stem = modFilePath.slice(srcPrefix.length).split("/")[0].replace(/\.rs$/, "");
    const mainText = tryFsCall(null, () => readFileSync(join(root, `${srcPrefix}main.rs`), "utf8"));
    return Boolean(
        mainText &&
            stem &&
            new RegExp(`^\\s*(?:pub(?:\\s*\\([^)]*\\))?\\s+)?mod\\s+${escapeRegExp(stem)}\\s*;`, "m").test(mainText),
    );
}

function isSameCargoCrateUnit(callerPath, defPath, root, repo) {
    const callerPkg = cargoPackageFor(root, callerPath, repo);
    const defPkg = cargoPackageFor(root, defPath, repo);
    if (callerPkg.pkgPrefix !== defPkg.pkgPrefix) return null;
    const cUnit = rustUnitId(callerPath, callerPkg);
    const dUnit = rustUnitId(defPath, defPkg);
    if (cUnit === dUnit) return defPkg;
    const mainOwnsDef =
        callerPath === `${defPkg.pkgPrefix}src/main.rs` && isMainDeclaringMod(root, defPkg.pkgPrefix, defPath);
    const mainOwnsCaller =
        defPath === `${defPkg.pkgPrefix}src/main.rs` && isMainDeclaringMod(root, defPkg.pkgPrefix, callerPath);
    return mainOwnsDef || mainOwnsCaller ? defPkg : null;
}

/** True when a Rust item with visibility `vis` at `defPath` is accessible from `callerPath`. */
export function isRustVisibilityAccessible(callerPath, defPath, vis, root, repo = null) {
    if (!callerPath || !defPath || callerPath === defPath) return true;
    const norm = (vis ?? "").replace(/\s+/g, " ").trim();
    if (norm === "pub") return true;
    const pkg = isSameCargoCrateUnit(callerPath, defPath, root, repo);
    if (!pkg) return false;
    const m = /^pub\s*\(\s*([^)]+)\s*\)$/.exec(norm);
    const defMod = rustModuleDir(defPath);
    const callerMod = rustModuleDir(callerPath);
    if (!m) {
        // Private item: accessible only from descendant modules of `defMod`.
        return callerMod.startsWith(defMod);
    }
    const scope = m[1].trim();
    if (scope === "crate" || scope === "in crate") return true;
    if (scope === "self" || scope === "in self") return callerMod.startsWith(defMod);
    const parentOf = (mod) => (mod.length <= pkg.srcRoot.length ? pkg.srcRoot : mod.replace(/[^/]+\/$/, ""));
    if (scope === "super" || scope === "in super") return callerMod.startsWith(parentOf(defMod));
    if (scope.startsWith("in crate::")) {
        const segs = scope.slice(10).split("::").filter(Boolean);
        if (!segs.every((s) => /^[A-Za-z_]\w*$/.test(s))) return true;
        const allowed = `${pkg.srcRoot}${segs.join("/")}/`;
        return !defMod.startsWith(allowed) || callerMod.startsWith(allowed);
    }
    if (scope.startsWith("in super")) {
        const ups = scope
            .slice(3)
            .split("::")
            .filter((s) => s === "super").length;
        let allowed = defMod;
        for (let i = 0; i < ups; i++) allowed = parentOf(allowed);
        return callerMod.startsWith(allowed);
    }
    return true;
}

const VIS_RANK = (vis) => {
    const norm = (vis ?? "").replace(/\s+/g, " ").trim();
    if (norm === "pub") return 4;
    if (/^pub\s*\(\s*(?:in\s+)?crate\s*\)$/.test(norm)) return 3;
    if (/^pub\s*\(\s*(?:in\s+)?(?:super|crate::)/.test(norm)) return 2;
    return 1;
};

const RUST_VIS_ITEM_RE = /^(?:function_item|struct_item|enum_item|trait_item|type_item|const_item|static_item)$/;

/** Collects `Map<suffix, visText>` for top-level Rust items and inherent `impl` methods (skipping `#[cfg(test)]`). */
function collectRustItemVisibilities(root, text) {
    const out = new Map();
    if (!root) return out;
    const testRanges = rustCfgTestRanges(text ?? "");
    const visOf = (node) => node.namedChildren.find((c) => c.type === "visibility_modifier")?.text?.trim() ?? "";
    const visit = (node, owner = "") => {
        if (testRanges.length && isInCfgTest(lineOf(node), testRanges)) return;
        if (RUST_VIS_ITEM_RE.test(node.type)) {
            const nm = field(node, "name")?.text;
            if (nm) {
                const key = owner ? `${owner}.${nm}` : nm;
                const vis = visOf(node);
                const prev = out.get(key);
                if (prev === undefined || VIS_RANK(vis) > VIS_RANK(prev)) out.set(key, vis);
            }
            return;
        }
        if (node.type === "impl_item") {
            if (field(node, "trait")) return;
            const ty = field(node, "type")?.text?.replace(/<.*$/, "").split("::").at(-1) ?? "";
            const body = field(node, "body");
            if (ty && body) for (const c of body.namedChildren) visit(c, ty);
            return;
        }
        if (node === root || node.type === "declaration_list") {
            for (const c of node.namedChildren) visit(c, owner);
        }
    };
    visit(root);
    return out;
}

/**
 * Detects Rust functions, structs, enums, traits, type aliases, consts, statics, and inherent methods
 * whose visibility narrowed (`pub` -> `pub(crate)` / `pub(super)` / `pub(in ...)` / private).
 */
export function rustVisibilityNarrowings(beforeRoot, afterRoot, beforeText, afterText) {
    if (!beforeRoot || !afterRoot) return null;
    const oldMap = collectRustItemVisibilities(beforeRoot, beforeText);
    const newMap = collectRustItemVisibilities(afterRoot, afterText);
    const out = new Map();
    for (const [key, newVis] of newMap) {
        const oldVis = oldMap.get(key);
        if (oldVis === undefined || oldVis === newVis) continue;
        if (VIS_RANK(newVis) < VIS_RANK(oldVis) || (VIS_RANK(newVis) === 2 && VIS_RANK(oldVis) === 2)) {
            out.set(key, { oldVis, newVis });
        }
    }
    return out.size ? out : null;
}

/** Checks cross-file Rust references & imports in `file` against narrowed item visibilities. */
export function checkRustVisibilityUses(before, after, path, user, file, userTree, visNarrowings) {
    if (!visNarrowings?.size || !file) return [];
    const root = before.options?.root;
    const beforeRepo = before.linker.repository;
    const afterRepo = after.linker.repository;
    const hiddenForUser = new Map();
    for (const [suf, ch] of visNarrowings) {
        const wasOk = isRustVisibilityAccessible(user, path, ch.oldVis, root, beforeRepo);
        const nowOk = isRustVisibilityAccessible(user, path, ch.newVis, root, afterRepo);
        if (wasOk && !nowOk) hiddenForUser.set(suf, ch);
    }
    if (!hiddenForUser.size) return [];
    const { evaluator } = before.linker;
    const found = [];
    const seen = new Set();
    const record = (line, suf) => {
        const nm = lastName(suf);
        const key = `${line} ${nm}`;
        if (!line || seen.has(key)) return;
        seen.add(key);
        found.push({ line, name: nm, symbol: suf, reason: "is private now" });
    };
    for (const uses of Object.values(file.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            const [line, , term] = [uses[i], uses[i + 1], uses[i + 2]];
            const val = evaluator.evaluate(file, term);
            const node = val?.node;
            if (!node || node.path !== path || before.linker.isGuess(val, file)) continue;
            const suf = suffixOf(node.id);
            if (hiddenForUser.has(suf)) record(line, suf);
        }
    }
    // Also check file-level Rust `use` imports bound in `file.defs[""].fields` (catches import-only / re-export sites).
    if (userTree) {
        const useLines = [...within(userTree, /^use_declaration$/)].map((u) => ({ line: lineOf(u), text: u.text }));
        for (const [localName, term] of Object.entries(file.defs?.[""]?.fields ?? {})) {
            const val = evaluator.evaluate(file, term);
            const node = val?.node;
            if (!node || node.path !== path || before.linker.isGuess(val, file)) continue;
            const suf = suffixOf(node.id);
            if (!hiddenForUser.has(suf)) continue;
            const nm = lastName(suf);
            const pat = new RegExp(`(?<!\\w)(?:${escapeRegExp(nm)}|${escapeRegExp(localName)})(?!\\w)`);
            const hit = useLines.find((u) => pat.test(u.text));
            if (hit) record(hit.line, suf);
        }
    }
    return found;
}
