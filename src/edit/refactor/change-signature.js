/**
 * AST-guarded `change-signature` structural refactor (`src/edit/refactor/change-signature.js`).
 */
import { readFileSync } from "node:fs";
import { parseAstSync } from "../../health/ast-slop.js";
import { warmGrammars } from "../../graph/grammars.js";
import { resolvePatchTargetFile } from "../patch.js";
import { isFileLikeNode, NON_CODE_FILE_NODE_KINDS } from "../../util/fs.js";
import { qualifiedName } from "../../util/graph-types.js";
import { escapeRegExp, parseNodeSpan, resolveSafeRepoFile } from "../../util/spans.js";
import {
    CALL_RELATIONS,
    CODE_EXT_RE,
    VALID_IDENT_RE,
    applyByteEdits,
    buildSpecifierVariants,
    collectBarrelReexportChain,
    computeDiffSummary,
    computeLineOffsets,
    decodeStrictUtf8,
    defaultOmittedExpr,
    extractParamMeta,
    finalizeRefactorPlan,
    findBalancedClose,
    langOfFile,
    loadOrBuildGraph,
    maskCodePreservingLayout,
    normalizeRel,
    offsetToLine,
    scanBalancedBrace,
    splitTopLevelDelimited,
} from "./shared.js";

// ============================================================================
// OP 1: change-signature <file:sym>
// ============================================================================

function findFunctionParamSpanAst(root, startLine, endLine, symName, lang) {
    if (!root) return null;
    const bareName = symName.split(/[.#]/).pop() || symName;
    let best = null;
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        const s = (node.startPosition?.row ?? 0) + 1;
        const e = (node.endPosition?.row ?? s - 1) + 1;
        if (s > endLine || e < startLine) continue;
        const t = node.type;
        const isFnNode =
            t === "function_declaration" ||
            t === "generator_function_declaration" ||
            t === "function_expression" ||
            t === "generator_function" ||
            t === "arrow_function" ||
            t === "method_definition" ||
            t === "method_declaration" ||
            t === "method_signature" ||
            t === "function_definition" ||
            t === "function" ||
            t === "local_function";
        if (isFnNode) {
            const nmNode = node.childForFieldName?.("name");
            const parentName =
                node.parent?.type === "variable_declarator" ? node.parent.childForFieldName?.("name")?.text : "";
            const matchedName =
                nmNode?.text === bareName || parentName === bareName || (Math.abs(s - startLine) <= 1 && !nmNode);
            if (matchedName) {
                const paramsNode = node.childForFieldName?.("parameters") ?? node.childForFieldName?.("parameter");
                const bodyNode = node.childForFieldName?.("body");
                if (paramsNode && paramsNode.text?.startsWith("(") && paramsNode.text?.endsWith(")")) {
                    const span = {
                        openIdx: paramsNode.startIndex,
                        closeIdx: paramsNode.endIndex - 1,
                        bodyStart: bodyNode
                            ? bodyNode.type === "statement_block"
                                ? bodyNode.startIndex + 1
                                : bodyNode.startIndex
                            : paramsNode.endIndex,
                        bodyEnd: bodyNode
                            ? bodyNode.type === "statement_block"
                                ? bodyNode.endIndex - 1
                                : bodyNode.endIndex
                            : node.endIndex,
                        fnStartIndex: node.startIndex,
                        fnEndIndex: node.endIndex,
                        lang,
                    };
                    if (!best || Math.abs(s - startLine) < Math.abs(best.line - startLine)) {
                        best = { ...span, line: s };
                    }
                }
            }
        }
        for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) stack.push(node.namedChild(i));
    }
    return best;
}

