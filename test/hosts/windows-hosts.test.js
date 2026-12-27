import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runRetract } from "../../src/hosts/retract.js";
import { globalSetupTargets, runGlobalSetup } from "../../src/hosts/setup.js";
import { packageRootDir } from "../../src/util/claude-paths.js";
import { projectDirExpression } from "../../src/util/config-write.js";
import { detectTestRunner } from "../../src/test-runner/impact-test.js";
import { detectRepoLspTargets, nodePackageEntry } from "../../src/lsp/registry.js";

function fixture(t) {
    const home = mkdtempSync(join(tmpdir(), "plexer Windows home "));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const repo = join(home, "repo");
    mkdirSync(repo);
    const opts = { home, platform: "win32", agents: ["agents", "claude", "gemini", "antigravity"], shim: true };
    return { opts, home, repo, plugin: join(home, ".gemini", "config", "plugins", "plexer") };
}

test("Windows setup uses npm commands, links package directories and runs Antigravity hooks with Node", (t) => {
    const { opts, home, repo, plugin } = fixture(t);
    const pkg = packageRootDir();
    const targets = globalSetupTargets(opts);
    assert.ok(!targets.some((item) => item.kind === "bin"));
    const first = runGlobalSetup(opts);
    assert.deepEqual(first.bin, []);
    assert.equal(first.shim, undefined);
    assert.equal(existsSync(join(home, ".local", "bin", "plexer")), false);
    assert.equal(first.skills.length, 4);
    assert.deepEqual(
        first.skills.map((item) => item.path),
        targets.filter((item) => item.kind === "skill").map((item) => item.path),
    );
    for (const item of first.skills)
        assert.equal(
            realpathSync(item.path),
            realpathSync(item.id === "claude-health-skill" ? join(pkg, "skills", "plexer-health") : pkg),
        );
    for (const file of ["bin/plexer-hook-client.cjs", "src/util/ipc.cjs", "rules/AGENTS.md", "assets/logo.svg"]) {
        assert.equal(realpathSync(join(plugin, file)), realpathSync(join(pkg, file)));
    }
    for (const file of ["SKILL.md", "package.json", "plugin.json"]) {
        assert.equal(readFileSync(join(plugin, file), "utf8"), readFileSync(join(pkg, file), "utf8"));
    }
    const events = JSON.parse(readFileSync(join(plugin, "hooks.json"), "utf8")).plexer;
    const commands = Object.values(events)
        .flat()
        .flatMap((item) => item.hooks ?? [item]);
    assert.equal(commands.length, 5);
    for (const item of commands) assert.match(item.command, /^node \.\/bin\/plexer-hook-client\.cjs agy-/);
    const second = runGlobalSetup(opts);
    assert.ok(second.skills.every((item) => item.action === "unchanged"));
    assert.equal(second.hooks.find((item) => item.id === "antigravity-plugin").action, "unchanged");
    runRetract(repo, { home, cache: false });
    assert.equal(existsSync(plugin), false);
    assert.ok(existsSync(join(pkg, "bin", "plexer-hook-client.cjs")));
});

test("Windows plugin refresh keeps the previous installation until the new manifests are ready", (t) => {
    const { opts, home, plugin } = fixture(t);
    const pkgRoot = join(home, "new package");
    const install = (root) => runGlobalSetup({ ...opts, agents: ["antigravity"], pkgRoot: root });
    install(packageRootDir());
    const manifest = join(plugin, "plugin.json");
    const previous = readFileSync(manifest, "utf8");
    mkdirSync(join(pkgRoot, "bin"), { recursive: true });
    const next = JSON.stringify({ ...JSON.parse(previous), version: "5.0.0" });
    writeFileSync(join(pkgRoot, "plugin.json"), next);
    assert.throws(() => install(pkgRoot), { code: "ENOENT" });
    assert.equal(readFileSync(manifest, "utf8"), previous);
    for (const file of ["package.json", "SKILL.md", "hooks.json"]) {
        writeFileSync(join(pkgRoot, file), readFileSync(join(packageRootDir(), file)));
    }
    assert.equal(install(pkgRoot).hooks.find((item) => item.id === "antigravity-plugin").action, "updated");
    assert.equal(readFileSync(manifest, "utf8"), next);
    assert.equal(realpathSync(join(plugin, "bin")), realpathSync(join(pkgRoot, "bin")));
});

