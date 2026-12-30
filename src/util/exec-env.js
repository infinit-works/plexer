/**
 * Local binary, virtualenv, workspace, and toolchain PATH discovery for `plexer exec` and `plexer test`.
 * Repo-local directories are prepended before PATH; external/toolchain fallbacks are appended after PATH
 * so explicit PATH overrides always take precedence while eliminating avoidable exit 127 failures.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { tryRealpath, tryStatSync } from "./fs.js";

const WORKSPACE_CONTAINERS = ["packages", "apps", "workspaces"];
const MAX_WORKSPACE_CHILDREN = 64;
const RESOLVED_TMPDIR = resolve(tmpdir());
const REAL_TMPDIR = tryRealpath(RESOLVED_TMPDIR) ?? RESOLVED_TMPDIR;

/** Returns false for filesystem root, system tmpdir, or POSIX world-writable directories. */
export function isSafeAncestorDir(dir) {
    if (!dir) return false;
    const abs = resolve(dir);
    if (dirname(abs) === abs) return false;
    const real = tryRealpath(abs) ?? abs;
    if (abs === RESOLVED_TMPDIR || real === REAL_TMPDIR || abs === "/tmp" || abs === "/var/tmp") return false;
    const st = tryStatSync(abs);
    if (!st?.isDirectory()) return false;
    if (process.platform !== "win32" && (st.mode & 0o002) !== 0) return false;
    return true;
}

const binSubdir = () => (process.platform === "win32" ? "Scripts" : "bin");

function hasPythonInVenv(venvRoot, sub) {
    if (tryStatSync(join(venvRoot, "pyvenv.cfg"))?.isFile()) return true;
    const binDir = join(venvRoot, sub);
    const names =
        process.platform === "win32" ? ["python.exe", "python3.exe", "pytest.exe"] : ["python", "python3", "pytest"];
    return names.some((n) => tryStatSync(join(binDir, n))?.isFile());
}

function readPyprojectPoetryName(absRoot) {
    const p = join(absRoot, "pyproject.toml");
    if (!existsSync(p)) return null;
    try {
        const text = readFileSync(p, "utf8");
        if (!/\[tool\.poetry\b/i.test(text) && !existsSync(join(absRoot, "poetry.lock"))) return null;
        const m = /\[(?:tool\.poetry|project)\][\s\S]*?^\s*name\s*=\s*["']([^"']+)["']/m.exec(text);
        return m ? m[1].trim() : basename(absRoot);
    } catch {
        return null;
    }
}

/** Finds offline Poetry virtualenv bin directories matching a repo (pure filesystem check, 0 subprocesses). */
export function findPoetryVenvBinDirs(absRoot, baseEnv = process.env) {
    if (!absRoot) return [];
    const hasPoetry = existsSync(join(absRoot, "poetry.lock")) || readPyprojectPoetryName(absRoot) !== null;
    if (!hasPoetry) return [];
    const pkgName = readPyprojectPoetryName(absRoot) || basename(absRoot);
    const sanitize = (s) =>
        String(s || "")
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-")
            .replace(/^-+|-+$/g, "");
    const prefixes = [...new Set([sanitize(pkgName), sanitize(basename(absRoot))].filter(Boolean))];
    if (prefixes.length === 0) return [];

    const home = homedir();
    const cacheRoots = [];
    if (baseEnv?.POETRY_VIRTUALENVS_PATH) cacheRoots.push(baseEnv.POETRY_VIRTUALENVS_PATH);
    if (home) {
        cacheRoots.push(join(home, ".cache", "pypoetry", "virtualenvs"));
        if (process.platform === "darwin") {
            cacheRoots.push(join(home, "Library", "Caches", "pypoetry", "virtualenvs"));
        }
    }
    if (process.platform === "win32" && baseEnv?.LOCALAPPDATA) {
        cacheRoots.push(join(baseEnv.LOCALAPPDATA, "pypoetry", "Cache", "virtualenvs"));
    }

    const sub = binSubdir();
    const out = [];
    const seen = new Set();
    for (const root of cacheRoots) {
        let entries;
        try {
            entries = readdirSync(root, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const ent of entries) {
            if (!ent.isDirectory()) continue;
            const low = ent.name.toLowerCase();
            if (!prefixes.some((p) => low === p || low.startsWith(`${p}-`))) continue;
            const binDir = join(root, ent.name, sub);
            if (!seen.has(binDir) && tryStatSync(binDir)?.isDirectory()) {
                seen.add(binDir);
                out.push(binDir);
            }
        }
    }
    return out;
}

/** Extracts an existing subdirectory from a leading `cd <dir> && ...` / `cd <dir>; ...` shell prefix. */
export function extractLeadingCdDir(shString, cwd) {
    if (!shString || typeof shString !== "string") return null;
    const m =
        /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)\s+)*cd\s+(?:--\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|]+))\s*(?:&&|;|\n)/.exec(
            shString,
        );
    if (!m) return null;
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw || raw === "-" || raw.startsWith("$") || raw.includes("`")) return null;
    const target = isAbsolute(raw) ? raw : resolve(cwd || process.cwd(), raw);
    return tryStatSync(target)?.isDirectory() ? target : null;
}