function findParamOpenIdx(content, masked, searchStart, slice, bareName, lang) {
    const nameRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(bareName)}(?![A-Za-z0-9_$])`, "g");
    for (let m = nameRe.exec(slice); m !== null; m = nameRe.exec(slice)) {
        let p = searchStart + m.index + bareName.length;
        while (p < content.length && /\s/.test(masked[p])) p++;
        if (masked[p] === "=") {
            p++;
            while (p < content.length && /\s/.test(masked[p])) p++;
            const fnLead = /^(?:async\s+)?(?:function\s*\*?\s*(?:[A-Za-z_$][\w$]*\s*)?)?/.exec(masked.slice(p));
            if (fnLead) p += fnLead[0].length;
        }
        if (masked[p] === "<") {
            const closeAngle = findBalancedClose(content, p, "<", ">", lang, masked);
            if (closeAngle > p) {
                p = closeAngle + 1;
                while (p < content.length && /\s/.test(masked[p])) p++;
            }
        }
        if (masked[p] === "(") return p;
    }
    return -1;
}

function trySkipInlineObjectType(content, masked, bracePos, bodyEnd, lang) {
    const closeB = findBalancedClose(content, bracePos, "{", "}", lang, masked);
    if (closeB <= bracePos) return -1;
    let after = closeB + 1;
    while (after < bodyEnd && /\s/.test(masked[after])) after++;
    const next = masked[after];
    const isReturnContinuation =
        next === "{" || (next === "=" && masked[after + 1] === ">") || next === "|" || next === "&" || next === "[";
    return isReturnContinuation ? closeB + 1 : -1;
}

function skipTsReturnTypeAnnotation(content, masked, startPos, bodyEnd, lang) {
    let p = startPos;
    while (p < bodyEnd && /\s/.test(masked[p])) p++;
    if (masked[p] !== ":") return p;
    p++;
    let angle = 0,
        paren = 0,
        bracket = 0;
    while (p < bodyEnd) {
        const ch = masked[p];
        if (ch === "<") angle++;
        else if (ch === ">" && angle > 0) angle--;
        else if (ch === "(") paren++;
        else if (ch === ")" && paren > 0) paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]" && bracket > 0) bracket--;
        else if (angle === 0 && paren === 0 && bracket === 0) {
            if (ch === "=" && masked[p + 1] === ">") break;
            if (ch === "{") {
                const nextPos = trySkipInlineObjectType(content, masked, p, bodyEnd, lang);
                if (nextPos > p) {
                    p = nextPos;
                    continue;
                }
                break;
            }
        }
        p++;
    }
    return p;
}

function resolveJsBodySpan(content, masked, closeIdx, defaultEnd, lang) {
    const p = skipTsReturnTypeAnnotation(content, masked, closeIdx + 1, defaultEnd, lang);
    const rest = masked.slice(p, Math.min(masked.length, defaultEnd));
    const braceRel = rest.indexOf("{");
    const arrowRel = rest.indexOf("=>");
    if (braceRel < 0) return { bodyStart: arrowRel >= 0 ? p + arrowRel + 2 : closeIdx + 1, bodyEnd: defaultEnd };
    if (
        arrowRel >= 0 &&
        arrowRel < braceRel &&
        !rest
            .slice(arrowRel + 2)
            .trimStart()
            .startsWith("{")
    ) {
        return { bodyStart: p + arrowRel + 2, bodyEnd: defaultEnd };
    }
    const braceAbs = p + braceRel;
    const closeBrace = findBalancedClose(content, braceAbs, "{", "}", lang, masked);
    return closeBrace > braceAbs
        ? { bodyStart: braceAbs + 1, bodyEnd: closeBrace }
        : { bodyStart: closeIdx + 1, bodyEnd: defaultEnd };
}

function findFunctionParamSpan(content, rel, startLine, endLine, symName, lang) {
    const parsed = parseAstSync(rel, content);
    try {
        if (parsed?.root) {
            const astSpan = findFunctionParamSpanAst(parsed.root, startLine, endLine, symName, lang);
            if (astSpan) {
                return {
                    openIdx: astSpan.openIdx,
                    closeIdx: astSpan.closeIdx,
                    bodyStart: astSpan.bodyStart,
                    bodyEnd: astSpan.bodyEnd,
                    fnStartIndex: astSpan.fnStartIndex,
                    fnEndIndex: astSpan.fnEndIndex,
                };
            }
        }
    } finally {
        parsed?.root?._tree?.delete?.();
    }

    const offsets = computeLineOffsets(content);
    const searchStart = offsets[Math.max(0, startLine - 1)] ?? 0;
    const searchEnd = offsets[Math.min(offsets.length - 1, Math.min(endLine, startLine + 6))] ?? content.length;
    const masked = maskCodePreservingLayout(content, lang);
    const slice = masked.slice(searchStart, searchEnd);
    const bareName = symName.split(/[.#]/).pop() || symName;

    const openIdx = findParamOpenIdx(content, masked, searchStart, slice, bareName, lang);
    if (openIdx < 0) return null;
    const closeIdx = findBalancedClose(content, openIdx, "(", ")", lang, masked);
    if (closeIdx < 0) return null;

    const defaultEnd = offsets[Math.min(offsets.length - 1, endLine)] ?? content.length;
    if (lang === "py") {
        // Skip optional Python `-> RetType:` annotation so body rename never touches return annotation!
        const afterClose = masked.slice(closeIdx + 1, defaultEnd);
        const colonIdx = afterClose.indexOf(":");
        const bodyStart = colonIdx >= 0 ? closeIdx + 1 + colonIdx + 1 : closeIdx + 1;
        return { openIdx, closeIdx, bodyStart, bodyEnd: defaultEnd };
    }
    const { bodyStart, bodyEnd } =
        lang === "js"
            ? resolveJsBodySpan(content, masked, closeIdx, defaultEnd, lang)
            : { bodyStart: closeIdx + 1, bodyEnd: defaultEnd };
    return { openIdx, closeIdx, bodyStart, bodyEnd };
}

function collectJsCallerForms(content, bareName, defRel, callerRel, targetFiles) {
    const forms = [];
    const masked = maskCodePreservingLayout(content, "js");
    const escaped = escapeRegExp(bareName);
    const allowedSpecs = new Set();
    for (const tf of targetFiles && targetFiles.size > 0 ? targetFiles : [defRel]) {
        for (const variant of buildSpecifierVariants(callerRel, tf)) allowedSpecs.add(variant);
    }
    const specResolvesToTarget = (spec) => allowedSpecs.has(String(spec || "").trim());

    const parsed = parseAstSync(callerRel, content);
    let usedAst = false;
    try {
        if (parsed?.root) {
            usedAst = true;
            for (let i = 0, n = parsed.root.namedChildCount || 0; i < n; i++) {
                const node = parsed.root.namedChild(i);
                if (node?.type !== "import_statement") continue;
                const srcNode = node.childForFieldName?.("source");
                if (!srcNode) continue;
                const spec = content.slice(srcNode.startIndex + 1, srcNode.endIndex - 1).trim();
                if (spec.startsWith(".") && !specResolvesToTarget(spec)) continue;
                const clause = node.namedChildren?.find((c) => c.type === "import_clause");
                if (!clause) continue;
                const walk = (x) => {
                    if (!x) return;
                    if (x.type === "namespace_import") {
                        const nm = x.namedChild(x.namedChildCount - 1)?.text;
                        if (nm && specResolvesToTarget(spec))
                            forms.push({ kind: "member", owner: nm, ident: bareName });
                    } else if (x.type === "import_specifier") {
                        const orig = (x.childForFieldName?.("name") ?? x.namedChild(0))?.text;
                        const alias = x.childForFieldName?.("alias")?.text;
                        if (orig === bareName) forms.push({ kind: "direct", ident: alias || bareName });
                    } else {
                        for (let k = 0; k < (x.namedChildCount || 0); k++) walk(x.namedChild(k));
                    }
                };
                walk(clause);
            }
        }
    } finally {
        parsed?.root?._tree?.delete?.();
    }

    if (!usedAst) {
        const namedRe = new RegExp(`^\\s*${escaped}(?:\\s+as\\s+([A-Za-z_$][\\w$]*))?\\s*$`);
        for (const m of masked.matchAll(
            /\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g,
        )) {
            const rawSlice = content.slice(m.index, m.index + m[0].length);
            const rawM = /\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/.exec(rawSlice);
            if (!rawM) continue;
            if (rawM[2].startsWith(".") && !specResolvesToTarget(rawM[2])) continue;
            for (const s of rawM[1].split(",")) {
                const sm = namedRe.exec(s);
                if (sm) forms.push({ kind: "direct", ident: sm[1] || bareName });
            }
        }
        for (const m of masked.matchAll(/\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g)) {
            const rawSlice = content.slice(m.index, m.index + m[0].length);
            const rawM = /\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/.exec(rawSlice);
            if (rawM && specResolvesToTarget(rawM[2])) forms.push({ kind: "member", owner: rawM[1], ident: bareName });
        }
    }

    // CJS requires (check masked keyword positions so commented `// const { foo } = require(...)` is ignored!)
    const cjsNamedRe = new RegExp(`^\\s*${escaped}(?:\\s*:\\s*([A-Za-z_$][\\w$]*))?\\s*$`);
    for (const m of content.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g)) {
        if (!/\brequire\s*\(/.test(masked.slice(m.index, m.index + m[0].length))) continue;
        if (m[2].startsWith(".") && !specResolvesToTarget(m[2])) continue;
        for (const s of m[1].split(",")) {
            const sm = cjsNamedRe.exec(s);
            if (sm) forms.push({ kind: "direct", ident: sm[1] || bareName });
        }
    }
    for (const m of content.matchAll(
        /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g,
    )) {
        if (!/\brequire\s*\(/.test(masked.slice(m.index, m.index + m[0].length))) continue;
        if (specResolvesToTarget(m[2])) forms.push({ kind: "member", owner: m[1], ident: bareName });
    }
    if (forms.length === 0 && new RegExp(`(?<![A-Za-z0-9_$])${escaped}\\s*\\(`).test(masked)) {
        forms.push({ kind: "direct", ident: bareName });
    }
    return forms;
}

function collectPyCallerForms(content, callerRel, bareName, symName, hasPyImplicitReceiver) {
    const forms = [];
    const escaped = escapeRegExp(bareName);
    const parsed = parseAstSync(callerRel, content);
    let usedAst = false;
    try {
        if (parsed?.root) {
            usedAst = true;
            for (let i = 0, n = parsed.root.namedChildCount || 0; i < n; i++) {
                const node = parsed.root.namedChild(i);
                if (node?.type !== "import_from_statement") continue;
                const modNode = node.childForFieldName?.("module_name");
                for (let j = 0, m = node.namedChildCount || 0; j < m; j++) {
                    const ch = node.namedChild(j);
                    if (!ch || (modNode && ch.id === modNode.id) || ch.type === "relative_import") continue;
                    if (ch.type === "aliased_import") {
                        const nm = ch.childForFieldName?.("name")?.text;
                        const alias = ch.childForFieldName?.("alias")?.text;
                        if (nm === bareName) forms.push({ kind: "direct", ident: alias || bareName });
                    } else if ((ch.type === "dotted_name" || ch.type === "identifier") && ch.text === bareName) {
                        forms.push({ kind: "direct", ident: bareName });
                    }
                }
            }
        }
    } finally {
        parsed?.root?._tree?.delete?.();
    }
    if (!usedAst) {
        const masked = maskCodePreservingLayout(content, "py");
        const partRe = new RegExp(`^\\s*${escaped}(?:\\s+as\\s+([A-Za-z_][\\w]*))?\\s*$`);
        for (const m of masked.matchAll(/\bfrom\s+[\w.]+\s+import\s+(?:\(([\s\S]*?)\)|([^\n]+))/g)) {
            const listText = m[1] ?? m[2] ?? "";
            for (const part of listText.split(",")) {
                const sm = partRe.exec(part);
                if (sm) forms.push({ kind: "direct", ident: sm[1] || bareName });
            }
        }
    }
    if (hasPyImplicitReceiver || symName.includes(".")) forms.push({ kind: "anyMember", ident: bareName });
    if (forms.length === 0) forms.push({ kind: "direct", ident: bareName });
    return forms;
}

function collectCallerLocalForms(
    content,
    symName,
    defRel,
    callerRel,
    lang,
    { targetFiles = null, hasPyImplicitReceiver = false } = {},
) {
    const bareName = symName.split(/[.#]/).pop() || symName;
    if (callerRel === defRel) {
        const selfForms = [{ kind: "direct", ident: bareName }];
        if (symName.includes(".")) selfForms.push({ kind: "member", owner: "this", ident: bareName });
        if ((lang === "py" && (hasPyImplicitReceiver || symName.includes("."))) || lang === "luau") {
            selfForms.push({ kind: "anyMember", ident: bareName });
        }
        return selfForms;
    }
    const forms =
        lang === "js"
            ? collectJsCallerForms(content, bareName, defRel, callerRel, targetFiles)
            : lang === "py"
              ? collectPyCallerForms(content, callerRel, bareName, symName, hasPyImplicitReceiver)
              : [
                    { kind: "direct", ident: bareName },
                    { kind: "anyMember", ident: bareName },
                ];

    const seen = new Set();
    return forms.filter((f) => {
        const k = `${f.kind}:${f.owner || ""}:${f.ident}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}

function splitPyKwarg(rawArg) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)([\s\S]*)$/.exec(rawArg.trim());
    return m ? { name: m[1], value: m[2].trim() } : null;
}

function transformCallArgList(
    rawArgs,
    slots,
    lang,
    siteLabel,
    warnings,
    { skipImplicitSelf = false, isUnboundPyClassCall = false } = {},
) {
    for (const arg of rawArgs) {
        const t = arg.raw.trim();
        if (t.startsWith("...") || (lang === "py" && /^\*{1,2}/.test(t))) {
            warnings.push(`Skipped call site ${siteLabel} containing spread argument (${t.slice(0, 24)}).`);
            return null;
        }
    }

    const effectiveSkipSelf = skipImplicitSelf && !isUnboundPyClassCall;
    const positionalArgs = [];
    const kwArgs = new Map(); // origParamName -> rawValue
    const kwArgOrder = [];
    if (lang === "py") {
        for (const arg of rawArgs) {
            const kw = splitPyKwarg(arg.raw);
            if (kw) {
                kwArgs.set(kw.name, kw.value);
                kwArgOrder.push(kw.name);
            } else {
                positionalArgs.push(arg.raw);
            }
        }
    } else {
        for (const arg of rawArgs) positionalArgs.push(arg.raw);
    }

    const OMITTED = Symbol("omitted");
    const mappedPos = [];
    const emittedKw = [];
    const usedKw = new Set();

    for (const slot of slots) {
        if (slot.kind === "orig") {
            if (effectiveSkipSelf && slot.origIndex === 0) continue;
            const origName = slot.origName ?? slot.name;
            if (lang === "py" && kwArgs.has(origName)) {
                usedKw.add(origName);
                emittedKw.push(`${slot.name}=${kwArgs.get(origName)}`);
                continue;
            }
            const argIdx = effectiveSkipSelf ? slot.origIndex - 1 : slot.origIndex;
            mappedPos.push(argIdx >= 0 && argIdx < positionalArgs.length ? positionalArgs[argIdx] : OMITTED);
        } else if (slot.kind === "added") {
            if (slot.passArg !== undefined && slot.passArg !== null) {
                mappedPos.push(String(slot.passArg));
            } else if (!slot.hasDefault) {
                mappedPos.push(defaultOmittedExpr(lang));
            } else {
                mappedPos.push(OMITTED);
            }
        }
    }
    // Preserve unknown kwargs (e.g. forwarded **kwargs) that weren't explicitly removed!
    const removedOrigNames = new Set(slots.removedOrigNames ?? []);
    if (lang === "py") {
        for (const k of kwArgOrder) {
            if (!usedKw.has(k) && !removedOrigNames.has(k)) {
                emittedKw.push(`${k}=${kwArgs.get(k)}`);
            }
        }
    }
    while (mappedPos.length > 0 && mappedPos[mappedPos.length - 1] === OMITTED) mappedPos.pop();
    const fallback = defaultOmittedExpr(lang);
    const allOut = [...mappedPos.map((v) => (v === OMITTED ? fallback : v)), ...emittedKw];
    return allOut.join(", ");
}

function isTsMethodOrInterfaceReturnTypeDecl(masked, matchStart, closeIdx) {
    let stmtStart = matchStart - 1;
    while (stmtStart >= 0 && masked[stmtStart] !== "\n" && masked[stmtStart] !== ";" && masked[stmtStart] !== "{") {
        stmtStart--;
    }
    const prefix = masked.slice(stmtStart + 1, matchStart).trim();
    if (
        !/^(?:(?:export|declare|abstract|public|private|protected|static|readonly|override|async|get|set)\s+)*$/.test(
            prefix,
        )
    ) {
        return false;
    }
    let i = closeIdx + 1;
    while (i < masked.length && /\s/.test(masked[i])) i++;
    if (masked[i] !== ":") return false;
    i++;
    let angle = 0,
        paren = 0,
        brace = 0,
        bracket = 0;
    const limit = Math.min(masked.length, i + 400);
    for (; i < limit; i++) {
        const ch = masked[i];
        if (ch === "<") angle++;
        else if (ch === ">" && angle > 0) angle--;
        else if (ch === "(") paren++;
        else if (ch === ")" && paren > 0) paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]" && bracket > 0) bracket--;
        else if (ch === "{") {
            if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) return true;
            brace++;
        } else if (ch === "}" && brace > 0) {
            brace--;
        } else if ((ch === ";" || ch === "\n") && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
            if (ch === ";") return true;
            let k = i + 1;
            while (k < limit && /\s/.test(masked[k])) k++;
            if (masked[k] === "{" || masked[k] === "}" || /^[A-Za-z_$]/.test(masked[k] || "")) return true;
        }
    }
    return false;
}

function matchAstMemberCallForm(form, obj, prop, lang, defOwnerName) {
    if (prop?.text !== form.ident) return null;
    if (form.kind === "member") return obj?.text === form.owner ? { isUnboundPyClassCall: false } : null;
    // Python unbound class call: `MyClass.method(inst, ...)`
    if (lang === "py" && obj?.type === "identifier" && defOwnerName && obj.text === defOwnerName) {
        return { isUnboundPyClassCall: true };
    }
    // Allow instance calls (`self.m()`, `c.m()`); skip unrelated capitalized class names (`OtherClass.m()`).
    const isOtherPyClass =
        lang === "py" &&
        defOwnerName &&
        obj?.type === "identifier" &&
        /^[A-Z]/.test(obj.text) &&
        obj.text !== defOwnerName;
    return isOtherPyClass ? null : { isUnboundPyClassCall: false };
}

function matchAstCallTarget(fnNode, forms, lang, defOwnerName) {
    const isMemberFn = fnNode.type === "member_expression" || fnNode.type === "attribute";
    const prop = isMemberFn
        ? (fnNode.childForFieldName?.("property") ?? fnNode.childForFieldName?.("attribute"))
        : null;
    const obj = isMemberFn ? fnNode.childForFieldName?.("object") : null;
    for (const form of forms) {
        if (form.kind === "direct" && fnNode.type === "identifier" && fnNode.text === form.ident) {
            return { isUnboundPyClassCall: false };
        }
        if ((form.kind === "member" || form.kind === "anyMember") && isMemberFn) {
            const hit = matchAstMemberCallForm(form, obj, prop, lang, defOwnerName);
            if (hit) return hit;
        }
    }
    return null;
}

function tryBuildAstCallSiteEdit(node, forms, rel, defRel, defParamOpenIdx, lang, offsets, defOwnerName, seenOpens) {
    if (node.type !== "call_expression" && node.type !== "call") return null;
    const fnNode = node.childForFieldName?.("function");
    const argsNode = node.childForFieldName?.("arguments");
    if (!fnNode || !argsNode || !argsNode.text?.startsWith("(") || !argsNode.text?.endsWith(")")) return null;
    const p = argsNode.startIndex;
    if ((rel === defRel && p === defParamOpenIdx) || seenOpens.has(p)) return null;
    const hit = matchAstCallTarget(fnNode, forms, lang, defOwnerName);
    if (!hit) return null;
    seenOpens.add(p);
    return {
        start: p + 1,
        end: argsNode.endIndex - 1,
        lineNum: offsetToLine(offsets, p),
        isUnboundPyClassCall: hit.isUnboundPyClassCall,
    };
}

function collectAstCallSites(content, rel, forms, defRel, defParamOpenIdx, lang, offsets, defOwnerName) {
    if (lang === "luau") return null;
    const parsed = parseAstSync(rel, content);
    if (!parsed?.root) return null;
    const edits = [];
    const seenOpens = new Set();
    try {
        const stack = [parsed.root];
        while (stack.length > 0) {
            const node = stack.pop();
            if (!node) continue;
            const edit = tryBuildAstCallSiteEdit(
                node,
                forms,
                rel,
                defRel,
                defParamOpenIdx,
                lang,
                offsets,
                defOwnerName,
                seenOpens,
            );
            if (edit) edits.push(edit);
            for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) stack.push(node.namedChild(i));
        }
    } finally {
        parsed.root._tree?.delete?.();
    }
    return edits;
}

function findAndRewriteCallSitesInFile(
    content,
    rel,
    defRel,
    defParamOpenIdx,
    symName,
    slots,
    lang,
    warnings,
    callOpts = {},
) {
    const { targetFiles = null, hasPyImplicitReceiver = false, defOwnerName = "" } = callOpts;
    const forms = collectCallerLocalForms(content, symName, defRel, rel, lang, { targetFiles, hasPyImplicitReceiver });
    if (forms.length === 0) return [];
    const offsets = computeLineOffsets(content);

    let edits = collectAstCallSites(content, rel, forms, defRel, defParamOpenIdx, lang, offsets, defOwnerName);
    if (edits === null) {
        const masked = maskCodePreservingLayout(content, lang);
        edits = [];
        const seenOpens = new Set();
        const memberSep = lang === "luau" ? "[.:]" : "\\.";

        for (const form of forms) {
            let re;
            if (form.kind === "direct") {
                re = new RegExp(`(?<![A-Za-z0-9_$.])${escapeRegExp(form.ident)}(?![A-Za-z0-9_$])`, "g");
            } else if (form.kind === "member") {
                re = new RegExp(
                    `(?<![A-Za-z0-9_$])${escapeRegExp(form.owner)}\\s*${memberSep}\\s*${escapeRegExp(form.ident)}(?![A-Za-z0-9_$])`,
                    "g",
                );
            } else {
                re = new RegExp(`${memberSep}\\s*${escapeRegExp(form.ident)}(?![A-Za-z0-9_$])`, "g");
            }
            let m;
            while ((m = re.exec(masked)) !== null) {
                const matchStart = m.index;
                const matchEnd = matchStart + m[0].length;
                const beforeSlice = masked.slice(Math.max(0, matchStart - 40), matchStart);
                if (/\b(?:function\*?|def|class)\s+$/.test(beforeSlice)) continue;
                if (lang === "luau" && /\bfunction\s+[A-Za-z_][A-Za-z0-9_.]*\s*$/.test(beforeSlice)) continue;
                if (
                    form.kind === "direct" &&
                    (lang === "luau" ? /(?:\?\.|\.|->|:)\s*$/ : /(?:\?\.|\.|->)\s*$/).test(beforeSlice)
                )
                    continue;

                let p = matchEnd;
                while (p < masked.length && /\s/.test(masked[p])) p++;
                // Skip TS generic type args only when content inside `<...>` cannot be boolean/statement expressions (RA-023)
                if (lang === "js" && masked[p] === "<") {
                    const closeAngle = findBalancedClose(content, p, "<", ">", lang, masked);
                    if (closeAngle > p && !/(?:&&|\|\||[;{}])/.test(masked.slice(p + 1, closeAngle))) {
                        let q = closeAngle + 1;
                        while (q < masked.length && /\s/.test(masked[q])) q++;
                        if (masked[q] === "(") p = q;
                    }
                }
                if (masked[p] !== "(") continue;
                if (rel === defRel && p === defParamOpenIdx) continue;
                if (seenOpens.has(p)) continue;

                const closeIdx = findBalancedClose(content, p, "(", ")", lang, masked);
                if (closeIdx < 0) continue;
                const afterClose = masked.slice(closeIdx + 1, Math.min(masked.length, closeIdx + 48)).trimStart();
                if (afterClose.startsWith("{") || afterClose.startsWith("=>")) continue;
                if (
                    lang === "js" &&
                    afterClose.startsWith(":") &&
                    isTsMethodOrInterfaceReturnTypeDecl(masked, matchStart, closeIdx)
                )
                    continue;

                const isUnboundPyClassCall =
                    lang === "py" &&
                    Boolean(defOwnerName) &&
                    new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(defOwnerName)}\\s*\\.\\s*$`).test(
                        beforeSlice + m[0].slice(0, m[0].indexOf(".") + 1),
                    );
                seenOpens.add(p);
                edits.push({
                    start: p + 1,
                    end: closeIdx,
                    lineNum: offsetToLine(offsets, p),
                    isUnboundPyClassCall,
                });
            }
        }
    }
    if (edits.length === 0) return [];

    // O(E log E) nesting tree via start-ascending sort + stack (RA-082)
    edits.sort((a, b) => a.start - b.start || b.end - a.end);
    const childrenByIdx = edits.map(() => []);
    const isChild = new Array(edits.length).fill(false);
    const stack = [];
    for (let i = 0; i < edits.length; i++) {
        while (stack.length > 0 && edits[stack[stack.length - 1]].end < edits[i].start) stack.pop();
        if (stack.length > 0 && edits[stack[stack.length - 1]].end >= edits[i].end) {
            childrenByIdx[stack[stack.length - 1]].push(i);
            isChild[i] = true;
        }
        stack.push(i);
    }

    const resolveNode = (idx) => {
        const node = edits[idx];
        const childEdits = [];
        for (const childIdx of childrenByIdx[idx]) {
            const c = resolveNode(childIdx);
            if (c) childEdits.push(c);
        }
        let inner = content.slice(node.start, node.end);
        if (childEdits.length > 0) {
            const relEdits = childEdits.map((c) => ({
                start: c.start - node.start,
                end: c.end - node.start,
                replacement: c.replacement,
            }));
            inner = applyByteEdits(inner, relEdits);
        }
        const rawArgs = splitTopLevelDelimited(inner, { isParamList: false, lang });
        const rewritten = transformCallArgList(rawArgs, slots, lang, `${rel}:L${node.lineNum}`, warnings, {
            skipImplicitSelf: hasPyImplicitReceiver,
            isUnboundPyClassCall: Boolean(node.isUnboundPyClassCall),
        });
        if (rewritten !== null && rewritten !== inner.trim()) {
            return { start: node.start, end: node.end, replacement: rewritten };
        }
        if (childEdits.length > 0) {
            return { start: node.start, end: node.end, replacement: inner };
        }
        return null;
    };

    const topEdits = [];
    for (let i = 0; i < edits.length; i++) {
        if (isChild[i]) continue;
        const resolved = resolveNode(i);
        if (resolved) topEdits.push(resolved);
    }
    return topEdits;
}

/**
 * Resolve ALL renames simultaneously against original `slots` so swaps like
 * `['a:b', 'b:a']` update both signatures and bodies atomically (RA-026).
 */
function applyParamRenames(slots, renameSpecs, label) {
    const renameMap = new Map();
    const plannedUpdates = [];
    for (const rSpec of renameSpecs) {
        const parts = String(rSpec).split(":");
        if (parts.length !== 2 || !VALID_IDENT_RE.test(parts[0].trim()) || !VALID_IDENT_RE.test(parts[1].trim())) {
            return { error: `Invalid renameParam "${rSpec}". Expected "old:new".` };
        }
        const [oldP, newP] = [parts[0].trim(), parts[1].trim()];
        if (renameMap.has(oldP)) return { error: `Duplicate renameParam source "${oldP}" in ${label}.` };
        const slot = slots.find((s) => s.name === oldP);
        if (!slot) return { error: `Parameter "${oldP}" not found in ${label}.` };
        renameMap.set(oldP, newP);
        plannedUpdates.push({ slot, oldP, newP });
    }
    for (const { slot, oldP, newP } of plannedUpdates) {
        slot.origName = slot.origName ?? oldP;
        slot.raw = slot.raw.replace(new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(oldP)}(?![A-Za-z0-9_$])`), newP);
        slot.name = newP;
    }
    const bodyRenames = plannedUpdates.map(({ oldP, newP }) => ({ oldP, newP }));
    return { bodyRenames, renameMap };
}

function applyRemoveAndReorderSlots(slots, rawRemoves, rawReorder, label) {
    let cur = slots;
    const removedOrigNames = [];
    const applyRemove = () => {
        const removeIdxSet = new Set();
        for (const rem of rawRemoves) {
            const remStr = String(rem).trim();
            let idx = cur.findIndex((s) => (s.origName ?? s.name) === remStr || s.name === remStr);
            if (idx < 0 && /^\d+$/.test(remStr)) {
                const num = Number(remStr);
                if (num >= 0 && num < cur.length) idx = num;
            }
            if (idx < 0) return `Parameter "${remStr}" not found in ${label}.`;
            removeIdxSet.add(idx);
        }
        // Splice in descending index order so `removeParam: ['0', '1']` removes both 0 and 1!
        for (const idx of [...removeIdxSet].sort((a, b) => b - a)) {
            const [removed] = cur.splice(idx, 1);
            if (removed) removedOrigNames.push(removed.origName ?? removed.name);
        }
        return null;
    };
    const applyReorder = () => {
        if (!rawReorder || rawReorder.length === 0) return null;
        const used = new Set();
        const next = [];
        for (const item of rawReorder) {
            let idx = cur.findIndex((s, i) => !used.has(i) && ((s.origName ?? s.name) === item || s.name === item));
            if (idx < 0 && /^\d+$/.test(item)) {
                const num = Number(item);
                if (num >= 0 && num < cur.length && !used.has(num)) idx = num;
            }
            if (idx < 0) {
                return `Reorder parameter "${item}" not found in ${label} (${cur.map((s) => s.name).join(", ")}).`;
            }
            used.add(idx);
            next.push(cur[idx]);
        }
        for (let i = 0; i < cur.length; i++) {
            if (!used.has(i)) next.push(cur[i]);
        }
        cur = next;
        return null;
    };

    const removeSet = new Set(rawRemoves.map((r) => String(r).trim()));
    const reorderFirst = Boolean(rawReorder && rawReorder.some((r) => removeSet.has(r)));
    const firstErr = reorderFirst ? applyReorder() : applyRemove();
    if (firstErr) return { error: firstErr };
    const secondErr = reorderFirst ? applyRemove() : applyReorder();
    if (secondErr) return { error: secondErr };
    cur.removedOrigNames = removedOrigNames;
    return { slots: cur };
}

function applyParamAdditions(slots, addSpecs, opts, { lang, warnings }) {
    let addedNeedsCallUpdate = false;
    const cleanedSpecs = addSpecs.map((s) => String(s).trim()).filter(Boolean);
    const isArrPass = Array.isArray(opts.passArg);
    const hasScalarPass = !isArrPass && opts.passArg !== undefined && opts.passArg !== null;
    if (hasScalarPass && cleanedSpecs.length > 1) {
        return {
            error: `Ambiguous scalar passArg "${opts.passArg}" with ${cleanedSpecs.length} added parameters; pass an array matching addParam.`,
        };
    }
    const passList = isArrPass ? opts.passArg : hasScalarPass ? [opts.passArg] : [];
    let addIdx = 0;
    for (const trimmed of cleanedSpecs) {
        const meta = extractParamMeta(trimmed, -1, lang);
        const slotPassArg = isArrPass
            ? addIdx < passList.length
                ? passList[addIdx]
                : undefined
            : passList.length === 1
              ? passList[0]
              : undefined;
        addIdx++;
        const slot = {
            kind: "added",
            raw: trimmed,
            name: meta.name,
            hasDefault: meta.hasDefault,
            isRest: meta.isRest,
            passArg: slotPassArg,
        };
        if (slotPassArg !== undefined && slotPassArg !== null) {
            addedNeedsCallUpdate = true;
        } else if (!meta.hasDefault) {
            addedNeedsCallUpdate = true;
            warnings.push(
                `Added parameter "${trimmed}" has no default value and no passArg; call sites will pass ${defaultOmittedExpr(lang)}.`,
            );
        }
        const restIdx = slots.findIndex((s) => s.isRest);
        if (restIdx >= 0 && !slot.isRest) slots.splice(restIdx, 0, slot);
        else slots.push(slot);
    }
    return { addedNeedsCallUpdate };
}

function classifyJsObjectShorthand(bodyMasked, startIdx, endIdx) {
    let prevIdx = startIdx - 1;
    while (prevIdx >= 0 && /\s/.test(bodyMasked[prevIdx])) prevIdx--;
    let nextIdx = endIdx;
    while (nextIdx < bodyMasked.length && /\s/.test(bodyMasked[nextIdx])) nextIdx++;
    const prevCh = prevIdx >= 0 ? bodyMasked[prevIdx] : "";
    const nextCh = nextIdx < bodyMasked.length ? bodyMasked[nextIdx] : "";
    if (nextCh === ":" && bodyMasked[nextIdx + 1] !== ":" && (prevIdx < 0 || prevCh === "{" || prevCh === ",")) {
        return "skip";
    }
    if ((prevCh !== "{" && prevCh !== ",") || (nextCh !== "}" && nextCh !== "," && nextCh !== "=")) {
        return "rename";
    }
    const braceIdx = scanBalancedBrace(bodyMasked, prevIdx, -1);
    if (braceIdx < 0) return "rename";
    const beforeBrace = bodyMasked.slice(Math.max(0, braceIdx - 60), braceIdx).trimEnd();
    const closeIdx = scanBalancedBrace(bodyMasked, braceIdx + 1, 1);
    const afterClose = closeIdx >= 0 ? bodyMasked.slice(closeIdx + 1, Math.min(bodyMasked.length, closeIdx + 48)) : "";
    if (/\b(?:const|let|var)\s*$/.test(beforeBrace) || /^\s*=(?!=|>)/.test(afterClose)) {
        return nextCh === "=" ? "destr-default" : "skip";
    }
    if (nextCh === "=") return "rename";
    if (/\b(?:return|yield|await|default)\s*$/.test(beforeBrace) || /(?:=>|[=(,:?[&|!+\-*/])\s*$/.test(beforeBrace)) {
        return "shorthand";
    }
    return "rename";
}

function buildSignatureBodyRenameEdits(defBefore, rel, paramSpan, renameMap, bodyRenames, lang) {
    const edits = [];
    if (bodyRenames.length === 0 || paramSpan.bodyEnd <= paramSpan.bodyStart) return edits;

    // Single-pass simultaneous rename via AST (or combined regex fallback) so swaps `a<->b` work cleanly!
    const parsed = parseAstSync(rel, defBefore);
    try {
        if (parsed?.root) {
            const shadowedStack = [];
            const walk = (node, shadowedSet) => {
                if (!node || node.endIndex <= paramSpan.bodyStart || node.startIndex >= paramSpan.bodyEnd) return;
                if (node.type === "comment" || node.type === "string_fragment") return;
                let nextShadowed = shadowedSet;
                // Track inner scope bindings matching any renamed param
                if (node.type === "variable_declarator") {
                    const nm = node.childForFieldName?.("name");
                    if (nm?.type === "identifier" && renameMap.has(nm.text)) {
                        nextShadowed = new Set(nextShadowed);
                        nextShadowed.add(nm.text);
                    }
                } else if (
                    !(node.startIndex === paramSpan.fnStartIndex && node.endIndex === paramSpan.fnEndIndex) &&
                    (node.type === "function_declaration" ||
                        node.type === "function_expression" ||
                        node.type === "arrow_function" ||
                        node.type === "function_definition")
                ) {
                    const params = node.childForFieldName?.("parameters") ?? node.childForFieldName?.("parameter");
                    if (params) {
                        for (const pName of renameMap.keys()) {
                            if (
                                new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(pName)}(?![A-Za-z0-9_$])`).test(
                                    params.text || "",
                                )
                            ) {
                                nextShadowed = new Set(nextShadowed);
                                nextShadowed.add(pName);
                            }
                        }
                    }
                }
                if (
                    node.startIndex >= paramSpan.bodyStart &&
                    node.endIndex <= paramSpan.bodyEnd &&
                    (node.type === "identifier" ||
                        node.type === "shorthand_property_identifier" ||
                        node.type === "shorthand_property_identifier_pattern")
                ) {
                    const oldP = node.text;
                    if (renameMap.has(oldP) && !nextShadowed.has(oldP)) {
                        const p = node.parent;
                        const isMemberProp =
                            p &&
                            (((p.type === "member_expression" || p.type === "optional_chain_expression") &&
                                p.childForFieldName?.("property")?.id === node.id) ||
                                (p.type === "attribute" && p.childForFieldName?.("attribute")?.id === node.id) ||
                                (p.type === "pair" && p.childForFieldName?.("key")?.id === node.id) ||
                                (p.type === "keyword_argument" && p.childForFieldName?.("name")?.id === node.id) ||
                                (p.type === "pair_pattern" && p.childForFieldName?.("key")?.id === node.id));
                        if (!isMemberProp) {
                            const newP = renameMap.get(oldP);
                            if (
                                node.type === "shorthand_property_identifier" ||
                                node.type === "shorthand_property_identifier_pattern"
                            ) {
                                edits.push({
                                    start: node.startIndex,
                                    end: node.endIndex,
                                    replacement: `${oldP}: ${newP}`,
                                });
                            } else {
                                edits.push({ start: node.startIndex, end: node.endIndex, replacement: newP });
                            }
                        }
                    }
                    return;
                }
                for (let i = 0; i < (node.namedChildCount || 0); i++) {
                    walk(node.namedChild(i), nextShadowed);
                }
            };
            walk(parsed.root, new Set());
            void shadowedStack;
            return edits;
        }
    } finally {
        parsed?.root?._tree?.delete?.();
    }

    const bodyRaw = defBefore.slice(paramSpan.bodyStart, paramSpan.bodyEnd);
    const bodyMasked = maskCodePreservingLayout(bodyRaw, lang);
    const alt = bodyRenames
        .map(({ oldP }) => escapeRegExp(oldP))
        .sort((a, b) => b.length - a.length)
        .join("|");
    const combinedRe = new RegExp(`(?<![A-Za-z0-9_$.])(${alt})(?![A-Za-z0-9_$])`, "g");
    let m;
    while ((m = combinedRe.exec(bodyMasked)) !== null) {
        const oldP = m[1];
        const newP = renameMap.get(oldP);
        if (!newP) continue;
        const absStart = paramSpan.bodyStart + m.index;
        const absEnd = absStart + oldP.length;
        if (lang === "js") {
            const action = classifyJsObjectShorthand(bodyMasked, m.index, m.index + oldP.length);
            if (action === "skip") continue;
            if (action === "shorthand" || action === "destr-default") {
                edits.push({ start: absStart, end: absEnd, replacement: `${oldP}: ${newP}` });
                continue;
            }
        } else {
            let p = m.index - 1;
            while (p >= 0 && (bodyMasked[p] === " " || bodyMasked[p] === "\t")) p--;
            let q = m.index + oldP.length;
            while (q < bodyMasked.length && (bodyMasked[q] === " " || bodyMasked[q] === "\t")) q++;
            if (
                bodyMasked[q] === ":" &&
                bodyMasked[q + 1] !== ":" &&
                (p < 0 || bodyMasked[p] === "{" || bodyMasked[p] === "," || bodyMasked[p] === "\n")
            ) {
                continue;
            }
            if (lang === "py" && bodyMasked[q] === "=" && bodyMasked[q + 1] !== "=") continue;
        }
        edits.push({ start: absStart, end: absEnd, replacement: newP });
    }
    return edits;
}

