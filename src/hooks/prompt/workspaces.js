/** Finds the repositories that a prompt can be about. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import { nearestPlexerRoot } from "../../graph/root.js";
import { parseJsonc } from "../../util/jsonc.js";
import { contextDirFor, fileUriToPath } from "../../util/paths.js";
import { activeWorkspaceDirs } from "../agy-context.js";
import { expandWorkspaceMetaChildren } from "../agy/workspace-paths.js";
import { hasIndex } from "./refresh.js";

function parseWorkspacePathsEnv(rawVal) {
    if (typeof rawVal !== "string") return [];
    const trimmed = rawVal.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
        try {
            const arr = JSON.parse(trimmed);
            if (Array.isArray(arr)) return arr.filter((x) => typeof x === "string" && x.trim());
        } catch {
            /* fall through to delimited split */
        }
    }
    const splitRe = delimiter === ":" ? /[,\n]|(?<!\bfile):(?!\/\/)/ : /[,\n;]/;
    return trimmed
        .split(splitRe)
        .map((s) => s.trim())
        .filter(Boolean);
}

function readCodeWorkspaceFolders(wsFile) {
    try {
        const parsed = parseJsonc(readFileSync(wsFile, "utf8"));
        const folders = Array.isArray(parsed?.folders) ? parsed.folders : [];
        const baseDir = dirname(wsFile);
        return folders
            .map((f) => (typeof f?.path === "string" ? resolve(baseDir, f.path) : ""))
            .filter((p) => p && existsSync(p));
    } catch {
        return [];
    }
}

export function workspaceDirsOf(rawDir, root, input, agyState, opts) {
    const out = [];
    const seen = new Set();
    const addDir = (candidate) => {
        if (typeof candidate !== "string" || !candidate.trim()) return;
        const cleaned = fileUriToPath(candidate.trim()) || candidate.trim();
        const abs = resolve(cleaned);
        if (!existsSync(abs)) return;
        const resolvedRoot = nearestPlexerRoot(abs)?.root ?? abs;
        const key = resolve(resolvedRoot);
        if (!seen.has(key)) {
            seen.add(key);
            out.push(key);
        }
    };

    const addWorkspaceJsonChildren = (baseDir) => {
        const children = expandWorkspaceMetaChildren(baseDir);
        for (const childAbs of children) addDir(childAbs);
        return children.length > 0;
    };

    const hasChildren =
        addWorkspaceJsonChildren(root) ||
        (rawDir && resolve(rawDir) !== resolve(root) && addWorkspaceJsonChildren(rawDir));
    if (!hasChildren || hasIndex(contextDirFor(root))) {
        addDir(root);
    }

    for (const d of activeWorkspaceDirs(input, agyState, null, opts)) addDir(d);

    const envRaw = opts?.envFlags ? opts.envFlags.antigravityWorkspacePaths : process.env.ANTIGRAVITY_WORKSPACE_PATHS;
    for (const p of parseWorkspacePathsEnv(envRaw)) addDir(p);

    const explicitWsFile = input?.workspaceFile ?? opts?.workspaceFile;
    if (typeof explicitWsFile === "string" && explicitWsFile.trim() && existsSync(explicitWsFile.trim())) {
        for (const f of readCodeWorkspaceFolders(explicitWsFile.trim())) addDir(f);
    } else {
        for (const scanDir of [...new Set([rawDir, root].filter((d) => d && existsSync(d)))]) {
            try {
                for (const name of readdirSync(scanDir)) {
                    if (name.endsWith(".code-workspace")) {
                        for (const f of readCodeWorkspaceFolders(resolve(scanDir, name))) addDir(f);
                    }
                }
            } catch {
                /* ignore unreadable dir */
            }
        }
    }
    return out.length ? out : [resolve(root)];
}
