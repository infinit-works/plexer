import { resolve } from "node:path";
import { git } from "../util/git.js";
import { tryReadFileSync, tryRealpath } from "../util/fs.js";
import { isHiddenDotPath, resolveSafeRepoFile } from "../util/spans.js";
import { isSensitivePath } from "../util/paths.js";

const MAX_REGEX_PATTERN_LENGTH = 512;
const MAX_CODE_POINT = 0x10ffff;
const DIGIT_RANGES = [[48, 57]];
const WORD_RANGES = [
    [48, 57],
    [65, 90],
    [95, 95],
    [97, 122],
];
const SPACE_RANGES = [
    [9, 13],
    [32, 32],
    [160, 160],
    [5760, 5760],
    [8192, 8202],
    [8232, 8233],
    [8239, 8239],
    [8287, 8287],
    [12288, 12288],
    [65279, 65279],
];
const ALL_RANGES = [[0, MAX_CODE_POINT]];
const SIMPLE_ESCAPES = { n: 10, r: 13, t: 9, f: 12, v: 11 };
const HEX2_RE = /^[0-9a-fA-F]{2}/;
const HEX4_RE = /^[0-9a-fA-F]{4}/;
const BRE_ERE_META_FLIP = new Set(["|", "(", ")", "{", "}", "+", "?"]);
const IGNORED_TEXT_EXT =
    /\.(?:[cm]?[jt]sx?|pyi?|luau?|go|rs|java|kt|swift|c|cc|cpp|h|hpp|rb|php|cs|dart|gd|ex|exs|erl|gleam|sql|sh|md|json|ya?ml|toml)$/i;

function readQuantifierAt(pattern, idx) {
    const ch = pattern[idx];
    if (ch === "*" || ch === "+" || ch === "?") {
        const mod = pattern[idx + 1] === "?" || pattern[idx + 1] === "+";
        const min = ch === "+" ? 1 : 0;
        const max = ch === "?" ? 1 : Infinity;
        return { min, max, repeated: ch !== "?", variable: true, unbounded: ch !== "?", nextIdx: idx + (mod ? 2 : 1) };
    }
    if (ch === "{") {
        const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx));
        if (m) {
            const min = Number(m[1]);
            const max = m[2] === undefined ? min : m[2] === "" ? Infinity : Number(m[2]);
            const mod = pattern[idx + m[0].length] === "?" || pattern[idx + m[0].length] === "+";
            return {
                min,
                max,
                repeated: max > 1,
                variable: min < max,
                unbounded: max === Infinity || max >= 10,
                nextIdx: idx + m[0].length + (mod ? 1 : 0),
            };
        }
    }
    return null;
}

function mergeRanges(ranges) {
    if (ranges.length <= 1) return ranges;
    const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = [sorted[0].slice()];
    for (let i = 1; i < sorted.length; i++) {
        const prev = out[out.length - 1];
        if (sorted[i][0] <= prev[1] + 1) {
            if (sorted[i][1] > prev[1]) prev[1] = sorted[i][1];
        } else out.push([sorted[i][0], sorted[i][1]]);
    }
    return out;
}

function complementRanges(ranges) {
    const out = [];
    let cur = 0;
    for (const [lo, hi] of mergeRanges(ranges)) {
        if (cur < lo) out.push([cur, lo - 1]);
        cur = hi + 1;
    }
    if (cur <= MAX_CODE_POINT) out.push([cur, MAX_CODE_POINT]);
    return out;
}

function rangesIntersect(a, b) {
    for (let i = 0, j = 0; i < a.length && j < b.length; ) {
        if (a[i][1] < b[j][0]) i++;
        else if (b[j][1] < a[i][0]) j++;
        else return true;
    }
    return false;
}

