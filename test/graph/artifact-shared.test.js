import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { compareUtf16 } from "../../src/util/paths.js";
import {
    detectDocsSites,
    detectSelfRepoSlugs,
    dirnameRel,
    emitResolvedManifestPath,
    emitShellCommandPaths,
    extractLocalPathsFromShellLine,
    findDocsSiteForConfig,
    findDocsSiteForPath,
    findValueLine,
    hasExternalSchemeOrPlaceholder,
    isEphemeralOrGitignoredPath,
    lookupPackageJsonScripts,
    makeArtifactNode,
    normalizeRepoRelPath,
    readSmallText,
    readSmallTextStatus,
    recordLink,
    resolveDiskOrCodeTarget,
    resolveFileOrDirWithCommonExts,
    resolveUniqueSymbol,
    stripQuotes,
    stripShellComment,
    tryResolveWithSuffixes,
    unquoteMatching,
    unwrapSelfRepoRawOrBlobUrl,
    validateLineRangeOnFile,
} from "../../src/graph/artifact-shared.js";

function makeTempRepo(t, files = {}) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-artifact-shared-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const [rel, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), content, "utf8");
    }
    return dir;
}

/** Minimal in-memory stand-in for the artifact-link builder state. */
function makeState({
    files = [],
    dirs = [],
    code = [],
    artifacts = [],
    lineCounts = {},
    absRoot = null,
    ignored = [],
} = {}) {
    const edges = [];
    const assets = [];
    return {
        absRoot,
        adapters: {},
        repoFileSet: new Set(files),
        repoDirSet: new Set(dirs),
        topLevelDirs: new Set(dirs.filter((d) => !d.includes("/"))),
        codeNodeById: new Map(code.map((id) => [id, { id }])),
        artifactNodeById: new Map(artifacts.map((id) => [id, { id }])),
        uniqueExportedSymbolByName: new Map(),
        uniqueSymbolByName: new Map(),
        gitignore: { isIgnored: (rel) => ignored.includes(rel) },
        diskStatKind: () => null,
        ensureAssetNode: (rel) => assets.push(rel),
        fileLineCount: (rel) => lineCounts[rel] ?? null,
        recordEdge: (source, target, relation, confidence, line, extra) =>
            edges.push({ source, target, relation, confidence, line, ...extra }),
        edges,
        assets,
    };
}

