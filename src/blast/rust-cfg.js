/**
 * Rust conditional-compilation (`#[cfg(...)]`) and crate-visibility helpers for drift checks.
 * Prevents false positives on opt-in non-default Cargo feature modules/items and catches
 * `pub` -> `pub(crate)` re-export narrowing and newly `#[cfg(test)]`-gated symbols/fields.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { field, named } from "../graph/types/nodes.js";
import { tryFsCall } from "../util/fs.js";
import { escapeRegExp } from "../util/spans.js";

/** Cache parsed Cargo.toml `[features]` per directory within a process run. */
const CARGO_CACHE = new Map();

/** Strips a `# ...` TOML comment outside double-quoted strings. */
function stripTomlComment(raw) {
    let inStr = false;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '"' && raw[i - 1] !== "\\") inStr = !inStr;
        else if (ch === "#" && !inStr) return raw.slice(0, i).trim();
    }
    return raw.trim();
}

/** Counts net open/close delimiters (`open` vs `close`) outside double-quoted strings. */
function delimiterDelta(text, open, close) {
    let delta = 0,
        inStr = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"' && text[i - 1] !== "\\") inStr = !inStr;
        else if (!inStr) {
            if (ch === open) delta++;
            else if (ch === close) delta--;
        }
    }
    return delta;
}

/** Extracts quoted feature entries from a TOML `[ ... ]` string. */
function extractTomlStrings(text) {
    return [...text.matchAll(/"([^"]+)"/g)].map((hit) => hit[1]);
}

/** Parses an inline TOML dependency table `{ path = "...", package = "...", features = [...] }`. */
function parseInlineDepSpec(key, body) {
    const pkg = /\bpackage\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? null;
    const path = /\bpath\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? null;
    const featM = /\bfeatures\s*=\s*\[([\s\S]*?)\]/.exec(body);
    const features = featM ? extractTomlStrings(featM[1]) : [];
    return pkg || path || features.length ? { key, pkg, path, features } : null;
}

