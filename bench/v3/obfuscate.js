#!/usr/bin/env node
/**
 * Deterministic AST/path/symbol obfuscator for real OSS repositories (`bench/v3/obfuscate.js`).
 *
 * Defeats Gemini 4 pretraining memorization of iconic public repo paths & symbol names
 * (`src/click/types.py`, `hmr.ts`, `networkreply.py`, `CredentialsProvider`, etc.) while
 * preserving authentic human-written OSS call graphs, noise, and 400–1,350+ file scale.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";

const V2_CLEAN_ROOT = join(process.env.PLEXER_V2_BASE_DIR || join(tmpdir(), "plexer-v2-base"), "clean");
const SWEBENCH_CLEAN_ROOT = join(process.env.PLEXER_SWEBENCH_BASE_DIR || join(tmpdir(), "plexer-swebench-base"), "clean");
const DEFAULT_OBFUSCATED_DIR = join(process.env.PLEXER_V3_BASE_DIR || join(tmpdir(), "plexer-v3-base"), "obfuscated");
export const FALLBACK_STUB_MARKER = ".plexer-fallback-stub.json";

const TEXT_EXTS = new Set([
    ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".go", ".rs", ".luau",
    ".json", ".toml", ".yaml", ".yml", ".md", ".txt", ".cfg", ".ini",
]);

function walkFiles(dir, out = []) {
    for (const ent of readdirSync(dir)) {
        if (ent === ".git" || ent === "node_modules" || ent === "__pycache__" || ent === "plexer") continue;
        const full = join(dir, ent);
        const st = statSync(full, { throwIfNoEntry: false });
        if (!st) continue;
        if (st.isDirectory()) walkFiles(full, out);
        else out.push(full);
    }
    return out;
}

function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function applyReplacements(text, replacements) {
    let out = text;
    for (const [from, to, opts] of replacements) {
        if (opts?.literal) {
            out = out.split(from).join(to);
        } else {
            const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRe(from)}(?![A-Za-z0-9_])`, "g");
            out = out.replace(re, to);
        }
    }
    return out;
}

function initCleanGitRepo(dir) {
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    rmSync(join(dir, "plexer"), { recursive: true, force: true });
    rmSync(join(dir, ".agents"), { recursive: true, force: true });
    rmSync(join(dir, ".claude"), { recursive: true, force: true });
    rmSync(join(dir, ".gemini"), { recursive: true, force: true });
    for (const doc of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
        rmSync(join(dir, doc), { force: true });
    }
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Plexer Bench"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "bench@example.invalid"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });
}

/**
 * Specifications mapping cached real OSS repos -> fully obfuscated domain-shifted clones.
 * Every spec strips original project names, renames target directories/files, and consistently
 * rewrites target identifiers across source + imports + tests.
 */
