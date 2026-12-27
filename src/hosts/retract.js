import { spawnSync } from "node:child_process";
import { readFileSync, existsSync, rmSync, rmdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { HOSTS } from "./registry.js";
import { PLEXER_START, PLEXER_END, hasSection } from "./sections.js";
import { mcpTargets, stripTomlSection } from "./mcp-config.js";
import { cursorHookTargets, geminiHookTargets, hookTargets, stripCodexHooksFeature } from "./hooks.js";
import { antigravitySkillTargets, isManagedSkillDir, managedPluginDigest } from "./antigravity.js";
import { claudeGlobalTargets, claudeTargets } from "../claude/init.js";
import { isPlexerAllowEntry, isPlexerFooterRegex, isPlexerStatusline } from "../claude/settings-merge.js";
import { isManagedMcpEntry, readJsonObject, withoutPlexerHooks } from "../util/config-write.js";
import { removeCacheFiles } from "../util/cache-target.js";
import { dirExists, tryLstatSync, tryRmSync, writeFileAtomic } from "../util/fs.js";
import { contextDirFor } from "../util/paths.js";
import { resolveShimPath } from "../util/shim.js";
import { agyTempDir, resolveGitExcludePath } from "../util/state.js";

const isBlank = (text) => text.trim() === "";

function pruneEmptyDirs(dir) {
    for (let d = dir, i = 0; i < 6; i++) {
        try {
            rmdirSync(d);
        } catch (err) {
            if (err && typeof err === "object" && "code" in err) return;
            throw err;
        }
        const parent = dirname(d);
        if (parent === d) return;
        d = parent;
    }
}

function removeEntry(path, apply, recursive = false) {
    if (apply) {
        rmSync(path, { recursive, force: true });
        pruneEmptyDirs(dirname(path));
    }
    return "deleted";
}

function removeFile(path, apply) {
    if (tryLstatSync(dirname(path))?.isSymbolicLink()) return "absent";
    if (
        path.endsWith("SKILL.md") &&
        (tryLstatSync(dirname(dirname(path)))?.isSymbolicLink() ||
            existsSync(join(dirname(path), "package.json")) ||
            existsSync(join(dirname(path), ".git")))
    )
        return "absent";
    return existsSync(path) ? removeEntry(path, apply) : "absent";
}

const removeSymlink = (path, apply) => (tryLstatSync(path)?.isSymbolicLink() ? removeEntry(path, apply) : "absent");
const removeDir = (path, apply) => (dirExists(path) ? removeEntry(path, apply, true) : "absent");

function removeSkillEntrySafe(path, apply) {
    const parent = tryLstatSync(dirname(path));
    if (!parent || parent.isSymbolicLink()) return "absent";
    const sym = removeSymlink(path, apply);
    return sym === "absent" && isManagedSkillDir(path) ? removeDir(path, apply) : sym;
}

function writeOrDeleteText(path, next, apply, deleteIfBlank = true) {
    if (!apply) return isBlank(next) && deleteIfBlank ? "deleted" : "removed";
    if (isBlank(next)) {
        if (deleteIfBlank) return removeFile(path, true);
        writeFileAtomic(path, "");
        return "removed";
    }
    writeFileAtomic(path, next.endsWith("\n") ? next : `${next}\n`);
    return "removed";
}

function stripSection(path, apply) {
    if (!existsSync(path)) return "absent";
    const text = readFileSync(path, "utf8");
    if (!hasSection(text)) return "absent";
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const out = [];
    let pending = [],
        inSection = false,
        found = false;
    for (const line of text.split(/\r\n|\n/)) {
        const t = line.trim();
        if (!inSection) {
            if (t === PLEXER_START) {
                inSection = true;
                pending = [line];
                continue;
            }
            out.push(line);
        } else {
            pending.push(line);
            if (t === PLEXER_END) {
                inSection = false;
                pending = [];
                found = true;
            }
        }
    }
    if (inSection) out.push(...pending);
    if (!found) return "absent";
    const collapsed = out
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .replace(/^\n+/, "")
        .replace(/\n+$/, "\n");
    if (!apply) return isBlank(collapsed) ? "deleted" : "removed";
    if (isBlank(collapsed)) return removeFile(path, true);
    writeFileAtomic(path, eol === "\n" ? collapsed : collapsed.replace(/\n/g, "\r\n"));
    return "removed";
}

function retractJson(path, apply, mutate) {
    if (!existsSync(path)) return "absent";
    const loaded = readJsonObject(path);
    if (loaded === "unparseable") return "skipped-unparseable";
    const { root } = loaded,
        before = JSON.stringify(root);
    mutate(root);
    if (JSON.stringify(root) === before) return "absent";
    const empty = Object.keys(root).length === 0;
    if (!apply) return empty ? "deleted" : "removed";
    if (empty) return removeFile(path, true);
    writeFileAtomic(path, `${JSON.stringify(root, null, 2)}\n`);
    return "removed";
}

function filterArrayProp(obj, key, pred) {
    if (!Array.isArray(obj[key])) return;
    const kept = obj[key].filter(pred);
    if (kept.length === 0) delete obj[key];
    else obj[key] = kept;
}

function stripHookEvents(root) {
    if (!root.hooks || typeof root.hooks !== "object" || Array.isArray(root.hooks)) return;
    for (const [event, entries] of Object.entries(root.hooks)) {
        if (!Array.isArray(entries) || !entries.length) continue;
        const kept = withoutPlexerHooks(entries);
        if (kept.length) root.hooks[event] = kept;
        else delete root.hooks[event];
    }
    if (Object.keys(root.hooks).length === 0) delete root.hooks;
}

function deleteBucketKey(root, topKey, key = "plexer") {
    const bucket = root[topKey];
    if (!bucket || typeof bucket !== "object" || Array.isArray(bucket) || !(key in bucket)) return;
    if (!isManagedMcpEntry(bucket[key])) return;
    delete bucket[key];
    if (Object.keys(bucket).length === 0) delete root[topKey];
}

const removeJsonKey = (path, topKey, apply) => retractJson(path, apply, (root) => deleteBucketKey(root, topKey));
const removeTopLevelJsonKey = (path, key, apply) =>
    retractJson(path, apply, (root) => {
        delete root[key];
    });
const removeTomlSection = (path, apply) => {
    if (!existsSync(path)) return "absent";
    const raw = readFileSync(path, "utf8");
    const mcpRes = stripTomlSection(raw);
    const featRes = stripCodexHooksFeature(mcpRes.rest);
    return mcpRes.found || featRes.found ? writeOrDeleteText(path, featRes.rest, apply) : "absent";
};
const removeTomlCodexHooksFeature = (path, apply) => {
    if (!existsSync(path)) return "absent";
    const { rest, found } = stripCodexHooksFeature(readFileSync(path, "utf8"));
    return found ? writeOrDeleteText(path, rest, apply) : "absent";
};
const stripClaudeSettings = (path, apply) =>
    retractJson(path, apply, (root) => {
        for (const key of ["statusLine", "subagentStatusLine"])
            if (root[key] !== undefined && isPlexerStatusline(root[key])) delete root[key];
        stripHookEvents(root);
        filterArrayProp(root, "footerLinksRegexes", (r) => !isPlexerFooterRegex(r));
        if (root.permissions) {
            filterArrayProp(root.permissions, "allow", (a) => !isPlexerAllowEntry(a));
            if (Object.keys(root.permissions).length === 0) delete root.permissions;
        }
    });
const stripGeminiSettings = (path, apply) =>
    retractJson(path, apply, (root) => {
        stripHookEvents(root);
        deleteBucketKey(root, "mcpServers");
    });
const stripCodexHooks = (path, apply) =>
    retractJson(path, apply, (root) => {
        stripHookEvents(root);
        if (Object.keys(root).length === 1 && root.version === 1) delete root.version;
    });

function readDaemonTokenForStop(sockPath) {
    const candidates = [
        join(dirname(sockPath), "daemon.token"),
        ...(process.env.XDG_CACHE_HOME?.trim()
            ? [join(process.env.XDG_CACHE_HOME.trim(), "plexer", "daemon.token")]
            : []),
        join(homedir(), ".cache", "plexer", "daemon.token"),
    ];
    for (const tokPath of candidates) {
        try {
            const st = tryLstatSync(tokPath);
            if (!st?.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 256) continue;
            const tok = readFileSync(tokPath, "utf8").trim();
            if (tok) return tok;
        } catch {
            /* absent or unreadable */
        }
    }
    return null;
}

function stopDaemonSocket(sockPath, apply) {
    if (!sockPath || sockPath.startsWith("\\\\.\\pipe\\") || !existsSync(sockPath)) return "absent";
    if (!apply) return "deleted";
    const token = readDaemonTokenForStop(sockPath);
    const frame = `${JSON.stringify(token ? { id: 1, type: "shutdown", token } : { id: 1, type: "shutdown" })}\n`;
    const script = `const net=require('node:net');const c=net.connect(${JSON.stringify(sockPath)},()=>{c.write(${JSON.stringify(frame)});c.end();});c.on('error',()=>process.exit(0));setTimeout(()=>process.exit(0),150);`;
    const res = spawnSync(process.execPath, ["-e", script], { timeout: 300, stdio: "ignore" });
    if (res.error && process.env.PLEXER_DEBUG)
        console.error(`[plexer] daemon socket stop skipped (${res.error.message})`);
    if (existsSync(sockPath)) tryRmSync(sockPath, { force: true });
    return "deleted";
}

function stripIgnoreEntries(path, entries, apply, { deleteIfBlank = true } = {}) {
    if (!existsSync(path)) return "absent";
    const text = readFileSync(path, "utf8");
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    let removed = false;
    const filtered = text.split(/\r\n|\n/).filter((l) => {
        const t = l.trim();
        if (
            t.startsWith("#") &&
            (t.startsWith("# plexer's local graph cache") ||
                t.startsWith("# plexer's cards are gitignored") ||
                t.includes(".ignore before .gitignore, so this re-admits the tree to search only"))
        ) {
            removed = true;
            return false;
        }
        if (entries.some((re) => re.test(t))) {
            removed = true;
            return false;
        }
        return true;
    });
    if (!removed) return "absent";
    const kept = filtered
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .replace(/^\n+/, "")
        .replace(/\n+$/, "\n");
    return writeOrDeleteText(path, eol === "\n" ? kept : kept.replace(/\n/g, "\r\n"), apply, deleteIfBlank);
}

function removePlexerCacheDir(repo, cache, apply) {
    try {
        return removeCacheFiles(repo, cache, { apply });
    } catch (err) {
        if (err.message?.startsWith("Refusing unsafe Plexer cache")) return "absent";
        throw err;
    }
}

function collectKeptRetractPaths(repo, home, exclude, sets) {
    const kept = new Set();
    for (const host of HOSTS) if (exclude.has(host.id)) kept.add(join(repo, host.relPath));
    for (const t of mcpTargets(repo, [...exclude], { home })) kept.add(t.path);
    for (const [id, list] of [
        ["claude", [...sets.repoClaude, ...sets.globalClaude]],
        ["agents", sets.codexHooks],
        ["gemini", sets.gemini],
        ["cursor", sets.cursor],
        ["antigravity", sets.agySkills],
    ]) {
        if (exclude.has(id)) for (const t of list) kept.add(t.path);
    }
    if (exclude.has("gemini") || exclude.has("antigravity")) {
        kept.add(join(home, ".gemini", "skills", "plexer"));
        kept.add(join(home, ".gemini", "skills", "plexer", "SKILL.md"));
    }
    return kept;
}

function addGlobalTargets(add, home, opts, exclude, sets) {
    if (exclude.size === 0) {
        const binLink = join(home, ".local", "bin", "plexer");
        add("global", binLink, "plexer CLI symlink", "global", (a) => removeSymlink(binLink, a));
        const shimPath = resolveShimPath({ home });
        const shimShaPath = `${shimPath}.sha256`;
        add("global", shimPath, "native plexer IPC shim binary", "global", (a) => removeFile(shimPath, a));
        add("global", shimShaPath, "native plexer IPC shim checksum", "global", (a) => removeFile(shimShaPath, a));
        if (!opts.home || resolve(opts.home) === resolve(homedir()) || opts.cleanRuntime === true) {
            const xdg = process.env.XDG_RUNTIME_DIR;
            for (const s of [
                ...new Set(
                    [
                        opts.daemonSocketPath,
                        process.env.PLEXER_DAEMON_SOCK?.trim(),
                        xdg ? join(xdg, "plexer-daemon.sock") : null,
                        join(home, ".cache", "plexer", "daemon.sock"),
                    ].filter(Boolean),
                ),
            ]) {
                add("global", s, "plexerd IPC socket", "global", (a) => stopDaemonSocket(s, a));
            }
            if (opts.cleanRuntime === true) {
                const agyTmp = agyTempDir({ create: false });
                add("global", agyTmp, "plexer temporary session directory", "global", (a) => removeDir(agyTmp, a));
            }
        }
    }
    if (!exclude.has("claude")) {
        const [shim, settings, mcp] = sets.globalClaude;
        add("claude", shim.path, shim.what, "global", (a) => removeFile(shim.path, a));
        add("claude", settings.path, settings.what, "global", (a) => stripClaudeSettings(settings.path, a));
        add("claude", mcp.path, mcp.what, "global", (a) => removeJsonKey(mcp.path, "mcpServers", a));
        for (const name of ["plexer", "plexer-health"]) {
            const link = join(home, ".claude", "skills", name);
            add("claude", link, `${name} skill symlink`, "global", (a) => removeSymlink(link, a));
        }
    }
    if (!exclude.has("agents")) {
        for (const t of sets.codexHooks) {
            add(t.hostId, t.path, t.what, "global", (a) => {
                if (t.id === "codex-hooks-feature") return removeTomlCodexHooksFeature(t.path, a);
                return t.path.endsWith(".json") ? stripCodexHooks(t.path, a) : removeFile(t.path, a);
            });
        }
        const sl = join(home, ".agents", "skills", "plexer");
        add("agents", sl, "plexer skill symlink", "global", (a) => removeSymlink(sl, a));
    }
    if (!exclude.has("gemini")) {
        const gs = join(home, ".gemini", "hooks", "plexer", "plexer-hooks.cjs"),
            gcfg = join(home, ".gemini", "settings.json"),
            sl = join(home, ".gemini", "skills", "plexer");
        add("gemini", gs, "global Gemini hook shim", "global", (a) => removeFile(gs, a));
        add("gemini", gcfg, "global Gemini CLI hooks and MCP", "global", (a) => stripGeminiSettings(gcfg, a));
        add("gemini", sl, "plexer skill symlink", "global", (a) => removeSkillEntrySafe(sl, a));
    }
    if (!exclude.has("antigravity")) {
        for (const t of sets.agySkills) {
            add(t.hostId, t.path, t.what, "global", (a) => {
                if (t.id === "antigravity-plugin") {
                    const sym = removeSymlink(t.path, a);
                    return sym === "absent" && managedPluginDigest(t.path) ? removeDir(t.path, a) : sym;
                }
                if (t.id === "antigravity-skill" && !isManagedSkillDir(dirname(t.path))) return "absent";
                return t.path.endsWith("hooks.json")
                    ? removeTopLevelJsonKey(t.path, "plexer-hooks", a)
                    : removeFile(t.path, a);
            });
        }
        for (const [p, what] of [
            [join(home, ".gemini", "config", "skills", "plexer"), "legacy config skill"],
            [join(home, ".gemini", "antigravity", "skills", "plexer"), "legacy antigravity skill"],
            [join(home, ".gemini", "skills", "plexer"), "plexer skill symlink"],
        ]) {
            add("antigravity", p, what, "global", (a) => removeSkillEntrySafe(p, a));
        }
    }
}

function targets(repo, opts) {
    const home = opts.home ?? homedir(),
        exclude = new Set(opts.exclude ?? []);
    const sets = {
        repoClaude: claudeTargets(repo),
        globalClaude: claudeGlobalTargets(home),
        codexHooks: hookTargets(home),
        gemini: geminiHookTargets({ home, repo }),
        cursor: cursorHookTargets(repo),
        agySkills: antigravitySkillTargets(home),
    };
    const keptPaths = collectKeptRetractPaths(repo, home, exclude, sets),
        seen = new Set(),
        out = [];
    const add = (hostId, path, what, scope, run) => {
        if (!keptPaths.has(path) && !seen.has(path)) {
            seen.add(path);
            out.push({ hostId, path, what, scope, run });
        }
    };

    for (const host of HOSTS) {
        if (exclude.has(host.id)) continue;
        const p = join(repo, host.relPath);
        add(
            host.id,
            p,
            host.kind === "owned" ? "plexer-owned instruction file" : "fenced plexer section",
            "repo",
            (a) => (host.kind === "owned" ? removeFile(p, a) : stripSection(p, a)),
        );
    }
    for (const t of mcpTargets(
        repo,
        HOSTS.map((h) => h.id).filter((id) => !exclude.has(id)),
        { home },
    )) {
        if (opts.global === false && t.scope === "global") continue;
        if (t.hostId === "gemini" && t.scope === "repo")
            add("gemini", t.path, "repo Gemini hooks and MCP", "repo", (a) => stripGeminiSettings(t.path, a));
        else
            add(t.hostId, t.path, t.what, t.scope, (a) =>
                t.format === "toml" ? removeTomlSection(t.path, a) : removeJsonKey(t.path, t.topKey, a),
            );
    }
    if (!exclude.has("claude")) {
        const [settings, statusline, hooks, skill, mcp] = sets.repoClaude.map((t) => t.path);
        add("claude", settings, "statusline + hooks + allowlist + footer regex", "repo", (a) =>
            stripClaudeSettings(settings, a),
        );
        for (const [p, what] of [
            [statusline, "statusline shim"],
            [hooks, "hooks shim"],
            [skill, "plexer skill"],
        ])
            add("claude", p, what, "repo", (a) => removeFile(p, a));
        add("claude", mcp, "mcpServers.plexer", "repo", (a) => removeJsonKey(mcp, "mcpServers", a));
    }
    if (!exclude.has("gemini")) {
        const gShim = join(repo, ".gemini", "helpers", "plexer-hooks.cjs"),
            gSettings = join(repo, ".gemini", "settings.json");
        add("gemini", gShim, "repo Gemini hook shim", "repo", (a) => removeFile(gShim, a));
        add("gemini", gSettings, "repo Gemini hooks and MCP", "repo", (a) => stripGeminiSettings(gSettings, a));
    }
    if (!exclude.has("cursor")) {
        const cShim = join(repo, ".cursor", "helpers", "plexer-hooks.cjs"),
            cHooks = join(repo, ".cursor", "hooks.json");
        add("cursor", cShim, "Cursor hook shim", "repo", (a) => removeFile(cShim, a));
        add("cursor", cHooks, "Cursor hooks", "repo", (a) => stripCodexHooks(cHooks, a));
    }
    if (opts.global !== false) addGlobalTargets(add, home, opts, exclude, sets);
    if (opts.cache !== false) {
        const cache = contextDirFor(repo),
            gitignore = join(repo, ".gitignore"),
            gitExclude = resolveGitExcludePath(repo),
            ignore = join(repo, ".ignore");
        add("graph", cache, "local graph cache", "repo", (a) => removePlexerCacheDir(repo, cache, a));
        add("graph", gitignore, "plexer/ ignore entry", "repo", (a) =>
            stripIgnoreEntries(gitignore, [/^\/?plexer\/?$/], a),
        );
        add("graph", ignore, "plexer/ search re-admit entries", "repo", (a) =>
            stripIgnoreEntries(ignore, [/^!?plexer\/?$/, /^plexer\/\.(cache|graph|health)\/?$/], a),
        );
        if (gitExclude)
            add("graph", gitExclude, "plexer/ git exclude entry", "repo", (a) =>
                stripIgnoreEntries(gitExclude, [/^\/?plexer\/?$/], a, { deleteIfBlank: false }),
            );
    }
    return out;
}

export const planRetract = (repo, opts = {}) =>
    targets(repo, { ...opts, apply: false }).map(({ run, ...t }) => ({ ...t, action: run(false) }));
export const runRetract = (repo, opts = {}) =>
    targets(repo, opts).map(({ run, ...t }) => ({ ...t, action: run(opts.apply !== false) }));
export const changed = (retractions) => retractions.filter((r) => r.action !== "absent");
