/**
 * Finds the uses in other files that an edit broke: those that surely meant a definition before the edit, and mean nothing now.
 * That compares the links before and after. What is unknown afterwards, such as the member of a value from a library, is not broken.
 */
import { posix } from "node:path";
import { isCodeSourceFile } from "../graph/source-files.js";
import { ARGUMENTS_SHIFT, USE } from "../graph/types/collect.js";
import { callsAt, callsByVariable, callsOf, functionsOf, misfit, wrongUse } from "./call-fit.js";
import { isExpectedToFail, nameAlone, readyFor } from "./guards.js";
import { canInherit, importState, isOpen, nameAt, stateOf } from "./name-states.js";
import { changedNames, hasErrors, headerAt, rangeOf, typesOf } from "./outline.js";
import { fileOf, lastName, Project, suffixOf } from "./project.js";
import { findUseInRunText } from "./run-text.js";
import { changedTypes, GONE, isTypeScript, unfitShapes } from "./shape-fit.js";
import { pushMap } from "../util/paths.js";
import { plural } from "../util/spans.js";
import { writtenAgain } from "./written-names.js";

const LUAU = /\.luau?$/, HIDDEN = "is private now";
/** A line that keeps something in a variable, as in `const run = tools.run;`. */
const KEPT = /\bconst\s+[\w$]+\s*=/;

/** The uses in a file, as `{ line, isCall, count, term }`. `count` is that of the arguments where links go by it, otherwise -1. */
function* usesIn(file) {
    for (const uses of Object.values(file?.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            const [line, flags, term] = uses.slice(i, i + 3);
            yield { line, isCall: Boolean(flags & USE.CALL), count: (flags >> ARGUMENTS_SHIFT) - 1, term };
        }
    }
}

/** The names that a file takes from others by an import or passes on, as `{ line }` with the `entry` of an import or its `term`. */
function importsOf({ rawEdges }, source) {
    const types = typesOf(rawEdges), imports = rawEdges.filter(({ relation, line }) => relation === "imports" && line), found = [], text = source.split("\n");
    /** The last line of the import that starts here, at most. */
    const endOf = (start) => Math.min(start + 40, ...imports.map(({ line }) => line - 1).filter((line) => line >= start));
    const lineOf = ({ specifier, name }) => {
        const lines = imports.filter((one) => one.specifier === specifier).map(({ line }) => line), isIt = new RegExp(nameAlone(name));
        return lines.find((line) => isIt.test(text.slice(line - 1, endOf(line)).join("\n"))) ?? lines[0];
    };
    for (const { relation, specifier, line, exportedName, localName, isDefault } of rawEdges) {
        if (relation !== "reexports" || !exportedName || !localName || types?.defs[""]?.fields?.[exportedName]) continue;
        found.push({ line, entry: { specifier, name: localName, isDefault }, passedAs: exportedName });
    }
    for (const entry of Object.values(types?.imports ?? {})) if (entry.name && !entry.isNamespace) found.push({ line: lineOf(entry), entry });
    // In Rust, an import is a variable of its file.
    for (const term of Object.values(types?.defs[""]?.fields ?? {})) {
        const [op, , name] = types.terms[term];
        if (op === "get") found.push({ line: imports.find(({ specifier }) => posix.basename(specifier) === name)?.line, term });
    }
    return found.filter(({ line }) => line);
}

/** Tells for a definition in a text whether it is a function that takes a type which changed. */
function takesChanged({ nodes }, text, names) {
    const types = nodes.filter(({ id, kind }) => /^(?:interface|type)$/.test(kind) && names.has(suffixOf(id))).map(({ name }) => name), lines = text.split("\n");
    return ({ kind, span }) => types.length > 0 && FUNCTION.test(kind) && types.some((name) => headerAt(lines, rangeOf(span)[0]).includes(name));
}