/** Parses `[package]`, `[workspace]`, `[features]`, and `[dependencies]`/`[workspace.dependencies]` in a Cargo.toml. */
function parseCargoToml(tomlText) {
    const declared = new Set();
    const featDeps = new Map();
    const depSpecs = [];
    let pkgName = null;
    let isWorkspace = false;
    let section = "";
    let pending = null; // { kind: "feat" | "depTable" | "depFeat", key, buf, depth, spec }
    let tableSpec = null;

    const flushTableSpec = () => {
        if (tableSpec && (tableSpec.pkg || tableSpec.path || tableSpec.features.length)) depSpecs.push(tableSpec);
        tableSpec = null;
    };

    const finishPending = () => {
        if (!pending) return;
        const { kind, key, buf, spec } = pending;
        pending = null;
        if (kind === "feat") {
            declared.add(key);
            featDeps.set(key, extractTomlStrings(buf));
        } else if (kind === "depTable") {
            const parsed = parseInlineDepSpec(key, buf);
            if (parsed) depSpecs.push(parsed);
        } else if (kind === "depFeat" && spec) {
            spec.features.push(...extractTomlStrings(buf));
        }
    };

    for (const raw of tomlText.split(/\r?\n/)) {
        const line = stripTomlComment(raw);
        if (!line) continue;
        if (pending) {
            const [open, close] = pending.kind === "depTable" ? ["{", "}"] : ["[", "]"];
            pending.buf += ` ${line}`;
            pending.depth += delimiterDelta(line, open, close);
            if (pending.depth <= 0) finishPending();
            continue;
        }
        if (line.startsWith("[")) {
            flushTableSpec();
            section = line.replace(/\s+/g, "");
            if (section === "[workspace]") isWorkspace = true;
            const depSec = /^\[(?:workspace\.)?dependencies\.([A-Za-z0-9_-]+)\]$/.exec(section);
            if (depSec) tableSpec = { key: depSec[1], pkg: null, path: null, features: [] };
            continue;
        }
        if (section === "[package]") {
            const m = /^name\s*=\s*"([^"]+)"/.exec(line);
            if (m) pkgName = m[1];
            continue;
        }
        if (section === "[features]") {
            const m = /^([A-Za-z0-9_-]+)\s*=\s*(\[.*)$/.exec(line);
            if (!m) continue;
            const [, name, rhs] = m;
            const depth = delimiterDelta(rhs, "[", "]");
            pending = { kind: "feat", key: name, buf: rhs, depth, spec: null };
            if (depth <= 0) finishPending();
            continue;
        }
        if (section === "[dependencies]" || section === "[workspace.dependencies]") {
            const m = /^([A-Za-z0-9_-]+)\s*=\s*(\{.*)$/.exec(line);
            if (!m) continue;
            const [, key, rhs] = m;
            const depth = delimiterDelta(rhs, "{", "}");
            pending = { kind: "depTable", key, buf: rhs, depth, spec: null };
            if (depth <= 0) finishPending();
            continue;
        }
        if (tableSpec) {
            const pkgM = /^package\s*=\s*"([^"]+)"/.exec(line);
            if (pkgM) tableSpec.pkg = pkgM[1];
            const pathM = /^path\s*=\s*"([^"]+)"/.exec(line);
            if (pathM) tableSpec.path = pathM[1];
            const featM = /^features\s*=\s*(\[.*)$/.exec(line);
            if (featM) {
                const depth = delimiterDelta(featM[1], "[", "]");
                pending = { kind: "depFeat", key: tableSpec.key, buf: featM[1], depth, spec: tableSpec };
                if (depth <= 0) finishPending();
            }
        }
    }
    finishPending();
    flushTableSpec();

    const defaults = new Set();
    const defaultCross = new Map();
    const queue = [...(featDeps.get("default") ?? [])];
    while (queue.length) {
        const entry = queue.pop();
        const cross = /^([A-Za-z0-9_-]+)\??\/([A-Za-z0-9_-]+)$/.exec(entry);
        if (cross) {
            const [, depKey, feat] = cross;
            if (!defaultCross.has(depKey)) defaultCross.set(depKey, new Set());
            defaultCross.get(depKey).add(feat);
            continue;
        }
        if (!/^[A-Za-z0-9_-]+$/.test(entry) || defaults.has(entry)) continue;
        defaults.add(entry);
        for (const next of featDeps.get(entry) ?? []) queue.push(next);
    }
    return {
        pkgName,
        isWorkspace,
        hasFeatures: declared.size > 0,
        declared,
        featDeps,
        defaults,
        defaultCross,
        depSpecs,
    };
}

/** Reads and parses a single Cargo.toml if present, returning `{ parsed, stamp }` or null. */
function readCargoAt(root, dir) {
    const cargoPath = dir === "." ? join(root, "Cargo.toml") : join(root, dir, "Cargo.toml");
    if (!existsSync(cargoPath)) return null;
    const st = tryFsCall(null, () => statSync(cargoPath));
    const stamp = st ? `${st.mtimeMs}:${st.size}` : "0";
    const rawKey = `raw::${cargoPath}::${stamp}`;
    if (!CARGO_CACHE.has(rawKey)) {
        const text = tryFsCall(null, () => readFileSync(cargoPath, "utf8"));
        CARGO_CACHE.set(rawKey, text ? parseCargoToml(text) : null);
    }
    const parsed = CARGO_CACHE.get(rawKey);
    return parsed ? { dir, parsed, stamp } : null;
}

