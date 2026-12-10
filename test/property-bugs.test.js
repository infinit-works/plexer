/**
 * Deterministic Seeded Property-Based Regression Suite (`test/property-bugs.test.js`).
 *
 * Turns EVERY historical bug class fixed across Plexer's git history into a
 * runnable, randomized, automatically shrunk property-based test using pure
 * Node.js `node:test` with zero external dependencies.
 *
 * Reproducibility:
 *   Set `PLEXER_PBT_SEED=<uint32>` to replay any counterexample seed.
 *   Default seed: 0x504c4558 ("PLEX").
 */
import assert from "node:assert/strict";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { MAX_SPAN_LINES, sliceSpan } from "../src/ask/crux.js";
import { stemToken, tokenize, tokenizeExact, tokenizeRegularAndExact } from "../src/ask/tokenize.js";
import { parseCliArgv } from "../src/cli/argv.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { moveFileOrDir } from "../src/edit/move.js";
import { applyPlexerPatch } from "../src/edit/patch.js";
import { applyPlexerRename } from "../src/edit/rename.js";
import {
    compressExecOutput,
    isCacheableReadOnlyCommand,
    isCompoundShellCommand,
    shouldAutoCompressCommand,
} from "../src/exec/compress.js";
import { parseLightweightToml, parseLightweightYaml } from "../src/graph/artifact-manifests.js";
import { buildGraph } from "../src/graph/build.js";
import { checkGraph } from "../src/graph/check.js";
import { normalizeLuauForParse } from "../src/graph/luau/normalize.js";
import { resolveParseTimeoutMs } from "../src/graph/parse-timeout.js";
import { ensureFreshGraph } from "../src/graph/refresh.js";
import { computeHealthScore } from "../src/health/scoring.js";
import { applyWaivers, parseInlineWaivers, parsePlexerIgnore } from "../src/health/store.js";
import { evaluateSearchAndGatePreTool } from "../src/hooks/agy/shell-rewrite.js";
import { dispatchHostEvent, fallbackPayloadForEvent } from "../src/hooks/dispatch.js";
import { grepGraph } from "../src/search/grep.js";
import { compileSafeUserRegex, translatePosixBreToEre } from "../src/search/user-regexp.js";
import {
    computeNormalizedShingles,
    decodeRawEdges,
    decodeShingleHashes,
    encodeRawEdges,
    encodeShingleHashes,
    openSqliteStore,
} from "../src/storage/sqlite-store.js";
import { createGitignoreMatcher, isWithinRoot, tryRealpath } from "../src/util/fs.js";
import { contextDirFor, normalizePathPrefix } from "../src/util/paths.js";
import { isHiddenDotPath, isSensitivePath, resolveSafeRepoFile } from "../src/util/spans.js";

// ---------------------------------------------------------------------------
// Zero-Dependency Deterministic Seeded PBT Harness (SplitMix32 + Shrinker)
// ---------------------------------------------------------------------------

const BASE_SEED = (() => {
    const raw = process.env.PLEXER_PBT_SEED;
    if (raw && /^\d+$/.test(raw.trim())) return (Number(raw.trim()) >>> 0) || 0x504c4558;
    if (raw && /^0x[0-9a-f]+$/i.test(raw.trim())) return (parseInt(raw.trim(), 16) >>> 0) || 0x504c4558;
    return 0x504c4558;
})();

function hashSeed(base, salt) {
    let h = (base ^ 0x9e3779b9) >>> 0;
    for (let i = 0; i < salt.length; i++) {
        h = Math.imul(h ^ salt.charCodeAt(i), 0x85ebca6b) >>> 0;
        h ^= h >>> 13;
    }
    return h >>> 0;
}

function makeRng(seed) {
    let s = seed >>> 0;
    return {
        seed: s,
        nextU32() {
            s = (s + 0x9e3779b9) >>> 0;
            let z = s;
            z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
            z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
            return (z ^ (z >>> 15)) >>> 0;
        },
        nextFloat() {
            return this.nextU32() / 4294967296;
        },
        int(min, max) {
            if (max <= min) return min;
            return min + (this.nextU32() % (max - min + 1));
        },
        bool(p = 0.5) {
            return this.nextFloat() < p;
        },
        pick(arr) {
            return arr[this.nextU32() % arr.length];
        },
        shuffle(arr) {
            const out = [...arr];
            for (let i = out.length - 1; i > 0; i--) {
                const j = this.nextU32() % (i + 1);
                const t = out[i];
                out[i] = out[j];
                out[j] = t;
            }
            return out;
        },
    };
}

function defaultShrinkCandidates(val) {
    if (typeof val === "number" && Number.isFinite(val)) {
        if (val === 0) return [];
        const cands = [];
        if (Math.abs(val) > 1) cands.push(Math.trunc(val / 2));
        if (val > 1) cands.push(val - 1);
        else if (val < -1) cands.push(val + 1);
        return cands;
    }
    if (typeof val === "string") {
        if (val.length <= 2) return [];
        const half = val.length >>> 1;
        return [val.slice(0, half), val.slice(half), val.slice(0, -1)];
    }
    if (Array.isArray(val)) {
        if (val.length <= 1) return [];
        const half = val.length >>> 1;
        const out = [val.slice(0, half), val.slice(half)];
        for (let i = 0; i < Math.min(val.length, 6); i++) {
            out.push([...val.slice(0, i), ...val.slice(i + 1)]);
        }
        return out;
    }
    if (val && typeof val === "object" && Object.getPrototypeOf(val) === Object.prototype) {
        const out = [];
        for (const k of Object.keys(val)) {
            for (const sub of defaultShrinkCandidates(val[k]).slice(0, 3)) {
                out.push({ ...val, [k]: sub });
            }
        }
        return out;
    }
    return [];
}

