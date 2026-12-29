/**
 * Luau-specific static-analysis guards for drift checks:
 * 1. Explicit type-cast re-export boundaries (`foo = Mod.foo :: <...>(...) -> ...`) seal a function's
 *    signature at the barrel module so downstream callers do not inherit internal parameter changes.
 * 2. Untyped `: any` / `(require :: any)` receivers suppress static signature mismatches (like TS `any`).
 * 3. Unmapped Roblox DataModel `@root/<Service>` requires when `default.project.json` defines a pure
 *    library tree without `<Service>` cannot be statically signature-checked by `luau-lsp`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { field } from "../graph/types/nodes.js";
import { tryFsCall } from "../util/fs.js";
import { escapeRegExp } from "../util/spans.js";

const DEFAULT_PROJECT_SERVICES = new Map();

/**
 * Reads `default.project.json` in `root` and returns `{ exists, services: Set<string> }` for top-level
 * DataModel service keys under `tree` (e.g. `ReplicatedStorage`, `ServerStorage`).
 */
export function defaultProjectServices(root) {
    if (!root) return { exists: false, services: new Set() };
    if (DEFAULT_PROJECT_SERVICES.has(root)) return DEFAULT_PROJECT_SERVICES.get(root);
    const file = join(root, "default.project.json");
    if (!existsSync(file)) {
        const res = { exists: false, services: new Set() };
        DEFAULT_PROJECT_SERVICES.set(root, res);
        return res;
    }
    let parsed = null;
    try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
        parsed = null;
    }
    const services = new Set();
    if (parsed?.tree && typeof parsed.tree === "object") {
        for (const key of Object.keys(parsed.tree)) {
            if (!key.startsWith("$")) services.add(key);
        }
    }
    const res = { exists: Boolean(parsed), services };
    DEFAULT_PROJECT_SERVICES.set(root, res);
    return res;
}

/**
 * True if `barrelText` re-exports `name` with an explicit Luau type cast (`::`), e.g.:
 *   `encode = Mod.encode :: <C>(a: C, ...) -> buffer`
 *   `encode = encode :: (...) -> ...`
 */
export function hasTypeCastReexport(barrelText, name) {
    if (!barrelText || !name || !barrelText.includes("::")) return false;
    const esc = escapeRegExp(name);
    return new RegExp(`(?:^|[{,;\\n])\\s*${esc}\\s*=\\s*(?:[A-Za-z_]\\w*\\.)*${esc}\\s*::`).test(barrelText);
}

/**
 * Returns the set of files that `callerFile` directly imports according to its raw extraction edges
 * (as opposed to transitive barrel-expanded `imports` emitted during call resolution).
 */
export function directLuauImportSpecifiers(project, callerFile) {
    const file = project.files.get(callerFile);
    if (!file?.rawEdges?.length) return [];
    return file.rawEdges.filter((e) => e.relation === "imports" && e.specifier).map((e) => e.specifier);
}

/** True if `callerFile` has a direct raw import whose basename/target points at `targetPath`. */
export function directlyImportsTarget(project, callerFile, targetPath) {
    const stem = targetPath
        .split("/")
        .at(-1)
        .replace(/\.luau?$/, "");
    const dirStem = stem === "init" ? targetPath.split("/").at(-2) : stem;
    for (const spec of directLuauImportSpecifiers(project, callerFile)) {
        const clean = spec.replace(/\.luau?$/, "").replace(/\/init$/, "");
        const last = clean.split("/").at(-1);
        if (last === stem || (stem === "init" && last === dirStem)) return true;
    }
    return false;
}

/**
 * True if `callerFile` does NOT directly import `targetPath`, and every barrel file that both imports
 * `targetPath` and is imported by `callerFile` re-exports `fnName` with an explicit `::` type cast.
 */
export function isSealedByBarrelCast(project, callerFile, targetPath, fnName) {
    if (callerFile === targetPath || directlyImportsTarget(project, callerFile, targetPath)) return false;
    // Find barrel files that directly reference/import `targetPath` and are imported by `callerFile`.
    const callerImports = new Set(
        project.luauLinks
            .filter(({ source, relation }) => relation === "imports" && source.split("#", 1)[0] === callerFile)
            .map(({ target }) => target),
    );
    const barrels = [];
    for (const imp of callerImports) {
        if (imp === targetPath || imp === callerFile) continue;
        const text = project.text(imp);
        if (text && hasTypeCastReexport(text, fnName)) barrels.push(imp);
    }
    return barrels.length > 0;
}

