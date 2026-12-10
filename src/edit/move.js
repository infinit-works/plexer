import { execFileSync } from "node:child_process";
import {
    copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
    readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { invalidateGraphCaches } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { ARTIFACT_LINK_RELATIONS, isArtifactNode } from "../context/symbol-query.js";
import { buildGraph } from "../graph/build.js";
import { inspectSyntaxErrorsSync } from "../graph/ast-guard.js";
export { warmAstGuardGrammars as warmMoveGrammars } from "../graph/ast-guard.js";
import { readJson, tryRealpath, tryUnlinkSync } from "../util/fs.js";
import { toPosixPath as toPosix } from "../util/paths.js";
import { escapeRegExp, isOutsideRelativePath, resolveSafeRepoFile } from "../util/spans.js";

const CONFLICT_MARKER_RE = /^(?:<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/m;
const ARTIFACT_REWRITE_RELATIONS = new Set([...ARTIFACT_LINK_RELATIONS, "schema_link"]);
const SPEC_RE = /(\b(?:import|export)\s+(?:type\s+)?(?!function\b|async\b|class\b|const\b|let\b|var\b|default\b|interface\b|enum\b)[^;()="'`]*?\bfrom\s+|\bimport\s+|\b(?:import|require(?:\s*\.\s*resolve)?|(?:vi|jest)\s*\.\s*(?:mock|doMock))\s*\(\s*)(["'])([^"'\r\n]+)\2/g;
const REGEX_PRECEDING_KEYWORDS = new Set(["return", "case", "throw", "typeof", "in", "of", "void", "delete", "new", "yield", "await", "else", "do"]);
const BARREL_EXT_RE = /\/index\.(?:mts|cts|mjs|cjs|tsx?|jsx?)$/i;
const ROBLOX_SERVICES = Object.freeze([
    "ReplicatedStorage", "ServerScriptService", "ServerStorage",
    "StarterGui", "StarterPlayer", "StarterPlayerScripts", "StarterCharacterScripts", "Workspace",
]);
const ROBLOX_SERVICE_SET = new Set(ROBLOX_SERVICES);
const ROBLOX_SERVICE_ALTS = ROBLOX_SERVICES.join("|");
const ROBLOX_CHAIN_RE = new RegExp(
    `(?:game\\s*:\\s*GetService\\s*\\(\\s*(["'])(${ROBLOX_SERVICE_ALTS})\\1\\s*\\)|game\\s*\\.\\s*(${ROBLOX_SERVICE_ALTS})|\\b(${ROBLOX_SERVICE_ALTS}|script)\\b)`
    + `((?:\\s*\\.\\s*[A-Za-z_][A-Za-z0-9_]*|\\s*\\[\\s*["'][^"'\\r\\n]+["']\\s*\\]|\\s*:\\s*(?:WaitForChild|FindFirstChild)\\s*\\(\\s*["'][^"'\\r\\n]+["'](?:\\s*,\\s*[^)\\r\\n]+)?\\s*\\))+)`,
    "g",
);
const ROBLOX_STEP_RE = /\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)|\s*\[\s*(["'])([^"'\r\n]+)\2\s*\]|\s*:\s*(WaitForChild|FindFirstChild)\s*\(\s*(["'])([^"'\r\n]+)\5(\s*,\s*[^)\r\n]+)?\s*\)/g;
const keepNl = (c) => (c === "\n" || c === "\r" ? c : " ");

function computeRelativeSpecifier(fromFileRel, toFileRel, keepExt = true) {
    let rel = posix.relative(posix.dirname(toPosix(fromFileRel)), toPosix(toFileRel));
    if (!rel.startsWith(".")) rel = `./${rel}`;
    return keepExt ? rel : rel.replace(/\.(?:mts|cts|mjs|cjs|tsx?|jsx?|luau|lua|py)$/i, "");
}

function commonPrefixLen(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
}

function computeRobloxScriptRequireSegments(fromFileRel, toFileRel) {
    const fromParts = toPosix(fromFileRel).split("/"), toParts = toPosix(toFileRel).split("/");
    toParts[toParts.length - 1] = toParts[toParts.length - 1].replace(/\.(?:luau|lua)$/i, "");
    const isFromInit = /^init\.(?:luau|lua)$/i.test(fromParts[fromParts.length - 1]);
    if (toParts[toParts.length - 1] === "init" && toParts.length > 1) toParts.pop();
    const fromDir = fromParts.slice(0, -1), common = commonPrefixLen(fromDir, toParts);
    const parentCount = fromDir.length - common + (isFromInit ? 0 : 1);
    return [...Array(parentCount).fill("Parent"), ...toParts.slice(common)];
}

function formatRobloxDotStep(seg) {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg) ? `.${seg}` : `["${seg}"]`;
}

function stripLuauModuleParts(fileRel) {
    const parts = toPosix(fileRel).split("/").filter(Boolean);
    if (parts.length === 0) return [];
    parts[parts.length - 1] = parts[parts.length - 1].replace(/\.(?:luau|lua)$/i, "");
    if (parts[parts.length - 1] === "init" && parts.length > 1) parts.pop();
    return parts;
}

function readRojoServiceMounts(rootDir) {
    const projPath = join(rootDir, "default.project.json");
    if (!existsSync(projPath)) return [];
    const parsed = readJson(projPath);
    const tree = parsed?.tree;
    if (!tree || typeof tree !== "object") return [];
    const mounts = [];
    const walk = (node, service, segs) => {
        if (!node || typeof node !== "object") return;
        if (typeof node.$path === "string" && service) {
            const fsPrefix = toPosix(node.$path).replace(/^\.\//, "").replace(/\/+$/, "");
            if (fsPrefix) mounts.push({ service, serviceSegs: segs, fsPrefix });
        }
        for (const [k, v] of Object.entries(node)) {
            if (k.startsWith("$") || !v || typeof v !== "object") continue;
            if (!service && ROBLOX_SERVICE_SET.has(k)) walk(v, k, []);
            else if (service) walk(v, service, [...segs, k]);
        }
    };
    walk(tree, null, []);
    mounts.sort((a, b) => b.fsPrefix.length - a.fsPrefix.length);
    return mounts;
}

function resolveRobloxServicePaths(fileRel, rojoMounts = []) {
    const results = [];
    const norm = toPosix(fileRel).replace(/^\.\//, "");
    for (const m of rojoMounts) {
        if (norm === m.fsPrefix || norm.startsWith(`${m.fsPrefix}/`)) {
            const restRel = norm === m.fsPrefix ? "" : norm.slice(m.fsPrefix.length + 1);
            const restParts = restRel ? stripLuauModuleParts(restRel) : [];
            const segs = [...m.serviceSegs, ...restParts];
            if (segs.length > 0) results.push({ service: m.service, segs });
        }
    }
    const parts = stripLuauModuleParts(norm);
    for (let i = 0; i < parts.length; i++) {
        if (ROBLOX_SERVICE_SET.has(parts[i]) && i + 1 < parts.length) {
            results.push({ service: parts[i], segs: parts.slice(i + 1) });
        }
    }
    return results;
}

function splitPyModParentLeaf(modSpec, allowRoot = false) {
    if (!modSpec) return null;
    if (modSpec.startsWith(".")) {
        const m = /^(\.+)(.+)$/.exec(modSpec);
        if (!m) return null;
        const parts = m[2].split(".");
        const leaf = parts.pop();
        if (!leaf) return null;
        return { parent: m[1] + parts.join("."), leaf };
    }
    const parts = modSpec.split(".");
    if (parts.length < 2) return allowRoot && parts[0] ? { parent: "", leaf: parts[0] } : null;
    const leaf = parts.pop();
    return { parent: parts.join("."), leaf };
}

function registerPyFromEntry(pyFromMap, oldInfo, newInfo) {
    if (!oldInfo || !newInfo || !oldInfo.parent || !oldInfo.leaf) return;
    if (oldInfo.parent === newInfo.parent && oldInfo.leaf === newInfo.leaf) return;
    if (!pyFromMap.has(oldInfo.parent)) pyFromMap.set(oldInfo.parent, new Map());
    const byLeaf = pyFromMap.get(oldInfo.parent);
    if (!byLeaf.has(oldInfo.leaf)) byLeaf.set(oldInfo.leaf, { newParent: newInfo.parent, newLeaf: newInfo.leaf });
}

function computePythonRelativeModuleSpec(fromFileRel, toFileRel) {
    const fromDir = toPosix(fromFileRel).split("/").slice(0, -1), toParts = toPosix(toFileRel).split("/");
    const toLast = toParts[toParts.length - 1].replace(/\.pyi?$/i, "");
    if (toLast === "__init__" && toParts.length > 1) toParts.pop(); else toParts[toParts.length - 1] = toLast;
    const common = commonPrefixLen(fromDir, toParts);
    return `${".".repeat(fromDir.length - common + 1)}${toParts.slice(common).join(".")}`;
}

function registerRelativeSpecifierPairs(specMap, fromOld, toOld, fromNew, toNew) {
    const oldExt = computeRelativeSpecifier(fromOld, toOld, true), oldNoExt = computeRelativeSpecifier(fromOld, toOld, false);
    const newExt = computeRelativeSpecifier(fromNew, toNew, true), newNoExt = computeRelativeSpecifier(fromNew, toNew, false);
    const pairs = [[oldExt, newExt], [oldNoExt, newNoExt]];
    if (/\.(?:ts|tsx|mts|cts)$/i.test(toOld) && /\.(?:ts|tsx|mts|cts)$/i.test(toNew)) {
        pairs.push([oldExt.replace(/\.([mc])?ts(x)?$/i, ".$1js$2"), newExt.replace(/\.([mc])?ts(x)?$/i, ".$1js$2")]);
    }
    if (BARREL_EXT_RE.test(toOld)) {
        const toDir = (s) => s.replace(/\/index(?:\.[a-z0-9]+)?$/i, "") || ".";
        const oldBarrel = toDir(oldNoExt), newBarrel = BARREL_EXT_RE.test(toNew) ? toDir(newNoExt) : newNoExt;
        pairs.push([oldBarrel, newBarrel], [oldBarrel === "." ? "./" : (oldBarrel.endsWith("/") ? oldBarrel : `${oldBarrel}/`), newBarrel]);
    }
    for (const [o, n] of pairs) if (o && n && o !== n && !specMap.has(o)) specMap.set(o, n);
}

function registerImportRelation(ext, fromOld, toOld, fromNew, toNew, maps, includeAbsPy = false, rojoMounts = []) {
    const put = (m, k, v) => { if (k && v && k !== v && !m.has(k)) m.set(k, v); };
    registerRelativeSpecifierPairs(maps.spec, fromOld, toOld, fromNew, toNew);
    if ((ext === ".luau" || ext === ".lua") && (!includeAbsPy || /\.(?:luau|lua)$/i.test(toOld))) {
        const oldSegs = computeRobloxScriptRequireSegments(fromOld, toOld);
        const newSegs = computeRobloxScriptRequireSegments(fromNew, toNew);
        const oldExpr = "script" + oldSegs.map(formatRobloxDotStep).join("");
        const newExpr = "script" + newSegs.map(formatRobloxDotStep).join("");
        put(maps.rbx, oldExpr, newExpr);
        const oldScriptKey = `script/${oldSegs.join("/")}`;
        const newScriptKey = `script/${newSegs.join("/")}`;
        if (oldScriptKey !== newScriptKey && !maps.rbxSegs.has(oldScriptKey)) {
            maps.rbxSegs.set(oldScriptKey, { service: "script", segs: newSegs });
        }
        if (includeAbsPy) {
            const oldSvcPaths = resolveRobloxServicePaths(toOld, rojoMounts);
            const newSvcPaths = resolveRobloxServicePaths(toNew, rojoMounts);
            for (const o of oldSvcPaths) {
                const matchNew = newSvcPaths.find((n) => n.service === o.service) || newSvcPaths[0];
                if (!matchNew) continue;
                const oldKey = `${o.service}/${o.segs.join("/")}`;
                const newKey = `${matchNew.service}/${matchNew.segs.join("/")}`;
                if (oldKey !== newKey && !maps.rbxSegs.has(oldKey)) {
                    maps.rbxSegs.set(oldKey, { service: matchNew.service, segs: matchNew.segs });
                }
            }
        }
    }
    if (ext === ".py" && toOld.endsWith(".py")) {
        if (includeAbsPy) {
            const stripPy = (p) => p.replace(/\/__init__\.py$/i, "").replace(/\.py$/i, "").replace(/\//g, ".");
            const oldAbs = stripPy(toOld), newAbs = stripPy(toNew);
            put(maps.py, oldAbs, newAbs);
            registerPyFromEntry(maps.pyFrom, splitPyModParentLeaf(oldAbs, false), splitPyModParentLeaf(newAbs, true));
            if (toOld.startsWith("src/")) {
                const oldNoSrc = stripPy(toOld.slice(4));
                const newNoSrc = toNew.startsWith("src/") ? stripPy(toNew.slice(4)) : newAbs;
                put(maps.py, oldNoSrc, newNoSrc);
                registerPyFromEntry(maps.pyFrom, splitPyModParentLeaf(oldNoSrc, false), splitPyModParentLeaf(newNoSrc, true));
            }
        }
        const oldRel = computePythonRelativeModuleSpec(fromOld, toOld);
        const newRel = computePythonRelativeModuleSpec(fromNew, toNew);
        put(maps.py, oldRel, newRel);
        registerPyFromEntry(maps.pyFrom, splitPyModParentLeaf(oldRel, false), splitPyModParentLeaf(newRel, false));
    }
}

function scanQuotedLine(line, limit, onUnquoted) {
    let inQuote = null;
    for (let i = 0; i < limit; i++) {
        const ch = line[i];
        if (inQuote) { if (ch === "\\") i += 1; else if (ch === inQuote) inQuote = null; continue; }
        if (ch === '"' || ch === "'" || ch === "`") { inQuote = ch; continue; }
        if (onUnquoted) { const hit = onUnquoted(i, ch); if (hit !== undefined) return hit; }
    }
    return Boolean(inQuote);
}

function splitCodeAndTrailingComment(line, isLuau, isPy) {
    const idx = scanQuotedLine(line, line.length, (i, ch) => {
        if ((isLuau && ch === "-" && line[i + 1] === "-") || (isPy && ch === "#") || (!isLuau && !isPy && ch === "/" && line[i + 1] === "/")) return i;
    });
    return typeof idx === "number" ? [line.slice(0, idx), line.slice(idx)] : [line, ""];
}

const isOffsetInsideQuotedString = (codeLine, targetOffset) => scanQuotedLine(codeLine, Math.min(targetOffset, codeLine.length));

function advanceMultilineLineState(line, state, isLuau, isPy) {
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (state.blockClose) {
            if (isLuau && line.startsWith(state.blockClose, i)) { i += state.blockClose.length - 1; state.blockClose = null; }
            else if (!isLuau && ch === "*" && line[i + 1] === "/") { i += 1; state.blockClose = null; }
        } else if (state.pyTriple) { if (line.startsWith(state.pyTriple, i)) { i += 2; state.pyTriple = null; } }
        else if (state.quote) { if (ch === "\\") i += 1; else if (ch === state.quote) state.quote = null; }
        else if (isPy && (line.startsWith('"""', i) || line.startsWith("'''", i))) { state.pyTriple = line.slice(i, i + 3); i += 2; }
        else if (isLuau && line.startsWith("--[[", i)) { state.blockClose = "]]"; i += 3; }
        else if (!isLuau && !isPy && ch === "/" && line[i + 1] === "*") { state.blockClose = "*/"; i += 1; }
        else if ((isLuau && ch === "-" && line[i + 1] === "-") || (isPy && ch === "#") || (!isLuau && !isPy && ch === "/" && line[i + 1] === "/")) break;
        else if (ch === '"' || ch === "'" || ch === "`") state.quote = ch;
    }
}

function scanJsBlockOrLineComment(raw, i, out) {
    const len = raw.length;
    if (raw[i + 1] === "/") {
        while (i < len && raw[i] !== "\n") { out[i] = raw[i] === "\r" ? "\r" : " "; i++; }
        if (i < len) out[i] = "\n";
        return i;
    }
    out[i] = " "; out[i + 1] = " "; i += 2;
    while (i < len) {
        if (raw[i] === "*" && raw[i + 1] === "/") { out[i] = " "; out[i + 1] = " "; return i + 1; }
        out[i] = keepNl(raw[i]); i++;
    }
    return i;
}

function scanJsStringLiteral(raw, i, out, stringSpans) {
    const ch = raw[i], len = raw.length, start = i, isTpl = ch === "`";
    out[i] = isTpl ? " " : ch; i++;
    while (i < len) {
        const c = raw[i];
        out[i] = isTpl ? keepNl(c) : c;
        if (c === "\\") { i++; if (i < len) out[i] = isTpl ? keepNl(raw[i]) : raw[i]; }
        else if (c === ch || (!isTpl && c === "\n")) break;
        i++;
    }
    if (!isTpl) stringSpans.push([start, Math.min(i + 1, len)]);
    return i;
}

function scanJsRegexLiteral(raw, i, out) {
    const start = i, len = raw.length;
    out[i] = " "; i++;
    let inClass = false;
    while (i < len) {
        const c = raw[i];
        if (c === "\n" || c === "\r") { out[start] = "/"; return -1; }
        out[i] = " ";
        if (c === "\\") { i++; if (i < len) out[i] = keepNl(raw[i]); }
        else if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) return i;
        i++;
    }
    out[start] = "/";
    return -1;
}

function maskJsLikeSource(raw) {
    const len = raw.length, out = new Array(len), stringSpans = [];
    let prevSig = "", prevWord = "";
    const isRegexCtx = () => !prevSig || "([{:;,=!?&|^~+*%<>\n-/".includes(prevSig) || REGEX_PRECEDING_KEYWORDS.has(prevWord);
    for (let i = 0; i < len; i++) {
        const ch = raw[i], next = raw[i + 1];
        if (ch === "/" && (next === "/" || next === "*")) { i = scanJsBlockOrLineComment(raw, i, out); continue; }
        if (ch === "`" || ch === '"' || ch === "'") { i = scanJsStringLiteral(raw, i, out, stringSpans); prevSig = ch; prevWord = ""; continue; }
        if (ch === "/" && isRegexCtx()) {
            const end = scanJsRegexLiteral(raw, i, out);
            if (end >= 0) { i = end; prevSig = "/"; prevWord = ""; continue; }
        }
        out[i] = ch;
        if (/[A-Za-z0-9_$]/.test(ch)) { prevWord = /[A-Za-z0-9_$]/.test(prevSig) ? prevWord + ch : ch; prevSig = ch; }
        else if (!/\s/.test(ch)) { prevSig = ch; prevWord = ""; }
        else if (ch === "\n" && prevSig && !")]}`'\"".includes(prevSig) && !/[A-Za-z0-9_$]/.test(prevSig)) { prevSig = "\n"; prevWord = ""; }
    }
    return { masked: out.join(""), stringSpans };
}

function isInsideStringSpan(spans, offset) {
    let lo = 0, hi = spans.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1, [s, e] = spans[mid];
        if (offset < s) hi = mid - 1;
        else if (offset >= e) lo = mid + 1;
        else return true;
    }
    return false;
}

function rewriteJsModuleSpecifiers(raw, specMap) {
    if (specMap.size === 0) return raw;
    const { masked, stringSpans } = maskJsLikeSource(raw), edits = [];
    for (const m of masked.matchAll(SPEC_RE)) {
        const offset = m.index ?? 0, spec = m[3];
        if (!specMap.has(spec) || isInsideStringSpan(stringSpans, offset)) continue;
        const start = offset + m[1].length + 1;
        edits.push({ start, end: start + spec.length, replacement: specMap.get(spec) });
    }
    if (edits.length === 0) return raw;
    let out = raw;
    for (let i = edits.length - 1; i >= 0; i--) out = out.slice(0, edits[i].start) + edits[i].replacement + out.slice(edits[i].end);
    return out;
}

function rewriteLuauRobloxChains(codePart, rbxSegMap) {
    if (!rbxSegMap || rbxSegMap.size === 0) return codePart;
    ROBLOX_CHAIN_RE.lastIndex = 0;
    return codePart.replace(ROBLOX_CHAIN_RE, (full, gsQuote, gsSvc, gameDotSvc, bareRoot, tail, off) => {
        if (isOffsetInsideQuotedString(codePart, off)) return full;
        const rootName = gsSvc || gameDotSvc || bareRoot;
        const rootExpr = full.slice(0, full.length - tail.length);
        const steps = [];
        ROBLOX_STEP_RE.lastIndex = 0;
        let sm;
        while ((sm = ROBLOX_STEP_RE.exec(tail)) !== null) {
            if (sm[1]) steps.push({ kind: "dot", name: sm[1], quote: '"', extra: "" });
            else if (sm[3]) steps.push({ kind: "bracket", name: sm[3], quote: sm[2], extra: "" });
            else if (sm[4]) steps.push({ kind: sm[4], name: sm[6], quote: sm[5], extra: sm[7] || "" });
        }
        if (steps.length === 0) return full;
        const key = `${rootName}/${steps.map((s) => s.name).join("/")}`;
        const target = rbxSegMap.get(key);
        if (!target) return full;

        let nextRoot = rootExpr;
        if (rootName !== "script" && target.service !== rootName) {
            if (gsSvc) nextRoot = rootExpr.replace(gsSvc, target.service);
            else if (gameDotSvc) nextRoot = rootExpr.replace(gameDotSvc, target.service);
            else nextRoot = target.service;
        }
        const nonParentSteps = steps.filter((s) => !(rootName === "script" && s.name === "Parent"));
        const lastNonParent = nonParentSteps[nonParentSteps.length - 1];
        const preferMethod = nonParentSteps.length > 0 && nonParentSteps.every((s) => s.kind === "WaitForChild" || s.kind === "FindFirstChild")
            ? nonParentSteps[0].kind
            : null;
        const quote = (lastNonParent?.quote) || '"';
        const formattedSteps = target.segs.map((seg, idx) => {
            if (rootName === "script" && seg === "Parent") return ".Parent";
            const origStep = steps[idx];
            const isLast = idx === target.segs.length - 1;
            const kind = preferMethod
                || (isLast && lastNonParent && (lastNonParent.kind === "WaitForChild" || lastNonParent.kind === "FindFirstChild") ? lastNonParent.kind : null)
                || (origStep && (origStep.kind === "WaitForChild" || origStep.kind === "FindFirstChild") ? origStep.kind : "dot");
            if (kind === "WaitForChild" || kind === "FindFirstChild") {
                const extra = isLast && lastNonParent?.extra ? lastNonParent.extra : "";
                return `:${kind}(${quote}${seg}${quote}${extra})`;
            }
            return formatRobloxDotStep(seg);
        });
        return `${nextRoot}${formattedSteps.join("")}`;
    });
}

function rewritePyFromImportLine(codePart, pyFromMap, eol) {
    if (!pyFromMap || pyFromMap.size === 0) return { text: codePart, rewritten: false };
    const m = /^([ \t]*from\s+)(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)(\s+import\s+)(.+)$/.exec(codePart);
    if (!m) return { text: codePart, rewritten: false };
    const [, prefix, parent, mid, rawTail] = m;
    const byLeaf = pyFromMap.get(parent);
    if (!byLeaf) return { text: codePart, rewritten: false };
    const indent = /^([ \t]*)/.exec(prefix)?.[1] ?? "";
    const trimmedTail = rawTail.trim();
    const hadParens = trimmedTail.startsWith("(") && trimmedTail.endsWith(")");
    const inner = hadParens ? trimmedTail.slice(1, -1) : rawTail;
    const rawItems = inner.split(",");
    const stayed = [];
    const movedByParent = new Map();
    let changed = false;
    for (const rawItem of rawItems) {
        const trimmed = rawItem.trim();
        if (!trimmed) continue;
        const im = /^([A-Za-z_][A-Za-z0-9_]*)(\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?$/.exec(trimmed);
        if (!im) { stayed.push(trimmed); continue; }
        const [, leaf, aliasPart = ""] = im;
        const hit = byLeaf.get(leaf);
        if (!hit) { stayed.push(trimmed); continue; }
        changed = true;
        if (hit.newParent === parent) {
            stayed.push(`${hit.newLeaf}${aliasPart}`);
        } else {
            const key = hit.newParent || "";
            if (!movedByParent.has(key)) movedByParent.set(key, []);
            movedByParent.get(key).push(`${hit.newLeaf}${aliasPart}`);
        }
    }
    if (!changed) return { text: codePart, rewritten: false };
    const wrap = (items) => (hadParens ? `(${items.join(", ")})` : items.join(", "));
    const lines = [];
    if (stayed.length > 0) lines.push(`${prefix}${parent}${mid}${wrap(stayed)}`);
    for (const [newParent, items] of movedByParent.entries()) {
        if (newParent) lines.push(`${indent}from ${newParent} import ${wrap(items)}`);
        else lines.push(`${indent}import ${items.join(", ")}`);
    }
    return { text: lines.join(eol), rewritten: true };
}

function rewriteMultilinePyFromImports(raw, pyFromMap, eol) {
    if (!pyFromMap || pyFromMap.size === 0 || !raw.includes("(")) return raw;
    const lines = raw.split(/\r?\n/);
    const out = [];
    const state = { blockClose: null, pyTriple: null, quote: null };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const wasInMulti = Boolean(state.pyTriple);
        advanceMultilineLineState(line, state, false, true);
        if (wasInMulti) { out.push(line); continue; }
        const [codePart] = splitCodeAndTrailingComment(line, false, true);
        const hm = /^([ \t]*from\s+)(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)(\s+import\s*)\((.*)$/.exec(codePart);
        if (!hm || hm[4].includes(")") || !pyFromMap.has(hm[2])) { out.push(line); continue; }
        let closeIdx = -1;
        for (let j = i + 1; j < lines.length; j++) {
            const [cPart] = splitCodeAndTrailingComment(lines[j], false, true);
            if (cPart.includes(")")) { closeIdx = j; break; }
        }
        if (closeIdx < 0) { out.push(line); continue; }

        const [, prefix, parent, mid, firstTail] = hm;
        const byLeaf = pyFromMap.get(parent);
        const indent = /^([ \t]*)/.exec(prefix)?.[1] ?? "";
        let itemIndent = `${indent}    `;
        const rawItems = [];
        if (firstTail.trim()) rawItems.push(...firstTail.split(","));
        let afterClose = "";
        for (let j = i + 1; j <= closeIdx; j++) {
            const [cPart, cmt] = splitCodeAndTrailingComment(lines[j], false, true);
            if (j === closeIdx) {
                const cp = cPart.indexOf(")");
                const before = cPart.slice(0, cp);
                afterClose = cPart.slice(cp + 1) + cmt;
                if (before.trim()) rawItems.push(...before.split(","));
            } else {
                const mInd = /^([ \t]+)\S/.exec(cPart);
                if (mInd) itemIndent = mInd[1];
                if (cPart.trim()) rawItems.push(...cPart.split(","));
            }
        }

        const stayed = [];
        const movedByParent = new Map();
        let changed = false;
        for (const rawItem of rawItems) {
            const trimmed = rawItem.trim();
            if (!trimmed) continue;
            const im = /^([A-Za-z_][A-Za-z0-9_]*)(\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?$/.exec(trimmed);
            if (!im) { stayed.push(trimmed); continue; }
            const [, leaf, aliasPart = ""] = im;
            const hit = byLeaf.get(leaf);
            if (!hit) { stayed.push(trimmed); continue; }
            changed = true;
            if (hit.newParent === parent) {
                stayed.push(`${hit.newLeaf}${aliasPart}`);
            } else {
                const key = hit.newParent || "";
                if (!movedByParent.has(key)) movedByParent.set(key, []);
                movedByParent.get(key).push(`${hit.newLeaf}${aliasPart}`);
            }
        }
        if (!changed) {
            for (let j = i; j <= closeIdx; j++) out.push(lines[j]);
            i = closeIdx;
            continue;
        }
        const fmtMulti = (items) => `(${eol}${items.map((it) => `${itemIndent}${it},`).join(eol)}${eol}${indent})`;
        if (stayed.length > 0) out.push(`${prefix}${parent}${mid}${fmtMulti(stayed)}${afterClose}`);
        for (const [newParent, items] of movedByParent.entries()) {
            if (newParent) out.push(`${indent}from ${newParent} import ${items.length > 1 ? fmtMulti(items) : items[0]}`);
            else out.push(`${indent}import ${items.join(", ")}`);
        }
        i = closeIdx;
    }
    return out.join(eol);
}

function rewritePyImportLine(codePart, pyModMap) {
    if (!pyModMap || pyModMap.size === 0) return { text: codePart, rewritten: false };
    const m = /^([ \t]*import\s+)(.+)$/.exec(codePart);
    if (!m) return { text: codePart, rewritten: false };
    const [, prefix, tail] = m;
    const parts = tail.split(",");
    let changed = false;
    const nextParts = parts.map((part) => {
        const im = /^(\s*)([A-Za-z_][A-Za-z0-9_.]*)(\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?(\s*)$/.exec(part);
        if (!im) return part;
        const [, lead, modName, aliasPart = "", trail] = im;
        if (!pyModMap.has(modName)) return part;
        changed = true;
        return `${lead}${pyModMap.get(modName)}${aliasPart}${trail}`;
    });
    return changed ? { text: `${prefix}${nextParts.join(",")}`, rewritten: true } : { text: codePart, rewritten: false };
}

function applyMovedImportMapRewrites(raw, fileRel, { spec: specMap, rbx: rbxMap, rbxSegs: rbxSegMap, py: pyModMap, pyFrom: pyFromMap }) {
    if (specMap.size === 0 && rbxMap.size === 0 && (!rbxSegMap || rbxSegMap.size === 0) && pyModMap.size === 0 && (!pyFromMap || pyFromMap.size === 0)) return raw;
    const ext = extname(fileRel).toLowerCase(), isLuau = ext === ".luau" || ext === ".lua", isPy = ext === ".py";
    let nextRaw = raw;
    if (!isLuau && !isPy && specMap.size > 0) {
        nextRaw = rewriteJsModuleSpecifiers(nextRaw, specMap);
        if (rbxMap.size === 0 && pyModMap.size === 0) return nextRaw;
    }
    const eol = nextRaw.includes("\r\n") ? "\r\n" : "\n", state = { blockClose: null, pyTriple: null, quote: null };
    if (isPy && pyFromMap?.size > 0) {
        nextRaw = rewriteMultilinePyFromImports(nextRaw, pyFromMap, eol);
    }
    const specRe = (isLuau || isPy) && specMap.size > 0 ? new RegExp(SPEC_RE.source, "g") : null;
    const rbxRe = rbxMap.size > 0 ? /\brequire\((script(?:\.[A-Za-z_][A-Za-z0-9_]*|\["[^"]+"\])*)\)/g : null;
    const pyRe = pyModMap.size > 0 ? new RegExp(`(\\b(?:from|import)\\s+)(${[...pyModMap.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")})(?=$|[\\s,;:#])`, "g") : null;

    return nextRaw.split(/\r?\n/).map((line) => {
        const wasInMulti = Boolean(state.blockClose || state.pyTriple || state.quote === "`");
        advanceMultilineLineState(line, state, isLuau, isPy);
        if (wasInMulti) return line;
        const [codePart, commentPart] = splitCodeAndTrailingComment(line, isLuau, isPy);
        if (!codePart.trim()) return line;
        let next = codePart;
        if (specRe) { specRe.lastIndex = 0; next = next.replace(specRe, (m, pre, q, s, off) => (!isOffsetInsideQuotedString(next, off) && specMap.has(s) ? `${pre}${q}${specMap.get(s)}${q}` : m)); }
        if (isLuau && rbxSegMap?.size > 0) { next = rewriteLuauRobloxChains(next, rbxSegMap); }
        if (rbxRe) { rbxRe.lastIndex = 0; next = next.replace(rbxRe, (m, expr, off) => (!isOffsetInsideQuotedString(next, off) && rbxMap.has(expr) ? `require(${rbxMap.get(expr)})` : m)); }
        let pyLineRewritten = false;
        if (isPy && pyFromMap?.size > 0) {
            const pf = rewritePyFromImportLine(next, pyFromMap, eol);
            next = pf.text;
            pyLineRewritten = pf.rewritten;
        }
        if (isPy && !pyLineRewritten && pyModMap.size > 0) {
            const pi = rewritePyImportLine(next, pyModMap);
            next = pi.text;
            pyLineRewritten = pi.rewritten;
        }
        if (pyRe && !pyLineRewritten) { pyRe.lastIndex = 0; next = next.replace(pyRe, (m, kw, mod, off) => (!isOffsetInsideQuotedString(next, off) && pyModMap.has(mod) ? `${kw}${pyModMap.get(mod)}` : m)); }
        return `${next}${commentPart}`;
    }).join(eol);
}

function rewriteMovedArtifactReferences(raw, fileRel, effectiveFileRel, movePairs, allFiles, movedOldSet) {
    const refMap = new Map(), fromOldDir = posix.dirname(toPosix(fileRel)), fromNewDir = posix.dirname(toPosix(effectiveFileRel));
    const put = (o, n) => { if (o && n && o !== n && !refMap.has(o)) refMap.set(o, n); };
    for (const { oldPath, newPath } of movePairs) {
        const normOld = toPosix(oldPath), normNew = toPosix(newPath);
        put(normOld, normNew); put(`./${normOld}`, `./${normNew}`);
        if (fromOldDir !== "." || fromNewDir !== ".") {
            const relOld = posix.relative(fromOldDir, normOld), relNew = posix.relative(fromNewDir, normNew);
            if (relOld && relNew) { put(relOld, relNew); put(relOld.startsWith(".") ? relOld : `./${relOld}`, relNew.startsWith(".") ? relNew : `./${relNew}`); }
        }
    }
    if (fileRel !== effectiveFileRel) {
        for (const otherRel of allFiles) {
            if (movedOldSet.has(otherRel)) continue;
            const relOld = posix.relative(fromOldDir, toPosix(otherRel)), relNew = posix.relative(fromNewDir, toPosix(otherRel));
            if (relOld && relNew && relOld !== relNew && (relOld.startsWith(".") || relOld.includes("/"))) {
                put(relOld, relNew);
                if (!relOld.startsWith(".")) put(`./${relOld}`, relNew.startsWith(".") ? relNew : `./${relNew}`);
            }
        }
    }
    if (refMap.size === 0) return raw;
    const keys = [...refMap.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
    const refRe = new RegExp(`(^|[\\s"'\\\`(\\[=:,])(${keys.join("|")})(?=$|[\\s"'\\\`\\)\\]:#,;])`, "gm");
    return raw.replace(refRe, (m, pre, target) => (refMap.has(target) ? `${pre}${refMap.get(target)}` : m));
}

function rewriteMovedFileImports(raw, { fileRel, effectiveFileRel, ext, movePairs, allFiles, movedOldSet, isArtifact, rojoMounts = [] }) {
    if (isArtifact) return rewriteMovedArtifactReferences(raw, fileRel, effectiveFileRel, movePairs, allFiles, movedOldSet);
    const maps = { spec: new Map(), rbx: new Map(), rbxSegs: new Map(), py: new Map(), pyFrom: new Map() };
    if (fileRel !== effectiveFileRel) {
        for (const otherRel of allFiles) if (!movedOldSet.has(otherRel)) registerImportRelation(ext, fileRel, otherRel, effectiveFileRel, otherRel, maps, false, rojoMounts);
    }
    for (const { oldPath, newPath } of movePairs) {
        if (fileRel !== oldPath || effectiveFileRel !== newPath) registerImportRelation(ext, fileRel, oldPath, effectiveFileRel, newPath, maps, true, rojoMounts);
    }
    return applyMovedImportMapRewrites(raw, fileRel, maps);
}

function assertRealPathInsideRoot(realRoot, targetReal) {
    const rel = toPosix(relative(realRoot, targetReal));
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) throw new Error("moveFileOrDir paths must stay within repository root");
}

function validateAndResolveMovePaths(rootDir, srcArg, dstArg) {
    const rawDst = String(dstArg ?? "");
    const trailingDirSlash = rawDst.length > 0 && (rawDst.endsWith("/") || rawDst.endsWith("\\"));
    const absSrc = resolve(rootDir, srcArg);
    let absDst = resolve(rootDir, rawDst);
    if (!existsSync(absSrc)) throw new Error(`Source path does not exist: ${srcArg}`);
    const srcStat = statSync(absSrc);
    if (trailingDirSlash && existsSync(absDst) && !statSync(absDst).isDirectory()) {
        throw new Error(`Destination path exists and is not a directory: ${dstArg}`);
    }
    if ((trailingDirSlash || (existsSync(absDst) && statSync(absDst).isDirectory())) && absDst !== absSrc) {
        absDst = join(absDst, basename(absSrc));
    }
    if (existsSync(absDst) && absDst !== absSrc) throw new Error(`Destination path already exists: ${toPosix(relative(rootDir, absDst))}`);

    const relSrc = toPosix(relative(rootDir, absSrc)), relDst = toPosix(relative(rootDir, absDst));
    const invalidRel = (r) => r === "." || isOutsideRelativePath(r);
    if (invalidRel(relSrc) || invalidRel(relDst)) throw new Error("moveFileOrDir paths must stay within repository root");
    if (srcStat.isDirectory() && (relDst === relSrc || relDst.startsWith(`${relSrc}/`))) throw new Error(`Cannot move directory into itself or a descendant: ${relSrc} -> ${relDst}`);
    const realRoot = realpathSync(rootDir);
    if (lstatSync(absSrc).isSymbolicLink()) throw new Error("moveFileOrDir refuses to move symlinks");
    assertRealPathInsideRoot(realRoot, realpathSync(dirname(absSrc)));
    assertRealPathInsideRoot(realRoot, realpathSync(absSrc));
    let dstAncestor = existsSync(absDst) ? absDst : dirname(absDst);
    while (!existsSync(dstAncestor) && dirname(dstAncestor) !== dstAncestor) dstAncestor = dirname(dstAncestor);
    assertRealPathInsideRoot(realRoot, realpathSync(dstAncestor));
    return { absSrc, absDst, srcStat, relSrc, relDst };
}

function isInsideGitWorktree(absRoot) {
    try { return execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: absRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true"; }
    catch { return false; }
}

function copyDirRecursive(srcDir, dstDir) {
    mkdirSync(dstDir, { recursive: true });
    for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
        const s = join(srcDir, ent.name), d = join(dstDir, ent.name), st = lstatSync(s);
        if (st.isSymbolicLink()) symlinkSync(readlinkSync(s), d);
        else if (st.isDirectory()) copyDirRecursive(s, d);
        else copyFileSync(s, d);
    }
}

function moveFilesystemPath(absSrc, absDst, relSrc, relDst, absRoot, inGitWorktree) {
    mkdirSync(dirname(absDst), { recursive: true });
    if (inGitWorktree) {
        try { execFileSync("git", ["mv", "--", relSrc, relDst], { cwd: absRoot, stdio: ["ignore", "pipe", "pipe"] }); return "git_mv"; }
        catch (gitErr) { if (!gitErr || typeof gitErr !== "object" || (!("status" in gitErr) && !("code" in gitErr))) throw gitErr; }
    }
    try { renameSync(absSrc, absDst); return "rename"; }
    catch (err) {
        if (!err || err.code !== "EXDEV") throw err;
        if (lstatSync(absSrc).isDirectory()) { copyDirRecursive(absSrc, absDst); rmSync(absSrc, { recursive: true, force: true }); }
        else { copyFileSync(absSrc, absDst); unlinkSync(absSrc); }
        return "copy_unlink";
    }
}

function collectCandidateFilesForMoveRewrite(graph, allFiles, movedOldSet, artifactPaths) {
    const edges = graph?.edges || [], nodeById = new Map((graph.nodes || []).map((n) => [n.id, n])), candidates = new Set(movedOldSet);
    if (edges.length === 0) { for (const f of allFiles) candidates.add(f); for (const a of artifactPaths) candidates.add(a); return [...candidates]; }
    const movedBarrelDirs = new Set();
    let hasMovedPy = false, hasMovedLuau = false;
    for (const p of movedOldSet) {
        if (/(?:^|\/)(?:index\.[cm]?[jt]sx?|init\.luau?|__init__\.py)$/i.test(p)) movedBarrelDirs.add(posix.dirname(toPosix(p)));
        if (/\.pyi?$/i.test(p)) hasMovedPy = true;
        if (/\.luau?$/i.test(p)) hasMovedLuau = true;
    }
    if (movedBarrelDirs.size > 0) {
        for (const f of allFiles) { const fDir = posix.dirname(toPosix(f)); if (movedBarrelDirs.has(fDir) || movedBarrelDirs.has(posix.dirname(fDir))) candidates.add(f); }
    }
    if (hasMovedPy || hasMovedLuau) {
        for (const f of allFiles) {
            if ((hasMovedPy && /\.pyi?$/i.test(f)) || (hasMovedLuau && /\.luau?$/i.test(f))) candidates.add(f);
        }
    }
    for (const edge of edges) {
        const srcPath = nodeById.get(edge.source)?.path || (typeof edge.source === "string" && artifactPaths.has(edge.source) ? edge.source : null);
        const tgtPath = nodeById.get(edge.target)?.path || (typeof edge.target === "string" && (movedOldSet.has(edge.target) || artifactPaths.has(edge.target)) ? edge.target : null);
        if (srcPath && tgtPath) {
            if (movedOldSet.has(tgtPath)) candidates.add(srcPath);
            if (movedOldSet.has(srcPath) && ARTIFACT_REWRITE_RELATIONS.has(edge.relation)) candidates.add(tgtPath);
        }
    }
    return [...candidates];
}

function writeMovedUpdatesTransactionally(absSrc, absDst, relSrc, relDst, absRoot, inGit, importerUpdates) {
    const moveMethod = moveFilesystemPath(absSrc, absDst, relSrc, relDst, absRoot, inGit);
    const writtenBackups = [];
    let activeTmpPath = null;
    try {
        for (const u of importerUpdates) {
            const targetAbs = join(absRoot, u.effective_file);
            writtenBackups.push({ targetAbs, origContent: u.orig_content });
            activeTmpPath = `${targetAbs}.plexer-mv-${process.pid}-${Date.now()}.tmp`;
            mkdirSync(dirname(targetAbs), { recursive: true });
            writeFileSync(activeTmpPath, u.content, "utf8");
            renameSync(activeTmpPath, targetAbs);
            activeTmpPath = null;
        }
        return moveMethod;
    } catch (err) {
        if (activeTmpPath) tryUnlinkSync(activeTmpPath);
        const rollbackErrors = [];
        for (let k = writtenBackups.length - 1; k >= 0; k--) {
            try { writeFileSync(writtenBackups[k].targetAbs, writtenBackups[k].origContent, "utf8"); } catch (rbErr) { rollbackErrors.push(rbErr); }
        }
        if (existsSync(absDst) && !existsSync(absSrc)) {
            try { moveFilesystemPath(absDst, absSrc, relDst, relSrc, absRoot, moveMethod === "git_mv"); } catch (rbErr) { rollbackErrors.push(rbErr); }
        }
        if (rollbackErrors.length > 0 && err && typeof err === "object") err.rollbackErrors = rollbackErrors;
        throw err;
    }
}

function preflightMoveFileOrDir(absRoot, movePairs, importerUpdates) {
    for (const pair of movePairs || []) {
        if (!pair.oldPath || !pair.newPath || pair.oldPath === pair.newPath) throw new Error(`Move preflight failed: invalid move pair ${pair.oldPath} -> ${pair.newPath}`);
        if (existsSync(join(absRoot, pair.newPath))) throw new Error(`Move preflight failed: destination already exists: ${pair.newPath}`);
    }
    const emptySpecRe = /\b(?:from|require)\s*(?:\(\s*)?["']\s*["']/;
    for (const u of importerUpdates) {
        if (CONFLICT_MARKER_RE.test(u.orig_content)) throw new Error(`Move preflight failed: unresolved merge conflict markers in ${u.file}`);
        if (u.is_artifact) {
            if (extname(u.effective_file || u.file).toLowerCase() === ".json") {
                try { JSON.parse(u.content); } catch { throw new Error(`Move preflight failed: invalid JSON after link rewrite in ${u.file}`); }
            }
            continue;
        }
        if (emptySpecRe.test(u.content) && !emptySpecRe.test(u.orig_content)) throw new Error(`Move preflight failed: empty import specifier generated in ${u.file}`);
        const target = u.effective_file || u.file;
        const beforeErr = inspectSyntaxErrorsSync(target, u.orig_content)?.errorCount ?? null;
        const afterErr = inspectSyntaxErrorsSync(target, u.content)?.errorCount ?? null;
        if (beforeErr !== null && afterErr !== null && afterErr > beforeErr) {
            throw new Error(`Move preflight failed: rewriting imports introduced syntax errors in ${u.file} (${beforeErr} -> ${afterErr})`);
        }
    }
}

const MOVE_DIR_SKIP = new Set([".git", ".plexer", "node_modules", "__pycache__"]);

function collectFilesUnderDir(absRoot, absDir) {
    const out = [];
    const walk = (dir) => {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
            if (MOVE_DIR_SKIP.has(ent.name)) continue;
            const full = join(dir, ent.name);
            if (ent.isSymbolicLink()) continue;
            if (ent.isDirectory()) walk(full);
            else if (ent.isFile()) out.push(toPosix(relative(absRoot, full)));
        }
    };
    walk(absDir);
    return out;
}

export function moveFileOrDir(rootDir, graph, srcArg, dstArg, opts = {}) {
    const dryRun = Boolean(opts.dryRun);
    const { absSrc, absDst, srcStat, relSrc, relDst } = validateAndResolveMovePaths(rootDir, srcArg, dstArg);
    const absRoot = resolve(rootDir);
    let movePairs;
    if (srcStat.isDirectory()) {
        const seenOld = new Set();
        movePairs = [];
        const addPair = (oldPath) => {
            if (!oldPath || seenOld.has(oldPath)) return;
            seenOld.add(oldPath);
            movePairs.push({ oldPath, newPath: `${relDst}${oldPath.slice(relSrc.length)}` });
        };
        for (const n of graph.nodes || []) {
            if ((n.kind === "file" || isArtifactNode(n)) && n.path && (n.path === relSrc || n.path.startsWith(`${relSrc}/`))) {
                addPair(n.path);
            }
        }
        for (const diskRel of collectFilesUnderDir(absRoot, absSrc)) {
            if (diskRel === relSrc || diskRel.startsWith(`${relSrc}/`)) addPair(diskRel);
        }
    } else {
        movePairs = [{ oldPath: relSrc, newPath: relDst }];
    }
    const moveMap = new Map(movePairs.map((p) => [p.oldPath, p.newPath])), movedOldSet = new Set(moveMap.keys());
    const allFiles = [], artifactPaths = new Set();
    for (const n of graph.nodes || []) {
        if (!n?.path) continue;
        if (n.kind === "file") allFiles.push(n.path);
        else if (isArtifactNode(n)) { allFiles.push(n.path); artifactPaths.add(n.path); }
    }
    const candidateFiles = collectCandidateFilesForMoveRewrite(graph, allFiles, movedOldSet, artifactPaths);
    const realRoot = tryRealpath(absRoot) || absRoot, importerUpdates = [];
    const rojoMounts = readRojoServiceMounts(absRoot);
    for (const fileRel of candidateFiles) {
        const safeFile = resolveSafeRepoFile(absRoot, realRoot, fileRel, { noSymlinks: true, allowDot: true });
        if (!safeFile) continue;
        const effective = moveMap.get(fileRel) || fileRel, raw = readFileSync(safeFile.realFile, "utf8"), isArtifact = artifactPaths.has(fileRel);
        const updated = rewriteMovedFileImports(raw, { fileRel, effectiveFileRel: effective, ext: extname(fileRel).toLowerCase(), movePairs, allFiles, movedOldSet, isArtifact, rojoMounts });
        if (updated !== raw) importerUpdates.push({ file: fileRel, effective_file: effective, orig_content: raw, content: updated, is_artifact: isArtifact });
    }
    preflightMoveFileOrDir(absRoot, movePairs, importerUpdates);
    let rebuildPromise = null, moveMethod = dryRun ? "dry_run" : null;
    if (!dryRun) {
        moveMethod = writeMovedUpdatesTransactionally(absSrc, absDst, relSrc, relDst, absRoot, isInsideGitWorktree(absRoot), importerUpdates);
        const ctxDir = opts.contextDir || contextDirFor(absRoot);
        invalidateGraphCaches(ctxDir);
        if (opts.rebuildGraph !== false) rebuildPromise = buildGraph(absRoot, { contextDir: ctxDir }).catch(() => null);
    }
    const result = {
        dry_run: dryRun, from: relSrc, to: relDst, move_method: moveMethod,
        preflight: { candidates_checked: candidateFiles.length, verified_rewrites: importerUpdates.length },
        files_moved: movePairs.length,
        updated_importers: importerUpdates.map((u) => u.effective_file || u.file),
        updated_artifacts: importerUpdates.filter((u) => u.is_artifact).map((u) => u.effective_file || u.file),
    };
    if (rebuildPromise) Object.defineProperty(result, "_rebuildPromise", { value: rebuildPromise, enumerable: false });
    return result;
}
