/**
 * Finds where a linked file still uses a flag, env var, name, or route that an edit removed.
 * Reports a use only when it clearly refers to the edited program and nothing shows that it still works.
 */
import { posix } from "node:path";
import { calledRoutes } from "../../graph/artifact-code-links.js";
import { mentionsIn, ROUTE_CALL_RE } from "../../graph/code-mentions.js";
import {
    buildConstantIndex,
    extractGatewayRoutes,
    matchRouteDefsOnLine,
    normalizeRouteParams,
    normalizeRoutePath,
} from "../../graph/contract-facts.js";
import { escapeRegExp } from "../../util/spans.js";
import { findBalancedClose } from "../../util/code-text.js";
import { isCode, isDoc, linesWithoutComments, passesFlag, programRuns } from "./commands.js";

const OPENAPI_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
/** Stands for `${...}` in a written path. */
const HOLE = "\0";
const LOCAL_ORIGIN = "https?://(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)(?::\\d+)?";

const wordRe = (word) => new RegExp(`(?<![A-Za-z0-9_$-])${escapeRegExp(word)}(?![A-Za-z0-9_$-])`);
const lineOf = (lines, re) => lines.findIndex((line) => re.test(line)) + 1 || null;

/**
 * Where a parser declares a flag without dashes, as `dry-run`, `dry_run`, or `dryRun`. A plain variable of that name
 * declares nothing.
 */
function bareFlagRe(flag, inParser) {
    const words = flag
        .slice(2)
        .replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
        .split("-");
    const camel = words.map((word, i) => (i ? word.charAt(0).toUpperCase() + word.slice(1) : word)).join("");
    const name = `(?:${words.join("[-_]")}|${camel})`;
    const quoted = `["'\`]${name}["'\`=]`,
        member = `\\.${name}(?![\\w$-])`,
        typed = `(?<![\\w$-])${name}\\s*:[ \\t]*[^\\s=]`;
    const defaulted = `[(,]\\s*${name}\\s*=(?!=)`,
        destructured = `\\{[^{}]*(?<![\\w$-])${name}(?![\\w$-])[^{}]*\\}\\s*=(?!=)`;
    return new RegExp(
        [quoted, member, typed, defaulted, destructured, ...(inParser ? [`[{,]\\s*${name}\\s*(?=[,}])`] : [])].join(
            "|",
        ),
    );
}

