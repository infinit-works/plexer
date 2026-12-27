import { readFileSync } from "node:fs";
import { parseAstSync } from "../../health/ast-slop.js";
import { warmGrammars } from "../../graph/grammars.js";
import { resolvePatchTargetFile } from "../patch.js";
import { isFileLikeNode, NON_CODE_FILE_NODE_KINDS } from "../../util/fs.js";
import { qualifiedName } from "../../util/graph-types.js";
import {
    escapeRegExp,
    parseNodeSpan,
    resolveSafeRepoFile,
    plural,
    computeLineStarts as computeLineOffsets,
    offsetToLine,
} from "../../util/spans.js";
import {
    CALL_RELATIONS,
    CODE_EXT_RE,
    VALID_IDENT_RE,
    applyByteEdits,
    buildSpecifierVariants,
    collectBarrelReexportChain,
    decodeStrictUtf8,
    defaultOmittedExpr,
    extractParamMeta,
    finalizeRefactorPlan,
    findBalancedClose,
    langOfFile,
    loadOrBuildGraph,
    maskCodePreservingLayout,
    normalizeRel,
    scanBalancedBrace,
    splitTopLevelDelimited,
    withAst,
} from "./shared.js";

// ============================================================================
// OP 1: change-signature <file:sym>
// ============================================================================