function collectSignatureCandidateFiles(graph, defRel, defNodes) {
    const candidateFiles = new Set([defRel]);
    if (!graph?.edges?.length) return { candidateFiles, barrelFiles: new Set([defRel]) };
    const defIds = new Set(defNodes.map((n) => n.id));
    const { nodeById, barrelIds, barrelFiles } = collectBarrelReexportChain(graph, defIds, new Set([defRel]), {
        excludeInterfaceDispatch: true,
    });
    for (const bf of barrelFiles) candidateFiles.add(bf);
    for (const e of graph.edges) {
        if (
            !CALL_RELATIONS.has(e.relation) ||
            e.confidence === "interface_dispatch" ||
            e.relation === "interface_dispatch"
        )
            continue;
        const fromNode = nodeById.get(e.source);
        if (!fromNode || NON_CODE_FILE_NODE_KINDS.has(fromNode.kind)) continue;
        const fromRel = normalizeRel(fromNode.path || fromNode.file);
        if (!fromRel || !CODE_EXT_RE.test(fromRel)) continue;
        const toRel = normalizeRel(nodeById.get(e.target)?.path || nodeById.get(e.target)?.file);
        if (defIds.has(e.target) || barrelIds.has(e.target) || barrelFiles.has(toRel)) {
            candidateFiles.add(fromRel);
        }
    }
    return { candidateFiles, barrelFiles };
}

