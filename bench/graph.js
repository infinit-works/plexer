/**
 * Graph suite: does a tool know who uses each definition?
 *
 * Answers come from each language's own compiler (bench/truth). Rules, fixed before any tool was scored:
 *   - A claim or answer is a pair: a definition and the file (main score) or named function (second score) that uses it.
 *     The function is found from the used line, or from the tool's own source node when it stores no line, by the same
 *     code for every tool. Naming differences therefore cannot count as misses.
 *   - Uses inside the definition's own file count only for the function score. Uses inside itself never count.
 *   - Neither right nor wrong: a file that only imports or re-exports the definition, a call through an interface or
 *     base method linked to an implementation, and a name the compiler itself could not resolve ("unchecked").
 *   - The headline covers functions and types. Module-level values are reported apart.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { bootstrapRange } from "./stats.js";
import { unpack } from "./truth/scip.js";

const IMPORT = 2,
    CALL = 1;

export function loadAnswers(name) {
    const file = new URL(`./truth/data/graph-${name}.json.gz`, import.meta.url);
    const { definitions, refs, via, elsewhere, functions, ...rest } = JSON.parse(gunzipSync(readFileSync(file)));
    return {
        ...rest,
        definitions,
        refs: unpack(refs, 4),
        via: unpack(via, 3),
        elsewhere: unpack(elsewhere, 3),
        functions: functions.map((flat) =>
            Array.from({ length: flat.length / 3 }, (_, i) => flat.slice(i * 3, i * 3 + 3)),
        ),
    };
}

/** Source text without comments and plain strings, so that only code counts as an unresolved name. */
export function codeOnly(text, lang) {
    const blank = (match) => match.replace(/[^\n]/g, " ");
    const strings = String.raw`"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'`;
    const pattern = {
        python: String.raw`"""[\s\S]*?"""|'''[\s\S]*?'''|${strings}|#.*`,
        luau: String.raw`--\[(=*)\[[\s\S]*?\]\1\]|--.*|\[(=*)\[[\s\S]*?\]\2\]|${strings}`,
        go: "`[^`]*`|" + String.raw`${strings}|//.*|/\*[\s\S]*?\*/`,
        rust: String.raw`r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\\n])'|//.*|/\*[\s\S]*?\*/`,
        typescript: String.raw`${strings}|//.*|/\*[\s\S]*?\*/`,
    }[lang];
    return text.replace(new RegExp(pattern, "g"), blank);
}

/** Innermost named function around a line, as the line of its name. 0 outside any function. */
function functionAt(functions, line) {
    let found = 0;
    for (const [start, end, name] of functions) {
        if (start > line) break;
        if (end >= line) found = name;
    }
    return found;
}

const add = (map, key, value) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
};

export function prepare(answers, root, lang) {
    const { files, names, definitions, functions } = answers;
    const fileIndex = new Map(files.map((file, i) => [file, i]));
    const byName = new Map();
    definitions.forEach(([file, name], i) => add(byName, `${file}|${names[name]}`, i));
    const uses = new Map(),
        neutral = new Set(),
        resolved = new Set();
    const selfScopes = definitions.map(([, , kind, ...lines]) => (kind === "function" ? new Set(lines) : new Set()));
    const pairs = (def, file, line, record) => {
        const scope = functionAt(functions[file], line);
        if (definitions[def][0] === file && selfScopes[def].has(scope)) return;
        if (definitions[def][0] !== file) record(`${def}|${file}`);
        if (scope) record(`${def}|${file}|${scope}`);
    };
    for (const [def, file, line, use] of answers.refs) {
        resolved.add(`${definitions[def][1]}|${file}|${line}`);
        pairs(def, file, line, (key) => {
            if (use === IMPORT) neutral.add(key);
            else uses.set(key, (uses.get(key) ?? false) || use === CALL);
        });
    }
    for (const [def, file, line] of answers.via) pairs(def, file, line, (key) => neutral.add(key));
    for (const [name, file, line] of answers.elsewhere) resolved.add(`${name}|${file}|${line}`);
    definitions.forEach(([file, name, , ...lines]) => {
        for (const line of lines) resolved.add(`${name}|${file}|${line}`);
    });

    // Names in code that the compiler left unresolved, per file and per function.
    const unchecked = new Set(),
        nameIndex = new Map(names.map((name, i) => [name, i]));
    files.forEach((file, f) => {
        codeOnly(readFileSync(join(root, file), "utf8"), lang)
            .split(/\r?\n/)
            .forEach((text, i) => {
                for (const token of text.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []) {
                    const name = nameIndex.get(token);
                    if (name === undefined || resolved.has(`${name}|${f}|${i + 1}`)) continue;
                    unchecked.add(`${name}|${f}`);
                    unchecked.add(`${name}|${f}|${functionAt(functions[f], i + 1)}`);
                }
            });
    });
    const perName = new Map();
    definitions.forEach(([, name]) => perName.set(name, (perName.get(name) ?? 0) + 1));
    return {
        ...answers,
        fileIndex,
        byName,
        uses,
        neutral,
        unchecked,
        selfScopes,
        unique: definitions.map(([, name]) => perName.get(name) === 1),
    };
}

/** The answer definition a tool's node stands for: same file, same name, name line inside the node, nearest its start. */
function matchDefinition(answers, link) {
    const file = answers.fileIndex.get(link.file);
    if (file === undefined || !link.name) return -1;
    let best = -1,
        distance = Infinity;
    for (const i of answers.byName.get(`${file}|${link.name.split(/::|[.:#]/).at(-1)}`) ?? []) {
        for (const line of answers.definitions[i].slice(3)) {
            if (line < link.start || line > (link.end ?? link.start) || line - link.start >= distance) continue;
            [best, distance] = [i, line - link.start];
        }
    }
    return best;
}

