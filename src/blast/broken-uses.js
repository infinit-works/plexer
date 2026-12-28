/**
 * Finds the uses in other files that an edit broke: those that surely meant a definition before the edit, and mean
 * nothing now.
 * That compares the links before and after. What is unknown afterwards, such as the member of a value from a library,
 * is not broken.
 */
import { posix } from "node:path";
import { isCodeSourceFile } from "../graph/source-files.js";
import { ARGUMENTS_SHIFT, USE } from "../graph/types/collect.js";
import { callsAt, callsByVariable, callsOf, functionsOf, misfit, wrongUse } from "./call-fit.js";
import { isExpectedToFail, nameAlone, readyFor } from "./guards.js";
import { canInherit, importState, isOpen, nameAt, stateOf } from "./name-states.js";
import { changedNames, hasErrors, headerAt, rangeOf, typesOf } from "./outline.js";
import { fileOf, lastName, Project, suffixOf } from "./project.js";
import {
    findLuauRemovedFieldUses,
    isLuauAnyReceiver,
    isSealedByBarrelCast,
    isUnmappedRojoServiceCaller,
    removedLuauTypeFields,
} from "./luau-guards.js";
import { findUseInRunText } from "./run-text.js";
import {
    findRustCfgTestFieldUses,
    isInCfgTest,
    isRustItemOptInFeature,
    isRustModuleOptInFeature,
    isRustNewlyCfgTestNode,
    isRustPubUseNarrowed,
    rustCfgTestRanges,
} from "./rust-cfg.js";
import { changedTypes, GONE, isTypeScript, unfitShapes } from "./shape-fit.js";
import { classifyType, langOfPath, wrongCallbackSignature } from "./type-fit.js";
import { isTestPath, pushMap } from "../util/paths.js";
import { plural } from "../util/spans.js";
import { writtenAgain } from "./written-names.js";

const LUAU = /\.luau?$/,
    HIDDEN = "is private now";
/** A line that keeps something in a variable, as in `const run = tools.run;`. */
const KEPT = /\bconst\s+[\w$]+\s*=/;

/**
 * The uses in a file, as `{ line, isCall, count, term }`. `count` is that of the arguments where links go by it,
 * otherwise -1.
 */
function* usesIn(file) {
    for (const uses of Object.values(file?.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            const [line, flags, term] = uses.slice(i, i + 3);
            yield { line, isCall: Boolean(flags & USE.CALL), count: (flags >> ARGUMENTS_SHIFT) - 1, term };
        }
    }
}

/**
 * The names that a file takes from others by an import or passes on, as `{ line }` with the `entry` of an import or its
 * `term`.
 */
function importsOf({ rawEdges }, source) {
    const types = typesOf(rawEdges),
        imports = rawEdges.filter(({ relation, line }) => relation === "imports" && line),
        found = [],
        text = source.split("\n");
    /** The last line of the import that starts here, at most. */
    const endOf = (start) =>
        Math.min(start + 40, ...imports.map(({ line }) => line - 1).filter((line) => line >= start));
    const lineOf = ({ specifier, name }) => {
        const lines = imports.filter((one) => one.specifier === specifier).map(({ line }) => line),
            isIt = new RegExp(nameAlone(name));
        return lines.find((line) => isIt.test(text.slice(line - 1, endOf(line)).join("\n"))) ?? lines[0];
    };
    for (const { relation, specifier, line, exportedName, localName, isDefault } of rawEdges) {
        if (relation !== "reexports" || !exportedName || !localName || types?.defs[""]?.fields?.[exportedName])
            continue;
        found.push({ line, entry: { specifier, name: localName, isDefault }, passedAs: exportedName });
    }
    for (const entry of Object.values(types?.imports ?? {}))
        if (entry.name && !entry.isNamespace) found.push({ line: lineOf(entry), entry });
    // In Rust, an import is a variable of its file.
    for (const term of Object.values(types?.defs[""]?.fields ?? {})) {
        const [op, , name] = types.terms[term];
        if (op === "get")
            found.push({ line: imports.find(({ specifier }) => posix.basename(specifier) === name)?.line, term });
    }
    return found.filter(({ line }) => line);
}

