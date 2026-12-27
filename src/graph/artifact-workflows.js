/**
 * Generic CI workflow, composite action, git-hook, and automation-script link extractor (`workflow_link`).
 */
import { parseLightweightYaml } from "./artifact-manifests.js";
import {
    dirnameRel,
    emitResolvedManifestPath,
    emitShellCommandPaths,
    hasExternalSchemeOrPlaceholder,
    normalizeRepoRelPath,
    recordLink,
    resolveDiskOrCodeTarget,
    stripQuotes,
    unquoteMatching,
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
const WORKFLOW_WITH_OPTIONAL_KEYS = new Set(["path", "directory", "dir", "sparse-checkout"]);
const BLOCK_SCALAR_RE = /^[|>][+-]?\d*$/;

function emitRun(state, relPath, workingDir, shellCmd, lineNum, ephemeralPaths) {
    emitShellCommandPaths(state, relPath, workingDir, shellCmd, lineNum, {
        relation: "workflow_link",
        refKind: "workflow_run",
        writeRefKind: "workflow_write",
        pkgScriptRefKind: "workflow_pkg_script",
        transitivePkgScripts: true,
        ephemeralPaths,
    });
}

function emitWorkflowPath(wf, raw, refKind, lineNum, opts = {}) {
    const { baseDir = "", ...rest } = opts;
    emitResolvedManifestPath(wf.state, wf.relPath, baseDir, raw, refKind, lineNum, {
        relation: "workflow_link",
        ...rest,
    });
}

function emitWorkflowTrigger(wf, rawPat, lineNum) {
    const clean = stripQuotes(rawPat.trim()).replace(/^!/, "");
    const target = /[*?[\]{}]/.test(clean) ? clean.split(/[*?[\]{}]/)[0].replace(/\/+$/, "") : clean;
    if (target) emitWorkflowPath(wf, target, "workflow_trigger", lineNum, { optional: true });
}

function emitWorkflowHashFiles(wf, rawLine, lineNum) {
    if (!rawLine.includes("hashFiles(")) return;
    for (const m of rawLine.matchAll(/hashFiles\(([^)]+)\)/g)) {
        for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
            const raw = s[1].trim().replace(/^!/, "");
            if (raw && !/[*?[\]{}]/.test(raw) && !hasExternalSchemeOrPlaceholder(raw))
                emitWorkflowPath(wf, raw, "workflow_hashfiles", lineNum);
        }
    }
}

function handleWorkflowWithLine(wf, trimmed, indent, lineNum) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) return;
    const key = kv[1].toLowerCase();
    const rest = kv[2].replace(/\s+#.*$/, "").trim();
    if (key === "version-files") {
        if (BLOCK_SCALAR_RE.test(rest)) wf.block = { kind: "verFiles", indent, withIndent: wf.block.indent };
        else {
            const fp = rest ? stripQuotes(rest).split(":")[0].trim() : "";
            if (fp) emitWorkflowPath(wf, fp, "workflow_with", lineNum);
        }
        return;
    }
    if (BLOCK_SCALAR_RE.test(rest)) {
        wf.block = { kind: "ignore", indent, withIndent: wf.block.indent };
        return;
    }
    if (key === "wait-for-ci" && rest) {
        const wfName = stripQuotes(rest).trim();
        if (!wfName || /^(?:true|false)$/i.test(wfName) || hasExternalSchemeOrPlaceholder(wfName)) return;
        emitWorkflowPath(wf, wfName.includes("/") ? wfName : `.github/workflows/${wfName}`, "workflow_with", lineNum);
        return;
    }
    const val = rest ? stripQuotes(rest).trim() : "";
    if (!val || hasExternalSchemeOrPlaceholder(val)) return;
    if (key === "script") {
        if (!/\s/.test(val))
            emitWorkflowPath(wf, val, "workflow_with", lineNum, { optional: true, ephemeralPaths: wf.ephemeral });
        return;
    }
    if (WORKFLOW_WITH_PATH_KEYS.has(key)) {
        for (const tok of val.split(/[\s,]+/))
            if (tok)
                emitWorkflowPath(wf, tok, "workflow_with", lineNum, {
                    optional: key === "files" || key === "file_pattern",
                    ephemeralPaths: wf.ephemeral,
                });
    } else if (WORKFLOW_WITH_OPTIONAL_KEYS.has(key)) {
        emitWorkflowPath(wf, val, "workflow_with", lineNum, { optional: true, ephemeralPaths: wf.ephemeral });
    }
}

