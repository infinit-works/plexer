/**
 * Precision detection of inline Node (`node -e`) and Python (`python -c`) file writes.
 */
import { escapeRegExp } from "../../util/spans.js";

const SCRATCH_PATH_EXPR_RE =
    /(?:['"`](?:\/(?:var\/)?tmp\/|\/dev\/null)|os\.tmpdir\s*\(|tmpdir\s*\(|mkdtemp(?:Sync)?\s*\(|tempfile\.|TemporaryDirectory\s*\(|NamedTemporaryFile\s*\(|mkstemp\s*\()/;
const NODE_WRITE_CALL_RE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|renameSync)\s*\(/g;
const PY_WRITE_CALL_RE = /\b(?:open|shutil\.(?:copy2?|copyfile|move)|os\.replace)\s*\(/g;
const PY_PATH_WRITE_RE = /\b(?:pathlib\.)?Path\s*\(/g;
const PY_VAR_WRITE_RE = /\b([A-Za-z_]\w*)\s*\.\s*write_(?:text|bytes)\s*\(/g;
const LITERAL_RE = /(['"`])((?:\\.|(?!\1|\\).){1,240})\1/g;

function extractBalancedCallArgs(code, openParenIdx) {
    const args = [];
    let cur = "",
        depth = 1,
        quote = null;
    const limit = Math.min(code.length, openParenIdx + 512);
    for (let i = openParenIdx + 1; i < limit; i++) {
        const ch = code[i];
        if (quote) {
            cur += ch;
            if (ch === "\\" && i + 1 < limit) cur += code[++i];
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
            quote = ch;
            cur += ch;
        } else if (ch === "(" || ch === "[" || ch === "{") {
            depth++;
            cur += ch;
        } else if (ch === ")" || ch === "]" || ch === "}") {
            if (--depth === 0) {
                if (cur.trim()) args.push(cur.trim());
                return { args, endIdx: i };
            }
            cur += ch;
        } else if (ch === "," && depth === 1) {
            args.push(cur.trim());
            cur = "";
        } else cur += ch;
    }
    return null;
}

function exprReferencesScratchVar(expr, scratchVars) {
    if (!expr || !scratchVars.size) return false;
    for (const v of scratchVars) {
        const esc = escapeRegExp(v);
        if (
            new RegExp(
                `^${esc}$|\\b(?:join|resolve|Path)\\s*\\([^)]*\\b${esc}\\b|\\b${esc}\\s*(?:/|\\+)|(?:\\$\\{|\\{)\\s*${esc}\\b`,
            ).test(expr)
        )
            return true;
    }
    return false;
}

function collectWriteTargets(code, isNode) {
    const targets = [];
    if (isNode) {
        for (const m of code.matchAll(NODE_WRITE_CALL_RE)) {
            const p = extractBalancedCallArgs(code, m.index + m[0].length - 1);
            const t = p?.args.length ? (m[0].startsWith("renameSync") ? (p.args[1] ?? p.args[0]) : p.args[0]) : null;
            if (t) targets.push(t);
        }
        return targets;
    }
    for (const m of code.matchAll(PY_WRITE_CALL_RE)) {
        const p = extractBalancedCallArgs(code, m.index + m[0].length - 1);
        if (!p?.args.length) continue;
        if (m[0].startsWith("open")) {
            if (/^['"][wa+]/.test(p.args[1] ?? "") || /\bmode\s*=\s*['"][wa+]/.test(p.args.join(",")))
                targets.push(p.args[0]);
        } else if (p.args[1]) targets.push(p.args[1]);
    }
    for (const m of code.matchAll(PY_PATH_WRITE_RE)) {
        const p = extractBalancedCallArgs(code, m.index + m[0].length - 1);
        const match =
            p && code.slice(p.endIdx + 1, p.endIdx + 80).match(/^(\s*\/\s*[^.\n]+)?\s*\.\s*write_(?:text|bytes)\s*\(/);
        if (match) targets.push(`Path(${p.args.join(", ")})${match[1] ?? ""}`);
    }
    for (const m of code.matchAll(PY_VAR_WRITE_RE)) targets.push(m[1]);
    return targets;
}

export function detectInlineWriteIndexedFiles(parsed, isNode, ctx) {
    const targets = collectWriteTargets(parsed.code, isNode);
    if (!targets.length) return [];
    const varInits = new Map();
    for (const m of parsed.code.matchAll(
        isNode
            ? /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^\n;]+)/g
            : /(?:^|[\n;])\s*([A-Za-z_]\w*)\s*=\s*([^\n;]+)/g,
    ))
        varInits.set(m[1], m[2].trim());
    if (!isNode)
        for (const m of parsed.code.matchAll(/\bwith\s+([^\n:]+?)\s+as\s+([A-Za-z_]\w*)\s*:/g))
            varInits.set(m[2], m[1].trim());
    const scratchVars = new Set(
        [...varInits.entries()].filter(([, rhs]) => SCRATCH_PATH_EXPR_RE.test(rhs)).map(([k]) => k),
    );
    for (let pass = 0; pass < 2; pass++) {
        let added = false;
        for (const [k, rhs] of varInits)
            if (!scratchVars.has(k) && exprReferencesScratchVar(rhs, scratchVars)) {
                scratchVars.add(k);
                added = true;
            }
        if (!added) break;
    }
    const nonScratch = targets.filter(
        (t) => !SCRATCH_PATH_EXPR_RE.test(t) && !exprReferencesScratchVar(t, scratchVars),
    );
    if (!nonScratch.length) return [];

    const hits = new Set();
    let needsFallback = false;
    for (const expr of nonScratch) {
        const expanded = /^[A-Za-z_$][\w$]*$/.test(expr) && varInits.has(expr) ? varInits.get(expr) : expr;
        const lits = [...expanded.matchAll(LITERAL_RE)].map((m) => m[2]);
        if (!lits.length) {
            needsFallback = true;
            continue;
        }
        for (const lit of lits) {
            const hit = ctx.resolveTarget(lit);
            if (hit) hits.add(hit);
        }
    }
    if (needsFallback) {
        const sanitized = isNode
            ? parsed.code
                  .replace(/\bimport\s+[^;\n]*?\bfrom\s*(['"`])(?:\\.|(?!\1|\\).)*\1/g, "")
                  .replace(/\bimport\s*(['"`])(?:\\.|(?!\1|\\).)*\1/g, "")
                  .replace(
                      /\b(?:require|readFileSync|readFile|existsSync|statSync)\s*\(\s*(['"`])(?:\\.|(?!\1|\\).)*\1/g,
                      "",
                  )
            : parsed.code
                  .replace(/\bopen\s*\(\s*(['"])(?:\\.|(?!\1|\\).)*\1(?:\s*,\s*['"]r[^'"]*['"])?\s*\)/g, "")
                  .replace(
                      /\b(?:pathlib\.)?Path\s*\(\s*(['"])(?:\\.|(?!\1|\\).)*\1\s*\)\s*\.\s*read_(?:text|bytes)\s*\(/g,
                      "",
                  );
        for (const hit of ctx.extractFallback(sanitized, parsed.extraArgs)) hits.add(hit);
    }
    return [...hits];
}
