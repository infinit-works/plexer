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

/** Module directory prefix for a Rust file (`src/sub.rs` and `src/sub/mod.rs` -> `src/sub/`). */
function rustModulePrefix(path) {
    return path.replace(/(?:(?:^|(?<=\/))(?:lib|main|mod)|(?<=\w))\.rs$/, "").replace(/\/?$/, "/");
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

/**
 * True when a Rust item with restricted visibility (`pub(crate)`, `pub(super)`, `pub(in ...)`)
 * at `nodePath` is inaccessible from `callerPath`.
 */
export function isRustRestrictedPubHidden(callerPath, nodePath, signature, repository = null) {
    if (!callerPath || !nodePath || callerPath === nodePath || !isRestrictedRustPub(signature)) return false;
    const callerPkg = rustCratePrefix(callerPath);
    const nodePkg = rustCratePrefix(nodePath);
    if (callerPkg !== nodePkg) return true;

    const hasLib = hasRustLibCrate(nodePkg, repository);
    const callerUnit = rustCompilationUnit(callerPath, hasLib);
    const nodeUnit = rustCompilationUnit(nodePath, hasLib);
    if (callerUnit !== nodeUnit) {
        // Two files in the same non-lib target directory (`tests/`, `examples/`, `benches/`, `src/bin/`)
        // can only reference each other via `mod` inside one crate (e.g. `tests/common/mod.rs`).
        const sameTargetDir = ["tests/", "examples/", "benches/", "src/bin/"].some(
            (dir) => callerPath.startsWith(`${nodePkg}${dir}`) && nodePath.startsWith(`${nodePkg}${dir}`),
        );
        const mainOwnsNode = callerPath === `${nodePkg}src/main.rs` && isOwnedByMainBin(nodePkg, nodePath, repository);
        const mainOwnsCaller =
            nodePath === `${nodePkg}src/main.rs` && isOwnedByMainBin(nodePkg, callerPath, repository);
        if (!sameTargetDir && !mainOwnsNode && !mainOwnsCaller) return true;
    }

    const visM = /\bpub\s*\(\s*([^)]+)\s*\)/.exec(signature ?? "");
    const vis = visM?.[1]?.replace(/\s+/g, " ").trim() ?? "";
    if (!vis || vis === "crate" || vis === "in crate") return false;

    const nodeMod = rustModulePrefix(nodePath);
    const callerMod = rustModulePrefix(callerPath);
    const srcRoot = nodePath.startsWith(`${nodePkg}src/`) ? `${nodePkg}src/` : nodePkg;
    const parentOf = (mod) => (mod.length <= srcRoot.length ? srcRoot : mod.replace(/[^/]+\/$/, ""));

    if (vis === "super" || vis === "in super") {
        const allowed = parentOf(nodeMod);
        return !callerMod.startsWith(allowed);
    }
    if (vis === "in self") return !callerMod.startsWith(nodeMod);
    if (vis.startsWith("in ")) {
        const target = vis.slice(3).trim();
        if (target.startsWith("crate::")) {
            const segs = target.slice(7).split("::").filter(Boolean);
            if (!segs.length || !segs.every((s) => /^[A-Za-z_]\w*$/.test(s))) return false;
            const allowed = `${srcRoot}${segs.join("/")}/`;
            // Soundness guard: `pub(in ...)` must be an ancestor module of `nodePath`.
            return nodeMod.startsWith(allowed) && !callerMod.startsWith(allowed);
        }
        if (/^super(?:::super)*$/.test(target)) {
            let allowed = nodeMod;
            for (let i = 0; i < target.split("::").length; i++) allowed = parentOf(allowed);
            return !callerMod.startsWith(allowed);
        }
    }
    return false;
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
