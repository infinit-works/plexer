/**
 * Which files a shell command changed. The time and the list of indexed files are noted before the command, and the
 * files are looked at after it, so it does not matter how the command changed them.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readFingerprint } from "../../../graph/fingerprint.js";
import { readJson, tryFsCall } from "../../../util/fs.js";
import { contextDirFor } from "../../../util/paths.js";
import { agyTempDir, cacheDir } from "../../../util/state.js";

const PREFIX = "plexer-command-";
const KEEP_NOTE_MS = 24 * 60 * 60 * 1000;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const READ_ONLY_SIMPLE_CMDS = new Set([
    "rg",
    "grep",
    "egrep",
    "fgrep",
    "ls",
    "tree",
    "pwd",
    "which",
    "realpath",
    "readlink",
    "dirname",
    "basename",
    "stat",
    "file",
    "wc",
    "head",
    "tail",
    "cat",
    "nl",
    "cut",
    "tr",
    "uniq",
    "diff",
    "cmp",
    "comm",
    "md5sum",
    "sha256sum",
    "shasum",
    "jq",
    "echo",
    "printf",
    "env",
    "printenv",
    "uname",
    "id",
    "whoami",
    "date",
    "nproc",
    "du",
    "df",
]);

const READ_ONLY_GIT_SUBS = new Set([
    "status",
    "diff",
    "log",
    "show",
    "branch",
    "rev-parse",
    "ls-files",
    "ls-tree",
    "grep",
    "blame",
    "describe",
    "shortlog",
    "rev-list",
    "merge-base",
    "cat-file",
    "name-rev",
    "for-each-ref",
]);

const READ_ONLY_GIT_GLOBAL_BOOL = new Set(["--no-pager", "-P", "--literal-pathspecs", "--no-optional-locks"]);
const READ_ONLY_GIT_BRANCH_FLAGS = new Set([
    "-a",
    "--all",
    "-r",
    "--remotes",
    "-v",
    "-vv",
    "--verbose",
    "-l",
    "--list",
    "--show-current",
    "--no-color",
    "--color",
    "--merged",
    "--no-merged",
    "--contains",
    "--no-contains",
    "--abbrev",
]);
const READ_ONLY_GIT_BRANCH_PREFIXES = [
    "--format=",
    "--sort=",
    "--color=",
    "--abbrev=",
    "--contains=",
    "--no-contains=",
];

const READ_ONLY_PLEXER_SUBS = new Set([
    "explore",
    "read",
    "view",
    "batch",
    "grep",
    "callers",
    "callees",
    "impact",
    "blast",
    "map",
    "tree",
    "ls",
    "files",
    "overview",
    "diag",
    "diff",
    "status",
    "check",
    "health",
    "help",
    "--help",
    "-h",
    "--version",
    "-v",
]);
const PLEXER_GLOBAL_VALUE_FLAGS = new Set(["--dir", "--session"]);
const PLEXER_GLOBAL_BOOL_FLAGS = new Set([
    "--json",
    "--no-daemon",
    "--daemon",
    "--no-refresh",
    "--refresh",
    "--terse",
    "--no-terse",
]);
const HEALTH_MUTATING_ARGS = new Set([
    "fix",
    "waive",
    "unwaive",
    "review",
    "--fix",
    "--apply",
    "--write",
    "--waive",
    "--unwaive",
    "--baseline",
    "--save",
]);
const BATCH_MUTATING_RE = /(?:^|\s|;;)(?:patch|rename|move|refactor|build|learn)\b|--(?:apply|fix|write|waive)\b/i;

let watchEpochProvider = null;

/** Registers a daemon watch-epoch provider returning `{ epoch, clean }` for active watched repos, or null. */
export function registerWatchEpochProvider(fn) {
    watchEpochProvider = typeof fn === "function" ? fn : null;
}

function getWatchState(root) {
    if (!watchEpochProvider || !root) return null;
    const st = watchEpochProvider(resolve(root));
    return st && typeof st.epoch === "number" ? st : null;
}

function extractCommandString(input) {
    if (typeof input === "string") return input;
    const args = input?.toolCall?.args ?? input?.tool_input ?? input?.args ?? {};
    const raw = args?.CommandLine ?? args?.command ?? args?.cmd ?? "";
    if (Array.isArray(raw)) {
        return raw.length === 3 && /^-[a-z]*c$/i.test(String(raw[1] ?? "")) ? String(raw[2] ?? "") : raw.join(" ");
    }
    return typeof raw === "string" ? raw : "";
}

function scanSingleQuoted(cmd, start) {
    const end = cmd.indexOf("'", start + 1);
    return end === -1 ? null : { text: cmd.slice(start + 1, end), nextIdx: end };
}