/** Tells for a definition in a text whether it is a function that takes a type which changed. */
function takesChanged({ nodes }, text, names) {
    const types = nodes
            .filter(({ id, kind }) => /^(?:interface|type)$/.test(kind) && names.has(suffixOf(id)))
            .map(({ name }) => name),
        lines = text.split("\n");
    return ({ kind, span }) =>
        types.length > 0 &&
        FUNCTION.test(kind) &&
        types.some((name) => headerAt(lines, rangeOf(span)[0]).includes(name));
}

/**
 * The functions of a file that an edit changed for their callers: `{ old, now }` by the name in the id, with all
 * overloads of each.
 */
function changedFunctions(path, projects, texts, names) {
    const functions = projects.map((project, i) => {
        const file = project.files.get(path),
            hasChangedType = takesChanged(file, texts[i], names),
            found = new Map();
        const wanted = file.nodes.filter(
            (node) => FUNCTION.test(node.kind) && (names.has(suffixOf(node.id)) || hasChangedType(node)),
        );
        const all = wanted.length ? functionsOf(path, project.tree(path)) : [];
        for (const { id, name, span } of wanted) {
            const [start, end] = rangeOf(span),
                last = name.split(".").at(-1);
            const it = all.find((one) => one.name === last && one.line >= start && one.line <= end);
            if (it) pushMap(found, suffixOf(id), it);
        }
        return found;
    });
    return new Map(
        [...functions[0]]
            .filter(([suffix]) => functions[1].has(suffix))
            .map(([suffix, old]) => [suffix, { old, now: functions[1].get(suffix) }]),
    );
}

/**
 * Why a call that fitted a function before the edit does not fit it now, or null. `isCounted` says that links go by the
 * number of arguments, and `isEdited` that the file of the calls changed too.
 */
function whyUnfit(
    { old, now },
    calls,
    { isCounted, isEdited, callerRoot = null, callerPath = "", paramTypeAt = null, returnTypeOfCall = null },
) {
    const ctx = callerRoot ? { callerRoot, callerPath, paramTypeAt, returnTypeOfCall } : null;
    for (const call of calls) {
        if (isExpectedToFail(call.node)) continue;
        const fit = (one) => (isCounted ? null : misfit(one, call)),
            fitted = old.filter((one) => !fit(one));
        if (!fitted.length) continue;
        const isSame = (i) => now.length === old.length && fitted.includes(old[i]);
        const reasons = now.map(
            (one, i) => fit(one) ?? (isSame(i) ? wrongUse(old[i], one, call, isEdited, ctx) : null),
        );
        if (reasons.every(Boolean)) return reasons[0];
    }
    return null;
}

/** Looks up the declared return type classification of a call expression via the linker. */
function callExprReturnType(before, file, callExpr) {
    const line = callExpr.startPosition.row + 1;
    const calledName = callExpr.childForFieldName("function")?.text?.split(/\.|::/).at(-1);
    if (!calledName) return null;
    for (const { line: useLine, isCall, term } of usesIn(file)) {
        if (!isCall || useLine !== line) continue;
        const target = calledBy(before.linker, file, term)?.value?.node;
        if (!target || !FUNCTION.test(target.kind) || !before.files.has(target.path)) continue;
        const last = target.name.split(".").at(-1);
        if (last !== calledName) continue;
        const [start, end] = rangeOf(target.span);
        const fn = functionsOf(target.path, before.tree(target.path)).find(
            (one) => one.name === last && one.line >= start && one.line <= end,
        );
        if (fn?.returnType) return classifyType(fn.returnType, langOfPath(target.path), fn.root);
    }
    return null;
}

