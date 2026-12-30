import { createHash } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants as fsConstants,
    existsSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { loadMiddlewareConfig } from "../config/middleware.js";
import { nodePackageEntry } from "../lsp/registry.js";
import { isContainedWithinRoot, resolveBinary } from "../util/binary.js";
import { readJson, tryLstatSync, tryStatSync, tryUnlinkSync } from "../util/fs.js";
import { isOutsideRelativePath } from "../util/spans.js";
import { trimOutputTailLines, truncateUtf8Bytes } from "../util/truncate.js";
import {
    AGY_FAILURE_BUDGET_FLOOR_BYTES,
    compressCommandOutput,
    FAILURE_BUDGET_FLOOR_BYTES,
    isCacheableReadOnlyCommand,
    isExplicitJsonCommand,
} from "./compress.js";
import { buildExecEnv, collectNodeModuleDirs, collectWalkRoots, extractLeadingCdDir } from "../util/exec-env.js";
import { appendSpillHint, formatSpillHint } from "./filters/ansi.js";
import { detectGitSubcommand } from "./filters/git.js";
import { spawnCaptured } from "./process.js";

const SPILL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SPILL_MAX_FILES = 50;
const SMALL_RAW_BYPASS_BYTES = 6144;
const SMALL_RAW_BYPASS_LINES = 80;
const TINY_FAIL_BYPASS_BYTES = 350;
const TINY_FAIL_HARD_FLOOR_BYTES = 180;
const TINY_FAIL_BYPASS_LINES = 10;
const LOCALIZABLE_FAIL_HINT_RE =
    /(?:\.[A-Za-z0-9]{1,8}(?::\d+|\(\d+,\d+\))|File\s+"[^"]+",\s+line\s+\d+|-->\s+\S+:\d+|\.[A-Za-z0-9]{1,8}\s+(?:format|lint\/\S+|assist\/\S+|parse|organizeImports)\b|^\s+\d+:\d+\s+(?:error|warning)\s+)/m;
const SHELL_BUILTINS = new Set([
    "cd",
    "export",
    "unset",
    "set",
    "source",
    "eval",
    "alias",
    "type",
    "command",
    "builtin",
]);
const NODE_BIN_PACKAGE_MAP = new Map([
    ["tsc", "typescript"],
    ["tsserver", "typescript"],
    ["tsgo", "@typescript/native-preview"],
    ["biome", "@biomejs/biome"],
    ["pyright", "pyright"],
    ["basedpyright", "basedpyright"],
    ["oxlint", "oxlint"],
]);
const AGY_EXEC_HARD_CAP_BYTES = 9400;
const AGY_EXEC_FAILURE_HARD_CAP_BYTES = 9200;
const SHELL_OPERATOR_TOKENS = new Set(["&&", "||", "|", ";", "2>&1", "1>&2", ">", ">>", "<"]);
const BINARY_OR_REDIR_OPS = new Set(["&&", "||", "|", ">", ">>", "<"]);
const PATTERN_OR_CODE_FLAGS = new Set(["-e", "-E", "-F", "-c", "--regexp", "--pattern", "-m", "--match"]);
const JS_PACKAGE_MANAGERS = ["pnpm", "npm", "yarn", "bun"];
const JS_RUNNER_BINS = new Set(["pnpm", "npm", "yarn", "bun", "npx", "pnpx"]);
const PYTHON_MODULE_TOOLS = new Map([
    ["pytest", "pytest"],
    ["mypy", "mypy"],
    ["ruff", "ruff"],
    ["pyright", "pyright"],
    ["basedpyright", "basedpyright"],
    ["flake8", "flake8"],
    ["pylint", "pylint"],
    ["black", "black"],
    ["isort", "isort"],
    ["coverage", "coverage"],
    ["unittest", "unittest"],
    ["pip", "pip"],
    ["pip3", "pip"],
    ["build", "build"],
    ["tox", "tox"],
    ["nox", "nox"],
    ["hatch", "hatch"],
    ["pdm", "pdm"],
    ["ty", "ty"],
    ["pyrefly", "pyrefly"],
]);

const ignoreFsErr = (fn) => {
    try {
        return fn();
    } catch (err) {
        if (!err || typeof err !== "object" || !("code" in err)) throw err;
        return null;
    }
};

export function pruneExecSpillLogs(
    dir,
    { maxAgeMs = SPILL_MAX_AGE_MS, maxFiles = SPILL_MAX_FILES, now = Date.now() } = {},
) {
    const names = ignoreFsErr(() => readdirSync(dir));
    if (!names) return;
    const entries = [];
    for (const name of names) {
        if (!name.startsWith("exec-") || !name.endsWith(".log")) continue;
        const full = join(dir, name);
        const st = tryStatSync(full);
        if (!st?.isFile()) continue;
        if (now - st.mtimeMs > maxAgeMs) tryUnlinkSync(full);
        else entries.push({ full, mtimeMs: st.mtimeMs });
    }
    if (entries.length > maxFiles) {
        entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (let i = 0; i < entries.length - maxFiles; i++) tryUnlinkSync(entries[i].full);
    }
}

function isOwnedPrivateDir(dir) {
    const st = tryLstatSync(dir);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform !== "win32" && typeof process.getuid === "function") {
        if (st.uid !== process.getuid()) return false;
        if ((st.mode & 0o077) !== 0) return false;
    }
    return true;
}