/** Extracts the base receiver identifier of a Luau call node (`Api.encode(...)` -> `"Api"`). */
function luauCallReceiver(call) {
    const node = call?.node;
    if (!node) return null;
    const called = field(node, "name") ?? node.namedChildren[0];
    if (!called) return null;
    if (called.type === "dot_index_expression" || called.type === "method_index_expression") {
        const recv = field(called, "table") ?? called.namedChildren[0];
        if (recv?.type === "identifier") return recv.text;
    }
    return null;
}

/**
 * True if a Luau receiver variable is explicitly typed `: any` or loaded via `(require :: any)(...)`,
 * including 1-hop `local Shared: any = ...; local Api = Shared.Api`.
 */
export function isLuauAnyReceiver(source, call) {
    const recv = luauCallReceiver(call);
    if (!recv || !source) return false;
    const esc = escapeRegExp(recv);
    // `local Api: any = ...` or `local Api = (require :: any)(...)` or `local Api = ... :: any`
    const directAny = new RegExp(
        `\\blocal\\s+${esc}\\s*:\\s*any\\b|\\blocal\\s+${esc}\\s*=\\s*(?:\\(\\s*require\\s*::\\s*any\\s*\\)|[^\\n]*::\\s*any\\b)`,
    );
    if (directAny.test(source)) return true;
    // 1-hop: `local Api = Shared.Api` where `Shared` is `: any` or `(require :: any)`
    const aliasM = new RegExp(`\\blocal\\s+${esc}\\s*=\\s*([A-Za-z_]\\w*)\\.[A-Za-z_]\\w*`).exec(source);
    if (aliasM) {
        const base = escapeRegExp(aliasM[1]);
        if (
            new RegExp(
                `\\blocal\\s+${base}\\s*:\\s*any\\b|\\blocal\\s+${base}\\s*=\\s*(?:\\(\\s*require\\s*::\\s*any\\s*\\)|[^\\n]*::\\s*any\\b)`,
            ).test(source)
        )
            return true;
    }
    return false;
}

/**
 * True if `callerFile` only reaches the target through `@root/<Service>/...` DataModel requires whose
 * `<Service>` is NOT mapped in `default.project.json` (so `luau-lsp` treats the require as opaque `Instance`).
 */
export function isUnmappedRojoServiceCaller(root, project, callerFile) {
    const info = defaultProjectServices(root);
    if (!info.exists) return false;
    const specs = directLuauImportSpecifiers(project, callerFile);
    if (!specs.length) return false;
    // If the file has ANY relative, `@self`, or mapped require, static checking applies.
    let sawUnmappedService = false;
    for (const spec of specs) {
        const m = /^@root\/([^/]+)\//.exec(spec);
        if (!m) return false;
        if (info.services.has(m[1])) return false;
        sawUnmappedService = true;
    }
    return sawUnmappedService;
}

/**
 * Finds fields removed from exported Luau table types (`export type Writer = { buf: buffer, ... }`),
 * returning `[{ typeName, removedFields: string[] }]`.
 */
export function removedLuauTypeFields(beforeText, afterText) {
    const parseTypes = (text) => {
        const map = new Map();
        const re = /^\s*export\s+type\s+([A-Za-z_]\w*)(?:<[^>\n]*>)?\s*=\s*\{/gm;
        for (const m of text.matchAll(re)) {
            const name = m[1];
            let depth = 1,
                i = m.index + m[0].length;
            const start = i;
            while (i < text.length && depth > 0) {
                if (text[i] === "{") depth++;
                else if (text[i] === "}") depth--;
                i++;
            }
            if (depth !== 0) continue;
            const body = text.slice(start, i - 1);
            const fields = new Set();
            // Extract top-level fields inside `{ ... }` (handles both single-line and multi-line table types).
            let bd = 0,
                cur = "";
            const flush = () => {
                const trimmed = cur.replace(/--[^\n]*/g, "").trim();
                const fm = /^(?:(?:read|write)\s+)?([A-Za-z_]\w*)\s*:/.exec(trimmed);
                if (fm) fields.add(fm[1]);
                cur = "";
            };
            for (const ch of body) {
                if (ch === "{" || ch === "(") {
                    bd++;
                    cur += ch;
                } else if (ch === "}" || ch === ")") {
                    bd--;
                    cur += ch;
                } else if (bd === 0 && (ch === "," || ch === ";" || ch === "\n")) {
                    flush();
                } else {
                    cur += ch;
                }
            }
            flush();
            if (fields.size) map.set(name, fields);
        }
        return map;
    };
    const oldTypes = parseTypes(beforeText),
        newTypes = parseTypes(afterText);
    const out = [];
    for (const [typeName, oldFields] of oldTypes) {
        const curFields = newTypes.get(typeName);
        if (!curFields) continue;
        const removed = [...oldFields].filter((f) => !curFields.has(f));
        if (removed.length) out.push({ typeName, removedFields: removed });
    }
    return out;
}

/** Indexes functions in `beforeText` that return or accept any of `typeNames`. */
function indexLuauTypeFunctions(beforeText, typeNames) {
    const retFns = new Map();
    for (const m of beforeText.matchAll(
        /^\s*(?:local\s+)?function\s+(?:[A-Za-z_]\w*[.:])?([A-Za-z_]\w*)(?:<[^>\n]*>)?\s*\([^)]*\)\s*:\s*([A-Za-z_]\w*)/gm,
    )) {
        if (typeNames.has(m[2])) retFns.set(m[1], m[2]);
    }
    const paramFns = new Map();
    for (const m of beforeText.matchAll(
        /^\s*(?:local\s+)?function\s+(?:[A-Za-z_]\w*[.:])?([A-Za-z_]\w*)(?:<[^>\n]*>)?\s*\(([^)]*)\)/gm,
    )) {
        m[2].split(",").forEach((p, idx) => {
            const tm = /:\s*([A-Za-z_]\w*)\s*$/.exec(p.trim());
            if (!tm || !typeNames.has(tm[1])) return;
            if (!paramFns.has(m[1])) paramFns.set(m[1], []);
            paramFns.get(m[1]).push({ idx, typeName: tm[1] });
        });
    }
    return { retFns, paramFns };
}

