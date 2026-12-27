import { execFileSync } from "node:child_process";
import {
    chmodSync,
    constants as fsConstants,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { invalidateGraphCaches } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { isArtifactNode } from "../context/symbol-query.js";
import { ARTIFACT_LINK_RELATIONS } from "../util/graph-types.js";
import { buildGraph } from "../graph/build.js";
import { checkSyntaxDeltaSync } from "../graph/ast-guard.js";
import { warmGrammars } from "../graph/grammars.js";
import { readJson, tryLstatSync, tryRealpath, writeFileAtomic } from "../util/fs.js";
import { toPosixPath as toPosix } from "../util/paths.js";
import {
    escapeRegExp,
    isHiddenDotPath,
    isOutsideRelativePath,
    isSensitivePath,
    resolveSafeRepoFile,
} from "../util/spans.js";
import {
    BARREL_EXT_RE,
    checkCasUnchanged,
    collectMissingParentDirs,
    computeRelSpecifier,
    decodeStrictUtf8,
    maskCodePreservingLayout,
    pruneEmptyDirs,
    runTestsAndMaybeRollback,
} from "./refactor/shared.js";

// Require ordered Git conflict marker triple (`<<<<<<<` ... `=======` ... `>>>>>>>`) so markdown setext headings never match (RA-017).
const CONFLICT_MARKER_RE = /^<{7}(?:\s[^\r\n]*)?\r?\n[\s\S]*?^={7}\r?\n[\s\S]*?^>{7}(?:\s[^\r\n]*)?$/m;
const SPEC_RE =
    /((?<![.$A-Za-z0-9_])\b(?:import|export)\s+(?:type\s+)?(?!function\b|async\b|class\b|const\b|let\b|var\b|default\b|interface\b|enum\b)[^;()="'`]*?\bfrom\s+|(?<![.$A-Za-z0-9_])\bimport\s+|(?<![.$A-Za-z0-9_])\b(?:import|require(?:\s*\.\s*resolve)?|(?:vi|jest)\s*\.\s*(?:mock|doMock))\s*\(\s*)(["'])([^"'\r\n]+)\2/g;
const EMPTY_SPEC_RE = /((?<![.$A-Za-z0-9_])\b(?:from|require)\s*(?:\(\s*)?)(["'])\s*\2/g;
const ROBLOX_SERVICES = Object.freeze([
    "ReplicatedStorage",
    "ServerScriptService",
    "ServerStorage",
    "StarterGui",
    "StarterPlayer",
    "StarterPlayerScripts",
    "StarterCharacterScripts",
    "Workspace",
]);
const ROBLOX_SERVICE_SET = new Set(ROBLOX_SERVICES);
const ROBLOX_SERVICE_ALTS = ROBLOX_SERVICES.join("|");
const ROBLOX_CHAIN_RE = new RegExp(
    `(?:game\\s*:\\s*GetService\\s*\\(\\s*(["'])(${ROBLOX_SERVICE_ALTS})\\1\\s*\\)|game\\s*\\.\\s*(${ROBLOX_SERVICE_ALTS})|\\b(${ROBLOX_SERVICE_ALTS}|script)\\b)` +
        `((?:\\s*\\.\\s*[A-Za-z_][A-Za-z0-9_]*|\\s*\\[\\s*["'][^"'\\r\\n]+["']\\s*\\]|\\s*:\\s*(?:WaitForChild|FindFirstChild)\\s*\\(\\s*["'][^"'\\r\\n]+["'](?:\\s*,\\s*[^)\\r\\n]+)?\\s*\\))+)`,
    "g",
);
const ROBLOX_STEP_RE =
    /\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)|\s*\[\s*(["'])([^"'\r\n]+)\2\s*\]|\s*:\s*(WaitForChild|FindFirstChild)\s*\(\s*(["'])([^"'\r\n]+)\5(\s*,\s*[^)\r\n]+)?\s*\)/g;
const MOVE_DIR_SKIP = new Set([".git", ".plexer", "node_modules", "__pycache__"]);

function hasGitSegment(relPosix) {
    return String(relPosix || "")
        .split(/[\\/]+/)
        .some((seg) => seg.toLowerCase() === ".git");
}

function isBlockedMovePath(relPosix) {
    return hasGitSegment(relPosix) || isSensitivePath(relPosix) || isHiddenDotPath(relPosix);
}

function commonPrefixLen(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
}

function computeRobloxScriptRequireSegments(fromFileRel, toFileRel) {
    const fromParts = toPosix(fromFileRel).split("/"),
        toParts = toPosix(toFileRel).split("/");
    toParts[toParts.length - 1] = toParts[toParts.length - 1].replace(/\.(?:luau|lua)$/i, "");
    const isFromInit = /^init\.(?:luau|lua)$/i.test(fromParts[fromParts.length - 1]);
    if (toParts[toParts.length - 1].toLowerCase() === "init" && toParts.length > 1) toParts.pop();
    const fromDir = fromParts.slice(0, -1),
        common = commonPrefixLen(fromDir, toParts);
    const parentCount = fromDir.length - common + (isFromInit ? 0 : 1);
    return [...Array(parentCount).fill("Parent"), ...toParts.slice(common)];
}

function escapeLuaString(s) {
    return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

function formatRobloxDotStep(seg) {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg) ? `.${seg}` : `["${escapeLuaString(seg)}"]`;
}

function stripLuauModuleParts(fileRel) {
    const parts = toPosix(fileRel).split("/").filter(Boolean);
    if (parts.length === 0) return [];
    parts[parts.length - 1] = parts[parts.length - 1].replace(/\.(?:luau|lua)$/i, "");
    if (parts[parts.length - 1].toLowerCase() === "init" && parts.length > 1) parts.pop();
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

const UNAMBIGUOUS_ROBLOX_SERVICE_SET = new Set([
    "ReplicatedStorage",
    "ServerScriptService",
    "ServerStorage",
    "StarterGui",
    "StarterPlayer",
    "StarterPlayerScripts",
    "StarterCharacterScripts",
]);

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
    const hasRojo = Boolean(rojoMounts && rojoMounts.length > 0);
    for (let i = 0; i < parts.length; i++) {
        // Gate generic `Workspace` folder matching on `default.project.json`, while still matching
        // unmistakable Roblox service directories (e.g. `ReplicatedStorage`, `ServerScriptService`) in Luau repos (RA-072).
        const allowed = hasRojo ? ROBLOX_SERVICE_SET.has(parts[i]) : UNAMBIGUOUS_ROBLOX_SERVICE_SET.has(parts[i]);
        if (allowed && i + 1 < parts.length) {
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
    const fromDir = toPosix(fromFileRel).split("/").slice(0, -1),
        toParts = toPosix(toFileRel).split("/");
    const toLast = toParts[toParts.length - 1].replace(/\.pyi?$/i, "");
    if (toLast === "__init__" && toParts.length > 1) toParts.pop();
    else toParts[toParts.length - 1] = toLast;
    const common = commonPrefixLen(fromDir, toParts);
    return `${".".repeat(fromDir.length - common + 1)}${toParts.slice(common).join(".")}`;
}

function registerRelativeSpecifierPairs(specMap, fromOld, toOld, fromNew, toNew) {
    const oldExt = computeRelSpecifier(fromOld, toOld, true),
        oldNoExt = computeRelSpecifier(fromOld, toOld, false);
    const newExt = computeRelSpecifier(fromNew, toNew, true),
        newNoExt = computeRelSpecifier(fromNew, toNew, false);
    const pairs = [
        [oldExt, newExt],
        [oldNoExt, newNoExt],
    ];
    if (/\.(?:ts|tsx|mts|cts)$/i.test(toOld) && /\.(?:ts|tsx|mts|cts)$/i.test(toNew)) {
        pairs.push([oldExt.replace(/\.([mc])?ts(x)?$/i, ".$1js$2"), newExt.replace(/\.([mc])?ts(x)?$/i, ".$1js$2")]);
    }
    if (BARREL_EXT_RE.test(toOld)) {
        const toDir = (s) => s.replace(/\/index(?:\.[a-z0-9]+)?$/i, "") || ".";
        const oldBarrel = toDir(oldNoExt),
            newBarrel = BARREL_EXT_RE.test(toNew) ? toDir(newNoExt) : newNoExt;
        pairs.push(
            [oldBarrel, newBarrel],
            [oldBarrel === "." ? "./" : oldBarrel.endsWith("/") ? oldBarrel : `${oldBarrel}/`, newBarrel],
        );
    }
    for (const [o, n] of pairs) if (o && n && o !== n && !specMap.has(o)) specMap.set(o, n);
}

function registerImportRelation(
    ext,
    fromOld,
    toOld,
    fromNew,
    toNew,
    maps,
    includeAbsPy = false,
    rojoMounts = [],
    hasResolvedEdge = false,
) {
    const put = (m, k, v) => {
        if (k && v && k !== v && !m.has(k)) m.set(k, v);
    };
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
            const stripPy = (p) =>
                p
                    .replace(/\/__init__\.py$/i, "")
                    .replace(/\.py$/i, "")
                    .replace(/\//g, ".");
            const oldAbs = stripPy(toOld),
                newAbs = stripPy(toNew);
            put(maps.py, oldAbs, newAbs);
            registerPyFromEntry(maps.pyFrom, splitPyModParentLeaf(oldAbs, false), splitPyModParentLeaf(newAbs, true));
            if (toOld.startsWith("src/")) {
                const oldNoSrc = stripPy(toOld.slice(4));
                const newNoSrc = toNew.startsWith("src/") ? stripPy(toNew.slice(4)) : newAbs;
                // Gate bare single-segment `src/`-stripped Python aliases (e.g. `import config`) on resolved graph edges (RA-019).
                if (oldNoSrc.includes(".") || hasResolvedEdge) {
                    put(maps.py, oldNoSrc, newNoSrc);
                    registerPyFromEntry(
                        maps.pyFrom,
                        splitPyModParentLeaf(oldNoSrc, false),
                        splitPyModParentLeaf(newNoSrc, true),
                    );
                }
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
        if (inQuote) {
            if (ch === "\\") i += 1;
            else if (ch === inQuote) inQuote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            inQuote = ch;
            continue;
        }
        if (onUnquoted) {
            const hit = onUnquoted(i, ch);
            if (hit !== undefined) return hit;
        }
    }
    return Boolean(inQuote);
}

function splitCodeAndTrailingComment(line, isLuau, isPy) {
    const idx = scanQuotedLine(line, line.length, (i, ch) => {
        if (
            (isLuau && ch === "-" && line[i + 1] === "-") ||
            (isPy && ch === "#") ||
            (!isLuau && !isPy && ch === "/" && line[i + 1] === "/")
        )
            return i;
    });
    return typeof idx === "number" ? [line.slice(0, idx), line.slice(idx)] : [line, ""];
}

const isOffsetInsideQuotedString = (codeLine, targetOffset) =>
    scanQuotedLine(codeLine, Math.min(targetOffset, codeLine.length));

function matchLuauLongBracketAt(line, i) {
    if (line[i] !== "[") return null;
    let eq = 0;
    while (i + 1 + eq < line.length && line[i + 1 + eq] === "=") eq++;
    if (line[i + 1 + eq] !== "[") return null;
    return { openLen: 2 + eq, closeSeq: `]${"=".repeat(eq)}]` };
}

function advanceMultilineLineState(line, state, isLuau, isPy) {
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (state.blockClose) {
            if (isLuau && line.startsWith(state.blockClose, i)) {
                i += state.blockClose.length - 1;
                state.blockClose = null;
            } else if (!isLuau && ch === "*" && line[i + 1] === "/") {
                i += 1;
                state.blockClose = null;
            }
        } else if (state.pyTriple) {
            if (ch === "\\" && i + 1 < line.length) {
                i += 1;
                continue;
            }
            if (line.startsWith(state.pyTriple, i)) {
                i += 2;
                state.pyTriple = null;
            }
        } else if (state.quote) {
            if (ch === "\\") i += 1;
            else if (ch === state.quote) state.quote = null;
        } else if (isPy && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
            state.pyTriple = line.slice(i, i + 3);
            i += 2;
        } else if (isLuau && ch === "-" && line[i + 1] === "-") {
            const lb = matchLuauLongBracketAt(line, i + 2);
            if (lb) {
                state.blockClose = lb.closeSeq;
                i += 1 + lb.openLen;
            } else break;
        } else if (isLuau && ch === "[") {
            const lb = matchLuauLongBracketAt(line, i);
            if (lb) {
                state.blockClose = lb.closeSeq;
                i += lb.openLen - 1;
            }
        } else if (!isLuau && !isPy && ch === "/" && line[i + 1] === "*") {
            state.blockClose = "*/";
            i += 1;
        } else if ((isPy && ch === "#") || (!isLuau && !isPy && ch === "/" && line[i + 1] === "/")) {
            break;
        } else if (ch === '"' || ch === "'" || ch === "`") {
            state.quote = ch;
        }
    }
    // Single/double quotes cannot cross EOL unescaped (RA-073); only backticks/triple/long-bracket persist.
    if (state.quote === '"' || state.quote === "'") state.quote = null;
}

function splitLinesKeepEols(raw) {
    const lines = [];
    const eols = [];
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
        if (raw[i] === "\n") {
            const hasCr = i > start && raw[i - 1] === "\r";
            lines.push(raw.slice(start, hasCr ? i - 1 : i));
            eols.push(hasCr ? "\r\n" : "\n");
            start = i + 1;
        }
    }
    if (start < raw.length || raw.length === 0) {
        lines.push(raw.slice(start));
        eols.push("");
    }
    return { lines, eols };
}

function rewriteJsModuleSpecifiers(raw, specMap, fileRel) {
    if (specMap.size === 0) return raw;
    // Keep quoted string literals verbatim in `structMasked` so SPEC_RE sees `"./old.js"` while blanking
    // comments/regexes/templates (fixes multiline imports containing comment parens/semicolons/quotes).
    const structMasked = maskCodePreservingLayout(raw, fileRel, { keepQuotedStrings: true });
    const fullMasked = maskCodePreservingLayout(raw, fileRel);
    const edits = [];
    SPEC_RE.lastIndex = 0;
    let m;
    while ((m = SPEC_RE.exec(structMasked)) !== null) {
        const offset = m.index ?? 0;
        const spec = m[3];
        if (!specMap.has(spec)) continue;
        // Verify the leading keyword (`import`/`export`/`require`/`vi.mock`/`jest.mock`) is live code outside strings!
        const kwSlice = fullMasked.slice(offset, offset + m[1].length);
        if (!/^\s*(?:import|export|require|vi|jest)\b/.test(kwSlice)) continue;
        const start = offset + m[1].length + 1;
        edits.push({ start, end: start + spec.length, replacement: specMap.get(spec) });
    }
    if (edits.length === 0) return raw;
    let out = raw;
    for (let i = edits.length - 1; i >= 0; i--)
        out = out.slice(0, edits[i].start) + edits[i].replacement + out.slice(edits[i].end);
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
        const preferMethod =
            nonParentSteps.length > 0 &&
            nonParentSteps.every((s) => s.kind === "WaitForChild" || s.kind === "FindFirstChild")
                ? nonParentSteps[0].kind
                : null;
        const quote = lastNonParent?.quote || '"';
        const formattedSteps = target.segs.map((seg, idx) => {
            if (rootName === "script" && seg === "Parent") return ".Parent";
            const origStep = steps[idx];
            const isLast = idx === target.segs.length - 1;
            const kind =
                preferMethod ||
                (isLast &&
                lastNonParent &&
                (lastNonParent.kind === "WaitForChild" || lastNonParent.kind === "FindFirstChild")
                    ? lastNonParent.kind
                    : null) ||
                (origStep && (origStep.kind === "WaitForChild" || origStep.kind === "FindFirstChild")
                    ? origStep.kind
                    : "dot");
            if (kind === "WaitForChild" || kind === "FindFirstChild") {
                // Preserve intermediate WaitForChild timeout `extra` args (RA-072), not only last!
                const extra =
                    origStep && origStep.name === seg && origStep.extra
                        ? origStep.extra
                        : isLast && lastNonParent?.extra
                          ? lastNonParent.extra
                          : "";
                return `:${kind}(${quote}${escapeLuaString(seg)}${quote}${extra})`;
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
        if (!im) {
            stayed.push(trimmed);
            continue;
        }
        const [, leaf, aliasPart = ""] = im;
        const hit = byLeaf.get(leaf);
        if (!hit) {
            stayed.push(trimmed);
            continue;
        }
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

function findMultilinePyImportClose(lines, startIdx) {
    for (let j = startIdx + 1; j < lines.length; j++) {
        const [cPart] = splitCodeAndTrailingComment(lines[j], false, true);
        if (cPart.includes(")")) return j;
    }
    return -1;
}

function parseMultilinePyFromBlock(lines, startIdx, closeIdx, firstTail, indent) {
    let itemIndent = `${indent}    `;
    const rawItems = firstTail.trim() ? firstTail.split(",") : [];
    const interiorComments = [];
    let afterClose = "";
    for (let j = startIdx + 1; j <= closeIdx; j++) {
        const [cPart, cmt] = splitCodeAndTrailingComment(lines[j], false, true);
        if (j === closeIdx) {
            const cp = cPart.indexOf(")");
            const before = cPart.slice(0, cp);
            afterClose = cPart.slice(cp + 1) + cmt;
            if (before.trim()) rawItems.push(...before.split(","));
            continue;
        }
        const mInd = /^([ \t]+)\S/.exec(cPart);
        if (mInd) itemIndent = mInd[1];
        if (cPart.trim()) rawItems.push(...cPart.split(","));
        else if (cmt.trim()) interiorComments.push(lines[j]);
    }
    return { itemIndent, rawItems, interiorComments, afterClose };
}

function partitionPyFromImportItems(rawItems, byLeaf, parent) {
    const stayed = [];
    const movedByParent = new Map();
    let blockChanged = false;
    for (const rawItem of rawItems) {
        const trimmed = rawItem.trim();
        if (!trimmed) continue;
        const im = /^([A-Za-z_][A-Za-z0-9_]*)(\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?$/.exec(trimmed);
        const hit = im ? byLeaf.get(im[1]) : null;
        if (!hit) {
            stayed.push(trimmed);
            continue;
        }
        blockChanged = true;
        const renamed = `${hit.newLeaf}${im[2] || ""}`;
        if (hit.newParent === parent) stayed.push(renamed);
        else {
            const key = hit.newParent || "";
            if (!movedByParent.has(key)) movedByParent.set(key, []);
            movedByParent.get(key).push(renamed);
        }
    }
    return { stayed, movedByParent, blockChanged };
}

function formatMultilinePyFromBlock(prefix, parent, mid, stayed, movedByParent, parsed, blockEol, indent) {
    const { interiorComments, itemIndent, afterClose } = parsed;
    const fmtMulti = (items, includeComments = false) => {
        const body = [...(includeComments ? interiorComments : []), ...items.map((it) => `${itemIndent}${it},`)];
        return `(${blockEol}${body.join(blockEol)}${blockEol}${indent})`;
    };
    const outLines = [];
    if (stayed.length > 0) outLines.push(`${prefix}${parent}${mid}${fmtMulti(stayed, true)}${afterClose}`);
    let attachAfterClose = stayed.length === 0 && Boolean(afterClose.trim());
    for (const [newParent, items] of movedByParent.entries()) {
        const tailSuffix = attachAfterClose ? afterClose : "";
        attachAfterClose = false;
        if (newParent)
            outLines.push(
                `${indent}from ${newParent} import ${items.length > 1 ? fmtMulti(items) : items[0]}${tailSuffix}`,
            );
        else outLines.push(`${indent}import ${items.join(", ")}${tailSuffix}`);
    }
    if (attachAfterClose) outLines.push(`${indent}${afterClose.trim()}`);
    return outLines;
}

function rewriteMultilinePyFromImports(raw, pyFromMap, defaultEol) {
    if (!pyFromMap || pyFromMap.size === 0 || !raw.includes("(")) return { text: raw, changed: false };
    const { lines, eols } = splitLinesKeepEols(raw);
    const outChunks = [];
    const state = { blockClose: null, pyTriple: null, quote: null };
    let anyChanged = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const wasInMulti = Boolean(state.pyTriple);
        advanceMultilineLineState(line, state, false, true);
        if (wasInMulti) {
            outChunks.push(line + eols[i]);
            continue;
        }
        const [codePart] = splitCodeAndTrailingComment(line, false, true);
        const hm = /^([ \t]*from\s+)(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)(\s+import\s*)\((.*)$/.exec(codePart);
        const closeIdx = hm && !hm[4].includes(")") && pyFromMap.has(hm[2]) ? findMultilinePyImportClose(lines, i) : -1;
        if (closeIdx < 0) {
            outChunks.push(line + eols[i]);
            continue;
        }

        const [, prefix, parent, mid, firstTail] = hm;
        const indent = /^([ \t]*)/.exec(prefix)?.[1] ?? "";
        const parsed = parseMultilinePyFromBlock(lines, i, closeIdx, firstTail, indent);
        const { stayed, movedByParent, blockChanged } = partitionPyFromImportItems(
            parsed.rawItems,
            pyFromMap.get(parent),
            parent,
        );
        if (!blockChanged) {
            for (let j = i; j <= closeIdx; j++) outChunks.push(lines[j] + eols[j]);
            i = closeIdx;
            continue;
        }
        anyChanged = true;
        const blockEol = eols[i] || defaultEol;
        const outLines = formatMultilinePyFromBlock(
            prefix,
            parent,
            mid,
            stayed,
            movedByParent,
            parsed,
            blockEol,
            indent,
        );
        outChunks.push(outLines.join(blockEol) + eols[closeIdx]);
        i = closeIdx;
    }
    return anyChanged ? { text: outChunks.join(""), changed: true } : { text: raw, changed: false };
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
    return changed
        ? { text: `${prefix}${nextParts.join(",")}`, rewritten: true }
        : { text: codePart, rewritten: false };
}

function applyMovedImportMapRewrites(
    raw,
    fileRel,
    { spec: specMap, rbx: rbxMap, rbxSegs: rbxSegMap, py: pyModMap, pyFrom: pyFromMap },
) {
    if (
        specMap.size === 0 &&
        rbxMap.size === 0 &&
        (!rbxSegMap || rbxSegMap.size === 0) &&
        pyModMap.size === 0 &&
        (!pyFromMap || pyFromMap.size === 0)
    )
        return raw;
    const ext = extname(fileRel).toLowerCase(),
        isLuau = ext === ".luau" || ext === ".lua",
        isPy = ext === ".py";
    let nextRaw = raw;
    let anyChanged = false;
    if (!isLuau && !isPy && specMap.size > 0) {
        const jsOut = rewriteJsModuleSpecifiers(nextRaw, specMap, fileRel);
        if (jsOut !== nextRaw) {
            nextRaw = jsOut;
            anyChanged = true;
        }
        if (rbxMap.size === 0 && pyModMap.size === 0) return anyChanged ? nextRaw : raw;
    }
    const defaultEol = nextRaw.includes("\r\n") ? "\r\n" : "\n",
        state = { blockClose: null, pyTriple: null, quote: null };
    if (isPy && pyFromMap?.size > 0) {
        const multiRes = rewriteMultilinePyFromImports(nextRaw, pyFromMap, defaultEol);
        if (multiRes.changed) {
            nextRaw = multiRes.text;
            anyChanged = true;
        }
    }
    const specRe = (isLuau || isPy) && specMap.size > 0 ? new RegExp(SPEC_RE.source, "g") : null;
    const rbxRe = rbxMap.size > 0 ? /\brequire\((script(?:\.[A-Za-z_][A-Za-z0-9_]*|\["[^"]+"\])*)\)/g : null;
    const pyRe =
        pyModMap.size > 0
            ? new RegExp(
                  `(\\b(?:from|import)\\s+)(${[...pyModMap.keys()]
                      .sort((a, b) => b.length - a.length)
                      .map(escapeRegExp)
                      .join("|")})(?=$|[\\s,;:#])`,
                  "g",
              )
            : null;

    // Preserve exact per-line EOLs and return untouched `raw` if zero lines changed (RA-018)!
    const { lines, eols } = splitLinesKeepEols(nextRaw);
    let lineChanged = false;
    const outChunks = lines.map((line, idx) => {
        const lineEol = eols[idx];
        const wasInMulti = Boolean(state.blockClose || state.pyTriple || state.quote === "`");
        advanceMultilineLineState(line, state, isLuau, isPy);
        if (wasInMulti) return line + lineEol;
        const [codePart, commentPart] = splitCodeAndTrailingComment(line, isLuau, isPy);
        if (!codePart.trim()) return line + lineEol;
        let next = codePart;
        if (specRe) {
            specRe.lastIndex = 0;
            next = next.replace(specRe, (m, pre, q, s, off) =>
                !isOffsetInsideQuotedString(next, off) && specMap.has(s) ? `${pre}${q}${specMap.get(s)}${q}` : m,
            );
        }
        if (isLuau && rbxSegMap?.size > 0) {
            next = rewriteLuauRobloxChains(next, rbxSegMap);
        }
        if (rbxRe) {
            rbxRe.lastIndex = 0;
            next = next.replace(rbxRe, (m, expr, off) =>
                !isOffsetInsideQuotedString(next, off) && rbxMap.has(expr) ? `require(${rbxMap.get(expr)})` : m,
            );
        }
        let pyLineRewritten = false;
        if (isPy && pyFromMap?.size > 0) {
            const pf = rewritePyFromImportLine(next, pyFromMap, lineEol || defaultEol);
            next = pf.text;
            pyLineRewritten = pf.rewritten;
        }
        if (isPy && !pyLineRewritten && pyModMap.size > 0) {
            const pi = rewritePyImportLine(next, pyModMap);
            next = pi.text;
            pyLineRewritten = pi.rewritten;
        }
        if (pyRe && !pyLineRewritten) {
            pyRe.lastIndex = 0;
            next = next.replace(pyRe, (m, kw, mod, off) =>
                !isOffsetInsideQuotedString(next, off) && pyModMap.has(mod) ? `${kw}${pyModMap.get(mod)}` : m,
            );
        }
        if (next !== codePart) lineChanged = true;
        return `${next}${commentPart}${lineEol}`;
    });
    if (!anyChanged && !lineChanged) return raw;
    return outChunks.join("");
}

function rewriteMovedArtifactReferences(raw, fileRel, effectiveFileRel, movePairs, allFiles, movedOldSet) {
    const refMap = new Map(),
        fromOldDir = posix.dirname(toPosix(fileRel)),
        fromNewDir = posix.dirname(toPosix(effectiveFileRel));
    const put = (o, n) => {
        if (o && n && o !== n && !refMap.has(o)) refMap.set(o, n);
    };
    for (const { oldPath, newPath } of movePairs) {
        const normOld = toPosix(oldPath),
            normNew = toPosix(newPath);
        put(normOld, normNew);
        put(`./${normOld}`, `./${normNew}`);
        if (fromOldDir !== "." || fromNewDir !== ".") {
            const relOld = posix.relative(fromOldDir, normOld),
                relNew = posix.relative(fromNewDir, normNew);
            if (relOld && relNew) {
                put(relOld, relNew);
                put(relOld.startsWith(".") ? relOld : `./${relOld}`, relNew.startsWith(".") ? relNew : `./${relNew}`);
            }
        }
    }
    if (fileRel !== effectiveFileRel) {
        for (const otherRel of allFiles) {
            if (movedOldSet.has(otherRel)) continue;
            const bName = posix.basename(otherRel);
            if (!raw.includes(bName)) continue;
            const relOld = posix.relative(fromOldDir, toPosix(otherRel)),
                relNew = posix.relative(fromNewDir, toPosix(otherRel));
            if (relOld && relNew && relOld !== relNew && (relOld.startsWith(".") || relOld.includes("/"))) {
                put(relOld, relNew);
                if (!relOld.startsWith(".")) put(`./${relOld}`, relNew.startsWith(".") ? relNew : `./${relNew}`);
            }
        }
    }
    if (refMap.size === 0) return raw;
    // Batch keys into small chunks to avoid building one giant joined RegExp (RA-074).
    const sortedKeys = [...refMap.keys()].sort((a, b) => b.length - a.length);
    let out = raw;
    const CHUNK = 64;
    for (let i = 0; i < sortedKeys.length; i += CHUNK) {
        const slice = sortedKeys.slice(i, i + CHUNK);
        const pathKeys = slice.filter((k) => k.includes("/")).map(escapeRegExp);
        const bareKeys = slice.filter((k) => !k.includes("/")).map(escapeRegExp);
        if (pathKeys.length > 0) {
            const pathRe = new RegExp(`(^|[\\s"'\\\`(\\[=:,])(${pathKeys.join("|")})(?=$|[\\s"'\\\`\\)\\]:#,;])`, "gm");
            out = out.replace(pathRe, (m, pre, target) => (refMap.has(target) ? `${pre}${refMap.get(target)}` : m));
        }
        if (bareKeys.length > 0) {
            // Bare sibling refs (e.g. `old.md`) must be anchored inside link/quote/delim syntax, not free prose (RA-074).
            const bareRe = new RegExp(`([(\\[="'\`]|^)(${bareKeys.join("|")})(?=[)\\]"'\`#:?]|$)`, "gm");
            out = out.replace(bareRe, (m, pre, target) => (refMap.has(target) ? `${pre}${refMap.get(target)}` : m));
        }
    }
    return out;
}

function rewriteMovedFileImports(
    raw,
    {
        fileRel,
        effectiveFileRel,
        ext,
        movePairs,
        allFiles,
        movedOldSet,
        isArtifact,
        rojoMounts = [],
        hasResolvedEdge = false,
    },
) {
    if (isArtifact)
        return rewriteMovedArtifactReferences(raw, fileRel, effectiveFileRel, movePairs, allFiles, movedOldSet);
    const maps = { spec: new Map(), rbx: new Map(), rbxSegs: new Map(), py: new Map(), pyFrom: new Map() };
    if (fileRel !== effectiveFileRel) {
        for (const otherRel of allFiles) {
            if (movedOldSet.has(otherRel)) continue;
            // Prefilter by stem/basename or barrel parent dir name to avoid O(M*N) wasted maps (RA-075).
            const base = posix.basename(otherRel);
            const stem = base.replace(/\.[a-z0-9]+$/i, "");
            const dirName = posix.basename(posix.dirname(otherRel));
            if (
                stem &&
                !raw.includes(stem) &&
                !(BARREL_EXT_RE.test(otherRel) && dirName && dirName !== "." && raw.includes(dirName))
            ) {
                continue;
            }
            registerImportRelation(
                ext,
                fileRel,
                otherRel,
                effectiveFileRel,
                otherRel,
                maps,
                false,
                rojoMounts,
                hasResolvedEdge,
            );
        }
    }
    for (const { oldPath, newPath } of movePairs) {
        if (fileRel !== oldPath || effectiveFileRel !== newPath) {
            registerImportRelation(
                ext,
                fileRel,
                oldPath,
                effectiveFileRel,
                newPath,
                maps,
                true,
                rojoMounts,
                hasResolvedEdge,
            );
        }
    }
    return applyMovedImportMapRewrites(raw, fileRel, maps);
}

function assertRealPathInsideRoot(realRoot, targetReal) {
    const rel = toPosix(relative(realRoot, targetReal));
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
        throw new Error("moveFileOrDir paths must stay within repository root");
    }
}

function validateAndResolveMovePaths(rootDir, srcArg, dstArg) {
    const rawDst = String(dstArg ?? "");
    const trailingDirSlash = rawDst.length > 0 && (rawDst.endsWith("/") || rawDst.endsWith("\\"));
    const absSrc = resolve(rootDir, srcArg);
    let absDst = resolve(rootDir, rawDst);

    // Use lstatSync FIRST so dangling symlink sources report symlink refusal clearly (RA-003).
    const srcLst = tryLstatSync(absSrc);
    if (!srcLst) throw new Error(`Source path does not exist: ${srcArg}`);
    if (srcLst.isSymbolicLink()) throw new Error("moveFileOrDir refuses to move symlinks");
    const srcStat = statSync(absSrc);

    const existingDstLst = tryLstatSync(absDst);
    if (trailingDirSlash && existingDstLst && !existingDstLst.isSymbolicLink() && !existingDstLst.isDirectory()) {
        throw new Error(`Destination path exists and is not a directory: ${dstArg}`);
    }
    if (existingDstLst?.isSymbolicLink()) {
        throw new Error(`moveFileOrDir refuses symlink destination path: ${dstArg}`);
    }
    if ((trailingDirSlash || (existingDstLst && existingDstLst.isDirectory())) && absDst !== absSrc) {
        absDst = join(absDst, basename(absSrc));
    }

    const relSrc = toPosix(relative(rootDir, absSrc)),
        relDst = toPosix(relative(rootDir, absDst));
    const invalidRel = (r) => !r || r === "." || isOutsideRelativePath(r);
    if (invalidRel(relSrc) || invalidRel(relDst))
        throw new Error("moveFileOrDir paths must stay within repository root");

    // Enforce sensitive, hidden dot, and `.git` blocking on BOTH source and destination (RA-003).
    if (isBlockedMovePath(relSrc))
        throw new Error(`moveFileOrDir refuses sensitive, hidden, or .git source path: ${relSrc}`);
    if (isBlockedMovePath(relDst))
        throw new Error(`moveFileOrDir refuses sensitive, hidden, or .git destination path: ${relDst}`);

    if (absDst === absSrc) {
        throw new Error(`Source and destination are the same path: ${relSrc}`);
    }

    const finalDstLst = tryLstatSync(absDst);
    let isCaseOnlyRename = false;
    if (finalDstLst) {
        if (finalDstLst.isSymbolicLink()) {
            throw new Error(`moveFileOrDir refuses symlink destination path: ${relDst}`);
        }
        const sameInode = finalDstLst.dev === srcStat.dev && finalDstLst.ino === srcStat.ino && finalDstLst.ino !== 0;
        if (sameInode && relSrc.toLowerCase() === relDst.toLowerCase() && relSrc !== relDst) {
            // Case-only rename on case-insensitive FS (RA-161).
            isCaseOnlyRename = true;
        } else {
            throw new Error(`Destination path already exists: ${relDst}`);
        }
    }

    if (srcStat.isDirectory() && (relDst === relSrc || relDst.startsWith(`${relSrc}/`))) {
        throw new Error(`Cannot move directory into itself or a descendant: ${relSrc} -> ${relDst}`);
    }

    const realRoot = realpathSync(rootDir);
    assertRealPathInsideRoot(realRoot, realpathSync(dirname(absSrc)));
    assertRealPathInsideRoot(realRoot, realpathSync(absSrc));
    let dstAncestor = finalDstLst ? absDst : dirname(absDst);
    while (!existsSync(dstAncestor) && dirname(dstAncestor) !== dstAncestor) {
        const ancLst = tryLstatSync(dstAncestor);
        if (ancLst?.isSymbolicLink())
            throw new Error(`moveFileOrDir refuses symlink ancestor in destination: ${relDst}`);
        dstAncestor = dirname(dstAncestor);
    }
    const realDstAnc = realpathSync(dstAncestor);
    assertRealPathInsideRoot(realRoot, realDstAnc);
    const ancRel = toPosix(relative(realRoot, realDstAnc));
    if (ancRel && ancRel !== "." && isBlockedMovePath(ancRel)) {
        throw new Error(`moveFileOrDir refuses sensitive, hidden, or .git destination ancestor: ${ancRel}`);
    }

    // Refuse moving a directory containing symlinks outside MOVE_DIR_SKIP (RA-163 / VA-003).
    if (srcStat.isDirectory()) assertDirHasNoSymlinks(absSrc, relSrc);
    return { absSrc, absDst, srcStat, relSrc, relDst, isCaseOnlyRename };
}

function assertDirHasNoSymlinks(absDir, relDir) {
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
        if (MOVE_DIR_SKIP.has(ent.name)) continue;
        const full = join(absDir, ent.name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
            throw new Error(`moveFileOrDir refuses directory containing symlink: ${relDir}/${ent.name}`);
        }
        if (st.isDirectory()) assertDirHasNoSymlinks(full, `${relDir}/${ent.name}`);
    }
}

function isInsideGitWorktree(absRoot) {
    try {
        return (
            execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
                cwd: absRoot,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
            }).trim() === "true"
        );
    } catch {
        return false;
    }
}

function copyDirRecursive(srcDir, dstDir) {
    const createdDst = !existsSync(dstDir);
    if (createdDst) mkdirSync(dstDir, { recursive: true });
    try {
        for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
            const s = join(srcDir, ent.name),
                d = join(dstDir, ent.name),
                st = lstatSync(s);
            if (st.isSymbolicLink()) {
                throw new Error(`EXDEV copy refuses symlink entry: ${s}`);
            }
            if (st.isDirectory()) {
                copyDirRecursive(s, d);
            } else {
                const dstLst = tryLstatSync(d);
                if (dstLst?.isSymbolicLink()) throw new Error(`EXDEV copy refuses symlink destination: ${d}`);
                copyFileSync(s, d, fsConstants.COPYFILE_EXCL);
                if (process.platform !== "win32") {
                    try {
                        chmodSync(d, st.mode & 0o777);
                    } catch {
                        /* ignore */
                    }
                }
            }
        }
    } catch (err) {
        if (createdDst)
            try {
                rmSync(dstDir, { recursive: true, force: true });
            } catch {
                /* best effort */
            }
        throw err;
    }
}

function shouldFallbackFromGitMv(gitErr) {
    if (!gitErr || typeof gitErr !== "object") return false;
    if (gitErr.code === "ENOENT") return true;
    const stderr = String(gitErr.stderr ?? "");
    return /\b(?:not under version control|bad source|not tracked)\b/i.test(stderr);
}

function moveFilesystemPath(absSrc, absDst, relSrc, relDst, absRoot, inGitWorktree, createdDirsOut = null) {
    const missing = collectMissingParentDirs(absDst);
    mkdirSync(dirname(absDst), { recursive: true });
    if (createdDirsOut) for (const d of missing) createdDirsOut.push(d);
    if (inGitWorktree) {
        try {
            execFileSync("git", ["mv", "--", relSrc, relDst], { cwd: absRoot, stdio: ["ignore", "pipe", "pipe"] });
            return "git_mv";
        } catch (gitErr) {
            // Only fall back on missing git binary or untracked/bad-source errors (RA-016).
            if (!shouldFallbackFromGitMv(gitErr)) throw gitErr;
        }
    }
    try {
        renameSync(absSrc, absDst);
        return "rename";
    } catch (err) {
        if (!err || err.code !== "EXDEV") throw err;
        const dstLst = tryLstatSync(absDst);
        if (dstLst) throw new Error(`EXDEV move refuses existing or symlink destination: ${relDst}`);
        const srcLst = lstatSync(absSrc);
        if (srcLst.isDirectory()) {
            copyDirRecursive(absSrc, absDst);
            rmSync(absSrc, { recursive: true, force: true });
        } else {
            copyFileSync(absSrc, absDst, fsConstants.COPYFILE_EXCL);
            if (process.platform !== "win32") {
                try {
                    chmodSync(absDst, srcLst.mode & 0o777);
                } catch {
                    /* ignore */
                }
            }
            rmSync(absSrc, { force: true });
        }
        return "copy_unlink";
    }
}

function collectCandidateFilesForMoveRewrite(graph, absRoot, realRoot, allFiles, movedOldSet, artifactPaths) {
    const edges = graph?.edges || [];
    const nodeById = new Map((graph.nodes || []).map((n) => [n.id, n]));
    const candidates = new Set(movedOldSet);
    const edgeLinkedCallers = new Set();

    if (edges.length === 0) {
        for (const f of allFiles) candidates.add(f);
        for (const a of artifactPaths) candidates.add(a);
        return { candidates: [...candidates], edgeLinkedCallers };
    }

    const movedBarrelDirs = new Set();
    const movedStems = new Set();
    let hasMovedPy = false,
        hasMovedLuau = false,
        hasMovedJs = false;
    for (const p of movedOldSet) {
        const base = posix.basename(p);
        const stem = base.replace(/\.[a-z0-9]+$/i, "");
        if (stem) movedStems.add(stem);
        if (/(?:^|\/)(?:index\.[cm]?[jt]sx?|init\.luau?|__init__\.py)$/i.test(p))
            movedBarrelDirs.add(posix.dirname(toPosix(p)));
        if (/\.pyi?$/i.test(p)) hasMovedPy = true;
        if (/\.luau?$/i.test(p)) hasMovedLuau = true;
        if (/\.[cm]?[jt]sx?$/i.test(p)) hasMovedJs = true;
    }

    for (const edge of edges) {
        const srcPath =
            nodeById.get(edge.source)?.path ||
            (typeof edge.source === "string" && artifactPaths.has(edge.source) ? edge.source : null);
        const tgtPath =
            nodeById.get(edge.target)?.path ||
            (typeof edge.target === "string" && (movedOldSet.has(edge.target) || artifactPaths.has(edge.target))
                ? edge.target
                : null);
        if (srcPath && tgtPath) {
            if (movedOldSet.has(tgtPath)) {
                candidates.add(srcPath);
                edgeLinkedCallers.add(srcPath);
            }
            if (movedOldSet.has(srcPath) && ARTIFACT_LINK_RELATIONS.has(edge.relation)) candidates.add(tgtPath);
        }
    }

    const mentionsMovedStem = (fileRel) => {
        if (movedStems.size === 0) return false;
        const safe = resolveSafeRepoFile(absRoot, realRoot, fileRel, { noSymlinks: true, allowDot: true });
        if (!safe) return false;
        try {
            const text = readFileSync(safe.realFile, "utf8");
            for (const stem of movedStems) if (text.includes(stem)) return true;
        } catch {
            /* skip unreadable */
        }
        return false;
    };

    if (movedBarrelDirs.size > 0) {
        for (const f of allFiles) {
            const fDir = posix.dirname(toPosix(f));
            if (movedBarrelDirs.has(fDir) || movedBarrelDirs.has(posix.dirname(fDir))) candidates.add(f);
        }
    }
    // Prefilter `.py`/`.luau` AND JS/TS dynamic `import()`/`vi.mock()` files by stem match instead of scanning all files blindly (RA-019 / RA-075).
    for (const f of allFiles) {
        if (candidates.has(f)) continue;
        const matchesLang =
            (hasMovedPy && /\.pyi?$/i.test(f)) ||
            (hasMovedLuau && /\.luau?$/i.test(f)) ||
            (hasMovedJs && /\.[cm]?[jt]sx?$/i.test(f));
        if (matchesLang && mentionsMovedStem(f)) candidates.add(f);
    }
    return { candidates: [...candidates], edgeLinkedCallers };
}

function rollbackMovedUpdates(absSrc, absDst, relSrc, relDst, absRoot, moveMethod, writtenBackups, createdDirs) {
    const rollbackErrors = [];
    for (let k = writtenBackups.length - 1; k >= 0; k--) {
        const b = writtenBackups[k];
        try {
            const cur = tryLstatSync(b.targetAbs) ? readFileSync(b.targetAbs) : null;
            if (!cur || !cur.equals(b.afterBytes)) {
                rollbackErrors.push(`${b.rel}: modified concurrently; skipped rollback`);
                continue;
            }
            writeFileAtomic(b.targetAbs, b.origBytes, b.origMode !== undefined ? { mode: b.origMode } : undefined);
        } catch (rbErr) {
            rollbackErrors.push(rbErr instanceof Error ? rbErr.message : String(rbErr));
        }
    }
    if (tryLstatSync(absDst) && !tryLstatSync(absSrc)) {
        try {
            moveFilesystemPath(absDst, absSrc, relDst, relSrc, absRoot, moveMethod === "git_mv");
        } catch (rbErr) {
            rollbackErrors.push(rbErr instanceof Error ? rbErr.message : String(rbErr));
        }
    }
    if (createdDirs.length > 0) pruneEmptyDirs(createdDirs);
    return rollbackErrors;
}

function writeMovedUpdatesTransactionally(absSrc, absDst, relSrc, relDst, absRoot, inGit, importerUpdates) {
    const createdDirs = [];
    const moveMethod = moveFilesystemPath(absSrc, absDst, relSrc, relDst, absRoot, inGit, createdDirs);
    const writtenBackups = [];
    try {
        for (const u of importerUpdates) {
            const targetAbs = join(absRoot, u.effective_file);
            // CAS check before writing each importer update (RA-015).
            const casErr = checkCasUnchanged(targetAbs, u.origBytes, u.effective_file);
            if (casErr) throw new Error(casErr);
            const afterBytes = Buffer.from(u.content, "utf8");
            writeFileAtomic(targetAbs, afterBytes, u.origMode !== undefined ? { mode: u.origMode } : undefined);
            writtenBackups.push({
                rel: u.effective_file,
                targetAbs,
                origBytes: u.origBytes,
                origMode: u.origMode,
                afterBytes,
            });
        }
        return { moveMethod, writtenBackups, createdDirs };
    } catch (err) {
        const rollbackErrors = rollbackMovedUpdates(
            absSrc,
            absDst,
            relSrc,
            relDst,
            absRoot,
            moveMethod,
            writtenBackups,
            createdDirs,
        );
        if (err && typeof err === "object") {
            err.rolledBack = rollbackErrors.length === 0;
            if (rollbackErrors.length > 0) {
                err.rollbackErrors = rollbackErrors;
                err.message = `${err.message} (rollback errors: ${rollbackErrors.join("; ")})`;
            }
        }
        throw err;
    }
}

function hasEmptyImportSpecifierInCode(text, fileRel) {
    const masked = maskCodePreservingLayout(text, fileRel);
    EMPTY_SPEC_RE.lastIndex = 0;
    let m;
    while ((m = EMPTY_SPEC_RE.exec(text)) !== null) {
        const kwSlice = masked.slice(m.index, m.index + m[1].length);
        if (/\b(?:from|require)\b/.test(kwSlice)) return true;
    }
    return false;
}

function isStrictValidJson(text) {
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}

function preflightMoveFileOrDir(absRoot, movePairs, importerUpdates) {
    for (const pair of movePairs || []) {
        if (!pair.oldPath || !pair.newPath || pair.oldPath === pair.newPath) {
            throw new Error(`Move preflight failed: invalid move pair ${pair.oldPath} -> ${pair.newPath}`);
        }
        const dstLst = tryLstatSync(join(absRoot, pair.newPath));
        if (dstLst && !(pair.isCaseOnlyRename && pair.oldPath.toLowerCase() === pair.newPath.toLowerCase())) {
            throw new Error(`Move preflight failed: destination already exists: ${pair.newPath}`);
        }
    }
    const syntaxUncheckedFiles = [];
    for (const u of importerUpdates) {
        if (CONFLICT_MARKER_RE.test(u.orig_content)) {
            throw new Error(`Move preflight failed: unresolved merge conflict markers in ${u.file}`);
        }
        if (u.is_artifact) {
            if (extname(u.effective_file || u.file).toLowerCase() === ".json" && isStrictValidJson(u.orig_content)) {
                try {
                    JSON.parse(u.content);
                } catch {
                    throw new Error(`Move preflight failed: invalid JSON after link rewrite in ${u.file}`);
                }
            }
            continue;
        }
        const target = u.effective_file || u.file;
        if (
            hasEmptyImportSpecifierInCode(u.content, target) &&
            !hasEmptyImportSpecifierInCode(u.orig_content, u.file)
        ) {
            throw new Error(`Move preflight failed: empty import specifier generated in ${u.file}`);
        }
        const guard = checkSyntaxDeltaSync(target, u.orig_content, u.content);
        if (!guard) {
            syntaxUncheckedFiles.push(u.file);
        } else if (!guard.ok) {
            throw new Error(
                `Move preflight failed: rewriting imports introduced syntax errors in ${u.file} (${guard.beforeErrors} -> ${guard.afterErrors} near L${guard.firstErrorLine ?? 1})`,
            );
        }
    }
    return { syntaxUncheckedFiles };
}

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

/**
 * Synchronously move a file or directory and rewrite repo-wide imports/artifact links.
 * When `opts.rebuildGraph !== false`, exposes a non-enumerable `_rebuildPromise` for callers
 * to await background graph rebuild. For explicit `test` / `rollbackOnFail` parity across
 * `src/edit/**`, prefer `moveFileOrDirAsync`.
 */
export function moveFileOrDir(rootDir, graph, srcArg, dstArg, opts = {}) {
    const dryRun = Boolean(opts.dryRun);
    const { absSrc, absDst, srcStat, relSrc, relDst, isCaseOnlyRename } = validateAndResolveMovePaths(
        rootDir,
        srcArg,
        dstArg,
    );
    const absRoot = resolve(rootDir);
    let movePairs;
    if (srcStat.isDirectory()) {
        const seenOld = new Set();
        movePairs = [];
        const addPair = (oldPath) => {
            if (!oldPath || seenOld.has(oldPath)) return;
            seenOld.add(oldPath);
            movePairs.push({ oldPath, newPath: `${relDst}${oldPath.slice(relSrc.length)}`, isCaseOnlyRename });
        };
        for (const n of graph.nodes || []) {
            if (
                (n.kind === "file" || isArtifactNode(n)) &&
                n.path &&
                (n.path === relSrc || n.path.startsWith(`${relSrc}/`))
            ) {
                addPair(n.path);
            }
        }
        for (const diskRel of collectFilesUnderDir(absRoot, absSrc)) {
            if (diskRel === relSrc || diskRel.startsWith(`${relSrc}/`)) addPair(diskRel);
        }
    } else {
        movePairs = [{ oldPath: relSrc, newPath: relDst, isCaseOnlyRename }];
    }
    const moveMap = new Map(movePairs.map((p) => [p.oldPath, p.newPath])),
        movedOldSet = new Set(moveMap.keys());
    const allFiles = [],
        artifactPaths = new Set();
    for (const n of graph.nodes || []) {
        if (!n?.path) continue;
        if (n.kind === "file") allFiles.push(n.path);
        else if (isArtifactNode(n)) {
            allFiles.push(n.path);
            artifactPaths.add(n.path);
        }
    }
    const realRoot = tryRealpath(absRoot) || absRoot;
    const { candidates: candidateFiles, edgeLinkedCallers } = collectCandidateFilesForMoveRewrite(
        graph,
        absRoot,
        realRoot,
        allFiles,
        movedOldSet,
        artifactPaths,
    );
    const importerUpdates = [];
    const rojoMounts = readRojoServiceMounts(absRoot);
    const skippedBinary = [];
    for (const fileRel of candidateFiles) {
        const safeFile = resolveSafeRepoFile(absRoot, realRoot, fileRel, { noSymlinks: true, allowDot: true });
        if (!safeFile) continue;
        const origBytes = readFileSync(safeFile.realFile);
        const decoded = decodeStrictUtf8(origBytes, fileRel);
        if (decoded.error) {
            skippedBinary.push(fileRel);
            continue;
        }
        const raw = decoded.text;
        const origLst = tryLstatSync(safeFile.realFile);
        const origMode = origLst?.isFile() ? origLst.mode & 0o777 : undefined;
        const effective = moveMap.get(fileRel) || fileRel,
            isArtifact = artifactPaths.has(fileRel);
        const updated = rewriteMovedFileImports(raw, {
            fileRel,
            effectiveFileRel: effective,
            ext: extname(fileRel).toLowerCase(),
            movePairs,
            allFiles,
            movedOldSet,
            isArtifact,
            rojoMounts,
            hasResolvedEdge: edgeLinkedCallers.has(fileRel),
        });
        if (updated !== raw) {
            importerUpdates.push({
                file: fileRel,
                effective_file: effective,
                origBytes,
                origMode,
                orig_content: raw,
                content: updated,
                is_artifact: isArtifact,
            });
        }
    }
    const { syntaxUncheckedFiles } = preflightMoveFileOrDir(absRoot, movePairs, importerUpdates);
    let rebuildPromise = null,
        moveMethod = dryRun ? "dry_run" : null,
        refreshWarning = null;
    let txMeta = null;
    if (!dryRun) {
        const inGit = isInsideGitWorktree(absRoot);
        txMeta = writeMovedUpdatesTransactionally(absSrc, absDst, relSrc, relDst, absRoot, inGit, importerUpdates);
        moveMethod = txMeta.moveMethod;
        const ctxDir = contextDirFor(absRoot, opts.contextDir);
        invalidateGraphCaches(ctxDir);
        if (opts.rebuildGraph !== false) {
            rebuildPromise = buildGraph(absRoot, { contextDir: ctxDir }).catch((err) => {
                refreshWarning = err instanceof Error ? err.message : String(err);
                return null;
            });
        }
    }
    const result = {
        dry_run: dryRun,
        from: relSrc,
        to: relDst,
        move_method: moveMethod,
        preflight: {
            candidates_checked: candidateFiles.length,
            verified_rewrites: importerUpdates.length,
            syntaxChecked: syntaxUncheckedFiles.length === 0,
            ...(syntaxUncheckedFiles.length > 0 ? { syntaxUncheckedFiles } : {}),
            ...(skippedBinary.length > 0 ? { skippedBinary } : {}),
        },
        files_moved: movePairs.length,
        moved_files: movePairs.map((p) => p.newPath),
        updated_importers: importerUpdates.map((u) => u.effective_file || u.file),
        updated_artifacts: importerUpdates.filter((u) => u.is_artifact).map((u) => u.effective_file || u.file),
    };
    if (txMeta && opts._returnTxMeta) {
        Object.defineProperty(result, "_txMeta", {
            value: { absSrc, absDst, relSrc, relDst, absRoot, ...txMeta },
            enumerable: false,
        });
    }
    if (rebuildPromise) {
        Object.defineProperty(result, "_rebuildPromise", {
            value: rebuildPromise.then((built) => {
                if (refreshWarning) result.refreshWarning = refreshWarning;
                return built;
            }),
            enumerable: false,
        });
    }
    return result;
}

/**
 * Async wrapper around `moveFileOrDir` that warms Tree-sitter grammars, awaits graph rebuild,
 * and supports uniform explicit `test` / `rollbackOnFail` / `testAll` / `strict` / `timeoutMs` / `maxBytes`
 * via the shared `runTestsAndMaybeRollback` helper (RA-070 / RA-162).
 */
export async function moveFileOrDirAsync(rootDir, graph, srcArg, dstArg, opts = {}) {
    const absRoot = resolve(rootDir);
    const ctxDir = contextDirFor(absRoot, opts.contextDir);
    const warmPaths = (graph?.nodes ?? [])
        .filter((n) => n.kind === "file" && n.path)
        .slice(0, 64)
        .map((n) => n.path);
    await warmGrammars(warmPaths);
    const res = moveFileOrDir(rootDir, graph, srcArg, dstArg, { ...opts, _returnTxMeta: true });
    if (res._rebuildPromise) await res._rebuildPromise;
    if (res.dry_run || opts.test !== true) return { ok: true, ...res };

    const targets = [...new Set([...(res.moved_files ?? [res.to]), ...(res.updated_importers ?? [])])];
    const tx = res._txMeta;
    const testOutcome = await runTestsAndMaybeRollback({
        absRoot,
        ctxDir,
        targets,
        opts,
        label: "move",
        rollbackFn: () => {
            if (!tx) return ["missing transaction metadata for rollback"];
            return rollbackMovedUpdates(
                tx.absSrc,
                tx.absDst,
                tx.relSrc,
                tx.relDst,
                tx.absRoot,
                tx.moveMethod,
                tx.writtenBackups,
                tx.createdDirs,
            );
        },
    });
    if (testOutcome.testsFailed) {
        return {
            ok: false,
            testsFailed: true,
            rolledBack: testOutcome.rolledBack,
            ...(testOutcome.rollbackErrors.length ? { rollbackErrors: testOutcome.rollbackErrors } : {}),
            testResult: testOutcome.testResult,
            ...(testOutcome.refreshWarning ? { refreshWarning: testOutcome.refreshWarning } : {}),
            error: testOutcome.error,
            ...res,
        };
    }
    return {
        ok: true,
        ...res,
        ...(testOutcome.testResult ? { testResult: testOutcome.testResult } : {}),
    };
}