/** Looks up the written parameter AST type node at `argIdx` of an outer call expression via the linker. */
function outerParamTypeNode(before, user, file, outerCall, argIdx) {
    const line = outerCall.startPosition.row + 1;
    for (const { line: useLine, isCall, term } of usesIn(file)) {
        if (!isCall || useLine !== line) continue;
        const target = calledBy(before.linker, file, term)?.value?.node;
        if (!target || !FUNCTION.test(target.kind) || !before.files.has(target.path)) continue;
        const [start, end] = rangeOf(target.span);
        const last = target.name.split(".").at(-1);
        const fn = functionsOf(target.path, before.tree(target.path)).find(
            (one) => one.name === last && one.line >= start && one.line <= end,
        );
        if (!fn) continue;
        const param = fn.signature.places[argIdx] ?? (fn.signature.isOpen ? fn.signature.places.at(-1) : null);
        if (param?.type) return { typeNode: param.type, root: fn.root, path: target.path };
        // Also inspect variadic parameter type (e.g. Go `Use(middlewares ...func(http.Handler) http.Handler)`).
        if (fn.signature.isOpen) {
            const targetRoot = before.tree(target.path);
            let foundType = null;
            const walk = (n) => {
                if (foundType) return;
                if (n.startPosition.row + 1 >= start && n.startPosition.row + 1 <= end) {
                    if (n.type === "variadic_parameter_declaration") {
                        foundType = n.childForFieldName("type") ?? n.namedChildren.at(-1);
                        return;
                    }
                }
                for (const c of n.namedChildren) walk(c);
            };
            if (targetRoot) walk(targetRoot);
            if (foundType) return { typeNode: foundType, root: targetRoot, path: target.path };
        }
    }
    return null;
}

/** Checks if a changed function passed by value as an argument (`r.Use(CleanPath)`) no longer fits the callback type. */
function checkCallbackPass(before, user, file, line, name, change, calls, callerRoot) {
    if (!change || change.old.length !== 1 || change.now.length !== 1) return null;
    const lang = langOfPath(user);
    for (const call of calls.get(String(line)) ?? []) {
        const idx = call.args.findIndex(
            (arg) =>
                (arg.type === "identifier" && arg.text === name) ||
                ((arg.type === "selector_expression" || arg.type === "member_expression") &&
                    arg.text.split(".").at(-1) === name),
        );
        if (idx < 0) continue;
        const paramInfo = outerParamTypeNode(before, user, file, call.node, idx);
        if (!paramInfo) continue;
        const reason = wrongCallbackSignature(change.old[0], change.now[0], paramInfo.typeNode, lang, paramInfo.root);
        if (reason) return reason;
    }
    return null;
}

const FUNCTION = /^(?:function|method)$/,
    CONSTRUCTORS = ["__init__", "constructor", "__construct", "initialize", "init"];

/** The functions that a call can run, for a class its constructors. Null for what is not known. */
function calledBy(linker, file, term) {
    const { evaluator, repository } = linker,
        value = evaluator.evaluate(file, term);
    if (!value?.node || value.isInstance || linker.isGuess(value, file) || linker.isGuess(value.receiver, file))
        return null;
    if (!/^(?:class|struct|record|enum)$/.test(value.node.kind))
        return { value, of: (count) => evaluator.accepting(value, count) };
    const { node } = value,
        type = { node, isInstance: true },
        own = repository.members(node).filter(({ name }) => name === node.name);
    const inherited = () =>
        CONSTRUCTORS.map((name) => evaluator.memberOfClass(type, name) && evaluator.membersOf(type, name)).find(
            (one) => one?.length,
        );
    const all = own.length ? own : inherited();
    return all
        ? {
              value: { node: all[0], name: node.name },
              of: (count) => all.filter((one) => evaluator.choice.accepts(one, count)),
          }
        : null;
}

