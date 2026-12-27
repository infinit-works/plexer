/**
 * Declarative safe DAG pipeline runner for `plexer batch` (`src/cli/dag-batch.js`).
 *
 * Allows multi-step read/search/edit/test/localize workflows in a single CLI call
 * with allowlisted subcommands, zero shell execution / zero eval, topological
 * dependency validation, conditional branching (`ok` | `fail` | `always`), safe
 * argv-level template interpolation (`$id.top`, `$id.files`, `$id.symbols`),
 * and bounded water-fill output pooling.
 */
import {
    BATCH_MAX_BYTES,
    BATCH_SUBCOMMAND_ALIASES,
    BATCHABLE_SUBCOMMANDS,
    OBJ_BOOL_FLAGS,
    OBJ_VAL_FLAGS,
    isMutatingBatchSub,
    poolBatchOutputs,
    tokenizeBatchSegment,
    tryParseJsonList as tryParseSharedJsonList,
} from "./batch.js";
import { stripAnsi } from "../util/ansi.js";
import { truncateUtf8Bytes } from "../util/truncate.js";

export const DAG_ALLOWED_SUBCOMMANDS = new Set(BATCHABLE_SUBCOMMANDS);

const VALID_CONDITIONS = new Set(["ok", "fail", "always"]);
const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TEMPLATE_VAR_RE = /\$([A-Za-z0-9][A-Za-z0-9_-]*)\.(top|files|symbols|exitCode|ok|text)(?:\[(\d+)\])?/g;
const STANDALONE_TEMPLATE_RE = /^\$([A-Za-z0-9][A-Za-z0-9_-]*)\.(top|files|symbols|exitCode|ok|text)(?:\[(\d+)\])?$/;

const MAX_EXTRACTED_ITEMS = 16;
const MAX_STEP_TEXT_BYTES = 16384;

const KNOWN_FILE_EXT_RE =
    /\.(?:[cm]?[jt]sx?|pyi?|luau?|go|rs|java|kt|kts|swift|rb|php|cs|dart|gd|ex|exs|erl|sql|sh|bash|zsh|md|mdx|rst|adoc|json|jsonc|ya?ml|toml|html?|css|scss|sass|less|vue|svelte|astro|c|cc|cpp|cxx|h|hh|hpp|proto|prisma|graphql|gql|txt|cfg|ini|xml|zig|nix|ml|mli|hs|scala|clj|cljs|sol|cu|cuh|gleam|tf|hcl|r)$/i;
const SLASH_FILE_EXT_RE = /\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const IGNORED_PATH_PREFIX_RE = /^(?:https?:|file:|node:|internal\/|webpack:|data:)/i;