async function forAll(name, gen, prop, { trials = 25, shrink = defaultShrinkCandidates, maxShrinkSteps = 40 } = {}) {
    const propSeed = hashSeed(BASE_SEED, name);
    for (let trial = 0; trial < trials; trial++) {
        const trialSeed = hashSeed(propSeed, String(trial));
        const rng = makeRng(trialSeed);
        const sample = gen(rng, trial);
        try {
            await prop(sample, rng, trial);
        } catch (origErr) {
            // Automatic delta-shrinking toward minimal failing counterexample
            let best = sample;
            let bestErr = origErr;
            let steps = 0;
            while (steps < maxShrinkSteps) {
                let shrunk = false;
                for (const cand of shrink(best)) {
                    steps++;
                    if (steps > maxShrinkSteps) break;
                    try {
                        await prop(cand, makeRng(trialSeed), trial);
                    } catch (candErr) {
                        best = cand;
                        bestErr = candErr;
                        shrunk = true;
                        break;
                    }
                }
                if (!shrunk) break;
            }
            const origMsg = origErr instanceof Error ? origErr.message : String(origErr);
            const errMsg = bestErr instanceof Error ? bestErr.message : String(bestErr);
            assert.fail(
                `PBT property "${name}" failed on trial ${trial}/${trials} (seed=0x${trialSeed.toString(16)}, PLEXER_PBT_SEED=0x${BASE_SEED.toString(16)}).\n` +
                `Original sample: ${JSON.stringify(sample)} -> ${origMsg}\n` +
                `Minimal counterexample: ${JSON.stringify(best)} -> ${errMsg}`,
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Domain Generators
// ---------------------------------------------------------------------------

const IDENT_HEAD = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_";
const IDENT_TAIL = `${IDENT_HEAD}0123456789`;

function genIdent(rng, minLen = 3, maxLen = 14) {
    const len = rng.int(minLen, maxLen);
    let out = IDENT_HEAD[rng.nextU32() % IDENT_HEAD.length];
    for (let i = 1; i < len; i++) out += IDENT_TAIL[rng.nextU32() % IDENT_TAIL.length];
    const reserved = new Set([
        "for", "let", "var", "new", "try", "def", "end", "nil", "pub", "mod",
        "use", "map", "int", "str", "class", "const", "async", "await", "yield",
        "return", "export", "import", "switch", "delete", "typeof", "function",
    ]);
    return reserved.has(out) ? `${out}_x` : out;
}

function genCamelIdent(rng) {
    const parts = ["get", "set", "parse", "build", "render", "resolve", "HTTP", "SQL", "AST", "JSON", "cache", "graph", "node", "edge", "token", "span", "index", "props", "varint", "mtime"];
    const n = rng.int(2, 4);
    let out = rng.pick(parts);
    for (let i = 1; i < n; i++) {
        const w = rng.pick(parts);
        out += w[0].toUpperCase() + w.slice(1);
    }
    return out;
}

function withTempDir(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

async function withTempDirAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------------------
// Historical Bug Class Property Tests (16 Classes Covering Full Git History)
// ---------------------------------------------------------------------------

describe("Property-Based Historical Bug Regression Suite (Seeded PBT)", () => {
    test("Bug Class 1: Path normalization, root-jail confinement, and sensitive-path enforcement", async () => {
        await withTempDirAsync("plexer-pbt-jail-", async (root) => {
            const outside = mkdtempSync(join(tmpdir(), "plexer-pbt-out-"));
            try {
                mkdirSync(join(root, "src"), { recursive: true });
                mkdirSync(join(root, ".github", "workflows"), { recursive: true });
                writeFileSync(join(root, "src", "ok.js"), "export const ok = 1;\n");
                writeFileSync(join(root, ".github", "workflows", "ci.yml"), "name: ci\n");
                writeFileSync(join(root, ".env"), "SECRET=1\n");
                writeFileSync(join(root, ".env.local"), "SECRET=2\n");
                writeFileSync(join(outside, "secret.txt"), "OUTSIDE\n");
                symlinkSync(join(outside, "secret.txt"), join(root, "src", "escape-link.js"));
                const realRoot = tryRealpath(root) || root;

                await forAll(
                    "sensitive-and-traversal-paths-always-blocked",
                    (rng) => ({
                        secretName: rng.pick([
                            ".env", ".env.local", ".env.production", "sub/.env.secret",
                            "keys/id_rsa", "certs/server.pem", "certs/private.key",
                            ".git/config", ".git/hooks/pre-commit", ".npmrc",
                        ]),
                        traversal: rng.pick([
                            "../secret.txt", "src/../../etc/passwd", "a/b/../../../../etc/hosts",
                            "src/escape-link.js", "/etc/passwd",
                        ]),
                        dotPrefix: rng.pick([".", "./", "./src/", "src/", "./src/sub/"]),
                    }),
                    ({ secretName, traversal, dotPrefix }) => {
                        assert.equal(isSensitivePath(secretName), true, `Expected sensitive: ${secretName}`);
                        assert.equal(resolveSafeRepoFile(root, realRoot, ".env", { allowDot: true }), null);
                        assert.equal(resolveSafeRepoFile(root, realRoot, ".env.local", { allowDot: true }), null);
                        assert.equal(resolveSafeRepoFile(root, realRoot, traversal, { allowDot: true }), null);
                        assert.equal(resolveSafeRepoFile(root, realRoot, "src", { allowDot: true }), null, "directories must be rejected");
                        assert.equal(isWithinRoot(root, join(root, "src", "escape-link.js")), false, "outbound symlink must fail isWithinRoot");

                        // Allowlisted non-secret dotfiles succeed when allowDot: true (and .github is explicitly allowlisted)
                        const ciSafe = resolveSafeRepoFile(root, realRoot, ".github/workflows/ci.yml", { allowDot: true });
                        assert.ok(ciSafe, "CI workflow dotfile should be allowed with allowDot:true");
                        assert.equal(isHiddenDotPath(".github/workflows/ci.yml"), false);
                        assert.equal(isHiddenDotPath(".hidden-cache/data.json"), true);

                        // Root '.' prefix normalization (commit 57a5e38)
                        const norm = normalizePathPrefix(dotPrefix);
                        assert.ok(!norm.startsWith("./") && !norm.endsWith("/"), `unnormalized prefix: ${norm}`);
                        assert.equal(normalizePathPrefix("./"), "");
                        assert.equal(normalizePathPrefix("."), "");
                    },
                    { trials: 40 },
                );
            } finally {
                rmSync(outside, { recursive: true, force: true });
            }
        });
    });

    test("Bug Class 2: TOML/YAML parsers resist prototype pollution and malformed inputs", async () => {
        const poisonKeys = ["__proto__", "constructor", "prototype"];
        await forAll(
            "toml-yaml-no-prototype-pollution",
            (rng) => {
                const k = rng.pick(poisonKeys);
                const sub = genIdent(rng, 3, 8);
                const val = genIdent(rng, 3, 10);
                return {
                    toml: `[${k}]\n${sub} = "${val}"\n[${k}.${sub}]\npolluted = true\n[normal]\nname = "${val}"\n`,
                    yaml: `${k}:\n  ${sub}: ${val}\n  polluted: true\nnormal:\n  name: ${val}\n`,
                    malformed: rng.pick([
                        "[[[[broken\n===\n\x00",
                        `${k}: [unclosed`,
                        "key: \"unterminated\n\t\t:::invalid",
                        "   \n# comment only\n",
                    ]),
                };
            },
            ({ toml, yaml, malformed }) => {
                const t = parseLightweightToml(toml);
                const y = parseLightweightYaml(yaml);
                parseLightweightToml(malformed);
                parseLightweightYaml(malformed);

                assert.equal(({}).polluted, undefined, "Object.prototype.polluted must stay undefined");
                assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
                assert.equal(t?.normal?.name !== undefined, true);
                assert.equal(y?.normal?.name !== undefined, true);
            },
            { trials: 40 },
        );
    });

    test("Bug Class 3: Polyglot extraction resilience (BOM, CRLF/CR, Unicode, CJS, Luau ambient, malformed syntax)", async () => {
        await forAll(
            "luau-ambient-line-preservation-and-no-crash",
            (rng) => {
                const eol = rng.pick(["\n", "\r\n"]);
                const bom = rng.bool(0.3) ? "\uFEFF" : "";
                const nBlocks = rng.int(1, 5);
                const blocks = [];
                for (let i = 0; i < nBlocks; i++) {
                    const cls = genIdent(rng, 4, 10);
                    const fn = genIdent(rng, 4, 10);
                    const kind = rng.int(0, 3);
                    if (kind === 0) {
                        blocks.push(`declare extern type ${cls} with\n    ${fn}: (self: ${cls}, x: number) -> boolean\nend`);
                    } else if (kind === 1) {
                        blocks.push(`declare class ${cls}\n    function ${fn}(self, a: (number) -> (string)): boolean\nend`);
                    } else if (kind === 2) {
                        blocks.push(`declare function ${fn}(cb: (a: number, b: (c: string) -> number) -> nil): boolean`);
                    } else {
                        blocks.push(`const ${fn} = ${rng.int(1, 999)}`);
                    }
                }
                return `${bom}${blocks.join(`${eol}${eol}`)}${eol}`;
            },
            (src) => {
                const normalized = normalizeLuauForParse(src);
                assert.equal(typeof normalized, "string");
                const inLines = src.replace(/\r\n/g, "\n").split("\n").length;
                const outLines = normalized.replace(/\r\n/g, "\n").split("\n").length;
                assert.equal(outLines, inLines, "Luau normalization must preserve exact line count");
            },
            { trials: 30 },
        );

        // Multi-language extraction with BOM, CRLF, lone CR, Unicode, CJS namespace, and truncated syntax
        await withTempDirAsync("plexer-pbt-polyglot-", async (dir) => {
            await forAll(
                "multi-lang-extract-bom-crlf-unicode-malformed",
                (rng) => {
                    const fnA = genIdent(rng, 4, 10);
                    const fnB = genIdent(rng, 4, 10);
                    const eol = rng.pick(["\n", "\r\n", "\r"]);
                    const bom = rng.bool(0.5) ? "\uFEFF" : "";
                    return { fnA, fnB, eol, bom };
                },
                async ({ fnA, fnB, eol, bom }) => {
                    mkdirSync(join(dir, "src"), { recursive: true });
                    writeFileSync(
                        join(dir, "src", "cjs.cjs"),
                        `${bom}const Ns = {};${eol}Ns.sub = {};${eol}Ns.sub.${fnA} = function(x) { return x + 1; };${eol}module.exports = Ns;${eol}`,
                    );
                    writeFileSync(
                        join(dir, "src", "mod.py"),
                        `${bom}def ${fnB}(val):${eol}    return val * 2${eol}`,
                    );
                    writeFileSync(
                        join(dir, "src", "broken.js"),
                        `${bom}export function ${fnA}(a, b { return ((((;${eol}`,
                    );
                    writeFileSync(
                        join(dir, "src", "uni.js"),
                        `${bom}export function café_${fnA}() { return "🚀"; }${eol}`,
                    );
                    await buildGraph(dir, { reuse: false, skipSeed: true });
                    const g = loadGraphCached(contextDirFor(dir));
                    assert.ok(g.nodes.length >= 4, "buildGraph must succeed despite malformed/BOM/CRLF/CR files");
                    for (const n of g.nodes) {
                        assert.ok(typeof n.id === "string" && n.id.length > 0);
                        if (n.span) {
                            const m = /^L(\d+)-L(\d+)$/.exec(n.span);
                            if (m) {
                                const s = Number(m[1]);
                                const e = Number(m[2]);
                                assert.ok(Number.isFinite(s) && Number.isFinite(e) && s >= 1 && e >= s, `Invalid span ${n.span} on ${n.id}`);
                            }
                        }
                    }
                },
                { trials: 4 },
            );
        });
    });

    test("Bug Class 4: Parse timeout resolution handles arbitrary env inputs safely", async () => {
        await forAll(
            "parse-timeout-env-safe",
            (rng) => rng.pick([
                undefined, "", "0", "off", "false", "disabled", "-1", "-999",
                "NaN", "Infinity", "abc", "50", "5000", "999999999",
                String(rng.int(-100, 100000)),
            ]),
            (val) => {
                const ms = resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: val });
                assert.ok(ms === 0 || (Number.isFinite(ms) && ms > 0), `Invalid resolved timeout: ${ms} for "${val}"`);
            },
            { trials: 40 },
        );
    });

    test("Bug Class 5: Incremental edits, deletions, .gitignore changes leave zero ghost rows & preserve artifacts", async () => {
        await withTempDirAsync("plexer-pbt-ghost-", async (dir) => {
            mkdirSync(join(dir, "src"), { recursive: true });
            writeFileSync(join(dir, "README.md"), "# Repo\nSee `src/keep.js`.\n");
            writeFileSync(join(dir, "src", "keep.js"), "export function keepFn() { return 1; }\n");
            writeFileSync(join(dir, "src", "temp.js"), "import { keepFn } from './keep.js';\nexport function tempFn() { return keepFn(); }\n");
            await buildGraph(dir);

            await forAll(
                "incremental-delete-and-gitignore-no-ghosts",
                (rng, trial) => ({
                    newVal: rng.int(2, 999),
                    ephemeralName: `ephem_${trial}_${genIdent(rng, 3, 6)}.js`,
                }),
                async ({ newVal, ephemeralName }) => {
                    const ephemPath = join(dir, "src", ephemeralName);
                    writeFileSync(ephemPath, `export function f_${newVal}() { return ${newVal}; }\n`);
                    await ensureFreshGraph(dir);

                    let g = loadGraphCached(contextDirFor(dir));
                    assert.ok(g.nodes.some((n) => n.path === "README.md"), "README.md artifact node must be preserved");
                    assert.ok(g.nodes.some((n) => n.path === `src/${ephemeralName}`), "ephemeral file must be indexed");

                    // Delete ephemeral file and refresh: zero ghost rows remain
                    rmSync(ephemPath, { force: true });
                    await ensureFreshGraph(dir);
                    g = loadGraphCached(contextDirFor(dir));
                    assert.ok(!g.nodes.some((n) => n.path === `src/${ephemeralName}`), "deleted file node ghost detected");
                    assert.ok(!g.edges.some((e) => e.source.startsWith(`src/${ephemeralName}`) || e.target.startsWith(`src/${ephemeralName}`)), "deleted file edge ghost detected");

                    const store = openSqliteStore(contextDirFor(dir), { create: false });
                    const fileRow = store.db.prepare("SELECT path FROM files WHERE path = ?").get(`src/${ephemeralName}`);
                    assert.equal(fileRow, undefined, "deleted file must not remain in SQLite files table");
                },
                { trials: 4 },
            );

            // Adding a .gitignore entry for an already-indexed file prunes it cleanly (v3-bench-and-regressions)
            writeFileSync(join(dir, "src", "pruned.js"), "export function prunedFn() { return 0; }\n");
            await ensureFreshGraph(dir);
            assert.ok(loadGraphCached(contextDirFor(dir)).nodes.some((n) => n.path === "src/pruned.js"));
            writeFileSync(join(dir, ".gitignore"), "plexer/\nsrc/pruned.js\n");
            await ensureFreshGraph(dir);
            const afterPrune = loadGraphCached(contextDirFor(dir));
            assert.ok(afterPrune.nodes.some((n) => n.path === "src/keep.js"), "non-ignored nodes must be preserved");
            assert.ok(!afterPrune.nodes.some((n) => n.path === "src/pruned.js"), "newly gitignored file must be pruned");
        });
    });

    test("Bug Class 6: Symlink loops, dangling symlinks, and nested gitignore globs terminate cleanly", async () => {
        await withTempDirAsync("plexer-pbt-symlinks-", async (dir) => {
            mkdirSync(join(dir, "src", "sub"), { recursive: true });
            writeFileSync(join(dir, "src", "real.js"), "export function realFn() { return 1; }\n");
            // Create directory loop, self loop, and dangling symlink
            symlinkSync(join(dir, "src"), join(dir, "src", "sub", "loop-back"));
            symlinkSync(join(dir, "src", "sub", "self-loop"), join(dir, "src", "sub", "self-loop"));
            symlinkSync(join(dir, "does-not-exist.js"), join(dir, "src", "dangling.js"));

            await buildGraph(dir);
            const g = loadGraphCached(contextDirFor(dir));
            assert.ok(g.nodes.length >= 2);
            assert.ok(g.nodes.some((n) => n.path === "src/real.js"));
            assert.ok(!g.nodes.some((n) => n.path.includes("loop-back")));
            assert.ok(!g.nodes.some((n) => n.path.includes("dangling.js")));

            // Gitignore glob property (viz-hardening-v34: **/secret/**, **/*.log, foo/**/bar.js)
            writeFileSync(join(dir, ".gitignore"), "**/secret/**\n**/*.log\nfoo/**/bar.js\n");
            const matcher = createGitignoreMatcher(dir);
            await forAll(
                "gitignore-doublestar-matching",
                (rng) => ({
                    prefix: rng.pick(["", "a/", "a/b/c/"]),
                    leaf: genIdent(rng, 3, 8),
                }),
                ({ prefix, leaf }) => {
                    assert.equal(matcher.isIgnored(`${prefix}secret/${leaf}.js`, false), true);
                    assert.equal(matcher.isIgnored(`${prefix}${leaf}.log`, false), true);
                    assert.equal(matcher.isIgnored(`foo/${prefix}bar.js`, false), true);
                    assert.equal(matcher.isIgnored(`src/${leaf}.js`, false), false);
                },
                { trials: 30 },
            );
        });
    });

    test("Bug Class 7: SQLite raw-edge deflate/legacy coding and AST shingle strict monotonicity", async () => {
        await forAll(
            "raw-edges-and-shingles-bijection",
            (rng) => {
                const n = rng.int(0, 60);
                const edges = [];
                for (let i = 0; i < n; i++) {
                    edges.push({
                        from: `src/f${i}.js#${genIdent(rng, 3, 8)}`,
                        to: `src/t${i}.js#${genIdent(rng, 3, 8)}`,
                        relation: rng.pick(["calls", "imports", "reexports", "extends"]),
                        sites: [rng.int(1, 500)],
                    });
                }
                const shingleLen = rng.int(0, 40);
                const vals = new Set();
                for (let i = 0; i < shingleLen; i++) vals.add(rng.nextU32());
                const sorted = Uint32Array.from([...vals].sort((a, b) => a - b));
                return { edges, sorted };
            },
            ({ edges, sorted }) => {
                const enc = encodeRawEdges(edges);
                const dec = decodeRawEdges(enc);
                assert.deepEqual(dec, edges);

                // Legacy plain JSON string still decodes cleanly
                assert.deepEqual(decodeRawEdges(JSON.stringify(edges)), edges);
                assert.deepEqual(decodeRawEdges(null), []);

                // Shingle blob bijection
                const blob = encodeShingleHashes(sorted);
                const decShingles = decodeShingleHashes(blob);
                assert.equal(decShingles.length, sorted.length);
                for (let i = 0; i < sorted.length; i++) {
                    assert.equal(decShingles[i], sorted[i]);
                }

                // computeNormalizedShingles always yields strictly ascending unique Uint32Array
                const code = `function ${edges[0]?.from?.split("#")[1] || "alpha"}(a, b) { const x = a + b; if (x > 10) { return x * 2; } return x - 1; }`;
                const { hashes } = computeNormalizedShingles(code);
                for (let i = 1; i < hashes.length; i++) {
                    assert.ok(hashes[i - 1] < hashes[i], `Shingles must be strictly sorted unique: ${hashes[i - 1]} >= ${hashes[i]}`);
                }
            },
            { trials: 40 },
        );
    });

    test("Bug Class 8: Tokenizer, stemmer prefix stability, and Crux sliceSpan line bounds", async () => {
        await forAll(
            "tokenize-stem-and-sliceSpan-properties",
            (rng) => ({
                ident: genCamelIdent(rng),
                lineCount: rng.int(5, 120),
                from: rng.int(-5, 100),
                spanLen: rng.int(1, 100),
                maxLines: rng.int(5, MAX_SPAN_LINES),
            }),
            ({ ident, lineCount, from, spanLen, maxLines }) => {
                const toks = tokenize(ident);
                const exact = tokenizeExact(ident);
                assert.ok(exact.length >= toks.length, "tokenizeExact must be a superset of tokenize");

                const regMap = new Map();
                const exMap = new Map();
                tokenizeRegularAndExact(ident, regMap, exMap);
                for (const t of toks) {
                    assert.ok((regMap.get(t) ?? 0) >= 1, `tokenizeRegularAndExact missed regular token ${t}`);
                    const st = stemToken(t);
                    assert.ok(typeof st === "string" && st.length > 0);
                    // Crucial invariant relied upon by crux.js stemPrefix2 optimization:
                    if (t.length >= 4 && st.length >= 4) {
                        assert.equal(st.slice(0, 2), t.slice(0, 2), `stemToken altered 2-char prefix: ${t} -> ${st}`);
                    }
                }

                const lines = Array.from({ length: lineCount }, (_, i) => `const line_${i + 1} = ${i + 1};`);
                const to = Math.max(from, from + spanLen);
                const sliced = sliceSpan(lines, "src/demo.js", from, to, maxLines);
                assert.equal(typeof sliced, "string");
                const outLines = sliced ? sliced.split("\n") : [];
                // At most maxLines + 1 truncation footer line
                assert.ok(outLines.length <= maxLines + 1, `sliceSpan exceeded maxLines+1: ${outLines.length} > ${maxLines + 1}`);
            },
            { trials: 50 },
        );
    });

    test("Bug Class 9: Grep BRE->ERE translation, CRLF $ anchor parity, fixed literal mode & overlong regex guard", async () => {
        await forAll(
            "bre-translation-and-safe-regex-guard",
            (rng) => ({
                a: genIdent(rng, 3, 7),
                b: genIdent(rng, 3, 7),
                special: rng.pick(["foo.bar(1)+[2]*$", "a|b?c^d\\e", "path/to/file.js:10"]),
            }),
            ({ a, b, special }) => {
                // BRE \| alternation translates to ERE |
                const ere = translatePosixBreToEre(`${a}\\|${b}`);
                assert.equal(ere, `${a}|${b}`);
                const re = new RegExp(ere);
                assert.equal(re.test(a), true);
                assert.equal(re.test(b), true);

                // Unsupported backreferences rejected (returns null)
                assert.equal(translatePosixBreToEre(`\\(${a}\\)\\1`), null);

                // Safe user regex compilation works with valid flags
                const safeRe = compileSafeUserRegex(`${a}|${b}`, "i");
                assert.equal(safeRe.test(a.toUpperCase()), true);

                // Overlong regex throws without falling back to literal
                assert.throws(() => compileSafeUserRegex("a".repeat(5000)));
            },
            { trials: 40 },
        );

        // CRLF $ anchor parity & fixed literal metacharacters in grepGraph (review-fix #43 + wave3)
        await withTempDirAsync("plexer-pbt-grep-crlf-", async (dir) => {
            writeFileSync(join(dir, "lf.js"), "export const alpha_end = 1;\nexport const special = 'foo.bar(1)+[2]*$';\n");
            writeFileSync(join(dir, "crlf.js"), "export const alpha_end = 1;\r\nexport const beta_end = 2;\r\n");
            await buildGraph(dir);
            const g = loadGraphCached(contextDirFor(dir));
            const res = grepGraph(g, dir, "alpha_end = 1;$", {});
            const matchedFiles = new Set((res.files ?? []).map((f) => f.path));
            assert.equal(matchedFiles.has("lf.js"), true);
            assert.equal(matchedFiles.has("crlf.js"), true, "grepGraph must match $ anchors on CRLF files");
            const fixedRes = grepGraph(g, dir, "foo.bar(1)+[2]*$", { fixed: true });
            assert.ok((fixedRes.totalHits ?? 0) >= 1, "grepGraph fixed literal mode must match metacharacters");
        });
    });

    test("Bug Class 10: PreToolUse shell rewrite safety — never rewrites unsafe metachars, preserves --full/--raw, skips brain/*.md", async () => {
        await forAll(
            "shell-rewrite-safety-guardrails",
            (rng) => ({
                unsafeCmd: rng.pick([
                    `grep -rn foo src/ > out.txt`,
                    `cat src/a.js | tee /tmp/x.txt`,
                    `grep -rn "$SECRET" src/`,
                    `grep -rn $(whoami) src/`,
                    `cat ~/notes.txt`,
                    `sed -i 's/a/b/g' src/a.js`,
                    `grep -rn foo src/ && rm -rf tmp`,
                ]),
                safePlexerCmd: rng.pick([
                    "plexer read src/a.js --full",
                    "plexer read src/a.js:1-20 --raw",
                    "plexer grep foo --full",
                ]),
            }),
            ({ unsafeCmd, safePlexerCmd }) => {
                const resUnsafe = evaluateSearchAndGatePreTool({
                    toolName: "run_command",
                    toolArgs: { CommandLine: unsafeCmd },
                    repoRoot: process.cwd(),
                    geminiProfile: true,
                });
                assert.equal(resUnsafe?.rewrittenCommand ?? null, null, `Unsafe command must never be rewritten: ${unsafeCmd}`);

                const resFull = evaluateSearchAndGatePreTool({
                    toolName: "run_command",
                    toolArgs: { CommandLine: safePlexerCmd },
                    repoRoot: process.cwd(),
                    geminiProfile: true,
                });
                if (resFull?.rewrittenCommand) {
                    assert.ok(/--full|--raw/.test(resFull.rewrittenCommand), `--full/--raw must never be stripped: ${resFull.rewrittenCommand}`);
                }

                // Brain artifact reads must never be blocked or rewritten
                const resBrain = evaluateSearchAndGatePreTool({
                    toolName: "read_file",
                    toolArgs: { Path: "/tmp/brain/conv-123/implementation_plan.md" },
                    repoRoot: process.cwd(),
                    geminiProfile: true,
                });
                assert.equal(resBrain?.block ?? false, false);
                assert.equal(resBrain?.rewrittenCommand ?? null, null);
            },
            { trials: 30 },
        );
    });

    test("Bug Class 11: Hook dispatcher fails open with valid JSON on every malformed input & keeps NC slash prompts 0B", async () => {
        const events = [
            "agy-pre-tool", "agy-post-tool", "agy-stop", "agy-pre-invocation",
            "prompt", "pre-tool-use", "post-tool-use", "gemini-before-agent",
            "cursor-before-submit", "nonexistent-hook-event",
        ];
        await forAll(
            "hook-dispatch-always-fail-open-valid-json",
            (rng) => ({
                event: rng.pick(events),
                badInput: rng.pick([
                    "", " ", "{", "{bad json", "null", "[]", "42", "true",
                    "\"just a string\"", "\x00\x01\xff", `{"cwd":${rng.int(0, 9)},"prompt":null}`,
                    `{"tool_name":123,"tool_input":"not-an-object"}`,
                ]),
            }),
            async ({ event, badInput }) => {
                const raw = await dispatchHostEvent(event, badInput, { captureStdout: true });
                assert.equal(typeof raw, "string");
                const trimmed = raw.trim();
                if (trimmed.length > 0) {
                    const parsed = JSON.parse(trimmed);
                    assert.equal(typeof parsed, "object");
                    assert.notEqual(parsed, null);
                    if (event === "agy-pre-tool" || event === "agy-stop") {
                        assert.notEqual(parsed.decision, "deny", `Malformed input must fail open, not deny, on ${event}`);
                    }
                }
                const fb = JSON.parse(fallbackPayloadForEvent(event));
                if (event === "agy-pre-tool" || event === "agy-stop") {
                    assert.equal(fb.decision, "allow");
                }
            },
            { trials: 50 },
        );

        // Zero-drag guardrail: pure conversational slash commands emit 0B additionalContext
        await withTempDirAsync("plexer-pbt-hook-nc-", async (dir) => {
            writeFileSync(join(dir, "a.js"), "export function alpha() { return 1; }\n");
            await buildGraph(dir);
            for (const slash of ["/compact", "/grill-me", "/plan", "thanks!", "ok sounds good"]) {
                const raw = await dispatchHostEvent(
                    "prompt",
                    JSON.stringify({ prompt: slash, cwd: dir }),
                    { captureStdout: true },
                );
                const parsed = raw.trim() ? JSON.parse(raw) : {};
                const ctx = parsed?.hookSpecificOutput?.additionalContext ?? parsed?.additionalContext ?? "";
                assert.equal(ctx, "", `Conversational/slash prompt "${slash}" must emit 0B context`);
            }
        });
    });

    test("Bug Class 12: AST patch syntax guard, rename comment/string preservation, and move preflight collision guards", async () => {
        await withTempDirAsync("plexer-pbt-edit-", async (dir) => {
            mkdirSync(join(dir, "src", "sub"), { recursive: true });
            const origA = [
                "// Comment mentioning oldName should stay untouched",
                "export function oldName(x) {",
                "  const label = \"oldName\";",
                "  return x + 1;",
                "}",
                "export const obj = { oldName: 42 };",
            ].join("\n") + "\n";
            writeFileSync(join(dir, "src", "a.js"), origA);
            writeFileSync(join(dir, "src", "b.js"), "import { oldName } from './a.js';\nexport function caller() { return oldName(5); }\n");
            await buildGraph(dir);

            // 1. Randomized syntax-breaking patches ALWAYS rejected with byte-identical file
            await forAll(
                "patch-syntax-break-zero-mutation",
                (rng) => rng.pick([
                    "export function oldName(x) { return ((((;",
                    "export function oldName(x { return x; }",
                    "export const = ;;;",
                    "export function oldName(x) { if (x) { return 1; ",
                ]),
                async (brokenBody) => {
                    const before = readFileSync(join(dir, "src", "a.js"), "utf8");
                    const res = await applyPlexerPatch(dir, "src/a.js:oldName", { body: brokenBody, noRefresh: true });
                    assert.equal(res.ok, false, "Syntax-breaking patch must be rejected");
                    assert.equal(readFileSync(join(dir, "src", "a.js"), "utf8"), before, "Rejected patch must leave file byte-identical");
                },
                { trials: 8 },
            );

            // 2. Rename skips comments, string literals, and unrelated object property keys
            const ren = await applyPlexerRename(dir, "src/a.js:oldName", "newName");
            assert.equal(ren.ok, true, ren.error);
            const afterA = readFileSync(join(dir, "src", "a.js"), "utf8");
            const afterB = readFileSync(join(dir, "src", "b.js"), "utf8");
            assert.ok(afterA.includes("// Comment mentioning oldName"), "Rename must not mutate comments");
            assert.ok(afterA.includes('const label = "oldName"'), "Rename must not mutate string literals");
            assert.ok(afterA.includes("export function newName(x)"), "Rename must update definition");
            assert.ok(afterB.includes("newName(5)"), "Rename must update caller");

            // 3. Move rejects self-descendant directory move & destination collision without mutating source
            const g = loadGraphCached(contextDirFor(dir));
            assert.throws(() => moveFileOrDir(dir, g, "src", "src/sub/nested"), /descendant|inside|itself|collision|invalid/i);
            assert.throws(() => moveFileOrDir(dir, g, "src/a.js", "src/b.js"), /exist|collision|destination/i);
            assert.equal(readFileSync(join(dir, "src", "a.js"), "utf8"), afterA, "Failed move must not mutate source");
        });
    });

    test("Bug Class 13: Cross-artifact link soundness & zero false positives on URLs, comments, and fileURLToPath", async () => {
        await withTempDirAsync("plexer-pbt-artifact-", async (dir) => {
            await forAll(
                "artifact-0fp-urls-comments-and-fileurltopath",
                (rng) => ({
                    fakeName: `${genIdent(rng, 4, 8)}.js`,
                    ver: `v${rng.int(1, 9)}.${rng.int(0, 9)}.${rng.int(0, 9)}`,
                }),
                async ({ fakeName, ver }) => {
                    mkdirSync(join(dir, "src"), { recursive: true });
                    writeFileSync(join(dir, "src", "target.js"), "export const target = 1;\n");
                    writeFileSync(
                        join(dir, "src", "consumer.js"),
                        [
                            "import { fileURLToPath } from 'node:url';",
                            `// Docs: https://example.com/${fakeName} (${ver})`,
                            "const p = fileURLToPath(new URL('./target.js', import.meta.url));",
                            "export const out = p;",
                        ].join("\n") + "\n",
                    );
                    writeFileSync(
                        join(dir, "README.md"),
                        `# App ${ver}\nValid link: \`src/target.js\`.\nExternal: https://example.com/${fakeName}\n`,
                    );
                    await buildGraph(dir, { reuse: false, skipSeed: true });
                    const g = loadGraphCached(contextDirFor(dir));
                    // FP #2: fileURLToPath(new URL('./target.js', import.meta.url)) must NOT emit imports edge
                    assert.equal(
                        g.edges.some((e) => e.source === "src/consumer.js" && e.target === "src/target.js" && e.relation === "imports"),
                        false,
                        "fileURLToPath(new URL(...)) must not emit bogus imports edge",
                    );
                    // README valid link exists; fake external URL never becomes a broken/bogus edge
                    assert.equal(
                        g.edges.some((e) => e.source === "README.md" && e.target === "src/target.js" && e.relation === "doc_link"),
                        true,
                    );
                    assert.equal(
                        g.edges.some((e) => String(e.target).includes(fakeName)),
                        false,
                        "External URL must never produce an artifact edge",
                    );
                    const chk = await checkGraph(dir);
                    assert.equal(chk.ok, true);
                },
                { trials: 4 },
            );
        });
    });

    test("Bug Class 14: Health scoring boundedness, determinism, waiver non-inflation & inline blank-reason rejection", async () => {
        const rules = ["empty_catch", "dead_export", "dep_cycle", "ast_clone", "broken_link", "debug_log", "unused_import", "commented_code"];
        const sevs = ["critical", "high", "medium", "low", "info"];

        await forAll(
            "health-score-bounded-deterministic-and-waiver-non-inflating",
            (rng) => {
                const count = rng.int(0, 40);
                const findings = [];
                for (let i = 0; i < count; i++) {
                    const rule = rng.pick(rules);
                    findings.push({
                        rule,
                        severity: rng.pick(sevs),
                        file: `src/f${rng.int(0, 5)}.js`,
                        line: rng.int(1, 100),
                        blastRadius: rng.int(0, 50),
                        waived: false,
                        ...(rule === "dep_cycle" ? { meta: { sccDirs: rng.int(1, 15), totalDirs: 20, edgeDensity: rng.nextFloat() } } : {}),
                    });
                }
                return { findings, prodFileCount: rng.int(1, 200) };
            },
            ({ findings, prodFileCount }, rng) => {
                const base = computeHealthScore(findings, { prodFileCount });
                assert.ok(base.objective >= 0 && base.objective <= 100, `Score out of [0,100]: ${base.objective}`);
                for (const d of Object.values(base.dimensions)) {
                    assert.ok(d.score >= 0 && d.score <= 100, `Dim ${d.id} out of [0,100]: ${d.score}`);
                }

                // Permutation invariance
                const perm = computeHealthScore(rng.shuffle(findings), { prodFileCount });
                assert.equal(perm.objective, base.objective, "Health score must be permutation-invariant");

                // Waiver non-inflation: waiving ANY subset of findings NEVER changes Objective Score
                const waivedAll = findings.map((f) => ({ ...f, waived: true, waiverReason: "legacy migration" }));
                const waivedScore = computeHealthScore(waivedAll, { prodFileCount });
                assert.equal(waivedScore.objective, base.objective, "Waivers must NEVER inflate Objective Score");
                assert.equal(waivedScore.waivedCount, findings.length);
                assert.equal(waivedScore.activeCount, 0);

                // Blank-reason inline waivers must be rejected to prevent silent gaming
                const inline = parseInlineWaivers("// plexer-ignore[empty_catch]: \n// plexer-ignore[empty_catch]: ok\n// plexer-ignore[empty_catch]: real reason\nconst x = 1;\n");
                assert.equal(inline.has(1), false, "Blank-reason inline waiver must be ignored");
                assert.equal(inline.has(2), false, "<3 char inline waiver reason must be ignored");
                assert.equal(inline.has(3), true, "Valid inline waiver must be parsed");

                // .plexerignore parser never mutates/drops findings
                const rulesParsed = parsePlexerIgnore("empty_catch: src/*.js # accepted debt\n");
                const afterWaive = applyWaivers(findings, { ignoreRules: rulesParsed });
                assert.equal(afterWaive.length, findings.length, "applyWaivers must never drop findings");
            },
            { trials: 50 },
        );
    });

    test("Bug Class 15: Exec compression preserves failure blocks, bypasses small outputs, and rejects mutating cache commands", async () => {
        await forAll(
            "exec-compress-failure-preservation-and-cache-safety",
            (rng) => ({
                passCount: rng.int(40, 120),
                errToken: `AssertionError_${genIdent(rng, 4, 10)}`,
                mutatingCmd: rng.pick([
                    "find . -delete",
                    "find . -exec rm {} +",
                    "git branch -D feat",
                    "git status && rm a",
                    "npm test --fix",
                ]),
                roCmd: rng.pick([
                    "git status",
                    "git branch --list",
                    "ls -la src",
                ]),
            }),
            ({ passCount, errToken, mutatingCmd, roCmd }) => {
                // Mutating commands must never be marked cacheable read-only
                assert.equal(isCacheableReadOnlyCommand(mutatingCmd), false, `Mutating cmd marked cacheable: ${mutatingCmd}`);
                assert.equal(isCacheableReadOnlyCommand(roCmd), true, `Read-only cmd rejected: ${roCmd}`);
                assert.equal(isCompoundShellCommand("echo 'a && b'"), false, "Quoted && is not compound");
                assert.equal(isCompoundShellCommand("echo a && echo b"), true);

                // Verbose passing log + failure block must preserve the error token after compression
                const lines = [];
                for (let i = 0; i < passCount; i++) lines.push(`✔ test case #${i + 1} passed (${i}ms)`);
                lines.push(`✖ failing test case`);
                lines.push(`  Error: ${errToken}: expected 1 to equal 2`);
                lines.push(`    at Object.<anonymous> (test/foo.test.js:42:10)`);
                for (let i = 0; i < 10; i++) lines.push(`✔ trailing check #${i + 1} passed`);
                const raw = `${lines.join("\n")}\n`;
                const out = compressExecOutput("node --test", raw, { exitCode: 1 });
                const text = typeof out === "string" ? out : (out?.text ?? out?.output ?? "");
                assert.ok(text.includes(errToken), `Compressed output dropped failure token ${errToken}`);

                // Small output bypass
                assert.equal(shouldAutoCompressCommand("git status --short"), false);
            },
            { trials: 25 },
        );
    });

    test("Bug Class 16: Zero-dep CLI argv parser handles grep -v, variadic --in, and global flags without misrouting", async () => {
        await forAll(
            "cli-argv-no-misroute",
            (rng) => ({
                pat: genIdent(rng, 3, 10),
                dirA: `src/${genIdent(rng, 2, 6)}`,
                dirB: `src/${genIdent(rng, 2, 6)}`,
            }),
            ({ pat, dirA, dirB }) => {
                // Review-fix #15: `plexer grep -v foo` MUST NOT trigger `--version`
                const g1 = parseCliArgv(["node", "plexer", "grep", "-v", pat], { version: "4.0.0" });
                assert.equal(g1.command, "grep");
                assert.notEqual(g1.command, "version");

                // Variadic `--in a b` + required pattern
                const g2 = parseCliArgv(["node", "plexer", "grep", "--in", dirA, dirB, pat], { version: "4.0.0" });
                assert.equal(g2.command, "grep");
                assert.ok(Array.isArray(g2.opts?.in) && g2.opts.in.includes(dirA) && g2.opts.in.includes(dirB));
                assert.equal(g2.positionals?.[0], pat);

                // Global --dir forwarded to health subcommand (review-fix #60)
                const h = parseCliArgv(["node", "plexer", "--dir", dirA, "health", "check", "--no-daemon"], { version: "4.0.0" });
                assert.equal(h.command, "health");
                assert.equal(h.globalOpts?.dir, dirA);
            },
            { trials: 30 },
        );
    });
});