export const OBFUSCATION_SPECS = {
    "cobalt-cli": {
        sourceDir: join(V2_CLEAN_ROOT, "click"),
        pathRenames: [
            ["src/click/types.py", "src/cobalt/coercers.py"],
            ["src/click/core.py", "src/cobalt/pipeline.py"],
            ["src/click/decorators.py", "src/cobalt/bindings.py"],
            ["src/click/exceptions.py", "src/cobalt/faults.py"],
            ["src/click/formatting.py", "src/cobalt/layout.py"],
            ["src/click/parser.py", "src/cobalt/lexer.py"],
            ["src/click/shell_completion.py", "src/cobalt/completions.py"],
            ["src/click/termui.py", "src/cobalt/console.py"],
            ["src/click/testing.py", "src/cobalt/harness.py"],
            ["src/click/utils.py", "src/cobalt/helpers.py"],
            ["src/click", "src/cobalt"],
        ],
        tokenReplacements: [
            ["from . import types", "from . import coercers as types", { literal: true }],
            ["from . import formatting", "from . import layout as formatting", { literal: true }],
            ["from . import termui", "from . import console as termui", { literal: true }],
            ["from . import utils", "from . import helpers as utils", { literal: true }],
            ["from click.types", "from cobalt.coercers", { literal: true }],
            ["from .types", "from .coercers", { literal: true }],
            ["from click.core", "from cobalt.pipeline", { literal: true }],
            ["from .core", "from .pipeline", { literal: true }],
            ["from click.decorators", "from cobalt.bindings", { literal: true }],
            ["from .decorators", "from .bindings", { literal: true }],
            ["from click.exceptions", "from cobalt.faults", { literal: true }],
            ["from .exceptions", "from .faults", { literal: true }],
            ["from click.formatting", "from cobalt.layout", { literal: true }],
            ["from .formatting", "from .layout", { literal: true }],
            ["from click.parser", "from cobalt.lexer", { literal: true }],
            ["from .parser", "from .lexer", { literal: true }],
            ["from click.shell_completion", "from cobalt.completions", { literal: true }],
            ["from .shell_completion", "from .completions", { literal: true }],
            ["from click.termui", "from cobalt.console", { literal: true }],
            ["from .termui", "from .console", { literal: true }],
            ["from click.testing", "from cobalt.harness", { literal: true }],
            ["from .testing", "from .harness", { literal: true }],
            ["from click.utils", "from cobalt.helpers", { literal: true }],
            ["from .utils", "from .helpers", { literal: true }],
            ["import click", "import cobalt", { literal: true }],
            ["from click", "from cobalt", { literal: true }],
            ["click.", "cobalt.", { literal: true }],
            ["ParamType", "FieldCodec"],
            ["IntRange", "BoundedWhole"],
            ["FloatRange", "BoundedReal"],
            ["_NumberRangeBase", "_BoundedNumberCodec"],
            ["Choice", "OptionSet"],
            ["convert_type", "resolve_codec"],
        ],
        verifyCmd: ["python3", "-c", "import sys; sys.path.insert(0, 'src'); import cobalt.coercers as c; assert c.BoundedWhole(1, 5).convert('3', None, None) == 3; print('cobalt-cli ok')"],
    },
    "agora-forum": {
        sourceDir: join(SWEBENCH_CLEAN_ROOT, "S6"),
        pathRenames: [
            ["src/posts/queue.js", "src/entries/staging.js"],
            ["src/topics/merge.js", "src/threads/combine.js"],
            ["src/posts", "src/entries"],
            ["src/topics", "src/threads"],
        ],
        tokenReplacements: [
            ["./posts/queue", "./entries/staging", { literal: true }],
            ["../posts/queue", "../entries/staging", { literal: true }],
            ["./posts", "./entries", { literal: true }],
            ["../posts", "../entries", { literal: true }],
            ["./topics/merge", "./threads/combine", { literal: true }],
            ["../topics/merge", "../threads/combine", { literal: true }],
            ["./topics", "./threads", { literal: true }],
            ["../topics", "../threads", { literal: true }],
            ["updateQueuedPostsTopic", "reassignStagedEntriesThread"],
            ["getQueuedPosts", "fetchStagedEntries"],
            ["post-queue", "entry-staging", { literal: true }],
            ["NodeBB", "AgoraForum"],
        ],
        verifyCmd: ["node", "--check", "src/entries/staging.js"],
    },
    "beacon-flags": {
        sourceDir: join(SWEBENCH_CLEAN_ROOT, "S4"),
        pathRenames: [
            ["internal/storage/cache", "internal/store/memo"],
            ["internal/cleanup", "internal/janitor"],
            ["internal/storage", "internal/store"],
        ],
        tokenReplacements: [
            ["internal/storage/cache", "internal/store/memo", { literal: true }],
            ["internal/cleanup", "internal/janitor", { literal: true }],
            ["internal/storage", "internal/store", { literal: true }],
            ["GetEvaluationRollouts", "FetchRuleSegments"],
            ["ShouldRunCleanup", "ShouldSweepExpired"],
            ["flipt-io/flipt", "beacon-org/beacon", { literal: true }],
            ["Flipt", "Beacon"],
        ],
        verifyCmd: null,
    },
    "prism-bundler": {
        sourceDir: join(V2_CLEAN_ROOT, "vite"),
        pathRenames: [
            ["packages/vite/src/node/server/hmr.ts", "packages/prism/src/node/host/live_reload.ts"],
            ["packages/vite/src/node/server/moduleGraph.ts", "packages/prism/src/node/host/dep_registry.ts"],
            ["packages/vite/src/node/server/mixedModuleGraph.ts", "packages/prism/src/node/host/unified_dep_registry.ts"],
            ["packages/vite/src/node/server", "packages/prism/src/node/host"],
            ["packages/vite", "packages/prism"],
        ],
        tokenReplacements: [
            ["./hmr", "./live_reload", { literal: true }],
            ["./moduleGraph", "./dep_registry", { literal: true }],
            ["./mixedModuleGraph", "./unified_dep_registry", { literal: true }],
            ["packages/vite", "packages/prism", { literal: true }],
            ["updateModules", "propagateNodeUpdates"],
            ["propagateUpdate", "cascadePatchInvalidation"],
            ["isSelfAccepting", "acceptsSelfPatch"],
            ["EnvironmentModuleGraph", "RuntimeDepRegistry"],
            ["ModuleGraph", "DepRegistry"],
        ],
        verifyCmd: null,
    },
    "kestrel-nav": {
        sourceDir: join(SWEBENCH_CLEAN_ROOT, "S1"),
        pathRenames: [
            ["qutebrowser/browser/webkit/network/networkreply.py", "kestrelnav/engine/webkit/net/reply_stream.py"],
            ["qutebrowser/browser/webkit/network", "kestrelnav/engine/webkit/net"],
            ["qutebrowser/browser", "kestrelnav/engine"],
            ["qutebrowser", "kestrelnav"],
        ],
        tokenReplacements: [
            ["qutebrowser.browser.webkit.network.networkreply", "kestrelnav.engine.webkit.net.reply_stream", { literal: true }],
            ["qutebrowser.browser.webkit.network", "kestrelnav.engine.webkit.net", { literal: true }],
            ["qutebrowser.browser", "kestrelnav.engine", { literal: true }],
            ["qutebrowser", "kestrelnav", { literal: true }],
            ["FixedDataNetworkReply", "StaticBufferReplyStream"],
            ["ErrorNetworkReply", "StaticFaultReplyStream"],
            ["RedirectNetworkReply", "ForwardingReplyStream"],
        ],
        verifyCmd: ["python3", "-m", "py_compile", "kestrelnav/engine/webkit/net/reply_stream.py"],
    },
    "vault-mail": {
        sourceDir: join(SWEBENCH_CLEAN_ROOT, "S8"),
        pathRenames: [
            ["src/misc/credentials/CredentialsProvider.ts", "src/common/keychain/KeyringFacade.ts"],
            ["src/misc/credentials", "src/common/keychain"],
            ["src/api/worker/facades", "src/core/worker/gateways"],
        ],
        tokenReplacements: [
            ["misc/credentials/CredentialsProvider", "common/keychain/KeyringFacade", { literal: true }],
            ["misc/credentials", "common/keychain", { literal: true }],
            ["api/worker/facades", "core/worker/gateways", { literal: true }],
            ["CredentialsProvider", "KeyringFacade"],
            ["setCredentialsEncryptionMode", "applyKeyringCipherMode"],
            ["setCredentialsEncryptionKey", "installKeyringMasterSecret"],
            ["Tutanota", "VaultMail"],
        ],
        verifyCmd: null,
    },
};