const SPAWN_CALL_RE = /\b(?:spawn\w*|exec(?:File|Sync|a|v)\w*|fork|subprocess\.\w+)\s*(?=\()/g;

/** Whether a program hands its own arguments to another one, which may take any flag. */
function forwardsArguments(text) {
    const functions = new Set([...text.matchAll(/^\s*(?:function\s+)?([\w-]+)\s*\(\)/gm)].map((m) => m[1]));
    const commands = [...text.matchAll(/^\s*(?:exec\s+)?([\w./-]+)\s[^=\n]*"\$@"/gm)].map((m) => m[1]);
    if (commands.some((command) => !functions.has(command) && !/^(?:for|set|while|echo|printf)$/.test(command)))
        return true;
    if (!/\bargv\b/.test(text)) return false;
    const names = [...text.matchAll(/([\w$]+)\s*=[^;\n=]*\b(?:process|sys)\.argv/g)].map((m) => escapeRegExp(m[1]));
    const passed = new RegExp(`(?<![\\w$]|[\\w$]\\.)(?:${["(?:process|sys)\\.argv", ...names].join("|")})(?![\\w$])`);
    return [...text.matchAll(SPAWN_CALL_RE)].some((m) => {
        const open = m.index + m[0].length,
            close = findBalancedClose(text, open);
        return close > open && passed.test(text.slice(open, close));
    });
}

/**
 * The line that gives an env var a value. In YAML, a line that belongs to another service or step than the program does
 * not count.
 */
function findEnvSetting(check, lines, key) {
    const set = new RegExp(
        `(?:^|[^\\w$.-])${key}["']?\\s*(?:[?+:]?=|:(?!\\w))|\\b(?:ENV|ARG|export)\\s+${key}\\b|^\\s*-\\s*["']?${key}["']?\\s*$|\\bname:\\s*["']?${key}["']?\\s*$|-e\\s+${key}\\b`,
    );
    const found = lines.flatMap((line, i) => (set.test(line) ? [i] : []));
    if (!found.length || !/\.ya?ml$/i.test(check.artifactPath)) return found.length ? found[0] + 1 : null;
    const runLines = programRuns(check, lines).map((run) => run.at);
    const reaches = (i, seen = new Set()) => {
        // What a step writes to GITHUB_ENV is set for every later step.
        if (/\bGITHUB_ENV\b/.test(lines[i])) return runLines.some((line) => line > i + 1);
        const [from, to] = yamlOwner(lines, i);
        if (runLines.some((line) => line > from && line <= to)) return true;
        const anchors = lines
            .slice(from, i + 1)
            .flatMap((line) => /:\s*&([\w-]+)/.exec(line)?.[1] ?? [])
            .filter((name) => !seen.has(name));
        return anchors.some((name) => {
            const alias = new RegExp(`\\*${name}(?![\\w-])`);
            return lines.some((line, at) => alias.test(line) && reaches(at, seen.add(name)));
        });
    };
    const own = runLines.length ? found.find((i) => reaches(i)) : found[0];
    return own === undefined ? null : own + 1;
}

/** The service, job or step that a line of an `env` block belongs to, as a range of lines. */
function yamlOwner(lines, at) {
    const indentOf = (i) => (lines[i].trim() ? lines[i].search(/\S/) : Infinity),
        column = (i) => (lines[i].trim() ? lines[i].search(/[^\s-]/) : Infinity);
    let from = at;
    while (from > 0 && column(from) >= column(at)) from--;
    // `from` is now the `env:` line. Its owner is everything in the same mapping.
    const own = column(from);
    let to = at + 1;
    while (to < lines.length && indentOf(to) >= own) to++;
    while (from > 0 && indentOf(from) >= own && column(from - 1) >= own) from--;
    return [from, to];
}

/** Whether `ref`, the part of `ref:name` or `ref.name` before the name, is the path or module name of `file`. */
function refersToFile(ref, file, artifactPath) {
    const ext = posix.extname(file),
        target = file.slice(0, -ext.length || undefined);
    const bare = ref.replace(/^(?:\.\.?\/)+/, "").replace(new RegExp(`${escapeRegExp(ext)}$`), "");
    const path = bare.includes("/") ? bare : bare.replaceAll(".", "/");
    return (
        path === target ||
        posix.join(posix.dirname(artifactPath), path) === target ||
        (path.includes("/") && target.endsWith(`/${path}`))
    );
}

/** The line of a setting or command that names a definition with its file, as in `uvicorn app.main:application`. */
function findNameUse({ file, artifactPath }, lines, name) {
    const re = new RegExp(`([\\w./-]+)[:.#]${escapeRegExp(name)}(?![\\w$-])`, "g");
    return (
        lines.findIndex(
            (line) => line.includes(name) && [...line.matchAll(re)].some((m) => refersToFile(m[1], file, artifactPath)),
        ) + 1 || null
    );
}

/** Methods an OpenAPI file declares for a path, each with its line. */
function openApiOperations(lines, wanted) {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const path = /^(\s*)["']?(\/[^"'\s]*?)["']?\s*:/.exec(lines[i]);
        if (!path || normalizeRoutePath(path[2]) !== wanted) continue;
        let childIndent = null;
        for (let j = i + 1; j < lines.length; j++) {
            const child = /^(\s*)["']?([\w$-]+)["']?\s*:/.exec(lines[j]);
            if (!child) continue;
            if (child[1].length <= path[1].length) break;
            childIndent ??= child[1].length;
            if (child[1].length === childIndent && OPENAPI_METHODS.has(child[2].toLowerCase()))
                out.push({ method: child[2].toUpperCase(), line: j + 1 });
        }
    }
    return out;
}

/** HTTP calls to a route on this project's own server, whose method is written out, so it is certain. */
function certainCalls(artifactPath, lines, route) {
    const local = new RegExp(`^${LOCAL_ORIGIN}$`),
        { calls, ...said } = mentionsIn(artifactPath, lines.join("\n")) ?? {};
    const consts = buildConstantIndex([{ relPath: artifactPath, ...said }]).constsByFile.get(artifactPath);
    return calledRoutes(artifactPath, calls, consts).filter(({ method, line, origin, route: called }) => {
        if (called !== route || !method || (origin && !local.test(origin))) return false;
        const source = lines[line - 1];
        // A fetch with an options argument may set its method from a variable.
        return !(
            /\bfetch(?:er)?\s*\(/.test(source) &&
            method === "GET" &&
            !/\bfetch(?:er)?\s*\(\s*(?:["'`][^"'`]*["'`]|\w+)\s*\)/.test(source) &&
            !/method\s*:\s*["'`]GET/i.test(source)
        );
    });
}

function findRouteUse(artifactPath, lines, route, method = null) {
    if (/\.conf$/i.test(artifactPath))
        return method ? null : (extractGatewayRoutes(lines.join("\n")).find((r) => r.norm === route)?.line ?? null);
    if (method) {
        if (isCode(artifactPath))
            return certainCalls(artifactPath, lines, route).find((call) => call.method === method)?.line ?? null;
        if (!isDoc(artifactPath))
            return openApiOperations(lines, route).find((op) => op.method === method)?.line ?? null;
    }
    const path = route
        .split("/")
        .map((seg) => (seg === ":param" ? "[^/\\s\"'`]+" : escapeRegExp(seg)))
        .join("/");
    // A path after other text can be a module or part of a URL on another server.
    const start = method ? `\\b${method}\\s+[\`"']?` : `(?:(?<![\\w/.@~-])|${LOCAL_ORIGIN})`;
    return lineOf(lines, new RegExp(`${start}${path}(?![A-Za-z0-9_/-])`));
}

const segmentsOf = (path) => normalizeRouteParams(path.split(/[?#]/)[0]).split("/").filter(Boolean);

/** The paths written in server code, as segments. With a method, leaves out routes that only answer other methods. */
function writtenPaths(text, method) {
    const paths = [];
    for (const line of text.replace(ROUTE_CALL_RE, "").split("\n")) {
        if (!line.includes("/")) continue;
        const others = method
            ? matchRouteDefsOnLine(line).filter(
                  ({ methods }) => methods.length && !methods.includes(method) && !methods.includes("ALL"),
              )
            : [];
        for (const m of line.matchAll(/(?<=["'`}])\/[^"'`\n]*(?=["'`])/g)) {
            if (others.some(({ index, endIndex }) => m.index >= index && m.index < endIndex)) continue;
            // A wildcard is often middleware or a "not found" page, so it does not show that a route is served.
            if (m[0].includes("*")) continue;
            const path = segmentsOf(m[0].replace(/\$\{[^}]*\}/g, HOLE));
            if (path.some((segment) => segment !== HOLE)) paths.push(path);
        }
    }
    return paths;
}

/** Whether a route can be put together from written paths, such as a prefix and the rest. */
function composes(route, paths) {
    return (
        !route.length ||
        paths.some(
            (path) =>
                path.length <= route.length &&
                path.every((segment, i) => segment === route[i] || segment.includes(HOLE)) &&
                composes(route.slice(path.length), paths),
        )
    );
}

/**
 * `sources` returns the texts, without comments, of the edited file, its imports, and the other files edited in this
 * turn, and is only called when the linked file mentions what was removed.
 * What was removed from one place may live on in any of them.
 */
export function findRemovedUses(check) {
    const { artifactPath, artText, sources, tokens, renamedEnvKeys, removedRoutes, removedMethods, mountPrefixes } =
        check;
    const lines = linesWithoutComments(artifactPath, artText);
    const written = (re) => sources().some((text) => re.test(text));
    const found = [];
    const add = (ref, line, text) => {
        if (line) found.push({ ref, line, text });
    };

    let runs = null;
    for (const token of tokens) {
        if (!token || !lines.some((line) => line.includes(token)) || written(wordRe(token))) continue;
        if (!token.startsWith("--")) {
            if (!isDoc(artifactPath) && !isCode(artifactPath))
                add(token, findNameUse(check, lines, token), `still uses ${token}`);
            continue;
        }
        const isDeclared = (flag) => written(bareFlagRe(flag, /\b(?:parseArgs|yargs)\b/.test(sources()[0])));
        // Some parsers take `--no-cache` for a boolean `cache`.
        const positive = token.startsWith("--no-") ? `--${token.slice(5)}` : null;
        if (
            isDeclared(token) ||
            (positive && (written(wordRe(positive)) || isDeclared(positive))) ||
            forwardsArguments(sources()[0])
        )
            continue;
        runs ??= programRuns(check, lines);
        add(token, runs.map((args) => passesFlag(args, token)).find(Boolean)?.line, `still uses ${token}`);
    }

    for (const rename of isDoc(artifactPath) ? [] : renamedEnvKeys) {
        const [key, newKey] = rename.split(" ");
        // An image such as postgres reads variables that start with its own name.
        const image = new RegExp(`\\bimage:\\s*["']?(?:\\S*/)?${key.split("_")[0]}`, "i");
        if (!artText.includes(key) || wordRe(newKey).test(artText) || image.test(artText) || written(wordRe(key)))
            continue;
        add(key, findEnvSetting(check, lines, key), `sets ${key}, not ${newKey}`);
    }

    const serves = (route, method) =>
        composes(segmentsOf(route), [
            ...mountPrefixes.map(segmentsOf).filter((path) => path.length),
            ...sources().flatMap((text) => writtenPaths(text, method)),
        ]);
    for (const route of removedRoutes) {
        const line = findRouteUse(artifactPath, lines, route);
        if (line && !serves(route)) add(route, line, `still uses ${route}`);
    }
    for (const operation of removedMethods) {
        const [method, route] = operation.split(" ");
        const line = findRouteUse(artifactPath, lines, route, method);
        if (line && serves(route) && !serves(route, method)) add(operation, line, `still uses ${operation}`);
    }
    return found;
}