/**
 * Why no overload of what is called takes this number of arguments any more, or null. That is known where links go by
 * the number.
 */
function whyRefused(linkers, files, term, count) {
    const [called, now] = linkers.map((linker, i) => calledBy(linker, files[i], term));
    if (!called || !now || !FUNCTION.test(now.value.node.kind) || !called.of(count)?.length || now.of(count)?.length)
        return null;
    const { evaluator, repository } = linkers[1],
        { node, owner } = now.value;
    if (/\.rs$/.test(node.path) && repository.node(`${node.id}~2`)) return null; // `#[cfg]` picks one of them.
    const { params = [], arity } = evaluator.facts(node);
    const [least, most] = (arity || [params.length, params.length]).map(
        (one) => one - evaluator.choice.receiverCount(node, owner),
    );
    if (count >= least && count <= most) return "takes other arguments"; // They can have other names.
    return count < least
        ? `needs ${plural(least, "argument")}, not ${count}`
        : `takes ${plural(most, "argument")}, not ${count}`;
}

/** The names of the edited file that another one uses in code which it runs as text. */
function lostInRunText({ path, after, names }, user) {
    const read = (file) => (after.files.has(file) || after.known.has(file) ? after.text(file) : null);
    return [...names]
        .filter((name) => name && !name.includes("."))
        .flatMap((name) => {
            const line = findUseInRunText(after.text(user), user, path, name, read);
            return line ? [{ line, name, symbol: name, reason: GONE }] : [];
        });
}

/**
 * Whether an edit takes the default export from a file with `export` statements. What `import store from` gives for
 * others is up to Node or the bundler.
 */