function resolveSpillBaseDir() {
    if (process.env.TMPDIR) return process.env.TMPDIR;
    if (process.platform !== "win32" && process.env.XDG_RUNTIME_DIR) {
        const rtDir = join(process.env.XDG_RUNTIME_DIR, "plexer");
        ignoreFsErr(() => mkdirSync(rtDir, { recursive: true, mode: 0o700 }));
        if (isOwnedPrivateDir(rtDir)) return rtDir;
    }
    const home = homedir();
    if (home) {
        const cacheBase = join(home, ".cache", "plexer");
        ignoreFsErr(() => mkdirSync(cacheBase, { recursive: true, mode: 0o700 }));
        if (tryLstatSync(cacheBase)?.isDirectory()) return cacheBase;
    }
    return tmpdir();
}

function spillFilePath(cmd, rawOutput) {
    const uid = typeof process.getuid === "function" ? process.getuid() : "u";
    const dir = join(resolveSpillBaseDir(), `plexer-exec-logs-${uid}`);
    const existed = tryLstatSync(dir);
    if (!existed) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
    } else if (
        existed.isSymbolicLink() ||
        !existed.isDirectory() ||
        (process.platform !== "win32" && typeof process.getuid === "function" && existed.uid !== process.getuid())
    ) {
        const err = new Error(`Refusing to write exec spill log to untrusted directory: ${dir}`);
        err.code = "EACCES";
        throw err;
    }
    ignoreFsErr(() => chmodSync(dir, 0o700));
    if (!isOwnedPrivateDir(dir)) {
        const err = new Error(`Refusing to write exec spill log to untrusted directory: ${dir}`);
        err.code = "EACCES";
        throw err;
    }
    const h = createHash("sha256").update(cmd).update("\0").update(rawOutput).digest("hex").slice(0, 12);
    return { dir, file: join(dir, `exec-${h}.log`) };
}

const EXEC_USAGE =
    "Usage: plexer exec [--raw] [--no-cache] [--cwd DIR] [--max-lines N] [--max-bytes N] [--b64 <b64> | --sh <cmd> | -- <cmd...>]";
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VALUE_FLAGS = new Map([
    ["--max-bytes", "maxBytes"],
    ["--max-lines", "maxLines"],
    ["--cwd", "cwd"],
    ["--sh", "shString"],
    ["--b64", "b64"],
]);

function parseExecCliArgs(argv) {
    const opts = {
        raw: false,
        noCache: false,
        maxBytes: null,
        maxLines: null,
        shString: null,
        cmdArgv: [],
        cwd: process.cwd(),
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--raw") opts.raw = true;
        else if (a === "--no-cache") opts.noCache = true;
        else if (a.startsWith("--max-bytes=")) opts.maxBytes = a.slice(12);
        else if (a.startsWith("--max-lines=")) opts.maxLines = a.slice(12);
        else if (a.startsWith("--cwd=")) opts.cwd = a.slice(6);
        else if (VALUE_FLAGS.has(a)) {
            if (i + 1 >= argv.length) return { error: `✗ Missing value for ${a}` };
            opts[VALUE_FLAGS.get(a)] = argv[++i];
        } else {
            opts.cmdArgv = argv.slice(a === "--" ? i + 1 : i);
            break;
        }
    }
    opts.hasExplicitMaxBytes = opts.maxBytes !== null && String(opts.maxBytes).trim() !== "";
    opts.maxBytes = Number(opts.maxBytes);
    const parsedMaxLines = opts.maxLines !== null ? Number(opts.maxLines) : NaN;
    opts.maxLines = Number.isInteger(parsedMaxLines) && parsedMaxLines >= 1 ? parsedMaxLines : null;
    if (opts.b64 !== undefined) {
        const compact = opts.b64.replace(/\s+/g, "");
        if (!compact || !BASE64_RE.test(compact)) return { error: "✗ Invalid base64 payload for --b64" };
        opts.shString = Buffer.from(compact, "base64").toString("utf8");
    }
    if (opts.shString === null && opts.cmdArgv.length === 0) return { error: EXEC_USAGE };
    return opts;
}

function capExecTextLines(text, maxLines) {
    if (!Number.isInteger(maxLines) || maxLines < 1 || !text) return text;
    const hadNl = text.endsWith("\n");
    const lines = (hadNl ? text.slice(0, -1) : text).split("\n");
    if (lines.length <= maxLines) return text;
    const clipped =
        maxLines === 1
            ? lines[0]
            : `${lines.slice(0, maxLines - 1).join("\n")}\n… (+${lines.length - (maxLines - 1)} more lines)`;
    return hadNl ? `${clipped}\n` : clipped;
}

const writeOutLine = (outWrite, text) => {
    if (text) outWrite(text.endsWith("\n") ? text : `${text}\n`);
};

/** Writes full raw output to a private spill log file and returns its path, or null on failure. */
export function writeExecSpillFile(displayCmd, combined) {
    return ignoreFsErr(() => {
        const target = spillFilePath(displayCmd, combined);
        const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0);
        const fd = openSync(target.file, flags, 0o600);
        try {
            writeFileSync(fd, combined, { encoding: "utf8" });
        } finally {
            closeSync(fd);
        }
        ignoreFsErr(() => chmodSync(target.file, 0o600));
        pruneExecSpillLogs(target.dir);
        return target.file;
    });
}