/** Share of the scored functions and types a tool has a node for. */
export function located(answers, nodes) {
    const found = new Set(nodes.map((node) => matchDefinition(answers, node)));
    const scored = answers.definitions.map((_, i) => i).filter((i) => answers.definitions[i][2] !== "value");
    return scored.filter((i) => found.has(i)).length / scored.length;
}

/** Pure import edges stay neutral and never earn usage hits, so file-level F1 measures actual usage resolution. */
const isImportLink = (link) =>
    Boolean(link.isImport) || /^imports$/i.test(link.kind ?? "") || /^imports(?::|$)/i.test(link.tier ?? "");

/** Claimed pairs with the tiers that support them. */
export function claimsOf(answers, links) {
    const claims = new Map();
    const claim = (key, tier) => {
        const tiers = claims.get(key);
        if (tiers) tiers.add(tier);
        else claims.set(key, new Set([tier]));
    };
    for (const link of links) {
        if (isImportLink(link)) continue;
        const def = matchDefinition(answers, link);
        if (def < 0) continue;
        const file = answers.fileIndex.get(link.by.file);
        if (file === undefined) continue;
        const ranges = answers.functions[file];
        // A source node stands for a function only when that function fills it. A file or class node holds many.
        const own = ranges.find(
            ([start, end, name]) =>
                name >= link.by.start && name <= link.by.end && start >= link.by.start - 3 && end >= link.by.end - 1,
        )?.[2];
        const scopes = link.sites.length
            ? link.sites.map((line) => functionAt(ranges, line))
            : [own ?? (link.by.start ? functionAt(ranges, link.by.start) : 0)];
        const sameFile = answers.definitions[def][0] === file;
        for (const scope of new Set(scopes)) {
            if (sameFile && answers.selfScopes[def].has(scope)) continue;
            if (!sameFile) claim(`${def}|${file}`, link.tier);
            if (scope) claim(`${def}|${file}|${scope}`, link.tier);
        }
    }
    return claims;
}

const ratio = (a, b) => (b ? a / b : null);
export const f1 = (p, r) => (p && r ? (2 * p * r) / (p + r) : 0);

/** Counts for one tool on one project. `accept` picks the tiers that count as claims. */
export function score(answers, claims, accept = () => true) {
    const rows = { file: new Map(), function: new Map() };
    const strata = {},
        tiers = {};
    const row = (level, def) => {
        let r = rows[level].get(def);
        if (!r) rows[level].set(def, (r = { hit: 0, all: 0, wrong: 0, unchecked: 0 }));
        return r;
    };
    const kindOf = (def) => (answers.definitions[def][2] === "value" ? "value" : "main");
    const stratum = (name, hit) => {
        const s = (strata[name] ??= { hit: 0, all: 0 });
        s.all++;
        if (hit) s.hit++;
    };
    const claimed = (key) => [...(claims.get(key) ?? [])].some(accept);
    for (const [key, call] of answers.uses) {
        const [def, , scope] = key.split("|").map(Number);
        const hit = claimed(key),
            level = scope === undefined ? "file" : "function";
        const r = row(level, def);
        r.all++;
        if (hit) r.hit++;
        if (level === "file") {
            if (kindOf(def) === "value") {
                stratum("module-level values", hit);
                continue;
            }
            stratum(call ? "calls" : "other uses", hit);
            stratum(answers.definitions[def][2] === "type" ? "types" : "functions", hit);
            stratum(answers.unique[def] ? "unique names" : "repeated names", hit);
        }
    }
    for (const [key, supported] of claims) {
        const right = answers.uses.has(key);
        const [def, file, scope] = key.split("|");
        const unchecked =
            !right &&
            answers.unchecked.has(
                [answers.definitions[def][1], file, ...(scope === undefined ? [] : [scope])].join("|"),
            );
        if (scope === undefined && kindOf(def) === "main" && (right || !answers.neutral.has(key))) {
            for (const tier of supported) {
                const t = (tiers[tier] ??= { right: 0, wrong: 0, unchecked: 0 });
                t[right ? "right" : unchecked ? "unchecked" : "wrong"]++;
            }
        }
        if (right || answers.neutral.has(key) || ![...supported].some(accept)) continue;
        row(scope === undefined ? "file" : "function", Number(def))[unchecked ? "unchecked" : "wrong"]++;
    }
    const rowsOf = (name, which = "main") =>
        [...rows[name]].filter(([def]) => which === "all" || kindOf(def) === which).map(([, r]) => r);
    const level = (name, which = "main") => summary(rowsOf(name, which));
    return {
        file: level("file", "main"),
        function: level("function", "main"),
        values: level("file", "value"),
        all: {
            file: level("file", "all"),
            function: level("function", "all"),
        },
        strata,
        tiers,
        rows: rowsOf("file", "main"),
        fnRows: rowsOf("function", "main"),
        valueRows: rowsOf("file", "value"),
        allRows: rowsOf("file", "all"),
    };
}

export function summary(rows) {
    const total = { hit: 0, all: 0, wrong: 0, unchecked: 0 };
    for (const r of rows) for (const key in total) total[key] += r[key];
    const precision = ratio(total.hit, total.hit + total.wrong),
        recall = ratio(total.hit, total.all);
    return { precision, recall, f1: f1(precision, recall), ...total };
}

/** 95% range of F1 when definitions are resampled. */
export const spread = (rows) => bootstrapRange(rows, (drawn) => summary(drawn).f1, 400);
