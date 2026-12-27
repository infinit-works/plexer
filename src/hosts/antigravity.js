import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    renameSync,
    rmdirSync,
    rmSync,
    symlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { skillTemplate } from "../claude/shim-template.js";
import { packageRootDir } from "../util/claude-paths.js";
import { readJsonObject, writeOwned } from "../util/config-write.js";
import { tryLstatSync, tryRealpath, writeFileAtomic } from "../util/fs.js";

const agyPaths = (home) => ({
    skillDir: join(home, ".gemini", "skills", "plexer"),
    skill: join(home, ".gemini", "skills", "plexer", "SKILL.md"),
    legacySkill: join(home, ".gemini", "config", "skills", "plexer"),
    plugin: join(home, ".gemini", "config", "plugins", "plexer"),
    shim: join(home, ".gemini", "config", "helpers", "plexer-hooks.cjs"),
    hooksJson: join(home, ".gemini", "config", "hooks.json"),
});

export function isManagedSkillDir(path) {
    if (!tryLstatSync(path)?.isDirectory()) return false;
    const entries = readdirSync(path);
    const skill = join(path, "SKILL.md");
    return (
        entries.length === 0 ||
        (entries.length === 1 &&
            entries[0] === "SKILL.md" &&
            tryLstatSync(skill)?.isFile() &&
            readFileSync(skill, "utf8") === skillTemplate())
    );
}

// Create the replacement before moving the old entry, even when junction creation fails.
function replaceEntry(path, populate) {
    mkdirSync(dirname(path), { recursive: true });
    const stage = mkdtempSync(join(dirname(path), ".plexer-"));
    const next = join(stage, "next"),
        old = join(stage, "old");
    let keepBackup = false;
    try {
        populate(next);
        if (tryLstatSync(path)) renameSync(path, old);
        try {
            renameSync(next, path);
        } catch (err) {
            if (tryLstatSync(old)) {
                keepBackup = true;
                renameSync(old, path);
                keepBackup = false;
            }
            throw err;
        }
    } finally {
        if (!keepBackup) rmSync(stage, { recursive: true, force: true });
    }
}

export function ensureSymlink(id, linkPath, targetPath, type = process.platform === "win32" ? "junction" : "dir") {
    const st = tryLstatSync(linkPath);
    if (st) {
        if (st.isSymbolicLink()) {
            const sameReal =
                existsSync(linkPath) && existsSync(targetPath) && tryRealpath(linkPath) === tryRealpath(targetPath);
            if (sameReal || resolve(dirname(linkPath), readlinkSync(linkPath)) === resolve(targetPath)) {
                return { id, path: linkPath, action: "unchanged" };
            }
        } else if (st.isDirectory()) {
            if (!isManagedSkillDir(linkPath)) {
                return { id, path: linkPath, action: "skipped-nonempty-dir" };
            }
        } else {
            return { id, path: linkPath, action: "skipped-existing-file" };
        }
    }
    replaceEntry(linkPath, (path) => symlinkSync(resolve(targetPath), path, type));
    return { id, path: linkPath, action: "linked" };
}

const PLUGIN_MARKER = ".plexer-managed";
const PLUGIN_DIRS = ["agents", "assets", "bin", "grammars", "rules", "sidecars", "skills", "src"];
const PLUGIN_FILES = ["plugin.json", "package.json", "SKILL.md", "hooks.json"];

function pluginDigest(files, links) {
    return createHash("sha256")
        .update(JSON.stringify([files, links]))
        .digest("hex");
}

export function managedPluginDigest(path) {
    if (!tryLstatSync(path)?.isDirectory() || !tryLstatSync(join(path, PLUGIN_MARKER))?.isFile()) return null;
    const entries = readdirSync(path);
    const dirs = PLUGIN_DIRS.filter((name) => entries.includes(name));
    if (
        entries.length !== dirs.length + PLUGIN_FILES.length + 1 ||
        !PLUGIN_FILES.every((name) => tryLstatSync(join(path, name))?.isFile()) ||
        !dirs.every((name) => tryLstatSync(join(path, name))?.isSymbolicLink())
    )
        return null;
    const files = PLUGIN_FILES.map((name) => readFileSync(join(path, name), "utf8"));
    const links = dirs.map((name) => resolve(readlinkSync(join(path, name))));
    const digest = pluginDigest(files, links);
    return readFileSync(join(path, PLUGIN_MARKER), "utf8") === digest ? digest : null;
}

export function windowsPluginLayout(pkgRoot) {
    const files = PLUGIN_FILES.map((name) => {
        const text = readFileSync(join(pkgRoot, name), "utf8");
        return name === "hooks.json"
            ? text.replaceAll(
                  "sh ./bin/plexer-hook-run.sh ./bin/plexer-hook-client.cjs",
                  "node ./bin/plexer-hook-client.cjs",
              )
            : text;
    });
    const links = PLUGIN_DIRS.map((name) => resolve(pkgRoot, name)).filter(existsSync);
    return { files, links, digest: pluginDigest(files, links) };
}