const shellQuotePosix = (arg) => `'${String(arg).replace(/'/g, `'\\''`)}'`;
const SAFE_BARE_SHELL_TOKEN_RE = /^[A-Za-z0-9_./:@%+,=-]+$/;
const shellQuoteIfNeeded = (arg) => {
    const s = String(arg ?? "");
    if (!s) return "''";
    return SAFE_BARE_SHELL_TOKEN_RE.test(s) ? s : shellQuotePosix(s);
};

function hasMultiTokenShellOperators(argv) {
    if (!Array.isArray(argv) || argv.length <= 1) return false;
    const cmd = argv[0];
    const isSearchCmd = cmd === "rg" || cmd === "grep" || cmd === "egrep" || cmd === "fgrep";
    let sawNonFlagPositional = false;
    for (let i = 1; i < argv.length; i++) {
        const tok = argv[i];
        if (!SHELL_OPERATOR_TOKENS.has(tok)) {
            if (!tok.startsWith("-") && (i === 1 || !PATTERN_OR_CODE_FLAGS.has(argv[i - 1]))) {
                sawNonFlagPositional = true;
            }
            continue;
        }
        // Preserve `find ... -exec ... ;` where `;` is a literal terminator passed to `find`.
        if (cmd === "find" && tok === ";") continue;
        // Trailing binary/redirection operators have no RHS, so treat as literal arguments.
        if (BINARY_OR_REDIR_OPS.has(tok) && i === argv.length - 1) continue;
        // Tokens directly following pattern/code flags (`-e`, `-E`, `-F`, `-c`, `--regexp`, `--pattern`) are literal.
        if (PATTERN_OR_CODE_FLAGS.has(argv[i - 1])) continue;
        // Literal `|` pattern argument in grep/rg before any non-flag pattern was seen.
        if (isSearchCmd && !sawNonFlagPositional && tok === "|") {
            sawNonFlagPositional = true;
            continue;
        }
        return true;
    }
    return false;
}

function serializeArgvWithShellOps(argv) {
    return argv.map((tok) => (SHELL_OPERATOR_TOKENS.has(tok) ? tok : shellQuoteIfNeeded(tok))).join(" ");
}

function normalizeDirectSpawnArgs({ shString, cmdArgv, cwd, baseEnv = process.env }) {
    const cdDir = shString !== null ? extractLeadingCdDir(shString, cwd) : null;
    const extraRoots = cdDir ? [cdDir] : [];
    let env = buildExecEnv(cwd, baseEnv, { extraRoots });
    let nextSh = shString;
    let nextArgv = Array.isArray(cmdArgv) ? [...cmdArgv] : [];

    if (nextSh === null && nextArgv.length > 0) {
        // Hoist leading KEY=VALUE env assignments (e.g. `plexer exec -- NODE_ENV=test vitest`).
        const envOverrides = {};
        let idx = 0;
        while (idx < nextArgv.length - 1) {
            const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(nextArgv[idx]);
            if (!m) break;
            envOverrides[m[1]] = m[2];
            idx++;
        }
        if (idx > 0) {
            env = { ...env, ...envOverrides };
            nextArgv = nextArgv.slice(idx);
        }

        // Single quoted shell command accidentally passed after `--` (e.g. `plexer exec -- "pytest -q"`).
        if (
            nextArgv.length === 1 &&
            /[\s;&|<>]/.test(nextArgv[0]) &&
            !tryStatSync(resolve(cwd, nextArgv[0]))?.isFile()
        ) {
            nextSh = nextArgv[0];
            nextArgv = [];
            const innerCd = extractLeadingCdDir(nextSh, cwd);
            if (innerCd) env = buildExecEnv(cwd, env, { extraRoots: [innerCd] });
        } else if (hasMultiTokenShellOperators(nextArgv)) {
            nextSh = serializeArgvWithShellOps(nextArgv);
            nextArgv = [];
            const innerCd = extractLeadingCdDir(nextSh, cwd);
            if (innerCd) env = buildExecEnv(cwd, env, { extraRoots: [innerCd] });
        } else if (process.platform !== "win32" && SHELL_BUILTINS.has(nextArgv[0])) {
            nextSh = nextArgv.map(shellQuotePosix).join(" ");
            nextArgv = [];
        }
    }

    const effectiveCwd = (nextSh !== null ? extractLeadingCdDir(nextSh, cwd) : null) ?? cwd;
    return { shString: nextSh, cmdArgv: nextArgv, cwd, env, effectiveCwd };
}

function shouldRunDirectlyNotViaNode(entryPath) {
    if (/\.[cm]?js$/i.test(entryPath)) return false;
    let fd;
    try {
        fd = openSync(entryPath, fsConstants.O_RDONLY);
        const buf = Buffer.alloc(64);
        const n = readSync(fd, buf, 0, 64, 0);
        if (n >= 4) {
            // ELF or Mach-O native executable
            if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
            if (
                (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) ||
                (buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && buf[3] === 0xcf)
            )
                return true;
        }
        const head = buf.subarray(0, n).toString("utf8");
        if (head.startsWith("#!") && !/\bnode\b/i.test(head.split("\n")[0] ?? "")) return true;
    } catch {
        return false;
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                /* ignore */
            }
        }
    }
    return false;
}

function resolveNodeBinFallback(bin, cwd, env, repoRoots) {
    const mappedPkg = NODE_BIN_PACKAGE_MAP.get(bin);
    const pkgCandidates = mappedPkg && mappedPkg !== bin ? [mappedPkg, bin] : [bin];
    for (const modulesDir of collectNodeModuleDirs(cwd, env)) {
        for (const pkg of pkgCandidates) {
            const entry = nodePackageEntry(modulesDir, pkg, bin);
            if (entry) return entry;
        }
    }
    for (const root of repoRoots) {
        const pkgJson = readJson(join(root, "package.json"));
        const pkgBin = pkgJson?.bin;
        const relEntry = typeof pkgBin === "string" ? (pkgJson?.name === bin ? pkgBin : null) : pkgBin?.[bin];
        if (typeof relEntry === "string" && relEntry) {
            const absEntry = resolve(root, relEntry);
            if (
                !isOutsideRelativePath(relative(root, absEntry)) &&
                tryStatSync(absEntry)?.isFile() &&
                isContainedWithinRoot(absEntry, root)
            ) {
                return absEntry;
            }
        }
    }
    return null;
}

const SPAWN_NOT_FOUND_RE =
    /(?:spawn\s+\S+\s+ENOENT|\bENOENT\b|:\s*(?:exec:\s*[^:\n]+:\s*)?(?:command\s+)?not\s+found\b|is not recognized as an internal or external command)/i;
const DIRECT_EXEC_MISSING_RE =
    /(?:spawn\s+\S+\s+ENOENT|:\s*exec:\s*[^:\n]+:\s*not\s+found\b|is not recognized as an internal or external command)/i;
const UV_SPAWN_ERR_RE = /^\s*error:\s*Failed to spawn:/m;
const POETRY_NOT_FOUND_RE = /^\s*Command not found:/m;

async function findRunnablePythonForModule(mod, cwd, env, repoRoots) {
    const candidates = [];
    const sub = process.platform === "win32" ? "Scripts" : "bin";
    const pyNames = process.platform === "win32" ? ["python.exe", "python3.exe"] : ["python3", "python"];
    for (const root of repoRoots) {
        for (const venvDir of [".venv", "venv", "virtualenv", ".virtualenv", "env"]) {
            for (const name of pyNames) {
                const p = join(root, venvDir, sub, name);
                if (tryStatSync(p)?.isFile()) {
                    if (!candidates.includes(p)) candidates.push(p);
                    break;
                }
            }
        }
    }
    for (const name of pyNames) {
        const hit = resolveBinary(name, { env });
        if (hit && !candidates.includes(hit)) candidates.push(hit);
    }
    const probeCode =
        "import importlib.util, sys; m = sys.argv[1]; s = importlib.util.find_spec(m); " +
        "ok = bool(s and (importlib.util.find_spec(m + '.__main__') if s.submodule_search_locations else s.origin)); " +
        "sys.exit(0 if ok else 1)";
    for (const pyBin of candidates.slice(0, 3)) {
        const probe = await spawnCaptured({
            cmdArgv: [pyBin, "-c", probeCode, mod],
            cwd,
            env,
            timeoutMs: 2500,
            maxCaptureBytes: 4096,
        });
        if (probe.exitCode === 0) return pyBin;
    }
    return null;
}

const LEADING_CD_STRIP_RE =
    /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)\s+)*cd\s+(?:--\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|]+))\s*&&\s*/;

function tokenizeSimpleShellCommand(cmd) {
    const src = String(cmd ?? "").trim();
    if (!src || src.includes("\n")) return null;
    const tokens = [];
    let cur = "";
    let inTok = false;
    let quote = null;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quote === "'") {
            if (ch === "'") quote = null;
            else cur += ch;
            inTok = true;
            continue;
        }
        if (quote === '"') {
            if (ch === '"') {
                quote = null;
            } else if (ch === "\\" && i + 1 < src.length && '"\\$`'.includes(src[i + 1])) {
                cur += src[++i];
            } else if (ch === "`" || (ch === "$" && src[i + 1] === "(")) {
                return null;
            } else {
                cur += ch;
            }
            inTok = true;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            inTok = true;
            continue;
        }
        if (ch === "\\" && i + 1 < src.length) {
            cur += src[++i];
            inTok = true;
            continue;
        }
        if ("&|;><`".includes(ch) || (ch === "$" && src[i + 1] === "(")) return null;
        if (/\s/.test(ch)) {
            if (inTok) {
                tokens.push(cur);
                cur = "";
                inTok = false;
            }
            continue;
        }
        cur += ch;
        inTok = true;
    }
    if (quote !== null) return null;
    if (inTok) tokens.push(cur);
    return tokens.length ? tokens : null;
}