/** The functions of a file that an edit changed for their callers: `{ old, now }` by the name in the id, with all overloads of each. */
function changedFunctions(path, projects, texts, names) {
    const functions = projects.map((project, i) => {
        const file = project.files.get(path), hasChangedType = takesChanged(file, texts[i], names), found = new Map();
        const wanted = file.nodes.filter((node) => FUNCTION.test(node.kind) && (names.has(suffixOf(node.id)) || hasChangedType(node)));
        const all = wanted.length ? functionsOf(path, project.tree(path)) : [];
        for (const { id, name, span } of wanted) {
            const [start, end] = rangeOf(span), last = name.split(".").at(-1);
            const it = all.find((one) => one.name === last && one.line >= start && one.line <= end);
            if (it) pushMap(found, suffixOf(id), it);
        }
        return found;
    });
    return new Map([...functions[0]].filter(([suffix]) => functions[1].has(suffix)).map(([suffix, old]) => [suffix, { old, now: functions[1].get(suffix) }]));
}

/**
 * Why a call that fitted a function before the edit does not fit it now, or null. `isCounted` says that links go by the number of
 * arguments, and `isEdited` that the file of the calls changed too.
 */
function whyUnfit({ old, now }, calls, { isCounted, isEdited }) {
    for (const call of calls) {
        if (isExpectedToFail(call.node)) continue;
        const fit = (one) => (isCounted ? null : misfit(one, call)), fitted = old.filter((one) => !fit(one));
        if (!fitted.length) continue;
        const isSame = (i) => now.length === old.length && fitted.includes(old[i]);
        const reasons = now.map((one, i) => fit(one) ?? (isSame(i) ? wrongUse(old[i], one, call, isEdited) : null));
        if (reasons.every(Boolean)) return reasons[0];
    }
    return null;
}

const FUNCTION = /^(?:function|method)$/, CONSTRUCTORS = ["__init__", "constructor", "__construct", "initialize", "init"];

/** The functions that a call can run, for a class its constructors. Null for what is not known. */
function calledBy(linker, file, term) {
    const { evaluator, repository } = linker, value = evaluator.evaluate(file, term);
    if (!value?.node || value.isInstance || linker.isGuess(value, file) || linker.isGuess(value.receiver, file)) return null;
    if (!/^(?:class|struct|record|enum)$/.test(value.node.kind)) return { value, of: (count) => evaluator.accepting(value, count) };
    const { node } = value, type = { node, isInstance: true }, own = repository.members(node).filter(({ name }) => name === node.name);
    const inherited = () => CONSTRUCTORS.map((name) => evaluator.memberOfClass(type, name) && evaluator.membersOf(type, name)).find((one) => one?.length);
    const all = own.length ? own : inherited();
    return all ? { value: { node: all[0], name: node.name }, of: (count) => all.filter((one) => evaluator.choice.accepts(one, count)) } : null;
}

/** Why no overload of what is called takes this number of arguments any more, or null. That is known where links go by the number. */
function whyRefused(linkers, files, term, count) {
    const [called, now] = linkers.map((linker, i) => calledBy(linker, files[i], term));
    if (!called || !now || !FUNCTION.test(now.value.node.kind) || !called.of(count)?.length || now.of(count)?.length) return null;
    const { evaluator, repository } = linkers[1], { node, owner } = now.value;
    if (/\.rs$/.test(node.path) && repository.node(`${node.id}~2`)) return null; // `#[cfg]` picks one of them.
    const { params = [], arity } = evaluator.facts(node);
    const [least, most] = (arity || [params.length, params.length]).map((one) => one - evaluator.choice.receiverCount(node, owner));
    if (count >= least && count <= most) return "takes other arguments"; // They can have other names.
    return count < least ? `needs ${plural(least, "argument")}, not ${count}` : `takes ${plural(most, "argument")}, not ${count}`;
}

/** The names of the edited file that another one uses in code which it runs as text. */
function lostInRunText({ path, after, names }, user) {
    const read = (file) => (after.files.has(file) || after.known.has(file) ? after.text(file) : null);
    return [...names].filter((name) => name && !name.includes(".")).flatMap((name) => {
        const line = findUseInRunText(after.text(user), user, path, name, read);
        return line ? [{ line, name, symbol: name, reason: GONE }] : [];
    });
}

