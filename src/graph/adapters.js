/**
 * Marker-activated ecosystem adapters (AI harness, Roblox/Luau).
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { isWithinRoot } from "../util/fs.js";
import { toPosixPath } from "../util/paths.js";

const AI_MARKER_DIRS = [".gemini", ".claude", ".claude-plugin", ".agents"];
const AI_MARKER_FILES = [
    "plugin.json",
    "hooks.json",
    "hooks/hooks.json",
    "mcp_config.json",
    "SKILL.md",
    "AGENTS.md",
    "CLAUDE.md",
    ".claude-plugin/plugin.json",
    ".gemini/plugin.json",
];
const ROBLOX_MANIFEST_NAMES = new Set([
    "wally.toml",
    "pesde.toml",
    "rokit.toml",
    "aftman.toml",
    "foreman.toml",
    "rotriever.toml",
    "luaudocs.toml",
    "moonwave.toml",
    ".luaurc",
    "darklua.json",
    ".darklua.json",
]);
const ROBLOX_MARKER_FILES = [...ROBLOX_MANIFEST_NAMES, "default.project.json"];
const AI_MANIFEST_NAMES = new Set(["plugin.json", "hooks.json", "mcp_config.json", "sidecar.json"]);
const AI_BASENAMES = new Set(["skill.md", ...AI_MANIFEST_NAMES]);
const AI_PREFIXES = [".gemini/", ".claude/", ".claude-plugin/", ".agents/"];
const AI_BASE_LIFT_DIRS = new Set([...AI_MARKER_DIRS, "hooks"]);
const AI_CONTAINER_MARKERS = {
    sidecars: [["sidecar.json"]],
    skills: [["SKILL.md"]],
    plugins: [[".claude-plugin"], ["plugin.json"], ["hooks", "hooks.json"]],
};
const GENERIC_WORKSPACE_VAR_RE = /^\$\{?(?:WORKSPACE_ROOT|GITHUB_WORKSPACE)\}?\//;
const AI_PLUGIN_VAR_RE = /^\$\{?(?:CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_ROOT|PLUGIN_ROOT|EXTENSION_PATH)\}?\//;

function tryReadDir(dir, withFileTypes = false) {
    try {
        return readdirSync(dir, withFileTypes ? { withFileTypes: true } : undefined);
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) return [];
        throw err;
    }
}

/** Validate and normalize a repo-relative docs directory from config files (rejecting escapes/control chars). */
export function normalizeDocsDir(raw, fallback = "docs") {
    const pick = typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
    if (!pick || /[\0-\x1f\x7f]/.test(pick)) return null;
    const slashed = pick.replace(/\\/g, "/");
    if (slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed)) return null;
    const norm = posix.normalize(slashed).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!norm || norm === ".." || norm.startsWith("../")) return null;
    return norm === "." ? "" : norm;
}

function isAiHarnessRelPath(rel, lower) {
    if (lower.includes("/.claude-plugin/") || AI_PREFIXES.some((p) => lower.startsWith(p))) return true;
    const parts = lower.split("/");
    const base = parts[parts.length - 1];
    if (parts.length === 1) return AI_BASENAMES.has(base) || base === "agents.md" || base === "claude.md";
    if (lower === "hooks/hooks.json") return true;
    if (
        parts.length === 3 &&
        ((parts[0] === "skills" && base === "skill.md") ||
            (parts[0] === "sidecars" && base === "sidecar.json") ||
            (parts[0] === "plugins" && base === "plugin.json"))
    )
        return true;
    if (parts.length === 4 && parts[0] === "plugins" && parts[2] === "hooks" && base === "hooks.json") return true;
    return false;
}