function decodeEscapeRanges(pattern, slashIdx) {
    const esc = pattern[slashIdx + 1];
    if (esc === undefined) return { ranges: null, single: null, nextIdx: slashIdx + 1 };
    if (esc in SIMPLE_ESCAPES) {
        const cp = SIMPLE_ESCAPES[esc];
        return { ranges: [[cp, cp]], single: cp, nextIdx: slashIdx + 2 };
    }
    if (esc === "0" && !/[0-7]/.test(pattern[slashIdx + 2] ?? ""))
        return { ranges: [[0, 0]], single: 0, nextIdx: slashIdx + 2 };
    const classMap = { d: DIGIT_RANGES, w: WORD_RANGES, s: SPACE_RANGES };
    if (esc.toLowerCase() in classMap) {
        const base = classMap[esc.toLowerCase()];
        return {
            ranges: esc === esc.toUpperCase() ? complementRanges(base) : base,
            single: null,
            nextIdx: slashIdx + 2,
        };
    }
    if (esc === "x" || esc === "u") {
        const len = esc === "x" ? 2 : 4;
        const hexRe = esc === "x" ? HEX2_RE : HEX4_RE;
        if (hexRe.test(pattern.slice(slashIdx + 2))) {
            const cp = parseInt(pattern.slice(slashIdx + 2, slashIdx + 2 + len), 16);
            return { ranges: [[cp, cp]], single: cp, nextIdx: slashIdx + 2 + len };
        }
    }
    if (/[pPbBck0-9]/.test(esc) || esc === "u") return { ranges: null, single: null, nextIdx: slashIdx + 2 };
    const cp = esc.codePointAt(0);
    return { ranges: [[cp, cp]], single: cp, nextIdx: slashIdx + 1 + String.fromCodePoint(cp).length };
}

function parseCharClassRanges(pattern, openIdx) {
    let i = openIdx + 1;
    const negated = pattern[i] === "^";
    if (negated) i++;
    const ranges = [];
    const readAtom = () => {
        if (i >= pattern.length) return null;
        if (pattern[i] === "\\") {
            const dec = decodeEscapeRanges(pattern, i);
            i = dec.nextIdx;
            return dec;
        }
        const ch = String.fromCodePoint(pattern.codePointAt(i));
        const cp = ch.codePointAt(0);
        i += ch.length;
        return { ranges: [[cp, cp]], single: cp };
    };
    while (i < pattern.length) {
        if (pattern[i] === "]" && (ranges.length > 0 || i > openIdx + (negated ? 2 : 1))) {
            const merged = mergeRanges(ranges);
            return { ranges: negated ? complementRanges(merged) : merged, nextIdx: i + 1 };
        }
        const first = readAtom();
        if (!first?.ranges) return { ranges: null, nextIdx: pattern.length };
        if (first.single !== null && pattern[i] === "-" && i + 1 < pattern.length && pattern[i + 1] !== "]") {
            i++;
            const second = readAtom();
            if (!second || second.single === null || second.single < first.single)
                return { ranges: null, nextIdx: pattern.length };
            ranges.push([first.single, second.single]);
        } else {
            ranges.push(...first.ranges);
        }
    }
    return { ranges: null, nextIdx: pattern.length };
}