function parseSimpleShFallbackTarget(shString, cwd, baseEnv) {
    let targetCwd = cwd;
    let restCmd = String(shString ?? "").trim();
    const cdDir = extractLeadingCdDir(restCmd, cwd);
    if (cdDir && LEADING_CD_STRIP_RE.test(restCmd)) {
        targetCwd = cdDir;
        restCmd = restCmd.replace(LEADING_CD_STRIP_RE, "").trim();
    }
    const tokens = tokenizeSimpleShellCommand(restCmd);
    if (!tokens?.length) return null;
    const envOverrides = {};
    let idx = 0;
    while (idx < tokens.length - 1) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tokens[idx]);
        if (!m) break;
        envOverrides[m[1]] = m[2];
        idx++;
    }
    const argv = tokens.slice(idx);
    if (!argv.length) return null;
    return {
        cmdArgv: argv,
        cwd: targetCwd,
        env: idx > 0 ? { ...baseEnv, ...envOverrides } : baseEnv,
    };
}

function resolveMissingJsRunnerUnwrap(bin, rest, cwd, env, repoRoots) {
    if (!JS_RUNNER_BINS.has(bin) || !rest.length) return null;
    if (rest[0] === "exec") {
        let idx = 1;
        while (idx < rest.length) {
            const tok = rest[idx];
            if (tok === "--") {
                idx++;
                break;
            }
            if (!tok.startsWith("-")) break;
            idx++;
        }
        const tool = rest[idx];
        const toolArgs = rest.slice(idx + 1);
        if (!tool || tool.includes("/") || tool.includes("\\")) return null;
        const resolvedTool = resolveBinary(tool, { env });
        if (resolvedTool) return [resolvedTool, ...toolArgs];
        const nodeEntry = resolveNodeBinFallback(tool, cwd, env, repoRoots);
        if (nodeEntry) {
            return shouldRunDirectlyNotViaNode(nodeEntry)
                ? [nodeEntry, ...toolArgs]
                : [process.execPath, nodeEntry, ...toolArgs];
        }
        return null;
    }
    if (rest[0] === "run") {
        let idx = 1;
        while (idx < rest.length && rest[idx].startsWith("-")) idx++;
        const scriptName = rest[idx];
        const scriptArgs = rest.slice(idx + 1);
        if (!scriptName) return null;
        const hasScript = repoRoots.some((root) => {
            const pkg = readJson(join(root, "package.json"));
            return Boolean(pkg?.scripts && Object.hasOwn(pkg.scripts, scriptName));
        });
        if (!hasScript) return null;
        for (const pm of JS_PACKAGE_MANAGERS) {
            if (pm === bin) continue;
            const pmBin = resolveBinary(pm, { env });
            if (!pmBin) continue;
            const extra =
                pm === "npm" && scriptArgs.length > 0 && scriptArgs[0] !== "--" ? ["--", ...scriptArgs] : scriptArgs;
            return [pmBin, "run", scriptName, ...extra];
        }
    }
    return null;
}