function handleWorkflowBlockLine(wf, trimmed, indent, lineNum) {
    if (wf.block?.kind === "run") {
        if (!trimmed) return true;
        if (indent > wf.block.indent) {
            emitRun(wf.state, wf.relPath, wf.stepWd || wf.jobWd, trimmed, lineNum, wf.ephemeral);
            return true;
        }
        wf.block = null;
    }
    if (!trimmed || trimmed.startsWith("#")) return true;

    if (wf.block?.kind === "ignore") {
        if (indent > wf.block.indent) return true;
        wf.block = indent > wf.block.withIndent ? { kind: "with", indent: wf.block.withIndent } : null;
    }
    if (wf.block?.kind === "paths") {
        if (indent > wf.block.indent && trimmed.startsWith("- ")) {
            emitWorkflowTrigger(wf, trimmed.slice(2), lineNum);
            return true;
        }
        wf.block = null;
    }
    if (wf.block?.kind === "verFiles") {
        if (indent > wf.block.indent) {
            const fp = (trimmed.includes(":") ? trimmed.slice(0, trimmed.indexOf(":")) : trimmed).trim();
            if (fp && !fp.startsWith("#")) emitWorkflowPath(wf, fp, "workflow_with", lineNum);
            return true;
        }
        wf.block = indent > wf.block.withIndent ? { kind: "with", indent: wf.block.withIndent } : null;
    }
    if (wf.block?.kind === "with") {
        if (indent > wf.block.indent) {
            handleWorkflowWithLine(wf, trimmed, indent, lineNum);
            return true;
        }
        wf.block = null;
    }
    return false;
}

function emitWorkflowUsesLink(wf, rawUses, lineNum) {
    const cleanUses = rawUses.split("@")[0].trim();
    const norm = normalizeRepoRelPath("", cleanUses, true);
    const actionHit =
        norm && resolveDiskOrCodeTarget(wf.state, norm)?.kind === "dir"
            ? (resolveDiskOrCodeTarget(wf.state, `${norm}/action.yml`) ??
              resolveDiskOrCodeTarget(wf.state, `${norm}/action.yaml`))
            : null;
    if (actionHit)
        recordLink(
            wf.state,
            wf.relPath,
            actionHit.target,
            "workflow_link",
            "extracted",
            lineNum,
            cleanUses,
            "workflow_uses",
        );
    else if (norm) emitWorkflowPath(wf, cleanUses, "workflow_uses", lineNum);
}

/** The directory a `working-directory:` line names, or null for any other line. */
function readWorkingDirectory(line) {
    const directory = /^(?:-\s+)?working-directory\s*:\s*['"]?([^'"#]+)['"]?/.exec(line)?.[1].trim();
    if (!directory) return null;
    return directory === "." || hasExternalSchemeOrPlaceholder(directory)
        ? ""
        : (normalizeRepoRelPath("", directory, true) ?? "");
}

/** The step that starts on line `start` may name its directory after the command that runs there. */
function workingDirectoryOfStep(lines, start, indent) {
    for (let i = start; i < lines.length; i++) {
        const line = lines[i],
            own = line.length - line.trimStart().length;
        if (i > start && line.trim() && own <= indent) break;
        const directory = i === start || own === indent + 2 ? readWorkingDirectory(line.trim()) : null;
        if (directory !== null) return directory;
    }
    return "";
}