function isPlainObject(val) {
    return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

const tryParseJsonList = (text) => tryParseSharedJsonList(text, ["steps", "dag"]);

function extractRawDagList(rawArgs, opts = {}) {
    if (Array.isArray(rawArgs) && rawArgs.length > 0 && rawArgs.every(isPlainObject)) {
        return rawArgs;
    }
    if (isPlainObject(rawArgs)) {
        const candidate = rawArgs.steps ?? rawArgs.dag ?? rawArgs.commands ?? rawArgs.ops ?? rawArgs.batch;
        return Array.isArray(candidate) ? candidate : null;
    }
    const rawStr = Array.isArray(rawArgs) ? rawArgs.join(" ").trim() : String(rawArgs ?? "").trim();
    const joined = rawStr || (typeof opts?.stdinText === "string" ? opts.stdinText.trim() : "");
    if (!joined) return null;

    if (!joined.includes(" ") && !joined.includes("\n") && !joined.startsWith("[") && !joined.startsWith("{")) {
        const b64 = tryParseJsonList(Buffer.from(joined, "base64url").toString("utf8"));
        if (b64) return b64;
    }
    if (joined.startsWith("[") || joined.startsWith("{")) {
        return tryParseJsonList(joined);
    }
    return null;
}

export function isDagBatchPayload(rawArgs, opts = {}) {
    const list = extractRawDagList(rawArgs, opts);
    if (!Array.isArray(list) || list.length === 0) return false;
    if (!list.every(isPlainObject)) return false;
    return list.some((item) => item.id !== undefined || item.on !== undefined || item.after !== undefined);
}

function parseStepCommandArgv(item, stepId) {
    const rawCmd = item.cmd ?? item.command ?? item.op ?? item.tool;
    if (rawCmd === undefined || rawCmd === null) {
        throw new Error(`DAG step "${stepId}": missing required "cmd" field`);
    }

    let argv;
    if (Array.isArray(rawCmd)) {
        argv = rawCmd.map((t) => String(t));
    } else if (typeof rawCmd === "string") {
        const cleaned = rawCmd.trim().replace(/^plexer\s+/, "");
        if (!cleaned) {
            throw new Error(`DAG step "${stepId}": empty "cmd" string`);
        }
        argv = tokenizeBatchSegment(cleaned);
        if (Array.isArray(item.args)) {
            for (const a of item.args) argv.push(String(a));
        }
    } else {
        throw new Error(`DAG step "${stepId}": "cmd" must be a string or string array`);
    }

    if (argv.length === 0 || !argv[0]) {
        throw new Error(`DAG step "${stepId}": empty command argv`);
    }

    // Support optional object-style target/flags when cmd was a bare subcommand
    if (argv.length === 1 && !Array.isArray(rawCmd)) {
        if (item.oldName && item.newName) {
            argv.push(String(item.oldName), String(item.newName));
        } else if (item.src && item.dst) {
            argv.push(String(item.src), String(item.dst));
        } else {
            const targets =
                item.targets ??
                item.target ??
                item.spans ??
                item.span ??
                item.queries ??
                item.query ??
                item.patterns ??
                item.pattern ??
                item.symbols ??
                item.symbol ??
                item.files ??
                item.file ??
                item.path;
            if (Array.isArray(targets)) {
                for (const t of targets) if (t != null) argv.push(String(t));
            } else if (targets != null && targets !== "") {
                argv.push(String(targets));
            }
        }
    }
    if (!Array.isArray(rawCmd)) {
        for (const [k, flag] of OBJ_BOOL_FLAGS) if (item[k] === true) argv.push(flag);
        if (item.source === false) argv.push("--no-source");
        for (const [k, flag] of OBJ_VAL_FLAGS) if (item[k] != null) argv.push(flag, String(item[k]));
        if (item.in != null) {
            for (const sc of Array.isArray(item.in) ? item.in : [item.in]) {
                if (sc) argv.push("--in", String(sc));
            }
        }
    }

    for (const tok of argv) {
        if (tok.includes("\0")) {
            throw new Error(`DAG step "${stepId}": NUL byte not permitted in command arguments`);
        }
    }

    const head = argv[0];
    const mapped = BATCH_SUBCOMMAND_ALIASES[head] ?? head;
    if (!DAG_ALLOWED_SUBCOMMANDS.has(mapped)) {
        throw new Error(`DAG step "${stepId}": disallowed subcommand "${head}"`);
    }
    return mapped === head ? argv : [mapped, ...argv.slice(1)];
}

function normalizeAfter(rawAfter, stepId, hasExplicitOn, prevId) {
    if (rawAfter === undefined || rawAfter === null) {
        return hasExplicitOn && prevId ? [prevId] : [];
    }
    const rawList = typeof rawAfter === "string" ? [rawAfter] : Array.isArray(rawAfter) ? rawAfter : null;
    if (!rawList) {
        throw new Error(`DAG step "${stepId}": "after" must be a step id string or array of step ids`);
    }
    const out = [];
    const seen = new Set();
    for (const ref of rawList) {
        if (typeof ref !== "string" || !ref.trim()) {
            throw new Error(`DAG step "${stepId}": invalid "after" reference`);
        }
        const trimmed = ref.trim();
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            out.push(trimmed);
        }
    }
    return out;
}

