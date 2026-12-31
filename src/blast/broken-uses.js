/**
 * Finds the uses in other files that an edit broke: those that surely meant a definition before the edit, and mean
 * nothing now.
 * That compares the links before and after. What is unknown afterwards, such as the member of a value from a library,
 * is not broken.
 */
import { posix } from "node:path";
import { isCodeSourceFile } from "../graph/source-files.js";
import { ARGUMENTS_SHIFT, USE } from "../graph/types/collect.js";
import { field, named } from "../graph/types/nodes.js";
import {
    callsAt,
    callsByVariable,
    callsOf,
    functionsOf,
    isIdentityPythonDecorator,
    KEEPS_PARAMETERS,
    misfit,
    pythonRecordConstructors,
    wrongUse,
} from "./call-fit.js";
import { isExpectedToFail, nameAlone, readyFor } from "./guards.js";
import { answersAll, canInherit, importState, isOpen, nameAt, stateOf } from "./name-states.js";
import { barrelAliasedTypes, changedNames, hasErrors, headerAt, rangeOf, typesOf } from "./outline.js";
import { fileOf, lastName, Project, suffixOf } from "./project.js";
import {
    defaultReturnedLuauFunction,
    findLuauRemovedFieldUses,
    isLuauAnyReceiver,
    isLuauFalseGoneUse,
    isSealedByBarrelCast,
    isUnmappedRojoServiceCaller,
    removedLuauTypeFields,
} from "./luau-guards.js";
import { findUseInRunText } from "./run-text.js";
import {
    findRustCfgTestFieldUses,
    findRustExternCrateAliasUses,
    isInCfgTest,
    isRustFieldNewlyHidden,
    isRustItemOptInFeature,
    isRustModuleOptInFeature,
    isRustNewlyCfgTestNode,
    isRustPubUseNarrowed,
    narrowedRustStructFields,
    removedRustExternCrateAliases,
    rustCfgTestRanges,
    rustCratePrefix,
} from "./rust-cfg.js";
import {
    changedTypes,
    GONE,
    goStructFieldTypeChanges,
    isGoUntypedLitForExternalNominal,
    isOnlyInTsSpreadLiteral,
    isTypeScript,
    pyTypedDictChanges,
    tsIndexSigTypeNames,
    unfitShapes,
} from "./shape-fit.js";
import {
    classifyEvaluatorValue,
    classifyType,
    fitsCategory,
    hasExplicitNonNonePythonField,
    isArgTypeBroken,
    isPythonNonNoneFieldAssign,
    langOfPath,
    narrowedPythonNoneFields,
    rustStructFieldTypeByName,
    typeOfArg,
    wrongCallbackSignature,
} from "./type-fit.js";
import {
    checkClassImplAsyncField,
    checkTypedVarCallbackAssign,
    findTsTagComparisonBreak,
    isTsForbiddenNullAssign,
    isTsReadonlyMutation,
    isTsRuntimeValueSite,
    narrowedNonNullTsFields,
    narrowedTsPropTypes,
    newlyOmittedTypeKeys,
    newlyReadonlyTsFields,
    newlyTypeOnlyExports,
    removedTsUnionTags,
    tsAssignedExprOnLine,
} from "./ts-fit.js";
import { changedExportedConstTypes, checkExportedConstUses } from "./lang/const-drift.js";
import {
    checkRustEnumExhaustivenessUses,
    checkTsDiscUnionSwitchUses,
    rustEnumExhaustivenessChanges,
    tsDiscUnionExhaustivenessChanges,
} from "./lang/exhaustiveness-drift.js";
import { checkGoPtrReceiverUses, goValueToPointerReceivers } from "./lang/go-drift.js";
import { checkNullableReturnUses, nullableReturnTightenings } from "./lang/return-nullable-drift.js";
import {
    checkRustMutabilityUses,
    checkRustVisibilityUses,
    rustMutabilityTightenings,
    rustVisibilityNarrowings,
} from "./lang/rust-mut-vis-drift.js";
import {
    checkRemovedOverloadUses,
    checkTsOptToReqUses,
    removedOverloadChanges,
    tsOptToReqProps,
} from "./lang/ts-opt-overload-drift.js";
import {
    checkPyAllRemovalUses,
    checkPyCallableAliasUses,
    checkPyDecoratorReturnArityUses,
    checkPyGetattrUses,
    checkPyPropertyFlipUses,
    collectPyAliasContainerAttrs,
    pyAllRemovals,
    pyDecoratorReturnArityChanges,
    pyGetattrDrift,
    pyPropertyFlips,
    widenedPyCallableAliases,
} from "./lang/py-drift.js";
import {
    checkRustLostDeriveUses,
    checkRustResultAliasUses,
    lostRustDerivedTraits,
    rustResultAliasChanges,
} from "./lang/rust-drift.js";
import {
    checkAsConstWideningUses,
    checkTsCallableReturnUses,
    checkTsDiscriminatedUnionUses,
    checkTsPoisonedGenericCallers,
    tsCrossFileGenericArityMismatches,
    tsDiscriminatedUnionNarrowings,
    widenedAsConstStringArrays,
    widenedTsCallableReturnTypes,
} from "./lang/ts-drift.js";
import { isTestPath, pushMap } from "../util/paths.js";
import { escapeRegExp, plural } from "../util/spans.js";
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
            yield {
                line,
                flags,
                isCall: Boolean(flags & USE.CALL),
                isType: Boolean(flags & USE.TYPE),
                count: (flags >> ARGUMENTS_SHIFT) - 1,
                term,
            };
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

/** Tells for a definition in a text whether it is a function or class that uses a type which changed (1-hop through container types). */
function takesChanged({ nodes }, text, names) {
    const typeSet = new Set(
        nodes
            .filter(({ id, kind }) => /^(?:interface|type)$/.test(kind) && names.has(suffixOf(id)))
            .map(({ name }) => name),
    );
    const lines = text.split("\n");
    if (typeSet.size) {
        // 1-hop: include same-file types/interfaces that wrap a changed type (e.g. `type Plan = { items: { Item } }`).
        const initial = [...typeSet];
        for (const { kind, name, span } of nodes) {
            if (!/^(?:interface|type)$/.test(kind) || typeSet.has(name)) continue;
            const [start, end] = rangeOf(span);
            const slice = lines.slice(start - 1, Math.min(end, start + 60)).join("\n");
            if (initial.some((t) => slice.includes(t))) typeSet.add(name);
        }
    }
    const types = [...typeSet];
    return ({ kind, span }) => {
        if (!types.length) return false;
        if (FUNCTION.test(kind)) return types.some((name) => headerAt(lines, rangeOf(span)[0]).includes(name));
        if (kind === "class" || kind === "field" || kind === "variable" || kind === "constant") {
            const [start, end] = rangeOf(span);
            const slice = lines.slice(start - 1, Math.min(end, start + 60)).join("\n");
            return types.some((name) => slice.includes(name));
        }
        return false;
    };
}

/** Unwraps `isWrapped` for Python functions whose non-builtin decorators are all identity-typed (`def dec(f: F) -> F`). */
function unwrapIdentityPythonDecorators(project, path, fn) {
    if (!fn.isWrapped || fn.lang !== "py" || !fn.decorators?.length) return fn;
    const sameFileFns = functionsOf(path, project.tree(path));
    const file = project.linker.repository.file(path);
    const resolvesIdentity = (decText) => {
        if (KEEPS_PARAMETERS.test(decText)) return true;
        // Only bare `@ident` (no call arguments) can be proven an identity decorator.
        const m = /^@([A-Za-z_]\w*)$/.exec(decText.trim());
        if (!m) return false;
        const decName = m[1];
        const local = sameFileFns.find((one) => one.name === decName);
        if (local) return isIdentityPythonDecorator(local);
        const imported = file?.imports.get(decName);
        if (!imported) return false;
        const target = project.linker.repository.imported(project.linker.evaluator, file, imported)?.node;
        if (!target || !project.files.has(target.path)) return false;
        const targetFn = functionsOf(target.path, project.tree(target.path)).find(
            (one) => one.name === lastName(target.name),
        );
        return isIdentityPythonDecorator(targetFn);
    };
    return fn.decorators.every(resolvesIdentity) ? { ...fn, isWrapped: false } : fn;
}

/**
 * The functions of a file that an edit changed for their callers: `{ old, now }` by the name in the id, with all
 * overloads of each.
 */
