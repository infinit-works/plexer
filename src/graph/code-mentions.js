/**
 * What the text of a code file says about things outside of the code: files, routes, events, settings, tables, and
 * texts. This reads one file by itself, so it runs once for each version of a file. Where all of it leads is up to
 * `artifact-code-links.js`.
 */
import { CODE_ENV_EXPR_RE, constantsIn, matchRouteDefsOnLine, normalizeHttpMethod } from "./contract-facts.js";
import { hasExternalSchemeOrPlaceholder, KNOWN_FILE_EXT_RE } from "./artifact-shared.js";

const JS_TS_WEB_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const CONST_PATH_RE =
    /^\s*(?:(?:export\s+)?(?:const|let|var)|local)?\s*([A-Z_][A-Z0-9_]{2,}|[a-zA-Z_][\w]*(?:File|Path|Out|Target|Template|Dir))\s*(?::[^=]+)?=\s*["']([^"'\n]{2,180})["']/;

/** A file without any of these names no other file. */
const NAMES_FILES = [
    "open(",
    "File",
    "include_str!",
    "include_bytes!",
    "include!(",
    "go:embed",
    "@within",
    "@see",
    "@link",
    "](",
    "Bun.file",
    "Bun.write",
    "readFile",
    "writeFile",
    "readdir",
    "ReadFile",
    "ReadDir",
    "os.Open",
    "fs::read",
    "fs::write",
    "Path(",
    "os.listdir",
    "file_get_contents",
    "file_put_contents",
    "fopen(",
    "scandir(",
    "IO.read",
    "Dir.glob",
    "import.meta.glob",
    "require.context",
    "import.meta.url",
    "path.join(",
    "path.resolve(",
    "filepath.Join(",
];