function handleWorkflowStatementLine(wf, trimmed, indent, lineNum) {
    if (wf.jobsIndent >= 0 && indent <= wf.jobsIndent && !trimmed.startsWith("- ")) {
        wf.jobsIndent = -1;
        wf.jobIndent = -1;
        wf.jobWd = "";
        wf.defaultsIndent = -1;
        wf.stepIndent = -1;
        wf.stepWd = "";
    }
    if (/^jobs\s*:\s*$/.test(trimmed)) {
        wf.jobsIndent = indent;
        wf.jobIndent = -1;
        wf.jobWd = "";
        wf.defaultsIndent = -1;
        wf.stepIndent = -1;
        wf.stepWd = "";
        return;
    }
    if (
        wf.jobsIndent >= 0 &&
        indent > wf.jobsIndent &&
        (wf.jobIndent < 0 || indent <= wf.jobIndent) &&
        /^[A-Za-z0-9_-]+\s*:\s*$/.test(trimmed)
    ) {
        wf.jobIndent = indent;
        wf.jobWd = "";
        wf.defaultsIndent = -1;
        wf.stepIndent = -1;
        wf.stepWd = "";
        return;
    }
    if (wf.defaultsIndent >= 0 && indent <= wf.defaultsIndent) wf.defaultsIndent = -1;
    if (/^defaults\s*:\s*$/.test(trimmed)) {
        wf.defaultsIndent = indent;
        return;
    }
    if (trimmed.startsWith("- ") && (wf.stepIndent < 0 || indent <= wf.stepIndent)) {
        wf.stepWd = workingDirectoryOfStep(wf.lines, lineNum - 1, indent);
        wf.stepIndent = indent;
    }
    const pathsM = /^(?:paths|paths-ignore)\s*:\s*(.*)$/.exec(trimmed);
    if (pathsM) {
        const rest = pathsM[1].trim();
        if (rest.startsWith("[") && rest.endsWith("]"))
            for (const item of rest.slice(1, -1).split(",")) emitWorkflowTrigger(wf, item, lineNum);
        else if (!rest) wf.block = { kind: "paths", indent };
        return;
    }
    if (/^with\s*:\s*$/.test(trimmed)) {
        wf.block = { kind: "with", indent };
        return;
    }
    const directory = readWorkingDirectory(trimmed);
    if (directory !== null) {
        if (wf.defaultsIndent >= 0 && indent > wf.defaultsIndent && wf.stepIndent < 0) wf.jobWd = directory;
        return;
    }
    const usesM = /^(?:-\s+)?uses\s*:\s*['"]?(\.\/[^'"#\s]+)['"]?/.exec(trimmed);
    if (usesM) {
        emitWorkflowUsesLink(wf, usesM[1], lineNum);
        return;
    }
    const mainM = /(?:^|\/)actions\//.test(wf.relPath)
        ? /^(?:main|pre|post)\s*:\s*['"]?([^'"#\s]+)['"]?$/.exec(trimmed)
        : null;
    if (mainM) {
        emitWorkflowPath(wf, mainM[1], "workflow_action_main", lineNum, { baseDir: dirnameRel(wf.relPath) });
        return;
    }
    const runM = /^(?:-\s+)?(?:run|command)\s*:\s*(.*)$/.exec(trimmed);
    if (!runM) return;
    const rest = runM[1].trim();
    if (BLOCK_SCALAR_RE.test(rest)) wf.block = { kind: "run", indent };
    else if (rest) emitRun(wf.state, wf.relPath, wf.stepWd || wf.jobWd, unquoteMatching(rest), lineNum, wf.ephemeral);
}

function extractGithubWorkflowLinks(state, relPath, lines) {
    const wf = {
        state,
        relPath,
        lines,
        block: null,
        jobsIndent: -1,
        jobIndent: -1,
        defaultsIndent: -1,
        jobWd: "",
        stepWd: "",
        stepIndent: -1,
        ephemeral: new Set(),
    };
    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const lineNum = i + 1;
        const indent = rawLine.length - rawLine.trimStart().length;
        const trimmed = rawLine.trim();
        emitWorkflowHashFiles(wf, rawLine, lineNum);
        if (handleWorkflowBlockLine(wf, trimmed, indent, lineNum)) continue;
        handleWorkflowStatementLine(wf, trimmed, indent, lineNum);
    }
}

