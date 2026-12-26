/**
 * Finds the uses in other files that an edit broke: those that surely meant a definition before the edit, and mean nothing now.
 * That compares the links before and after. What is unknown afterwards, such as the member of a value from a library, is not broken.
 */
import { posix } from "node:path";
import { pushMap } from "../util/paths.js";
import { ARGUMENTS_SHIFT, USE } from "../graph/types/collect.js";
import { callsOf, functionsOf, misfit, wrongUse } from "./call-fit.js";
import { fileOf, lastName, Project, suffixOf } from "./project.js";
import { changedTypes, isTypeScript, unfitShapes } from "./shape-fit.js";

const startOf = (span) => Number(/\d+/.exec(span)?.[0]);
const typesOf = (rawEdges) => rawEdges.find(({ types }) => types)?.types;
const LUAU = /\.luau?$/, PYTHON = /\.pyi?$/;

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

/** What others can see of the definitions, exports and imports of a file, as text by name. Code inside a function changes none of it. */
function outline({ nodes, rawEdges }, source) {
    const shapes = new Map(), record = typesOf(rawEdges) ?? { terms: [], defs: {} }, lines = source.split("\n");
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
        const text = kind === "class" ? signature : kind === "function" || kind === "method" ? headerAt(lines, startOf(span)) : linesOf(lines, span);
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

const hasErrors = ({ rawEdges }) => Boolean(typesOf(rawEdges)?.hasErrors);

const UNKNOWN = Object.freeze({});
const isNothing = (value) => value === null || Boolean(value.isOutside && !value.isField && !value.from && !value.args && !value.isResult);

/** `src/store.rs` and `src/store/mod.rs` hold the module of the files in `src/store`. */
const moduleOf = (path) => path.replace(/(?:(?:^|(?<=\/))(?:lib|main|mod)|(?<=\w))\.rs$/, "").replace(/\/?$/, "/");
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

/** The state of a name with this value. The `holder` is what has the name, if known: a class, or the file that was asked. */
function stateWith(value, isMissing, file, name, holder = null) {
    if (isMissing) return { missing: name, holder };
    const node = value?.isInstance ? null : value?.node, isNamed = holder ? holder.kind === "file" : true;
    return { isFound: true, node: value?.node, hidden: node && isHidden(file, node, isNamed) ? node.name : null };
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
    const holder = evaluator.held(evaluator.evaluate(file, a));
    if (holder === null) { const state = stateOf(linker, file, a); return state.missing ? state : UNKNOWN; }
    const states = (holder.anyOf ?? [holder]).map((one) => memberState(linker, file, one, b));
    return states.find(({ missing }) => !missing) ?? states[0];
}

function memberState(linker, file, holder, name) {
    const { evaluator, repository } = linker;
    if (!holder?.node || holder.isInferred || holder.isGuess) return UNKNOWN;
    const value = evaluator.memberFor(file, holder, name), isModule = holder.node.kind === "file" || repository.isModule(holder.node);
    if (!isNothing(value) && !isOnlyAskedFor(file, holder.node, value)) return value.isOutside && !value.isField ? UNKNOWN : stateWith(value, false, file, name, holder.node);
    if (answersAll(linker, holder)) return UNKNOWN;
    return { ...stateWith(value, true, file, name, holder.node), isInherited: !isModule && evaluator.outsideParents(holder).length > 0 };
}

/** What an import gives. When the other file has code for any name, nothing is missing there. */
function importState(linker, file, entry, value = linker.repository.imported(linker.evaluator, file, entry)) {
    const from = linker.repository.node(linker.repository.target(file, entry.specifier)?.path);
    // What `require` gives for a file without a default export is the file.
    const isMissing = value === null || Boolean(entry.isDefault && value.node?.kind === "file" && isTypeScript(file.path));
    return isMissing && from && answersAll(linker, { node: from }) ? UNKNOWN : stateWith(value, isMissing, file, entry.name, from);
}

/** Whether a class or module has code that runs for members it does not define, such as `__getattr__`. */
function answersAll({ evaluator, repository }, holder) {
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
function guardedNames(source) {
    const lines = source.split("\n"), names = new Set();
    for (const [i, line] of lines.entries()) {
        const [, indent, imported] = /^(\s+)from\s.*\simport\s+(.*)/.exec(line) ?? [];
        if (!indent) continue;
        const above = lines.slice(0, i).findLast((one) => one.trim() && /^\s*/.exec(one)[0].length < indent.length);
        if (/^\s*try\s*:/.test(above)) for (const name of imported.match(/\w+/g) ?? []) names.add(name);
    }
    return names;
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

/** Why a call that fitted a function before the edit does not fit it now, or null. `isCounted` says that links go by the number of arguments. */
function whyUnfit({ old, now }, calls, isCounted) {
    for (const call of calls) {
        const fit = (one) => (isCounted ? null : misfit(one, call)), fitted = old.filter((one) => !fit(one));
        if (!fitted.length) continue;
        const reasons = now.map((one, i) => fit(one) ?? (now.length === old.length && fitted.includes(old[i]) ? wrongUse(old[i], one, call) : null));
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

/** The uses in one file whose name was there before the edit and is missing after it, as `{ line, name, holder, reason }`. */
function lostUses(before, after, user, path, changed, types) {
    const linkers = [before.linker, after.linker], files = linkers.map(({ repository }) => repository.file(user)), lost = new Map();
    if (!files[0]) return [];
    if (linkers[0].repository.isInTree(files[0]) !== linkers[1].repository.isInTree(files[1])) return []; // Without its `mod`, nothing compiles the file.
    let known = null;
    const source = before.text(user), guarded = PYTHON.test(user) ? guardedNames(source) : new Set();
    const compare = (line, stateAt, passedAs) => {
        const { missing, holder, hidden, isInherited } = stateAt(1), name = (missing ?? hidden)?.split(".").at(-1);
        const { isFound, node, hidden: wasHidden } = name ? stateAt(0) : {};
        if (isFound && !wasHidden && !guarded.has(name) && !(isInherited && canInherit(linkers[0], files[0], node))) lost.set(`${line} ${name}`, { line, name, passedAs, holder, reason: hidden ? `${name} is hidden` : `${name} is gone` });
    };
    for (const uses of Object.values(files[0].uses)) {
        for (let i = 0; i < uses.length; i += 3) {
            const [line, flags, term] = uses.slice(i, i + 3);
            compare(line, (at) => stateOf(linkers[at], files[at], term));
            const called = flags & USE.CALL ? calledBy(linkers[0], files[0], term)?.value : null, count = (flags >> ARGUMENTS_SHIFT) - 1;
            if (called?.node.path !== path || lost.has(`${line} ${called.node.name}`)) continue;
            const change = changed.get(suffixOf(called.node.id)), calls = change ? (known ??= callsOf(user, before.tree(user))).get(`${line} ${nameAt(files[0], term)}`) : null;
            const reason = (count >= 0 ? whyRefused(linkers, files, term, count) : null) ?? (calls ? whyUnfit(change, calls, count >= 0) : null);
            if (reason) lost.set(`${line} ${called.node.name}`, { line, name: called.node.name, holder: null, reason });
        }
    }
    for (const { line, term, entry, passedAs } of importsOf(before.files.get(user), source)) {
        compare(line, (at) => (entry ? importState(linkers[at], files[at], entry) : stateOf(linkers[at], files[at], term)), passedAs);
    }
    return [...lost.values(), ...(types.length ? unfitShapes(before, after, user, types).map((one) => ({ holder: null, ...one })) : [])];
}

function lostLuauUses(before, after, path, changed) {
    const place = ({ source, target, line }) => `${source}:${line}:${lastName(target)}`, hidden = new Set(after.files.get(path).nodes.filter(({ exported }) => !exported).map(({ id }) => id));
    const left = new Set(after.luauLinks.filter(({ relation, target }) => relation !== "references" || !hidden.has(target)).map(place));
    const calls = new Map(), callsIn = (file) => { if (!calls.has(file)) calls.set(file, callsOf(file, before.tree(file))); return calls.get(file); };
    return before.luauLinks.filter(({ target }) => target.startsWith(`${path}#`)).flatMap((link) => {
        const { source, target, relation, line } = link, use = { file: fileOf(source), line, name: lastName(target), holder: null };
        if (!left.has(place(link))) return [{ ...use, reason: hidden.has(target) ? `${use.name} is hidden` : `${use.name} is gone` }];
        const change = relation === "calls" && changed.get(suffixOf(target)), reason = change && whyUnfit(change, callsIn(use.file).get(`${line} ${use.name}`) ?? []);
        return reason ? [{ ...use, reason }] : [];
    });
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

/** The uses in other files that an edit of `path` broke, as `{ file, line, name, reason }`. */
export function findBrokenUses(root, path, beforeText, afterText, { edited = [] } = {}) {
    const project = Project.open(root);
    if (!project) return [];
    project.read([path]);
    const [old, now] = [beforeText, afterText].map((text) => project.extract(path, text));
    if (hasErrors(now) && !hasErrors(old)) return [];
    const names = changedNames([old, beforeText], [now, afterText]);
    if (!names.size) return [];
    project.readUsers(path, names, edited);
    const before = project.with(path, old, beforeText), after = project.with(path, now, afterText);
    const isLuau = LUAU.test(path), texts = [beforeText, afterText], changed = changedFunctions(path, [before, after], texts, names), types = isLuau ? [] : changedTypes(before, after, path, texts, names);
    const found = isLuau ? lostLuauUses(before, after, path, changed) : project.users.flatMap((user) => lostUses(before, after, user, path, changed, types).map((use) => ({ file: user, ...use })));
    return withoutPassedOn(found.filter(({ file }) => file !== path), path, isLuau ? before.luauLinks : []);
}
