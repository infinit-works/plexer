/**
 * Checks linked settings, scripts and texts on disk against what an edit removed or newly requires.
 */
import { readdirSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { isWithinRoot, tryRealpath } from "../../util/fs.js";
import { escapeRegExp, resolveSafeRepoFile } from "../../util/spans.js";
import { extractCodeContractSnapshot, readImportedFiles } from "../../graph/contract-facts.js";
import { isTestPath } from "../../util/paths.js";
import { isCode, lacksFlag, linesWithoutComments, programRuns } from "./commands.js";
import { findRemovedUses } from "./removed-uses.js";
import { findBalancedClose, splitTopLevel, stripCommentsPreserveLines } from "../../util/code-text.js";

/** Bigger files are not read. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const CLI_FLAG_TOKEN_RE = /(?<![A-Za-z0-9_-])--([a-z][a-z0-9-]{2,32})(?![A-Za-z0-9_-])/g;
/** A flag that yargs declares without dashes. */
const DECLARED_FLAG_RE = /\.\s*(?:option|boolean|string|number|count|array)\s*\(\s*["'`]([a-z][\w-]{2,32})["'`]/g;
/** An object that declares flags by its keys, for `parseArgs` or yargs. */
const FLAG_OBJECT_RE = /\bparseArgs\s*\(\s*\{(?:[^{}]|\{\s*\})*?\b(options)\b\s*(:?)|\byargs\b[^;]*?\.\s*options\s*\(/g;

/** The flags a parser declares without dashes. Null when some of them are declared where this file does not show. */
function declaredFlags(text) {
    if (!/\b(?:parseArgs|yargs)\b/.test(text))
        return [...text.matchAll(/\.\s*option\s*\(\s*["'`]([a-z][\w-]{2,32})["'`]/g)].map((m) => m[1]);
    const code = stripCommentsPreserveLines(text, "js"),
        flags = [...code.matchAll(DECLARED_FLAG_RE)].map((m) => m[1]);
    for (const m of code.matchAll(FLAG_OBJECT_RE)) {
        const rest = code.slice(m.index + m[0].length).trimStart(),
            name = m[1] && !m[2] ? "options" : /^([\w$]+)\s*[,})]/.exec(rest)?.[1];
        const start = name
            ? new RegExp(`\\b(?:const|let|var)\\s+${escapeRegExp(name)}\\s*=\\s*(?=\\{)`).exec(code)
            : null;
        const object = start ? code.slice(start.index + start[0].length) : rest,
            close = findBalancedClose(object, 0, "{", "}");
        if (close < 0) return null;
        for (const entry of splitTopLevel(object.slice(1, close))) {
            const key = /^["']?([a-z][\w-]{2,32})["']?\s*(?::|$)/.exec(entry)?.[1];
            if (key) flags.push(key);
            else if (entry.startsWith("...")) return null;
        }
    }
    return flags;
}

const dashed = (flag) => flag.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

export function extractRemovedCliFlags(beforeText, afterText) {
    if (!beforeText || !afterText || beforeText === afterText) return [];
    const written = (text) => [...text.matchAll(CLI_FLAG_TOKEN_RE)].map((m) => m[1]),
        declared = declaredFlags(afterText);
    const after = new Set([...written(afterText), ...(declared ?? [])].map(dashed));
    // yargs takes `dryRun` as `--dry-run` too.
    const before = new Set([
        ...written(beforeText),
        ...((declared && declaredFlags(beforeText)) || []).flatMap((flag) => [flag, dashed(flag)]),
    ]);
    return [...before].filter((flag) => !after.has(dashed(flag))).map((flag) => `--${flag}`);
}

export function readOracleFile(rootDir, rel) {
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const safe = resolveSafeRepoFile(absRoot, realRoot, rel, { maxBytes: MAX_FILE_BYTES });
    if (!safe) return null;
    try {
        return readFileSync(safe.realFile, "utf8");
    } catch {
        return null;
    }
}

const CMD_ARTIFACT_PATH_RE =
    /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|\.github\/workflows\/[^/]+\.ya?ml|package\.json|Makefile|Justfile|(?:docker-)?compose(?:\.[^/]+)?\.ya?ml)$|(?:^|\/)(?:k8s|deploy|infra|helm|charts|docker|manifests|cron|jobs)\/.*\.ya?ml$|\.sh$/i;
const PURE_RUNNER_ARTIFACT_PATH_RE =
    /(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|Dockerfile(?:\.[^/]+)?|Makefile|Justfile|package(?:-lock)?\.json)$|\.sh$/i;
const SCHEMA_ARTIFACT_PATH_RE = /\.(?:sql|prisma|graphql|gql|proto)$/i;
const CONTRACT_FIELD_ARTIFACT_RE = /\.(?:ya?ml|json|proto|graphql|gql|sql|prisma)$/i;
const LOCALE_ARTIFACT_PATH_RE = /(?:^|\/)(?:locales?|i18n|translations?|messages|lang)\/.*\.json$/i;
const MIGRATION_SQL_PATH_RE = /(?:^|\/)migrations\/[^/]+\.sql$/i;
const ENV_KEY_TOKEN_RE = /^[A-Z][A-Z0-9_]{2,}$/;
const SCHEMA_BEARING_YAML_RE = /\b(?:openapi|swagger|asyncapi|properties|schemas|components)\s*:/;
const CONFIG_VALUES_YAML_RE = /(?:^|\/)(?:values(?:[-_.][^/]*)?|config(?:map)?(?:[-_.][^/]*)?)\.ya?ml$/i;

function codeReferencesEnvKey(codeText, key) {
    const esc = escapeRegExp(key);
    return new RegExp(
        `\\b(?:process\\.env\\.|import\\.meta\\.env\\.|env\\?\\.)${esc}\\b|\\b(?:process\\.env|os\\.environ(?:\\.get)?|os\\.getenv|os\\.Getenv|env::var)\\s*[\\[(]\\s*["']${esc}["']`,
    ).test(codeText);
}

function migrationDirHasColumn(rootDir, artifactPath, col, sqlCache = null) {
    if (!MIGRATION_SQL_PATH_RE.test(artifactPath)) return false;
    const relDir = posix.dirname(artifactPath.replace(/\\/g, "/"));
    const absDir = resolve(rootDir, relDir);
    if (!isWithinRoot(absDir, rootDir)) return false;
    const colRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(col)}(?![A-Za-z0-9_$])`);
    try {
        const entries =
            sqlCache?.get(relDir)?.entries ??
            readdirSync(absDir)
                .filter((f) => /\.sql$/i.test(f))
                .sort();
        const texts = sqlCache?.get(relDir)?.texts ?? new Map();
        if (sqlCache && !sqlCache.has(relDir)) sqlCache.set(relDir, { entries, texts });
        for (const f of entries) {
            let text = texts.get(f);
            if (text === undefined) {
                text = readOracleFile(rootDir, posix.join(relDir, f));
                texts.set(f, text);
            }
            if (text && colRe.test(text)) return true;
        }
    } catch {
        /* non-fatal */
    }
    return false;
}

const definesSubcommands = (text) =>
    /\badd_subparsers\s*\(|@\w+\.group\b/.test(text) || text.match(/\.command\s*\(/g)?.length > 1;

function collectMissingRequiredAdditions(check, codeText, artText, afterSnap) {
    const { requiredAdditions, artifactPath } = check;
    const missing = [];
    const isCmdArtifact = CMD_ARTIFACT_PATH_RE.test(artifactPath);
    const isPureRunnerArtifact = PURE_RUNNER_ARTIFACT_PATH_RE.test(artifactPath);
    // Other YAML says how to run things, not which fields a request has.
    const isFieldlessYaml =
        /\.ya?ml$/i.test(artifactPath) &&
        !CONFIG_VALUES_YAML_RE.test(artifactPath) &&
        !SCHEMA_BEARING_YAML_RE.test(artText);
    const isLocaleJson = LOCALE_ARTIFACT_PATH_RE.test(artifactPath);
    const isContractFieldArtifact =
        CONTRACT_FIELD_ARTIFACT_RE.test(artifactPath) && !isPureRunnerArtifact && !isFieldlessYaml;
    const hasI18nInCode = /\b(?:i18n\.t|\$?t|translate|formatMessage)\s*\(/.test(codeText);
    let runs = null;
    for (const req of requiredAdditions) {
        if (!req || !codeText.includes(req)) continue;
        if (req.startsWith("--")) {
            if (!afterSnap.requiredCliFlags.has(req)) continue;
            // The flag may belong to a subcommand that the artifact does not run.
            if (!isCmdArtifact || definesSubcommands(codeText)) continue;
            runs ??= programRuns(check, linesWithoutComments(artifactPath, artText));
            if (runs.some((args) => lacksFlag(args, req))) missing.push({ ref: req, text: `lacks ${req}` });
            continue;
        }
        if (ENV_KEY_TOKEN_RE.test(req) && isCmdArtifact && (req.includes("_") || codeReferencesEnvKey(codeText, req))) {
            if (!/\b(?:env|environment|ENV|ARG)\b/.test(artText)) continue;
            const envRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(req)}(?![A-Za-z0-9_$])`);
            if (!envRe.test(artText)) missing.push({ ref: req, text: `lacks ${req}` });
            continue;
        }
        if (isLocaleJson) {
            if (!hasI18nInCode) continue;
            if (!artText.includes(`{${req}}`) && !artText.includes(`{{${req}}}`) && !artText.includes(`%{${req}}`)) {
                missing.push({ ref: req, text: `lacks ${req}` });
            }
            continue;
        }
        if (!isContractFieldArtifact) continue;
        const tokRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(req)}(?![A-Za-z0-9_$])`);
        if (!tokRe.test(artText)) missing.push({ ref: req, text: `lacks ${req}` });
    }
    return missing;
}

function collectMissingSchemaCols(requiredSchemaCols, rootDir, codeText, artText, artifactPath, sqlCache = null) {
    if (!Array.isArray(requiredSchemaCols) || !requiredSchemaCols.length || !SCHEMA_ARTIFACT_PATH_RE.test(artifactPath))
        return [];
    const missing = [];
    for (const col of requiredSchemaCols) {
        if (!col || !codeText.includes(col)) continue;
        const colRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(col)}(?![A-Za-z0-9_$])`);
        if (colRe.test(artText)) continue;
        if (migrationDirHasColumn(rootDir, artifactPath, col, sqlCache)) continue;
        missing.push({ ref: col, text: `lacks ${col}` });
    }
    return missing;
}

/** Checks a linked file on disk against what an edit removed or newly requires. Null means it could not be verified. */
export function recheckRuntimeArtifactDrift(rootDir, check) {
    const {
        file,
        artifactPath,
        tokens = [],
        requiredAdditions = [],
        requiredSchemaCols = [],
        removedRoutes = [],
        removedMethods = [],
        renamedEnvKeys = [],
        mountPrefixes = [],
        via = null,
        editedFiles = [],
    } = check ?? {};
    const checksUse = tokens.length || renamedEnvKeys.length || removedRoutes.length || removedMethods.length;
    if (!file || !artifactPath || !(checksUse || requiredAdditions.length || requiredSchemaCols.length)) return [];
    const codeText = readOracleFile(rootDir, file);
    const artText = readOracleFile(rootDir, artifactPath);
    if (codeText === null || artText === null) return null;
    const stale = [];
    if (checksUse) {
        const imported = readImportedFiles(rootDir, file, codeText);
        const edited = editedFiles.filter((f) => f !== file && f !== artifactPath && !isTestPath(f) && isCode(f));
        const readSources = () =>
            [
                codeText,
                ...imported.texts.map((f) => f.content),
                ...edited.map((f) => readOracleFile(rootDir, f) ?? ""),
            ].map((text) => linesWithoutComments(file, text).join("\n"));
        let sources = null;
        const uses = findRemovedUses({
            rootDir,
            file,
            via,
            artifactPath,
            artText,
            tokens,
            renamedEnvKeys,
            removedRoutes,
            removedMethods,
            mountPrefixes,
            sources: () => (sources ??= readSources()),
        });
        // The file may be mid-split. Wait until everything it imports exists.
        if (uses.length && imported.missing) return null;
        stale.push(...uses);
    }
    if (requiredAdditions.length) {
        const afterSnap = extractCodeContractSnapshot(codeText, file, { rootDir });
        stale.push(
            ...collectMissingRequiredAdditions(
                { rootDir, file, via, artifactPath, requiredAdditions },
                codeText,
                artText,
                afterSnap,
            ),
        );
    }
    stale.push(...collectMissingSchemaCols(requiredSchemaCols, rootDir, codeText, artText, artifactPath, new Map()));
    return stale;
}