function topoSortSteps(steps) {
    const byId = new Map(steps.map((s) => [s.id, s]));
    const inDegree = new Map();
    const dependents = new Map();

    for (const s of steps) {
        inDegree.set(s.id, 0);
        dependents.set(s.id, []);
    }

    for (const s of steps) {
        for (const depId of s.after) {
            if (depId === s.id) {
                throw new Error(`DAG cycle detected: step "${s.id}" depends on itself`);
            }
            if (!byId.has(depId)) {
                throw new Error(`DAG step "${s.id}": unknown "after" reference "${depId}"`);
            }
            dependents.get(depId).push(s.id);
            inDegree.set(s.id, inDegree.get(s.id) + 1);
        }
    }

    // Kahn's algorithm with declaration-order priority for determinism
    const ready = steps.filter((s) => inDegree.get(s.id) === 0);
    const ordered = [];

    while (ready.length > 0) {
        ready.sort((a, b) => a.index - b.index);
        const current = ready.shift();
        ordered.push(current);
        for (const nextId of dependents.get(current.id)) {
            const deg = inDegree.get(nextId) - 1;
            inDegree.set(nextId, deg);
            if (deg === 0) ready.push(byId.get(nextId));
        }
    }

    if (ordered.length !== steps.length) {
        const cycleIds = steps.filter((s) => (inDegree.get(s.id) ?? 0) > 0).map((s) => s.id);
        throw new Error(`DAG cycle detected involving step(s): ${cycleIds.join(", ")}`);
    }

    return ordered;
}

export function parseDagSteps(rawArgs, opts = {}) {
    const list = extractRawDagList(rawArgs, opts);
    if (!Array.isArray(list) || list.length === 0) {
        throw new Error("DAG batch: expected a non-empty JSON array of step objects");
    }

    const usedIds = new Set();
    let autoCounter = 1;
    const steps = [];
    let prevId = null;

    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!isPlainObject(item)) {
            throw new Error(`DAG step at index ${i}: expected a step object`);
        }

        let id;
        if (item.id !== undefined && item.id !== null) {
            if (typeof item.id !== "string" || !STEP_ID_RE.test(item.id.trim())) {
                throw new Error(`DAG step at index ${i}: invalid step id "${item.id}"`);
            }
            id = item.id.trim();
            if (usedIds.has(id)) {
                throw new Error(`DAG batch: duplicate step id "${id}"`);
            }
        } else {
            while (usedIds.has(`s${autoCounter}`)) autoCounter++;
            id = `s${autoCounter++}`;
        }
        usedIds.add(id);

        const hasExplicitOn = item.on !== undefined && item.on !== null;
        const after = normalizeAfter(item.after, id, hasExplicitOn, prevId);

        let on;
        if (hasExplicitOn) {
            const normOn = String(item.on).trim().toLowerCase();
            if (!VALID_CONDITIONS.has(normOn)) {
                throw new Error(
                    `DAG step "${id}": invalid "on" condition "${item.on}" (expected "ok", "fail", or "always")`,
                );
            }
            on = normOn;
        } else {
            on = after.length > 0 ? "ok" : "always";
        }

        const argv = parseStepCommandArgv(item, id);
        steps.push({
            id,
            subcommand: argv[0],
            argv,
            after,
            on,
            index: i,
        });
        prevId = id;
    }

    return topoSortSteps(steps);
}

function isPlausibleRepoPath(raw) {
    if (!raw || typeof raw !== "string") return false;
    const p = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (
        !p ||
        p.length > 260 ||
        p.startsWith("/") ||
        p.startsWith("-") ||
        p === ".." ||
        p.startsWith("../") ||
        IGNORED_PATH_PREFIX_RE.test(p)
    )
        return false;
    if (/^\d+(?:\.\d+)+$/.test(p)) return false;
    if (p.includes("/")) return SLASH_FILE_EXT_RE.test(p);
    return KNOWN_FILE_EXT_RE.test(p);
}

function pushBoundedUnique(arr, seen, value, max = MAX_EXTRACTED_ITEMS) {
    if (!value || seen.has(value) || arr.length >= max) return;
    seen.add(value);
    arr.push(value);
}