describe("artifact-shared: string and path helpers", () => {
    it("quote helpers, UTF-16 compare, and dirnameRel", () => {
        assert.equal(stripQuotes(`"a.txt"`), "a.txt");
        assert.equal(stripQuotes(`'a.txt`), "a.txt", "stripQuotes trims unbalanced quotes too");
        assert.equal(unquoteMatching(`"a.txt"`), "a.txt");
        assert.equal(unquoteMatching(`"a.txt'`), `"a.txt'`, "unquoteMatching only strips a matching pair");
        assert.deepEqual(["b", "B", "a", "_"].sort(compareUtf16), ["B", "_", "a", "b"]);
        assert.equal(compareUtf16("x", "x"), 0);
        assert.equal(dirnameRel("top.md"), "");
        assert.equal(dirnameRel("docs/guide/intro.md"), "docs/guide");
    });

    it("normalizeRepoRelPath joins, normalizes, and rejects escapes or control characters", () => {
        assert.equal(normalizeRepoRelPath("docs", "./img/a.png"), "docs/img/a.png");
        assert.equal(normalizeRepoRelPath("docs/guide", "../img/a.png"), "docs/img/a.png");
        assert.equal(
            normalizeRepoRelPath("docs", "/assets/logo.svg"),
            "assets/logo.svg",
            "leading slash is repo-rooted",
        );
        assert.equal(normalizeRepoRelPath("docs", "src/a.js", true), "src/a.js", "repoRelative ignores baseDir");
        assert.equal(normalizeRepoRelPath("", "dir\\sub\\file.txt"), "dir/sub/file.txt");
        assert.equal(normalizeRepoRelPath("docs", "../../etc/passwd"), null);
        assert.equal(normalizeRepoRelPath("", ".."), null);
        assert.equal(normalizeRepoRelPath("", "."), null);
        assert.equal(normalizeRepoRelPath("", "a\u0000b"), null);
        assert.equal(normalizeRepoRelPath("", 42), null);
    });

    it("hasExternalSchemeOrPlaceholder flags URLs, anchors, templates, globs, and home paths", () => {
        for (const raw of [
            "https://x.dev/a",
            "mailto:me@x.dev",
            "#anchor",
            "//cdn/x.js",
            "~/x",
            "${ROOT}/a",
            "src/*.js",
            "<path>",
            "a...b",
            "",
            null,
            "a\nb",
        ]) {
            assert.equal(hasExternalSchemeOrPlaceholder(raw), true, `${JSON.stringify(raw)} is not a local path`);
        }
        for (const raw of ["src/a.js", "./docs/intro.md", "../x/y.txt"])
            assert.equal(hasExternalSchemeOrPlaceholder(raw), false, raw);
        assert.equal(hasExternalSchemeOrPlaceholder("pages/[slug].tsx"), true);
        assert.equal(hasExternalSchemeOrPlaceholder("pages/[slug].tsx", { allowBrackets: true }), false);
    });

    it("findValueLine prefers quoted matches, then word-boundary matches, wrapping from startLine", () => {
        const lines = ['name = "demo"', "entry: scripts/build.sh", 'main: "src/index.js"', "  - src/index.js.map"];
        assert.equal(findValueLine(lines, "src/index.js"), 3);
        assert.equal(findValueLine(lines, "scripts/build.sh"), 2);
        assert.equal(findValueLine(lines, "demo", 2), 1, "search wraps past the end back to the top");
        assert.equal(findValueLine(lines, "missing"), 1);
        assert.equal(findValueLine([], "x"), 1);
    });

    it("stripShellComment removes trailing comments outside quotes only", () => {
        assert.equal(stripShellComment("node build.js # compile"), "node build.js ");
        assert.equal(stripShellComment('echo "a # b" # c'), 'echo "a # b" ');
        assert.equal(stripShellComment("echo 'x#y'"), "echo 'x#y'");
        assert.equal(stripShellComment("curl x.dev/#frag"), "curl x.dev/#frag", "# inside a word is not a comment");
        assert.equal(stripShellComment("echo \\# literal"), "echo \\# literal");
    });
});