function losesDefault({ path, before, after }) {
    const [was, now] = [before, after].map(
        ({ files }) => typesOf(files.get(path).rawEdges)?.defs[""]?.exports?.default !== undefined,
    );
    const text = after.text(path);
    return was && !now && /^\s*export\b/m.test(text) && !/(?<![\w$.])(?:module\.)?exports\s*[.=[]/.test(text);
}

/** Checks call-site, callback-pass, and `#[cfg(test)]` breakage for one use entry in `user`. */
function checkUseSite(ctx, { line, isCall, count, term }) {
    const {
        edit,
        user,
        linkers,
        files,
        lines,
        isRust,
        isEdited,
        rustTestRanges,
        pathBeforeLines,
        pathAfterLines,
        callerRoot,
        calls,
        lost,
        compare,
        report,
        paramTypeAt,
        returnTypeOfCall,
    } = ctx;
    const { path, before, changed } = edit;
    compare(line, (at) => stateOf(linkers[at], files[at], term, isCall));
    if (isRust && !isTestPath(user) && !isInCfgTest(line, rustTestRanges)) {
        const st0 = stateOf(linkers[0], files[0], term, isCall);
        if (
            st0.isFound &&
            isRustNewlyCfgTestNode(st0.node, linkers[1].repository, path, pathBeforeLines, pathAfterLines, rangeOf)
        ) {
            const suffix = suffixOf(st0.node.id);
            report(line, lastName(suffix), suffix, HIDDEN);
            return;
        }
    }
    const node =
        isCall || KEPT.test(lines[line - 1]) || changed.size > 0
            ? calledBy(linkers[0], files[0], term)?.value.node
            : null;
    if (node?.path !== path || lost.has(`${line} ${node.name}`)) return;
    const suffix = suffixOf(node.id),
        change = changed.get(suffix),
        name = nameAt(files[0], term);
    if (!isCall && !KEPT.test(lines[line - 1])) {
        if (!isEdited && change) {
            const cbReason = checkCallbackPass(before, user, files[0], line, name, change, calls(), callerRoot);
            if (cbReason) report(line, node.name, suffix, cbReason);
        }
        return;
    }
    const refused = isCall && count >= 0 ? whyRefused(linkers, files, term, count) : null;
    if (refused) {
        report(line, node.name, suffix, refused);
        return;
    }
    const own = !change
        ? []
        : isCall
          ? [{ line, all: callsAt(calls(), line, name) ?? [] }]
          : callsByVariable(calls(), callerRoot, line, name);
    for (const { line: at, all } of own) {
        const reason = whyUnfit(change, all, {
            isCounted: isCall && count >= 0,
            isEdited,
            callerRoot,
            callerPath: user,
            paramTypeAt,
            returnTypeOfCall,
        });
        if (reason) report(at, node.name, suffix, reason);
    }
}

/** Checks import and re-export breakages (missing names, removed default export, narrowed Rust `pub use`). */
function checkImportUses(ctx) {
    const { edit, user, source, lines, linkers, files, isRust, compare, report } = ctx;
    const { path, before } = edit;
    const isWithoutDefault = !isTypeScript(user) && losesDefault(edit);
    const isVariable = (name) => files[0].defs[""]?.fields?.[name] !== undefined,
        targetOf = (specifier) => linkers[0].repository.target(files[0], specifier);
    const takesDefault = ({ isDefault, local, specifier }) =>
        isDefault && !isVariable(local) && targetOf(specifier)?.path === path;
    for (const { line, term, entry, passedAs } of importsOf(before.files.get(user), source)) {
        if (isWithoutDefault && entry && takesDefault(entry)) report(line, "default", "default", GONE);
        compare(
            line,
            (at) => (entry ? importState(linkers[at], files[at], entry) : stateOf(linkers[at], files[at], term)),
            passedAs,
        );
        if (!isRust) continue;
        const st0 = entry ? importState(linkers[0], files[0], entry) : stateOf(linkers[0], files[0], term);
        if (isRustPubUseNarrowed(lines[line - 1], st0.node, linkers[1].repository, path)) {
            const suffix = suffixOf(st0.node.id);
            report(line, lastName(suffix), suffix, HIDDEN);
        }
    }
}

/**
 * The uses in one file that the edit broke, as `{ line, name, symbol, reason }`, with the `holder` that had the name.
 */
function lostUses(edit, user) {
    const { path, before, after, types } = edit,
        linkers = [before.linker, after.linker],
        lost = new Map();
    const files = linkers.map(({ repository }) => repository.file(user));
    if (!files[0]) return [];
    // Without its `mod`, nothing compiles the file.
    if (linkers[0].repository.isInTree(files[0]) !== linkers[1].repository.isInTree(files[1])) return [];
    const isRust = path.endsWith(".rs") && user.endsWith(".rs");
    const root = before.options?.root;
    // Skip Rust modules only compiled under opt-in non-default Cargo features (`#[cfg(feature = "...")]`).
    if (isRust && isRustModuleOptInFeature(root, before, user)) return [];
    const source = before.text(user),
        lines = source.split("\n"),
        isReady = readyFor(user, source),
        isEdited = edit.edited.includes(user);
    const rustTestRanges = isRust ? rustCfgTestRanges(source) : [];
    const pathBeforeText = isRust ? before.text(path) : "",
        pathAfterText = isRust ? after.text(path) : "";
    let known = null;
    const calls = () => (known ??= callsOf(user, before.tree(user)));
    const report = (line, name, symbol, reason, more) =>
        lost.set(`${line} ${name}`, { line, name, symbol, reason, ...more });
    const compare = (line, stateAt, passedAs) => {
        const { missing, holder, hidden, isInherited, from } = stateAt(1),
            name = (missing ?? hidden)?.split(".").at(-1);
        // What a file did not list before the edit, it still does not have.
        if (!name || (missing && from && isOpen(linkers[1], from) && !isOpen(linkers[0], from))) return;
        const { isFound, node, hidden: wasHidden } = stateAt(0);
        const holderName = holder?.kind === "file" ? "" : lastName(holder?.name ?? "");
        if (
            !isFound ||
            wasHidden ||
            isReady(name) ||
            (isInherited && canInherit(linkers[0], files[0], node, holder)) ||
            edit.isWritten(name, holderName)
        )
            return;
        if (isRust && node?.path === path && node.span) {
            const [start] = rangeOf(node.span);
            if (isRustItemOptInFeature(root, path, pathBeforeText, start)) return;
        }
        const suffix = suffixOf(node?.id ?? ""),
            isCase = node && node.id === holder?.id;
        report(line, name, isCase ? `${suffix}.${name}` : suffix || name, hidden ? HIDDEN : GONE, { holder, passedAs });
    };
    const ctx = {
        edit,
        user,
        source,
        lines,
        linkers,
        files,
        isRust,
        isEdited,
        rustTestRanges,
        pathBeforeLines: isRust ? pathBeforeText.split("\n") : [],
        pathAfterLines: isRust ? pathAfterText.split("\n") : [],
        callerRoot: before.tree(user),
        calls,
        lost,
        compare,
        report,
        paramTypeAt: (outerCall, argIdx) => {
            const info = outerParamTypeNode(before, user, files[0], outerCall, argIdx);
            return info ? classifyType(info.typeNode, langOfPath(info.path), info.root) : null;
        },
        returnTypeOfCall: (callExpr) => callExprReturnType(before, files[0], callExpr),
    };
    for (const use of usesIn(files[0])) checkUseSite(ctx, use);
    checkImportUses(ctx);
    if (isRust && !isTestPath(user)) {
        for (const { line, name, symbol } of findRustCfgTestFieldUses(
            source,
            rustTestRanges,
            pathBeforeText,
            pathAfterText,
            after.files.get(path).nodes,
        ))
            report(line, name, symbol, HIDDEN);
    }
    return [...lost.values(), ...(types.length ? unfitShapes(before, after, user, types) : [])];
}

/** The same for all files with Luau code, which has links of its own. */
function lostLuauUses({ path, before, after, changed, edited, isWritten }) {
    const [was, now] = [before, after].map(
        (project) => new Map(project.files.get(path).nodes.map(({ id, exported }) => [id, exported])),
    );
    const hidden = new Set([...now].filter(([id, exported]) => !exported && was.get(id) !== false).map(([id]) => id));
    const place = ({ source, target, line }) => `${source}:${line}:${lastName(target)}`;
    const left = new Set(after.luauLinks.filter(({ target }) => !hidden.has(target)).map(place)),
        calls = new Map(),
        unmappedCache = new Map();
    const callsIn = (file) => {
        if (!calls.has(file)) calls.set(file, callsOf(file, before.tree(file)));
        return calls.get(file);
    };
    const isUnmapped = (file) => {
        if (!unmappedCache.has(file))
            unmappedCache.set(file, isUnmappedRojoServiceCaller(before.options?.root, before, file));
        return unmappedCache.get(file);
    };
    const whyLost = ({ source, target, relation, line }) => {
        const fnName = lastName(target);
        if (!left.has(place({ source, target, line }))) {
            const suffix = suffixOf(target),
                holder = suffix.includes(".") ? suffix.split(".").slice(0, -1).at(-1) : "";
            return isWritten(fnName, holder) ? null : hidden.has(target) ? HIDDEN : GONE;
        }
        const change = relation === "calls" && changed.get(suffixOf(target)),
            file = fileOf(source);
        if (!change) return null;
        // Skip signature warnings when caller reaches `target` only through a type-cast (`::`) barrel re-export
        // or through an unmapped Roblox DataModel service require under `default.project.json`.
        if (isSealedByBarrelCast(before, file, path, fnName) || isUnmapped(file)) return null;
        const fileText = before.text(file);
        const siteCalls = (callsIn(file).get(`${line} ${fnName}`) ?? []).filter((c) => !isLuauAnyReceiver(fileText, c));
        return siteCalls.length
            ? whyUnfit(change, siteCalls, {
                  isEdited: edited.includes(file),
                  callerRoot: before.tree(file),
                  callerPath: file,
              })
            : null;
    };
    const linkBreaks = before.luauLinks
        .filter(({ target }) => target.startsWith(`${path}#`))
        .flatMap((link) => {
            const { source, target, line } = link,
                reason = whyLost(link);
            return reason
                ? [{ file: fileOf(source), line, name: lastName(target), symbol: suffixOf(target), reason }]
                : [];
        });
    const removedTypes = removedLuauTypeFields(before.text(path), after.text(path));
    const fieldBreaks = removedTypes.length
        ? findLuauRemovedFieldUses(before, path, before.text(path), removedTypes)
        : [];
    return [...linkBreaks, ...fieldBreaks];
}

/**
 * The calls in the edited file itself that do not fit what the edit made of its functions, and the old name of
 * something that it renamed.
 */
function lostInOwnFile({ path, before, after, changed, isWritten }) {
    const [was, now] = [before, after].map(
        (project) => new Set(project.files.get(path).nodes.map(({ id }) => suffixOf(id))),
    );
    if (!changed.size && [...was].every((suffix) => now.has(suffix))) return []; // It only adds something.
    const lost = new Map(),
        calls = callsOf(path, after.tree(path));
    const report = (line, symbol, reason) =>
        lost.set(`${line} ${symbol}`, { file: path, line, name: lastName(symbol), symbol, reason });
    const compare = (line, suffix, name) => {
        const change = changed.get(suffix),
            reason = change && whyUnfit(change, callsAt(calls, line, name) ?? [], { isEdited: true });
        if (reason) report(line, suffix, reason);
    };
    if (LUAU.test(path)) {
        const own = after.luauLinks.filter(
            ({ source, target, relation }) =>
                relation === "calls" && fileOf(source) === path && fileOf(target) === path,
        );
        for (const { target, line } of own) compare(line, suffixOf(target), lastName(target));
        return [...lost.values()];
    }
    const { linker } = after,
        file = linker.repository.file(path),
        isReady = readyFor(path, after.text(path));
    // Without a new name in its place, what is gone can have been a stand-in for something that the language has by
    // now.
    const isRenamed = [...now].some((suffix) => !was.has(suffix));
    for (const { line, isCall, count, term } of usesIn(file)) {
        const { missing } = isRenamed && file.terms[term][0] === "name" ? stateOf(linker, file, term) : {};
        if (
            missing &&
            was.has(missing) &&
            !now.has(missing) &&
            !isReady(missing) &&
            !isWritten(missing) &&
            !(missing in globalThis && /\.[cm]?[jt]sx?$/.test(path))
        )
            report(line, missing, GONE);
        const node = isCall && count < 0 ? calledBy(linker, file, term)?.value.node : null;
        if (node?.path === path) compare(line, suffixOf(node.id), nameAt(file, term));
    }
    return [...lost.values()];
}

/**
 * Leaves out the uses of a name that another file only passes on, as with `export { save } from "./store"` or a Rust
 * crate root `pub use`. There, the name is broken in one place. A Luau file goes through each such file that it
 * requires.
 */
function withoutPassedOn(found, path, luauLinks) {
    const lost = new Set(found.map(({ file, name, passedAs }) => `${file}#${passedAs ?? name}`)),
        required = new Map();
    const brokenRustRoots = path.endsWith(".rs")
        ? new Map(
              found
                  .filter(({ file }) => /(?:^|\/)lib\.rs$/.test(file) && file !== path)
                  .map(({ file, name, symbol }) => [file, new Set([name, symbol.split(".")[0]])]),
          )
        : null;
    if (brokenRustRoots?.size) {
        for (const { file, name, symbol } of found) {
            const set = brokenRustRoots.get(file);
            if (set) {
                set.add(name);
                set.add(symbol.split(".")[0]);
            }
        }
    }
    for (const { source, target, relation } of luauLinks)
        if (relation === "imports") pushMap(required, fileOf(source), target);
    const viaOf = ({ file, holder }) => [
        ...(holder?.kind === "file" ? [holder.path] : []),
        ...(required.get(file) ?? []),
    ];
    return found.filter((use) => {
        if (viaOf(use).some((via) => via !== path && via !== use.file && lost.has(`${via}#${use.name}`))) return false;
        if (brokenRustRoots?.size && use.file.endsWith(".rs")) {
            const rootSym = use.symbol.split(".")[0];
            for (const [libFile, syms] of brokenRustRoots) {
                if (
                    libFile !== use.file &&
                    !use.file.startsWith(posix.dirname(libFile) + "/") &&
                    (syms.has(use.name) || syms.has(rootSym))
                )
                    return false;
            }
        }
        return true;
    });
}

/**
 * An edit of one file, with the `names` of what can be different for others. An edit that leaves an error in the syntax
 * has none, because it is not done. Null without an index, and for a file with no code. A `project` from an earlier
 * edit saves reading the same files again.
 */
export function readEdit(root, path, beforeText, afterText, project = Project.open(root)) {
    if (!project || !isCodeSourceFile(path)) return null;
    project.read([path]);
    const texts = [beforeText, afterText],
        [old, now] = texts.map((text) => project.extract(path, text));
    const isUnfinished = hasErrors(now) && !hasErrors(old);
    return {
        project,
        path,
        texts,
        old,
        now,
        isUnfinished,
        names: isUnfinished ? new Set() : changedNames([old, beforeText], [now, afterText]),
    };
}

/**
 * The uses that an edit broke, as `{ file, line, name, symbol, reason }`. `symbol` and `reason` make a sentence.
 * - `edited`: other files that changed as well.
 * - `users`: files that used this one before.
 * - `isIndexed`: the index already has the new texts of all files. Then any file that has a changed name in it can be a
 *   user.
 */
export function findBrokenUses(
    { project, path, texts, old, now, names },
    { edited = [], users = [], isIndexed = false } = {},
) {
    if (!names.size) return [];
    const near = [...(isIndexed ? [] : edited), ...project.newImports(path, old, now)];
    // Who only calls a function with a literal does not name the type of that.
    const all = new Set([
        ...names,
        ...old.nodes.filter(takesChanged(old, texts[0], names)).map(({ id }) => suffixOf(id)),
    ]);
    const isKnown = isIndexed || project.has(path, texts[1]);
    const nowSuffixes = new Set(now.nodes.map(({ id }) => suffixOf(id)));
    const removedNames = new Set(
        old.nodes
            .map(({ id }) => suffixOf(id))
            .filter((suffix) => suffix && all.has(suffix) && !nowSuffixes.has(suffix)),
    );
    project.readUsers(path, all, near, users, isKnown ? project.mentioning(path, all, removedNames) : []);
    const [before, after] = texts.map((text) => project.with(path, text)),
        isLuau = LUAU.test(path);
    let isWritten = null;
    const edit = {
        isWritten: (...names) => (isWritten ??= writtenAgain(path, texts, after.tree(path)))(...names),
        path,
        before,
        after,
        names,
        edited,
        changed: changedFunctions(path, [before, after], texts, names),
        types: isLuau ? [] : changedTypes(before, after, path, texts, names),
    };
    const lostIn = (user) =>
        [...lostUses(edit, user), ...lostInRunText(edit, user)].map((use) => ({ file: user, ...use }));
    const found = isLuau ? lostLuauUses(edit) : project.users.flatMap(lostIn);
    return [
        ...withoutPassedOn(
            found.filter(({ file }) => file !== path),
            path,
            isLuau ? before.luauLinks : [],
        ),
        ...lostInOwnFile(edit),
    ];
}
