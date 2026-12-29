/**
 * Rust conditional-compilation (`#[cfg(...)]`) and crate-visibility helpers for drift checks.
 * Prevents false positives on opt-in non-default Cargo feature modules/items and catches
 * `pub` -> `pub(crate)` re-export narrowing and newly `#[cfg(test)]`-gated symbols/fields.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { tryFsCall } from "../util/fs.js";
import { escapeRegExp } from "../util/spans.js";

/** Cache parsed Cargo.toml `[features]` per directory within a process run. */
const CARGO_CACHE = new Map();

/** Parses `[features]` in a Cargo.toml and returns `{ hasFeatures, declared, defaults }`. */
function parseCargoFeatures(tomlText) {
    const declared = new Set();
    const deps = new Map();
    let inFeatures = false;
    for (const raw of tomlText.split(/\r?\n/)) {
        const line = raw.replace(/#.*$/, "").trim();
        if (!line) continue;
        if (line.startsWith("[")) {
            inFeatures = /^\[features\]\s*$/.test(line);
            continue;
        }
        if (!inFeatures) continue;
        const m = /^([A-Za-z0-9_-]+)\s*=\s*\[([^\]]*)\]/.exec(line);
        if (!m) continue;
        const [, name, rhs] = m;
        declared.add(name);
        deps.set(
            name,
            [...rhs.matchAll(/"([A-Za-z0-9_-]+)"/g)].map((hit) => hit[1]),
        );
    }
    const defaults = new Set();
    const queue = [...(deps.get("default") ?? [])];
    while (queue.length) {
        const feat = queue.pop();
        if (defaults.has(feat)) continue;
        defaults.add(feat);
        for (const next of deps.get(feat) ?? []) if (declared.has(next)) queue.push(next);
    }
    return { hasFeatures: declared.size > 0, declared, defaults };
}

/** Finds the nearest Cargo.toml walking up from `relPath` inside `root` and returns its parsed features. */
export function cargoFeaturesFor(root, relPath) {
    if (!root || !relPath) return null;
    let dir = posix.dirname(relPath);
    while (true) {
        const cargoPath = dir === "." ? join(root, "Cargo.toml") : join(root, dir, "Cargo.toml");
        if (existsSync(cargoPath)) {
            const st = tryFsCall(null, () => statSync(cargoPath));
            const key = `${root}::${dir}::${st ? `${st.mtimeMs}:${st.size}` : "0"}`;
            if (!CARGO_CACHE.has(key)) {
                const text = tryFsCall(null, () => readFileSync(cargoPath, "utf8"));
                CARGO_CACHE.set(key, text ? parseCargoFeatures(text) : null);
            }
            return CARGO_CACHE.get(key);
        }
        if (dir === "." || dir === "/" || !dir) return null;
        dir = posix.dirname(dir);
    }
}

/**
 * Extracts positive `feature = "name"` gates from `#[cfg(...)]` attributes, ignoring `not(feature = "...")`
 * and `any(...)` alternatives (where another branch may be active by default).
 */
export function positiveCfgFeatures(attrText) {
    if (!attrText || !attrText.includes("feature")) return [];
    const features = [];
    for (const m of attrText.matchAll(/#\[\s*cfg\s*\(([^[\]]+)\)\s*\]/g)) {
        const body = m[1].trim();
        if (/\b(?:not|any)\s*\(/.test(body)) continue;
        for (const hit of body.matchAll(/\bfeature\s*=\s*"([^"]+)"/g)) features.push(hit[1]);
    }
    return features;
}

/** Collects attribute lines (`#[...]`) immediately preceding 1-indexed `startLine` in `lines`. */
export function leadingAttributes(lines, startLine) {
    const out = [];
    let i = startLine - 2;
    while (i >= 0) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith("//")) {
            i--;
            continue;
        }
        if (trimmed.startsWith("#[") || trimmed.endsWith("]") || trimmed.startsWith("///")) {
            out.unshift(trimmed);
            i--;
            continue;
        }
        break;
    }
    return out.join("\n");
}