describe("artifact-shared: target resolution", () => {
    const state = () =>
        makeState({
            files: ["src/app.js", "docs/intro.md", "assets/logo.svg", "lib/util/index.ts"],
            dirs: ["src", "docs", "assets", "lib", "lib/util"],
            code: ["src/app.js"],
            artifacts: ["docs/intro.md"],
            lineCounts: { "assets/logo.svg": 10 },
        });

    it("resolveDiskOrCodeTarget classifies code, artifact, asset, and dir targets", () => {
        const s = state();
        assert.deepEqual(resolveDiskOrCodeTarget(s, "src/app.js"), { target: "src/app.js", kind: "code" });
        assert.deepEqual(resolveDiskOrCodeTarget(s, "docs/intro.md"), { target: "docs/intro.md", kind: "artifact" });
        assert.deepEqual(resolveDiskOrCodeTarget(s, "assets/logo.svg"), { target: "assets/logo.svg", kind: "asset" });
        assert.deepEqual(s.assets, ["assets/logo.svg"], "plain files become asset nodes");
        assert.deepEqual(resolveDiskOrCodeTarget(s, "lib"), { target: "lib", kind: "dir" });
        assert.equal(resolveDiskOrCodeTarget(s, "nope.txt"), null);
        assert.equal(resolveDiskOrCodeTarget(s, ""), null);
    });

    it("tryResolveWithSuffixes and resolveFileOrDirWithCommonExts try common extensions and index files", () => {
        const s = state();
        assert.equal(tryResolveWithSuffixes(s, "src/app", [".ts", ".js"])?.target, "src/app.js");
        assert.equal(tryResolveWithSuffixes(s, "lib/util", ["/index.ts"])?.kind, "dir", "directory wins when allowDir");
        assert.equal(
            tryResolveWithSuffixes(s, "lib/util", ["/index.ts"], false)?.target,
            "lib/util/index.ts",
            "file preferred when dirs disallowed",
        );
        assert.equal(
            tryResolveWithSuffixes(s, "src/app.mjs", [".js"]),
            null,
            "names with an extension are not re-suffixed",
        );
        assert.equal(resolveFileOrDirWithCommonExts(s, "src/app"), null, "no extension probing unless requested");
        assert.equal(resolveFileOrDirWithCommonExts(s, "src/app", true)?.target, "src/app.js");
    });

    it("validateLineRangeOnFile rejects line anchors beyond the file length", () => {
        const s = state();
        assert.deepEqual(validateLineRangeOnFile(s, "assets/logo.svg", 3, 8), { valid: true });
        assert.deepEqual(validateLineRangeOnFile(s, "assets/logo.svg", 11), {
            valid: false,
            reason: "line_out_of_range",
        });
        assert.deepEqual(validateLineRangeOnFile(s, "assets/logo.svg", 2, 99), {
            valid: false,
            reason: "line_out_of_range",
        });
        assert.deepEqual(
            validateLineRangeOnFile(s, "unknown.txt", 500),
            { valid: true },
            "unknown length cannot be judged",
        );
        assert.deepEqual(validateLineRangeOnFile(s, "assets/logo.svg", 0), { valid: true });
    });

    it("isEphemeralOrGitignoredPath honors build-output extensions, explicit outputs, and .gitignore", () => {
        const s = makeState({ ignored: ["dist/bundle.js"] });
        assert.equal(isEphemeralOrGitignoredPath(s, "out/game.rbxl"), true);
        assert.equal(isEphemeralOrGitignoredPath(s, "logs/run.log"), true);
        assert.equal(isEphemeralOrGitignoredPath(s, "dist/bundle.js"), true);
        assert.equal(isEphemeralOrGitignoredPath(s, "gen/out.json", new Set(["gen/out.json"])), true);
        assert.equal(isEphemeralOrGitignoredPath(s, "src/app.js"), false);
        assert.equal(isEphemeralOrGitignoredPath(s, ""), true);
    });

    it("resolveUniqueSymbol prefers exported symbols", () => {
        const s = makeState();
        s.uniqueSymbolByName.set("parse", "src/a.js#parse");
        assert.equal(resolveUniqueSymbol(s, "parse"), "src/a.js#parse");
        s.uniqueExportedSymbolByName.set("parse", "src/b.js#parse");
        assert.equal(resolveUniqueSymbol(s, "parse"), "src/b.js#parse");
        assert.equal(resolveUniqueSymbol(s, "missing"), null);
    });
});

