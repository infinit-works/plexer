/**
 * Finds the uses in other files that an edit broke: those that surely meant a definition before the edit, and mean nothing now.
 * That compares the links before and after. What is unknown afterwards, such as the member of a value from a library, is not broken.
 */
import { posix } from "node:path";
import { pushMap } from "../util/paths.js";
import { ARGUMENTS_SHIFT, USE } from "../graph/types/collect.js";
import { isCodeSourceFile } from "../graph/source-files.js";
import { WHOLE } from "../graph/types/terms.js";
import { callsAt, callsByVariable, callsOf, functionsOf, misfit, wrongUse } from "./call-fit.js";
import { checksIn, hasDemands, isExpectedToFail } from "./guards.js";
import { findUseInRunText } from "./run-text.js";
import { fileOf, lastName, moduleOf, Project, suffixOf } from "./project.js";
import { changedTypes, GONE, isTypeScript, unfitShapes } from "./shape-fit.js";

const startOf = (span) => Number(/\d+/.exec(span)?.[0]);
const typesOf = (rawEdges) => rawEdges.find(({ types }) => types)?.types;
const LUAU = /\.luau?$/, PYTHON = /\.pyi?$/, HIDDEN = "is private now";
/** A line that keeps something in a variable, as in `const run = tools.run;`. */
const KEPT = /\bconst\s+[\w$]+\s*=/;

const linesOf = (lines, span) => { const [start, end] = span.match(/\d+/g).map(Number); return lines.slice(start - 1, end).join("\n"); };

/** The text from this line up to the end of the parameters. */
function headerAt(lines, start) {
    const text = lines.slice(start - 1, start + 40).join("\n"), open = text.indexOf("(");
    let depth = 0;
    for (let i = open; i >= 0 && i < text.length; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")" && --depth === 0) return text.slice(0, text.indexOf("\n", i) + 1 || undefined);
    }
    return text;
}

/** What others can see of the definitions, exports and imports of a file, as text by name. Of the code in a function, only its checks count. */
function outline({ nodes, rawEdges }, source) {
    const shapes = new Map(), record = typesOf(rawEdges) ?? { terms: [], defs: {} }, lines = source.split("\n"), isChecking = nodes.length > 0 && hasDemands(nodes[0].path);
    const expand = (value, depth = 0) => {
        const [op, ...rest] = record.terms[value] ?? [];
        return depth > 6 ? op : [op, ...rest.map((part) => inTerm(op, part, depth))];
    };
    const inTerm = (op, part, depth) => {
        if (Array.isArray(part)) return part.map((one) => inTerm(op, one, depth));
        if (part && typeof part === "object") return Object.entries(part).map(([key, one]) => [key, inTerm(op, one, depth)]);
        return typeof part === "number" && record.terms[part] ? expand(part, depth + 1) : part;
    };
    for (const { id, kind, exported, signature, span } of nodes) {
        // The code of a class is that of its members.
        const text = kind === "class" ? signature : kind === "function" || kind === "method" ? headerAt(lines, startOf(span)) + (isChecking ? checksIn(linesOf(lines, span)) : "") : linesOf(lines, span);
        if (id.includes("#")) pushMap(shapes, suffixOf(id), [kind, exported, text]);
    }
    for (const [suffix, facts] of Object.entries(record.defs)) pushMap(shapes, suffix, inTerm("", facts, 0));
    pushMap(shapes, "", [record.imports, record.stars?.map((star) => expand(star)), rawEdges.filter(({ relation }) => relation === "reexports").map(({ line, ...edge }) => edge)]);
    return new Map([...shapes].map(([suffix, all]) => [suffix, JSON.stringify(all.map((one) => JSON.stringify(one)).sort())]));
}

/** The names of what looks different to others after an edit. "" stands for the imports and exports. */
function changedNames(old, now) {
    const [before, after] = [outline(...old), outline(...now)];
    return new Set([...before.keys(), ...after.keys()].filter((suffix) => before.get(suffix) !== after.get(suffix)));
}

