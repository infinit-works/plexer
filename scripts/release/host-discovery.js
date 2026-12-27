import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";

function list(ctx, cli, ...args) {
    const options = { cwd: ctx.repo, env: ctx.env, timeout: 15000, encoding: "utf8", stdio: "pipe" };
    try {
        return execFileSync(cli, args, options);
    } catch (err) {
        if (process.platform !== "win32" || err.code !== "ENOENT") throw err;
        // Windows npm launchers can be .cmd files. Only fixed listing commands reach this shell.
        return execFileSync("cmd.exe", ["/d", "/c", cli, ...args], options);
    }
}

function unique(items) {
    const matches = items.filter((item) => item.name === "plexer");
    assert.equal(matches.length, 1, "expected exactly one Plexer entry");
    return matches[0];
}

function checkCodex(ctx, read, command, args) {
    const server = unique(JSON.parse(read(ctx, "codex", "mcp", "list", "--json")));
    assert.equal(server.enabled, true);
    assert.equal(server.transport.type, "stdio");
    assert.equal(server.transport.command, command);
    assert.deepEqual(server.transport.args, args);
}

function checkAntigravity(ctx, read, command, args, version) {
    const plugin = unique(JSON.parse(read(ctx, "agy", "plugin", "list", "--json")));
    assert.equal(plugin.enabled, true);
    assert.equal(plugin.version, version);
    assert.equal(realpathSync(plugin.path), realpathSync(ctx.plugin));
    assert.deepEqual([...plugin.skills].sort(), ["plexer", "plexer-health"]);
    assert.deepEqual(plugin.hooks, ["plexer"]);
    assert.ok(plugin.rules.includes("AGENTS.md"));
    const rows = read(ctx, "agy", "mcp", "list")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => /^plexer\s/.test(s));
    assert.equal(rows.length, 1, "expected exactly one Plexer MCP server");
    const launch = /^plexer\s+stdio\s+enabled\s+(.+)$/.exec(rows[0])?.[1];
    assert.equal(launch, [command, ...args].join(" "));
}

export function discoverHosts(ctx, version, read = list) {
    const windows = process.platform === "win32";
    const args = ["mcp", "--code-mode"];
    if (windows) args.unshift(join(ctx.pkg, "bin", "plexer.js"));
    return [
        ["codex", checkCodex],
        ["agy", checkAntigravity],
    ].map(([host, check]) => {
        let installed = false;
        try {
            const detail = read(ctx, host, "--version").trim();
            assert.ok(detail);
            installed = true;
            check(ctx, read, windows ? "node" : "plexer", args, version);
            return { host, status: "PASS", detail };
        } catch (err) {
            return { host, status: installed ? "FAIL" : "UNVERIFIED", detail: err.message };
        }
    });
}