describe("artifact-shared: edge emission", () => {
    it("recordLink marks broken links with a reason", () => {
        const s = makeState();
        recordLink(s, "a.md", "b.md", "doc_link", "extracted", 3, "./b.md", "markdown_link");
        recordLink(s, "a.md", "c.md", "doc_link", "extracted", 4, "./c.md", "markdown_link", "missing_target");
        assert.deepEqual(s.edges, [
            {
                source: "a.md",
                target: "b.md",
                relation: "doc_link",
                confidence: "extracted",
                line: 3,
                rawRef: "./b.md",
                refKind: "markdown_link",
                broken: false,
            },
            {
                source: "a.md",
                target: "c.md",
                relation: "doc_link",
                confidence: "extracted",
                line: 4,
                rawRef: "./c.md",
                refKind: "markdown_link",
                broken: true,
                reason: "missing_target",
            },
        ]);
    });

    it("emitResolvedManifestPath links resolved targets, flags missing ones, and skips external/self refs", () => {
        const s = makeState({
            files: ["scripts/build.sh", "assets/icon.png", "src/main.js"],
            dirs: ["scripts", "assets", "src"],
            code: ["src/main.js"],
        });
        assert.equal(
            emitResolvedManifestPath(s, "package.json", "", "./scripts/build.sh", "manifest_path", 4)?.target,
            "scripts/build.sh",
        );
        assert.equal(
            emitResolvedManifestPath(s, "package.json", "", "src/main", "manifest_path", 5, { tryExts: true })?.target,
            "src/main.js",
        );
        assert.equal(
            emitResolvedManifestPath(s, "manifest.json", "", "assets/icon.png", "icon", 6, { assetIfStatic: true })
                ?.target,
            "assets/icon.png",
        );
        assert.equal(emitResolvedManifestPath(s, "package.json", "", "scripts/missing.sh", "manifest_path", 7), null);
        assert.equal(
            emitResolvedManifestPath(s, "package.json", "", "scripts/optional.sh", "manifest_path", 8, {
                optional: true,
            }),
            null,
        );
        assert.equal(emitResolvedManifestPath(s, "package.json", "", "https://x.dev/a.js", "manifest_path", 9), null);
        assert.equal(emitResolvedManifestPath(s, "package.json", "", "/abs/elsewhere.js", "manifest_path", 9), null);
        assert.equal(
            emitResolvedManifestPath(s, "package.json", "", "package.json", "manifest_path", 9),
            null,
            "self reference",
        );
        assert.equal(emitResolvedManifestPath(s, "package.json", "", "debug.log", "manifest_path", 10), null);
        assert.deepEqual(
            s.edges.map((e) => [e.target, e.relation, e.broken, e.line]),
            [
                ["scripts/build.sh", "manifest_link", false, 4],
                ["src/main.js", "manifest_link", false, 5],
                ["assets/icon.png", "asset_link", false, 6],
                ["scripts/missing.sh", "manifest_link", true, 7],
            ],
            "optional, external, absolute, self, and ephemeral refs emit nothing",
        );
        assert.equal(s.edges[3].reason, "missing_target");
    });

    it("emitResolvedManifestPath falls back from a nested baseDir to repo-relative paths", () => {
        const s = makeState({ files: ["tools/gen.js"], dirs: ["tools"] });
        assert.equal(
            emitResolvedManifestPath(s, "packages/web/package.json", "packages/web", "tools/gen.js", "manifest_path", 1)
                ?.target,
            "tools/gen.js",
        );
    });

    it("makeArtifactNode builds text and binary nodes with spans and stable hashes", () => {
        const text = makeArtifactNode("docs/a.md", "doc", "# A\n\nbody\n");
        assert.equal(text.span, "L1-L4");
        assert.equal(text.lineCount, 4);
        assert.equal(text.name, "a.md");
        assert.equal(text.artifact, true);
        assert.equal(text.body_hash, makeArtifactNode("docs/a.md", "doc", "# A\n\nbody\n").body_hash);
        assert.notEqual(text.body_hash, makeArtifactNode("docs/a.md", "doc", "# B\n").body_hash);
        const empty = makeArtifactNode("docs/empty.md", "doc", "");
        assert.equal(empty.span, "L1-L1");
        assert.equal(empty.lineCount, 0);
        const bin = makeArtifactNode("assets/logo.png", "asset", null, { size: 2048, hash: "h1" });
        assert.equal(bin.chars, 2048);
        assert.equal(bin.body_hash, "h1");
        assert.equal("lineCount" in bin, false);
    });
});