/** Indexes exported Luau table types whose fields hold arrays/tables of any `typeNames` (`channels: { PlannedChannel }`). */
function indexLuauContainerFields(beforeText, typeNames) {
    const containers = new Map();
    const re = /^\s*(?:export\s+)?type\s+([A-Za-z_]\w*)(?:<[^>\n]*>)?\s*=\s*\{/gm;
    for (const m of beforeText.matchAll(re)) {
        const containerName = m[1];
        let depth = 1,
            i = m.index + m[0].length;
        const start = i;
        while (i < beforeText.length && depth > 0) {
            if (beforeText[i] === "{") depth++;
            else if (beforeText[i] === "}") depth--;
            i++;
        }
        if (depth !== 0) continue;
        const body = beforeText.slice(start, i - 1);
        let bd = 0,
            cur = "";
        const flush = () => {
            const trimmed = cur.replace(/--[^\n]*/g, "").trim();
            const fm =
                /^(?:(?:read|write)\s+)?([A-Za-z_]\w*)\s*:\s*\{\s*(?:\[[^\]]+\]\s*:\s*)?([A-Za-z_]\w*)\s*\}/.exec(
                    trimmed,
                );
            if (fm && typeNames.has(fm[2])) {
                if (!containers.has(containerName)) containers.set(containerName, []);
                containers.get(containerName).push({ field: fm[1], elemType: fm[2] });
            }
            cur = "";
        };
        for (const ch of body) {
            if (ch === "{" || ch === "(") {
                bd++;
                cur += ch;
            } else if (ch === "}" || ch === ")") {
                bd--;
                cur += ch;
            } else if (bd === 0 && (ch === "," || ch === ";" || ch === "\n")) {
                flush();
            } else {
                cur += ch;
            }
        }
        flush();
    }
    return containers;
}

/** Collects variables in `source` typed as `typeName` via annotations, return values, argument positions, or container iteration. */
function collectTypedLuauVars(source, typeName, retFns, paramFns, containerFields = new Map()) {
    const vars = new Set();
    const typePat = `(?:[A-Za-z_]\\w*\\.)?${escapeRegExp(typeName)}`;
    for (const m of source.matchAll(new RegExp(`\\b([A-Za-z_]\\w*)\\s*:\\s*${typePat}(?!\\w)`, "g"))) vars.add(m[1]);
    for (const [fn, retT] of retFns) {
        if (retT !== typeName) continue;
        const re = new RegExp(
            `\\blocal\\s+([A-Za-z_]\\w*)\\s*=\\s*(?:[A-Za-z_]\\w*[.:])?${escapeRegExp(fn)}\\s*\\(`,
            "g",
        );
        for (const m of source.matchAll(re)) vars.add(m[1]);
    }
    for (const [fn, slots] of paramFns) {
        for (const { idx, typeName: slotT } of slots) {
            if (slotT !== typeName) continue;
            const re = new RegExp(`(?:[A-Za-z_]\\w*[.:])?${escapeRegExp(fn)}\\s*\\(([^\\n)]+)\\)`, "g");
            for (const m of source.matchAll(re)) {
                const arg = m[1].split(",").map((a) => a.trim())[idx];
                if (arg && /^[A-Za-z_]\w*$/.test(arg)) vars.add(arg);
            }
        }
    }
    // 1-hop container propagation: `local planned = Network.planSchema(s); for _, ch in planned.channels do`
    for (const [containerName, fields] of containerFields) {
        const relevant = fields.filter((f) => f.elemType === typeName);
        if (!relevant.length) continue;
        const cVars = collectTypedLuauVars(source, containerName, retFns, paramFns);
        if (!cVars.size) continue;
        const cPat = [...cVars].map(escapeRegExp).join("|");
        for (const { field: fld } of relevant) {
            const fPat = escapeRegExp(fld);
            for (const m of source.matchAll(
                new RegExp(
                    `\\bfor\\s+[A-Za-z_]\\w*\\s*,\\s*([A-Za-z_]\\w*)\\s+in\\s+(?:ipairs|pairs)?\\(?\\s*(?:${cPat})\\.${fPat}\\b`,
                    "g",
                ),
            ))
                vars.add(m[1]);
            for (const m of source.matchAll(
                new RegExp(`\\blocal\\s+([A-Za-z_]\\w*)\\s*=\\s*(?:${cPat})\\.${fPat}\\s*\\[`, "g"),
            ))
                vars.add(m[1]);
        }
    }
    return vars;
}