function leadingFirstSet(raw, ignoreCase = false) {
    let b = raw;
    while (b.startsWith("(")) {
        const stripped = b.replace(/^(?:\(\?:|\()/, "");
        if (stripped === b || /^[?!<=]/.test(stripped)) return ALL_RANGES;
        let depth = 1,
            inClass = false,
            hasTopPipe = false;
        for (let i = 0; i < stripped.length && depth > 0; i++) {
            const c = stripped[i];
            if (c === "\\") i++;
            else if (inClass) {
                if (c === "]") inClass = false;
            } else if (c === "[") inClass = true;
            else if (c === "(") depth++;
            else if (c === ")") depth--;
            else if (c === "|" && depth === 1) hasTopPipe = true;
        }
        if (hasTopPipe) return ALL_RANGES;
        b = stripped;
    }
    if (!b || b[0] === "." || b[0] === "^" || b[0] === "$") return ALL_RANGES;
    let ranges, nextIdx;
    if (b[0] === "[") ({ ranges, nextIdx } = parseCharClassRanges(b, 0));
    else if (b[0] === "\\") ({ ranges, nextIdx } = decodeEscapeRanges(b, 0));
    else {
        const fullCh = String.fromCodePoint(b.codePointAt(0));
        const cp = fullCh.codePointAt(0);
        ranges = [[cp, cp]];
        nextIdx = fullCh.length;
    }
    if (!ranges || /^(?:\?|\*|\{0(?:,|\}))/.test(b.slice(nextIdx))) return ALL_RANGES;
    if (!ignoreCase) return ranges;
    const folded = [];
    for (const [lo, hi] of ranges) {
        folded.push([lo, hi]);
        if (lo <= 90 && hi >= 65) folded.push([Math.max(lo, 65) + 32, Math.min(hi, 90) + 32]);
        if (lo <= 122 && hi >= 97) folded.push([Math.max(lo, 97) - 32, Math.min(hi, 122) - 32]);
    }
    return mergeRanges(folded);
}

function hasOverlappingBranches(branches, ignoreCase) {
    if (branches.length < 2) return false;
    if (new Set(branches).size < branches.length) return true;
    let seen = [];
    for (const raw of branches) {
        const first = leadingFirstSet(raw, ignoreCase);
        if (rangesIntersect(seen, first)) return true;
        seen = mergeRanges([...seen, ...first]);
    }
    return false;
}

function foldCaseRanges(ranges, ignoreCase) {
    if (!ignoreCase) return ranges;
    const folded = [];
    for (const [lo, hi] of ranges) {
        folded.push([lo, hi]);
        if (lo <= 90 && hi >= 65) folded.push([Math.max(lo, 65) + 32, Math.min(hi, 90) + 32]);
        if (lo <= 122 && hi >= 97) folded.push([Math.max(lo, 97) - 32, Math.min(hi, 122) - 32]);
    }
    return mergeRanges(folded);
}

function hasAmbiguousRepeatedBranch(atoms) {
    if (atoms.length === 0) return false;
    if (atoms.length === 1 && atoms[0].repeated) return true;
    const hasVar = atoms.some((a) => a.variable);
    if (!hasVar) return false;
    // Check adjacent pairs and nullable-bridged pairs, plus wrap-around from end to start.
    const n = atoms.length;
    for (let i = 0; i < n; i++) {
        const a = atoms[i];
        if (!a.ranges) return true;
        for (let step = 1; step < n; step++) {
            const b = atoms[(i + step) % n];
            if (!b.ranges) return true;
            if ((a.variable || b.variable) && rangesIntersect(a.ranges, b.ranges)) return true;
            if (!b.nullable) break;
        }
    }
    return false;
}

function hasCatastrophicBacktrackingRisk(pattern, flags = "") {
    const ignoreCase = typeof flags === "string" && flags.includes("i");
    const makeFrame = (start) => ({
        hasInnerRepeat: false,
        hasInnerVariable: false,
        branches: [""],
        branchAtoms: [[]],
        start,
    });
    const stack = [makeFrame(0)];
    for (let i = 0; i < pattern.length; ) {
        const ch = pattern[i];
        if (ch === "(") {
            const prefixMatch = /^\((?:\?:|\?!|\?=|\?<[!=]|\?<[^>]+>)/.exec(pattern.slice(i));
            const openLen = prefixMatch ? prefixMatch[0].length : 1;
            stack.push(makeFrame(i + openLen));
            i += openLen;
            continue;
        }
        if (ch === "|" && stack.length > 1) {
            const top = stack[stack.length - 1];
            top.branches[top.branches.length - 1] = pattern.slice(top.start, i);
            top.branches.push("");
            top.branchAtoms.push([]);
            top.start = i + 1;
            i++;
            continue;
        }
        if (ch === ")" && stack.length > 1) {
            const popped = stack.pop();
            popped.branches[popped.branches.length - 1] = pattern.slice(popped.start, i);
            const q = readQuantifierAt(pattern, i + 1);
            const top = stack[stack.length - 1];
            if (q?.repeated && (q.unbounded || (q.variable && q.max >= 6))) {
                const nonEmpty = popped.branches.filter(Boolean);
                if (popped.hasInnerRepeat || hasOverlappingBranches(nonEmpty, ignoreCase)) return true;
                if (popped.branchAtoms.some(hasAmbiguousRepeatedBranch)) return true;
                if (stack.length > 1) {
                    top.hasInnerRepeat = true;
                    top.hasInnerVariable = true;
                }
            } else if (q?.repeated && popped.hasInnerVariable && stack.length > 1) {
                if (popped.hasInnerRepeat) return true;
                top.hasInnerRepeat = true;
                top.hasInnerVariable = true;
            } else if (stack.length > 1) {
                if (popped.hasInnerRepeat) top.hasInnerRepeat = true;
                if (popped.hasInnerVariable || q?.variable) top.hasInnerVariable = true;
            }
            const groupRanges = popped.branchAtoms.every((ba) => ba.length > 0 && ba[0].ranges)
                ? mergeRanges(popped.branchAtoms.flatMap((ba) => ba[0].ranges))
                : ALL_RANGES;
            const groupNullable =
                popped.branchAtoms.some((ba) => ba.every((a) => a.nullable)) || Boolean(q && q.min === 0);
            top.branchAtoms[top.branchAtoms.length - 1].push({
                ranges: groupRanges,
                repeated: Boolean(q?.repeated || popped.hasInnerRepeat),
                variable: Boolean(q?.variable || popped.hasInnerVariable),
                nullable: groupNullable,
            });
            i = q ? q.nextIdx : i + 1;
            continue;
        }
        let atomRanges = null;
        let nextPos = i + 1;
        if (ch === "\\") {
            const dec = decodeEscapeRanges(pattern, i);
            atomRanges = dec.ranges ? foldCaseRanges(dec.ranges, ignoreCase) : ALL_RANGES;
            nextPos = dec.nextIdx;
        } else if (ch === "[") {
            const cls = parseCharClassRanges(pattern, i);
            atomRanges = cls.ranges ? foldCaseRanges(cls.ranges, ignoreCase) : ALL_RANGES;
            nextPos = cls.nextIdx;
        } else if (ch === ".") {
            atomRanges = ALL_RANGES;
        } else if (ch === "^" || ch === "$") {
            atomRanges = null;
        } else {
            const fullCh = String.fromCodePoint(pattern.codePointAt(i));
            const cp = fullCh.codePointAt(0);
            atomRanges = foldCaseRanges([[cp, cp]], ignoreCase);
            nextPos = i + fullCh.length;
        }
        const q = readQuantifierAt(pattern, nextPos);
        const top = stack[stack.length - 1];
        if (q?.unbounded && stack.length > 1) top.hasInnerRepeat = true;
        if (q?.variable && stack.length > 1) top.hasInnerVariable = true;
        if (atomRanges !== null) {
            top.branchAtoms[top.branchAtoms.length - 1].push({
                ranges: atomRanges,
                repeated: Boolean(q?.repeated),
                variable: Boolean(q?.variable),
                nullable: Boolean(q && q.min === 0),
            });
        }
        i = q ? q.nextIdx : nextPos;
    }
    return /(?:\.\*){3,}|(?:\.\+){3,}/.test(pattern);
}

export function compileSafeUserRegex(pattern, flags = "") {
    if (typeof pattern !== "string") throw new SyntaxError("regular expression pattern must be a string");
    if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
        throw new SyntaxError(
            `regular expression pattern exceeds maximum length (${pattern.length} > ${MAX_REGEX_PATTERN_LENGTH} chars)`,
        );
    }
    if (hasCatastrophicBacktrackingRisk(pattern, flags)) {
        throw new SyntaxError(
            `unsafe regular expression "${pattern}" (nested repeating quantifier risks catastrophic backtracking) — simplify the pattern or use --fixed`,
        );
    }
    return new RegExp(pattern, flags);
}

export function translatePosixBreToEre(pattern) {
    if (typeof pattern !== "string" || pattern.length === 0) return null;
    let out = "",
        inClass = false,
        atStart = true;
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (inClass) {
            if (ch === "[" && (pattern[i + 1] === ":" || pattern[i + 1] === "." || pattern[i + 1] === "=")) return null;
            if (ch === "\\") {
                out += "\\\\";
                continue;
            }
            if (ch === "]") {
                inClass = false;
                atStart = false;
            }
            out += ch;
            continue;
        }
        if (ch === "[") {
            inClass = true;
            out += "[";
            if (pattern[i + 1] === "^") {
                out += "^";
                i++;
            }
            if (pattern[i + 1] === "]") {
                out += "\\]";
                i++;
            }
            continue;
        }
        if (ch === "\\") {
            if (i + 1 >= pattern.length) return null;
            const next = pattern[++i];
            if (next >= "1" && next <= "9") return null;
            if (BRE_ERE_META_FLIP.has(next)) {
                out += next;
                atStart = next === "(" || next === "|";
            } else if (next === "<") {
                out += "(?<![A-Za-z0-9_])(?=[A-Za-z0-9_])";
                atStart = false;
            } else if (next === ">") {
                out += "(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])";
                atStart = false;
            } else {
                out += `\\${next}`;
                atStart = false;
            }
            continue;
        }
        if (ch === "^") {
            out += atStart ? "^" : "\\^";
            continue;
        }
        if (ch === "*") {
            out += atStart ? "\\*" : "*";
            atStart = false;
            continue;
        }
        if (ch === "$") {
            const atEnd =
                i === pattern.length - 1 ||
                (pattern[i + 1] === "\\" && (pattern[i + 2] === ")" || pattern[i + 2] === "|"));
            out += atEnd ? "$" : "\\$";
            atStart = false;
            continue;
        }
        out += BRE_ERE_META_FLIP.has(ch) ? `\\${ch}` : ch;
        atStart = false;
    }
    return inClass ? null : out;
}

export function findIgnoredMatchDirs(root, matcher, maxFiles = 60) {
    if (!root || typeof matcher !== "function") return [];
    const absRoot = resolve(root);
    const realRoot = tryRealpath(absRoot);
    if (!realRoot) return [];
    const out = git(
        root,
        [
            "ls-files",
            "-o",
            "-i",
            "--exclude-standard",
            "--",
            ".",
            ":(exclude)node_modules",
            ":(exclude)plexer",
            ":(exclude).git",
        ],
        2000,
    );
    if (!out) return [];
    const hitDirs = new Set(),
        checkedPerDir = new Map();
    let totalChecked = 0;
    for (const raw of out.split("\n")) {
        const rel = raw.trim();
        if (
            !rel ||
            rel.startsWith("plexer/") ||
            rel.startsWith(".git/") ||
            rel.startsWith("node_modules/") ||
            !IGNORED_TEXT_EXT.test(rel)
        )
            continue;
        if (isSensitivePath(rel) || isHiddenDotPath(rel)) continue;
        if (totalChecked >= maxFiles || hitDirs.size >= 5) break;
        const slash = rel.indexOf("/");
        const dirKey = slash >= 0 ? rel.slice(0, slash + 1) : rel;
        if (hitDirs.has(dirKey) || (checkedPerDir.get(dirKey) ?? 0) >= 8) continue;
        const safe = resolveSafeRepoFile(absRoot, realRoot, rel, { noSymlinks: true, maxBytes: 512_000 });
        if (!safe) continue;
        checkedPerDir.set(dirKey, (checkedPerDir.get(dirKey) ?? 0) + 1);
        totalChecked++;
        const text = tryReadFileSync(safe.realFile, "utf8");
        if (text !== null && !text.includes("\0") && matcher(text)) hitDirs.add(dirKey);
    }
    return [...hitDirs].sort();
}