function scanDoubleQuoted(cmd, start) {
    let text = "";
    for (let i = start + 1; i < cmd.length; i++) {
        const ch = cmd[i];
        if (ch === '"') return { text, nextIdx: i };
        if (ch === "\\") {
            if (i + 1 >= cmd.length) return null;
            text += cmd[++i];
            continue;
        }
        if (ch === "`" || (ch === "$" && cmd[i + 1] === "(")) return null;
        text += ch;
    }
    return null;
}

function matchSafeStderrRedir(cmd, pos, hasTok, cur) {
    if (!hasTok || cur !== "2") return null;
    return /^>(?:\/dev\/null|&1)(?=$|[\s|;&])/.exec(cmd.slice(pos));
}

function readSeparatorStep(cmd, pos) {
    const ch = cmd[pos];
    const next = cmd[pos + 1] ?? "";
    if (ch === ";") return 0;
    if (ch === "|") return next === "|" ? 1 : 0;
    if (ch === "&") return next === "&" ? 1 : -1;
    return null;
}

const FORBIDDEN_UNQUOTED_CHARS = new Set(["`", "(", ")", "<"]);

function consumeSpecialChar(cmd, i, st) {
    const ch = cmd[i];
    if (ch === "'" || ch === '"') {
        const quoted = ch === "'" ? scanSingleQuoted(cmd, i) : scanDoubleQuoted(cmd, i);
        if (!quoted) return -1;
        st.cur += quoted.text;
        st.hasTok = true;
        return quoted.nextIdx;
    }
    if (ch === "\\") {
        if (i + 1 >= cmd.length) return -1;
        st.cur += cmd[i + 1];
        st.hasTok = true;
        return i + 1;
    }
    if (FORBIDDEN_UNQUOTED_CHARS.has(ch) || (ch === "$" && cmd[i + 1] === "(")) return -1;
    if (ch === ">") {
        const okRedir = matchSafeStderrRedir(cmd, i, st.hasTok, st.cur);
        if (!okRedir) return -1;
        st.cur = "";
        st.hasTok = false;
        return i + okRedir[0].length - 1;
    }
    return null;
}

/** Splits a shell command into pipeline/chain segments while rejecting redirections, subshells, and substitutions. */
function tokenizeReadOnlySegments(cmd) {
    if (!cmd || /[\n\r\0]/.test(cmd)) return null;
    const segments = [];
    const st = { tokens: [], cur: "", hasTok: false };
    const pushTok = () => {
        if (!st.hasTok) return;
        st.tokens.push(st.cur);
        st.cur = "";
        st.hasTok = false;
    };
    const pushSeg = () => {
        pushTok();
        if (st.tokens.length === 0) return false;
        segments.push(st.tokens);
        st.tokens = [];
        return true;
    };
    for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i];
        const special = consumeSpecialChar(cmd, i, st);
        if (special === -1) return null;
        if (special !== null) {
            i = special;
            continue;
        }
        if (ch === " " || ch === "\t") {
            pushTok();
            continue;
        }
        const sepStep = readSeparatorStep(cmd, i);
        if (sepStep !== null) {
            if (sepStep < 0 || !pushSeg()) return null;
            i += sepStep;
            continue;
        }
        st.cur += ch;
        st.hasTok = true;
    }
    return pushSeg() ? segments : null;
}

function isReadOnlyGit(args) {
    let i = 0;
    while (i < args.length) {
        const a = args[i];
        if (a === "-C") {
            i += 2;
            continue;
        }
        if (READ_ONLY_GIT_GLOBAL_BOOL.has(a) || a.startsWith("--git-dir=") || a.startsWith("--work-tree=")) {
            i += 1;
            continue;
        }
        if (a.startsWith("-")) return false;
        break;
    }
    const sub = args[i];
    if (!sub || !READ_ONLY_GIT_SUBS.has(sub)) return false;
    const rest = args.slice(i + 1);
    if (rest.some((a) => a === "--output" || a.startsWith("--output="))) return false;
    if (sub === "branch") {
        return rest.every(
            (a) => READ_ONLY_GIT_BRANCH_FLAGS.has(a) || READ_ONLY_GIT_BRANCH_PREFIXES.some((p) => a.startsWith(p)),
        );
    }
    return true;
}

function isReadOnlyPlexer(args) {
    let i = 0;
    while (i < args.length) {
        const a = args[i];
        if (PLEXER_GLOBAL_VALUE_FLAGS.has(a)) {
            i += 2;
            continue;
        }
        if (PLEXER_GLOBAL_BOOL_FLAGS.has(a) || a.startsWith("--dir=") || a.startsWith("--session=")) {
            i += 1;
            continue;
        }
        break;
    }
    const sub = args[i];
    if (!sub || !READ_ONLY_PLEXER_SUBS.has(sub)) return false;
    const rest = args.slice(i + 1);
    if (sub === "health") return !rest.some((a) => HEALTH_MUTATING_ARGS.has(a));
    if (sub === "batch") return !rest.some((a) => a === "--stdin" || BATCH_MUTATING_RE.test(a));
    return true;
}