function extractGitLabOrCircleCiLinks(state, relPath, lines) {
    const relBase = dirnameRel(relPath);
    const ephemeral = new Set();
    let scriptIndent = -1;
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const indent = lines[i].length - lines[i].trimStart().length;
        if (scriptIndent >= 0) {
            if (indent > scriptIndent) {
                const cmd = trimmed.startsWith("- ") ? trimmed.slice(2).trim() : trimmed;
                emitRun(state, relPath, "", unquoteMatching(cmd), i + 1, ephemeral);
                continue;
            }
            scriptIndent = -1;
        }
        const incM = /^(?:-\s+)?(local|template)\s*:\s*['"]?([^'"#\s@]+)['"]?$/.exec(trimmed);
        if (incM) {
            const isLocal = incM[1] === "local";
            if (isLocal || !hasExternalSchemeOrPlaceholder(incM[2])) {
                emitResolvedManifestPath(
                    state,
                    relPath,
                    isLocal ? "" : relBase,
                    isLocal ? incM[2].replace(/^\/+/, "") : incM[2],
                    isLocal ? "workflow_include" : "workflow_template",
                    i + 1,
                    { relation: "workflow_link" },
                );
            }
            continue;
        }
        const scrM = /^(?:-\s+)?(?:script|before_script|after_script|command|commands|bash|pwsh|run)\s*:\s*(.*)$/.exec(
            trimmed,
        );
        if (!scrM) continue;
        const rest = scrM[1].trim();
        if (!rest || BLOCK_SCALAR_RE.test(rest)) scriptIndent = indent;
        else emitRun(state, relPath, "", unquoteMatching(rest), i + 1, ephemeral);
    }
}

/**
 * Extract all `workflow_link` edges from CI workflows, actions, git hooks, pre-commit configs, or automation scripts.
 */
export function extractWorkflowLinks(state, relPath, content) {
    const lines = content.split(/\r?\n/);
    const lower = relPath.toLowerCase();
    const isPreCommit = lower === ".pre-commit-config.yaml" || lower === ".pre-commit-config.yml";
    if (isPreCommit) {
        const ephemeral = new Set();
        const doc = parseLightweightYaml(content);
        const repos = Array.isArray(doc?.repos) ? doc.repos : [];
        for (const repo of repos) {
            for (const hook of Array.isArray(repo?.hooks) ? repo.hooks : []) {
                const entry = typeof hook?.entry === "string" ? hook.entry.trim() : "";
                if (!entry || hasExternalSchemeOrPlaceholder(entry)) continue;
                const lineIdx = lines.findIndex((l) => l.includes(entry));
                emitRun(state, relPath, "", entry, lineIdx >= 0 ? lineIdx + 1 : 1, ephemeral);
            }
        }
        return;
    }
    if (lower.startsWith(".husky/") || /\.(?:sh|bash|zsh)$/i.test(lower)) {
        const ephemeral = new Set();
        let heredocDelim = null;
        for (let i = 0; i < lines.length; i++) {
            const raw = lines[i];
            if (heredocDelim !== null) {
                if (raw.trim() === heredocDelim) heredocDelim = null;
                continue;
            }
            const startLine = i + 1;
            let cmd = raw.trim();
            while (cmd.endsWith("\\") && i + 1 < lines.length) {
                cmd = `${cmd.slice(0, -1).trimEnd()} ${lines[++i].trim()}`;
            }
            if (!cmd || cmd.startsWith("#")) continue;
            const hdM = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_-]*)['"]?/.exec(cmd);
            if (hdM) heredocDelim = hdM[1];
            emitRun(state, relPath, "", cmd, startLine, ephemeral);
        }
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
    extractGithubWorkflowLinks(state, relPath, lines);
}