const RUST_INCLUDE_STD_RE = /\binclude(?:_str|_bytes)?!\s*\(\s*"([^"\n]+)"\s*\)/g;
const RUST_INCLUDE_RAW_RE = /\binclude(?:_str|_bytes)?!\s*\(\s*r(#*)"([^"\n]+)"\1\s*\)/g;
const GO_EMBED_LINE_RE = /^\s*\/\/go:embed\s+(.+)$/;
const DYN_LOADER_RE = /\b(import\.meta\.glob|require\.context)\s*\(\s*["']([^"'\n]+)["']/g;
const IMPORT_META_URL_RE = /\bnew\s+URL\s*\(\s*["'](\.\.?\/[^"'\n]+)["']\s*,\s*import\.meta\.url\s*\)/g;
const MULTI_ARG_PATH_JOIN_RE =
    /\b(?:(?:os\.)?path\.(?:join|resolve)|filepath\.Join|join|resolve)\s*\(([^()\n]{4,200})\)/g;
const PATH_JOIN_BASE_IDENT_RE =
    /^(?:__dirname|__filename|import\.meta\.dirname|process\.cwd\(\)|root|repoRoot|baseDir|pkgRoot|workDir|cwd|dir|base|absRoot|outDir|ctxDir|BASE_DIR|ROOT_DIR|PROJECT_ROOT|REPO_ROOT)$/;
const IO_CALL_RE =
    /\b(?:(?:fs\.)?(?:promises\.)?(?:readFileSync|writeFileSync|appendFileSync|copyFileSync|readFile|writeFile|createReadStream|createWriteStream|readdirSync|readdir|existsSync|chmodSync|symlinkSync)|Bun\.file|Bun\.write|os\.(?:ReadFile|Open|WriteFile|ReadDir)|ioutil\.ReadFile|(?:std::)?fs::(?:read_to_string|read_dir|read|write)|File\.(?:read|open|write)|IO\.read|file_get_contents|file_put_contents|fopen|scandir|os\.listdir|open|Path)\s*\(\s*(?:(?:path\.)?(?:join|resolve)\s*\(\s*(?:__dirname|import\.meta\.dirname|root|repoRoot|baseDir|pkgRoot)\s*,\s*)?(?:["']([^"'\n]+)["']|([A-Za-z_][A-Za-z0-9_]*))/g;
const IO_CALL_QUICK_RE =
    /\b(?:readFileSync|writeFileSync|appendFileSync|copyFileSync|readFile|writeFile|createReadStream|createWriteStream|readdirSync|readdir|existsSync|chmodSync|symlinkSync|Bun\.file|Bun\.write|ReadFile|Open|WriteFile|ReadDir|read_to_string|read_dir|read|write|file_get_contents|file_put_contents|fopen|scandir|listdir|open|Path)\s*\(/;
const DIR_CALL_RE = /\b(?:readdirSync|readdir|ReadDir|read_dir|listdir|scandir)\b/;
const PATH_PARENT_RE = /\bPath\s*\([^)]*\)(?:\.parent)*\s*\/\s*["']([^"'\n]+)["']/g;
const DIR_GLOB_RE = /\bDir\.glob\s*\(\s*["']([^"'\n]+)["']/g;
const GLOB_CHAR_RE = /[*?[\]]/;
const DOC_AT_TAG_RE = /@(?:within|see)\s+(?:\{@link\s+)?([^\s}\]]+)/g;
const DOC_LINK_TAG_RE = /\{@link\s+([^\s}|]+)\}/g;
const DOC_MD_LINK_RE = /\[[^\]\n]+\]\(([^)\s]+)\)/g;

const CODE_ENV_VAR_RE =
    /\b(?:process\.env\.([A-Z][A-Z0-9_]{3,})|import\.meta\.env\.([A-Z][A-Z0-9_]{3,})|env\?\.([A-Z][A-Z0-9_]{3,})|process\.env\[["']([A-Z][A-Z0-9_]{3,})["']\]|os\.environ(?:\.get)?\s*[\[(]\s*["']([A-Z][A-Z0-9_]{3,})["']|os\.(?:getenv|Getenv|LookupEnv)\s*\(\s*["']([A-Z][A-Z0-9_]{3,})["']|env::var\s*\(\s*["']([A-Z][A-Z0-9_]{3,})["'])/g;
export const GENERIC_ENV_VARS = new Set([
    "NODE_ENV",
    "PATH",
    "HOME",
    "USER",
    "PORT",
    "HOST",
    "DEBUG",
    "TMPDIR",
    "SHELL",
    "TERM",
    "LANG",
    "LOG_LEVEL",
    "API_KEY",
    "DATABASE_URL",
    "SECRET_KEY",
    "PUBLIC_URL",
    "BASE_URL",
    "AUTH_TOKEN",
    "ACCESS_TOKEN",
    "GITHUB_TOKEN",
    "GITHUB_ACTIONS",
    "GITHUB_WORKSPACE",
    "GITHUB_SHA",
    "GITHUB_REF",
    "CI_COMMIT_SHA",
    "PYTHONUNBUFFERED",
    "PYTHONPATH",
    "GOPATH",
    "CARGO_HOME",
    "RUST_LOG",
    "NO_COLOR",
    "FORCE_COLOR",
    "TERM_PROGRAM",
    "EDITOR",
    "VISUAL",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
]);
const GENERIC_CLI_FLAGS = new Set([
    "--help",
    "--version",
    "--verbose",
    "--quiet",
    "--debug",
    "--silent",
    "--color",
    "--no-color",
    "--stdin",
    "--stdout",
    "--stderr",
    "--watch",
    "--dev",
    "--prod",
    "--save",
    "--save-dev",
    "--global",
    "--frozen-lockfile",
    "--no-cache",
]);
const CLI_FLAG_LITERAL_RE = /["'`](--[a-z][a-z0-9-]{2,40})(?:["'`=\s<\[])/g;
const I18N_T_CALL_RE = /(?<![A-Za-z0-9_$])(?:i18n\.t|\$?t|translate)\s*\(\s*(["'`][^"'`\n]{3,160}["'`]|[A-Za-z_]\w*)/g;
const I18N_FMT_MSG_RE = /\bformatMessage\s*\(\s*\{[^}\n]{0,120}\bid\s*:\s*["'`]([A-Za-z0-9_.-]{3,120})["'`]/g;
const JSON_SCHEMA_REF_RE = /["'`]([^"'\n]{2,160}\.schema\.json|(?:[^"'\n]*\/)?schemas?\/[A-Za-z0-9_.-]+\.json)["'`]/gi;

const camelToDataAttr = (camel) => {
    const kebab = camel ? camel.replace(/([A-Z])/g, "-$1").toLowerCase() : "";
    return kebab.length >= 2 ? `data-${kebab}` : null;
};

/** Text on a line with it, the pattern, the attribute that a match means, and the kind of the link. */
const DOM_DATA_MATCHERS = [
    ["[data-", /\[\s*(data-[a-z][a-z0-9-]*)(?:\s*[~|^$*]?=|\s*\])/gi, (s) => s.toLowerCase(), "html_data_mount"],
    [
        "Attribute",
        /\b(?:get|has|set|remove)Attribute\s*\(\s*["'](data-[a-z][a-z0-9-]*)["']/gi,
        (s) => s.toLowerCase(),
        "html_data_mount",
    ],
    ["dataset", /\bdataset\s*(?:\?\.|\.)\s*([a-zA-Z_][a-zA-Z0-9_]*)\b/g, camelToDataAttr, "html_dataset_mount"],
    [
        "dataset",
        /\bdataset\s*\[\s*["']([a-zA-Z_][a-zA-Z0-9_-]*)["']\s*\]/g,
        (s) => (s.startsWith("data-") ? s.toLowerCase() : camelToDataAttr(s)),
        "html_dataset_mount",
    ],
];
const DOM_ID_MATCHERS = [
    ["getElementById", /\bgetElementById\s*\(\s*["']([A-Za-z][A-Za-z0-9_-]{3,})["']\s*\)/g],
    ["querySelector", /\bquerySelector(?:All)?\s*\(\s*["'][^"']*#([A-Za-z][A-Za-z0-9_-]{3,})\b[^"']*["']/g],
];

export const ROUTE_CALL_RE =
    /(?:\b(fetcher|fetch|axios\.(get|post|put|patch|delete|request)|got(?:\.(get|post|put|patch|delete))?|http\.(Get|Post|NewRequest)|requests\.(get|post|put|patch|delete)|httpx\.(get|post|put|patch|delete)|client\.(get|post|put|patch|delete)|request)\s*\(\s*(?:["'`]([A-Z]+)["'`]\s*,\s*)?(["'`][^"'`\n]{4,180}["'`]|[A-Za-z_]\w*))/g;
const FETCH_METHOD_OPT_RE = /\bmethod\s*:\s*["'`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["'`]/i;
const PY_ROUTE_METHODS_RE = /\bmethods\s*=\s*[\[(]([^\]\)\n]{2,80})[\])]/;
const HAS_ROUTES =
    /(?:\/api\/|\/v\d+\/|\.route\(|HandleFunc\(|@(?:app|router|bp|blueprint)\.|(?:\.(?:get|post|put|patch|delete|del|all|handle|GET|POST|PUT|PATCH|DELETE)\s*\(\s*["'`]\/)|fetch(?:er)?\(|axios\.|got(?:\.\w+)?\(|superagent\.|ky\.|requests\.|httpx\.|http\.NewRequest\()/;

const EVENT_EMIT_RE =
    /\.(?:emit|publish|dispatch|trigger|add)\s*\(\s*(["'`][A-Za-z][A-Za-z0-9_.:/-]{2,64}["'`]|[A-Za-z_]\w*)|\bnew\s+CustomEvent\s*\(\s*["'`]([A-Za-z][A-Za-z0-9_.:/-]{2,64})["'`]|([A-Za-z_]\w*)\s*:\s*Fire(?:Server|Client|AllClients)?\s*\(/g;
const EVENT_LISTEN_RE =
    /\.(?:on|once|addEventListener|subscribe|listen|consume)\s*\(\s*(["'`][A-Za-z][A-Za-z0-9_.:/-]{2,64}["'`]|[A-Za-z_]\w*)|([A-Za-z_]\w*)\s*\.\s*(?:OnServerEvent|OnClientEvent|Event)\s*:\s*(?:Connect|Once)\s*\(/g;
const GENERIC_EVENT_NAMES = new Set([
    "click",
    "change",
    "input",
    "submit",
    "error",
    "close",
    "end",
    "data",
    "open",
    "ready",
    "exit",
    "finish",
    "drain",
    "connect",
    "disconnect",
    "message",
    "load",
    "resize",
    "scroll",
    "keydown",
    "keyup",
    "keypress",
    "mousedown",
    "mouseup",
    "mousemove",
    "focus",
    "blur",
    "sigint",
    "sigterm",
    "uncaughtexception",
    "unhandledrejection",
    "warning",
    "pipe",
    "unpipe",
    "readable",
    "pause",
    "resume",
    "listening",
    "connection",
    "request",
    "response",
]);
const GENERIC_ADD_RECEIVER_RE =
    /(?:^|[^A-Za-z0-9_$])(?:set|seen|visited|ids|keys|items|cache|map|list|tags|errors|warnings|results|out|added|removed|changed|matched|allowed|blocked|files|paths|names|nodes|edges)\s*\.add\s*\(/i;

const SQL_TABLE_DEF_RE =
    /\b(?:CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?|ALTER\s+TABLE\s+)(?:["'`[]?[A-Za-z_]\w*["'`\]]?\.)?["'`[]?([A-Za-z_][A-Za-z0-9_]{2,60})["'`\]]?|\b(?:pgTable|sqliteTable|mysqlTable)\s*\(\s*["'`]([A-Za-z_][A-Za-z0-9_]{2,60})["'`]|(?:__tablename__|this\.table|tableName)\s*[:=]\s*["'`]([A-Za-z_][A-Za-z0-9_]{2,60})["'`]|^\s*model\s+([A-Z][A-Za-z0-9_]{2,60})\s*\{/g;
const SQL_TABLE_REF_RE =
    /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:["'`[]?[A-Za-z_]\w*["'`\]]?\.)?["'`[]?([A-Za-z_][A-Za-z0-9_]{2,60})["'`\]]?(?=\s|$|[,;()])/gi;
const SQL_TABLE_REF_UPPER_RE =
    /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:["'`[]?[A-Za-z_]\w*["'`\]]?\.)?["'`[]?([A-Za-z_][A-Za-z0-9_]{2,60})["'`\]]?(?=\s|$|[,;()])/g;
const SQL_INDEX_ON_RE =
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[^;\n]*?\bON\s+(?:["'`[]?[A-Za-z_]\w*["'`\]]?\.)?["'`[]?([A-Za-z_][A-Za-z0-9_]{2,60})["'`\]]?(?=\s|$|[,;()])/gi;
const SQL_QUERY_CTX_RE =
    /["'`].*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|JOIN|CREATE\s+INDEX)\b|\b(?:exec|execute|query|prepare|cursor|sql)\b/i;
export const SQL_KEYWORD_SKIP = new Set([
    "select",
    "values",
    "where",
    "table",
    "index",
    "temp",
    "dual",
    "null",
    "true",
    "false",
    "this",
    "self",
    "only",
    "each",
    "both",
    "leading",
    "trailing",
]);
const HAS_SQL =
    /\b(?:CREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|INDEX)|ALTER\s+TABLE|pgTable|sqliteTable|mysqlTable|__tablename__|this\.table\s*=|SELECT\b[\s\S]{0,80}\bFROM\b|INSERT\s+INTO\b|UPDATE\s+[A-Za-z_]|DELETE\s+FROM\b)/i;

const isPython = (path) => /\.pyi?$/i.test(path);

/**
 * What an expression in the code is: a string, or `{ of }` with its text when that depends on constants, maybe of other
 * files. Null when nothing in the file says what it is.
 */
function written(expression, names) {
    const literal = /^(?:["']([^"'\n]+)["']|`([^`]*)`)$/.exec(expression),
        name = /^([A-Za-z_]\w*)(?:\(\))?$/.exec(expression)?.[1];
    if (literal && !literal[2]?.includes("${")) return literal[1] ?? literal[2];
    return !name || names.has(name) ? { of: expression } : null;
}

function extractMultiArgPathJoins(line, constMap) {
    const out = [];
    for (const m of line.matchAll(MULTI_ARG_PATH_JOIN_RE)) {
        const parts = m[1]
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        if (parts.length < 2 || parts.length > 5) continue;
        const segs = [];
        let valid = true;
        for (let pi = 0; pi < parts.length; pi++) {
            const tok = parts[pi];
            if (pi === 0 && PATH_JOIN_BASE_IDENT_RE.test(tok)) continue;
            const lit = /^["']([^"'\n]{1,120})["']$/.exec(tok);
            const seg = lit ? lit[1] : /^[A-Za-z_][A-Za-z0-9_]*$/.test(tok) ? constMap.get(tok) : null;
            if (!seg) {
                valid = false;
                break;
            }
            segs.push(seg);
        }
        if (!valid || segs.length < 2) continue;
        const joined = segs.join("/").replace(/\/+/g, "/");
        if (KNOWN_FILE_EXT_RE.test(joined)) out.push({ raw: joined, refKind: "code_path_join", nonCodeOnly: true });
    }
    return out;
}

/** The files that a line of code reads, writes, embeds, or loads. */
function filesOnLine(line, constMap) {
    const found = [],
        add = (raw, refKind, more) => found.push({ raw, refKind, ...more });
    if (line.includes("go:embed")) {
        for (const token of GO_EMBED_LINE_RE.exec(line)?.[1].trim().split(/\s+/) ?? []) {
            const clean = token.replace(/^all:/, "").replace(/^["']|["']$/g, "");
            if (clean) add(clean, "go_embed", { allowDir: true, isGlob: GLOB_CHAR_RE.test(clean) });
        }
    }
    if (!line.includes("(")) return found;
    if (line.includes("include")) {
        for (const m of line.matchAll(RUST_INCLUDE_STD_RE)) add(m[1], "rust_include");
        for (const m of line.matchAll(RUST_INCLUDE_RAW_RE)) add(m[2], "rust_include");
    }
    if (line.includes("import.meta.glob") || line.includes("require.context")) {
        for (const m of line.matchAll(DYN_LOADER_RE)) {
            const spec = m[2].trim(),
                isRecursive =
                    m[1] === "import.meta.glob" ? spec.includes("**") : /,\s*true\b/.test(line.slice(m.index));
            add(spec, isRecursive ? "dynamic_loader_recursive" : "dynamic_loader", {
                allowDir: true,
                isGlob: GLOB_CHAR_RE.test(spec),
            });
        }
    }
    if (line.includes("import.meta.url"))
        for (const m of line.matchAll(IMPORT_META_URL_RE)) add(m[1], "code_io", { nonCodeOnly: true });
    if (IO_CALL_QUICK_RE.test(line)) {
        for (const m of line.matchAll(IO_CALL_RE)) {
            const raw = m[1] || constMap.get(m[2]),
                allowDir = DIR_CALL_RE.test(m[0]);
            if (raw) add(raw, allowDir ? "code_dir_io" : "code_io", { allowDir });
        }
    }
    if (line.includes("Path(")) for (const m of line.matchAll(PATH_PARENT_RE)) add(m[1], "code_io");
    if (line.includes("Dir.glob"))
        for (const m of line.matchAll(DIR_GLOB_RE))
            add(m[1], "code_dir_io", { allowDir: true, isGlob: GLOB_CHAR_RE.test(m[1]) });
    if (/join\(|resolve\(|Join\(/.test(line)) found.push(...extractMultiArgPathJoins(line, constMap));
    return found.filter(({ raw, allowDir, isGlob }) => isGlob || canBePath(raw, allowDir));
}

/**
 * Whether a string can be the path of a file in the repository. A name without a folder needs an extension that is
 * known.
 */
export const canBePath = (raw, allowDir = false) =>
    !/^(?:https?:\/)?\/|\$\{|\*/.test(raw.trim()) &&
    (allowDir || raw.includes("/") || KNOWN_FILE_EXT_RE.test(raw.trim()));

/** What a comment points to: a file, a page of the documentation, or with `isSymbol` a definition. */
function pointersIn(comment) {
    const found = [],
        file = (raw) => found.push({ raw, refKind: "doc_comment" });
    const symbol = (raw) => {
        if (raw.length <= 80) found.push({ raw, refKind: "doc_comment", isSymbol: true });
    };
    for (const [, raw] of comment.matchAll(DOC_AT_TAG_RE))
        (raw.includes("/") || /\.mdx?$/i.test(raw) ? file : symbol)(raw);
    for (const [, raw] of comment.matchAll(DOC_LINK_TAG_RE)) symbol(raw);
    if (!comment.includes("](")) return found;
    for (const [, raw] of comment.matchAll(DOC_MD_LINK_RE)) {
        if (/^https?:\/\//i.test(raw)) found.push({ raw, refKind: "doc_comment_url" });
        else if (/\.mdx?(?:#|$)/i.test(raw)) file(raw);
    }
    return found;
}

/** The files and definitions that code and comments name, each with its `line`. */
export function pathsIn(path, content, lines = content.split(/\r?\n/)) {
    if (!NAMES_FILES.some((text) => content.includes(text))) return [];
    const constMap = new Map(),
        found = [],
        hasPointers = /@within|@see|@link|\]\(/.test(content);
    if (IO_CALL_QUICK_RE.test(content)) {
        for (const line of lines) {
            const [, name, value] = (line.includes("=") && CONST_PATH_RE.exec(line)) || [],
                text = value?.trim();
            if (text && (text.includes("/") || KNOWN_FILE_EXT_RE.test(text))) constMap.set(name, text);
        }
    }
    const openings = [
        ["/*", "*/"],
        ["--[[", "]]"],
        ...(path.endsWith(".py")
            ? [
                  ['"""', '"""'],
                  ["'''", "'''"],
              ]
            : []),
    ];
    let end = null; // what closes the comment that a line is in
    lines.forEach((line, i) => {
        const text = line.trim(),
            opening = end ? null : openings.find(([start]) => text.startsWith(start));
        if (!text) return;
        for (const one of filesOnLine(line, constMap)) found.push({ line: i + 1, ...one });
        if (hasPointers && (end || /^(?:\/\/|\/\*|\*|--|#|"""|''')/.test(text)))
            for (const one of pointersIn(text)) found.push({ line: i + 1, ...one });
        if (end) end = text.includes(end) ? null : end;
        else if (opening && !text.slice(opening[0].length).includes(opening[1])) [, end] = opening;
    });
    return found;
}

/** The parts of a page that code looks for, as `[line, name, kind]`: attributes such as `data-tab`, and ids. */
function anchorsIn(content, lines) {
    const found = [],
        hasIds = /getElementById|querySelector/.test(content),
        hasData = /data-|dataset|Attribute/.test(content);
    if (!hasIds && !hasData) return found;
    lines.forEach((line, i) => {
        for (const [text, pattern, attributeOf, kind] of hasData ? DOM_DATA_MATCHERS : []) {
            if (line.includes(text))
                for (const m of line.matchAll(pattern))
                    if (attributeOf(m[1])) found.push([i + 1, attributeOf(m[1]), kind]);
        }
        for (const [text, pattern] of hasIds ? DOM_ID_MATCHERS : []) {
            if (line.includes(text)) for (const m of line.matchAll(pattern)) found.push([i + 1, m[1], "html_id_mount"]);
        }
    });
    return found;
}

/** The environment variables that code reads. */
function variablesIn(content, names) {
    if (!/env|Env/.test(content)) return [];
    const isSpecific = (name) => name.includes("_") && !GENERIC_ENV_VARS.has(name);
    const found = new Set(
        [...content.matchAll(CODE_ENV_VAR_RE)].map((m) => m.slice(1).find(Boolean)).filter(isSpecific),
    );
    const computed = new Set(
        [...content.matchAll(CODE_ENV_EXPR_RE)].map((m) => m[1] || m[2]).filter((name) => written(name, names)),
    );
    return [...found, ...[...computed].map((of) => ({ of }))];
}

function extractPyRouteMethods(line) {
    const mm = PY_ROUTE_METHODS_RE.exec(line);
    if (!mm) return [];
    return [...mm[1].matchAll(/["']([A-Za-z]+)["']/g)].map((x) => normalizeHttpMethod(x[1])).filter(Boolean);
}

function scanFetchMethodInWindow(lines, startLineIdx, startCol) {
    let depth = 0,
        seenOpen = false;
    const endLine = Math.min(lines.length, startLineIdx + 7);
    for (let li = startLineIdx; li < endLine; li++) {
        const seg = li === startLineIdx ? lines[li].slice(startCol) : lines[li];
        const mm = FETCH_METHOD_OPT_RE.exec(seg);
        if (mm) return normalizeHttpMethod(mm[1]);
        for (let ci = 0; ci < seg.length; ci++) {
            const ch = seg[ci];
            if (ch === "(") {
                depth++;
                seenOpen = true;
            } else if (ch === ")" && seenOpen) {
                depth--;
                if (depth === 0) return null;
            }
        }
    }
    return null;
}

/** The methods in the lines below `.route("/users")`, such as `.get(list)`. */
function methodsBelow(lines, i) {
    const found = new Set();
    for (const line of lines.slice(i + 1, i + 5)) {
        if (!line.trim().startsWith(".")) break;
        for (const m of line.matchAll(/\.\s*(get|post|put|patch|delete|del|all|GET|POST|PUT|PATCH|DELETE)\s*\(/g))
            found.add(normalizeHttpMethod(m[1]));
    }
    return [...found];
}

/** The HTTP routes that code serves, as `[path, methods]`, and those that it calls, as `[line, address, method]`. */
function routesIn(path, content, names, lines) {
    const defs = new Map(),
        calls = [],
        isPy = isPython(path);
    if (!HAS_ROUTES.test(content)) return { defs: [], calls };
    lines.forEach((line, i) => {
        const ranges = [];
        for (const m of line.matchAll(ROUTE_CALL_RE)) {
            ranges.push([m.index, m.index + m[0].length]);
            const address = written(m[9], names),
                isFetch = m[1] === "fetch" || m[1] === "fetcher";
            if (!address || (typeof address === "string" && !address.includes("/"))) continue;
            const method =
                m.slice(2, 9).map(normalizeHttpMethod).find(Boolean) ?? scanFetchMethodInWindow(lines, i, m.index);
            calls.push([i + 1, address, method ?? (isFetch ? "GET" : null)]);
        }
        for (const def of matchRouteDefsOnLine(line, isPy)) {
            if (ranges.some(([start, end]) => def.index >= start && def.index < end)) continue;
            const methods = def.methods.length
                ? def.methods
                : isPy
                  ? extractPyRouteMethods(line)
                  : def.verb === "route"
                    ? methodsBelow(lines, i)
                    : [];
            defs.set(`${def.path} ${methods}`, [def.path, methods]);
        }
    });
    return { defs: [...defs.values()], calls };
}

export const isEventName = (name) => name?.length >= 3 && !GENERIC_EVENT_NAMES.has(name.toLowerCase());
/** Whether `add(name)` can put an event into a queue. */
export const isQueuedName = (name) => /[.:/-]/.test(name);

/** The events that code sends, as `[line, name, isAdded]`, and the names of those that it waits for. */
function eventsIn(lines, names) {
    const sent = [],
        awaited = new Map(),
        fits = (name, isAdded) => name && (name.of || (isEventName(name) && (!isAdded || isQueuedName(name))));
    lines.forEach((line, i) => {
        if (!line.includes("(")) return;
        for (const m of line.matchAll(EVENT_EMIT_RE)) {
            const name = m[1] ? written(m[1], names) : (m[2] ?? m[3]),
                isAdded = m[0].includes(".add(");
            if (
                !fits(name, isAdded) ||
                (isAdded && GENERIC_ADD_RECEIVER_RE.test(line.slice(Math.max(0, m.index - 24), m.index + m[0].length)))
            )
                continue;
            sent.push([i + 1, name, ...(isAdded && name.of ? [true] : [])]);
        }
        for (const m of line.matchAll(EVENT_LISTEN_RE)) {
            const name = m[1] ? written(m[1], names) : m[2];
            if (fits(name)) awaited.set(name.of ?? `"${name}"`, name);
        }
    });
    return { sent, awaited: [...awaited.values()] };
}

/** The database tables in SQL, in code that has some, or in a Prisma schema, as `[line, name, isDefined]`. */
export function tablesIn(path, content, lines = content.split(/\r?\n/)) {
    const isPrisma = path.endsWith(".prisma"),
        isSql = /\.(?:sql|prisma)$/i.test(path),
        found = [];
    if (!isPrisma && !HAS_SQL.test(content)) return found;
    lines.forEach((line, i) => {
        const add = (name, isDefined) => {
            if (name && !SQL_KEYWORD_SKIP.has(name.toLowerCase()))
                found.push([i + 1, name, ...(isDefined ? [true] : [])]);
        };
        if (/^\s*(?:\/\/|--|#|\/\*|\*|$)/.test(line)) return;
        for (const m of line.matchAll(SQL_TABLE_DEF_RE)) add(m[1] || m[2] || m[3] || (isPrisma && m[4]), true);
        if (/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(line)) for (const m of line.matchAll(SQL_INDEX_ON_RE)) add(m[1]);
        if (!/\b(?:SELECT|INSERT|UPDATE|DELETE|JOIN|FROM|ALTER\s+TABLE)\b/i.test(line)) return;
        for (const m of line.matchAll(isSql || SQL_QUERY_CTX_RE.test(line) ? SQL_TABLE_REF_RE : SQL_TABLE_REF_UPPER_RE))
            add(m[1]);
    });
    return found;
}

/** The flags of a command line, such as `--dry-run`. */
const flagsIn = (content) =>
    content.includes("--")
        ? [...new Set([...content.matchAll(CLI_FLAG_LITERAL_RE)].map((m) => m[1]))].filter(
              (flag) => !GENERIC_CLI_FLAGS.has(flag),
          )
        : [];

export const isTextKey = (key) => /^[A-Za-z0-9_.-]{3,120}$/.test(key) && (key.includes(".") || key.length >= 8);

/** The keys of translated texts, as `[line, key]`. */
function textsIn(content, lines, names) {
    const found = [];
    if (!/\bt\(|translate\(|formatMessage/.test(content)) return found;
    lines.forEach((line, i) => {
        const keys = [...line.matchAll(I18N_T_CALL_RE)]
            .map((m) => written(m[1], names))
            .concat([...line.matchAll(I18N_FMT_MSG_RE)].map((m) => m[1]));
        for (const key of keys) if (key && (key.of || isTextKey(key))) found.push([i + 1, key]);
    });
    return found;
}

/** The JSON schemas that code names, as `[line, path]`. */
function schemasIn(content, lines) {
    const found = [];
    if (!content.includes("schema") || !content.includes(".json")) return found;
    lines.forEach((line, i) => {
        if (!line.includes(".json")) return;
        for (const [, raw] of line.matchAll(JSON_SCHEMA_REF_RE))
            if (!hasExternalSchemeOrPlaceholder(raw)) found.push([i + 1, raw.trim()]);
    });
    return found;
}

/** All of it, without the parts that are empty. Null when there is nothing. */
export function mentionsIn(path, content) {
    const lines = content.split(/\r?\n/),
        constants = constantsIn(path, content, lines),
        names = new Set();
    for (const [name] of constants.known) names.add(name.replace("()", ""));
    for (const { name } of constants.pending) names.add(name.replace("()", ""));
    for (const [, imported] of constants.imports) for (const [, local] of imported) names.add(local);
    const routes = routesIn(path, content, names, lines),
        events = eventsIn(lines, names);
    const all = {
        ...constants,
        paths: pathsIn(path, content, lines),
        anchors: JS_TS_WEB_EXT_RE.test(path) ? anchorsIn(content, lines) : [],
        variables: variablesIn(content, names),
        routes: routes.defs,
        calls: routes.calls,
        sent: events.sent,
        awaited: events.awaited,
        tables: tablesIn(path, content, lines),
        flags: flagsIn(content),
        texts: textsIn(content, lines, names),
        schemas: schemasIn(content, lines),
    };
    const parts = Object.entries(all).filter(([, part]) => part.length);
    return parts.length ? Object.fromEntries(parts) : null;
}