function detectFromRelFiles(relFiles) {
    let aiHarness = false;
    let roblox = false;
    for (const raw of relFiles) {
        const rel = toPosixPath(raw).replace(/^\.\//, "");
        const lower = rel.toLowerCase();
        const base = posix.basename(lower);
        if (!aiHarness && isAiHarnessRelPath(rel, lower)) aiHarness = true;
        if (
            !roblox &&
            (ROBLOX_MANIFEST_NAMES.has(base) || base.endsWith(".project.json") || lower.startsWith(".luaudocs/"))
        )
            roblox = true;
        if (aiHarness && roblox) break;
    }
    return { aiHarness, roblox };
}

function hasAiContainerMarker(absRoot, container, markerPaths) {
    const absContainer = join(absRoot, container);
    if (!existsSync(absContainer)) return false;
    for (const ent of tryReadDir(absContainer, true)) {
        if (ent.isDirectory() && markerPaths.some((parts) => existsSync(join(absContainer, ent.name, ...parts))))
            return true;
    }
    return false;
}

function detectFromRootDir(absRoot) {
    if (!absRoot || typeof absRoot !== "string" || !existsSync(absRoot)) return { aiHarness: false, roblox: false };
    const aiHarness =
        AI_MARKER_DIRS.some((d) => existsSync(join(absRoot, d))) ||
        AI_MARKER_FILES.some((f) => existsSync(join(absRoot, f))) ||
        Object.entries(AI_CONTAINER_MARKERS).some(([c, m]) => hasAiContainerMarker(absRoot, c, m));
    const isDir = (p) => Boolean(statSync(p, { throwIfNoEntry: false })?.isDirectory());
    const roblox =
        isDir(join(absRoot, ".luaudocs")) ||
        ROBLOX_MARKER_FILES.some((f) => existsSync(join(absRoot, f))) ||
        tryReadDir(absRoot).some((f) => f.toLowerCase().endsWith(".project.json"));
    return { aiHarness, roblox };
}

/** Detect active ecosystem adapters for `absRoot` using marker files/dirs only. */
export function detectActiveAdapters(absRoot, relFiles = null) {
    const fromRoot = detectFromRootDir(absRoot);
    const fromFiles = relFiles ? detectFromRelFiles(relFiles) : { aiHarness: false, roblox: false };
    const aiHarness = Boolean(fromRoot.aiHarness || fromFiles.aiHarness);
    const roblox = Boolean(fromRoot.roblox || fromFiles.roblox);
    const active = [...(aiHarness ? ["ai-harness"] : []), ...(roblox ? ["roblox-luau"] : [])];
    return { aiHarness, roblox, active };
}

/** True when `fileName` is an ecosystem-specific manifest enabled by `adapters`. */
export function isAdapterManifestFilename(fileName, adapters) {
    if (!fileName || !adapters) return false;
    const lower = basename(fileName).toLowerCase();
    return Boolean(
        (adapters.aiHarness && AI_MANIFEST_NAMES.has(lower)) ||
            (adapters.roblox && (ROBLOX_MANIFEST_NAMES.has(lower) || lower.endsWith(".project.json"))),
    );
}

/** Strip generic workspace vars always, plus AI-harness plugin root vars when `aiHarness` is active. */
export function stripAdapterRootVar(raw, adapters = null) {
    if (typeof raw !== "string") return { stripped: raw, hadPluginVar: false };
    if (GENERIC_WORKSPACE_VAR_RE.test(raw))
        return { stripped: raw.replace(GENERIC_WORKSPACE_VAR_RE, ""), hadPluginVar: true };
    if (adapters?.aiHarness && AI_PLUGIN_VAR_RE.test(raw))
        return { stripped: raw.replace(AI_PLUGIN_VAR_RE, ""), hadPluginVar: true };
    return { stripped: raw, hadPluginVar: false };
}

/** Lift manifest base directory out of AI-harness config subdirs only when `aiHarness` is active. */
export function resolveAdapterManifestBaseDir(manifestRel, adapters = null) {
    const dir = posix.dirname(toPosixPath(manifestRel));
    if (dir === "." || !dir) return "";
    if (adapters?.aiHarness && AI_BASE_LIFT_DIRS.has(posix.basename(dir))) {
        const parent = posix.dirname(dir);
        return parent === "." ? "" : parent;
    }
    return dir;
}

/** Detect Roblox/Luau docs sites (`luaudocs.toml`, `.luaudocs`, `moonwave.toml`) when `roblox` is active. */
export function detectAdapterDocsSites(absRoot, adapters, helpers) {
    if (!adapters?.roblox || !absRoot) return;
    const { pushDocsSite, readSmallText, extractTomlSectionString, sites, seenRoots } = helpers;
    const luauPath = join(absRoot, "luaudocs.toml");
    const luauText = existsSync(luauPath) ? readSmallText(luauPath) : null;
    if (luauText !== null) {
        const cleanDir = normalizeDocsDir(extractTomlSectionString(luauText, "docs", "dir"), ".luaudocs");
        if (cleanDir !== null) {
            const absDir = cleanDir ? join(absRoot, cleanDir) : absRoot;
            if (isWithinRoot(absDir, absRoot) && existsSync(absDir)) {
                const pubDirs = cleanDir ? [`${cleanDir}/public`, "public"] : ["public"];
                pushDocsSite(
                    sites,
                    seenRoots,
                    cleanDir,
                    pubDirs,
                    extractTomlSectionString(luauText, "docs", "url"),
                    "luaudocs.toml",
                );
            }
        }
    } else if (statSync(join(absRoot, ".luaudocs"), { throwIfNoEntry: false })?.isDirectory()) {
        pushDocsSite(sites, seenRoots, ".luaudocs", [".luaudocs/public", "public"], null, null);
    }
    const mwPath = join(absRoot, "moonwave.toml");
    const mwText = existsSync(mwPath) ? readSmallText(mwPath) : null;
    if (mwText !== null) {
        const docsDir = existsSync(join(absRoot, "docs")) ? "docs" : "";
        pushDocsSite(
            sites,
            seenRoots,
            docsDir,
            ["static", "public", "docs/public"],
            extractTomlSectionString(mwText, "docusaurus", "url"),
            "moonwave.toml",
        );
    }
}

/** Return Roblox `Loader/init.lua(u)` fallback candidates only when `roblox` adapter is active. */
export function getRobloxLoaderFallbacks(mountPhys, adapters) {
    return adapters?.roblox && mountPhys ? [`${mountPhys}/Loader/init.lua`, `${mountPhys}/Loader/init.luau`] : [];
}
