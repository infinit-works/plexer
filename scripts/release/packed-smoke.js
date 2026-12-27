import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { checkHooks, checkLifecycle, checkEnvironment, json } from "./host-compat.js";
import { discoverHosts } from "./host-discovery.js";

const windows = process.platform === "win32";
const exec = (file, args, opts = {}) =>
    execFileSync(file, args, {
        encoding: "utf8",
        timeout: 90000,
        stdio: "pipe",
        ...opts,
    });
const npm = (...args) => exec(process.execPath, [process.env.npm_execpath, ...args, "--prefer-offline"]);
const root = mkdtempSync(join(tmpdir(), "plexer packed "));
const pkg = join(root, "node_modules", "@plexer", "cli");

function fixture(name) {
    const home = join(root, name, "user home");
    const repo = join(root, name, "sample repo");
    const codexHome = join(home, "custom Codex directory");
    const config = join(home, ".gemini", "config");
    const plugin = join(config, "plugins", "plexer");
    const temp = join(home, "tmp");
    for (const dir of [join(repo, "src"), codexHome, config, temp]) mkdirSync(dir, { recursive: true });

    // Uninstall also visits session and socket paths. Do not inherit a real host profile.
    const env = {
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: codexHome,
        XDG_CACHE_HOME: join(home, ".cache"),
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_RUNTIME_DIR: temp,
        XDG_DATA_HOME: join(home, ".local", "share"),
        TMP: temp,
        TEMP: temp,
        TMPDIR: temp,
        PLEXER_NO_DAEMON: "1",
        PLEXER_HOOK_NO_SHIM: "1",
        PATH: [join(home, ".local", "bin"), join(root, "node_modules", ".bin"), process.env.PATH].join(delimiter),
    };
    for (const key of ["SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "LANG", "LC_ALL", "ROKIT_ROOT"]) {
        if (process.env[key]) env[key] = process.env[key];
    }
    if (!env.ROKIT_ROOT && existsSync(join(homedir(), ".rokit"))) {
        env.ROKIT_ROOT = join(homedir(), ".rokit");
    }
    if (windows) Object.assign(env, { APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local") });
    const run = (args, input, from = pkg) =>
        exec(process.execPath, [join(from, "bin", "plexer.js"), ...args], { cwd: repo, env, input });
    const setup = ["setup", "--agents", "codex,antigravity", "--mcp"];
    return { home, repo, codexHome, config, plugin, pkg, env, run, setup };
}

function smoke({ repo, config, env, run, setup }, version) {
    const shimVersion = windows
        ? exec("cmd.exe", ["/d", "/c", "node_modules\\.bin\\plexer.cmd", "--version"], { cwd: root, env })
        : exec(join(root, "node_modules", ".bin", "plexer"), ["--version"], { cwd: root, env });
    assert.ok(shimVersion.includes(version));
    const git = (...args) => exec("git", args, { cwd: repo, env });
    git("init", "-q");
    writeFileSync(join(repo, "src", "hello.js"), 'export function hello(name) { return "hello " + name; }\n');
    git("add", ".");
    git(
        "-c",
        "user.name=Smoke Test",
        "-c",
        "user.email=smoke@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "init",
    );
    run(["init", "--no-global", "--no-hooks", "--no-mcp", repo]);
    assert.match(run(["explore", "hello"]), /src\/hello\.js/);
    assert.match(run(["read", windows ? "src\\hello.js:L1" : "src/hello.js:L1"]), /function hello/);
    run(["health", "scan"]);
    run(setup);
    const requests =
        [
            [
                "initialize",
                { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "1" } },
            ],
            ["tools/list", {}],
            [
                "tools/call",
                { name: "plexer_batch", arguments: { ops: [{ op: "read", spans: ["src/hello.js:hello"] }] } },
            ],
        ]
            .map(([method, params], i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, method, params }))
            .join("\n") + "\n";
    const launch = json(join(config, "mcp_config.json")).mcpServers.plexer;
    const output = exec(launch.command, launch.args, { cwd: repo, env, input: requests });
    const replies = new Map(
        output
            .trim()
            .split(/\r?\n/)
            .map((line) => {
                const { id, result } = JSON.parse(line);
                return [id, result];
            }),
    );
    assert.equal(replies.get(1).serverInfo.name, "plexer");
    assert.deepEqual(
        replies
            .get(2)
            .tools.map((tool) => tool.name)
            .sort(),
        ["plexer_batch", "plexer_edit"],
    );
    assert.match(replies.get(3).content[0].text, /function hello/);
}

function report(name, check) {
    try {
        check(fixture(name));
        console.log("PASS " + name);
    } catch (err) {
        process.exitCode = 1;
        console.error("FAIL " + name, err);
    }
}

try {
    npm("pack", "--silent", "--ignore-scripts", "--pack-destination", root);
    const filename = readdirSync(root).find((name) => name.endsWith(".tgz"));
    npm("install", "--prefix", root, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", join(root, filename));
    const version = json(join(pkg, "package.json")).version;
    assert.equal(version, json(join(pkg, "plugin.json")).version);
    console.log("Packed Plexer", version, process.platform, process.version);
    if (process.argv.includes("--discovery")) {
        const ctx = fixture("discovery");
        ctx.run(ctx.setup);
        const results = discoverHosts(ctx, version);
        for (const result of results) console.log(result.status, result.host, result.detail);
        if (results.some((r) => r.status !== "PASS")) process.exitCode = 1;
        console.log("Desktop activation and live hook delivery remain unverified.");
    } else {
        report("CLI and MCP", (ctx) => smoke(ctx, version));
        report("Hook correctness", checkHooks);
        report("Installation lifecycle", checkLifecycle);
        report("Environment resilience", checkEnvironment);
    }
} finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