function parseSemverTuple(name) {
    const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(name ?? ""));
    return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : [-1, -1, -1];
}

function findNewestVersionedBinDir(baseDir, suffixParts) {
    if (!baseDir) return null;
    let entries;
    try {
        entries = readdirSync(baseDir, { withFileTypes: true });
    } catch {
        return null;
    }
    const dirs = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => ({ name: e.name, ver: parseSemverTuple(e.name) }))
        .sort(
            (a, b) => b.ver[0] - a.ver[0] || b.ver[1] - a.ver[1] || b.ver[2] - a.ver[2] || b.name.localeCompare(a.name),
        );
    for (const d of dirs) {
        const cand = join(baseDir, d.name, ...suffixParts);
        if (tryStatSync(cand)?.isDirectory()) return cand;
    }
    return null;
}

export function collectWalkRoots(cwd, extraRoots = []) {
    const repoRoots = [];
    const ancestorRoots = [];
    const seen = new Set();
    const starts = [resolve(cwd || process.cwd()), ...extraRoots.filter(Boolean).map((r) => resolve(r))];

    for (const start of starts) {
        let cur = start;
        let hitRepoBoundary = false;
        for (let depth = 0; depth < 6; depth++) {
            if (!isSafeAncestorDir(cur)) break;
            if (!seen.has(cur)) {
                seen.add(cur);
                repoRoots.push(cur);
            }
            if (tryStatSync(join(cur, ".git")) || tryStatSync(join(cur, ".plexer"))) {
                hitRepoBoundary = true;
                break;
            }
            const parent = dirname(cur);
            if (!parent || parent === cur || !isSafeAncestorDir(parent)) break;
            cur = parent;
        }
        if (hitRepoBoundary) {
            let anc = dirname(cur);
            for (let up = 0; up < 3 && anc && anc !== cur && isSafeAncestorDir(anc); up++) {
                if (!seen.has(anc)) {
                    seen.add(anc);
                    ancestorRoots.push(anc);
                }
                const next = dirname(anc);
                if (!next || next === anc) break;
                anc = next;
            }
        }
    }
    return { repoRoots, ancestorRoots };
}

function pushDirIfExists(list, seen, dir) {
    if (!dir || seen.has(dir)) return;
    if (tryStatSync(dir)?.isDirectory()) {
        seen.add(dir);
        list.push(dir);
    }
}

function collectWorkspaceChildNodeModules(root) {
    const dirs = [];
    for (const container of WORKSPACE_CONTAINERS) {
        const wsDir = join(root, container);
        if (!tryStatSync(wsDir)?.isDirectory()) continue;
        let entries;
        try {
            entries = readdirSync(wsDir, { withFileTypes: true });
        } catch {
            continue;
        }
        let checked = 0;
        for (const ent of entries) {
            if (checked >= MAX_WORKSPACE_CHILDREN) break;
            if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
            checked++;
            const nm = join(wsDir, ent.name, "node_modules");
            if (tryStatSync(nm)?.isDirectory()) dirs.push(nm);
        }
    }
    return dirs;
}

/** Collects ordered `node_modules` directories (repo-local, workspace packages, NODE_PATH, ancestors). */
export function collectNodeModuleDirs(cwd, baseEnv = process.env, { extraRoots = [] } = {}) {
    const { repoRoots, ancestorRoots } = collectWalkRoots(cwd, extraRoots);
    const dirs = [];
    const seen = new Set();

    for (const root of repoRoots) {
        pushDirIfExists(dirs, seen, join(root, "node_modules"));
        for (const wsNm of collectWorkspaceChildNodeModules(root)) {
            if (!seen.has(wsNm)) {
                seen.add(wsNm);
                dirs.push(wsNm);
            }
        }
    }

    for (const entry of String(baseEnv?.NODE_PATH ?? "")
        .split(delimiter)
        .filter(Boolean)) {
        const resolved = resolve(entry);
        pushDirIfExists(dirs, seen, resolved);
        if (basename(resolved) !== "node_modules") {
            pushDirIfExists(dirs, seen, join(resolved, "node_modules"));
        }
    }

    for (const anc of ancestorRoots) {
        pushDirIfExists(dirs, seen, join(anc, "node_modules"));
    }

    return dirs;
}

/**
 * Collects repo-local bin dirs (to prepend) and external/toolchain fallback bin dirs (to append).
 */