function installWindowsPlugin(path, pkgRoot) {
    const id = "antigravity-plugin";
    const st = tryLstatSync(path);
    const current = managedPluginDigest(path);
    if (st && !st.isSymbolicLink() && !current && !(st.isDirectory() && readdirSync(path).length === 0)) {
        return { id, path, action: "skipped-unmanaged" };
    }
    const { files, links, digest } = windowsPluginLayout(pkgRoot);
    if (current === digest) return { id, path, action: "unchanged" };
    replaceEntry(path, (next) => {
        mkdirSync(next);
        PLUGIN_FILES.forEach((name, i) => writeFileAtomic(join(next, name), files[i]));
        for (const target of links) symlinkSync(target, join(next, basename(target)), "junction");
        writeFileAtomic(join(next, PLUGIN_MARKER), digest);
    });
    return { id, path, action: st ? "updated" : "created" };
}

export function antigravitySkillTargets(home) {
    const p = agyPaths(home);
    const t = (id, path, kind, what) => ({ hostId: "antigravity", id, path, scope: "global", kind, what });
    return [
        t("antigravity-plugin", p.plugin, "plugin", "Antigravity plexer plugin"),
        t("antigravity-skill", p.skill, "skill", "plexer skill (shared)"),
        t("antigravity-hook-shim", p.shim, "hook", "legacy Antigravity hook shim"),
        t("antigravity-hooks", p.hooksJson, "hook", "legacy plexer-hooks entry in ~/.gemini/config/hooks.json"),
    ];
}

function isSkillSymlink(sDir) {
    return (
        Boolean(tryLstatSync(dirname(sDir))?.isSymbolicLink() || tryLstatSync(sDir)?.isSymbolicLink()) ||
        existsSync(join(sDir, "package.json")) ||
        existsSync(join(sDir, ".git"))
    );
}

function stripLegacyPlexerHooks(path) {
    const loaded = readJsonObject(path);
    if (loaded === "unparseable" || !loaded.existed || !("plexer-hooks" in loaded.root)) {
        return { id: "antigravity-hooks-cleanup", path, action: "unchanged" };
    }
    delete loaded.root["plexer-hooks"];
    if (Object.keys(loaded.root).length === 0) {
        rmSync(path, { force: true });
        return { id: "antigravity-hooks-cleanup", path, action: "deleted" };
    }
    writeFileAtomic(path, `${JSON.stringify(loaded.root, null, 2)}\n`);
    return { id: "antigravity-hooks-cleanup", path, action: "updated" };
}

function removeIfExists(id, path) {
    if (!tryLstatSync(path)) return { id, path, action: "unchanged" };
    rmSync(path, { force: true });
    try {
        rmdirSync(dirname(path));
    } catch (err) {
        if (err?.code !== "ENOTEMPTY" && err?.code !== "ENOENT" && err?.code !== "EEXIST") throw err;
    }
    return { id, path, action: "deleted" };
}

export function hasGeminiCli(home) {
    return existsSync(join(home, ".gemini", "settings.json")) || existsSync(join(home, ".gemini", "oauth_creds.json"));
}

export function installAntigravitySkill(home, opts = {}) {
    const out = [];
    const p = agyPaths(home);
    const pkgRoot = opts.pkgRoot ?? packageRootDir();
    const wantSharedSkill =
        opts.skills === true || (opts.skills !== false && (hasGeminiCli(home) || opts.hooks === false));
    if (wantSharedSkill) {
        out.push(
            isSkillSymlink(p.skillDir) || (tryLstatSync(p.skillDir) && !isManagedSkillDir(p.skillDir))
                ? { id: "antigravity-skill", path: p.skill, action: "unchanged" }
                : writeOwned("antigravity-skill", p.skill, skillTemplate()),
        );
    }
    if (opts.hooks === false) return out;

    const agyAppDir = join(home, ".gemini", "antigravity");
    const cfgDir = join(home, ".gemini", "config");
    if ((existsSync(agyAppDir) || existsSync(join(home, ".gemini", "antigravity-cli"))) && !existsSync(cfgDir)) {
        mkdirSync(cfgDir, { recursive: true });
    }
    if (existsSync(join(pkgRoot, "plugin.json"))) {
        const windows = (opts.platform ?? process.platform) === "win32";
        out.push(
            windows ? installWindowsPlugin(p.plugin, pkgRoot) : ensureSymlink("antigravity-plugin", p.plugin, pkgRoot),
        );
    }

    const cfgSkillsSt = tryLstatSync(join(cfgDir, "skills"));
    if (cfgSkillsSt && !cfgSkillsSt.isSymbolicLink() && tryLstatSync(p.legacySkill)?.isSymbolicLink()) {
        out.push(removeIfExists("antigravity-dup-skill-cleanup", p.legacySkill));
    }
    const agySkillsParent = join(agyAppDir, "skills");
    const staleAgySkill = join(agySkillsParent, "plexer");
    const agySkillsSt = tryLstatSync(agySkillsParent);
    if (agySkillsSt && !agySkillsSt.isSymbolicLink()) {
        const st = tryLstatSync(staleAgySkill);
        if (st?.isSymbolicLink()) out.push(removeIfExists("antigravity-stale-skill-cleanup", staleAgySkill));
        else if (isManagedSkillDir(staleAgySkill)) {
            rmSync(staleAgySkill, { recursive: true, force: true });
            out.push({ id: "antigravity-stale-skill-cleanup", path: staleAgySkill, action: "deleted" });
        }
    }
    const legacyShim = removeIfExists("antigravity-hook-shim-cleanup", p.shim);
    if (legacyShim.action !== "unchanged") out.push(legacyShim);
    const legacyHooks = stripLegacyPlexerHooks(p.hooksJson);
    if (legacyHooks.action !== "unchanged") out.push(legacyHooks);
    return out;
}