function changedFunctions(path, projects, texts, names) {
    const isTs = isTypeScript(path);
    const functions = projects.map((project, i) => {
        const file = project.files.get(path),
            hasChangedType = takesChanged(file, texts[i], names),
            found = new Map();
        const isCallableNode = (node) =>
            FUNCTION.test(node.kind) || (isTs && /^(?:variable|constant)$/.test(node.kind));
        const wanted = file.nodes.filter(
            (node) => isCallableNode(node) && (names.has(suffixOf(node.id)) || hasChangedType(node)),
        );
        const all = wanted.length || isTs ? functionsOf(path, project.tree(path)) : [];
        for (const { id, name, span } of wanted) {
            const [start, end] = rangeOf(span),
                last = name.split(".").at(-1),
                isTop = !suffixOf(id).includes(".");
            const matches = all.filter(
                (one) =>
                    !one.isPropFn &&
                    one.name === last &&
                    ((one.line >= start && one.line <= end) ||
                        (isTs &&
                            one.isOverloadDecl &&
                            one.line < start &&
                            start - one.line <= 40 &&
                            (!isTop ||
                                one.declNode?.parent?.type === "program" ||
                                one.declNode?.parent?.type === "export_statement"))),
            );
            for (const it of matches) pushMap(found, suffixOf(id), unwrapIdentityPythonDecorators(project, path, it));
        }
        // Include TS callable property signatures (`requestIP?: (req: Request) => ...`) on changed interfaces/types.
        if (isTs) {
            for (const it of all) {
                if (!it.isPropFn || !it.ownerName) continue;
                const key = `${it.ownerName}.${it.name}`;
                if (names.has(it.ownerName) || names.has(key)) pushMap(found, key, it);
            }
        }
        // In TypeScript and Python, when overload signatures exist alongside an implementation body, callers only match the overloads.
        if (isTs || /\.pyi?$/.test(path)) {
            for (const [suffix, list] of found) {
                if (
                    list.length > 1 &&
                    list.some((one) => one.isOverloadDecl) &&
                    list.some((one) => !one.isOverloadDecl)
                ) {
                    found.set(
                        suffix,
                        list.filter((one) => one.isOverloadDecl),
                    );
                }
            }
        }
        return found;
    });
    const out = new Map(
        [...functions[0]]
            .filter(([suffix]) => functions[1].has(suffix))
            .map(([suffix, old]) => [suffix, { old, now: functions[1].get(suffix) }]),
    );
    // Deleted class constructor on a class with no superclass reverts to an implicit 0-arg constructor.
    const afterRepo = projects[1].linker.repository,
        afterEval = projects[1].linker.evaluator;
    for (const [suffix, old] of functions[0]) {
        if (functions[1].has(suffix) || !CONSTRUCTORS.includes(lastName(suffix)) || !suffix.includes(".")) continue;
        const ownerSuffix = suffix.slice(0, suffix.lastIndexOf("."));
        const clsNode = afterRepo.node(`${path}#${ownerSuffix}`);
        if (!clsNode || clsNode.kind !== "class" || /\babstract\b/.test(clsNode.signature ?? "")) continue;
        if (old[0]?.isLoose) continue;
        const clsVal = { node: clsNode, isInstance: true };
        if (afterEval.parents(clsNode).length || afterEval.outsideParents(clsVal).length) continue;
        out.set(suffix, {
            old,
            now: [
                {
                    ...old[0],
                    signature: { places: [], onlyByName: [], isOpen: false, takesNames: false },
                    isWrapped: false,
                },
            ],
        });
    }
    // Synthesize virtual constructors for changed Python `@dataclass` and `NamedTuple` classes.
    if (/\.pyi?$/.test(path)) {
        const oldCtors = pythonRecordConstructors(path, projects[0].tree(path));
        const newCtors = pythonRecordConstructors(path, projects[1].tree(path));
        const isChanged = (cls) => [...names].some((n) => n === cls || n.startsWith(`${cls}.`));
        for (const [clsName, oldCtor] of oldCtors) {
            const newCtor = newCtors.get(clsName);
            if (!newCtor || !isChanged(clsName) || out.has(clsName)) continue;
            out.set(clsName, { old: [oldCtor], now: [newCtor] });
        }
    }
    return out;
}

/** True when all positional args of `call` are compatible with `fn`'s parameter types (used to narrow overload sets). */
function fitsArgTypes(fn, call, ctx) {
    const lang = fn.lang || "";
    if (!lang || !ctx?.callerRoot) return true;
    const fCtx = ctx.before && ctx.editedPath ? { project: ctx.before, path: ctx.editedPath, depth: 0 } : null;
    for (let i = 0; i < call.args.length; i++) {
        const param = fn.signature.places[i];
        if (!param?.type) continue;
        const argCls = typeOfArg(call.args[i], call.node, lang, ctx.callerRoot, ctx);
        if (!argCls) continue;
        const paramCls = classifyType(param.type, lang, fn.root, new Set(), fCtx);
        if (paramCls && !fitsCategory(argCls, paramCls, lang, ctx)) return false;
    }
    return true;
}

/**
 * Why a call that fitted a function before the edit does not fit it now, or null. `isCounted` says that links go by the
 * number of arguments, and `isEdited` that the file of the calls changed too.
 */
function whyUnfit(
    { old, now },
    calls,
    {
        isCounted,
        isEdited,
        callerRoot = null,
        callerPath = "",
        paramTypeAt = null,
        returnTypeOfCall = null,
        evalExprType = null,
        typeCtx = null,
    },
) {
    const ctx = callerRoot ? { ...typeCtx, callerRoot, callerPath, paramTypeAt, returnTypeOfCall, evalExprType } : null;
    for (const call of calls) {
        if (isExpectedToFail(call.node)) continue;
        const fit = (one) => (isCounted ? null : misfit(one, call)),
            arityFitted = old.filter((one) => !fit(one));
        if (!arityFitted.length) continue;
        const fitted =
            old.length > 1 && now.length !== old.length
                ? arityFitted.filter((one) => fitsArgTypes(one, call, ctx))
                : arityFitted;
        if (!fitted.length) continue;
        const isSame = (i) => now.length === old.length && fitted.includes(old[i]);
        const reasons = now.map((one, i) => {
            const arityErr = fit(one);
            if (arityErr) return arityErr;
            if (isSame(i)) return wrongUse(old[i], one, call, isEdited, ctx);
            if (old.length > now.length && !isEdited) {
                const errs = fitted.map((prev) => wrongUse(prev, one, call, isEdited, ctx));
                return errs.every(Boolean) ? errs[0] : null;
            }
            return null;
        });
        if (reasons.every(Boolean)) return reasons.find((_, i) => isSame(i)) ?? reasons[0];
    }
    return null;
}

/** Looks up the declared return type classification of a call expression via the linker (or evaluator fallback). */
function callExprReturnType(before, file, callExpr) {
    const line = callExpr.startPosition.row + 1;
    const calledName = callExpr.childForFieldName("function")?.text?.split(/\.|::/).at(-1);
    if (!calledName) return null;
    const lang = langOfPath(file.path);
    for (const { line: useLine, isCall, count, term } of usesIn(file)) {
        if (!isCall || useLine !== line) continue;
        const target = calledBy(before.linker, file, term)?.value?.node;
        const canCall =
            target &&
            (FUNCTION.test(target.kind) || (isTypeScript(target.path) && /^(?:variable|constant)$/.test(target.kind)));
        if (canCall && before.files.has(target.path)) {
            const last = target.name.split(".").at(-1);
            if (last !== calledName) continue;
            const [start, end] = rangeOf(target.span);
            const fn = functionsOf(target.path, before.tree(target.path)).find(
                (one) => one.name === last && one.line >= start && one.line <= end,
            );
            if (fn?.returnType) {
                return classifyType(fn.returnType, langOfPath(target.path), fn.root, new Set(), {
                    project: before,
                    path: target.path,
                    depth: 0,
                });
            }
        }
        if (nameAt(file, term) === calledName) {
            const ev = before.linker.evaluator;
            const res = ev.result(ev.evaluate(file, term), count >= 0 ? count : undefined);
            const cls = classifyEvaluatorValue(res, ev, before, lang);
            if (cls) return cls;
        }
    }
    return null;
}

/** Builds a lazy, guarded `before.linker.evaluator`-backed expression type resolver for `user` (`file`). */
function makeEvalExprType(before, file, user) {
    const lang = langOfPath(user);
    const ev = before.linker.evaluator;
    let byLine = null;
    const usesOn = (line) => {
        if (!byLine) {
            byLine = new Map();
            for (const u of usesIn(file)) pushMap(byLine, u.line, u);
        }
        return byLine.get(line) ?? [];
    };
    return (exprNode, callNode) => {
        if (!exprNode || !lang) return null;
        // 1. If `callNode` has a `["given", _, argTerms]` term on its line, read the exact argument term.
        if (callNode) {
            const argsNode = field(callNode, "arguments");
            const argIdx = argsNode ? named(argsNode).findIndex((c) => c.id === exprNode.id) : -1;
            if (argIdx >= 0) {
                for (const u of usesOn(callNode.startPosition.row + 1)) {
                    const t = file.terms[u.term];
                    if (t?.[0] === "given" && t[2]?.[argIdx] != null) {
                        const cls = classifyEvaluatorValue(ev.evaluate(file, t[2][argIdx]), ev, before, lang);
                        if (cls) return cls;
                    }
                }
            }
        }
        const line = exprNode.startPosition.row + 1;
        const lineUses = usesOn(line);
        if (!lineUses.length) return null;
        // 2. Member access (`obj.prop` / `s.field`): match unique `["get", _, prop]` on this line.
        if (/^(?:member_expression|field_expression|selector_expression|attribute)$/.test(exprNode.type)) {
            const prop = (field(exprNode, "property") ?? field(exprNode, "field") ?? field(exprNode, "attribute"))
                ?.text;
            if (!prop) return null;
            const hits = lineUses.filter((u) => {
                const t = file.terms[u.term];
                return !u.isCall && t?.[0] === "get" && (t[2] === prop || t[2] === `.${prop}`);
            });
            if (hits.length === 1) return classifyEvaluatorValue(ev.evaluate(file, hits[0].term), ev, before, lang);
            return null;
        }
        // 3. Bare identifier (module-level variable/const/imported value): match unique non-call name/def use on line.
        if (exprNode.type === "identifier") {
            const hits = lineUses.filter((u) => !u.isCall && nameAt(file, u.term) === exprNode.text);
            if (hits.length === 1) return classifyEvaluatorValue(ev.evaluate(file, hits[0].term), ev, before, lang);
        }
        return null;
    };
}