test("setup and retract preserve local plugin edits, unrelated files and custom skill directories", (t) => {
    const { home, opts, plugin, repo } = fixture(t);
    const custom = [
        join(home, ".agents", "skills", "plexer"),
        join(home, ".gemini", "skills", "plexer", "SKILL.md"),
        join(home, ".gemini", "antigravity", "skills", "plexer", "notes.txt"),
    ];
    for (const path of custom) {
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, "local");
    }
    runGlobalSetup(opts);
    custom.push(join(plugin, "hooks.json"));
    writeFileSync(custom.at(-1), "local");
    const next = runGlobalSetup(opts);
    assert.equal(next.hooks.find((item) => item.id === "antigravity-plugin").action, "skipped-unmanaged");
    runRetract(repo, { home, cache: false });
    for (const path of custom) assert.equal(readFileSync(path, "utf8"), "local");
});

test("TypeScript diagnostics resolve local npm entries only inside the package", (t) => {
    const { repo } = fixture(t);
    const modules = join(repo, "node_modules");
    const pkg = join(modules, "typescript");
    const entry = join(pkg, "bin", "tsc");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    mkdirSync(join(modules, ".bin"), { recursive: true });
    writeFileSync(join(repo, "tsconfig.json"), "{}");
    writeFileSync(join(modules, ".bin", "tsc.cmd"), "");
    writeFileSync(entry, "");
    const declare = (tsc) => writeFileSync(join(pkg, "package.json"), JSON.stringify({ bin: { tsc } }));
    declare("../../tsconfig.json");
    assert.equal(nodePackageEntry(modules, "typescript", "tsc"), null);
    declare("./bin/tsc");
    assert.equal(nodePackageEntry(modules, "typescript", "tsc"), entry);
    if (process.platform === "win32") {
        const [target] = detectRepoLspTargets(repo, { allowLocalBin: true });
        assert.equal(target.cliCmd.bin, process.execPath);
        assert.equal(target.cliCmd.args[0], entry);
        assert.equal(target.cliCmd.command, "tsc");
    }
});

test("impact tests select native launchers for scripts and local test dependencies", (t) => {
    const { repo } = fixture(t);
    const windows = process.platform === "win32";
    const manifest = join(repo, "package.json");
    writeFileSync(manifest, JSON.stringify({ scripts: { test: "npm run unit" } }));
    const npm = detectTestRunner(repo);
    assert.equal(npm.cmd, windows ? process.execPath : "npm");
    assert.equal(npm.baseArgs.at(-1), "test");
    for (const [name, file] of [
        ["jest", "bin/jest.js"],
        ["vitest", "vitest.mjs"],
    ]) {
        const entry = join(repo, "node_modules", name, file);
        const bin = join(repo, "node_modules", ".bin", name);
        mkdirSync(join(entry, ".."), { recursive: true });
        mkdirSync(join(bin, ".."), { recursive: true });
        writeFileSync(entry, "");
        writeFileSync(bin, "");
        writeFileSync(join(repo, "node_modules", name, "package.json"), JSON.stringify({ bin: { [name]: file } }));
        for (const pkg of [{ scripts: { test: name } }, { devDependencies: { [name]: "*" } }]) {
            writeFileSync(manifest, JSON.stringify(pkg));
            const runner = detectTestRunner(repo);
            assert.equal(runner.cmd, windows ? process.execPath : bin);
            assert.deepEqual(runner.baseArgs, [...(windows ? [entry] : []), ...(name === "vitest" ? ["run"] : [])]);
        }
    }
});

test("Windows Codex and Antigravity launch the installed MCP entry without a command shell", (t) => {
    const { opts, home } = fixture(t);
    mkdirSync(join(home, ".codex"));
    runGlobalSetup({ ...opts, agents: ["agents", "antigravity"], skills: false, hooks: false, mcp: true });
    const launch = JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8")).mcpServers
        .plexer;
    assert.deepEqual(launch, {
        command: "node",
        args: [join(packageRootDir(), "bin", "plexer.js"), "mcp", "--code-mode"],
    });
    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    assert.match(toml, /command = "node"/);
    assert.deepEqual(JSON.parse(toml.match(/^args = (.+)$/m)[1]), launch.args);
});

test("portable hook paths avoid shell substitutions on Windows", () => {
    for (const host of ["CLAUDE", "GEMINI", "CURSOR"]) {
        assert.equal(projectDirExpression(host, "win32"), ".");
        assert.equal(projectDirExpression(host, "linux"), "${" + host + "_PROJECT_DIR:-.}");
    }
});