export function collectLocalBinDirs(cwd, baseEnv = process.env, { extraRoots = [] } = {}) {
    const { repoRoots, ancestorRoots } = collectWalkRoots(cwd, extraRoots);
    const sub = binSubdir();
    const prepend = [];
    const append = [];
    const seen = new Set();

    for (const root of repoRoots) {
        pushDirIfExists(prepend, seen, join(root, "node_modules", ".bin"));
        for (const wsNm of collectWorkspaceChildNodeModules(root)) {
            pushDirIfExists(prepend, seen, join(wsNm, ".bin"));
        }
        for (const venvName of [".venv", "venv", "virtualenv", ".virtualenv"]) {
            pushDirIfExists(prepend, seen, join(root, venvName, sub));
        }
        for (const guardedVenv of ["env", ".env"]) {
            const vRoot = join(root, guardedVenv);
            if (tryStatSync(join(vRoot, sub))?.isDirectory() && hasPythonInVenv(vRoot, sub)) {
                pushDirIfExists(prepend, seen, join(vRoot, sub));
            }
        }
    }

    // Fallback bin dirs (appended AFTER existing PATH so user/test PATH entries always win)
    for (const envKey of ["UV_PROJECT_ENVIRONMENT", "VIRTUAL_ENV", "CONDA_PREFIX"]) {
        const envDir = baseEnv?.[envKey];
        if (envDir) pushDirIfExists(append, seen, join(envDir, sub));
    }

    for (const entry of String(baseEnv?.NODE_PATH ?? "")
        .split(delimiter)
        .filter(Boolean)) {
        const resolved = resolve(entry);
        pushDirIfExists(append, seen, join(resolved, ".bin"));
        if (basename(resolved) !== "node_modules") {
            pushDirIfExists(append, seen, join(resolved, "node_modules", ".bin"));
        }
    }

    for (const root of repoRoots) {
        for (const poetryBin of findPoetryVenvBinDirs(root, baseEnv)) {
            pushDirIfExists(append, seen, poetryBin);
        }
    }

    for (const anc of ancestorRoots) {
        pushDirIfExists(append, seen, join(anc, "node_modules", ".bin"));
        pushDirIfExists(append, seen, join(anc, ".venv", sub));
        pushDirIfExists(append, seen, join(anc, "venv", sub));
    }

    if (process.execPath) {
        pushDirIfExists(append, seen, dirname(process.execPath));
    }

    const home = homedir();
    const nvmNewest = home && findNewestVersionedBinDir(join(home, ".nvm", "versions", "node"), ["bin"]);
    const fnmNewest =
        (home && findNewestVersionedBinDir(join(home, ".fnm", "node-versions"), ["installation", "bin"])) ||
        (home &&
            findNewestVersionedBinDir(join(home, ".local", "share", "fnm", "node-versions"), ["installation", "bin"]));
    const userToolDirs =
        process.platform === "win32"
            ? [
                  home && join(home, ".rokit", "bin"),
                  home && join(home, ".cargo", "bin"),
                  baseEnv?.GOPATH && join(baseEnv.GOPATH, "bin"),
                  home && join(home, "go", "bin"),
                  home && join(home, ".local", "bin"),
                  home && join(home, ".bun", "bin"),
                  home && join(home, ".deno", "bin"),
                  home && join(home, ".yarn", "bin"),
              ]
            : [
                  home && join(home, ".local", "bin"),
                  home && join(home, ".rokit", "bin"),
                  home && join(home, ".cargo", "bin"),
                  baseEnv?.GOPATH && join(baseEnv.GOPATH, "bin"),
                  home && join(home, "go", "bin"),
                  "/usr/local/go/bin",
                  baseEnv?.NVM_BIN,
                  nvmNewest,
                  baseEnv?.FNM_MULTISHELL_PATH,
                  fnmNewest,
                  home && join(home, ".bun", "bin"),
                  home && join(home, ".cache", ".bun", "bin"),
                  home && join(home, ".deno", "bin"),
                  home && join(home, ".volta", "bin"),
                  home && join(home, ".yarn", "bin"),
                  home && join(home, ".config", "yarn", "global", "node_modules", ".bin"),
                  home && join(home, ".npm-global", "bin"),
                  home && join(home, ".pyenv", "shims"),
                  home && join(home, ".asdf", "shims"),
                  home && join(home, ".mise", "shims"),
                  home && join(home, ".local", "share", "pnpm"),
                  home && join(home, ".pnpm"),
              ];
    for (const dir of userToolDirs) {
        pushDirIfExists(append, seen, dir);
    }

    return { prepend, append };
}

/** Builds child environment with repo-local bin dirs prepended and toolchain/venv fallbacks appended to PATH. */
export function buildExecEnv(cwd, baseEnv = process.env, opts = {}) {
    const { prepend, append } = collectLocalBinDirs(cwd, baseEnv, opts);
    if (prepend.length === 0 && append.length === 0) return baseEnv;
    const pathKey =
        process.platform === "win32"
            ? (Object.keys(baseEnv).find((k) => k.toLowerCase() === "path") ?? "PATH")
            : "PATH";
    const curPath = String(baseEnv[pathKey] ?? "");
    const curParts = new Set(curPath.split(delimiter).filter(Boolean));
    const toPrepend = prepend.filter((d) => !curParts.has(d));
    const toAppend = append.filter((d) => !curParts.has(d));
    if (toPrepend.length === 0 && toAppend.length === 0) return baseEnv;
    const segments = [...toPrepend, ...(curPath ? [curPath] : []), ...toAppend];
    return {
        ...baseEnv,
        [pathKey]: segments.join(delimiter),
    };
}