function createFallbackStubRepo(name, spec, destDir) {
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    writeFileSync(
        join(destDir, FALLBACK_STUB_MARKER),
        `${JSON.stringify({ repo: name, fallback: true, reason: "missing_oss_source", expectedSourceDir: spec.sourceDir }, null, 2)}\n`,
        "utf8",
    );
    writeFileSync(
        join(destDir, "README.md"),
        `# ${name} (offline fallback stub)\n\nCached OSS source directory \`${spec.sourceDir}\` was not present on this machine.\n`,
        "utf8",
    );
    initCleanGitRepo(destDir);
    return { repo: name, dir: destDir, totalFiles: 2, rewrittenFiles: 0, fallback: true };
}

export function obfuscateRepo(name, baseDir = DEFAULT_OBFUSCATED_DIR, { sourceDir } = {}) {
    const spec = OBFUSCATION_SPECS[name];
    if (!spec) throw new Error(`Unknown obfuscation spec: ${name}`);
    const resolvedSourceDir = sourceDir ?? spec.sourceDir;
    const destDir = join(baseDir, name);
    if (!existsSync(resolvedSourceDir)) {
        return createFallbackStubRepo(name, { ...spec, sourceDir: resolvedSourceDir }, destDir);
    }
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(baseDir, { recursive: true });
    cpSync(resolvedSourceDir, destDir, {
        recursive: true,
        filter: (src) => {
            const rel = relative(resolvedSourceDir, src).replace(/\\/g, "/");
            if (!rel) return true;
            return !rel.startsWith(".git") && !rel.startsWith("node_modules") && !rel.startsWith("plexer") && !rel.includes("/__pycache__");
        },
    });

    // 1. Apply path renames (specific files first, then parent dirs)
    for (const [fromRel, toRel] of spec.pathRenames) {
        const srcPath = join(destDir, fromRel);
        const dstPath = join(destDir, toRel);
        if (!existsSync(srcPath)) continue;
        mkdirSync(dirname(dstPath), { recursive: true });
        if (existsSync(dstPath) && statSync(srcPath).isDirectory() && statSync(dstPath).isDirectory()) {
            // Merge directory contents cleanly
            for (const f of walkFiles(srcPath)) {
                const sub = relative(srcPath, f);
                const target = join(dstPath, sub);
                mkdirSync(dirname(target), { recursive: true });
                renameSync(f, target);
            }
            rmSync(srcPath, { recursive: true, force: true });
        } else {
            renameSync(srcPath, dstPath);
        }
    }

    // 2. Apply deterministic token/import replacements across text files
    const allFiles = walkFiles(destDir);
    let rewrittenCount = 0;
    for (const f of allFiles) {
        if (!TEXT_EXTS.has(extname(f).toLowerCase())) continue;
        const st = statSync(f, { throwIfNoEntry: false });
        if (!st || st.size > 1_500_000) continue;
        const orig = readFileSync(f, "utf8");
        const next = applyReplacements(orig, spec.tokenReplacements);
        if (next !== orig) {
            writeFileSync(f, next, "utf8");
            rewrittenCount += 1;
        }
    }

    initCleanGitRepo(destDir);

    if (spec.verifyCmd) {
        execFileSync(spec.verifyCmd[0], spec.verifyCmd.slice(1), { cwd: destDir, stdio: "pipe" });
    }
    return { repo: name, dir: destDir, totalFiles: allFiles.length, rewrittenFiles: rewrittenCount };
}

export function buildAllObfuscatedRepos(baseDir = DEFAULT_OBFUSCATED_DIR) {
    const out = [];
    for (const name of Object.keys(OBFUSCATION_SPECS)) {
        out.push(obfuscateRepo(name, baseDir));
    }
    return out;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    const only = process.argv[2];
    const res = only ? [obfuscateRepo(only)] : buildAllObfuscatedRepos();
    console.log("Built & verified obfuscated v3 OSS repos:", res);
}