/** Whether a JavaScript or TypeScript file is a module that exports nothing, like most tests. No other file can use its names. */
function isClosed(path, { nodes, rawEdges }, source) {
    const types = typesOf(rawEdges);
    return /\.[cm]?[jt]sx?$/.test(path) && Object.keys(types?.imports ?? {}).length > 0 && !types.defs[""]?.exports && !rawEdges.some(({ relation }) => relation === "reexports")
        && !nodes.some(({ id, exported }) => id !== path && exported) && !/\bdeclare\s+(?:global|module)\b/.test(source);
}

const hasErrors = ({ rawEdges }) => Boolean(typesOf(rawEdges)?.hasErrors);

const UNKNOWN = Object.freeze({});
const isNothing = (value) => value === null || Boolean(value.isOutside && !value.isField && !value.from && !value.args && !value.isResult);

/** Whether a file can't use a definition that is not exported, for languages without a word such as `private`. */
const HIDES = {
    typescript: (_path, _node, isNamed) => isNamed, tsx: (_path, _node, isNamed) => isNamed,
    rust: (path, node) => !path.startsWith(moduleOf(node.path)), elixir: () => true,
};

/** `isNamed` says that the file asks another file for the name, as with an import. */
function isHidden(file, node, isNamed) {
    return node.path !== file.path && (/^[^("'=]*\b(?:file)?private\b/.test(node.signature) || (!node.exported && Boolean(HIDES[file.lang]?.(file.path, node, isNamed))));
}

/** Whether a parent from outside can have this member as well. In some languages, a method says so, and a field never does in Rust. */
function canInherit({ evaluator }, { lang, language }, node) {
    if (language.replacesByName) return Boolean(node) && evaluator.facts(node).replaces === "interface";
    return !/^(?:c_sharp|kotlin)$/.test(lang) || !node || /\boverride\b/.test(node.signature);
}

/** In TypeScript, a class does not get what an interface asks for. */
const isOnlyAskedFor = (file, holder, value) => /^t/.test(file.lang) && holder.kind === "class" && value.owner?.node.kind === "interface";

/** Whether a file lists a name in its exports, as in `exports.save = store`. */
const lists = ({ repository }, node, name) => node?.kind === "file" && Object.hasOwn(repository.file(node.path)?.defs[""]?.exports ?? {}, name);

/** The state of a name with this value. The `holder` is what has the name, if known: a class, or the file that was asked. With `isListed`, that offers it by this name. */
function stateWith(value, isMissing, file, name, holder = null, isListed = false) {
    if (isMissing) return { missing: name, holder };
    const node = value?.isInstance ? null : value?.node, isNamed = holder ? holder.kind === "file" : true;
    return { isFound: true, node: value?.node, hidden: node && !isListed && isHidden(file, node, isNamed) ? node.name : null };
}

/**
 * Whether what a term names is there: `{ isFound }`, with `hidden` for something that this file can't use, or `{ missing, holder }` with the
 * name that is not there. That is only known when everything else about the place is.
 */
function stateOf(linker, file, term) {
    const { evaluator, repository } = linker, [op, a, b] = file.terms[term];
    if (op === "with" || op === "given") return stateOf(linker, file, a);
    if (op === "first") {
        const states = a.map((one) => stateOf(linker, file, one));
        return states.find(({ isFound }) => isFound) ?? (states.every(({ missing }) => missing) ? states.at(-1) : UNKNOWN);
    }
    if (op === "name") {
        const value = repository.free(evaluator, file, a, b), imported = file.imports.get(a);
        return imported ? importState(linker, file, imported, value) : stateWith(value, isNothing(value), file, a);
    }
    if (op === "global") { const value = repository.global(evaluator, file, a); return stateWith(value, isNothing(value), file, a); }
    if (op !== "get" || a === null) return UNKNOWN;
    const holder = evaluator.held(evaluator.evaluate(file, a)), [inner, specifier] = file.terms[a];
    if (inner === "module" && (!holder || holder.isOutside)) return importState(linker, file, { specifier, name: b });
    if (holder === null) { const state = stateOf(linker, file, a); return state.missing ? state : UNKNOWN; }
    const states = (holder.anyOf ?? [holder]).map((one) => memberState(linker, file, one, b));
    return states.find(({ missing }) => !missing) ?? states[0];
}

/** The state of a name in `{ save, load }`, when that lists all it has. */
function memberOfObject(evaluator, file, holder, name) {
    const value = evaluator.memberFor(file, holder, name);
    if (value === null && (holder.isOpen || !/^t/.test(file.lang))) return UNKNOWN;
    return stateWith(value, value === null, file, name, evaluator.index.node(holder.file.path), true);
}

function memberState(linker, file, holder, name) {
    const { evaluator, repository } = linker;
    if (holder?.members && !holder.node) return memberOfObject(evaluator, file, holder, name);
    if (!holder?.node || holder.isInferred || holder.isGuess) return UNKNOWN;
    const value = evaluator.memberFor(file, holder, name), isModule = holder.node.kind === "file" || repository.isModule(holder.node);
    if (!isNothing(value) && !isOnlyAskedFor(file, holder.node, value)) return value.isOutside && !value.isField ? UNKNOWN : stateWith(value, false, file, name, holder.node, lists(linker, holder.node, name));
    if (answersAll(linker, holder)) return UNKNOWN;
    const own = (holder.node.kind === "module" && evaluator.unaliased(holder)?.node) || holder.node; // A module can have a file of its own.
    return { ...stateWith(value, true, file, name, own), from: isModule ? own.path : null, isInherited: !isModule && evaluator.outsideParents(holder).length > 0 };
}

/** What an import gives. When the other file has code for any name, nothing is missing there. */
function importState(linker, file, entry, value = linker.repository.imported(linker.evaluator, file, entry)) {
    const { evaluator, repository } = linker, target = repository.target(file, entry.specifier), from = repository.node(target?.path), whole = target?.defs[""]?.exports?.[WHOLE];
    // `module.exports = app` also offers the members of `app`.
    const added = whole === undefined || entry.isDefault ? null : evaluator.memberFor(target, evaluator.evaluate(target, whole), entry.name);
    if (!isNothing(added)) return stateWith(added, false, file, entry.name, from, true);
    // What `require` gives for a file without a default export is the file.
    const isMissing = value === null || Boolean(entry.isDefault && value.node?.kind === "file" && isTypeScript(file.path));
    return isMissing && from && answersAll(linker, { node: from }) ? UNKNOWN : { ...stateWith(value, isMissing, file, entry.name, from, lists(linker, from, entry.name)), from: from?.path };
}

/** Whether a file can have any name: it passes on all names of a file that is not known, or exports a value that is built elsewhere. */
function isOpen(linker, path, seen = new Set()) {
    const { evaluator, repository } = linker, file = repository.file(path), whole = file?.defs[""]?.exports?.[WHOLE];
    if (!file || seen.has(path)) return !file;
    seen.add(path);
    const value = whole === undefined ? UNKNOWN : evaluator.held(evaluator.evaluate(file, whole));
    return !value || Boolean(value.isOutside || value.isGuess || value.isOpen) || repository.starTargets(file).some((target) => !target || isOpen(linker, target.path, seen));
}

/** Whether a class or module has code that runs for members it does not define, such as `__getattr__`. */
function answersAll(linker, holder) {
    const { evaluator, repository } = linker;
    const { catchAll = [] } = repository.file(holder.node.path)?.language ?? {};
    return catchAll.some((name) => (holder.node.kind === "file" ? repository.node(`${holder.node.path}#${name}`) : evaluator.memberOfClass({ ...holder, isInstance: true }, name) ?? evaluator.memberOfClass({ ...holder, isInstance: false }, name)));
}

/** The name that the code has for a term. */
function nameAt(file, term) {
    const [op, a, b] = file.terms[term];
    return op === "with" || op === "given" ? nameAt(file, a) : op === "first" ? nameAt(file, a[0]) : op === "get" ? b : op === "def" ? lastName(a) : a;
}

/** The names that a file takes from others by an import or passes on, as `{ line }` with the `entry` of an import or its `term`. */
function importsOf({ rawEdges }, source) {
    const types = typesOf(rawEdges), lines = new Map(), found = [], text = source.split("\n");
    for (const { relation, specifier, line } of rawEdges) if (relation === "imports" && line) pushMap(lines, specifier, line);
    const lineOf = ({ specifier, name }) => {
        const all = lines.get(specifier) ?? [], ends = (line) => { const [next] = [...lines.values()].flat().filter((other) => other > line).sort((a, b) => a - b); return Math.min(next ? next - 1 : Infinity, line + 40); };
        return all.find((line) => new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`).test(text.slice(line - 1, ends(line)).join("\n"))) ?? all[0];
    };
    for (const { relation, specifier, line, exportedName, localName, isDefault } of rawEdges) {
        if (relation === "reexports" && exportedName && localName && !types?.defs[""]?.fields?.[exportedName]) found.push({ line, entry: { specifier, name: localName, isDefault }, passedAs: exportedName });
    }
    for (const entry of Object.values(types?.imports ?? {})) if (entry.name && !entry.isNamespace) found.push({ line: lineOf(entry), entry });
    // In Rust, an import is a variable of its file.
    for (const term of Object.values(types?.defs[""]?.fields ?? {})) {
        const [op, , name] = types.terms[term], line = op === "get" && rawEdges.find((edge) => edge.relation === "imports" && posix.basename(edge.specifier) === name)?.line;
        if (line) found.push({ line, term });
    }
    return found.filter(({ line }) => line);
}

/** The names that Python code imports in a `try`. It is ready for them to be missing. */
function triedNames(source) {
    const lines = source.split("\n"), names = new Set();
    for (const [i, line] of lines.entries()) {
        const [, indent, imported] = /^(\s+)from\s.*\simport\s+(.*)/.exec(line) ?? [];
        if (!indent) continue;
        const above = lines.slice(0, i).findLast((one) => one.trim() && /^\s*/.exec(one)[0].length < indent.length);
        if (/^\s*try\s*:/.test(above)) for (const name of imported.match(/\w+/g) ?? []) names.add(name);
    }
    return names;
}

/** Whether code without types first checks that something has a name. An assertion of it is no such check. */
function isAskedFirst(name, source) {
    const use = `[\\w$)\\]]\\s*(?:\\?\\.|\\.)\\s*${name}(?![\\w$])`, key = `["'\`]${name}["'\`]`, asserted = "(?<!\\b(?:assert[\\w$.]*|expect)\\s*\\(?\\s*)";
    return source.includes(name) && new RegExp([
        `${asserted}\\btypeof\\s+[\\w$.]*${use}`, `${use}\\s*(?:\\?\\.|\\?(?![.?])|\\?\\?|&&|\\|\\|)`, `(?:\\b(?:if|elif|while)\\b|&&|\\|\\||!|\\bnot\\b)\\s*\\(?\\s*!*[\\w$.]*${use}\\s*(?:\\)|&&|\\|\\||:)`,
        `${asserted}${key}\\s+in\\s`, `${asserted}\\bhasattr\\([^()]*,\\s*${key}`, `\\bgetattr\\([^()]*,\\s*${key}\\s*,`,
    ].join("|")).test(source);
}

/** Says for a name whether a file is ready for it to be missing. */
function readyFor(path, source) {
    const tried = PYTHON.test(path) ? triedNames(source) : new Set(), isUntyped = PYTHON.test(path) || /\.[cm]?jsx?$/.test(path);
    return (name) => tried.has(name) || (isUntyped && isAskedFirst(name.replaceAll("$", "\\$"), source));
}

/** The functions of a file that an edit changed for their callers: `{ old, now }` by the name in the id, with all overloads of each. */
function changedFunctions(path, projects, texts, names) {
    // A parameter can have a type that changed.
    const types = projects[0].files.get(path).nodes.filter(({ id, kind }) => /^(?:interface|type)$/.test(kind) && names.has(suffixOf(id))).map(({ name }) => name), lines = texts.map((text) => text.split("\n"));
    const isChanged = ({ id, span }, i) => names.has(suffixOf(id)) || (types.length > 0 && types.some((name) => headerAt(lines[i], startOf(span)).includes(name)));
    const functions = projects.map((project, i) => {
        const found = new Map(), wanted = project.files.get(path).nodes.filter((node) => (node.kind === "function" || node.kind === "method") && isChanged(node, i)), all = wanted.length ? functionsOf(path, project.tree(path)) : [];
        for (const { id, name, span } of wanted) {
            const [start, end] = span.match(/\d+/g).map(Number), last = name.split(".").at(-1), own = all.find((one) => one.name === last && one.line >= start && one.line <= end);
            if (own) pushMap(found, suffixOf(id), own);
        }
        return found;
    });
    return new Map([...functions[0]].filter(([suffix]) => functions[1].has(suffix)).map(([suffix, old]) => [suffix, { old, now: functions[1].get(suffix) }]));
}

/** Why a call that fitted a function before the edit does not fit it now, or null. `isCounted` says that links go by the number of arguments, and `isEdited` that the file of the calls changed too. */
function whyUnfit({ old, now }, calls, { isCounted, isEdited }) {
    for (const call of calls) {
        if (isExpectedToFail(call.node)) continue;
        const fit = (one) => (isCounted ? null : misfit(one, call)), fitted = old.filter((one) => !fit(one));
        if (!fitted.length) continue;
        const reasons = now.map((one, i) => fit(one) ?? (now.length === old.length && fitted.includes(old[i]) ? wrongUse(old[i], one, call, isEdited) : null));
        if (reasons.every(Boolean)) return reasons[0];
    }
    return null;
}

/** The functions that a call can run, for a class its constructors. Null for what is not known. */
function calledBy(linker, file, term) {
    const value = linker.evaluator.evaluate(file, term);
    if (!value?.node || value.isInstance || linker.isGuess(value, file) || linker.isGuess(value.receiver, file)) return null;
    if (!/^(?:class|struct|record|enum)$/.test(value.node.kind)) return { value, of: (count) => linker.evaluator.accepting(value, count) };
    const { evaluator, repository } = linker, type = { node: value.node, isInstance: true }, own = repository.members(value.node).filter(({ name }) => name === value.node.name);
    const inherited = () => ["__init__", "constructor", "__construct", "initialize", "init"].map((name) => evaluator.memberOfClass(type, name) && evaluator.membersOf(type, name)).find((one) => one?.length);
    const all = own.length ? own : inherited();
    return all ? { value: { node: all[0], name: value.node.name }, of: (count) => all.filter((one) => evaluator.choice.accepts(one, count)) } : null;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Why no overload of what is called takes this number of arguments any more, or null. That is known where links go by the number. */
function whyRefused(linkers, files, term, count) {
    const [called, now] = linkers.map((linker, i) => calledBy(linker, files[i], term));
    if (!called || !now || !called.of(count)?.length || now.of(count)?.length) return null;
    const { evaluator } = linkers[1], { node, owner } = now.value, { params = [], arity } = evaluator.facts(node), own = evaluator.choice.receiverCount(node, owner), [least, most] = arity || [params.length, params.length];
    return count < least - own ? `needs ${plural(least - own, "argument")}, not ${count}` : `takes ${plural(most - own, "argument")}, not ${count}`;
}

/** The names of a file that another one uses in code which it runs as text. */
function lostInRunText(after, user, path, names) {
    const read = (file) => (after.files.has(file) || after.known.has(file) ? after.text(file) : null);
    return [...names].filter((name) => name && !name.includes(".")).flatMap((name) => {
        const line = findUseInRunText(after.text(user), user, path, name, read);
        return line ? [{ line, name, symbol: name, holder: null, reason: GONE }] : [];
    });
}

/** Whether an edit takes the default export from a file with `export` statements. What `import store from` gives for others is up to Node or the bundler. */
function losesDefault(before, after, path) {
    const [was, now] = [before, after].map(({ files }) => typesOf(files.get(path).rawEdges)?.defs[""]?.exports?.default !== undefined), text = after.text(path);
    return was && !now && /^\s*export\b/m.test(text) && !/(?<![\w$.])(?:module\.)?exports\s*[.=[]/.test(text);
}

/** The uses in one file whose name was there before the edit and is missing after it, as `{ line, name, symbol, holder, reason }`. */
function lostUses(before, after, user, path, changed, types, isEdited) {
    const linkers = [before.linker, after.linker], files = linkers.map(({ repository }) => repository.file(user)), lost = new Map();
    if (!files[0]) return [];
    if (linkers[0].repository.isInTree(files[0]) !== linkers[1].repository.isInTree(files[1])) return []; // Without its `mod`, nothing compiles the file.
    let known = null;
    const source = before.text(user), isReady = readyFor(user, source);
    const compare = (line, stateAt, passedAs) => {
        const { missing, holder, hidden, isInherited, from } = stateAt(1), name = (missing ?? hidden)?.split(".").at(-1);
        // What a file did not list before the edit, it still does not have.
        if (missing && from && isOpen(linkers[1], from) && !isOpen(linkers[0], from)) return;
        const { isFound, node, hidden: wasHidden } = name ? stateAt(0) : {};
        if (isFound && !wasHidden && !isReady(name) && !(isInherited && canInherit(linkers[0], files[0], node))) lost.set(`${line} ${name}`, { line, name, symbol: suffixOf(node?.id ?? "") || name, passedAs, holder, reason: hidden ? HIDDEN : GONE });
    };
    const lines = source.split("\n"), calls = () => (known ??= callsOf(user, before.tree(user)));
    const report = (line, node, reason) => lost.set(`${line} ${node.name}`, { line, name: node.name, symbol: suffixOf(node.id), holder: null, reason });
    for (const uses of Object.values(files[0].uses)) {
        for (let i = 0; i < uses.length; i += 3) {
            const [line, flags, term] = uses.slice(i, i + 3), isCall = Boolean(flags & USE.CALL);
            compare(line, (at) => stateOf(linkers[at], files[at], term));
            const node = isCall || KEPT.test(lines[line - 1]) ? calledBy(linkers[0], files[0], term)?.value.node : null;
            if (node?.path !== path || lost.has(`${line} ${node.name}`)) continue;
            const change = changed.get(suffixOf(node.id)), name = nameAt(files[0], term), count = (flags >> ARGUMENTS_SHIFT) - 1;
            if (isCall) {
                const own = change ? callsAt(calls(), line, name) : null, reason = (count >= 0 ? whyRefused(linkers, files, term, count) : null) ?? (own ? whyUnfit(change, own, { isCounted: count >= 0, isEdited }) : null);
                if (reason) report(line, node, reason);
            } else if (change) {
                for (const call of callsByVariable(calls(), before.tree(user), line, name)) { const reason = whyUnfit(change, [call], { isEdited }); if (reason) report(call.line, node, reason); }
            }
        }
    }
    const isWithoutDefault = !isTypeScript(user) && losesDefault(before, after, path);
    for (const { line, term, entry, passedAs } of importsOf(before.files.get(user), source)) {
        if (isWithoutDefault && entry?.isDefault && files[0].defs[""]?.fields?.[entry.local] === undefined && linkers[0].repository.target(files[0], entry.specifier)?.path === path) lost.set(`${line} default`, { line, name: "default", symbol: "default", holder: null, reason: GONE });
        compare(line, (at) => (entry ? importState(linkers[at], files[at], entry) : stateOf(linkers[at], files[at], term)), passedAs);
    }
    return [...lost.values(), ...(types.length ? unfitShapes(before, after, user, types).map((one) => ({ holder: null, ...one })) : [])];
}

function lostLuauUses(before, after, path, changed, isEdited) {
    const place = ({ source, target, line }) => `${source}:${line}:${lastName(target)}`, [was, now] = [before, after].map((project) => new Map(project.files.get(path).nodes.map(({ id, exported }) => [id, exported])));
    const hidden = new Set([...now].filter(([id, exported]) => !exported && was.get(id) !== false).map(([id]) => id)), left = new Set(after.luauLinks.filter(({ target }) => !hidden.has(target)).map(place));
    const calls = new Map(), callsIn = (file) => { if (!calls.has(file)) calls.set(file, callsOf(file, before.tree(file))); return calls.get(file); };
    return before.luauLinks.filter(({ target }) => target.startsWith(`${path}#`)).flatMap((link) => {
        const { source, target, relation, line } = link, use = { file: fileOf(source), line, name: lastName(target), symbol: suffixOf(target), holder: null };
        if (!left.has(place(link))) return [{ ...use, reason: hidden.has(target) ? HIDDEN : GONE }];
        const change = relation === "calls" && changed.get(suffixOf(target)), reason = change && whyUnfit(change, callsIn(use.file).get(`${line} ${use.name}`) ?? [], { isEdited: isEdited(use.file) });
        return reason ? [{ ...use, reason }] : [];
    });
}

/** The uses in the edited file itself that do not fit what the edit made of its functions, or that still have the old name of something. */
function lostInOwnFile(before, after, path, changed) {
    const lost = new Map(), calls = callsOf(path, after.tree(path)), [was, now] = [before, after].map((project) => new Set(project.files.get(path).nodes.map(({ id }) => suffixOf(id))));
    const report = (line, symbol, reason) => lost.set(`${line} ${symbol}`, { file: path, line, name: lastName(symbol), symbol, holder: null, reason });
    const compare = (line, suffix, name) => {
        const change = changed.get(suffix), reason = change && whyUnfit(change, callsAt(calls, line, name) ?? [], { isEdited: true });
        if (reason) report(line, suffix, reason);
    };
    if (LUAU.test(path)) {
        for (const { source, target, relation, line } of after.luauLinks) if (relation === "calls" && fileOf(source) === path && fileOf(target) === path) compare(line, suffixOf(target), lastName(target));
        return [...lost.values()];
    }
    // Without a new name in its place, what is gone can have been a stand-in for something that the language has by now.
    const { linker } = after, file = linker.repository.file(path), isRenamed = [...now].some((suffix) => !was.has(suffix)), isReady = readyFor(path, after.text(path));
    for (const uses of Object.values(file?.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            const [line, flags, term] = uses.slice(i, i + 3), { missing } = isRenamed ? stateOf(linker, file, term) : {}, isCounted = flags >> ARGUMENTS_SHIFT > 0;
            if (missing && was.has(missing) && !now.has(missing) && file.terms[term][0] === "name" && !isReady(missing)) report(line, missing, GONE);
            const node = flags & USE.CALL && !isCounted ? calledBy(linker, file, term)?.value.node : null;
            if (node?.path === path) compare(line, suffixOf(node.id), nameAt(file, term));
        }
    }
    return [...lost.values()];
}

/**
 * Leaves out the uses of a name that another file only passes on, as with `export { save } from "./store"`. There, the name is broken in one
 * place. A Luau file goes through each such file that it requires.
 */
function withoutPassedOn(found, path, luauLinks) {
    const lost = new Set(found.map(({ file, name, passedAs }) => `${file}#${passedAs ?? name}`)), required = new Map();
    for (const { source, target, relation } of luauLinks) if (relation === "imports") pushMap(required, fileOf(source), target);
    return found.filter(({ file, name, holder }) => ![...(holder?.kind === "file" ? [holder.path] : []), ...(required.get(file) ?? [])].some((via) => via !== path && via !== file && lost.has(`${via}#${name}`)));
}

/**
 * The uses in other files that an edit of `path` broke, as `{ file, line, name, symbol, reason }`. `symbol` and `reason` make a sentence.
 * `edited` are other files that changed as well, and `users` files that used this one before. With `isIndexed`, the index already has the new
 * texts of all files. Then any file that has a changed name in it can be a user. A `project` can be passed on to the next search. With
 * `withOwnFile`, uses in the edited file count as well.
 */
export function findBrokenUses(root, path, beforeText, afterText, { edited = [], users = [], isIndexed = false, withOwnFile = false, project = Project.open(root) } = {}) {
    if (!project || !isCodeSourceFile(path)) return [];
    project.read([path]);
    const [old, now] = [beforeText, afterText].map((text) => project.extract(path, text));
    if ((hasErrors(now) && !hasErrors(old)) || (!withOwnFile && isClosed(path, old, beforeText))) return [];
    const names = changedNames([old, beforeText], [now, afterText]);
    if (!names.size) return [];
    project.readUsers(path, names, [...(isIndexed ? [] : edited), ...project.newImports(path, old, now)], isIndexed ? project.mentioning(path, names) : users);
    const [before, after] = [beforeText, afterText].map((text) => project.with(path, text));
    const isEdited = (user) => edited.includes(user), isLuau = LUAU.test(path), texts = [beforeText, afterText], changed = changedFunctions(path, [before, after], texts, names), types = isLuau ? [] : changedTypes(before, after, path, texts, names);
    const found = isLuau ? lostLuauUses(before, after, path, changed, isEdited) : project.users.flatMap((user) => [...lostUses(before, after, user, path, changed, types, isEdited(user)), ...lostInRunText(after, user, path, names)].map((use) => ({ file: user, ...use })));
    return [...withoutPassedOn(found.filter(({ file }) => file !== path), path, isLuau ? before.luauLinks : []), ...(withOwnFile ? lostInOwnFile(before, after, path, changed) : [])];
}