const FUNCTION_TYPES = new Set([
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "generator_function",
    "arrow_function",
    "method_definition",
    "method_declaration",
    "method_signature",
    "function_definition",
    "function_item",
    "function",
    "local_function",
]);
/** Languages whose calls are found by the imports and names of a file. In others, only the index knows them. */
const NAMED_CALLS_RE = /\.(?:[mc]?[jt]sx?|vue|svelte|astro|pyi?|luau?)$/i;
const RUST_SELF_RE = /^(?:&\s*(?:'\w+\s+)?)?(?:mut\s+)?self\b/;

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
        if (FUNCTION_TYPES.has(node.type)) {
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
                        isAccessor: node.children.some((child) => child.type === "get" || child.type === "set"),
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
                    isAccessor: astSpan.isAccessor,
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

function collectJsCallerForms(content, bareName, callerRel, targetFiles) {
    const forms = [];
    const masked = maskCodePreservingLayout(content, "js");
    const escaped = escapeRegExp(bareName);
    const allowedSpecs = new Set();
    for (const tf of targetFiles) {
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

function collectPyCallerForms(content, callerRel, bareName, symName, hasReceiver) {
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
    if (hasReceiver || symName.includes(".")) forms.push({ kind: "anyMember", ident: bareName });
    if (forms.length === 0) forms.push({ kind: "direct", ident: bareName });
    return forms;
}

function collectCallerLocalForms(content, callerRel, signature, targetFiles) {
    const { name: symName, hasReceiver } = signature;
    const lang = langOfFile(callerRel);
    const bareName = symName.split(/[.#]/).pop() || symName;
    if (callerRel === signature.rel) {
        const selfForms = [{ kind: "direct", ident: bareName }];
        if (symName.includes(".")) selfForms.push({ kind: "member", owner: "this", ident: bareName });
        if ((lang === "py" && (hasReceiver || symName.includes("."))) || lang === "luau") {
            selfForms.push({ kind: "anyMember", ident: bareName });
        }
        return selfForms;
    }
    const forms =
        lang === "js"
            ? collectJsCallerForms(content, bareName, callerRel, targetFiles)
            : lang === "py"
              ? collectPyCallerForms(content, callerRel, bareName, symName, hasReceiver)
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
    { skipImplicitSelf = false, isUnboundCall = false } = {},
) {
    for (const arg of rawArgs) {
        const t = arg.raw.trim();
        if (t.startsWith("...") || (lang === "py" && /^\*{1,2}/.test(t))) {
            warnings.push(`Skipped call site ${siteLabel} containing spread argument (${t.slice(0, 24)}).`);
            return null;
        }
    }

    const effectiveSkipSelf = skipImplicitSelf && !isUnboundCall;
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
            if (slot.isRest) mappedPos.push(...(slot.raw.startsWith("**") ? [] : positionalArgs.slice(argIdx)));
            else mappedPos.push(argIdx >= 0 && argIdx < positionalArgs.length ? positionalArgs[argIdx] : OMITTED);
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
    if (form.kind === "member") return obj?.text === form.owner ? { isUnboundCall: false } : null;
    // Python unbound class call: `MyClass.method(inst, ...)`
    if (lang === "py" && obj?.type === "identifier" && defOwnerName && obj.text === defOwnerName) {
        return { isUnboundCall: true };
    }
    // Allow instance calls (`self.m()`, `c.m()`); skip unrelated capitalized class names (`OtherClass.m()`).
    const isOtherPyClass =
        lang === "py" &&
        defOwnerName &&
        obj?.type === "identifier" &&
        /^[A-Z]/.test(obj.text) &&
        obj.text !== defOwnerName;
    return isOtherPyClass ? null : { isUnboundCall: false };
}

function matchAstCallTarget(fnNode, forms, lang, defOwnerName) {
    const isMemberFn = fnNode.type === "member_expression" || fnNode.type === "attribute";
    const prop = isMemberFn
        ? (fnNode.childForFieldName?.("property") ?? fnNode.childForFieldName?.("attribute"))
        : null;
    const obj = isMemberFn ? fnNode.childForFieldName?.("object") : null;
    for (const form of forms) {
        if (form.kind === "direct" && fnNode.type === "identifier" && fnNode.text === form.ident) {
            return { isUnboundCall: false };
        }
        if ((form.kind === "member" || form.kind === "anyMember") && isMemberFn) {
            const hit = matchAstMemberCallForm(form, obj, prop, lang, defOwnerName);
            if (hit) return hit;
        }
    }
    return null;
}

const isOwner = (fnNode, ownerName) => Boolean(ownerName) && fnNode.childForFieldName("object")?.text === ownerName;

/** Splits at the commas. The lifetime `'a` of Rust does not begin a string. */
function splitArguments(text, rel, options) {
    if (!rel.endsWith(".rs")) return splitTopLevelDelimited(text, options);
    const hidden = text.replace(/'(?=[a-z_]\w*\b(?!'))/g, "\uE000");
    return splitTopLevelDelimited(hidden, options).map((it) => ({ ...it, raw: it.raw.replaceAll("\uE000", "'") }));
}

/** Whether the callee is this name, or a member with it, on a line where the index has a call of it. */
function isKnownCall(fnNode, argsNode, { bareName, lines, ownerName }) {
    const name = fnNode.text
        .replace(/(?:::)?<[^()]*>$/, "")
        .split(/[^\p{L}\p{N}_$]+/u)
        .pop();
    if (name !== bareName) return false;
    // `Other::new` can stand on the same line.
    const owner = fnNode.type === "scoped_identifier" && ownerName && fnNode.childForFieldName("path")?.text;
    if (owner && ![ownerName, "Self"].includes(owner.replace(/<.*/s, "").split("::").pop())) return false;
    for (let row = fnNode.startPosition.row; row <= argsNode.startPosition.row; row++)
        if (lines.has(row + 1)) return true;
    return false;
}

function collectAstCallSites(root, forms, lang, ownerName, defOpenIdx, known) {
    const calls = [];
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        for (const child of node.namedChildren) stack.push(child);
        // In a macro of Rust such as `assert!(set.has(1))` there are only words and brackets.
        const isInMacro = node.type === "token_tree" && node.previousSibling?.type === "identifier";
        const fnNode = isInMacro
            ? node.previousSibling
            : (node.childForFieldName("function") ?? node.childForFieldName("name"));
        const argsNode = isInMacro ? node : node.childForFieldName("arguments");
        if (!fnNode || !argsNode?.text.startsWith("(") || !argsNode.text.endsWith(")")) continue;
        if (argsNode.startIndex === defOpenIdx) continue;
        const hit =
            matchAstCallTarget(fnNode, forms, lang, ownerName) ??
            (isKnownCall(fnNode, argsNode, known) && {
                isUnboundCall:
                    fnNode.type === "scoped_identifier" ||
                    (isInMacro && fnNode.previousSibling?.type === "::") ||
                    (lang === "py" && isOwner(fnNode, ownerName)),
            });
        if (hit) calls.push({ start: argsNode.startIndex + 1, end: argsNode.endIndex - 1, ...hit });
    }
    return calls;
}

function callFormRegex(form, lang) {
    const memberSep = lang === "luau" ? "[.:]" : "\\.";
    const lead = {
        direct: "(?<![A-Za-z0-9_$.])",
        member: `(?<![A-Za-z0-9_$])${escapeRegExp(form.owner ?? "")}\\s*${memberSep}\\s*`,
        anyMember: `${memberSep}\\s*`,
    }[form.kind];
    return new RegExp(`${lead}${escapeRegExp(form.ident)}(?![A-Za-z0-9_$])`, "g");
}

/** Index of the `(` of the call whose name ends at `nameEnd`, or -1 when no call follows. */
function findCallOpenIdx(content, masked, nameEnd, lang) {
    const skipSpace = (i) => {
        while (i < masked.length && /\s/.test(masked[i])) i++;
        return i;
    };
    let p = skipSpace(nameEnd);
    // Skip TS generic type args only when content inside `<...>` cannot be boolean/statement expressions (RA-023)
    if (lang === "js" && masked[p] === "<") {
        const closeAngle = findBalancedClose(content, p, "<", ">", lang, masked);
        if (closeAngle > p && !/(?:&&|\|\||[;{}])/.test(masked.slice(p + 1, closeAngle))) p = skipSpace(closeAngle + 1);
    }
    return masked[p] === "(" ? p : -1;
}

function collectTextCallSites(content, forms, lang, ownerName, defOpenIdx) {
    const masked = maskCodePreservingLayout(content, lang);
    const calls = [];
    const seenOpens = new Set([defOpenIdx]);
    const memberLeadRe = lang === "luau" ? /(?:\?\.|\.|->|:)\s*$/ : /(?:\?\.|\.|->)\s*$/;
    const ownerLeadRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(ownerName)}\\s*\\.\\s*$`);

    for (const form of forms) {
        for (const m of masked.matchAll(callFormRegex(form, lang))) {
            const before = masked.slice(Math.max(0, m.index - 40), m.index);
            if (/\b(?:function\*?|def|class)\s+$/.test(before)) continue;
            if (lang === "luau" && /\bfunction\s+[A-Za-z_][A-Za-z0-9_.]*\s*$/.test(before)) continue;
            if (form.kind === "direct" && memberLeadRe.test(before)) continue;

            const openIdx = findCallOpenIdx(content, masked, m.index + m[0].length, lang);
            if (openIdx < 0 || seenOpens.has(openIdx)) continue;
            const closeIdx = findBalancedClose(content, openIdx, "(", ")", lang, masked);
            if (closeIdx < 0) continue;
            const afterClose = masked.slice(closeIdx + 1, closeIdx + 48).trimStart();
            if (afterClose.startsWith("{") || afterClose.startsWith("=>")) continue;
            if (
                lang === "js" &&
                afterClose.startsWith(":") &&
                isTsMethodOrInterfaceReturnTypeDecl(masked, m.index, closeIdx)
            )
                continue;

            seenOpens.add(openIdx);
            calls.push({
                start: openIdx + 1,
                end: closeIdx,
                isUnboundCall:
                    lang === "py" &&
                    Boolean(ownerName) &&
                    ownerLeadRe.test(before + m[0].slice(0, m[0].indexOf(".") + 1)),
            });
        }
    }
    return calls;
}

/** Puts calls that lie in the arguments of another call into its `children`. Returns the outermost calls. */
function nestCalls(calls) {
    const top = [];
    const open = [];
    for (const call of calls.sort((a, b) => a.start - b.start || b.end - a.end)) {
        call.children = [];
        while (open.length > 0 && open.at(-1).end < call.start) open.pop();
        const parent = open.at(-1);
        (parent?.end >= call.end ? parent.children : top).push(call);
        open.push(call);
    }
    return top;
}

/** Rewrites the calls inside the arguments first, then the arguments. Returns null when nothing changes. */
function rewriteCall(content, call, rewriteArgs) {
    const { start, end } = call;
    const childEdits = call.children
        .map((child) => rewriteCall(content, child, rewriteArgs))
        .filter(Boolean)
        .map((c) => ({ ...c, start: c.start - start, end: c.end - start }));
    const inner = applyByteEdits(content.slice(start, end), childEdits);
    const rewritten = rewriteArgs(inner, call);
    if (rewritten !== null && rewritten !== inner.trim()) return { start, end, replacement: rewritten };
    return childEdits.length > 0 ? { start, end, replacement: inner } : null;
}

/**
 * The edits for all calls in the file, and the `lines` of the index without a call that can be changed. On
 * `sharedLines`, something else with the same name is called as well.
 */
function buildCallSiteEdits(content, rel, signature, targetFiles, { lines, sharedLines }, warnings) {
    const { slots, ownerName, hasReceiver } = signature;
    const lang = langOfFile(rel);
    const defOpenIdx = rel === signature.rel ? signature.openIdx : -1;
    const forms = NAMED_CALLS_RE.test(rel) ? collectCallerLocalForms(content, rel, signature, targetFiles) : [];
    const known = { bareName: signature.name.split(/[.#]/).pop(), lines, ownerName };
    if (forms.length === 0 && !lines.size) return { edits: [], count: 0, missed: [] };
    const calls =
        (lang !== "luau" &&
            withAst(rel, content, (root) => collectAstCallSites(root, forms, lang, ownerName, defOpenIdx, known))) ||
        collectTextCallSites(content, forms, lang, ownerName, defOpenIdx);

    const offsets = computeLineOffsets(content);
    let count = 0;
    const rewriteArgs = (inner, call) => {
        const rawArgs = splitArguments(inner, rel, { isParamList: false, lang });
        const siteLabel = `${rel}:L${offsetToLine(offsets, call.start - 1)}`;
        const changed = transformCallArgList(rawArgs, slots, lang, siteLabel, warnings, {
            skipImplicitSelf: hasReceiver,
            isUnboundCall: call.isUnboundCall,
        });
        if (changed !== null && changed !== inner.trim()) count++;
        return changed;
    };
    const found = calls.map(({ start, end }) => [offsetToLine(offsets, start - 1), offsetToLine(offsets, end)]);
    const foundAt = (line) => found.filter(([from, to]) => line >= from - 2 && line <= to).length;
    const missed = [...lines].filter((line) => !foundAt(line) || (sharedLines.has(line) && foundAt(line) > 1));
    const edits = nestCalls(calls)
        .map((call) => rewriteCall(content, call, rewriteArgs))
        .filter(Boolean);
    return { edits, count, missed };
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
    return { renameMap };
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
        if (rawReorder.length === 0) return null;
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
    const reorderFirst = rawReorder.some((r) => removeSet.has(r));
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

const PROPERTY_NAME_FIELDS = {
    member_expression: "property",
    optional_chain_expression: "property",
    attribute: "attribute",
    pair: "key",
    keyword_argument: "name",
    pair_pattern: "key",
};
const SHORTHAND_TYPES = new Set(["shorthand_property_identifier", "shorthand_property_identifier_pattern"]);
const NESTED_FN_TYPES = new Set([
    "function_declaration",
    "function_expression",
    "arrow_function",
    "function_definition",
]);

function isPropertyName(node) {
    // The key of a Python dictionary is an expression.
    if (node.parent.parent?.type === "dictionary") return false;
    const field = PROPERTY_NAME_FIELDS[node.parent.type];
    return field !== undefined && node.parent.childForFieldName(field)?.id === node.id;
}

/** Those of `names` that `node` binds again, so that uses inside it mean something else. */
function namesShadowedBy(node, names, paramSpan) {
    if (node.type === "variable_declarator") {
        const nameNode = node.childForFieldName("name");
        return nameNode?.type === "identifier" ? names.filter((name) => name === nameNode.text) : [];
    }
    const isOwnFn = node.startIndex === paramSpan.fnStartIndex && node.endIndex === paramSpan.fnEndIndex;
    if (isOwnFn || !NESTED_FN_TYPES.has(node.type)) return [];
    const params = node.childForFieldName("parameters") ?? node.childForFieldName("parameter");
    return names.filter((name) =>
        new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(name)}(?![A-Za-z0-9_$])`).test(params?.text ?? ""),
    );
}

function collectAstBodyRenames(root, paramSpan, renameMap) {
    const { bodyStart, bodyEnd } = paramSpan;
    const names = [...renameMap.keys()];
    const edits = [];
    const walk = (node, outerShadowed) => {
        if (node.endIndex <= bodyStart || node.startIndex >= bodyEnd) return;
        const shadowed = [...outerShadowed, ...namesShadowedBy(node, names, paramSpan)];
        const isShorthand = SHORTHAND_TYPES.has(node.type);
        if (isShorthand || node.type === "identifier") {
            const { text, startIndex: start, endIndex: end } = node;
            const inBody = start >= bodyStart && end <= bodyEnd;
            if (!inBody || !renameMap.has(text) || shadowed.includes(text) || isPropertyName(node)) return;
            const newName = renameMap.get(text);
            edits.push({ start, end, replacement: isShorthand ? `${text}: ${newName}` : newName });
            return;
        }
        for (const child of node.namedChildren) walk(child, shadowed);
    };
    walk(root, []);
    return edits;
}

/** True when a name outside JS is a key: `{ name: ... }`, a type annotation, or a Python keyword argument. */
function isTextKey(bodyMasked, start, end, lang) {
    let p = start - 1;
    while (p >= 0 && (bodyMasked[p] === " " || bodyMasked[p] === "\t")) p--;
    let q = end;
    while (bodyMasked[q] === " " || bodyMasked[q] === "\t") q++;
    if (bodyMasked[q] === ":" && bodyMasked[q + 1] !== ":" && (p < 0 || "{,\n".includes(bodyMasked[p]))) return true;
    return lang === "py" && bodyMasked[q] === "=" && bodyMasked[q + 1] !== "=";
}

function collectTextBodyRenames(content, paramSpan, renameMap, lang) {
    const edits = [];
    const bodyMasked = maskCodePreservingLayout(content.slice(paramSpan.bodyStart, paramSpan.bodyEnd), lang);
    const alt = [...renameMap.keys()]
        .map(escapeRegExp)
        .sort((a, b) => b.length - a.length)
        .join("|");
    for (const m of bodyMasked.matchAll(new RegExp(`(?<![A-Za-z0-9_$.])(${alt})(?![A-Za-z0-9_$])`, "g"))) {
        const oldP = m[1];
        const newP = renameMap.get(oldP);
        const end = m.index + oldP.length;
        const action =
            lang === "js"
                ? classifyJsObjectShorthand(bodyMasked, m.index, end)
                : isTextKey(bodyMasked, m.index, end, lang)
                  ? "skip"
                  : "rename";
        if (action === "skip") continue;
        edits.push({
            start: paramSpan.bodyStart + m.index,
            end: paramSpan.bodyStart + end,
            replacement: action === "rename" ? newP : `${oldP}: ${newP}`,
        });
    }
    return edits;
}

/** Renames all parameters in one pass, so that swaps like `a<->b` work. */
function buildSignatureBodyRenameEdits(content, rel, paramSpan, renameMap, lang) {
    if (renameMap.size === 0 || paramSpan.bodyEnd <= paramSpan.bodyStart) return [];
    return (
        withAst(rel, content, (root) => collectAstBodyRenames(root, paramSpan, renameMap)) ??
        collectTextBodyRenames(content, paramSpan, renameMap, lang)
    );
}

function collectSignatureCandidateFiles(graph, defRel, defId) {
    const candidateFiles = new Set([defRel]);
    if (!graph?.edges?.length) return { candidateFiles, barrelFiles: new Set([defRel]) };
    const defIds = new Set([defId]);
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

/** The nodes with this name as it is written, or else those with another spelling. */
function nodesNamed(nodes, symbol) {
    const named = (asked, spell) =>
        nodes.filter((n) => {
            const names = [n.name, qualifiedName(n), n.owner && `${n.owner}.${n.name}`].map((x) =>
                spell(String(x || "")),
            );
            return names.includes(asked) || names[1].endsWith(`.${asked}`);
        });
    const exact = named(symbol, (name) => name);
    return exact.length ? exact : named(symbol.toLowerCase(), (name) => name.toLowerCase());
}

const CALLABLE_KINDS = new Set(["function", "method", "constructor", "arrow_function"]);

/** The functions with this name, or anything else that has it when there is none. */
function callablesNamed(nodes, symbol) {
    const all = nodesNamed(nodes, symbol);
    const callable = all.filter((n) => CALLABLE_KINDS.has(String(n.kind || "").toLowerCase()));
    return callable.length ? callable : all;
}

/** The lines where the index has a link of this kind to the definitions, by file. */
function linesOfLinks(graph, ids, relation) {
    const pathOf = new Map(graph.nodes.map((node) => [node.id, normalizeRel(node.path || node.file)]));
    const byFile = new Map();
    for (const edge of graph.edges) {
        if (!ids.has(edge.target) || edge.relation !== relation || edge.typeOnly) continue;
        if (edge.confidence === "interface_dispatch") continue;
        const rel = pathOf.get(edge.source);
        byFile.set(rel, new Set([...(byFile.get(rel) ?? []), ...(edge.sites ?? [])]));
    }
    return byFile;
}

/** The methods with the same name that an interface asks for, as `path:line name`. */
function interfacesWith(graph, method) {
    const interfaces = new Set(
        graph.nodes.filter((n) => /^(?:interface|trait|protocol)$/.test(n.kind)).map((n) => `${n.path} ${n.name}`),
    );
    return graph.nodes
        .filter((n) => n.name === method.name && n.id !== method.id && interfaces.has(`${n.path} ${n.owner}`))
        .map((n) => `${n.path}:L${parseNodeSpan(n)?.start} ${qualifiedName(n)}`);
}

/** Finds the one node that `<file:symbol>` or `<symbol>` means, and its file. */
function resolveSignatureTarget(absRoot, realRoot, graph, spec) {
    const nodes = (graph?.nodes ?? []).filter((n) => !isFileLikeNode(n));
    const colon = spec.lastIndexOf(":");
    const symbol = spec.slice(colon + 1).trim();

    if (colon > 0) {
        if (!symbol) return { error: `Missing symbol name in "${spec}".` };
        const file = resolvePatchTargetFile(absRoot, realRoot, graph, spec.slice(0, colon).trim());
        if (file.error) return file;
        const matches = callablesNamed(
            nodes.filter((n) => normalizeRel(n.path || n.file) === file.rel),
            symbol,
        );
        if (matches.length === 0) return { error: `Symbol "${symbol}" not found in ${file.rel}.` };
        if (matches.length > 1) {
            const choices = matches.map((n) => `${n.name} (${n.span})`).join(", ");
            return { error: `Symbol "${symbol}" is ambiguous in ${file.rel}: ${choices}.` };
        }
        return { symbol, node: matches[0], ...file };
    }

    const matches = callablesNamed(nodes, symbol);
    if (matches.length === 0) {
        return {
            error: `Symbol "${symbol}" not found in graph. Expected <file:symbol> or unambiguous <symbol>.`,
        };
    }
    if (matches.length > 1) {
        const choices = matches
            .slice(0, 8)
            .map((n) => `${normalizeRel(n.path || n.file)}:${n.name}${n.span ? ` (${n.span})` : ""}`)
            .join(", ");
        return {
            error: `Symbol "${symbol}" is ambiguous (${matches.length} matches). Specify <file:symbol>: ${choices}.`,
        };
    }
    const file = resolvePatchTargetFile(absRoot, realRoot, graph, normalizeRel(matches[0].path || matches[0].file));
    return file.error ? file : { symbol, node: matches[0], ...file };
}

const toList = (value) => (value ? [].concat(value) : []);

/** Renames, removes, reorders and adds parameters. `callsChange` tells if callers have to follow. */
function changeParams(origSlots, opts, lang, label, warnings) {
    const renamed = applyParamRenames(origSlots, toList(opts.renameParam), label);
    if (renamed.error) return renamed;

    // `0` is a valid index here.
    const removes = [].concat(opts.removeParam ?? []);
    const reorder = Array.isArray(opts.reorder)
        ? opts.reorder
        : String(opts.reorder || "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
    const { slots, error } = applyRemoveAndReorderSlots(origSlots, removes, reorder, label);
    if (error) return { error };

    const added = applyParamAdditions(slots, toList(opts.addParam), opts, { lang, warnings });
    if (added.error) return added;
    return {
        slots,
        renameMap: renamed.renameMap,
        callsChange:
            removes.length > 0 ||
            reorder.length > 0 ||
            added.addedNeedsCallUpdate ||
            (lang === "py" && renamed.renameMap.size > 0),
    };
}

export async function runChangeSignature(absRoot, realRoot, ctxDir, posArgs, opts) {
    const op = "change-signature";
    const spec = String(posArgs[0] || opts.target || "").trim();
    if (!spec) return { ok: false, op, error: "Missing target. Expected <file:symbol> or unambiguous <symbol>." };
    if (spec.lastIndexOf(":") === 0) {
        return { ok: false, op, error: `Invalid target "${spec}". Expected <file:symbol> or unambiguous <symbol>.` };
    }

    const warnings = [];
    const fail = (error) => ({ ok: false, op, error, warnings });
    const graph = await loadOrBuildGraph(absRoot, ctxDir, opts, warnings);
    const target = resolveSignatureTarget(absRoot, realRoot, graph, spec);
    if (target.error) return fail(target.error);
    const { rel: defRel, abs: defAbs, node: defNode } = target;
    const label = `${defRel}:${defNode.name}`;
    const lang = langOfFile(defRel);

    const defBytes = readFileSync(defAbs);
    const defDecoded = decodeStrictUtf8(defBytes, defRel);
    if (defDecoded.error) return fail(defDecoded.error);
    const defBefore = defDecoded.text;

    await warmGrammars([defAbs]);

    const span = parseNodeSpan(defNode);
    if (!span) return fail(`Symbol "${target.symbol}" in ${defRel} has no line span.`);
    const paramSpan = findFunctionParamSpan(defBefore, defRel, span.start, span.end, defNode.name, lang);
    if (!paramSpan) return fail(`Could not locate parameter list for ${label}.`);

    if (paramSpan.isAccessor) return fail(`${label} is a getter or setter, whose parameters are fixed.`);

    const origInner = defBefore.slice(paramSpan.openIdx + 1, paramSpan.closeIdx);
    const origSlots = splitArguments(origInner, defRel, { isParamList: true, lang }).map((it, idx) => {
        const meta = extractParamMeta(it.raw, idx, lang);
        return { ...meta, origName: meta.name };
    });
    const hasReceiver =
        lang === "py"
            ? ["self", "cls"].includes(origSlots[0]?.name)
            : defRel.endsWith(".rs") && RUST_SELF_RE.test(origSlots[0]?.raw.trim());
    const change = changeParams(origSlots, opts, lang, label, warnings);
    if (change.error) return fail(change.error);

    const newParamInner = change.slots.map((s) => s.raw).join(", ");
    const defEdits = buildSignatureBodyRenameEdits(defBefore, defRel, paramSpan, change.renameMap, lang);
    if (newParamInner !== origInner) {
        defEdits.push({ start: paramSpan.openIdx + 1, end: paramSpan.closeIdx, replacement: newParamInner });
    }

    const signature = {
        rel: defRel,
        openIdx: paramSpan.openIdx,
        name: defNode.name,
        ownerName: defNode.owner || (defNode.name.includes(".") ? defNode.name.split(".")[0] : ""),
        slots: change.slots,
        hasReceiver,
    };
    const isNamed = NAMED_CALLS_RE.test(defRel);
    const callLines = change.callsChange ? linesOfLinks(graph, new Set([defNode.id]), "calls") : new Map();
    const others = graph.nodes.filter((n) => n.name === defNode.name && n.id !== defNode.id).map((n) => n.id);
    const otherLines = change.callsChange ? linesOfLinks(graph, new Set(others), "calls") : new Map();
    if (!isNamed && callLines.size && change.slots.some((slot) => slot.kind === "added" && slot.passArg == null))
        return fail(`Say with --pass-arg what the callers of ${label} pass for the new parameter.`);
    const { candidateFiles, barrelFiles } = change.callsChange
        ? collectSignatureCandidateFiles(graph, defRel, defNode.id)
        : { candidateFiles: new Set([defRel]) };
    const files = [...new Set([...candidateFiles, ...callLines.keys()])]
        .sort()
        .map((rel) => ({ rel, safe: resolveSafeRepoFile(absRoot, realRoot, rel, { noSymlinks: true }) }))
        .filter((f) => f.safe);
    await warmGrammars(files.map((f) => f.safe.realFile));

    const passedOn = change.callsChange ? [...linesOfLinks(graph, new Set([defNode.id]), "references")] : [];
    if (passedOn.length) {
        const places = passedOn.flatMap(([rel, lines]) => [...lines].map((line) => `${rel}:L${line}`));
        warnings.push(`Used without a call, so check who calls it there: ${places.join(", ")}.`);
    }

    const asking = defNode.kind === "method" ? interfacesWith(graph, defNode) : [];
    if (asking.length) warnings.push(`If one of these has to stay satisfied, change it as well: ${asking.join(", ")}.`);

    const plannedRaw = [];
    let callSitesUpdated = 0;
    const missed = [];
    const lineCount = (text) => text.split("\n").length;
    const movedBy = lineCount(newParamInner) - lineCount(origInner);
    const lastParamLine = offsetToLine(computeLineOffsets(defBefore), paramSpan.closeIdx);
    for (const { rel, safe } of files) {
        const originalBytes = rel === defRel ? defBytes : readFileSync(safe.realFile);
        const decoded = decodeStrictUtf8(originalBytes, rel);
        if (decoded.error) {
            warnings.push(`Skipped ${rel}: non-UTF-8 content.`);
            continue;
        }
        const before = decoded.text;
        let after = rel === defRel ? applyByteEdits(before, defEdits) : before;
        if (change.callsChange) {
            const move = (line) => (rel === defRel && line >= lastParamLine ? line + movedBy : line);
            const lines = new Set([...(callLines.get(rel) ?? [])].map(move));
            const sharedLines = new Set([...(otherLines.get(rel) ?? [])].map(move));
            const calls = buildCallSiteEdits(after, rel, signature, barrelFiles, { lines, sharedLines }, warnings);
            callSitesUpdated += calls.count;
            missed.push(...calls.missed.map((line) => `${rel}:L${line}`));
            after = applyByteEdits(after, calls.edits);
        }
        if (after !== before) plannedRaw.push({ file: rel, abs: safe.realFile, originalBytes, before, after });
    }

    if (missed.length)
        return fail(
            `Nothing was changed, because these calls of ${label} have to be changed by hand: ${missed.join(", ")}.`,
        );

    const summary = `change-signature ${label}(${origInner.trim()}) -> (${newParamInner}) across ${plural(plannedRaw.length, "file")}, ${plural(callSitesUpdated, "call site")} updated`;
    const extra = { symbol: label, callSitesUpdated, newSignature: `${defNode.name}(${newParamInner})` };
    return finalizeRefactorPlan(absRoot, ctxDir, op, plannedRaw, warnings, summary, extra, opts);
}