/** Returns true if an item at `startLine` in a Rust file is gated by an opt-in non-default Cargo feature. */
export function isRustItemOptInFeature(root, path, text, startLine) {
    if (!path.endsWith(".rs") || !text || !startLine) return false;
    const attrs = leadingAttributes(text.split("\n"), startLine);
    const feats = positiveCfgFeatures(attrs);
    if (!feats.length) return false;
    const info = cargoFeaturesFor(root, path);
    if (!info) return false;
    return feats.some((feat) => !info.defaults.has(feat));
}

/** Candidate parent module files that can declare `user` in Rust. */
function parentModuleCandidates(user) {
    const dir = posix.dirname(user);
    const base = posix.basename(user);
    const stem = base.replace(/\.rs$/, "");
    const cands = [];
    if (base === "mod.rs") {
        const parent = posix.dirname(dir);
        const dirName = posix.basename(dir);
        if (parent !== ".") cands.push([posix.join(parent, "mod.rs"), dirName, null]);
        cands.push([posix.join(parent === "." ? "" : parent, "lib.rs"), dirName, null]);
        cands.push([posix.join(parent === "." ? "" : parent, "main.rs"), dirName, null]);
        if (parent !== ".") cands.push([`${parent}.rs`, dirName, null]);
    } else {
        cands.push([dir === "." ? "mod.rs" : posix.join(dir, "mod.rs"), stem, base]);
        cands.push([dir === "." ? "lib.rs" : posix.join(dir, "lib.rs"), stem, base]);
        cands.push([dir === "." ? "main.rs" : posix.join(dir, "main.rs"), stem, base]);
        if (dir !== ".") cands.push([`${dir}.rs`, stem, base]);
    }
    return cands;
}

/**
 * True if a Rust file `user` is only included via an opt-in `#[cfg(feature = "...")]` `mod` declaration
 * (either the feature is not in `Cargo.toml` default features, or the parent module has a sibling
 * `#[cfg(not(feature = "..."))]` declaration for the same `mod` identifier).
 */
export function isRustModuleOptInFeature(root, project, user) {
    if (!user.endsWith(".rs")) return false;
    const info = cargoFeaturesFor(root, user);
    for (const [parentPath, stem, base] of parentModuleCandidates(user)) {
        if (parentPath === user || !project.known?.has(parentPath)) continue;
        const parentText = project.text(parentPath);
        if (!parentText) continue;
        const lines = parentText.split("\n");
        const pathRe = base ? new RegExp(`#\\[\\s*path\\s*=\\s*"${escapeRegExp(base)}"\\s*\\]`) : null;
        const modRe = new RegExp(`^\\s*(?:pub(?:\\s*\\([^)]*\\))?\\s+)?mod\\s+${escapeRegExp(stem)}\\s*;`);
        for (let i = 0; i < lines.length; i++) {
            let modName = null;
            if (pathRe?.test(lines[i])) {
                // Find the `mod <ident>;` on this line or the next few lines.
                for (let j = i; j < Math.min(lines.length, i + 4); j++) {
                    const m = /\bmod\s+([A-Za-z_]\w*)\s*;/.exec(lines[j]);
                    if (m) {
                        modName = m[1];
                        break;
                    }
                }
            } else if (modRe.test(lines[i])) {
                modName = stem;
            }
            if (!modName) continue;
            const attrs = leadingAttributes(lines, i + 1);
            const feats = positiveCfgFeatures(attrs);
            if (!feats.length) return false;
            const hasNegatedSibling = feats.some((feat) =>
                new RegExp(
                    `#\\[\\s*cfg\\s*\\(\\s*not\\s*\\(\\s*feature\\s*=\\s*"${escapeRegExp(feat)}"\\s*\\)\\s*\\)\\s*\\][\\s\\S]{0,160}\\bmod\\s+${escapeRegExp(modName)}\\s*;`,
                ).test(parentText),
            );
            if (hasNegatedSibling || (info && feats.some((feat) => !info.defaults.has(feat)))) return true;
        }
    }
    return false;
}

