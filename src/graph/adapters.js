/**
 * Marker-activated ecosystem adapters.
 *
 * Keeps core graph extraction, artifact resolution, and health scoring 100% generic:
 * ecosystem-specific conventions (AI harness plugins/skills/sidecars, Roblox/Luau
 * Wally/Rojo/LuauDocs/Moonwave) activate ONLY when matching marker files exist in
 * the target repository.
 */
import { existsSync, readdirSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { toPosixPath } from "../util/paths.js";

const AI_HARNESS_MARKER_DIRS = [".gemini", ".claude", ".claude-plugin", ".agents"];
const AI_HARNESS_MARKER_FILES = [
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

const ROBLOX_MARKER_FILES = [
    "wally.toml",
    "pesde.toml",
    "rokit.toml",
    "aftman.toml",
    "foreman.toml",
    "rotriever.toml",
    "luaudocs.toml",
    "moonwave.toml",
    "default.project.json",
    ".luaurc",
    "darklua.json",
    ".darklua.json",
];

const AI_HARNESS_MANIFEST_NAMES = new Set([
    "plugin.json",
    "hooks.json",
    "mcp_config.json",
    "sidecar.json",
]);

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

const AI_HARNESS_BASE_LIFT_DIRS = new Set([
    ".gemini",
    ".claude",
    ".claude-plugin",
    ".agents",
    "hooks",
]);

const ROBLOX_VENDOR_SEGMENTS = new Set([
    "wallypackages",
    "serverpackages",
    "devpackages",
    "robloxpackages",
    "roblox_packages",
    "luau_packages",
    "_index",
]);

const GENERIC_WORKSPACE_VAR_RE = /^\$\{?(?:WORKSPACE_ROOT|GITHUB_WORKSPACE)\}?\//;
const AI_HARNESS_PLUGIN_VAR_RE = /^\$\{?(?:CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_ROOT|PLUGIN_ROOT|EXTENSION_PATH)\}?\//;

const AI_HARNESS_BASENAMES = new Set(["skill.md", "sidecar.json", "plugin.json", "hooks.json", "mcp_config.json"]);
const AI_HARNESS_PREFIXES = [".gemini/", ".claude/", ".claude-plugin/", ".agents/"];

function isAiHarnessRelFile(rel, lower, base) {
    if (AI_HARNESS_BASENAMES.has(base) || rel === "AGENTS.md" || rel === "CLAUDE.md")
        return true;
    if (lower.includes("/.claude-plugin/"))
        return true;
    return AI_HARNESS_PREFIXES.some((p) => lower.startsWith(p));
}

function isRobloxRelFile(lower, base) {
    return ROBLOX_MANIFEST_NAMES.has(base) || base.endsWith(".project.json") || lower.startsWith(".luaudocs/");
}

function detectFromRelFiles(relFiles) {
    let aiHarness = false;
    let roblox = false;
    for (const raw of relFiles) {
        const rel = toPosixPath(raw).replace(/^\.\//, "");
        const lower = rel.toLowerCase();
        const base = posix.basename(lower);
        if (!aiHarness && isAiHarnessRelFile(rel, lower, base))
            aiHarness = true;
        if (!roblox && isRobloxRelFile(lower, base))
            roblox = true;
        if (aiHarness && roblox)
            break;
    }
    return { aiHarness, roblox };
}

function hasAiHarnessContainerMarker(absRoot, container) {
    const absContainer = join(absRoot, container);
    if (!existsSync(absContainer))
        return false;
    let entries;
    try {
        entries = readdirSync(absContainer, { withFileTypes: true });
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err)
            return false;
        throw err;
    }
    for (const ent of entries) {
        if (!ent.isDirectory())
            continue;
        const dir = join(absContainer, ent.name);
        if (container === "sidecars" && existsSync(join(dir, "sidecar.json")))
            return true;
        if (container === "skills" && existsSync(join(dir, "SKILL.md")))
            return true;
        if (container === "plugins" && (
            existsSync(join(dir, ".claude-plugin")) ||
            existsSync(join(dir, "plugin.json")) ||
            existsSync(join(dir, "hooks", "hooks.json"))
        ))
            return true;
    }
    return false;
}

function detectAiHarnessFromRoot(absRoot) {
    if (AI_HARNESS_MARKER_DIRS.some((d) => existsSync(join(absRoot, d))))
        return true;
    if (AI_HARNESS_MARKER_FILES.some((f) => existsSync(join(absRoot, f))))
        return true;
    return ["sidecars", "skills", "plugins"].some((c) => hasAiHarnessContainerMarker(absRoot, c));
}

function detectRobloxFromRoot(absRoot) {
    if (existsSync(join(absRoot, ".luaudocs")))
        return true;
    if (ROBLOX_MARKER_FILES.some((f) => existsSync(join(absRoot, f))))
        return true;
    try {
        return readdirSync(absRoot).some((fname) => fname.toLowerCase().endsWith(".project.json"));
    }
    catch (err) {
        if (err && typeof err === "object" && "code" in err)
            return false;
        throw err;
    }
}

function detectFromRootDir(absRoot) {
    if (!absRoot || typeof absRoot !== "string" || !existsSync(absRoot))
        return { aiHarness: false, roblox: false };
    return {
        aiHarness: detectAiHarnessFromRoot(absRoot),
        roblox: detectRobloxFromRoot(absRoot),
    };
}

/**
 * Detect active ecosystem adapters for `absRoot` using marker files/dirs only.
 * Optional `relFiles` (Iterable<string>) extends marker detection to nested repo paths.
 */
export function detectActiveAdapters(absRoot, relFiles = null) {
    const fromRoot = detectFromRootDir(absRoot);
    const fromFiles = relFiles ? detectFromRelFiles(relFiles) : { aiHarness: false, roblox: false };
    const aiHarness = Boolean(fromRoot.aiHarness || fromFiles.aiHarness);
    const roblox = Boolean(fromRoot.roblox || fromFiles.roblox);
    const active = [];
    if (aiHarness)
        active.push("ai-harness");
    if (roblox)
        active.push("roblox-luau");
    return { aiHarness, roblox, active };
}

/** True when `fileName` is an ecosystem-specific manifest enabled by `adapters`. */
export function isAdapterManifestFilename(fileName, adapters) {
    if (!fileName || !adapters)
        return false;
    const lower = basename(fileName).toLowerCase();
    if (adapters.aiHarness && AI_HARNESS_MANIFEST_NAMES.has(lower))
        return true;
    if (adapters.roblox && (ROBLOX_MANIFEST_NAMES.has(lower) || lower.endsWith(".project.json")))
        return true;
    return false;
}

/** Strip generic workspace vars always, plus AI-harness plugin root vars only when `aiHarness` is active. */
export function stripAdapterRootVar(raw, adapters = null) {
    if (typeof raw !== "string")
        return { stripped: raw, hadPluginVar: false };
    if (GENERIC_WORKSPACE_VAR_RE.test(raw)) {
        return { stripped: raw.replace(GENERIC_WORKSPACE_VAR_RE, ""), hadPluginVar: true };
    }
    if (adapters?.aiHarness && AI_HARNESS_PLUGIN_VAR_RE.test(raw)) {
        return { stripped: raw.replace(AI_HARNESS_PLUGIN_VAR_RE, ""), hadPluginVar: true };
    }
    return { stripped: raw, hadPluginVar: false };
}

/** Lift manifest base directory out of AI-harness config subdirs only when `aiHarness` is active. */
export function resolveAdapterManifestBaseDir(manifestRel, adapters = null) {
    const dir = posix.dirname(toPosixPath(manifestRel));
    if (dir === "." || !dir)
        return "";
    if (adapters?.aiHarness) {
        const base = posix.basename(dir);
        if (AI_HARNESS_BASE_LIFT_DIRS.has(base)) {
            const parent = posix.dirname(dir);
            return parent === "." ? "" : parent;
        }
    }
    return dir;
}

/** Detect Roblox/Luau documentation sites (`luaudocs.toml`, `.luaudocs`, `moonwave.toml`) only when `roblox` adapter is active. */
export function detectAdapterDocsSites(absRoot, adapters, helpers) {
    if (!adapters?.roblox || !absRoot)
        return;
    const { pushDocsSite, readSmallText, extractTomlSectionString, sites, seenRoots } = helpers;

    const luauDocsPath = join(absRoot, "luaudocs.toml");
    const luauDocsText = existsSync(luauDocsPath) ? readSmallText(luauDocsPath) : null;
    if (luauDocsText !== null) {
        const dir = extractTomlSectionString(luauDocsText, "docs", "dir") || ".luaudocs";
        const url = extractTomlSectionString(luauDocsText, "docs", "url");
        const cleanDir = dir.replace(/^\.\//, "").replace(/\/+$/, "");
        if (existsSync(join(absRoot, cleanDir))) {
            pushDocsSite(sites, seenRoots, cleanDir, [`${cleanDir}/public`, "public"], url, "luaudocs.toml");
        }
    }
    else if (existsSync(join(absRoot, ".luaudocs"))) {
        pushDocsSite(sites, seenRoots, ".luaudocs", [".luaudocs/public", "public"], null, null);
    }

    const moonwavePath = join(absRoot, "moonwave.toml");
    const moonwaveText = existsSync(moonwavePath) ? readSmallText(moonwavePath) : null;
    if (moonwaveText !== null) {
        const url = extractTomlSectionString(moonwaveText, "docusaurus", "url");
        const docsDir = existsSync(join(absRoot, "docs")) ? "docs" : "";
        pushDocsSite(sites, seenRoots, docsDir, ["static", "public", "docs/public"], url, "moonwave.toml");
    }
}

/** Return AI-harness manifest relative paths for entrypoint discovery only when `aiHarness` adapter is active. */
export function getAiHarnessEntrypointManifests(adapters) {
    if (!adapters?.aiHarness)
        return { pluginManifests: [], hookManifests: [], scanSidecars: false };
    return {
        pluginManifests: ["plugin.json", ".claude-plugin/plugin.json", ".gemini/plugin.json"],
        hookManifests: ["hooks.json", "hooks/hooks.json"],
        scanSidecars: true,
    };
}

/** Return Roblox `Loader/init.lua(u)` fallback candidates only when `roblox` adapter is active. */
export function getRobloxLoaderFallbacks(mountPhys, adapters) {
    if (!adapters?.roblox || !mountPhys)
        return [];
    return [`${mountPhys}/Loader/init.lua`, `${mountPhys}/Loader/init.luau`];
}

/** True when a lowercased directory segment belongs to an active adapter's vendor package tree. */
export function isAdapterVendorSegment(lowerSeg, rawSeg, isLuauPath, adapters) {
    if (!adapters?.roblox)
        return false;
    if (ROBLOX_VENDOR_SEGMENTS.has(lowerSeg))
        return true;
    if (lowerSeg === "packages" && (rawSeg === "Packages" || isLuauPath))
        return true;
    return false;
}