async function tryResolveExit127Fallback(spawnArgs, initialResult) {
    if (initialResult.exitCode !== 127) return initialResult;
    if (initialResult.stdout && initialResult.stdout.length > 0) return initialResult;
    const stderrText = String(initialResult.stderr ?? "");
    if (!SPAWN_NOT_FOUND_RE.test(stderrText)) return initialResult;

    let cmdArgv = spawnArgs.cmdArgv;
    let targetCwd = spawnArgs.cwd;
    let targetEnv = spawnArgs.env;
    if (spawnArgs.shString !== null) {
        const parsed = parseSimpleShFallbackTarget(spawnArgs.shString, spawnArgs.cwd, spawnArgs.env);
        if (!parsed) return initialResult;
        cmdArgv = parsed.cmdArgv;
        targetCwd = parsed.cwd;
        targetEnv = parsed.env;
    }
    if (!cmdArgv?.length) return initialResult;
    const [bin, ...rest] = cmdArgv;
    if (!bin || bin.includes("/") || bin.includes("\\")) return initialResult;
    const resolvedBin = resolveBinary(bin, { env: targetEnv });
    if (resolvedBin && !DIRECT_EXEC_MISSING_RE.test(stderrText)) return initialResult;

    const retrySpawn = (nextArgv) =>
        spawnCaptured({ ...spawnArgs, shString: null, cmdArgv: nextArgv, cwd: targetCwd, env: targetEnv });
    const { repoRoots } = collectWalkRoots(targetCwd);

    const nodeEntry = resolveNodeBinFallback(bin, targetCwd, targetEnv, repoRoots);
    if (nodeEntry) {
        const nextArgv = shouldRunDirectlyNotViaNode(nodeEntry)
            ? [nodeEntry, ...rest]
            : [process.execPath, nodeEntry, ...rest];
        return retrySpawn(nextArgv);
    }

    const unwrappedRunnerArgv = resolveMissingJsRunnerUnwrap(bin, rest, targetCwd, targetEnv, repoRoots);
    if (unwrappedRunnerArgv) {
        return retrySpawn(unwrappedRunnerArgv);
    }

    const pyMod = PYTHON_MODULE_TOOLS.get(bin);
    if (pyMod) {
        const pyBin = await findRunnablePythonForModule(pyMod, targetCwd, targetEnv, repoRoots);
        if (pyBin) {
            return retrySpawn([pyBin, "-m", pyMod, ...rest]);
        }
        if (repoRoots.some((r) => existsSync(join(r, "uv.lock")))) {
            const uvBin = resolveBinary("uv", { env: targetEnv });
            if (uvBin) {
                const retry = await retrySpawn([uvBin, "run", "--offline", "--no-sync", bin, ...rest]);
                if (retry.exitCode === 0) return retry;
                const uvFailedToSpawn =
                    retry.exitCode === 127 || (!retry.stdout && UV_SPAWN_ERR_RE.test(String(retry.stderr ?? "")));
                if (!uvFailedToSpawn) return retry;
            }
        }
        if (repoRoots.some((r) => existsSync(join(r, "poetry.lock")))) {
            const poetryBin = resolveBinary("poetry", { env: targetEnv });
            if (poetryBin) {
                const retry = await retrySpawn([poetryBin, "run", bin, ...rest]);
                if (retry.exitCode === 0) return retry;
                const poetryNotFound =
                    retry.exitCode === 127 || (!retry.stdout && POETRY_NOT_FOUND_RE.test(String(retry.stderr ?? "")));
                if (!poetryNotFound) return retry;
            }
        }
    }

    return initialResult;
}