/**
 * Whether an edit takes the default export from a file with `export` statements. What `import store from` gives for others is up to Node or
 * the bundler.
 */
function losesDefault({ path, before, after }) {
    const [was, now] = [before, after].map(({ files }) => typesOf(files.get(path).rawEdges)?.defs[""]?.exports?.default !== undefined);
    const text = after.text(path);
    return was && !now && /^\s*export\b/m.test(text) && !/(?<![\w$.])(?:module\.)?exports\s*[.=[]/.test(text);
}

/** For each use in a file, the `state` of what it names, and the file of the function that it `calls` or keeps, if that is known. */
function meaningsIn(linker, file, source) {
    const lines = source.split("\n");
    return [...usesIn(file)].map(({ line, isCall, term }) => ({
        state: stateOf(linker, file, term, isCall),
        calls: isCall || KEPT.test(lines[line - 1]) ? calledBy(linker, file, term)?.value.node.path : null,
    }));
}

/** What the uses of files mean after all edits of a diff. That is worked out once for all of the edits, and settles most uses. */
export class AllNow {
    constructor(edits, options) {
        this.project = new Project(new Map([...edits.flatMap(({ project }) => [...project.files]), ...edits.map(({ path, now }) => [path, now])]), options);
        this.known = new Map();
    }

    /** The meanings of the uses in a file, in their order. Null when the edit sees the file in another way. */
    of(user, source, { files, loads }) {
        const { linker } = this.project, file = linker.repository.file(user);
        if (!file || this.project.files.get(user) !== files.get(user) || loads.some(([one]) => one === user)) return null;
        if (!this.known.has(user)) this.known.set(user, meaningsIn(linker, file, source));
        return this.known.get(user);
    }
}

/** The uses in one file that the edit broke, as `{ line, name, symbol, reason }`, with the `holder` that had the name. */
function lostUses(edit, user) {
    const { path, before, after, changed, types, allNow, project } = edit, linkers = [before.linker, after.linker], lost = new Map();
    const files = linkers.map(({ repository }) => repository.file(user));
    if (!files[0] || !files[1]) return [];
    if (linkers[0].repository.isInTree(files[0]) !== linkers[1].repository.isInTree(files[1])) return []; // Without its `mod`, nothing compiles the file.
    const source = before.text(user), lines = source.split("\n"), isReady = readyFor(user, source), isEdited = edit.edited.includes(user);
    let known = null;
    const calls = () => (known ??= callsOf(user, before.tree(user)));
    const report = (line, name, symbol, reason, more) => lost.set(`${line} ${name}`, { line, name, symbol, reason, ...more });
    const compare = (line, stateAt, passedAs) => {
        const { missing, holder, hidden, isInherited, from } = stateAt(1), name = (missing ?? hidden)?.split(".").at(-1);
        // What a file did not list before the edit, it still does not have.
        if (!name || (missing && from && isOpen(linkers[1], from) && !isOpen(linkers[0], from))) return;
        const { isFound, node, hidden: wasHidden } = stateAt(0);
        if (!isFound || wasHidden || isReady(name) || (isInherited && canInherit(linkers[0], files[0], node, holder)) || edit.isWritten(name, lastName(holder?.name ?? ""))) return;
        const suffix = suffixOf(node?.id ?? ""), isCase = node && node.id === holder?.id; // What `Mode::Fast` names is a `Mode`.
        report(line, name, isCase ? `${suffix}.${name}` : suffix || name, hidden ? HIDDEN : GONE, { holder, passedAs });
    };
    const shared = allNow?.of(user, source, project), meanings = shared ?? meaningsIn(linkers[1], files[1], source);
    for (const [i, { line, isCall, count, term }] of [...usesIn(files[0])].entries()) {
        const { state, calls: called } = meanings[i];
        // What is missing after all edits is not always missing because of this one.
        if (state.missing || state.hidden) compare(line, (at) => (at && !shared ? state : stateOf(linkers[at], files[at], term, isCall)));
        if (called !== path) continue; // Nothing is certain about a call when it is not known what it runs now.
        const node = calledBy(linkers[0], files[0], term)?.value.node;
        if (node?.path !== path || lost.has(`${line} ${node.name}`)) continue;
        const suffix = suffixOf(node.id), change = changed.get(suffix), name = nameAt(files[0], term);
        const refused = isCall && count >= 0 ? whyRefused(linkers, files, term, count) : null;
        if (refused) { report(line, node.name, suffix, refused); continue; }
        const own = !change ? [] : isCall ? [{ line, all: callsAt(calls(), line, name) ?? [] }] : callsByVariable(calls(), before.tree(user), line, name);
        for (const { line: at, all } of own) {
            const reason = whyUnfit(change, all, { isCounted: isCall && count >= 0, isEdited });
            if (reason) report(at, node.name, suffix, reason);
        }
    }
    const isWithoutDefault = !isTypeScript(user) && losesDefault(edit);
    const isVariable = (name) => files[0].defs[""]?.fields?.[name] !== undefined, targetOf = (specifier) => linkers[0].repository.target(files[0], specifier);
    const takesDefault = ({ isDefault, local, specifier }) => isDefault && !isVariable(local) && targetOf(specifier)?.path === path;
    for (const { line, term, entry, passedAs } of importsOf(before.files.get(user), source)) {
        if (isWithoutDefault && entry && takesDefault(entry)) report(line, "default", "default", GONE);
        compare(line, (at) => (entry ? importState(linkers[at], files[at], entry) : stateOf(linkers[at], files[at], term)), passedAs);
    }
    return [...lost.values(), ...(types.length ? unfitShapes(before, after, user, types) : [])];
}

/** The same for all files with Luau code, which has links of its own. */
function lostLuauUses({ path, before, after, changed, edited, isWritten }) {
    const [was, now] = [before, after].map((project) => new Map(project.files.get(path).nodes.map(({ id, exported }) => [id, exported])));
    const hidden = new Set([...now].filter(([id, exported]) => !exported && was.get(id) !== false).map(([id]) => id));
    const place = ({ source, target, line }) => `${source}:${line}:${lastName(target)}`;
    const left = new Set(after.luauLinks.filter(({ target }) => !hidden.has(target)).map(place)), calls = new Map();
    const callsIn = (file) => {
        if (!calls.has(file)) calls.set(file, callsOf(file, before.tree(file)));
        return calls.get(file);
    };
    const whyLost = ({ source, target, relation, line }) => {
        if (!left.has(place({ source, target, line }))) return isWritten(lastName(target)) ? null : hidden.has(target) ? HIDDEN : GONE;
        const change = relation === "calls" && changed.get(suffixOf(target)), file = fileOf(source);
        return change ? whyUnfit(change, callsIn(file).get(`${line} ${lastName(target)}`) ?? [], { isEdited: edited.includes(file) }) : null;
    };
    return before.luauLinks.filter(({ target }) => target.startsWith(`${path}#`)).flatMap((link) => {
        const { source, target, line } = link, reason = whyLost(link);
        return reason ? [{ file: fileOf(source), line, name: lastName(target), symbol: suffixOf(target), reason }] : [];
    });
}

/** The calls in the edited file itself that do not fit what the edit made of its functions, and the old name of something that it renamed. */
function lostInOwnFile({ path, before, after, changed, isWritten }) {
    const [was, now] = [before, after].map((project) => new Set(project.files.get(path).nodes.map(({ id }) => suffixOf(id))));
    if (!changed.size && [...was].every((suffix) => now.has(suffix))) return []; // It only adds something.
    const lost = new Map(), calls = callsOf(path, after.tree(path));
    const report = (line, symbol, reason) => lost.set(`${line} ${symbol}`, { file: path, line, name: lastName(symbol), symbol, reason });
    const compare = (line, suffix, name) => {
        const change = changed.get(suffix), reason = change && whyUnfit(change, callsAt(calls, line, name) ?? [], { isEdited: true });
        if (reason) report(line, suffix, reason);
    };
    if (LUAU.test(path)) {
        const own = after.luauLinks.filter(({ source, target, relation }) => relation === "calls" && fileOf(source) === path && fileOf(target) === path);
        for (const { target, line } of own) compare(line, suffixOf(target), lastName(target));
        return [...lost.values()];
    }
    const { linker } = after, file = linker.repository.file(path), isReady = readyFor(path, after.text(path));
    // Without a new name in its place, what is gone can have been a stand-in for something that the language has by now.
    const isRenamed = [...now].some((suffix) => !was.has(suffix));
    for (const { line, isCall, count, term } of usesIn(file)) {
        const { missing } = isRenamed && file.terms[term][0] === "name" ? stateOf(linker, file, term) : {};
        if (missing && was.has(missing) && !now.has(missing) && !isReady(missing) && !isWritten(missing) && !(missing in globalThis && /\.[cm]?[jt]sx?$/.test(path))) report(line, missing, GONE);
        const node = isCall && count < 0 ? calledBy(linker, file, term)?.value.node : null;
        if (node?.path === path) compare(line, suffixOf(node.id), nameAt(file, term));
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
    const viaOf = ({ file, holder }) => [...(holder?.kind === "file" ? [holder.path] : []), ...(required.get(file) ?? [])];
    return found.filter((use) => !viaOf(use).some((via) => via !== path && via !== use.file && lost.has(`${via}#${use.name}`)));
}

/**
 * An edit of one file, with the `names` of what can be different for others. An edit that leaves an error in the syntax has none, because it is
 * not done. Null without an index, and for a file with no code. A `project` from an earlier edit saves reading the same files again.
 */
export function readEdit(root, path, beforeText, afterText, project = Project.open(root)) {
    if (!project || !isCodeSourceFile(path)) return null;
    project.read([path]);
    const texts = [beforeText, afterText], [old, now] = texts.map((text) => project.extract(path, text));
    const isUnfinished = hasErrors(now) && !hasErrors(old);
    return { project, path, texts, old, now, isUnfinished, names: isUnfinished ? new Set() : changedNames([old, beforeText], [now, afterText]) };
}

/** Reads the files that can notice an edit. That comes first for all edits of a diff, see `AllNow`. The options are those of `findBrokenUses`. */
export function readUsersOf(edit, { edited = [], users = [], isIndexed = false } = {}) {
    const { project, path, texts, old, now, names } = edit;
    edit.edited = edited;
    if (!names.size) return;
    const near = [...(isIndexed ? [] : edited), ...project.newImports(path, old, now)];
    // Who only calls a function with a literal does not name the type of that.
    const all = new Set([...names, ...old.nodes.filter(takesChanged(old, texts[0], names)).map(({ id }) => suffixOf(id))]);
    project.readUsers(path, all, near, isIndexed ? project.mentioning(path, all) : users);
}

/**
 * The uses that an edit broke, as `{ file, line, name, symbol, reason }`. `symbol` and `reason` make a sentence.
 * - `edited`: other files that changed as well.
 * - `users`: files that used this one before.
 * - `isIndexed`: the index already has the new texts of all files. Then any file that has a changed name in it can be a user.
 * - `allNow`: an `AllNow` for the diff that this edit is a part of.
 */
export function findBrokenUses(change, options = {}) {
    if (!change.edited) readUsersOf(change, options);
    const { project, path, texts, names, edited } = change, { allNow } = options;
    if (!names.size) return [];
    const [before, after] = texts.map((text) => project.with(path, text)), isLuau = LUAU.test(path);
    let isWritten = null;
    const edit = {
        isWritten: (...names) => (isWritten ??= writtenAgain(path, texts, after.tree(path)))(...names),
        path, before, after, names, edited, allNow, project, changed: changedFunctions(path, [before, after], texts, names),
        types: isLuau ? [] : changedTypes(before, after, path, texts, names),
    };
    const lostIn = (user) => [...lostUses(edit, user), ...lostInRunText(edit, user)].map((use) => ({ file: user, ...use }));
    const found = isLuau ? lostLuauUses(edit) : project.users.flatMap(lostIn);
    return [...withoutPassedOn(found.filter(({ file }) => file !== path), path, isLuau ? before.luauLinks : []), ...lostInOwnFile(edit)];
}
