/**
 * Generic CI workflow, composite action, git-hook, and automation-script link extractor (`workflow_link`).
 *
 * Covers GitHub Actions (`.github/workflows/*.y*ml`, `.github/actions/star/action.y*ml`),
 * GitLab CI (`.gitlab-ci.yml`), CircleCI (`.circleci/config.yml`), git hooks (`.husky/*`,
 * `lefthook.yml`, `.pre-commit-config.yaml`), and shell scripts under `.github/scripts/*`.
 */
import { posix } from "node:path";
import { toPosixPath } from "../util/paths.js";
import {
    emitResolvedManifestPath,
    extractLocalPathsFromShellLine,
    hasExternalSchemeOrPlaceholder,
    lookupPackageJsonScripts,
    normalizeRepoRelPath,
    resolveDiskOrCodeTarget,
} from "./artifact-shared.js";

const WORKFLOW_WITH_PATH_KEYS = new Set([
    "configuration-path",
    "config",
    "config-path",
    "file",
    "files",
    "file_pattern",
    "script",
    "entrypoint",
    "dockerfile",
    "requirements",
    "manifest",
]);

const WORKFLOW_WITH_OPTIONAL_PATH_KEYS = new Set([
    "path",
    "directory",
    "dir",
    "sparse-checkout",
]);

function emitPackageScriptTransitiveLinks(state, relPath, workingDir, scriptName, lineNum, ephemeralPaths) {
    const pkgInfo = lookupPackageJsonScripts(state, workingDir);
    if (!pkgInfo)
        return;
    emitResolvedManifestPath(state, relPath, "", pkgInfo.pkgRel, "workflow_pkg_script", lineNum, {
        relation: "workflow_link",
        optional: true,
    });
    const scriptBody = pkgInfo.scripts?.[scriptName];
    if (typeof scriptBody !== "string")
        return;
    for (const item of extractLocalPathsFromShellLine(scriptBody, state, workingDir, { ephemeralPaths })) {
        if (item.raw) {
            emitResolvedManifestPath(state, relPath, workingDir, item.raw, "workflow_pkg_script", lineNum, {
                relation: "workflow_link",
                optional: true,
                tryExts: true,
                ephemeralPaths,
            });
        }
    }
}

function emitWorkflowRunPaths(state, relPath, workingDir, shellCmd, lineNum, ephemeralPaths) {
    for (const item of extractLocalPathsFromShellLine(shellCmd, state, workingDir, { ephemeralPaths })) {
        if (item.pkgScript) {
            emitPackageScriptTransitiveLinks(state, relPath, workingDir, item.pkgScript, lineNum, ephemeralPaths);
            continue;
        }
        const refKind = item.refKind === "write" ? "workflow_write" : "workflow_run";
        emitResolvedManifestPath(state, relPath, workingDir, item.raw, refKind, lineNum, {
            relation: "workflow_link",
            optional: Boolean(item.optional),
            tryExts: true,
            ephemeralPaths,
        });
    }
}

function extractHashFilesExprs(state, relPath, rawLine, lineNum) {
    if (!rawLine.includes("hashFiles("))
        return;
    for (const m of rawLine.matchAll(/hashFiles\(([^)]+)\)/g)) {
        for (const strM of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
            const raw = strM[1].trim().replace(/^!/, "");
            if (!raw || /[*?[\]{}]/.test(raw) || hasExternalSchemeOrPlaceholder(raw))
                continue;
            emitResolvedManifestPath(state, relPath, "", raw, "workflow_hashfiles", lineNum, {
                relation: "workflow_link",
            });
        }
    }
}