function isReadOnlySegment(tokens, segCount) {
    let idx = 0;
    while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx])) idx++;
    if (idx >= tokens.length) return false;
    const cmd = tokens[idx];
    const args = tokens.slice(idx + 1);
    if (!cmd || cmd.includes("/")) return false;
    if (cmd === "cd") return segCount > 1;
    if (cmd === "git") return isReadOnlyGit(args);
    if (cmd === "plexer") return isReadOnlyPlexer(args);
    if (cmd === "sort") return !args.some((a) => a === "-o" || a.startsWith("-o") || a.startsWith("--output"));
    if (cmd === "command") return args[0] === "-v" || args[0] === "-V";
    return READ_ONLY_SIMPLE_CMDS.has(cmd);
}

/** True only when the shell command is provably unable to mutate repository files. */
export function isProvablyReadOnlyCommand(input) {
    const cmd = extractCommandString(input).trim();
    if (!cmd) return false;
    const segments = tokenizeReadOnlySegments(cmd);
    if (!segments?.length) return false;
    return segments.every((seg) => isReadOnlySegment(seg, segments.length));
}

const noteFile = (sid, input) => {
    const key = createHash("sha256").update(JSON.stringify([sid, input?.tool_use_id]));
    return join(agyTempDir(), `${PREFIX}${key.digest("hex").slice(0, 32)}.json`);
};

function indexedFiles(root) {
    const print = readFingerprint(contextDirFor(root));
    return print ? Object.keys({ ...print.files, ...print.artifacts }) : [];
}

/** When a file changed last, by a time that no program can set. Null when there is none. */
function changeTime(path) {
    const stat = tryFsCall({ ctimeMs: 0 }, () => statSync(path, { throwIfNoEntry: false }));
    return stat ? stat.ctimeMs : null;
}

/** The time now on the disk of the project, whose clock may differ from this one. */
function timeAt(root) {
    const clock = join(cacheDir(root), "clock");
    return tryFsCall(Date.now(), () => {
        writeFileSync(clock, "\n");
        return changeTime(clock);
    });
}

function writeNote(file, root, running) {
    const watch = getWatchState(root);
    if (watch?.clean) {
        writeFileSync(
            file,
            JSON.stringify({ root, start: timeAt(root), watchEpoch: watch.epoch, cleanAtStart: true, running }),
        );
        return;
    }
    const files = indexedFiles(root).filter((rel) => existsSync(`${root}/${rel}`));
    writeFileSync(
        file,
        JSON.stringify({
            root,
            start: timeAt(root),
            files,
            ...(watch ? { watchEpoch: watch.epoch } : {}),
            running,
        }),
    );
}

/**
 * Call before a shell command. Commands that overlap and have no id share a note, which then keeps the time of
 * the first one.
 */
export function noteCommand(root, sid, input) {
    if (isProvablyReadOnlyCommand(input)) return;
    tryFsCall(null, () => {
        const file = noteFile(sid, input),
            prev = input?.tool_use_id ? null : readJson(file),
            running = prev?.running ?? 0;
        if (running) writeFileSync(file, JSON.stringify({ ...prev, running: running + 1 }));
        else writeNote(file, root, 1);
    });
}

/**
 * Call after the command: the project, its files that changed since then, and those that are gone. When that is none,
 * it looks in the project that the command ended in, if that is another one.
 */
export function changesOfCommand(sid, input, endRoot) {
    const file = noteFile(sid, input),
        note = readJson(file);
    if (!note || (!note.files && !note.cleanAtStart)) return null;
    tryFsCall(null, () => (note.running > 1 ? writeNote(file, note.root, note.running - 1) : rmSync(file)));
    const isSince = (time) => time !== null && time >= note.start;
    const look = (root, files, isGone) => {
        const changed = [],
            gone = [];
        for (const rel of files) {
            const time = changeTime(`${root}/${rel}`);
            if (time === null) isGone(rel) && gone.push(rel);
            else if (isSince(time)) changed.push(rel);
        }
        return changed.length || gone.length ? { root, changed, gone } : null;
    };
    const watch = note.watchEpoch !== undefined ? getWatchState(note.root) : null;
    const found =
        watch !== null && watch.epoch === note.watchEpoch
            ? null
            : look(note.root, note.files ?? indexedFiles(note.root), () => true);
    if (found || endRoot === note.root) return found;
    return look(endRoot, indexedFiles(endRoot), (rel) => isSince(changeTime(dirname(join(endRoot, rel)))));
}

/** Removes what is left of commands that were refused or stopped long ago. */
export function forgetCommands() {
    tryFsCall(null, () => {
        const dir = agyTempDir({ create: false });
        for (const name of readdirSync(dir)) {
            const file = join(dir, name);
            if (name.startsWith(PREFIX) && Date.now() - (changeTime(file) ?? 0) > KEEP_NOTE_MS)
                rmSync(file, { force: true });
        }
    });
}