function cleanSymbolCandidate(raw) {
    if (!raw || typeof raw !== "string") return null;
    const s = raw.trim().replace(/^[`'"(]+|[`'")]+$/g, "");
    if (!s || s.length > 120) return null;
    if (
        /^(?:L?\d+(?:-L?\d+)?|file|function|method|class|module|const|let|var|type|interface|struct|enum|trait|null|undefined|true|false)$/i.test(
            s,
        )
    ) {
        return null;
    }
    if (!/^[A-Za-z_$][A-Za-z0-9_$.:#-]*$/.test(s)) return null;
    return s;
}

function extractFromJsonStdout(raw, state) {
    if (!raw.startsWith("{") && !raw.startsWith("[")) return;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return;
    }
    const visit = (node, depth = 0) => {
        if (!node || depth > 5) return;
        if (Array.isArray(node)) {
            for (const el of node.slice(0, 32)) visit(el, depth + 1);
            return;
        }
        if (typeof node !== "object") return;
        if (typeof node.pointer === "string") {
            const m = /^(.+?):(L?\d+(?:-L?\d+)?|[A-Za-z_$][A-Za-z0-9_$.]*)$/.exec(node.pointer.trim());
            if (m && isPlausibleRepoPath(m[1])) {
                const file = m[1].replace(/\\/g, "/").replace(/^\.\//, "");
                if (!state.top) state.top = `${file}:${m[2]}`;
                pushBoundedUnique(state.files, state.seenFiles, file);
            }
        }
        if (typeof node.file === "string" && isPlausibleRepoPath(node.file)) {
            const file = node.file.replace(/\\/g, "/").replace(/^\.\//, "");
            pushBoundedUnique(state.files, state.seenFiles, file);
            if (typeof node.symbol === "object" && node.symbol?.name) {
                const sym = cleanSymbolCandidate(node.symbol.name);
                if (sym) {
                    pushBoundedUnique(state.symbols, state.seenSymbols, sym);
                    if (!state.top) state.top = `${file}:${sym}`;
                }
            } else if (typeof node.span === "string" && /^L?\d+/.test(node.span) && !state.top) {
                state.top = `${file}:${node.span}`;
            }
        }
        if (typeof node.path === "string" && isPlausibleRepoPath(node.path)) {
            pushBoundedUnique(state.files, state.seenFiles, node.path.replace(/\\/g, "/").replace(/^\.\//, ""));
        }
        if (typeof node.name === "string" && node.kind && node.kind !== "file") {
            const sym = cleanSymbolCandidate(node.name);
            if (sym) pushBoundedUnique(state.symbols, state.seenSymbols, sym);
        }
        for (const k of ["hits", "frames", "blocks", "groups", "results", "callers", "callees", "targets", "files"]) {
            if (node[k] !== undefined) visit(node[k], depth + 1);
        }
    };
    visit(parsed);
}

function scanTextLinesForOutputs(lines, subcommand, state) {
    const recordPointer = (file, suffix) => {
        const cleanFile = file.replace(/\\/g, "/").replace(/^\.\//, "");
        if (!isPlausibleRepoPath(cleanFile)) return false;
        pushBoundedUnique(state.files, state.seenFiles, cleanFile);
        if (!state.top && suffix) state.top = `${cleanFile}:${suffix}`;
        return true;
    };

    const LOC_FRAME_RE =
        /^\s*#\d+\s+([^\s:]+):(\d+)(?:\s+in\s+([A-Za-z_$][A-Za-z0-9_$.]*))?(?:\s+\([^)]*\b(L\d+(?:-L?\d+)?)\))?/;
    /** A place in an `explore` answer: `src/a.js:L3-L9  Owner.name  (excerpt)`. */
    const EXPLORE_PLACE_RE = /^([^\s:]+):(L\d+(?:-L?\d+)?) {2}([A-Za-z_$][\w$.#]*)/;
    const GREP_GROUP_RE = /^([A-Za-z_$][A-Za-z0-9_$.]*)\s+·\s+[a-z_]+\s+·\s+([^\s:]+):(L\d+(?:-L?\d+)?)/;
    const CALLER_PARENS_RE = /\b([A-Za-z_$][A-Za-z0-9_$.]*)\s+\(([^\s:()]+):(L?\d+(?:-L?\d+)?)\)/g;
    const PTR_SPAN_RE =
        /(?:^|[\s([{'",])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7}):(L\d+(?:-L?\d+)?|\d+-\d+)(?=$|[\s)\]}'",.;])/g;
    const PTR_LINE_RE =
        /(?:^|[\s([{'",])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7}):(\d+)(?::\d+)?(?=$|[\s)\]}'",.;])/g;
    const PTR_SYM_RE =
        /(?:^|[\s([{'",])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7}):([A-Za-z_$][A-Za-z0-9_$.]*)(?=$|[\s)\]}'",.;])/g;
    const BARE_FILE_RE =
        /(?:^|[\s([{'",])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s)\]}'",:;])/g;

    for (const line of lines) {
        if (!line.trim()) continue;

        let m = LOC_FRAME_RE.exec(line);
        if (m) {
            const file = m[1],
                lineNum = m[2],
                sym = cleanSymbolCandidate(m[3]),
                span = m[4];
            if (sym) pushBoundedUnique(state.symbols, state.seenSymbols, sym);
            if (subcommand === "test" && sym) {
                recordPointer(file, sym);
            } else if (span) {
                recordPointer(file, span);
            } else if (sym) {
                recordPointer(file, sym);
            } else {
                recordPointer(file, `L${lineNum}`);
            }
            continue;
        }

        m = EXPLORE_PLACE_RE.exec(line);
        if (m) {
            const sym = cleanSymbolCandidate(m[3]);
            if (sym) pushBoundedUnique(state.symbols, state.seenSymbols, sym);
            recordPointer(m[1], m[2]);
            continue;
        }

        m = GREP_GROUP_RE.exec(line);
        if (m) {
            const sym = cleanSymbolCandidate(m[1]);
            if (sym) pushBoundedUnique(state.symbols, state.seenSymbols, sym);
            recordPointer(m[2], m[3]);
            continue;
        }

        CALLER_PARENS_RE.lastIndex = 0;
        while ((m = CALLER_PARENS_RE.exec(line)) !== null) {
            const sym = cleanSymbolCandidate(m[1]);
            if (sym) pushBoundedUnique(state.symbols, state.seenSymbols, sym);
            const sp = m[3].startsWith("L") ? m[3] : `L${m[3]}`;
            recordPointer(m[2], sp);
        }

        PTR_SPAN_RE.lastIndex = 0;
        while ((m = PTR_SPAN_RE.exec(line)) !== null) {
            const sp = m[2].startsWith("L") ? m[2] : `L${m[2].replace(/-(\d+)$/, "-L$1")}`;
            recordPointer(m[1], sp);
        }

        PTR_SYM_RE.lastIndex = 0;
        while ((m = PTR_SYM_RE.exec(line)) !== null) {
            if (/^L\d+$/.test(m[2])) continue;
            const sym = cleanSymbolCandidate(m[2]);
            if (sym) pushBoundedUnique(state.symbols, state.seenSymbols, sym);
            recordPointer(m[1], m[2]);
        }

        PTR_LINE_RE.lastIndex = 0;
        while ((m = PTR_LINE_RE.exec(line)) !== null) {
            recordPointer(m[1], `L${m[2]}`);
        }

        BARE_FILE_RE.lastIndex = 0;
        while ((m = BARE_FILE_RE.exec(line)) !== null) {
            if (isPlausibleRepoPath(m[1])) {
                pushBoundedUnique(state.files, state.seenFiles, m[1].replace(/\\/g, "/").replace(/^\.\//, ""));
            }
        }
    }
}

export function extractStepOutputs(subcommand, stdout, exitCode = 0) {
    const code = Number.isFinite(Number(exitCode)) ? Number(exitCode) : 0;
    const clean = stripAnsi(String(stdout ?? ""));
    const boundedText = truncateUtf8Bytes(clean, MAX_STEP_TEXT_BYTES, "…");
    const state = {
        top: null,
        files: [],
        symbols: [],
        seenFiles: new Set(),
        seenSymbols: new Set(),
    };

    const trimmed = clean.trim();
    if (trimmed) {
        extractFromJsonStdout(trimmed, state);

        // Scan non-fenced lines first so code snippets don't pollute headers
        const nonFenced = [];
        const allLines = clean.split(/\r?\n/);
        let inFence = false;
        for (const line of allLines) {
            if (/^\s*```/.test(line)) {
                inFence = !inFence;
                continue;
            }
            if (!inFence) nonFenced.push(line);
        }
        scanTextLinesForOutputs(nonFenced, subcommand, state);
        if (!state.top && state.files.length === 0 && nonFenced.length < allLines.length) {
            scanTextLinesForOutputs(allLines, subcommand, state);
        }
    }

    if (!state.top && state.files.length > 0) {
        state.top = state.files[0];
    }

    return {
        top: state.top,
        files: state.files,
        symbols: state.symbols,
        exitCode: code,
        ok: code === 0,
        text: boundedText,
    };
}

function lookupStepResult(resultsById, stepId) {
    if (!resultsById) return null;
    if (resultsById instanceof Map) return resultsById.get(stepId) ?? null;
    return Object.prototype.hasOwnProperty.call(resultsById, stepId) ? resultsById[stepId] : null;
}

function resolveTemplateRef(resultsById, stepId, field, indexStr) {
    const res = lookupStepResult(resultsById, stepId);
    if (!res || res.skipped) return { empty: true, value: null, isArray: false };

    if (field === "top") {
        const v = res.top;
        return v !== null && v !== undefined && String(v) !== ""
            ? { empty: false, value: String(v), isArray: false }
            : { empty: true, value: null, isArray: false };
    }
    if (field === "files" || field === "symbols") {
        const list = Array.isArray(res[field])
            ? res[field].filter((x) => x !== null && x !== undefined && String(x) !== "")
            : [];
        if (indexStr !== undefined) {
            const idx = Number(indexStr);
            const item = Number.isInteger(idx) && idx >= 0 && idx < list.length ? String(list[idx]) : null;
            return item !== null
                ? { empty: false, value: item, isArray: false }
                : { empty: true, value: null, isArray: false };
        }
        return list.length > 0
            ? { empty: false, value: list.map(String), isArray: true }
            : { empty: true, value: null, isArray: true };
    }
    if (field === "exitCode") {
        return typeof res.exitCode === "number"
            ? { empty: false, value: String(res.exitCode), isArray: false }
            : { empty: true, value: null, isArray: false };
    }
    if (field === "ok") {
        return typeof res.ok === "boolean"
            ? { empty: false, value: String(res.ok), isArray: false }
            : { empty: true, value: null, isArray: false };
    }
    if (field === "text") {
        const v = typeof res.text === "string" ? res.text.trim() : "";
        return v ? { empty: false, value: v, isArray: false } : { empty: true, value: null, isArray: false };
    }
    return { empty: true, value: null, isArray: false };
}

const DAG_VALUE_FLAGS = new Set([
    "--body",
    "--body-file",
    "--batch",
    "--mode",
    "--in",
    "--path",
    "--ext",
    "--dir",
    "--session",
    "--limit",
    "-n",
    "--depth",
    "-d",
    "--direction",
    "--context",
    "-C",
    "--before-context",
    "-B",
    "--after-context",
    "-A",
    "--max-count",
    "-m",
    "--max-lines",
    "--max-bytes",
    "--budget",
    "--confidence",
    "--focus",
    "-f",
    "--lines",
    "-l",
    "--query",
    "--section",
    "--base",
    "--format",
    "--export-viz",
    "--title",
    "--timeout",
    "--timeout-ms",
    "--max-items",
    "--max-paths",
    "--add-param",
    "--pass-arg",
    "--remove-param",
    "--reorder",
    "--rename-param",
    "--symbols",
    "--to",
    "--max-iterations",
    "--regexp",
    "-e",
    "--since",
    "--scope",
    "--file",
    "--kind",
    "--only",
    "--rule",
    "--lens",
    "--import",
    "--fail-on",
    "--sort",
    "--top",
]);

function hasLaterFlagToken(argv, fromIdx) {
    for (let j = fromIdx; j < argv.length; j++) {
        const t = String(argv[j] ?? "");
        if (t === "--" || t.startsWith("-")) return true;
    }
    return false;
}

export function interpolateDagArgv(argv, resultsById) {
    if (!Array.isArray(argv)) {
        return { argv: [], skipped: true, reason: "invalid argv" };
    }
    const expanded = [];
    let afterDd = false;
    let prevExpectsValue = false;
    const pushPositionalValue = (val, fullTok, rawIdx) => {
        if (!afterDd && !prevExpectsValue && val.startsWith("-")) {
            if (hasLaterFlagToken(argv, rawIdx + 1)) {
                return { ok: false, reason: `refusing flag-like template expansion for ${fullTok}` };
            }
            expanded.push("--");
            afterDd = true;
        }
        expanded.push(val);
        prevExpectsValue = false;
        return { ok: true };
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = String(argv[i]);
        if (!afterDd && !prevExpectsValue && arg === "--") {
            expanded.push(arg);
            afterDd = true;
            prevExpectsValue = false;
            continue;
        }
        const standalone = STANDALONE_TEMPLATE_RE.exec(arg);
        if (standalone) {
            const [fullTok, stepId, field, idxStr] = standalone;
            const resolved = resolveTemplateRef(resultsById, stepId, field, idxStr);
            if (resolved.empty) {
                return { argv: [], skipped: true, reason: `empty template ${fullTok}` };
            }
            if (resolved.isArray) {
                for (const item of resolved.value) {
                    const pushed = pushPositionalValue(item, fullTok, i);
                    if (!pushed.ok) return { argv: [], skipped: true, reason: pushed.reason };
                }
            } else {
                const pushed = pushPositionalValue(resolved.value, fullTok, i);
                if (!pushed.ok) return { argv: [], skipped: true, reason: pushed.reason };
            }
            continue;
        }

        let emptyTok = null;
        TEMPLATE_VAR_RE.lastIndex = 0;
        const replaced = arg.replace(TEMPLATE_VAR_RE, (fullTok, stepId, field, idxStr) => {
            if (emptyTok) return fullTok;
            const resolved = resolveTemplateRef(resultsById, stepId, field, idxStr);
            if (resolved.empty) {
                emptyTok = fullTok;
                return fullTok;
            }
            return resolved.isArray ? resolved.value.join(",") : resolved.value;
        });

        if (emptyTok) {
            return { argv: [], skipped: true, reason: `empty template ${emptyTok}` };
        }
        if (replaced !== arg && !afterDd && !prevExpectsValue && !arg.startsWith("-") && replaced.startsWith("-")) {
            const pushed = pushPositionalValue(replaced, arg, i);
            if (!pushed.ok) return { argv: [], skipped: true, reason: pushed.reason };
            continue;
        }
        expanded.push(replaced);
        prevExpectsValue = !afterDd && !prevExpectsValue && DAG_VALUE_FLAGS.has(replaced);
    }

    return { argv: expanded, skipped: false, reason: null };
}

function checkStepCondition(step, resultsById) {
    if (step.after.length === 0 || step.on === "always") {
        return { shouldRun: true, reason: null };
    }
    const depResults = step.after.map((depId) => ({ depId, res: resultsById.get(depId) }));

    if (step.on === "ok") {
        for (const { depId, res } of depResults) {
            if (!res || res.skipped) {
                return { shouldRun: false, reason: `dependency "${depId}" was skipped` };
            }
            if (!res.ok) {
                return { shouldRun: false, reason: `dependency "${depId}" failed (exit ${res.exitCode})` };
            }
        }
        return { shouldRun: true, reason: null };
    }

    if (step.on === "fail") {
        const anyFailed = depResults.some(({ res }) => res && !res.skipped && !res.ok);
        if (!anyFailed) {
            return { shouldRun: false, reason: `condition on:fail not met (${step.after.join(", ")} did not fail)` };
        }
        return { shouldRun: true, reason: null };
    }

    return { shouldRun: true, reason: null };
}

export async function executeDagBatch(stepsInput, runStepFn, { maxBytes = BATCH_MAX_BYTES, onTruncate } = {}) {
    if (typeof runStepFn !== "function") {
        throw new Error("executeDagBatch requires a runStepFn callback");
    }
    const steps =
        Array.isArray(stepsInput) &&
        stepsInput.length > 0 &&
        Array.isArray(stepsInput[0]?.argv) &&
        Array.isArray(stepsInput[0]?.after)
            ? stepsInput
            : parseDagSteps(stepsInput);

    const budget = Math.max(0, Math.floor(Number(maxBytes)));
    const resultsById = new Map();
    const stepResults = new Array(steps.length);
    const blocks = [];
    const errors = [];
    let ran = 0;
    let skipped = 0;
    let failed = 0;
    const DAG_READ_CONCURRENCY = 4;

    const makeSkippedRec = (step, reason) => ({
        id: step.id,
        subcommand: step.subcommand,
        argv: [...step.argv],
        skipped: true,
        reason,
        ok: false,
        exitCode: null,
        top: null,
        files: [],
        symbols: [],
        text: "",
        stdout: "",
        stderr: "",
    });
    const runPreparedStep = async ({ idx, step, interp }) => {
        let rawRes;
        try {
            rawRes = await runStepFn(interp.argv, { step, resultsById, index: idx });
        } catch (err) {
            rawRes = {
                stdout: "",
                stderr: err instanceof Error ? err.message : String(err),
                exitCode: 1,
            };
        }
        const stdout = String(rawRes?.stdout ?? "");
        const stderr = String(rawRes?.stderr ?? "");
        const exitCode = Number.isFinite(Number(rawRes?.exitCode)) ? Number(rawRes.exitCode) : 0;
        const extracted = extractStepOutputs(step.subcommand, stdout, exitCode);
        return {
            idx,
            interp,
            rec: {
                id: step.id,
                subcommand: step.subcommand,
                argv: interp.argv,
                skipped: false,
                reason: null,
                stdout,
                stderr,
                ...extracted,
            },
        };
    };

    const completed = new Set();
    while (completed.size < steps.length) {
        const runnable = [];
        for (let i = 0; i < steps.length; i++) {
            const step = steps[i];
            if (completed.has(step.id)) continue;
            if (!step.after.every((dep) => completed.has(dep))) continue;
            const cond = checkStepCondition(step, resultsById);
            if (!cond.shouldRun) {
                const rec = makeSkippedRec(step, cond.reason);
                resultsById.set(step.id, rec);
                stepResults[i] = rec;
                completed.add(step.id);
                skipped++;
                continue;
            }
            const interp = interpolateDagArgv(step.argv, resultsById);
            if (interp.skipped) {
                const rec = makeSkippedRec(step, interp.reason);
                resultsById.set(step.id, rec);
                stepResults[i] = rec;
                completed.add(step.id);
                skipped++;
                continue;
            }
            const subcmd = BATCH_SUBCOMMAND_ALIASES[interp.argv[0]] ?? interp.argv[0];
            if (!DAG_ALLOWED_SUBCOMMANDS.has(subcmd)) {
                throw new Error(`DAG step "${step.id}": disallowed subcommand "${interp.argv[0]}"`);
            }
            runnable.push({ idx: i, step, interp, mutating: isMutatingBatchSub(subcmd) });
        }
        if (runnable.length === 0) continue;

        const firstMut = runnable.findIndex((r) => r.mutating);
        const wave = firstMut === 0 ? [runnable[0]] : firstMut > 0 ? runnable.slice(0, firstMut) : runnable;
        let waveOut;
        if (wave.length === 1) {
            waveOut = [await runPreparedStep(wave[0])];
        } else {
            waveOut = new Array(wave.length);
            let cursor = 0;
            const workers = Array.from({ length: Math.min(DAG_READ_CONCURRENCY, wave.length) }, async () => {
                while (cursor < wave.length) {
                    const pos = cursor++;
                    waveOut[pos] = await runPreparedStep(wave[pos]);
                }
            });
            await Promise.all(workers);
        }
        for (const item of waveOut) {
            resultsById.set(item.rec.id, item.rec);
            stepResults[item.idx] = item.rec;
            completed.add(item.rec.id);
            ran++;
            if (!item.rec.ok) failed++;
        }
    }

    for (let i = 0; i < stepResults.length; i++) {
        const rec = stepResults[i];
        if (!rec || rec.skipped) continue;
        if (rec.stdout.trim()) {
            blocks.push(`[${rec.id}] ${rec.argv.join(" ")}\n${rec.stdout.trimEnd()}`);
        }
        if (rec.stderr.trim()) {
            errors.push(`[${rec.id}] ${rec.stderr.trimEnd()}`);
        }
    }

    const summary = `dag: ${ran} ran, ${skipped} skipped, ${failed} failed`;
    const headerBytes = Buffer.byteLength(`${summary}\n`, "utf8");
    const pooled = poolBatchOutputs(blocks, budget - headerBytes - 1, onTruncate);
    const output = pooled ? `${summary}\n\n${pooled}` : truncateUtf8Bytes(`${summary}\n`, budget);

    return {
        ok: failed === 0,
        summary,
        output,
        stdout: output,
        stderr: errors.join("\n"),
        ran,
        skipped,
        failed,
        steps: stepResults,
        resultsById,
    };
}