describe("artifact-shared: shell command path extraction", () => {
    const shellState = () =>
        makeState({
            files: ["scripts/build.sh", "scripts/release.mjs", "src/index.js", "config/app.json", "tools/gen.py"],
            dirs: ["scripts", "src", "config", "tools"],
            code: ["src/index.js"],
        });
    const raws = (cmd, s = shellState(), baseDir = "", opts = {}) =>
        extractLocalPathsFromShellLine(cmd, s, baseDir, opts).map((r) => r.raw ?? `pkg:${r.pkgScript}`);

    it("extracts runner scripts, explicit commands, and redirect targets", () => {
        assert.deepEqual(raws("node scripts/release.mjs --tag v1"), ["scripts/release.mjs"]);
        assert.deepEqual(raws("./scripts/build.sh && python3 tools/gen.py > config/app.json"), [
            "./scripts/build.sh",
            "config/app.json",
            "tools/gen.py",
        ]);
        assert.deepEqual(raws("node --import ./scripts/release.mjs src/index.js"), [
            "./scripts/release.mjs",
            "src/index.js",
        ]);
        assert.deepEqual(
            raws("node --import tsx src/index.js"),
            ["src/index.js"],
            "bare preload specifiers resolve through node, not the repo",
        );
        assert.deepEqual(raws("node -e 'require(\"./x.js\")'"), [], "inline eval has no script argument");
    });

    it("follows package-manager scripts, command substitutions, and ignores comments", () => {
        assert.deepEqual(raws("npm run build"), ["pkg:build"]);
        assert.deepEqual(raws("npm test"), ["pkg:test"]);
        assert.deepEqual(raws("echo $(node scripts/release.mjs)"), ["scripts/release.mjs"]);
        assert.deepEqual(raws("ls # node scripts/release.mjs"), []);
    });

    it("classifies writes, skips URLs/absolute paths, and records ephemeral outputs", () => {
        const s = shellState();
        const items = extractLocalPathsFromShellLine("cp config/app.json dist/ ; git add src/index.js", s, "");
        assert.deepEqual(
            items.map((i) => [i.raw, i.refKind]),
            [
                ["config/app.json", "write"],
                ["src/index.js", "write"],
            ],
        );
        assert.deepEqual(raws("curl -o out.bin https://x.dev/file && node /usr/lib/tool.js"), []);
        const ephemeral = new Set();
        extractLocalPathsFromShellLine("curl -o build/out.json https://x.dev", s, "", { ephemeralPaths: ephemeral });
        assert.equal(ephemeral.has("build/out.json"), true);
        assert.deepEqual(extractLocalPathsFromShellLine("", s), []);
        assert.deepEqual(extractLocalPathsFromShellLine(null, s), []);
    });

    it("lookupPackageJsonScripts caches parsed scripts per base dir and tolerates invalid JSON", (t) => {
        const root = makeTempRepo(t, {
            "package.json": JSON.stringify({ scripts: { build: "node scripts/release.mjs" } }),
            "packages/bad/package.json": "{ not json",
        });
        const s = makeState({ absRoot: root });
        const info = lookupPackageJsonScripts(s, "");
        assert.deepEqual(info, { pkgRel: "package.json", scripts: { build: "node scripts/release.mjs" } });
        assert.equal(lookupPackageJsonScripts(s, ""), info, "cached");
        assert.equal(lookupPackageJsonScripts(s, "packages/bad"), null);
        assert.equal(lookupPackageJsonScripts(s, "packages/missing"), null);
    });

    it("emitShellCommandPaths links scripts and follows package scripts transitively", (t) => {
        const root = makeTempRepo(t, {
            "package.json": JSON.stringify({ scripts: { build: "node scripts/release.mjs" } }),
        });
        const s = makeState({
            absRoot: root,
            files: ["package.json", "scripts/release.mjs", "scripts/build.sh"],
            dirs: ["scripts"],
        });
        emitShellCommandPaths(
            s,
            ".github/workflows/ci.yml",
            "",
            "npm run build && ./scripts/build.sh && ./scripts/gone.sh",
            12,
            {
                relation: "workflow_link",
                refKind: "workflow_run",
                transitivePkgScripts: true,
            },
        );
        assert.deepEqual(
            s.edges.map((e) => [e.target, e.relation, e.refKind, e.broken]),
            [
                ["package.json", "workflow_link", "workflow_run", false],
                ["scripts/release.mjs", "workflow_link", "workflow_run", false],
                ["scripts/build.sh", "workflow_link", "workflow_run", false],
                ["scripts/gone.sh", "workflow_link", "workflow_run", true],
            ],
        );
        assert.ok(s.edges.every((e) => e.source === ".github/workflows/ci.yml" && e.line === 12));
    });
});