/** The symbols a failure points at, as text of at most the room left in the budget. */
async function localizeFailure(cwd, output, room) {
    const [
        { nearestPlexerRoot },
        { contextDirFor },
        { loadGraphCached },
        { localizeFailureToSymbols, formatLocalizedFailure },
    ] = await Promise.all([
        import("../graph/root.js"),
        import("../util/paths.js"),
        import("../context/graph-store.js"),
        import("../blast/localize.js"),
    ]);
    const { root } = nearestPlexerRoot(cwd);
    const graph = loadGraphCached(contextDirFor(root));
    if (!graph) return { localized: null, cause: "", formatLocalizedFailure };
    const maxBytes = Math.min(1800, Math.floor(room));
    if (maxBytes < 80) return { localized: null, cause: "", formatLocalizedFailure };
    const localized = localizeFailureToSymbols(root, graph, output, {
        maxFrames: room >= 600 ? 2 : 1,
        maxBytes,
        contextLines: room >= 500 ? 3 : 2,
        cwd,
    });
    return { localized, cause: formatLocalizedFailure(localized, { maxBytes }), formatLocalizedFailure };
}

async function tryTrimAndAttachLocalization(text, combined, locRes, { effectiveCwd, budgetForBoth, maxAllowed }) {
    const minOutReserve = budgetForBoth >= 260 ? 64 : 32;
    const reservedOut = Math.min(240, Math.max(minOutReserve, Math.floor(budgetForBoth * 0.35)));
    const targetRc = Math.min(1400, Math.max(80, budgetForBoth - reservedOut - 2));
    const resolved = locRes ?? (await localizeFailure(effectiveCwd, combined, targetRc));
    if (!resolved?.localized?.frames?.length) return null;
    let cause = resolved.formatLocalizedFailure(resolved.localized, { maxBytes: targetRc });
    if (!cause && budgetForBoth - minOutReserve - 1 >= 80) {
        cause = resolved.formatLocalizedFailure(resolved.localized, {
            maxBytes: budgetForBoth - minOutReserve - 1,
        });
    }
    if (!cause) return null;
    const outAvail = budgetForBoth - Buffer.byteLength(cause, "utf8") - 1;
    if (outAvail < 32) return null;
    const trimmedOut = trimOutputTailLines(text.trimEnd(), outAvail);
    const candidate = `${trimmedOut}\n${cause}`;
    return Buffer.byteLength(candidate, "utf8") <= maxAllowed ? candidate : null;
}

async function attachFailureLocalization(text, combined, { effectiveCwd, maxAllowed, cut, rawBytes }) {
    const reserveSpill = cut && rawBytes >= 2000 ? 110 : 0;
    const budgetForBoth = maxAllowed - reserveSpill;
    const room = budgetForBoth - Buffer.byteLength(text, "utf8") - 2;
    let locRes = null;
    if (room >= 80) {
        locRes = await localizeFailure(effectiveCwd, combined, room);
        if (locRes.cause) {
            const candidate = `${text.trimEnd()}\n${locRes.cause}`;
            if (Buffer.byteLength(candidate, "utf8") <= maxAllowed) return candidate;
        }
    }
    if (budgetForBoth < TINY_FAIL_HARD_FLOOR_BYTES) return text;
    const fitted = await tryTrimAndAttachLocalization(text, combined, locRes, {
        effectiveCwd,
        budgetForBoth,
        maxAllowed,
    });
    return fitted ?? text;
}

function attachSpillHintToDigest(text, displayCmd, combined, { probe, captureTruncated, maxAllowed, effectiveMax }) {
    const spill = writeExecSpillFile(displayCmd, combined);
    if (!spill) return text;
    const hint = formatSpillHint(probe.rawBytes, spill, { partial: captureTruncated });
    const withHint = `${text.trimEnd()}\n${hint}`;
    const withHintBytes = Buffer.byteLength(withHint, "utf8");
    if (withHintBytes <= maxAllowed && withHintBytes < probe.rawBytes) return withHint;
    if (text.includes("[plexer root-cause]")) return text;
    const fitted = appendSpillHint(text, hint, effectiveMax);
    return Buffer.byteLength(fitted, "utf8") < probe.rawBytes ? fitted : text;
}

function spillCapOversizedOutput(displayCmd, combined, maxCapBytes, captureTruncated = false) {
    const rawBytes = Buffer.byteLength(combined, "utf8");
    if (rawBytes <= maxCapBytes) return combined;
    const spill = writeExecSpillFile(displayCmd, combined);
    const hint = spill ? formatSpillHint(rawBytes, spill, { partial: captureTruncated }) : "… [truncated]";
    const hintBytes = Buffer.byteLength(hint, "utf8");
    const bodyLimit = Math.max(64, maxCapBytes - hintBytes - 2);
    const head = trimOutputTailLines(combined.trimEnd(), bodyLimit);
    const candidate = `${head}\n${hint}`;
    if (Buffer.byteLength(candidate, "utf8") <= maxCapBytes) return candidate;
    return truncateUtf8Bytes(`${truncateUtf8Bytes(combined, bodyLimit, "…")}\n${hint}`, maxCapBytes, "…");
}