/** Scans table literals assigned to typed Luau variables for removed fields. */
function scanLuauRemovedFieldLiterals(source, file, typeName, vars, removedFields, results) {
    const litAssignVars = [...vars].map(escapeRegExp).join("|");
    const declRe = new RegExp(`\\blocal\\s+(?:${litAssignVars})(?:\\s*:\\s*[^=\\n]+)?\\s*=\\s*\\{`, "g");
    for (const m of source.matchAll(declRe)) {
        let depth = 1,
            pos = m.index + m[0].length;
        const startPos = pos;
        while (pos < source.length && depth > 0) {
            if (source[pos] === "{") depth++;
            else if (source[pos] === "}") depth--;
            pos++;
        }
        const block = source.slice(startPos, pos);
        for (const rf of removedFields) {
            const fm = new RegExp(`(?:^|[{,;\\n])\\s*(${escapeRegExp(rf)})\\s*=`).exec(block);
            if (!fm) continue;
            const line = source.slice(0, startPos + fm.index).split("\n").length;
            results.push({ file, line, name: rf, symbol: `${typeName}.${rf}`, reason: "is gone" });
        }
    }
}

/**
 * Finds Luau callers that access a removed field on a value typed as `typeName` (via parameter/local
 * type annotations `: TypeName` / `: Mod.TypeName` or functions in `path` returning `TypeName`) or pass
 * a table literal containing the removed field to a `: TypeName` slot.
 */
export function findLuauRemovedFieldUses(before, path, beforeText, removedTypes) {
    if (!removedTypes.length) return [];
    const results = [];
    const typeNames = new Set(removedTypes.map((t) => t.typeName));
    const containerFields = indexLuauContainerFields(beforeText, typeNames);
    const allTypeNames = new Set([...typeNames, ...containerFields.keys()]);
    const { retFns, paramFns } = indexLuauTypeFunctions(beforeText, allTypeNames);
    const candidateFiles = new Set([
        ...before.users,
        ...before.luauLinks
            .filter(({ target }) => target === path || target.startsWith(`${path}#`))
            .map(({ source }) => source.split("#", 1)[0]),
    ]);
    candidateFiles.delete(path);

    for (const file of candidateFiles) {
        const source = tryFsCall(null, () => before.text(file));
        if (!source) continue;
        const lines = source.split("\n");
        for (const { typeName, removedFields } of removedTypes) {
            const vars = collectTypedLuauVars(source, typeName, retFns, paramFns, containerFields);
            if (!vars.size) continue;
            const varRe = new RegExp(
                `\\b(?:${[...vars].map(escapeRegExp).join("|")})\\s*\\.\\s*(${removedFields.map(escapeRegExp).join("|")})(?!\\w)`,
            );
            for (let i = 0; i < lines.length; i++) {
                const hit = varRe.exec(lines[i].replace(/--.*$/, ""));
                if (hit)
                    results.push({
                        file,
                        line: i + 1,
                        name: hit[1],
                        symbol: `${typeName}.${hit[1]}`,
                        reason: "is gone",
                    });
            }
            scanLuauRemovedFieldLiterals(source, file, typeName, vars, removedFields, results);
        }
    }
    return results;
}

/** Returns the function name if a Luau module returns a single local function directly (`return generate`). */
export function defaultReturnedLuauFunction(text) {
    if (!text) return null;
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i].replace(/--.*$/, "").trim();
        if (!trimmed) continue;
        const m = /^return\s+([A-Za-z_]\w*)\s*$/.exec(trimmed);
        return m ? m[1] : null;
    }
    return null;
}