describe("artifact-shared: repo metadata detection", () => {
    it("readSmallTextStatus reports enoent, not_file, and too_large", (t) => {
        const root = makeTempRepo(t, { "a.txt": "hello", "big.txt": "x".repeat(64) });
        assert.deepEqual(readSmallTextStatus(join(root, "a.txt")), { ok: true, content: "hello" });
        assert.equal(readSmallTextStatus(join(root, "missing.txt")).reason, "enoent");
        assert.equal(readSmallTextStatus(root).reason, "not_file");
        assert.deepEqual(readSmallTextStatus(join(root, "big.txt"), 10), { ok: false, reason: "too_large", size: 64 });
        assert.equal(readSmallText(join(root, "big.txt"), 10), null);
        assert.equal(readSmallText(join(root, "a.txt")), "hello");
    });

    it("detectDocsSites finds mkdocs/mdBook/vitepress roots sorted longest first", (t) => {
        const root = makeTempRepo(t, {
            "mkdocs.yml": "site_name: Demo\ndocs_dir: handbook\nsite_url: https://demo.dev/\n",
            "handbook/index.md": "# Handbook\n",
            "book.toml": '[book]\nsrc = "guide/src"\n',
            "guide/src/SUMMARY.md": "# Summary\n",
            "docs/.vitepress/config.mts": "export default {}\n",
        });
        const sites = detectDocsSites(root, {});
        assert.deepEqual(
            sites.map((s) => s.rootDir),
            ["guide/src", "handbook", "docs"],
        );
        const handbook = sites.find((s) => s.rootDir === "handbook");
        assert.deepEqual(handbook.siteUrls, ["https://demo.dev"]);
        assert.deepEqual(handbook.configRels, ["mkdocs.yml"]);
        assert.equal(findDocsSiteForPath(sites, "handbook/getting-started.md"), handbook);
        assert.equal(findDocsSiteForPath(sites, "./guide/src/ch1.md")?.rootDir, "guide/src");
        assert.equal(findDocsSiteForPath(sites, "src/app.js"), null);
        assert.equal(findDocsSiteForConfig(sites, "book.toml")?.rootDir, "guide/src");
        assert.equal(findDocsSiteForConfig(sites, "unknown.toml"), sites[0]);
        assert.equal(findDocsSiteForConfig([], "x"), null);
        assert.equal(findDocsSiteForPath(null, "x"), null);
    });

    it("detectDocsSites rejects docs dirs that escape the repo root", (t) => {
        const root = makeTempRepo(t, { "mkdocs.yml": "docs_dir: ../outside\n" });
        assert.deepEqual(
            detectDocsSites(root, {}).map((s) => s.rootDir),
            [],
        );
    });

    it("detectSelfRepoSlugs reads package.json, git config, and Cargo.toml; unwrapSelfRepoRawOrBlobUrl maps self URLs to files", (t) => {
        const root = makeTempRepo(t, {
            "package.json": JSON.stringify({ repository: { url: "git+https://github.com/Acme/Widget.git" } }),
            ".git/config": '[remote "origin"]\n\turl = git@gitlab.com:acme/mirror.git\n',
            ".git/HEAD": "ref: refs/heads/main\n",
            "Cargo.toml": '[package]\nrepository = "https://codeberg.org/acme/crate"\n',
        });
        const slugs = detectSelfRepoSlugs(root, {});
        assert.deepEqual([...slugs].sort(), ["acme/crate", "acme/mirror", "acme/widget"]);

        assert.equal(
            unwrapSelfRepoRawOrBlobUrl("https://github.com/acme/widget/blob/main/docs/intro.md", slugs),
            "docs/intro.md",
        );
        assert.equal(
            unwrapSelfRepoRawOrBlobUrl("https://raw.githubusercontent.com/acme/widget/main/src/a.js", slugs),
            "src/a.js",
        );
        assert.equal(
            unwrapSelfRepoRawOrBlobUrl("https://gitlab.com/acme/mirror/-/raw/main/README.md", slugs),
            "README.md",
        );
        // Branch names containing slashes resolve against the known file set
        assert.equal(
            unwrapSelfRepoRawOrBlobUrl(
                "https://github.com/acme/widget/blob/feature/x/docs/intro.md",
                slugs,
                new Set(["docs/intro.md"]),
            ),
            "docs/intro.md",
        );
        assert.equal(
            unwrapSelfRepoRawOrBlobUrl("https://github.com/other/repo/blob/main/a.md", slugs),
            null,
            "foreign repo",
        );
        assert.equal(
            unwrapSelfRepoRawOrBlobUrl("https://github.com/acme/widget/blob/main", slugs),
            null,
            "no path after branch",
        );
        assert.equal(unwrapSelfRepoRawOrBlobUrl("https://github.com/acme/widget/blob/main/a.md", new Set()), null);
    });

    it("detectSelfRepoSlugs tolerates malformed package.json", (t) => {
        const root = makeTempRepo(t, { "package.json": "{ broken" });
        assert.equal(detectSelfRepoSlugs(root, {}).size, 0);
    });
});