/** The compressed output with a hint to the full log and, after a failure, where in the code it comes from. */
async function digestOutput(
    displayCmd,
    combined,
    {
        cwd,
        effectiveCwd = cwd,
        exitCode,
        maxBytes,
        captureTruncated,
        failureFloorBytes = FAILURE_BUDGET_FLOOR_BYTES,
        hardCapBytes = null,
    },
) {
    const failed = exitCode !== 0;
    const effectiveMax = failed ? Math.max(maxBytes, failureFloorBytes) : maxBytes;
    const probe = compressCommandOutput(displayCmd, combined, {
        exitCode,
        maxBytes,
        failureBudgetFloorBytes: failureFloorBytes,
        reserveSpillHint: failed,
        repoRoot: cwd,
    });
    const maxAllowed = Math.min(effectiveMax, hardCapBytes ?? Infinity, probe.rawBytes);
    const cut = (probe.truncated || captureTruncated) && probe.compressedBytes < probe.rawBytes;
    let text = probe.text;
    if (failed && !text.includes("[plexer root-cause]")) {
        try {
            text = await attachFailureLocalization(text, combined, {
                effectiveCwd,
                maxAllowed,
                cut,
                rawBytes: probe.rawBytes,
            });
        } catch {
            /* failure localization is best-effort */
        }
    }
    if (cut) {
        text = attachSpillHintToDigest(text, displayCmd, combined, {
            probe,
            captureTruncated,
            maxAllowed,
            effectiveMax: Math.min(effectiveMax, hardCapBytes ?? Infinity),
        });
    }
    if (hardCapBytes && Buffer.byteLength(text, "utf8") > hardCapBytes) {
        text = spillCapOversizedOutput(displayCmd, combined, hardCapBytes, captureTruncated);
    }
    // Enforce never_worse: compressed output must never exceed raw stdout+stderr bytes.
    if (Buffer.byteLength(text, "utf8") > probe.rawBytes) {
        text = combined;
    }
    return { text, rawBytes: probe.rawBytes, kind: probe.kind };
}