/** Finds the nearest Cargo.toml walking up from `relPath` inside `root`, merging workspace-enabled default features. */
export function cargoFeaturesFor(root, relPath) {
    if (!root || !relPath) return null;
    let dir = posix.dirname(relPath);
    let crate = null;
    while (true) {
        crate = readCargoAt(root, dir);
        if (crate) break;
        if (dir === "." || dir === "/" || !dir) return null;
        dir = posix.dirname(dir);
    }
    const ancestors = [];
    let ancDir = crate.dir;
    while (ancDir !== "." && ancDir !== "/" && ancDir) {
        ancDir = posix.dirname(ancDir);
        const anc = readCargoAt(root, ancDir);
        if (anc) ancestors.push(anc);
    }
    const key = `merged::${root}::${crate.dir}::${crate.stamp}::${ancestors.map((a) => `${a.dir}:${a.stamp}`).join("|")}`;
    if (CARGO_CACHE.has(key)) return CARGO_CACHE.get(key);

    const defaults = new Set(crate.parsed.defaults);
    const extraQueue = [];
    for (const anc of ancestors) {
        const { isWorkspace, depSpecs, defaultCross } = anc.parsed;
        for (const spec of depSpecs) {
            const normPath = spec.path
                ? posix.normalize(anc.dir === "." ? spec.path : posix.join(anc.dir, spec.path))
                : null;
            const targetsCrate =
                normPath === crate.dir ||
                (isWorkspace && Boolean(crate.parsed.pkgName) && (spec.pkg ?? spec.key) === crate.parsed.pkgName);
            if (!targetsCrate) continue;
            for (const f of spec.features) extraQueue.push(f);
            for (const f of defaultCross.get(spec.key) ?? []) extraQueue.push(f);
            if (spec.pkg) for (const f of defaultCross.get(spec.pkg) ?? []) extraQueue.push(f);
        }
        if (isWorkspace && crate.parsed.pkgName) {
            for (const f of defaultCross.get(crate.parsed.pkgName) ?? []) extraQueue.push(f);
        }
    }
    while (extraQueue.length) {
        const feat = extraQueue.pop();
        if (!/^[A-Za-z0-9_-]+$/.test(feat) || defaults.has(feat)) continue;
        defaults.add(feat);
        for (const next of crate.parsed.featDeps.get(feat) ?? []) extraQueue.push(next);
    }
    const result = { hasFeatures: crate.parsed.hasFeatures, declared: crate.parsed.declared, defaults };
    CARGO_CACHE.set(key, result);
    return result;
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

/** Module directory prefix for a Rust file (`src/sub.rs` and `src/sub/mod.rs` -> `src/sub/`, root `lib.rs` -> `""`). */
function rustModulePrefix(path) {
    const stripped = path.replace(/(?:(?:^|(?<=\/))(?:lib|main|mod)|(?<=\w))\.rs$/, "");
    return stripped ? stripped.replace(/\/?$/, "/") : "";
}

/**
 * Compilation unit identifier for a Rust file. Integration tests (`tests/`), examples (`examples/`),
 * benches (`benches/`), binaries (`src/bin/`), and `src/main.rs` (when `src/lib.rs` exists) are
 * separate crates from the library crate (`src/lib.rs` and its submodules).
 */
export function rustCompilationUnit(path, hasLib = true) {
    const m = /^(.*?\/)?(src|tests|benches|examples)\/(.+)$/.exec(path ?? "");
    if (!m) return rustCratePrefix(path ?? "");
    const [, pkg = "", section, rest] = m;
    if (section === "src") {
        if (rest.startsWith("bin/")) {
            const name = rest.slice(4).split("/")[0].replace(/\.rs$/, "");
            return `bin:${pkg}:${name}`;
        }
        if (rest === "main.rs" && hasLib) return `bin:${pkg}:main`;
        return `lib:${pkg}`;
    }
    const name = rest.split("/")[0].replace(/\.rs$/, "");
    const kind = section === "tests" ? "test" : section === "examples" ? "example" : "bench";
    return `${kind}:${pkg}:${name}`;
}

/** True when a Rust package has a library crate root `<pkg>src/lib.rs`. */
function hasRustLibCrate(pkg, repository) {
    const libPath = `${pkg}src/lib.rs`;
    if (repository?.files?.has(libPath)) return true;
    const root = repository?.options?.root;
    return Boolean(root && existsSync(join(root, libPath)));
}

/** True when `<pkg>src/main.rs` directly declares `mod <stem>;` for a file under `<pkg>src/`. */
function isOwnedByMainBin(pkg, nodePath, repository) {
    const srcPrefix = `${pkg}src/`;
    if (!nodePath.startsWith(srcPrefix) || nodePath === `${srcPrefix}lib.rs` || nodePath === `${srcPrefix}main.rs`)
        return false;
    const stem = nodePath.slice(srcPrefix.length).split("/")[0].replace(/\.rs$/, "");
    const root = repository?.options?.root;
    if (!root || !stem) return false;
    const mainText = tryFsCall(null, () => readFileSync(join(root, `${srcPrefix}main.rs`), "utf8"));
    return Boolean(
        mainText &&
            new RegExp(`^\\s*(?:pub(?:\\s*\\([^)]*\\))?\\s+)?mod\\s+${escapeRegExp(stem)}\\s*;`, "m").test(mainText),
    );
}

/** True when two Rust files belong to the same crate and compilation unit (can share `pub(crate)`/private items). */
export function isSameRustCrateUnit(callerPath, nodePath, repository = null) {
    const callerPkg = rustCratePrefix(callerPath);
    const nodePkg = rustCratePrefix(nodePath);
    if (callerPkg !== nodePkg) return false;
    const hasLib = hasRustLibCrate(nodePkg, repository);
    if (rustCompilationUnit(callerPath, hasLib) === rustCompilationUnit(nodePath, hasLib)) return true;
    const sameTargetDir = ["tests/", "examples/", "benches/", "src/bin/"].some(
        (dir) => callerPath.startsWith(`${nodePkg}${dir}`) && nodePath.startsWith(`${nodePkg}${dir}`),
    );
    const mainOwnsNode = callerPath === `${nodePkg}src/main.rs` && isOwnedByMainBin(nodePkg, nodePath, repository);
    const mainOwnsCaller = nodePath === `${nodePkg}src/main.rs` && isOwnedByMainBin(nodePkg, callerPath, repository);
    return sameTargetDir || mainOwnsNode || mainOwnsCaller;
}

/** Resolves `pub(in <target>)` visibility restriction against `nodeMod` and `callerMod`. */
function isRustPubInHidden(target, nodeMod, callerMod, srcRoot, parentOf) {
    if (target.startsWith("crate::")) {
        const segs = target.slice(7).split("::").filter(Boolean);
        if (!segs.length || !segs.every((s) => /^[A-Za-z_]\w*$/.test(s))) return false;
        const allowed = `${srcRoot}${segs.join("/")}/`;
        return nodeMod.startsWith(allowed) && !callerMod.startsWith(allowed);
    }
    if (/^super(?:::super)*$/.test(target)) {
        let allowed = nodeMod;
        for (let i = 0; i < target.split("::").length; i++) allowed = parentOf(allowed);
        return !callerMod.startsWith(allowed);
    }
    return false;
}

/**
 * True when a Rust item with restricted visibility (`pub(crate)`, `pub(super)`, `pub(in ...)`)
 * at `nodePath` is inaccessible from `callerPath`.
 */
export function isRustRestrictedPubHidden(callerPath, nodePath, signature, repository = null) {
    if (!callerPath || !nodePath || callerPath === nodePath || !isRestrictedRustPub(signature)) return false;
    if (!isSameRustCrateUnit(callerPath, nodePath, repository)) return true;

    const visM = /\bpub\s*\(\s*([^)]+)\s*\)/.exec(signature ?? "");
    const vis = visM?.[1]?.replace(/\s+/g, " ").trim() ?? "";
    if (!vis || vis === "crate" || vis === "in crate") return false;

    const nodePkg = rustCratePrefix(nodePath);
    const nodeMod = rustModulePrefix(nodePath);
    const callerMod = rustModulePrefix(callerPath);
    const srcRoot = nodePath.startsWith(`${nodePkg}src/`) ? `${nodePkg}src/` : nodePkg;
    const parentOf = (mod) => (mod.length <= srcRoot.length ? srcRoot : mod.replace(/[^/]+\/$/, ""));

    if (vis === "super" || vis === "in super") return !callerMod.startsWith(parentOf(nodeMod));
    if (vis === "in self") return !callerMod.startsWith(nodeMod);
    return vis.startsWith("in ")
        ? isRustPubInHidden(vis.slice(3).trim(), nodeMod, callerMod, srcRoot, parentOf)
        : false;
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

/** Extracts `Map<structName, Map<fieldName, visText>>` for all named and tuple structs in a Rust AST. */
function collectRustStructFieldVis(root) {
    const out = new Map();
    if (!root) return out;
    const visit = (node) => {
        if (node.type === "struct_item") {
            const name = field(node, "name")?.text;
            const body = field(node, "body");
            if (name && body?.type === "field_declaration_list") {
                const fields = new Map();
                for (const child of body.namedChildren) {
                    if (child.type !== "field_declaration") continue;
                    const fName = field(child, "name")?.text;
                    const vis = child.namedChildren.find((c) => c.type === "visibility_modifier")?.text?.trim() ?? "";
                    if (fName) fields.set(fName, vis);
                }
                if (fields.size) out.set(name, fields);
            }
            return;
        }
        if (node === root || node.type === "mod_item" || node.type === "declaration_list") {
            for (const c of node.namedChildren) visit(c);
        }
    };
    visit(root);
    return out;
}

/** True when a Rust field with visibility `vis` defined in `defPath` is accessible from `callerPath`. */
function isRustFieldVisible(callerPath, defPath, vis, repository = null) {
    if (!callerPath || !defPath || callerPath === defPath) return true;
    if (!vis || /^\s*pub\s*\(\s*self\s*\)\s*$/.test(vis)) {
        return isSameRustCrateUnit(callerPath, defPath, repository) && callerPath.startsWith(rustModulePrefix(defPath));
    }
    if (isUnrestrictedRustPub(vis)) return true;
    if (isRestrictedRustPub(vis)) return !isRustRestrictedPubHidden(callerPath, defPath, vis, repository);
    return true;
}

/** True when a field's visibility change `{ oldVis, newVis }` hides it from `callerPath` where it was previously visible. */
export function isRustFieldNewlyHidden(callerPath, defPath, { oldVis, newVis }, beforeRepo, afterRepo) {
    return (
        isRustFieldVisible(callerPath, defPath, oldVis, beforeRepo) &&
        !isRustFieldVisible(callerPath, defPath, newVis, afterRepo)
    );
}

/**
 * Finds Rust struct fields whose visibility changed (e.g. `pub` -> private, `pub` -> `pub(crate)`, `pub(crate)` -> `pub(super)`).
 * Returns `Map<structName, Map<fieldName, { oldVis, newVis }>>`.
 */
export function narrowedRustStructFields(beforeRoot, afterRoot) {
    const oldMap = collectRustStructFieldVis(beforeRoot),
        newMap = collectRustStructFieldVis(afterRoot),
        out = new Map();
    for (const [structName, newFields] of newMap) {
        const oldFields = oldMap.get(structName);
        if (!oldFields) continue;
        for (const [fieldName, newVis] of newFields) {
            if (!oldFields.has(fieldName)) continue;
            const oldVis = oldFields.get(fieldName);
            if (oldVis === newVis || !oldVis) continue;
            if (!out.has(structName)) out.set(structName, new Map());
            out.get(structName).set(fieldName, { oldVis, newVis });
        }
    }
    return out;
}

const RUST_AUTO_TRAITS = new Set(["Send", "Sync", "Unpin", "Sized", "RefUnwindSafe", "UnwindSafe", "Freeze"]);
const RUST_EXPLICIT_STD_TRAITS = new Set([
    "Copy",
    "Clone",
    "Default",
    "Debug",
    "PartialEq",
    "Eq",
    "PartialOrd",
    "Ord",
    "Hash",
    "Display",
    "Serialize",
    "Deserialize",
]);
const RUST_SUPERTRAITS = {
    Copy: ["Clone"],
    Eq: ["PartialEq"],
    PartialOrd: ["PartialEq"],
    Ord: ["PartialOrd", "Eq", "PartialEq"],
    Error: ["Debug", "Display"],
    BufRead: ["Read"],
    DerefMut: ["Deref"],
    BorrowMut: ["Borrow"],
    ExactSizeIterator: ["Iterator"],
    DoubleEndedIterator: ["Iterator"],
    FusedIterator: ["Iterator"],
    Fn: ["FnMut", "FnOnce"],
    FnMut: ["FnOnce"],
};
const RUST_KNOWN_CLOSED_BOUNDS = new Set([
    ...RUST_EXPLICIT_STD_TRAITS,
    "Error",
    "FromStr",
    "ToString",
    "AsRef",
    "AsMut",
    "Borrow",
    "BorrowMut",
    "Deref",
    "DerefMut",
    "Read",
    "Write",
    "BufRead",
    "Iterator",
    "ExactSizeIterator",
    "DoubleEndedIterator",
    "FusedIterator",
    "IntoIterator",
    "FromIterator",
    "Fn",
    "FnMut",
    "FnOnce",
    "Drop",
]);
const RUST_BUILTIN_NON_IMPL_ATTRS = new Set([
    "doc",
    "allow",
    "warn",
    "deny",
    "forbid",
    "expect",
    "cfg",
    "cfg_attr",
    "derive",
    "repr",
    "must_use",
    "deprecated",
    "non_exhaustive",
    "inline",
    "cold",
    "track_caller",
    "automatically_derived",
    "no_mangle",
    "export_name",
    "link_section",
    "used",
    "target_feature",
    "test",
    "ignore",
    "should_panic",
    "bench",
    "rustfmt",
    "clippy",
    "serde",
]);

/** Expands a set of Rust trait names with known stdlib supertraits (`Copy -> Clone`, `Error -> Debug, Display`). */
function expandRustTraitSet(traits) {
    const out = new Set(traits);
    const queue = [...out];
    while (queue.length) {
        const cur = queue.pop();
        for (const sup of RUST_SUPERTRAITS[cur] ?? []) {
            if (!out.has(sup)) {
                out.add(sup);
                queue.push(sup);
            }
        }
    }
    return out;
}

/** Finds declared supertrait names of a uniquely loaded project Rust trait `traitName`, or `{ found: false }`. */
function projectTraitSupertraits(traitName, after) {
    const nodes = (after?.linker?.repository?.named(traitName) ?? []).filter(
        (n) => n.kind === "interface" || n.kind === "trait",
    );
    if (nodes.length !== 1 || !after.files.has(nodes[0].path)) return { found: false, supers: [] };
    const root = after.tree(nodes[0].path);
    let decl = null;
    const walk = (n) => {
        if (decl || !n) return;
        if (n.type === "trait_item" && field(n, "name")?.text === traitName) {
            decl = n;
            return;
        }
        if (n === root || n.type === "mod_item" || n.type === "declaration_list") {
            for (const c of n.namedChildren) walk(c);
        }
    };
    walk(root);
    if (!decl) return { found: false, supers: [] };
    const bounds = decl.namedChildren.find((c) => c.type === "trait_bounds");
    return { found: true, supers: traitBoundNames(bounds) };
}

/**
 * Computes the complete supertrait closure for a caller's generic bounds `traits`.
 * Returns `{ closed: false }` whenever any bound is outside `RUST_KNOWN_CLOSED_BOUNDS` and not a uniquely loaded
 * project trait (fail-safe: external crate traits may carry arbitrary supertraits).
 */
export function resolveRustBoundClosure(traits, after = null) {
    const out = new Set();
    const queue = [...traits];
    let steps = 0;
    while (queue.length && steps++ < 32) {
        const cur = queue.pop();
        if (out.has(cur)) continue;
        out.add(cur);
        if (RUST_KNOWN_CLOSED_BOUNDS.has(cur)) {
            for (const sup of RUST_SUPERTRAITS[cur] ?? []) queue.push(sup);
            continue;
        }
        const proj = after ? projectTraitSupertraits(cur, after) : { found: false, supers: [] };
        if (!proj.found) return { closed: false, traits: out };
        for (const sup of proj.supers) queue.push(sup);
    }
    return { closed: queue.length === 0, traits: out };
}

/** True when `traitName` is a known explicit std trait or a project-declared trait (safe to check for absence). */
export function isKnownCheckableRustTrait(traitName, after) {
    if (!traitName || RUST_AUTO_TRAITS.has(traitName)) return false;
    if (RUST_EXPLICIT_STD_TRAITS.has(traitName)) return true;
    return (after?.linker?.repository?.named(traitName) ?? []).some(
        (n) => n.kind === "interface" || n.kind === "trait",
    );
}

/** Extracts concrete trait bound names from a Rust `trait_bounds` AST node, excluding lifetimes and auto-traits. */
function traitBoundNames(boundsNode) {
    const out = [];
    if (!boundsNode) return out;
    for (const c of named(boundsNode)) {
        if (c.type === "lifetime" || c.type === "removed_trait_bound") continue;
        const raw = c.type === "generic_type" ? (field(c, "type")?.text ?? "") : c.text;
        const name = raw.split("::").at(-1)?.trim();
        if (name && /^[A-Z][A-Za-z0-9_]*$/.test(name) && !RUST_AUTO_TRAITS.has(name)) out.push(name);
    }
    return out;
}

/** Extracts non-lifetime type parameters and their declared trait bounds (inline + `where`) on a Rust item. */
export function rustTypeParamBounds(declNode) {
    const tp = declNode && field(declNode, "type_parameters");
    if (!tp) return [];
    const params = [];
    for (const p of named(tp)) {
        if (p.type === "lifetime" || p.type === "const_parameter") continue;
        const name =
            p.type === "type_identifier"
                ? p.text
                : (field(p, "name")?.text ?? p.namedChildren.find((c) => c.type === "type_identifier")?.text);
        if (!name) continue;
        const boundsNode = p.namedChildren.find((c) => c.type === "trait_bounds");
        params.push({ index: params.length, name, bounds: new Set(traitBoundNames(boundsNode)) });
    }
    const whereClause = declNode.namedChildren.find((c) => c.type === "where_clause");
    if (whereClause) {
        const byName = new Map(params.map((p) => [p.name, p.bounds]));
        for (const pred of named(whereClause)) {
            if (pred.type !== "where_predicate") continue;
            const left = field(pred, "left")?.text?.trim();
            const target = left && byName.get(left);
            if (!target) continue;
            for (const b of traitBoundNames(field(pred, "bounds"))) target.add(b);
        }
    }
    return params;
}

/** Finds non-auto trait bounds newly added to type parameters of a Rust item (`[{ index, name, added }]`). */
export function addedRustGenericBounds(beforeDecl, afterDecl) {
    const oldP = rustTypeParamBounds(beforeDecl);
    const newP = rustTypeParamBounds(afterDecl);
    if (!oldP.length || newP.length < oldP.length) return [];
    const out = [];
    for (let i = 0; i < oldP.length; i++) {
        const oldExpanded = expandRustTraitSet(oldP[i].bounds);
        const added = [...newP[i].bounds].filter((b) => !oldExpanded.has(b));
        if (added.length) out.push({ index: i, name: newP[i].name, added });
    }
    return out;
}

/** Extracts `#[derive(...)]` trait names from attribute lines preceding a Rust struct/enum. */
function derivedTraitsIn(attrText) {
    const out = new Set();
    let hasCustomDerive = false;
    for (const m of attrText.matchAll(/#\[\s*(?:cfg_attr\s*\([^,]+,\s*)?derive\s*\(([^)]+)\)\s*\)?\s*\]/g)) {
        for (const raw of m[1].split(",")) {
            const name = raw.trim().split("::").at(-1);
            if (!name) continue;
            out.add(name);
            if (!RUST_EXPLICIT_STD_TRAITS.has(name)) hasCustomDerive = true;
        }
    }
    return { derived: expandRustTraitSet(out), hasCustomDerive };
}

/** True when Rust attribute lines contain a non-builtin attribute macro (e.g. `#[derive_where(Clone)]`, `#[educe(...)]`). */
function hasProcMacroAttr(attrText) {
    if (!attrText) return false;
    for (const m of attrText.matchAll(/#\[\s*([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)([^\]]*)\]/g)) {
        const firstSeg = m[1].split("::")[0];
        if (!RUST_BUILTIN_NON_IMPL_ATTRS.has(firstSeg)) return true;
        if (firstSeg === "cfg_attr") {
            const inner = /,\s*([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)/.exec(m[2]);
            if (inner && !RUST_BUILTIN_NON_IMPL_ATTRS.has(inner[1].split("::")[0])) return true;
        }
    }
    return false;
}

/**
 * Conservative check: returns `false` ONLY when concrete project struct/enum `structNode` provably does NOT
 * implement `traitName` (returns `true` whenever uncertain, derived, implemented, blanket-impl'd, or macro-generated).
 */
export function rustConcreteTypeHasTrait(structNode, traitName, after, blanketTraits) {
    if (!structNode || !traitName || RUST_AUTO_TRAITS.has(traitName) || blanketTraits?.has(traitName)) return true;
    if (!isKnownCheckableRustTrait(traitName, after)) return true;
    if (!after.files.has(structNode.path) || !structNode.span) return true;
    const text = after.text(structNode.path) ?? "";
    const startLine = Number(/\d+/.exec(structNode.span)?.[0] ?? 0);
    const attrs = startLine ? leadingAttributes(text.split("\n"), startLine) : "";
    const { derived, hasCustomDerive } = derivedTraitsIn(attrs);
    if (derived.has(traitName) || hasCustomDerive || hasProcMacroAttr(attrs)) return true;
    const structName = structNode.name.split(".").at(-1);
    if (after.linker.evaluator.parents(structNode).some((p) => p?.node && p.node.name.split(".").at(-1) === traitName))
        return true;
    // Check explicit `impl ... Trait for Struct` across loaded Rust files.
    const implRe = new RegExp(
        `\\bimpl(?:\\s*<[^>]*>)?\\s+(?:[\\w:]+::)?${escapeRegExp(traitName)}(?:\\s*<[^>]*>)?\\s+for\\s+(?:&(?:'\\w+\\s+)?(?:mut\\s+)?)?${escapeRegExp(structName)}\\b`,
    );
    for (const fPath of after.files.keys()) {
        if (fPath.endsWith(".rs") && implRe.test(after.text(fPath) ?? "")) return true;
    }
    // Conservative guard: if a macro invocation in the struct's file mentions `structName`, it might generate `impl`.
    if (new RegExp(`[A-Za-z_]\\w*!\\s*[({\\[][^)}\\]\\n]{0,120}\\b${escapeRegExp(structName)}\\b`).test(text))
        return true;
    return false;
}