/** Looks up the written parameter AST type node at `argIdx` of an outer call expression via the linker. */
function outerParamTypeNode(before, user, file, outerCall, argIdx) {
    const line = outerCall.startPosition.row + 1;
    for (const { line: useLine, isCall, term } of usesIn(file)) {
        if (!isCall || useLine !== line) continue;
        const target = calledBy(before.linker, file, term)?.value?.node;
        const canCall =
            target &&
            (FUNCTION.test(target.kind) || (isTypeScript(target.path) && /^(?:variable|constant)$/.test(target.kind)));
        if (!canCall || !before.files.has(target.path)) continue;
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
function checkCallbackPass(before, user, file, line, name, change, calls, typeCtx) {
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
        const reason = wrongCallbackSignature(
            change.old[0],
            change.now[0],
            paramInfo.typeNode,
            lang,
            paramInfo.root,
            typeCtx,
        );
        if (reason) return reason;
    }
    return null;
}

const FUNCTION = /^(?:function|method)$/,
    CONSTRUCTORS = ["__init__", "constructor", "__construct", "initialize", "init"];

/** The functions that a call can run, for a class its constructors. Null for what is not known. */
/** When an evaluator union (`anyOf`) resolves unanimously to a single non-guess node, returns its representative value. */
function unanimousValue(linker, file, value, { allowInstance = false } = {}) {
    if (!value) return null;
    if (!value.anyOf) return value;
    const items = value.anyOf;
    if (!items.length) return null;
    const first = items[0];
    if (!first?.node || (!allowInstance && first.isInstance)) return null;
    for (const one of items) {
        if (
            one?.node?.id !== first.node.id ||
            (!allowInstance && one.isInstance) ||
            linker.isGuess(one, file) ||
            linker.isGuess(one.receiver, file)
        )
            return null;
    }
    return first;
}

function calledBy(linker, file, term) {
    const { evaluator, repository } = linker,
        raw = evaluator.evaluate(file, term),
        value = unanimousValue(linker, file, raw);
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

/** Checks non-call TS property mutations/narrowing/union-tag comparisons on `ownerSuffix.prop`. */
function checkTsHolderPropMutation(edit, callerRoot, line, prop, ownerSuffix, singleHolder, callCtx, report) {
    if (
        edit.newlyReadonlyTsFields?.get(ownerSuffix)?.has(prop) &&
        isTsReadonlyMutation(callerRoot, line, prop, ownerSuffix, callCtx)
    ) {
        report(line, prop, `${ownerSuffix}.${prop}`, "is readonly now");
        return true;
    }
    const droppedNulls = edit.nonNullTsFields?.get(ownerSuffix)?.get(prop);
    const assignedNull =
        droppedNulls && isTsForbiddenNullAssign(callerRoot, line, prop, droppedNulls, ownerSuffix, callCtx);
    if (assignedNull) {
        report(line, prop, `${ownerSuffix}.${prop}`, `no longer accepts ${assignedNull}`);
        return true;
    }
    const narrowed = edit.narrowedTsProps?.get(ownerSuffix)?.get(prop);
    if (narrowed) {
        const asgnHit = tsAssignedExprOnLine(callerRoot, line, prop, ownerSuffix, callCtx);
        const rhsCls = asgnHit ? typeOfArg(asgnHit.rhs, asgnHit.asgn, "ts", callerRoot, callCtx) : null;
        if (rhsCls && isArgTypeBroken(rhsCls, narrowed.oldCls, narrowed.newCls, "ts", callCtx)) {
            report(line, prop, `${ownerSuffix}.${prop}`, `takes ${narrowed.newRaw}, not ${narrowed.oldRaw}`);
            return true;
        }
    }
    const tagSet = singleHolder ? edit.removedTsUnions?.get(ownerSuffix)?.removedTags?.get(prop) : null;
    const tagHit = tagSet ? findTsTagComparisonBreak(callerRoot, line, prop, tagSet, ownerSuffix, callCtx) : null;
    if (tagHit) {
        report(tagHit.line, prop, `${ownerSuffix}.${prop}`, `no longer accepts ${tagHit.value}`);
        return true;
    }
    return false;
}

/** Checks TS `Omit<T, 'k'>`, non-null/narrowed/readonly field uses, discriminated-union tag checks, and callable property calls via `held`. */
function checkTsHolderUse(ctx, line, isCall, term) {
    const {
        edit,
        user,
        linkers,
        files,
        isEdited,
        getCallerRoot,
        calls,
        report,
        paramTypeAt,
        returnTypeOfCall,
        evalExprType,
    } = ctx;
    const { path, changed } = edit;
    if (!isTypeScript(path) || !isTypeScript(user)) return false;
    const hasChecks =
        edit.omittedByType?.size ||
        edit.nonNullTsFields?.size ||
        edit.narrowedTsProps?.size ||
        edit.removedTsUnions?.size ||
        edit.newlyReadonlyTsFields?.size ||
        (isCall && edit.hasPropFnChanges);
    if (!hasChecks) return false;
    const [op, recv, prop] = files[0].terms[term] ?? [];
    if (op !== "get" || !prop) return false;
    const held = linkers[0].evaluator.held(linkers[0].evaluator.evaluate(files[0], recv));
    const holders = held ? (held.anyOf ?? [held]) : [];
    for (const h of holders) {
        if (h?.node?.path !== path) continue;
        const ownerSuffix = suffixOf(h.node.id);
        if (edit.omittedByType?.get(ownerSuffix)?.has(prop)) {
            report(line, prop, `${ownerSuffix}.${prop}`, GONE);
            return true;
        }
        if (!isCall && !isEdited) {
            const callerRoot = getCallerRoot();
            const callCtx = {
                ...edit.typeCtx,
                callerRoot,
                callerPath: user,
                paramTypeAt,
                returnTypeOfCall,
                evalExprType,
            };
            if (
                checkTsHolderPropMutation(
                    edit,
                    callerRoot,
                    line,
                    prop,
                    ownerSuffix,
                    holders.length === 1,
                    callCtx,
                    report,
                )
            )
                return true;
        }
        const propChange = isCall && changed.get(`${ownerSuffix}.${prop}`);
        const reason = propChange
            ? whyUnfit(propChange, callsAt(calls(), line, prop) ?? [], {
                  isCounted: false,
                  isEdited,
                  callerRoot: getCallerRoot(),
                  callerPath: user,
                  paramTypeAt,
                  returnTypeOfCall,
                  evalExprType,
                  typeCtx: edit.typeCtx,
              })
            : null;
        if (reason) {
            report(line, prop, `${ownerSuffix}.${prop}`, reason);
            return true;
        }
    }
    return false;
}

/** Checks non-call uses of a changed function: Python bare `@decorator`, callback pass, typed var assign, and class async field. */
function checkNonCallUse(ctx, line, node, suffix, change, name) {
    const { edit, user, files, isEdited, getCallerRoot, calls, report, paramTypeAt, returnTypeOfCall, evalExprType } =
        ctx;
    if (!change) return;
    if (user.endsWith(".py")) {
        const decCalls = (callsAt(calls(), line, name) ?? []).filter((c) => c.isDecoratorApply);
        if (decCalls.length) {
            const decReason = whyUnfit(change, decCalls, {
                isCounted: false,
                isEdited,
                callerRoot: getCallerRoot(),
                callerPath: user,
                paramTypeAt,
                returnTypeOfCall,
                evalExprType,
                typeCtx: edit.typeCtx,
            });
            if (decReason) {
                report(line, node.name, suffix, decReason);
                return;
            }
        }
    }
    if (isEdited) return;
    const callerRoot = getCallerRoot();
    const cbReason =
        checkCallbackPass(edit.before, user, files[0], line, name, change, calls(), {
            ...edit.typeCtx,
            callerPath: user,
        }) ??
        checkTypedVarCallbackAssign(
            callerRoot,
            line,
            name,
            change,
            langOfPath(user),
            wrongCallbackSignature,
            edit.typeCtx,
            user,
        ) ??
        checkClassImplAsyncField(edit.before, user, callerRoot, line, name, change);
    if (cbReason) report(line, node.name, suffix, cbReason);
}

/** Checks Rust private-field access (`val.field`) and Go struct field type assignments (`s.Field = val`). */
function checkMemberFieldUse(ctx, line, isCall, term) {
    if (isCall || ctx.isEdited) return;
    const { edit, user, linkers, files, getCallerRoot, report, paramTypeAt, returnTypeOfCall, evalExprType } = ctx;
    const [op, recv, rawProp] = files[0].terms[term] ?? [];
    if (op !== "get" || !rawProp) return;
    if (ctx.isRust && edit.narrowedRustFields?.size && rawProp.startsWith(".")) {
        const fieldName = rawProp.slice(1);
        const held = unanimousValue(
            linkers[0],
            files[0],
            linkers[0].evaluator.held(linkers[0].evaluator.evaluate(files[0], recv)),
            { allowInstance: true },
        );
        if (held?.node?.path !== edit.path) return;
        const structName = suffixOf(held.node.id);
        const visChange = edit.narrowedRustFields.get(structName)?.get(fieldName);
        if (
            visChange &&
            isRustFieldNewlyHidden(user, edit.path, visChange, linkers[0].repository, linkers[1].repository)
        ) {
            report(line, fieldName, `${structName}.${fieldName}`, HIDDEN);
        }
        return;
    }
    if (edit.path.endsWith(".go") && user.endsWith(".go") && edit.goStructFieldChanges?.size) {
        const held = unanimousValue(
            linkers[0],
            files[0],
            linkers[0].evaluator.held(linkers[0].evaluator.evaluate(files[0], recv)),
            { allowInstance: true },
        );
        if (held?.node?.path !== edit.path) return;
        const structName = suffixOf(held.node.id);
        const ch = edit.goStructFieldChanges.get(structName)?.fieldMap?.get(rawProp);
        if (!ch || (!ch.exported && posix.dirname(user) !== posix.dirname(edit.path))) return;
        const callerRoot = getCallerRoot();
        const callCtx = { ...edit.typeCtx, callerRoot, callerPath: user, paramTypeAt, returnTypeOfCall, evalExprType };
        const visit = (n) => {
            if (!n || n.startPosition.row + 1 > line || n.endPosition.row + 1 < line) return;
            if (n.type === "assignment_statement" && n.startPosition.row + 1 === line) {
                const lhs = field(n, "left")?.namedChildren ?? [];
                const rhs = field(n, "right")?.namedChildren ?? [];
                for (let i = 0; i < lhs.length; i++) {
                    if (lhs[i]?.type === "selector_expression" && field(lhs[i], "field")?.text === rawProp && rhs[i]) {
                        const opnd = field(lhs[i], "operand");
                        const opndCls = opnd ? typeOfArg(opnd, n, "go", callerRoot, callCtx) : null;
                        if (opndCls?.kind !== "nominal" || opndCls.name !== structName) continue;
                        if (isGoUntypedLitForExternalNominal(rhs[i], ch.oldCls, ch.newCls, edit.after)) continue;
                        const rhsCls = typeOfArg(rhs[i], n, "go", callerRoot, callCtx);
                        if (rhsCls && isArgTypeBroken(rhsCls, ch.oldCls, ch.newCls, "go", callCtx)) {
                            report(line, rawProp, `${structName}.${rawProp}`, `takes ${ch.newRaw}, not ${ch.oldRaw}`);
                        }
                    }
                }
                return;
            }
            for (const c of n.namedChildren) visit(c);
        };
        visit(callerRoot);
    }
}

/** Resolves the called/referenced target node in `edit.path` for a use site (including Python dataclass/NamedTuple constructors). */
function resolveTargetNodeForUse(ctx, line, isCall, term) {
    const { edit, user, linkers, files, lines } = ctx;
    const { path, changed } = edit;
    let node = null;
    if (isCall || changed.size > 0 || KEPT.test(lines[line - 1])) {
        const cache = (files[0]._calledByCache ??= new Map());
        let hit = cache.get(term);
        if (hit === undefined) {
            hit = calledBy(linkers[0], files[0], term) ?? null;
            cache.set(term, hit);
        }
        node = hit?.value.node ?? null;
    }
    if (!node && isCall && user.endsWith(".py") && changed.size > 0) {
        const rawVal = linkers[0].evaluator.evaluate(files[0], term);
        if (
            rawVal?.node?.kind === "class" &&
            !rawVal.isInstance &&
            rawVal.node.path === path &&
            changed.has(suffixOf(rawVal.node.id))
        )
            node = rawVal.node;
    }
    return node?.path === path ? node : null;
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
        getCallerRoot,
        calls,
        lost,
        compare,
        report,
        paramTypeAt,
        returnTypeOfCall,
        evalExprType,
    } = ctx;
    const { path, changed } = edit;
    const st1 = stateOf(linkers[1], files[1], term, isCall);
    if (st1.missing || st1.hidden)
        compare(line, (at) => (at === 1 ? st1 : stateOf(linkers[0], files[0], term, isCall)));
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
    if (checkTsHolderUse(ctx, line, isCall, term)) return;
    checkMemberFieldUse(ctx, line, isCall, term);
    const node = resolveTargetNodeForUse(ctx, line, isCall, term);
    if (!node || lost.has(`${line} ${node.name}`)) return;
    const suffix = suffixOf(node.id),
        change = changed.get(suffix),
        name = nameAt(files[0], term);
    if (!isCall && !KEPT.test(lines[line - 1])) return checkNonCallUse(ctx, line, node, suffix, change, name);
    if (!isCall && KEPT.test(lines[line - 1]) && !isEdited && change) {
        const assignReason = checkTypedVarCallbackAssign(
            getCallerRoot(),
            line,
            name,
            change,
            langOfPath(user),
            wrongCallbackSignature,
            edit.typeCtx,
            user,
        );
        if (assignReason) return report(line, node.name, suffix, assignReason);
    }
    const refused = isCall && count >= 0 ? whyRefused(linkers, files, term, count) : null;
    if (refused) return report(line, node.name, suffix, refused);
    const own = !change
        ? []
        : isCall
          ? [{ line, all: callsAt(calls(), line, name) ?? [] }]
          : callsByVariable(calls(), getCallerRoot(), line, name);
    if (!own.length) return;
    const callerRoot = getCallerRoot();
    for (const { line: at, all } of own) {
        const reason = whyUnfit(change, all, {
            isCounted: isCall && count >= 0,
            isEdited,
            callerRoot,
            callerPath: user,
            paramTypeAt,
            returnTypeOfCall,
            evalExprType,
            typeCtx: edit.typeCtx,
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

/** Collects local names in `user` imported from `path` whose export became type-only, excluding `import type` bindings. */
function collectTypeOnlyImportedLocals(edit, file, callerRoot) {
    const { path, typeOnlyExports } = edit;
    const repo = edit.before.linker.repository;
    const starTargets = new Set(
        [...(typeOnlyExports.starSpecifiers ?? [])]
            .map((spec) => repo.target(repo.file(path), spec)?.path)
            .filter(Boolean),
    );
    const affectedLocals = new Map();
    for (const [localName, imp] of file.imports ?? []) {
        if (repo.target(file, imp.specifier)?.path !== path) continue;
        const val = repo.imported(edit.before.linker.evaluator, file, imp, new Set(), false);
        if (val?.node && (val.node.kind === "interface" || val.node.kind === "type")) continue;
        if (typeOnlyExports.names.has(imp.name)) {
            affectedLocals.set(localName, imp.name);
        } else if (starTargets.size && val?.node && starTargets.has(val.node.path)) {
            affectedLocals.set(localName, imp.name);
        }
    }
    for (const stmt of callerRoot?.namedChildren ?? []) {
        if (stmt.type !== "import_statement") continue;
        const stmtType = stmt.children.some((c) => c.type === "type");
        const clause = stmt.namedChildren.find((c) => c.type === "import_clause");
        const namedImp = clause?.namedChildren?.find((c) => c.type === "named_imports");
        for (const spec of named(namedImp)) {
            const local = spec.type === "import_specifier" ? (field(spec, "alias") ?? field(spec, "name"))?.text : null;
            if (local && (stmtType || spec.children.some((c) => c.type === "type"))) affectedLocals.delete(local);
        }
    }
    return affectedLocals;
}

/** Checks TS runtime value uses of symbols whose export changed from `export` to `export type`. */
function checkTsTypeOnlyExportUses(ctx) {
    const { edit, user, files, getCallerRoot, report, isEdited } = ctx;
    const { path, typeOnlyExports } = edit;
    if (isEdited || !isTypeScript(path) || !isTypeScript(user) || user.endsWith(".d.ts")) return;
    if (!typeOnlyExports?.names?.size && !typeOnlyExports?.starSpecifiers?.size) return;
    const callerRoot = getCallerRoot();
    const affectedLocals = collectTypeOnlyImportedLocals(edit, files[0], callerRoot);
    if (!affectedLocals.size) return;
    for (const { line, isType, term } of usesIn(files[0])) {
        if (isType) continue;
        const localName = nameAt(files[0], term);
        const exportedName = affectedLocals.get(localName);
        if (exportedName && isTsRuntimeValueSite(callerRoot, line, localName))
            report(line, exportedName, exportedName, "is type-only now");
    }
}

/** Checks Python `TypedDict` subscript accesses (`cfg["removed_key"]`) on values typed as a changed `TypedDict`. */
function checkPyTypedDictSubscripts(ctx) {
    const { edit, user, getCallerRoot, report, isEdited, evalExprType } = ctx;
    if (isEdited || !edit.path.endsWith(".py") || !user.endsWith(".py") || !edit.pyTypedDictChanges?.size) return;
    const removedByTd = new Map();
    for (const [tdName, info] of edit.pyTypedDictChanges) {
        if (info.removed.length) removedByTd.set(tdName, new Set(info.removed));
    }
    if (!removedByTd.size) return;
    const callerRoot = getCallerRoot();
    const callCtx = { ...edit.typeCtx, callerRoot, callerPath: user, evalExprType };
    const visit = (node) => {
        if (!node) return;
        if (node.type === "subscript") {
            const obj = field(node, "value"),
                sub = field(node, "subscript");
            if (obj && sub?.type === "string") {
                const key = sub.text.replace(/^[rRuUbBfF]*['"]+|['"]+$/g, "");
                const objCls = typeOfArg(obj, node, "py", callerRoot, callCtx);
                const rem = objCls?.kind === "nominal" ? removedByTd.get(objCls.name) : null;
                if (rem?.has(key)) report(sub.startPosition.row + 1, key, `${objCls.name}.${key}`, GONE);
            }
        }
        for (const c of node.namedChildren) visit(c);
    };
    visit(callerRoot);
}

/** Checks Python class fields narrowed to `None` against non-`None` assignments in `user`. */
function checkPyNarrowedNoneFieldUses(ctx) {
    const { edit, user, linkers, files, getCallerRoot, isEdited, report } = ctx;
    const { path, before } = edit;
    if (isEdited || !path.endsWith(".py") || !user.endsWith(".py") || !edit.narrowedNoneFields?.size) return;
    for (const { line, isCall, term } of usesIn(files[0])) {
        if (isCall) continue;
        const [op, recv, prop] = files[0].terms[term] ?? [];
        if (op !== "get" || !prop) continue;
        const ev = linkers[0].evaluator.evaluate(files[0], term);
        const held = linkers[0].evaluator.held(linkers[0].evaluator.evaluate(files[0], recv));
        const matchByEv = ev?.node?.path === path && edit.narrowedNoneFields.get(suffixOf(ev.node.id));
        const hit =
            matchByEv ||
            (held?.node?.path === path && edit.narrowedNoneFields.get(`${suffixOf(held.node.id)}.${prop}`));
        if (!hit) continue;
        if (
            matchByEv &&
            held?.node &&
            held.node.path !== path &&
            before.files.has(held.node.path) &&
            hasExplicitNonNonePythonField(before.tree(held.node.path), lastName(held.node.name), prop)
        )
            continue;
        if (isPythonNonNoneFieldAssign(getCallerRoot(), line, prop))
            report(line, prop, `${hit.cls}.${prop}`, "is None now");
    }
}

/** Checks Rust file-level extras (`#[cfg(test)]` newly gated struct fields and removed `extern crate` aliases). */
function checkRustFileExtras(ctx, pathBeforeText, pathAfterText) {
    const { edit, user, source, rustTestRanges, report } = ctx;
    if (!ctx.isRust) return;
    if (!isTestPath(user)) {
        for (const { line, name, symbol } of findRustCfgTestFieldUses(
            source,
            rustTestRanges,
            pathBeforeText,
            pathAfterText,
            edit.after.files.get(edit.path).nodes,
        ))
            report(line, name, symbol, HIDDEN);
    }
    if (edit.removedExternCrates?.length && rustCratePrefix(user) === rustCratePrefix(edit.path)) {
        for (const { line, name, symbol } of findRustExternCrateAliasUses(source, edit.removedExternCrates))
            report(line, name, symbol, GONE);
    }
}

function checkTsDriftExtras(ctx, hasAnyName, makeCallCtx, emit) {
    const { edit, user, source, files, getCallerRoot } = ctx;
    const { path, before } = edit;
    if (edit.tsDiscUnions?.size && source.includes("{")) {
        emit(checkTsDiscriminatedUnionUses(before, files[0], getCallerRoot(), edit.tsDiscUnions, makeCallCtx()));
    }
    if (edit.tsDiscSwitchChanges?.size && source.includes("switch")) {
        emit(checkTsDiscUnionSwitchUses(before, path, user, getCallerRoot(), edit.tsDiscSwitchChanges, makeCallCtx()));
    }
    if (edit.tsOptToReq?.size && source.includes("{")) {
        const hits = checkTsOptToReqUses(before, path, user, files[0], getCallerRoot(), edit.tsOptToReq).filter((h) => {
            for (const existing of ctx.lost.values()) {
                if (existing.line === h.line && existing.reason?.startsWith(h.reason)) return false;
            }
            return true;
        });
        emit(hits);
    }
    if (edit.removedOverloads?.size && hasAnyName([...edit.removedOverloads.keys()].map(lastName))) {
        emit(
            checkRemovedOverloadUses(
                before,
                edit.after,
                path,
                files[0],
                getCallerRoot(),
                edit.removedOverloads,
                makeCallCtx(),
            ),
        );
    }
    if (edit.tsWidenedAsConst?.size && hasAnyName(edit.tsWidenedAsConst.keys())) {
        emit(checkAsConstWideningUses(before, user, getCallerRoot(), edit.tsWidenedAsConst));
    }
    if (edit.tsWidenedCallables?.size && hasAnyName(edit.tsWidenedCallables.keys())) {
        emit(checkTsCallableReturnUses(before, user, getCallerRoot(), edit.tsWidenedCallables, makeCallCtx()));
    }
    if (edit.tsGenericArityMismatches?.size) {
        emit(checkTsPoisonedGenericCallers(before, path, files[0], edit.tsGenericArityMismatches));
    }
}

function checkPyDriftExtras(ctx, hasAnyName, makeCallCtx, emit) {
    const { edit, source, files, getCallerRoot } = ctx;
    const { path, before } = edit;
    const attrNames = edit.pyAliasContainerAttrs?.size
        ? [...edit.pyAliasContainerAttrs.keys()].map((k) => k.replace(/^self\./, ""))
        : [];
    if (edit.pyWidenedCallables?.size && (hasAnyName(edit.pyWidenedCallables.keys()) || hasAnyName(attrNames))) {
        emit(checkPyCallableAliasUses(getCallerRoot(), edit.pyWidenedCallables, edit.pyAliasContainerAttrs));
    }
    if (edit.pyDecArities?.size && hasAnyName(edit.pyDecArities.keys())) {
        emit(checkPyDecoratorReturnArityUses(getCallerRoot(), edit.pyDecArities));
    }
    if (edit.removedOverloads?.size && hasAnyName([...edit.removedOverloads.keys()].map(lastName))) {
        emit(
            checkRemovedOverloadUses(
                before,
                edit.after,
                path,
                files[0],
                getCallerRoot(),
                edit.removedOverloads,
                makeCallCtx(),
            ),
        );
    }
    if (edit.pyGaDrift) emit(checkPyGetattrUses(before, path, files[0], getCallerRoot(), edit.pyGaDrift));
    if (edit.pyPropFlips?.size)
        emit(checkPyPropertyFlipUses(before, path, files[0], getCallerRoot(), edit.pyPropFlips));
    if (edit.pyRemovedAll?.size && source.includes("*")) {
        emit(checkPyAllRemovalUses(before, path, files[0], getCallerRoot(), edit.pyRemovedAll));
    }
}

function checkRustDriftExtras(ctx, hasAnyName, makeCallCtx, emit) {
    const { edit, user, source, files, getCallerRoot } = ctx;
    if (edit.rustLostDerives?.size && hasAnyName(edit.rustLostDerives.keys())) {
        emit(checkRustLostDeriveUses(getCallerRoot(), source, edit.rustLostDerives, makeCallCtx()));
    }
    if (edit.rustResAliases?.size && (source.includes("?") || source.includes("Err"))) {
        emit(checkRustResultAliasUses(edit.before, edit.path, files[0], getCallerRoot(), source, edit.rustResAliases));
    }
    if (edit.rustEnumExhaust?.size && hasAnyName(edit.rustEnumExhaust.keys())) {
        emit(checkRustEnumExhaustivenessUses(edit.before, edit.path, user, getCallerRoot(), edit.rustEnumExhaust));
    }
    if (edit.rustMutTighten?.size && hasAnyName([...edit.rustMutTighten.keys()].map(lastName))) {
        emit(checkRustMutabilityUses(edit.before, edit.path, files[0], getCallerRoot(), edit.rustMutTighten));
    }
    if (edit.rustVisNarrow?.size) {
        emit(
            checkRustVisibilityUses(
                edit.before,
                edit.after,
                edit.path,
                user,
                files[0],
                getCallerRoot(),
                edit.rustVisNarrow,
            ),
        );
    }
}

/** Runs modular language-specific Wave 7/8 drift checks for one caller file with lazy AST parsing. */
function checkLangDriftExtras(ctx) {
    const { edit, user, source, files, isEdited, getCallerRoot, report, paramTypeAt, returnTypeOfCall, evalExprType } =
        ctx;
    if (isEdited) return;
    const { path, before } = edit;
    const emit = (hits) => {
        for (const h of hits) {
            if (!ctx.lost.has(`${h.line} ${h.name}`)) report(h.line, h.name, h.symbol, h.reason);
        }
    };
    const hasAnyName = (keys) => {
        for (const k of keys) if (source.includes(k)) return true;
        return false;
    };
    const makeCallCtx = () => ({
        ...edit.typeCtx,
        before,
        after: edit.after,
        callerPath: user,
        callerRoot: getCallerRoot(),
        paramTypeAt,
        returnTypeOfCall,
        evalExprType,
    });
    if (edit.exportedConstChanges?.size && hasAnyName(edit.exportedConstChanges.keys())) {
        emit(checkExportedConstUses(user, getCallerRoot(), edit.exportedConstChanges, makeCallCtx()));
    }
    if (edit.nullableReturnTighten?.size && hasAnyName([...edit.nullableReturnTighten.keys()].map(lastName))) {
        emit(checkNullableReturnUses(before, path, files[0], user, getCallerRoot(), edit.nullableReturnTighten));
    }
    if (isTypeScript(path) && isTypeScript(user)) checkTsDriftExtras(ctx, hasAnyName, makeCallCtx, emit);
    else if (/\.pyi?$/.test(path) && /\.pyi?$/.test(user)) checkPyDriftExtras(ctx, hasAnyName, makeCallCtx, emit);
    else if (ctx.isRust) checkRustDriftExtras(ctx, hasAnyName, makeCallCtx, emit);
    else if (
        path.endsWith(".go") &&
        user.endsWith(".go") &&
        edit.goPtrReceivers?.size &&
        hasAnyName(edit.goPtrReceivers.keys())
    ) {
        emit(checkGoPtrReceiverUses(before, user, getCallerRoot(), edit.goPtrReceivers, makeCallCtx()));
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
    if (linkers[0].repository.isInTree(files[0]) !== linkers[1].repository.isInTree(files[1])) return [];
    const isRust = path.endsWith(".rs") && user.endsWith(".rs"),
        root = before.options?.root;
    if (isRust && isRustModuleOptInFeature(root, before, user)) return [];
    const source = before.text(user),
        lines = source.split("\n"),
        isReady = readyFor(user, source),
        isEdited = edit.edited.includes(user);
    const rustTestRanges = isRust ? rustCfgTestRanges(source) : [];
    const pathBeforeText = isRust ? before.text(path) : "",
        pathAfterText = isRust ? after.text(path) : "";
    let known = null;
    let parsedCallerRoot;
    const getCallerRoot = () =>
        parsedCallerRoot === undefined ? (parsedCallerRoot = before.tree(user)) : parsedCallerRoot;
    const calls = () => (known ??= callsOf(user, getCallerRoot()));
    const report = (line, name, symbol, reason, more) =>
        lost.set(`${line} ${name}`, { line, name, symbol, reason, ...more });
    const evalExprType = makeEvalExprType(before, files[0], user);
    const compare = (line, stateAt, passedAs) => {
        const { missing, holder, hidden, isInherited, from } = stateAt(1),
            name = (missing ?? hidden)?.split(".").at(-1);
        if (!name || (missing && from && isOpen(linkers[1], from) && !isOpen(linkers[0], from))) return;
        const { isFound, node, hidden: wasHidden } = stateAt(0);
        const holderName = holder?.kind === "file" ? "" : lastName(holder?.name ?? "");
        const lostCatchAll =
            !isFound &&
            !wasHidden &&
            Boolean(missing && holder && (holder.path === path || holder.id === path)) &&
            answersAll(linkers[0], { node: holder }) &&
            !answersAll(linkers[1], { node: holder });
        if (
            (!isFound && !lostCatchAll) ||
            wasHidden ||
            isReady(name) ||
            (isInherited && canInherit(linkers[0], files[0], node, holder)) ||
            edit.isWritten(name, holderName) ||
            (missing && holder?.path === path && edit.tsIndexSigTypes?.has(holder.name)) ||
            (isTypeScript(user) && missing && !node && isOnlyInTsSpreadLiteral(getCallerRoot(), line, name))
        )
            return;
        if (
            isRust &&
            node?.path === path &&
            node.span &&
            isRustItemOptInFeature(root, path, pathBeforeText, rangeOf(node.span)[0])
        )
            return;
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
        getCallerRoot,
        calls,
        lost,
        compare,
        report,
        evalExprType,
        paramTypeAt: (outerCall, argIdx) => {
            const info = outerParamTypeNode(before, user, files[0], outerCall, argIdx);
            return info
                ? classifyType(info.typeNode, langOfPath(info.path), info.root, new Set(), {
                      project: before,
                      path: info.path,
                      depth: 0,
                  })
                : null;
        },
        returnTypeOfCall: (callExpr) => callExprReturnType(before, files[0], callExpr),
    };
    for (const use of usesIn(files[0])) checkUseSite(ctx, use);
    checkImportUses(ctx);
    checkTsTypeOnlyExportUses(ctx);
    checkPyTypedDictSubscripts(ctx);
    checkRustFileExtras(ctx, pathBeforeText, pathAfterText);
    checkPyNarrowedNoneFieldUses(ctx);
    const shapeHits = types.length
        ? unfitShapes(before, after, user, types, edit.isWritten, {
              ...edit.typeCtx,
              evalExprType,
              paramTypeAt: ctx.paramTypeAt,
              returnTypeOfCall: ctx.returnTypeOfCall,
          })
        : [];
    for (const hit of shapeHits) if (!lost.has(`${hit.line} ${hit.name}`)) lost.set(`${hit.line} ${hit.name}`, hit);
    checkLangDriftExtras(ctx);
    return [...lost.values()];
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
            if (isWritten(fnName, holder)) return null;
            const callerFile = fileOf(source);
            if (
                isLuauFalseGoneUse({
                    afterText: after.text(path),
                    callerFile,
                    callerText: before.text(callerFile),
                    line,
                    name: fnName,
                    holder,
                })
            )
                return null;
            return hidden.has(target) ? HIDDEN : GONE;
        }
        const change = relation === "calls" && changed.get(suffixOf(target)),
            file = fileOf(source);
        if (!change) return null;
        // Skip signature warnings when caller reaches `target` only through a type-cast (`::`) barrel re-export
        // or through an unmapped Roblox DataModel service require under `default.project.json`.
        if (isSealedByBarrelCast(before, file, path, fnName) || isUnmapped(file)) return null;
        const fileText = before.text(file);
        const rawCalls = callsAt(callsIn(file), line, fnName) ?? [];
        const calledAlias = rawCalls[0]?.node?.namedChildren?.[0]?.text?.split(/[.:]/).at(-1);
        if (calledAlias && calledAlias !== fnName && isSealedByBarrelCast(before, file, path, calledAlias)) return null;
        const siteCalls = rawCalls.filter((c) => !isLuauAnyReceiver(fileText, c));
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
    // Default-returned Luau function module (`return generate`): callers do `local gen = require("..."); gen(...)`.
    const defaultFnName = defaultReturnedLuauFunction(before.text(path));
    const defaultFnChange = defaultFnName && changed.get(defaultFnName);
    const defaultFnBreaks = [];
    if (defaultFnChange) {
        for (const { source, target, relation, line } of before.luauLinks) {
            if (relation !== "imports" || target !== path) continue;
            const file = fileOf(source);
            if (file === path || isUnmapped(file)) continue;
            const fileText = before.text(file);
            const reqLine = fileText.split("\n")[line - 1] ?? "";
            const aliasM = /^\s*local\s+([A-Za-z_]\w*)\s*=\s*require\b/.exec(reqLine);
            if (!aliasM) continue;
            const alias = aliasM[1];
            for (const [key, list] of callsIn(file)) {
                if (!key.endsWith(` ${alias}`)) continue;
                const callLine = parseInt(key, 10);
                const siteCalls = list.filter((c) => !isLuauAnyReceiver(fileText, c));
                const reason = siteCalls.length
                    ? whyUnfit(defaultFnChange, siteCalls, {
                          isEdited: edited.includes(file),
                          callerRoot: before.tree(file),
                          callerPath: file,
                      })
                    : null;
                if (reason)
                    defaultFnBreaks.push({ file, line: callLine, name: defaultFnName, symbol: defaultFnName, reason });
            }
        }
    }
    const removedTypes = removedLuauTypeFields(before.text(path), after.text(path));
    const fieldBreaks = removedTypes.length
        ? findLuauRemovedFieldUses(before, path, before.text(path), removedTypes)
        : [];
    return [...linkBreaks, ...defaultFnBreaks, ...fieldBreaks];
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
    const lost = new Set(
            found
                .filter(({ reason }) => reason === GONE || reason === HIDDEN)
                .map(({ file, name, passedAs }) => `${file}#${passedAs ?? name}`),
        ),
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
    project.take([path]);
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

const RUST_STDLIB_CONCRETE_TYPES = new Set([
    "PathBuf",
    "Path",
    "OsString",
    "OsStr",
    "CString",
    "CStr",
    "SocketAddr",
    "IpAddr",
    "Ipv4Addr",
    "Ipv6Addr",
    "Duration",
    "Instant",
    "SystemTime",
]);

const TS_KNOWN_NON_PROMISE_BUILTINS = new Set([
    "Response",
    "Request",
    "Headers",
    "URL",
    "URLSearchParams",
    "Date",
    "RegExp",
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "ReferenceError",
    "URIError",
    "EvalError",
    "Map",
    "WeakMap",
    "Set",
    "WeakSet",
    "Buffer",
    "ArrayBuffer",
    "SharedArrayBuffer",
    "DataView",
    "Blob",
    "File",
    "FormData",
    "ReadableStream",
    "WritableStream",
    "TransformStream",
    "AbortController",
    "AbortSignal",
    "Uint8Array",
    "Int8Array",
    "Uint16Array",
    "Int16Array",
    "Uint32Array",
    "Int32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    "HTMLElement",
    "Element",
    "Node",
    "Document",
    "Window",
    "Event",
    "EventTarget",
    "WebSocket",
    "MessageEvent",
    "TextEncoder",
    "TextDecoder",
]);

const TS_NON_PROMISE_GENERIC_RE = /^(?:Array|ReadonlyArray|Set|WeakSet|Map|WeakMap)$/;
const TS_PROMISE_WORD_RE = /\b(?:Promise|PromiseLike|Thenable|Awaitable|unknown|any|object|Object)\b/;

/** Finds a top-level/exported/ambient TS interface or type-alias AST node matching `name` in `root`. */
function findTsTypeDeclNode(root, name, kind) {
    if (!root || !name) return null;
    const want = kind === "interface" ? "interface_declaration" : "type_alias_declaration";
    const walk = (n) => {
        if (n.type === want && n.childForFieldName("name")?.text === name) return n;
        if (n === root || n.type === "export_statement" || n.type === "ambient_declaration") {
            for (const c of n.namedChildren) {
                const hit = walk(c);
                if (hit) return hit;
            }
        }
        return null;
    };
    return walk(root);
}

/** True when a TS type AST expression could accept a `Promise` (fail-safe true on unknown/complex type nodes). */
function tsTypeExprAllowsPromise(expr, checkName, depth, seen) {
    let cur = expr;
    while (cur && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(cur.type)) cur = cur.namedChildren[0];
    if (!cur) return true;
    const raw = cur.text.replace(/\s+/g, " ").trim();
    if (!raw || raw.replace(/\s+/g, "") === "{}" || TS_PROMISE_WORD_RE.test(raw)) return true;
    if (
        /^(?:predefined_type|literal_type|template_literal_type|array_type|tuple_type|function_type|constructor_type)$/.test(
            cur.type,
        )
    )
        return false;
    if (cur.type === "object_type") return cur.namedChildren.length === 0;
    if (cur.type === "union_type")
        return cur.namedChildren.some((m) => tsTypeExprAllowsPromise(m, checkName, depth, seen));
    if (cur.type === "type_identifier") return checkName(cur.text, depth + 1, seen);
    if (cur.type === "nested_type_identifier") return checkName(cur.text.split(".").at(-1), depth + 1, seen);
    if (cur.type === "generic_type") {
        const gName = cur.childForFieldName("name")?.text?.split(".").at(-1) ?? "";
        if (TS_NON_PROMISE_GENERIC_RE.test(gName)) return false;
        return checkName(gName, depth + 1, seen);
    }
    return true;
}

/** Extracts top-level Rust generic type parameter names from `impl<...>` parameter text. */
function rustGenericTypeParamNames(paramText) {
    const names = new Set();
    let depth = 0,
        cur = "";
    const flush = () => {
        const head = cur.split(":")[0].split("=")[0].trim();
        if (/^[A-Za-z_]\w*$/.test(head) && !head.startsWith("const ")) names.add(head);
        cur = "";
    };
    for (const ch of paramText) {
        if (ch === "<" || ch === "(" || ch === "[") depth++;
        else if (ch === ">" || ch === ")" || ch === "]") depth--;
        else if (ch === "," && depth === 0) {
            flush();
            continue;
        }
        cur += ch;
    }
    flush();
    return names;
}

/** Builds cached project-level type context helpers (Rust concrete nominals, struct fields, TS Promise alias guard). */
function buildTypeCtx(before, after, path) {
    const isRs = path.endsWith(".rs");
    const isTs = isTypeScript(path);
    const ctx = { before, after, editedPath: path };
    if (isRs) {
        const nominalCache = new Map();
        const derefCache = new Map();
        const typeNodes = (project, name) =>
            project.linker.repository.named(name).filter((n) => /^(?:struct|enum|type|trait|union)$/.test(n.kind));

        ctx.isConcreteRustNominal = (name) => {
            if (!name || name.length <= 1) return false;
            if (nominalCache.has(name)) return nominalCache.get(name);
            const all = [...typeNodes(before, name), ...typeNodes(after, name)];
            const hasAliasOrTrait = all.some((n) => n.kind === "type" || n.kind === "trait");
            const hasStructOrEnum = all.some((n) => n.kind === "struct" || n.kind === "enum");
            const res = !hasAliasOrTrait && (hasStructOrEnum || RUST_STDLIB_CONCRETE_TYPES.has(name));
            nominalCache.set(name, res);
            return res;
        };

        ctx.rustHasDeref = (name) => {
            if (!name) return false;
            if (derefCache.has(name)) return derefCache.get(name);
            const re = new RegExp(`\\bimpl(?:\\s*<[^>]*>)?\\s+(?:[\\w:]+::)?Deref\\s+for\\s+${escapeRegExp(name)}\\b`);
            let res = false;
            for (const fPath of after.files.keys()) {
                if (fPath.endsWith(".rs") && re.test(after.text(fPath) ?? "")) {
                    res = true;
                    break;
                }
            }
            derefCache.set(name, res);
            return res;
        };

        let blanketTraits = null;
        const rustBlanketTraits = () => {
            if (blanketTraits) return blanketTraits;
            blanketTraits = new Set();
            const re =
                /\bimpl\s*<([^>]+)>\s+(?:[A-Za-z_]\w*::)*([A-Za-z_]\w*)(?:<[^>]*>)?\s+for\s+(?:&(?:'\w+\s+)?(?:mut\s+)?)?([A-Za-z_]\w*)\b/g;
            for (const fPath of after.files.keys()) {
                if (!fPath.endsWith(".rs")) continue;
                const text = after.text(fPath) ?? "";
                if (!text.includes("impl")) continue;
                for (const m of text.matchAll(re)) {
                    if (rustGenericTypeParamNames(m[1]).has(m[3])) blanketTraits.add(m[2]);
                }
            }
            return blanketTraits;
        };

        ctx.rustHasMember = (typeName, memberName, isMethodCall = false) => {
            if (!typeName || !memberName) return true;
            const nodes = after.linker.repository
                .named(typeName)
                .filter((n) => n.kind === "struct" || n.kind === "enum");
            if (!nodes.length || ctx.rustHasDeref(typeName)) return true;
            const ev = after.linker.evaluator;
            if (
                nodes.some((node) => {
                    const inst = { node, isInstance: true };
                    if (ev.memberOfClass(inst, memberName)) return true;
                    const fields = ev.facts(node)?.fields ?? {};
                    if (Object.hasOwn(fields, memberName) || Object.hasOwn(fields, `.${memberName}`)) return true;
                    if (!isMethodCall) return false;
                    if (ev.outsideParents(inst).length > 0) return true;
                    return ev
                        .parents(node)
                        .some((p) => p?.node && ev.memberOfClass({ node: p.node, isInstance: true }, memberName));
                })
            )
                return true;
            if (!isMethodCall) return false;
            for (const traitName of rustBlanketTraits()) {
                const traits = after.linker.repository
                    .named(traitName)
                    .filter((n) => n.kind === "interface" || n.kind === "trait");
                if (traits.some((t) => ev.memberOfClass({ node: t, isInstance: true }, memberName))) return true;
            }
            return false;
        };

        ctx.rustBlanketTraits = rustBlanketTraits;
        ctx.rustFieldTypeOf = (structName, fieldName) => {
            const structs = before.linker.repository.named(structName).filter((n) => n.kind === "struct");
            if (structs.length !== 1 || !before.files.has(structs[0].path)) return null;
            return rustStructFieldTypeByName(structName, fieldName, before.tree(structs[0].path), {
                project: before,
                path: structs[0].path,
                depth: 0,
            });
        };
    }
    if (isTs) {
        const promAliasCache = new Map();
        const checkTsNameAllowsPromise = (name, depth = 0, seen = new Set()) => {
            if (!name) return true;
            if (TS_KNOWN_NON_PROMISE_BUILTINS.has(name)) return false;
            if (depth === 0 && promAliasCache.has(name)) return promAliasCache.get(name);
            if (depth > 4 || seen.has(name)) return true;
            const nextSeen = new Set(seen);
            nextSeen.add(name);
            const decls = before.linker.repository
                .named(name)
                .filter((n) => /^(?:type|interface|class|enum)$/.test(n.kind));
            if (!decls.length) {
                if (depth === 0) promAliasCache.set(name, true);
                return true;
            }
            let allows = false;
            for (const decl of decls) {
                if (!before.files.has(decl.path)) {
                    allows = true;
                    break;
                }
                if (decl.kind === "interface") {
                    const ast = findTsTypeDeclNode(before.tree(decl.path), name, "interface");
                    const body = ast?.childForFieldName("body");
                    if (!ast || (body && body.namedChildren.length === 0)) {
                        const ext = ast?.namedChildren.find((c) => c.type === "extends_type_clause");
                        if (!ext) {
                            allows = true;
                            break;
                        }
                        if (
                            ext.namedChildren.some((b) =>
                                tsTypeExprAllowsPromise(b, checkTsNameAllowsPromise, depth, nextSeen),
                            )
                        ) {
                            allows = true;
                            break;
                        }
                    }
                } else if (decl.kind === "type") {
                    const ast = findTsTypeDeclNode(before.tree(decl.path), name, "type");
                    const val = ast?.childForFieldName("value");
                    if (val) {
                        if (tsTypeExprAllowsPromise(val, checkTsNameAllowsPromise, depth, nextSeen)) {
                            allows = true;
                            break;
                        }
                    } else if (decl.span) {
                        const [start, end] = rangeOf(decl.span);
                        const slice = (before.text(decl.path) ?? "")
                            .split("\n")
                            .slice(start - 1, Math.min(end, start + 15))
                            .join("\n");
                        if (TS_PROMISE_WORD_RE.test(slice)) {
                            allows = true;
                            break;
                        }
                    }
                }
            }
            if (depth === 0) promAliasCache.set(name, allows);
            return allows;
        };
        ctx.isTsPossiblePromiseAlias = (cls) => {
            if (cls?.kind !== "nominal" || !cls.name) return false;
            return checkTsNameAllowsPromise(cls.name);
        };
        const tsNominalCache = new Map();
        ctx.isConcreteTsNominal = (name) => {
            if (!name || name.length <= 1) return false;
            if (tsNominalCache.has(name)) return tsNominalCache.get(name);
            const decls = (p) =>
                p.linker.repository.named(name).filter((n) => /^(?:type|interface|class|enum)$/.test(n.kind));
            const all = [...decls(before), ...decls(after)];
            const res = all.length > 0 && all.every((n) => n.kind !== "type");
            tsNominalCache.set(name, res);
            return res;
        };
    }
    if (/\.pyi?$/.test(path)) {
        const pyClassCache = new Map();
        const PY_STRUCTURAL_BASE_RE = /\b(?:Protocol|TypedDict|ABC|ABCMeta|metaclass)\b/;
        ctx.isConcretePyClass = (name) => {
            if (!name || name.length <= 1) return false;
            if (pyClassCache.has(name)) return pyClassCache.get(name);
            const all = [...before.linker.repository.named(name), ...after.linker.repository.named(name)];
            const res =
                all.length > 0 &&
                all.every((n) => n.kind === "class" && !PY_STRUCTURAL_BASE_RE.test(n.signature ?? ""));
            pyClassCache.set(name, res);
            return res;
        };
    }
    return ctx;
}

/** True when every changed name is a brand-new top-level non-member definition absent from `old.nodes` and `oldText`. */
function isPureTopLevelAddition(names, oldSuffixes, nowSuffixes, oldText, nowNodes, removedExternCrates) {
    if (
        !names.size ||
        removedExternCrates.length ||
        oldSuffixes.has("__getattr__") ||
        names.has("__getattr__") ||
        names.has("__all__")
    )
        return false;
    for (const s of oldSuffixes) if (!nowSuffixes.has(s)) return false;
    const added = [];
    for (const n of names) {
        if (!n || n.includes(".") || oldSuffixes.has(n) || !nowSuffixes.has(n)) return false;
        added.push(n);
    }
    const addedSet = new Set(added);
    for (const node of nowNodes) {
        if (!node.id.includes("#")) continue;
        const suf = suffixOf(node.id);
        if (addedSet.has(suf) && /^(?:impl|module)$/.test(node.kind)) return false;
    }
    const pat = new RegExp(`(?<![\\w$])(?:${added.map(escapeRegExp).join("|")})(?![\\w$])`);
    return !pat.test(oldText);
}

/** Summarizes which declaration kinds were touched by `names` so AST type walkers only run when relevant. */
function changedKindFlags(oldNodes, nowNodes, names) {
    let hasTypeOrIface = names.has(""),
        hasClass = names.has(""),
        hasStruct = names.has(""),
        hasEnum = names.has(""),
        hasConstOrVar = names.has(""),
        hasMember = false;
    const roots = new Set();
    for (const n of names) {
        if (!n) continue;
        roots.add(n);
        if (n.includes(".")) {
            hasMember = true;
            roots.add(n.slice(0, n.indexOf(".")));
        }
    }
    for (const list of [oldNodes, nowNodes]) {
        for (const node of list) {
            if (!node.id.includes("#")) continue;
            const suf = suffixOf(node.id);
            if (!roots.has(suf)) continue;
            if (node.kind === "interface" || node.kind === "type") hasTypeOrIface = true;
            else if (node.kind === "class") hasClass = true;
            else if (node.kind === "struct") hasStruct = true;
            else if (node.kind === "enum") hasEnum = true;
            else if (node.kind === "constant" || node.kind === "variable") hasConstOrVar = true;
        }
    }
    return { hasTypeOrIface, hasClass, hasStruct, hasEnum, hasConstOrVar, hasMember };
}

function collectTsEditState({
    beforeRoot,
    afterRoot,
    beforeCtx,
    afterCtx,
    after,
    path,
    texts,
    names,
    edited,
    kinds,
    changed,
    typeCtx,
}) {
    const hasT = kinds.hasTypeOrIface;
    const narrowedTsProps = hasT
        ? narrowedTsPropTypes(beforeRoot, afterRoot, beforeCtx, afterCtx, classifyType, fitsCategory)
        : null;
    const removedTsUnions = hasT ? removedTsUnionTags(beforeRoot, afterRoot, beforeCtx, afterCtx) : null;
    typeCtx.narrowedTsProps = narrowedTsProps;
    typeCtx.removedTsUnions = removedTsUnions;
    return {
        omittedByType: hasT ? newlyOmittedTypeKeys(beforeRoot, afterRoot) : null,
        nonNullTsFields: hasT ? narrowedNonNullTsFields(beforeRoot, afterRoot) : null,
        narrowedTsProps,
        removedTsUnions,
        newlyReadonlyTsFields:
            hasT || kinds.hasClass || kinds.hasMember ? newlyReadonlyTsFields(beforeRoot, afterRoot) : null,
        typeOnlyExports:
            names.has("") || texts[1].includes("export type") ? newlyTypeOnlyExports(beforeRoot, afterRoot) : null,
        tsIndexSigTypes: hasT ? tsIndexSigTypeNames(afterRoot, afterCtx) : null,
        tsDiscUnions: hasT ? tsDiscriminatedUnionNarrowings(beforeRoot, afterRoot) : null,
        tsDiscSwitchChanges:
            hasT && texts[0].includes("|")
                ? tsDiscUnionExhaustivenessChanges(beforeRoot, afterRoot, beforeCtx, afterCtx)
                : null,
        tsOptToReq: hasT && texts[0].includes("?") ? tsOptToReqProps(beforeRoot, afterRoot, afterCtx) : null,
        removedOverloads:
            changed.size > 0 || kinds.hasClass || hasT ? removedOverloadChanges(path, beforeRoot, afterRoot) : null,
        nullableReturnTighten:
            changed.size > 0 && (texts[1].includes("undefined") || texts[1].includes("null"))
                ? nullableReturnTightenings(path, beforeRoot, afterRoot, beforeCtx, afterCtx, changed)
                : null,
        tsWidenedAsConst:
            (kinds.hasConstOrVar || names.has("")) && texts[0].includes("as const")
                ? widenedAsConstStringArrays(beforeRoot, afterRoot)
                : null,
        tsWidenedCallables: hasT
            ? widenedTsCallableReturnTypes(beforeRoot, afterRoot, beforeCtx, afterCtx, typeCtx)
            : null,
        tsGenericArityMismatches: tsCrossFileGenericArityMismatches(after, path, beforeRoot, afterRoot, names, edited),
    };
}

function collectPyEditState({ path, beforeRoot, afterRoot, beforeCtx, afterCtx, texts, kinds, changed, typeCtx }) {
    const pyTdChanges =
        kinds.hasClass && (texts[0].includes("TypedDict") || texts[1].includes("TypedDict"))
            ? pyTypedDictChanges(beforeRoot, afterRoot)
            : null;
    typeCtx.pyTypedDictChanges = pyTdChanges;
    const hasCallable = texts[1].includes("Callable");
    const hasProp = texts[0].includes("property") || texts[1].includes("property");
    return {
        pyTypedDictChanges: pyTdChanges,
        narrowedNoneFields: kinds.hasClass || kinds.hasMember ? narrowedPythonNoneFields(beforeRoot, afterRoot) : null,
        pyWidenedCallables: hasCallable ? widenedPyCallableAliases(beforeRoot, afterRoot) : null,
        pyAliasContainerAttrs: null,
        pyDecArities: hasCallable ? pyDecoratorReturnArityChanges(beforeRoot, afterRoot) : null,
        removedOverloads: texts[0].includes("overload") ? removedOverloadChanges(path, beforeRoot, afterRoot) : null,
        nullableReturnTighten:
            changed.size > 0 && (texts[1].includes("Optional") || texts[1].includes("None"))
                ? nullableReturnTightenings(path, beforeRoot, afterRoot, beforeCtx, afterCtx, changed)
                : null,
        pyGaDrift: texts[1].includes("__getattr__") ? pyGetattrDrift(beforeRoot, afterRoot) : null,
        pyPropFlips: (kinds.hasClass || kinds.hasMember) && hasProp ? pyPropertyFlips(beforeRoot, afterRoot) : null,
        pyRemovedAll: texts[1].includes("__all__") ? pyAllRemovals(beforeRoot, afterRoot) : null,
    };
}

function collectLangEditState(ctx) {
    const { path, texts, kinds, changed, beforeRoot, afterRoot, beforeCtx, afterCtx, after, typeCtx } = ctx;
    if (isTypeScript(path)) return collectTsEditState(ctx);
    if (/\.pyi?$/.test(path)) return collectPyEditState(ctx);
    if (path.endsWith(".rs")) {
        return {
            narrowedRustFields:
                kinds.hasStruct || kinds.hasMember ? narrowedRustStructFields(beforeRoot, afterRoot) : null,
            rustLostDerives:
                texts[0].includes("derive") || texts[1].includes("derive")
                    ? lostRustDerivedTraits(beforeRoot, afterRoot, texts[0], texts[1], path, after, typeCtx)
                    : null,
            rustResAliases:
                texts[0].includes("Result") && texts[1].includes("Result")
                    ? rustResultAliasChanges(beforeRoot, afterRoot, texts[0], texts[1])
                    : null,
            rustEnumExhaust:
                kinds.hasEnum || texts[0].includes("enum ")
                    ? rustEnumExhaustivenessChanges(beforeRoot, afterRoot, texts[0], texts[1])
                    : null,
            rustMutTighten:
                changed.size > 0 && texts[1].includes("mut") ? rustMutabilityTightenings(beforeRoot, afterRoot) : null,
            rustVisNarrow: texts[0].includes("pub")
                ? rustVisibilityNarrowings(beforeRoot, afterRoot, texts[0], texts[1])
                : null,
            nullableReturnTighten:
                changed.size > 0 && (texts[1].includes("Option") || texts[1].includes("Result"))
                    ? nullableReturnTightenings(path, beforeRoot, afterRoot, beforeCtx, afterCtx, changed)
                    : null,
        };
    }
    if (path.endsWith(".go")) {
        return {
            goStructFieldChanges:
                kinds.hasStruct || kinds.hasMember
                    ? goStructFieldTypeChanges(beforeRoot, afterRoot, beforeCtx, afterCtx)
                    : null,
            goPtrReceivers: kinds.hasMember ? goValueToPointerReceivers(beforeRoot, afterRoot) : null,
        };
    }
    return {};
}

function collectExtraPyCallableHits(project, before, path, edited, edit) {
    if (!edit.pyWidenedCallables?.size) return [];
    edit.pyAliasContainerAttrs = collectPyAliasContainerAttrs(before, project.users, edit.pyWidenedCallables);
    if (!edit.pyAliasContainerAttrs.size) return [];
    const attrNames = new Set([...edit.pyAliasContainerAttrs.keys()].map((k) => k.replace(/^self\./, "")));
    const userSet = new Set(project.users);
    const extraUsers = [];
    for (const cand of project.mentioning(path, attrNames)) {
        if (!userSet.has(cand) && !edited.includes(cand)) {
            userSet.add(cand);
            extraUsers.push(cand);
        }
    }
    return extraUsers.flatMap((u) =>
        checkPyCallableAliasUses(before.tree(u), edit.pyWidenedCallables, edit.pyAliasContainerAttrs).map((h) => ({
            file: u,
            ...h,
        })),
    );
}

function buildFullEdit({
    project,
    path,
    texts,
    old,
    now,
    names,
    edited,
    before,
    after,
    changed,
    isLuau,
    removedExternCrates,
}) {
    let isWritten = null;
    const beforeRoot = before.tree(path),
        afterRoot = after.tree(path),
        beforeCtx = { project: before, path, depth: 0 },
        afterCtx = { project: after, path, depth: 0 };
    const kinds = changedKindFlags(old.nodes, now.nodes, names);
    const typeCtx = buildTypeCtx(before, after, path);
    const langState = collectLangEditState({
        path,
        texts,
        names,
        edited,
        kinds,
        changed,
        beforeRoot,
        afterRoot,
        beforeCtx,
        afterCtx,
        after,
        typeCtx,
    });
    const hasPropFnChanges = [...changed.values()].some(({ old: oldFns }) => oldFns.some((f) => f.isPropFn));
    const baseTypes = isLuau ? [] : changedTypes(before, after, path, texts, names, typeCtx);
    const types = baseTypes.length ? [...baseTypes, ...barrelAliasedTypes(before, path, baseTypes)] : [];
    const exportedConstChanges =
        !isLuau && (kinds.hasConstOrVar || names.has(""))
            ? changedExportedConstTypes(beforeRoot, afterRoot, path, beforeCtx, afterCtx, typeCtx)
            : null;
    return {
        isWritten: (...n) => (isWritten ??= writtenAgain(path, texts, afterRoot))(...n),
        path,
        before,
        after,
        names,
        edited,
        changed,
        hasPropFnChanges,
        typeCtx,
        types,
        removedExternCrates,
        exportedConstChanges,
        ...langState,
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
    const oldSuffixes = new Set(old.nodes.filter((n) => n.id.includes("#")).map(({ id }) => suffixOf(id)));
    const nowSuffixes = new Set(now.nodes.filter((n) => n.id.includes("#")).map(({ id }) => suffixOf(id)));
    const removedExternCrates = path.endsWith(".rs") ? removedRustExternCrateAliases(texts[0], texts[1], path) : [];
    if (isPureTopLevelAddition(names, oldSuffixes, nowSuffixes, texts[0], now.nodes, removedExternCrates)) {
        project.users = [];
        return [];
    }
    const near = [...(isIndexed ? [] : edited), ...project.newImports(path, old, now)];
    const ownerNames = [...names].filter((n) => n.includes(".")).map((n) => n.slice(0, n.lastIndexOf(".")));
    const all = new Set([
        ...names,
        ...ownerNames,
        ...old.nodes.filter(takesChanged(old, texts[0], names)).map(({ id }) => suffixOf(id)),
    ]);
    if (names.has("__getattr__") || names.has("__all__")) all.add("");
    const isKnown = isIndexed || project.has(path, texts[1]);
    const removedNames = new Set(
        old.nodes
            .map(({ id }) => suffixOf(id))
            .filter((suffix) => suffix && all.has(suffix) && !nowSuffixes.has(suffix)),
    );
    const isLuau = LUAU.test(path);
    const extraFallback = [
        ...(isKnown ? project.mentioning(path, all, removedNames) : []),
        ...(removedExternCrates.length
            ? project.mentioning(path, new Set(removedExternCrates), new Set(removedExternCrates))
            : []),
    ];
    project.readUsers(path, all, near, users, extraFallback);
    const [before, after] = texts.map((text) => project.with(path, text));
    const changed = changedFunctions(path, [before, after], texts, names);
    if (!isLuau && project.users.length === 0) {
        let isWritten = null;
        return lostInOwnFile({
            isWritten: (...n) => (isWritten ??= writtenAgain(path, texts, after.tree(path)))(...n),
            path,
            before,
            after,
            changed,
        });
    }
    const edit = buildFullEdit({
        project,
        path,
        texts,
        old,
        now,
        names,
        edited,
        before,
        after,
        changed,
        isLuau,
        removedExternCrates,
    });
    const extraPyHits = collectExtraPyCallableHits(project, before, path, edited, edit);
    const lostIn = (user) =>
        [...lostUses(edit, user), ...lostInRunText(edit, user)].map((use) => ({ file: user, ...use }));
    const found = isLuau ? lostLuauUses(edit) : [...project.users.flatMap(lostIn), ...extraPyHits];
    return [
        ...withoutPassedOn(
            found.filter(({ file }) => file !== path),
            path,
            isLuau ? before.luauLinks : [],
        ),
        ...lostInOwnFile(edit),
    ];
}