export async function runExecCommand(argv, io = {}) {
    const {
        error,
        raw,
        noCache,
        hasExplicitMaxBytes,
        maxBytes: maxBytesArg,
        maxLines,
        shString,
        cmdArgv,
        cwd,
    } = parseExecCliArgs(argv);
    const outWrite = io.out ?? ((s) => process.stdout.write(s));
    const errWrite = io.err ?? ((s) => process.stderr.write(s));
    if (error) {
        errWrite(`${error}\n`);
        return { exitCode: 2, rawBytes: 0, compressedBytes: 0, cached: false };
    }
    const displayCmd = shString ?? cmdArgv.join(" ");
    const cfg = loadMiddlewareConfig(cwd);
    const maxBytes = Number.isFinite(maxBytesArg) && maxBytesArg > 0 ? maxBytesArg : cfg.execMaxBytes;
    const antigravityPipeCap =
        io.antigravityPipeCap !== undefined
            ? Boolean(io.antigravityPipeCap)
            : process.env.AGY_PIPE_CAP === "0" || process.env.ANTIGRAVITY_AGENT === "0"
              ? false
              : process.env.ANTIGRAVITY_AGENT === "1" || process.env.AGY_PIPE_CAP === "1";
    const explicitLargeMaxBytes = hasExplicitMaxBytes && Number.isFinite(maxBytesArg) && maxBytesArg > 9600;
    const agyCapActive = antigravityPipeCap && !raw && !explicitLargeMaxBytes;
    const batchCapBytes = Number.isFinite(io.batchCapBytes) && io.batchCapBytes > 0 && !raw ? io.batchCapBytes : null;
    const hardCapBytes = batchCapBytes ?? (agyCapActive ? AGY_EXEC_HARD_CAP_BYTES : null);
    const failureFloorBytes = batchCapBytes
        ? Math.min(batchCapBytes, maxBytes)
        : agyCapActive
          ? AGY_FAILURE_BUDGET_FLOOR_BYTES
          : FAILURE_BUDGET_FLOOR_BYTES;
    const { effectiveCwd, ...spawnArgs } = normalizeDirectSpawnArgs({ shString, cmdArgv, cwd });

    const isPassthroughMode = raw || !cfg.execCompress || isExplicitJsonCommand(displayCmd);
    if (isPassthroughMode) {
        if (!raw && (hardCapBytes || maxLines)) {
            const initialRes = await spawnCaptured(spawnArgs);
            const { exitCode, stdout, stderr, orphanPipesClosed, truncated } = await tryResolveExit127Fallback(
                spawnArgs,
                initialRes,
            );
            const combined = !stderr
                ? stdout
                : !stdout
                  ? stderr
                  : `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
            const rawBytes = Buffer.byteLength(combined, "utf8");
            const passthroughCap =
                exitCode !== 0 && agyCapActive && !batchCapBytes ? AGY_EXEC_FAILURE_HARD_CAP_BYTES : hardCapBytes;
            let text = passthroughCap
                ? spillCapOversizedOutput(displayCmd, combined, passthroughCap, truncated)
                : combined;
            if (maxLines) text = capExecTextLines(text, maxLines);
            writeOutLine(outWrite, text);
            return {
                exitCode,
                rawBytes,
                compressedBytes: Buffer.byteLength(text, "utf8"),
                cached: false,
                orphanPipesClosed,
            };
        }
        if (maxLines) {
            const res = await spawnCaptured(spawnArgs);
            const combined = !res.stderr
                ? res.stdout
                : !res.stdout
                  ? res.stderr
                  : `${res.stdout}${res.stdout.endsWith("\n") ? "" : "\n"}${res.stderr}`;
            const text = capExecTextLines(combined, maxLines);
            writeOutLine(outWrite, text);
            return {
                exitCode: res.exitCode,
                rawBytes: res.stdoutBytes + res.stderrBytes,
                compressedBytes: Buffer.byteLength(text, "utf8"),
                cached: false,
                orphanPipesClosed: res.orphanPipesClosed,
            };
        }
        const res = await spawnCaptured({ ...spawnArgs, onStdout: outWrite, onStderr: errWrite });
        const bytes = res.stdoutBytes + res.stderrBytes;
        return {
            exitCode: res.exitCode,
            rawBytes: bytes,
            compressedBytes: bytes,
            cached: false,
            orphanPipesClosed: res.orphanPipesClosed,
        };
    }

    const useCache =
        !noCache && cfg.execCache && isCacheableReadOnlyCommand(displayCmd) && typeof io.cacheGet === "function";
    // A shell string and an argv array can print identically but run differently.
    const cacheKey = useCache
        ? JSON.stringify([resolve(cwd), shString ?? cmdArgv, maxBytes, hardCapBytes, maxLines])
        : null;
    let expectedStamp;
    if (useCache) {
        try {
            const hit = await io.cacheGet(cwd, cacheKey, cfg.execCacheTtlMs);
            expectedStamp = hit?.stamp;
            if (hit && typeof hit.text === "string" && typeof hit.exitCode === "number") {
                writeOutLine(outWrite, hit.text);
                return {
                    exitCode: hit.exitCode,
                    rawBytes: hit.rawBytes ?? hit.text.length,
                    compressedBytes: Buffer.byteLength(hit.text, "utf8"),
                    cached: true,
                };
            }
        } catch {
            /* non-fatal cache miss */
        }
    }

    const initialRes = await spawnCaptured(spawnArgs);
    const { exitCode, stdout, stderr, orphanPipesClosed, truncated } = await tryResolveExit127Fallback(
        spawnArgs,
        initialRes,
    );
    const combined = !stderr ? stdout : !stdout ? stderr : `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
    if (!combined) return { exitCode, rawBytes: 0, compressedBytes: 0, cached: false, orphanPipesClosed };

    const printAndCache = async (text, rawBytes) => {
        const finalOut = maxLines ? capExecTextLines(text, maxLines) : text;
        writeOutLine(outWrite, finalOut);
        if (!useCache || exitCode !== 0 || typeof io.cacheSet !== "function") return finalOut;
        try {
            await io.cacheSet(cwd, cacheKey, { exitCode, text: finalOut, rawBytes }, cfg.execCacheTtlMs, expectedStamp);
        } catch {
            /* non-fatal */
        }
        return finalOut;
    };

    const rawBytes = Buffer.byteLength(combined, "utf8");
    const rawLines = combined.split("\n").length - (combined.endsWith("\n") ? 1 : 0);
    const gitSub = detectGitSubcommand(displayCmd);
    const isCompactableGit =
        exitCode === 0 && rawBytes > 300 && (gitSub === "log" || gitSub === "show" || gitSub === "diff");
    const effectivePassLimit = Math.min(SMALL_RAW_BYPASS_BYTES, maxBytes, hardCapBytes ?? Infinity);
    const isSmallPass =
        exitCode === 0 && !isCompactableGit && rawBytes <= effectivePassLimit && rawLines <= SMALL_RAW_BYPASS_LINES;
    const isTinyFail =
        exitCode !== 0 &&
        rawLines <= TINY_FAIL_BYPASS_LINES &&
        (rawBytes < TINY_FAIL_HARD_FLOOR_BYTES ||
            (rawBytes <= Math.min(TINY_FAIL_BYPASS_BYTES, maxBytes, hardCapBytes ?? Infinity) &&
                !LOCALIZABLE_FAIL_HINT_RE.test(combined)));
    if (!truncated && (isSmallPass || isTinyFail)) {
        const emitted = await printAndCache(combined, rawBytes);
        return {
            exitCode,
            rawBytes,
            compressedBytes: Buffer.byteLength(emitted, "utf8"),
            cached: false,
            bypassed: true,
            orphanPipesClosed,
        };
    }

    const digestHardCap =
        exitCode !== 0 && agyCapActive && !batchCapBytes ? AGY_EXEC_FAILURE_HARD_CAP_BYTES : hardCapBytes;
    const digest = await digestOutput(displayCmd, combined, {
        cwd,
        effectiveCwd,
        exitCode,
        maxBytes,
        captureTruncated: truncated,
        failureFloorBytes,
        hardCapBytes: digestHardCap,
    });
    const emitted = await printAndCache(digest.text, digest.rawBytes);
    const compressedBytes = Buffer.byteLength(emitted, "utf8");
    return {
        exitCode,
        rawBytes: digest.rawBytes,
        compressedBytes,
        cached: false,
        kind: digest.kind,
        orphanPipesClosed,
    };
}