function emitTriggerPathPattern(state, relPath, rawPat, lineNum) {
    const clean = rawPat.trim().replace(/^['"]|['"]$/g, "").replace(/^!/, "");
    if (!clean)
        return;
    if (/[*?[\]{}]/.test(clean)) {
        const prefix = clean.split(/[*?[\]{}]/)[0].replace(/\/+$/, "");
        if (!prefix)
            return;
        emitResolvedManifestPath(state, relPath, "", prefix, "workflow_trigger", lineNum, {
            relation: "workflow_link",
            optional: true,
        });
        return;
    }
    emitResolvedManifestPath(state, relPath, "", clean, "workflow_trigger", lineNum, {
        relation: "workflow_link",
        optional: true,
    });
}

function emitLocalUsesLink(state, relPath, rawUses, lineNum) {
    const cleanUses = rawUses.split("@")[0].trim();
    const norm = normalizeRepoRelPath("", cleanUses, true);
    if (!norm)
        return;
    const direct = resolveDiskOrCodeTarget(state, norm);
    if (direct && direct.kind === "dir") {
        const actionHit = resolveDiskOrCodeTarget(state, `${norm}/action.yml`)
            ?? resolveDiskOrCodeTarget(state, `${norm}/action.yaml`);
        if (actionHit) {
            state.recordEdge(relPath, actionHit.target, "workflow_link", "extracted", lineNum, {
                rawRef: cleanUses,
                refKind: "workflow_uses",
                broken: false,
            });
            return;
        }
    }
    emitResolvedManifestPath(state, relPath, "", cleanUses, "workflow_uses", lineNum, {
        relation: "workflow_link",
    });
}

function consumeVersionFilesBlockLine(state, relPath, trimmed, indent, lineNum, wf) {
    if (!wf.inVersionFilesBlock)
        return false;
    if (indent <= wf.versionFilesIndent) {
        wf.inVersionFilesBlock = false;
        return false;
    }
    const colonIdx = trimmed.indexOf(":");
    const filePart = (colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed).trim();
    if (filePart && !filePart.startsWith("#")) {
        emitResolvedManifestPath(state, relPath, "", filePart, "workflow_with", lineNum, {
            relation: "workflow_link",
        });
    }
    return true;
}

function handleSpecialWithKey(state, relPath, key, rest, indent, lineNum, wf) {
    if (key === "version-files") {
        if (/^[|>][+-]?\d*$/.test(rest)) {
            wf.inVersionFilesBlock = true;
            wf.versionFilesIndent = indent;
            return true;
        }
        const filePart = rest ? rest.replace(/^['"]|['"]$/g, "").split(":")[0].trim() : "";
        if (filePart) {
            emitResolvedManifestPath(state, relPath, "", filePart, "workflow_with", lineNum, {
                relation: "workflow_link",
            });
        }
        return true;
    }
    if (key === "wait-for-ci" && rest) {
        const wfName = rest.replace(/^['"]|['"]$/g, "").trim();
        const cand = wfName.includes("/") ? wfName : `.github/workflows/${wfName}`;
        emitResolvedManifestPath(state, relPath, "", cand, "workflow_with", lineNum, {
            relation: "workflow_link",
        });
        return true;
    }
    return false;
}

function handleWithBlockEntry(state, relPath, trimmed, indent, lineNum, wf) {
    if (consumeVersionFilesBlockLine(state, relPath, trimmed, indent, lineNum, wf))
        return true;
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv)
        return false;
    const key = kv[1].toLowerCase();
    const rest = kv[2].replace(/\s+#.*$/, "").trim();
    if (handleSpecialWithKey(state, relPath, key, rest, indent, lineNum, wf))
        return true;
    if (!rest || /^[|>][+-]?\d*$/.test(rest))
        return false;
    const val = rest.replace(/^['"]|['"]$/g, "").trim();
    if (!val || hasExternalSchemeOrPlaceholder(val))
        return false;
    if (WORKFLOW_WITH_PATH_KEYS.has(key)) {
        for (const tok of val.split(/[\s,]+/)) {
            if (!tok) continue;
            emitResolvedManifestPath(state, relPath, "", tok, "workflow_with", lineNum, {
                relation: "workflow_link",
                optional: key === "files" || key === "file_pattern",
                ephemeralPaths: wf.ephemeralPaths,
            });
        }
        return true;
    }
    if (WORKFLOW_WITH_OPTIONAL_PATH_KEYS.has(key)) {
        emitResolvedManifestPath(state, relPath, "", val, "workflow_with", lineNum, {
            relation: "workflow_link",
            optional: true,
            ephemeralPaths: wf.ephemeralPaths,
        });
        return true;
    }
    return false;
}

function advanceWorkflowMultilineBlocks(state, relPath, trimmed, indent, lineNum, wf) {
    if (wf.inRunBlock) {
        if (!trimmed) return true;
        if (indent > wf.runIndent) {
            emitWorkflowRunPaths(state, relPath, wf.stepWorkingDir, trimmed, lineNum, wf.ephemeralPaths);
            return true;
        }
        wf.inRunBlock = false;
    }
    if (!trimmed || trimmed.startsWith("#"))
        return true;
    if (wf.inPathsBlock) {
        if (indent > wf.pathsIndent && trimmed.startsWith("- ")) {
            emitTriggerPathPattern(state, relPath, trimmed.slice(2), lineNum);
            return true;
        }
        wf.inPathsBlock = false;
    }
    if (wf.inWithBlock) {
        if (indent > wf.withIndent)
            return handleWithBlockEntry(state, relPath, trimmed, indent, lineNum, wf);
        wf.inWithBlock = false;
        wf.inVersionFilesBlock = false;
    }
    return false;
}

function handleWorkflowPathsOrWithStart(state, relPath, trimmed, indent, lineNum, wf) {
    const pathsM = /^(?:paths|paths-ignore)\s*:\s*(.*)$/.exec(trimmed);
    if (pathsM) {
        const rest = pathsM[1].trim();
        if (rest.startsWith("[") && rest.endsWith("]")) {
            for (const item of rest.slice(1, -1).split(","))
                emitTriggerPathPattern(state, relPath, item, lineNum);
        }
        else if (!rest) {
            wf.inPathsBlock = true;
            wf.pathsIndent = indent;
        }
        return true;
    }
    if (/^with\s*:\s*$/.test(trimmed)) {
        wf.inWithBlock = true;
        wf.withIndent = indent;
        return true;
    }
    return false;
}

function handleWorkflowStepDirective(state, relPath, trimmed, indent, lineNum, wf) {
    const wdMatch = /^(?:-\s+)?working-directory\s*:\s*['"]?([^'"#]+)['"]?/.exec(trimmed);
    if (wdMatch) {
        const wd = wdMatch[1].trim();
        if (!hasExternalSchemeOrPlaceholder(wd)) {
            wf.stepWorkingDir = wd === "." ? "" : (normalizeRepoRelPath("", wd, true) ?? "");
        }
        return;
    }
    const usesMatch = /^(?:-\s+)?uses\s*:\s*['"]?(\.\/[^'"#\s]+)['"]?/.exec(trimmed);
    if (usesMatch) {
        emitLocalUsesLink(state, relPath, usesMatch[1], lineNum);
        return;
    }
    // Composite action JS entrypoint: runs: main: 'dist/index.js'
    const mainMatch = /^(?:main|pre|post)\s*:\s*['"]?([^'"#\s]+)['"]?$/.exec(trimmed);
    if (mainMatch && relPath.includes("/actions/")) {
        const actionDir = posix.dirname(toPosixPath(relPath));
        emitResolvedManifestPath(state, relPath, actionDir, mainMatch[1], "workflow_action_main", lineNum, {
            relation: "workflow_link",
        });
        return;
    }
    const runMatch = /^(?:-\s+)?(?:run|command)\s*:\s*(.*)$/.exec(trimmed);
    if (!runMatch)
        return;
    const rest = runMatch[1].trim();
    if (/^[|>][+-]?\d*$/.test(rest)) {
        wf.inRunBlock = true;
        wf.runIndent = indent;
    }
    else if (rest) {
        emitWorkflowRunPaths(state, relPath, wf.stepWorkingDir, rest.replace(/^(['"])(.*)\1$/, "$2"), lineNum, wf.ephemeralPaths);
    }
}

function processWorkflowLine(state, relPath, rawLine, lineNum, wf) {
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();
    extractHashFilesExprs(state, relPath, rawLine, lineNum);
    if (advanceWorkflowMultilineBlocks(state, relPath, trimmed, indent, lineNum, wf))
        return;
    if (trimmed.startsWith("- ") && (wf.stepIndent < 0 || indent <= wf.stepIndent)) {
        wf.stepWorkingDir = "";
        wf.stepIndent = indent;
    }
    if (handleWorkflowPathsOrWithStart(state, relPath, trimmed, indent, lineNum, wf))
        return;
    handleWorkflowStepDirective(state, relPath, trimmed, indent, lineNum, wf);
}

function processGitLabOrCircleLine(state, relPath, relBase, trimmed, indent, lineNum, ctx) {
    if (ctx.inScript) {
        if (indent > ctx.scriptIndent) {
            const cmd = trimmed.startsWith("- ") ? trimmed.slice(2).trim() : trimmed;
            emitWorkflowRunPaths(state, relPath, "", cmd.replace(/^(['"])(.*)\1$/, "$2"), lineNum, ctx.ephemeralPaths);
            return;
        }
        ctx.inScript = false;
    }
    const localInc = /^(?:-\s+)?local\s*:\s*['"]?([^'"#\s]+)['"]?$/.exec(trimmed);
    if (localInc) {
        emitResolvedManifestPath(state, relPath, "", localInc[1].replace(/^\/+/, ""), "workflow_include", lineNum, {
            relation: "workflow_link",
        });
        return;
    }
    const tplInc = /^(?:-\s+)?template\s*:\s*['"]?([^'"#\s@]+)['"]?$/.exec(trimmed);
    if (tplInc && !hasExternalSchemeOrPlaceholder(tplInc[1])) {
        emitResolvedManifestPath(state, relPath, relBase, tplInc[1], "workflow_template", lineNum, {
            relation: "workflow_link",
        });
        return;
    }
    const scrM = /^(?:-\s+)?(?:script|before_script|after_script|command|commands|bash|pwsh|run)\s*:\s*(.*)$/.exec(trimmed);
    if (!scrM)
        return;
    const rest = scrM[1].trim();
    if (!rest || /^[|>][+-]?\d*$/.test(rest)) {
        ctx.inScript = true;
        ctx.scriptIndent = indent;
    }
    else {
        emitWorkflowRunPaths(state, relPath, "", rest.replace(/^(['"])(.*)\1$/, "$2"), lineNum, ctx.ephemeralPaths);
    }
}

function extractGitLabOrCircleCiLinks(state, relPath, lines) {
    const baseDir = posix.dirname(toPosixPath(relPath));
    const relBase = baseDir === "." ? "" : baseDir;
    const ctx = { inScript: false, scriptIndent: 0, ephemeralPaths: new Set() };
    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#"))
            continue;
        processGitLabOrCircleLine(state, relPath, relBase, trimmed, rawLine.length - rawLine.trimStart().length, i + 1, ctx);
    }
}

function extractPreCommitConfigLinks(state, relPath, lines) {
    const ephemeralPaths = new Set();
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].replace(/(^|\s)#.*$/, "").trim();
        if (!trimmed)
            continue;
        const entryM = /^(?:-\s+)?entry\s*:\s*(.+)$/.exec(trimmed);
        if (!entryM)
            continue;
        const cmd = entryM[1].trim().replace(/^(['"])(.*)\1$/, "$2").trim();
        if (!cmd || hasExternalSchemeOrPlaceholder(cmd))
            continue;
        emitWorkflowRunPaths(state, relPath, "", cmd, i + 1, ephemeralPaths);
    }
}

function extractShellScriptWorkflowLinks(state, relPath, lines) {
    const ephemeralPaths = new Set();
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith("#"))
            continue;
        emitWorkflowRunPaths(state, relPath, "", trimmed, i + 1, ephemeralPaths);
    }
}

/**
 * Extract all `workflow_link` edges from a CI workflow, composite action, git hook,
 * pre-commit config, or automation script.
 */
export function extractWorkflowLinks(state, relPath, content) {
    const lines = content.split(/\r?\n/);
    const lower = relPath.toLowerCase();

    if (lower.startsWith(".husky/") || /\.(?:sh|bash|zsh)$/i.test(lower)) {
        extractShellScriptWorkflowLinks(state, relPath, lines);
        return;
    }
    if (lower === ".pre-commit-config.yaml" || lower === ".pre-commit-config.yml") {
        extractPreCommitConfigLinks(state, relPath, lines);
        return;
    }
    if (
        lower === ".gitlab-ci.yml" ||
        lower.startsWith(".gitlab/") ||
        lower.startsWith(".circleci/") ||
        /^azure-pipelines(?:\.[^/]+)?\.ya?ml$/i.test(lower) ||
        lower.startsWith(".buildkite/") ||
        lower === "lefthook.yml" ||
        lower === ".lefthook.yml"
    ) {
        extractGitLabOrCircleCiLinks(state, relPath, lines);
        return;
    }

    const wf = {
        inRunBlock: false,
        runIndent: 0,
        inPathsBlock: false,
        pathsIndent: 0,
        inWithBlock: false,
        withIndent: 0,
        inVersionFilesBlock: false,
        versionFilesIndent: 0,
        stepWorkingDir: "",
        stepIndent: -1,
        ephemeralPaths: new Set(),
    };
    for (let i = 0; i < lines.length; i++) {
        processWorkflowLine(state, relPath, lines[i], i + 1, wf);
    }
}