export async function runChangeSignature(absRoot, realRoot, ctxDir, posArgs, opts) {
    const spec = String(posArgs[0] || opts.target || "").trim();
    if (!spec) {
        return {
            ok: false,
            op: "change-signature",
            error: "Missing target. Expected <file:symbol> or unambiguous <symbol>.",
        };
    }
    const colon = spec.lastIndexOf(":");
    if (colon === 0) {
        return {
            ok: false,
            op: "change-signature",
            error: `Invalid target "${spec}". Expected <file:symbol> or unambiguous <symbol>.`,
        };
    }

    const warnings = [];
    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts, warnings);
    const matchNodeName = (n, qLower) => {
        const nm = String(n.name || "").toLowerCase();
        const qual = String(qualifiedName(n) || n.name || "").toLowerCase();
        const ownerQual = n.owner ? `${n.owner}.${n.name}`.toLowerCase() : "";
        return nm === qLower || qual === qLower || ownerQual === qLower || qual.endsWith(`.${qLower}`);
    };

    let symSpec = "";
    let defRel = "";
    let defAbs = "";
    let defNodes = [];

    if (colon > 0) {
        const filePart = spec.slice(0, colon).trim();
        symSpec = spec.slice(colon + 1).trim();
        if (!symSpec) {
            return { ok: false, op: "change-signature", error: `Missing symbol name in "${spec}".`, warnings };
        }
        const fileRes = resolvePatchTargetFile(absRoot, realRoot, graph, filePart);
        if (fileRes.error) return { ok: false, op: "change-signature", error: fileRes.error, warnings };
        defRel = fileRes.rel;
        defAbs = fileRes.abs;
        const qLower = symSpec.toLowerCase();
        defNodes = (graph?.nodes ?? []).filter(
            (n) => normalizeRel(n.path || n.file) === defRel && !isFileLikeNode(n) && matchNodeName(n, qLower),
        );
        if (defNodes.length === 0) {
            return {
                ok: false,
                op: "change-signature",
                error: `Symbol "${symSpec}" not found in ${defRel}.`,
                warnings,
            };
        }
        if (defNodes.length > 1) {
            return {
                ok: false,
                op: "change-signature",
                error: `Symbol "${symSpec}" is ambiguous in ${defRel}: ${defNodes.map((n) => `${n.name} (${n.span})`).join(", ")}.`,
                warnings,
            };
        }
    } else {
        symSpec = spec;
        const qLower = symSpec.toLowerCase();
        const callableKinds = new Set(["function", "method", "constructor", "arrow_function"]);
        const allMatches = (graph?.nodes ?? []).filter((n) => {
            if (isFileLikeNode(n)) return false;
            const rel = normalizeRel(n.path || n.file);
            return Boolean(rel && CODE_EXT_RE.test(rel) && matchNodeName(n, qLower));
        });
        const preferred = allMatches.filter((n) => callableKinds.has(String(n.kind || "").toLowerCase()));
        defNodes = preferred.length > 0 ? preferred : allMatches;
        if (defNodes.length === 0) {
            return {
                ok: false,
                op: "change-signature",
                error: `Symbol "${symSpec}" not found in graph. Expected <file:symbol> or unambiguous <symbol>.`,
                warnings,
            };
        }
        if (defNodes.length > 1) {
            const choices = defNodes
                .slice(0, 8)
                .map((n) => `${normalizeRel(n.path || n.file)}:${n.name}${n.span ? ` (${n.span})` : ""}`)
                .join(", ");
            return {
                ok: false,
                op: "change-signature",
                error: `Symbol "${symSpec}" is ambiguous (${defNodes.length} matches). Specify <file:symbol>: ${choices}.`,
                warnings,
            };
        }
        const fileRes = resolvePatchTargetFile(
            absRoot,
            realRoot,
            graph,
            normalizeRel(defNodes[0].path || defNodes[0].file),
        );
        if (fileRes.error) return { ok: false, op: "change-signature", error: fileRes.error, warnings };
        defRel = fileRes.rel;
        defAbs = fileRes.abs;
    }

    const lang = langOfFile(defRel);
    const defOriginalBytes = readFileSync(defAbs);
    const defDecoded = decodeStrictUtf8(defOriginalBytes, defRel);
    if (defDecoded.error) return { ok: false, op: "change-signature", error: defDecoded.error, warnings };
    const defBefore = defDecoded.text;

    await warmGrammars([defAbs]);

    const defNode = defNodes[0];
    const span = parseNodeSpan(defNode);
    if (!span)
        return {
            ok: false,
            op: "change-signature",
            error: `Symbol "${symSpec}" in ${defRel} has no line span.`,
            warnings,
        };

    const paramSpan = findFunctionParamSpan(defBefore, defRel, span.start, span.end, defNode.name, lang);
    if (!paramSpan) {
        return {
            ok: false,
            op: "change-signature",
            error: `Could not locate parameter list for ${defRel}:${defNode.name}.`,
            warnings,
        };
    }

    const origInner = defBefore.slice(paramSpan.openIdx + 1, paramSpan.closeIdx);
    const origItems = splitTopLevelDelimited(origInner, { isParamList: true, lang });
    let slots = origItems.map((it, idx) => ({ ...extractParamMeta(it.raw, idx, lang), origName: null }));
    for (const s of slots) s.origName = s.name;
    const hasPyImplicitReceiver =
        lang === "py" && slots.length > 0 && (slots[0].name === "self" || slots[0].name === "cls");
    const defOwnerName = defNode.owner || (defNode.name?.includes(".") ? defNode.name.split(".")[0] : "");
    const label = `${defRel}:${defNode.name}`;

    const renameSpecs = opts.renameParam
        ? Array.isArray(opts.renameParam)
            ? opts.renameParam
            : [opts.renameParam]
        : [];
    const renameRes = applyParamRenames(slots, renameSpecs, label);
    if (renameRes.error) return { ok: false, op: "change-signature", error: renameRes.error, warnings };

    const rawRemoves =
        opts.removeParam !== undefined && opts.removeParam !== null
            ? Array.isArray(opts.removeParam)
                ? opts.removeParam
                : [opts.removeParam]
            : [];
    const rawReorder = opts.reorder
        ? Array.isArray(opts.reorder)
            ? opts.reorder
            : String(opts.reorder)
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
        : null;
    const slotRes = applyRemoveAndReorderSlots(slots, rawRemoves, rawReorder, label);
    if (slotRes.error) return { ok: false, op: "change-signature", error: slotRes.error, warnings };
    slots = slotRes.slots;

    const addSpecs = opts.addParam ? (Array.isArray(opts.addParam) ? opts.addParam : [opts.addParam]) : [];
    const addRes = applyParamAdditions(slots, addSpecs, opts, { lang, warnings });
    if (addRes.error) return { ok: false, op: "change-signature", error: addRes.error, warnings };
    const addedNeedsCallUpdate = addRes.addedNeedsCallUpdate;

    const newParamInner = slots.map((s) => s.raw).join(", ");
    const orderOrCountChanged =
        rawRemoves.length > 0 ||
        Boolean(rawReorder?.length) ||
        addedNeedsCallUpdate ||
        (lang === "py" && renameRes.bodyRenames.length > 0);

    const defEdits = [];
    if (newParamInner !== origInner) {
        defEdits.push({ start: paramSpan.openIdx + 1, end: paramSpan.closeIdx, replacement: newParamInner });
    }
    defEdits.push(
        ...buildSignatureBodyRenameEdits(
            defBefore,
            defRel,
            paramSpan,
            renameRes.renameMap,
            renameRes.bodyRenames,
            lang,
        ),
    );

    const sigCandidates = orderOrCountChanged
        ? collectSignatureCandidateFiles(graph, defRel, defNodes)
        : { candidateFiles: new Set([defRel]), barrelFiles: new Set([defRel]) };
    const { candidateFiles, barrelFiles } = sigCandidates;

    const candidateAbsList = [];
    for (const rel of candidateFiles) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, rel, { noSymlinks: true });
        if (safe) candidateAbsList.push(safe.realFile);
    }
    if (candidateAbsList.length > 0) await warmGrammars(candidateAbsList);

    const plannedRaw = [];
    let callSitesUpdated = 0;

    for (const rel of [...candidateFiles].sort()) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, rel, { noSymlinks: true });
        if (!safe) continue;
        const originalBytes = rel === defRel ? defOriginalBytes : readFileSync(safe.realFile);
        const decoded = rel === defRel ? { text: defBefore, error: null } : decodeStrictUtf8(originalBytes, rel);
        if (decoded.error) {
            warnings.push(`Skipped ${rel}: non-UTF-8 content.`);
            continue;
        }
        const before = decoded.text;
        let after = rel === defRel && defEdits.length > 0 ? applyByteEdits(before, defEdits) : before;
        if (orderOrCountChanged) {
            const shiftedOpenIdx = rel === defRel ? paramSpan.openIdx : -1;
            const callEdits = findAndRewriteCallSitesInFile(
                after,
                rel,
                defRel,
                shiftedOpenIdx,
                defNode.name,
                slots,
                langOfFile(rel),
                warnings,
                { targetFiles: barrelFiles, hasPyImplicitReceiver, defOwnerName },
            );
            callSitesUpdated += callEdits.length;
            if (callEdits.length > 0) after = applyByteEdits(after, callEdits);
        }
        if (after !== before) {
            plannedRaw.push({
                file: rel,
                abs: safe.realFile,
                originalBytes,
                before,
                after,
                diffSummary: computeDiffSummary(rel, before, after),
            });
        }
    }

    const summary = `change-signature ${defRel}:${defNode.name}(${origInner.trim()}) -> (${newParamInner}) across ${plannedRaw.length} file(s), ${callSitesUpdated} call site(s) updated`;
    return finalizeRefactorPlan(
        absRoot,
        ctxDir,
        "change-signature",
        plannedRaw,
        warnings,
        summary,
        { symbol: `${defRel}:${defNode.name}`, callSitesUpdated, newSignature: `${defNode.name}(${newParamInner})` },
        opts,
    );
}
