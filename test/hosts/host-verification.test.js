import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { packageRootDir } from "../../src/util/claude-paths.js";
import { codexMcpSection, stripTomlSection } from "../../src/hosts/mcp-config.js";
import { MCP_CODE_MODE_LAUNCH as BIN_LAUNCH } from "../../src/util/config-write.js";
import { runGlobalSetup } from "../../src/hosts/setup.js";
import { verifySetup } from "../../src/hosts/verify.js";

function fixture(t) {
    const home = mkdtempSync(join(tmpdir(), "plexer verification "));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const codex = join(home, "custom config");
    const rokitRoot =
        process.env.ROKIT_ROOT || (existsSync(join(homedir(), ".rokit")) ? join(homedir(), ".rokit") : "");
    const env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: codex,
        XDG_CACHE_HOME: join(home, ".cache"),
        PLEXER_NO_DAEMON: "1",
        ...(rokitRoot ? { ROKIT_ROOT: rokitRoot } : {}),
    };
    function run(...args) {
        const result = spawnSync(process.execPath, [join(packageRootDir(), "bin/plexer.js"), ...args], {
            env,
            cwd: home,
            encoding: "utf8",
            timeout: 30000,
        });
        if (result.error) throw result.error;
        return result;
    }
    return { home, codex, run };
}

test("setup checks custom Codex paths without writing or trusting hooks and can repair a missing event", (t) => {
    const { home, codex, run } = fixture(t);
    const setup = ["setup", "--agents", "codex", "--mcp", "--no-bin"];
    const check = () => run(...setup, "--check", "--json");
    const absent = check();
    assert.equal(absent.status, 1);
    assert.ok(JSON.parse(absent.stdout).components.some((c) => c.id === "codex-home" && c.status === "missing"));
    assert.ok(!existsSync(codex));
    mkdirSync(codex);
    const hooks = join(codex, "hooks.json");
    const foreign = { hooks: [{ type: "command", command: "custom" }] };
    writeFileSync(hooks, JSON.stringify({ hooks: { Stop: [foreign] } }));
    assert.equal(run(...setup).status, 0);
    assert.ok(!existsSync(join(home, ".codex")));
    const report = JSON.parse(check().stdout);
    assert.equal(report.ok, true);
    assert.equal(report.activation, "unverified");
    const config = JSON.parse(readFileSync(hooks, "utf8"));
    delete config.hooks.PreToolUse;
    const broken = JSON.stringify(config);
    writeFileSync(hooks, broken);
    const stale = check();
    assert.equal(stale.status, 1);
    assert.ok(JSON.parse(stale.stdout).notes.some((note) => note.includes("plexer setup")));
    assert.equal(readFileSync(hooks, "utf8"), broken);
    assert.equal(run(...setup).status, 0);
    assert.equal(check().status, 0);
    assert.deepEqual(JSON.parse(readFileSync(hooks, "utf8")).hooks.Stop[0], foreign);
    writeFileSync(hooks, "{");
    assert.equal(run(...setup).status, 0);
    assert.equal(readFileSync(hooks, "utf8"), "{");
    assert.equal(check().status, 1);
});

test("Codex repair preserves custom settings and declines disabled or complex launch definitions", () => {
    const custom =
        '[mcp_servers.plexer]\ncommand = "old"\nargs = []\nstartup_timeout_sec = 42\n[mcp_servers.plexer.env]\nMODE = "debug"\n';
    const { next } = codexMcpSection(custom, BIN_LAUNCH);
    assert.match(next, /command = "plexer"/);
    assert.ok(next.endsWith(custom.slice(custom.indexOf("startup_timeout_sec"))));
    assert.equal(codexMcpSection(next, BIN_LAUNCH).status, "configured");
    for (const extra of ["enabled = false", 'args = [\n  "mcp",\n]', 'url = "https://example.org"']) {
        assert.equal(codexMcpSection("[mcp_servers.plexer]\n" + extra, BIN_LAUNCH).next, undefined);
    }
});

test("Codex setup and removal leave ambiguous TOML declarations and embedded headers intact", () => {
    for (const input of [
        '[mcp_servers]\nplexer = { command = "old", enabled = false }',
        '["mcp_servers"] # custom\n"plexer".command = "old"',
        'mcp_servers = { plexer = { command = "old" } }',
        'mcp_servers."plexer".command = "old"',
        '["mcp_servers".plexer]\ncommand = "old"',
        '[mcp_servers.plexer]\n"command" = "old"',
        "[mcp_servers.plexer]\n'args' = []",
        '[mcp_servers.plexer]\n"enabled" = false',
        "[mcp_servers.plexer]\nenabled = false",
        '[mcp_servers.plexer]\nargs = [\n  "mcp",\n]',
        '[mcp_servers.plexer]\nargs = [ # ]\n  "mcp",\n]',
        'other = [\n ["nested"],\n]\nmcp_servers.plexer.enabled = false',
        'instructions = """\n[mcp_servers.plexer]\ncommand = "old"\n"""',
        "instructions = '''\n[mcp_servers.plexer]\ncommand = 'old'\n'''",
    ]) {
        const result = codexMcpSection(input, BIN_LAUNCH);
        assert.equal(result.next, undefined, input);
        assert.ok(["custom", "disabled"].includes(result.status), input);
        assert.deepEqual(stripTomlSection(input), { rest: input, found: false }, input);
    }
});

test("Codex setup preserves unrelated nested lists, Windows project paths and trust decisions", () => {
    const config = 'other = [\n ["nested", "# ]"],\n]\n[projects."C:\\\\users\\\\dev"]\ntrust_level = "untrusted"\n';
    const { next } = codexMcpSection(config, BIN_LAUNCH);
    assert.ok(next.startsWith(config));
    assert.equal(codexMcpSection(next, BIN_LAUNCH).status, "configured");
    assert.ok(stripTomlSection(next).rest.startsWith(config));
});

test("Antigravity verification catches edited Windows manifests and preserves disabled MCP entries", (t) => {
    const { home } = fixture(t);
    const opts = { home, agents: ["antigravity"], platform: "win32", mcp: true };
    runGlobalSetup(opts);
    const report = verifySetup(opts);
    assert.equal(report.ok, true);
    assert.match(report.notes.join(" "), /terminal sandbox/);
    const native = verifySetup({ ...opts, platform: "linux" });
    assert.ok(native.notes.some((note) => note.includes("read-only") && note.includes(process.execPath)));
    const [plugin, mcp] = report.components;
    const disabled = JSON.stringify({ mcpServers: { plexer: { disabled: true } } });
    writeFileSync(mcp.path, disabled);
    writeFileSync(join(plugin.path, "hooks.json"), "{}");
    runGlobalSetup(opts);
    assert.equal(readFileSync(mcp.path, "utf8"), disabled);
    assert.deepEqual(
        verifySetup(opts).components.map((c) => c.status),
        ["stale", "disabled"],
    );
});