/** Crate prefix for a Rust path (directory before `/src/`, `/tests/`, `/benches/`, `/examples/`). */
export function rustCratePrefix(path) {
    const m = /^(.*?\/)?(?:src|tests|benches|examples)\//.exec(path);
    return m ? (m[1] ?? "") : "";
}

/** True when a Rust declaration has restricted visibility (`pub(crate)`, `pub(super)`, `pub(in ...)`). */
export function isRestrictedRustPub(signature) {
    if (!signature) return false;
    return /\bpub\s*\(\s*(?:crate|super|in\b[^)]*)\s*\)/.test(signature);
}

/** True when a Rust declaration has unrestricted `pub` visibility (not `pub(...)`). */
export function isUnrestrictedRustPub(signature) {
    if (!signature) return false;
    return /\bpub\b(?!\s*\()/.test(signature);
}

/** Line ranges in a Rust file that live inside a `#[cfg(test)]` item/module. */
export function rustCfgTestRanges(text) {
    if (!text || !text.includes("cfg(test)")) return [];
    const lines = text.split("\n"),
        ranges = [];
    for (let i = 0; i < lines.length; i++) {
        if (!/#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(lines[i])) continue;
        let depth = 0,
            opened = false,
            end = i;
        for (let j = i; j < lines.length; j++) {
            for (const ch of lines[j]) {
                if (ch === "{") {
                    depth++;
                    opened = true;
                } else if (ch === "}") {
                    depth--;
                }
            }
            end = j;
            if (opened && depth <= 0) break;
            if (!opened && /;\s*$/.test(lines[j])) break;
        }
        ranges.push([i + 1, end + 1]);
    }
    return ranges;
}

/** True if 1-indexed `line` is inside a `#[cfg(test)]` block in `ranges`. */
export const isInCfgTest = (line, ranges) => ranges.some(([start, end]) => line >= start && line <= end);

/** True when a Rust symbol in `path` gained `#[cfg(test)]` in the edit. */
export function isRustNewlyCfgTestNode(node, afterRepo, path, pathBeforeLines, pathAfterLines, rangeOf) {
    if (!node || node.path !== path || !node.span) return false;
    const nowNode = afterRepo.node(node.id);
    if (!nowNode?.span) return false;
    const [oldStart] = rangeOf(node.span),
        [newStart] = rangeOf(nowNode.span);
    return (
        /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(leadingAttributes(pathAfterLines, newStart)) &&
        !/#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(leadingAttributes(pathBeforeLines, oldStart))
    );
}

/** True when a Rust `pub use` target narrowed from unrestricted `pub` to `pub(crate)` / `pub(super)`. */
export function isRustPubUseNarrowed(lineText, node0, afterRepo, path) {
    if (!/^\s*pub\s+use\b/.test(lineText ?? "")) return false;
    if (node0?.path !== path || !isUnrestrictedRustPub(node0.signature)) return false;
    const node1 = afterRepo.node(node0.id);
    return Boolean(node1 && isRestrictedRustPub(node1.signature));
}

/** Finds non-test struct-literal references in `source` to struct fields that gained `#[cfg(test)]`. */
export function findRustCfgTestFieldUses(source, rustTestRanges, beforeText, afterText, afterNodes) {
    const gatedFields = rustNewlyCfgTestFields(beforeText, afterText, afterNodes);
    if (!gatedFields.length) return [];
    const hits = [];
    for (const { structName, fieldName } of gatedFields) {
        const pat = new RegExp(`\\b${structName}\\s*\\{[\\s\\S]{0,400}?\\b${fieldName}\\b`, "g");
        for (const m of source.matchAll(pat)) {
            const line = source.slice(0, m.index + m[0].lastIndexOf(fieldName)).split("\n").length;
            if (!isInCfgTest(line, rustTestRanges))
                hits.push({ line, name: fieldName, symbol: `${structName}.${fieldName}` });
        }
    }
    return hits;
}

/**
 * Finds Rust struct fields that gained `#[cfg(test)]` in an edit (present before without `#[cfg(test)]`,
 * gated by `#[cfg(test)]` after). Returns `[{ structName, fieldName }]`.
 */
export function rustNewlyCfgTestFields(beforeText, afterText, nodes) {
    if (!afterText?.includes("cfg(test)")) return [];
    const beforeLines = beforeText.split("\n"),
        afterLines = afterText.split("\n");
    const newlyGated = [];
    for (const node of nodes) {
        if (node.kind !== "struct") continue;
        const m = /^L(\d+)-L(\d+)$/.exec(node.span ?? "");
        if (!m) continue;
        const start = Number(m[1]),
            end = Number(m[2]);
        for (let ln = start + 1; ln <= Math.min(end, afterLines.length); ln++) {
            const fieldM = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?([A-Za-z_]\w*)\s*:/.exec(afterLines[ln - 1]);
            if (!fieldM) continue;
            const fieldName = fieldM[1];
            const afterAttrs = leadingAttributes(afterLines, ln);
            if (!/#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(afterAttrs)) continue;
            // Check whether the field already had `#[cfg(test)]` before the edit.
            const beforeIdx = beforeLines.findIndex((line) =>
                new RegExp(`^\\s*(?:pub(?:\\s*\\([^)]*\\))?\\s+)?${escapeRegExp(fieldName)}\\s*:`).test(line),
            );
            if (beforeIdx < 0) continue;
            const beforeAttrs = leadingAttributes(beforeLines, beforeIdx + 1);
            if (!/#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(beforeAttrs)) {
                newlyGated.push({ structName: node.name, fieldName });
            }
        }
    }
    return newlyGated;
}

/**
 * Finds aliased `extern crate orig as alias;` declarations (`orig !== alias`) removed from a Rust crate root
 * (`lib.rs` / `main.rs`) and not re-declared in `afterText`. Removing unaliased `extern crate foo;` is skipped
 * because Rust 2018+ puts Cargo dependencies in the extern prelude automatically.
 */
export function removedRustExternCrateAliases(beforeText, afterText, path) {
    if (!/(?:^|\/)(?:lib|main)\.rs$/.test(path ?? "")) return [];
    const stripComments = (t) => t.replace(/\/\/[^\n]*/g, "");
    const before = stripComments(beforeText ?? ""),
        after = stripComments(afterText ?? "");
    const aliases = [];
    for (const m of before.matchAll(
        /^\s*(?:pub(?:\([^)]*\))?\s+)?extern\s+crate\s+([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)\s*;/gm,
    )) {
        const [, orig, alias] = m;
        if (orig === alias || alias === "_") continue;
        const esc = escapeRegExp(alias);
        const stillDeclared = new RegExp(
            `\\b(?:extern\\s+crate\\s+[A-Za-z_]\\w*\\s+as\\s+${esc}\\b|(?:pub(?:\\([^)]*\\))?\\s+)?(?:mod|use\\s+[^;]*?\\bas)\\s+${esc}\\b)`,
        ).test(after);
        if (!stillDeclared) aliases.push(alias);
    }
    return aliases;
}

/** Finds non-comment `use <alias>::` / `use crate::<alias>::` imports in a Rust file for removed extern crate aliases. */
export function findRustExternCrateAliasUses(source, aliases) {
    if (!source || !aliases.length) return [];
    const hits = [];
    const lines = source.split("\n");
    const pat = new RegExp(
        `^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?use\\s+(?:(?:crate|self|super)::)?(${aliases.map(escapeRegExp).join("|")})(?:::|;|\\s+as\\b)`,
    );
    for (let i = 0; i < lines.length; i++) {
        const clean = lines[i].replace(/\/\/.*$/, "");
        const m = pat.exec(clean);
        if (m) hits.push({ line: i + 1, name: m[1], symbol: m[1] });
    }
    return hits;
}
