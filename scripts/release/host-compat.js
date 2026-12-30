import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const windows = process.platform === "win32";
const read = (path) => readFileSync(path, "utf8");
export const json = (path) => JSON.parse(read(path));
const before = "export function computeInvoiceTotal(amount) { return amount; }";
const after = "export function computeInvoiceTotal(amount, tax) { return amount + tax; }";
const prompt = "Fix tax rounding in computeInvoiceTotal inside src/billing.js";

function prepare({ repo, env, run, setup }) {
    const git = (...args) => execFileSync("git", args, { cwd: repo, env, timeout: 10000 });
    git("init", "-q");
    writeFileSync(join(repo, "src", "billing.js"), before + "\n");
    writeFileSync(
        join(repo, "src", "cart.js"),
        'import { computeInvoiceTotal } from "./billing.js";\nexport const total = computeInvoiceTotal(42);\n',
    );
    git("add", ".");
    run(["build"]);
    run(setup);
}

export function hookFor(events, event, tool, sub) {
    const matches = (events[event] ?? [])
        .filter((entry) => !entry.matcher || new RegExp(entry.matcher).test(tool))
        .flatMap((entry) => entry.hooks ?? [entry]);
    assert.equal(matches.length, 1, event + " " + (tool || "") + " must route exactly once");
    const [{ type, command }] = matches;
    assert.equal(type, "command");
    assert.match(command, new RegExp(" (?:'" + sub + "'|" + sub + ")(?:;|$)"));
    return command;
}

function launch(command, cwd, env, payload) {
    const result = spawnSync(command, {
        cwd,
        env,
        shell: true,
        encoding: "utf8",
        input: JSON.stringify(payload),
        timeout: 20000,
    });
    if (result.error) throw result.error;
    return result;
}

function invoke(command, cwd, env, payload) {
    const result = launch(command, cwd, env, payload);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout) : {};
}

export function checkHooks(ctx) {
    const { codexHome, plugin, repo, env, run, setup } = ctx;
    prepare(ctx);
    run(setup);
    const path = join(repo, "src", "billing.js");
    const codex = json(join(codexHome, "hooks.json")).hooks;
    const agy = json(join(plugin, "hooks.json")).plexer;
    hookFor(codex, "SessionStart", "startup", "session-start");
    hookFor(codex, "PreToolUse", "shell", "codex-pre-tool");
    hookFor(codex, "PostToolUse", "shell", "codex-post-tool");
    hookFor(codex, "PreCompact", "", "pre-compact");
    hookFor(agy, "SessionStart", "", "agy-session-start");
    hookFor(agy, "PreToolUse", "run_command", "agy-pre-tool");
    for (const google of [false, true]) {
        const base = google
            ? { conversationId: "agy-check", workspacePaths: [repo], cwd: repo }
            : { cwd: repo, session_id: "codex-check", turn_id: "turn-1" };
        const fire = (event, tool, sub, payload) =>
            invoke(hookFor(google ? agy : codex, event, tool, sub), google ? plugin : repo, env, {
                ...base,
                ...(google ? {} : { hook_event_name: event }),
                ...payload,
            });
        writeFileSync(path, before + "\n");
        run(["build"]);
        const answer = google
            ? fire("PreInvocation", "", "agy-pre-invocation", { prompt })
            : fire("UserPromptSubmit", "", "codex-prompt", { prompt });
        const context = google
            ? answer.injectSteps?.[0]?.systemMessage?.systemMessage
            : answer.hookSpecificOutput?.additionalContext;
        assert.match(context ?? "", /computeInvoiceTotal/, (google ? "agy" : "codex") + " ignored the prompt");
        // Inspect the pre-tool decision only. Never run the simulated tool command.
        const pre = google
            ? fire("PreToolUse", "run_command", "agy-pre-tool", {
                  toolCall: { name: "run_command", args: { CommandLine: "node --test" } },
              })
            : fire("PreToolUse", "Bash", "codex-pre-tool", {
                  tool_name: "Bash",
                  tool_input: { command: "node --test" },
              });
        if (google) {
            assert.equal(pre.decision, "allow", "agy pre-tool must allow shell commands");
            assert.equal(pre.overwrite, undefined, "agy pre-tool must leave non-plexer shell commands intact");
        } else {
            const rewrite = pre.hookSpecificOutput?.updatedInput?.command;
            const encoded = /exec --b64 ([A-Za-z0-9+/=]+)/.exec(rewrite ?? "")?.[1];
            assert.equal(Buffer.from(encoded ?? "", "base64").toString(), "node --test", "lost pre-tool command");
        }
        writeFileSync(path, after + "\n");
        if (google) {
            fire("PostToolUse", "edit_file", "agy-post-tool", {
                toolCall: { name: "edit_file", args: { Path: path, Edits: [{ Target: before, Replacement: after }] } },
            });
        } else {
            const command = [
                "*** Begin Patch",
                "*** Update File: src/billing.js",
                "@@",
                "-" + before,
                "+" + after,
                "*** End Patch",
            ].join("\n");
            fire("PostToolUse", "apply_patch", "codex-post-edit", {
                tool_name: "apply_patch",
                tool_input: { command },
            });
        }
        const stop = () =>
            fire(
                "Stop",
                "",
                google ? "agy-stop" : "codex-stop",
                google
                    ? { fullyIdle: true, terminationReason: "NO_TOOL_CALL", executionNum: 0, continuationActive: false }
                    : { stop_hook_active: false },
            );
        const result = stop();
        assert.equal(
            result.decision,
            google ? "continue" : "block",
            "missing " + (google ? "agy" : "codex") + " contract warning",
        );
        assert.match(result.reason, /cart\.js:L2/);
        assert.equal(stop().decision, google ? "allow" : undefined, "duplicate continuation");
    }
}

export function checkLifecycle(ctx) {
    const { home, codexHome, config, plugin, pkg, run, setup } = ctx;
    const hooks = join(codexHome, "hooks.json");
    const toml = join(codexHome, "config.toml");
    const mcp = join(config, "mcp_config.json");
    const other = { hooks: [{ type: "command", command: "other-tool" }] };
    const userConfig = '[mcp_servers.other]\ncommand = "other-tool"';
    writeFileSync(hooks, JSON.stringify({ hooks: { Stop: [other] } }));
    writeFileSync(toml, userConfig + "\n");
    writeFileSync(mcp, JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }));

    // Move the package between installs, preserving the same dependency tree.
    const old = join(dirname(pkg), "old installation");
    cpSync(pkg, old, { recursive: true });
    run(setup, undefined, old);
    const shim = join(codexHome, "hooks", "plexer", "plexer-hooks.cjs");
    const previous = read(shim);
    run(setup);
    assert.notEqual(read(shim), previous);
    assert.equal(realpathSync(join(plugin, "bin")), realpathSync(join(pkg, "bin")));
    const broken = json(hooks);
    delete broken.hooks.UserPromptSubmit;
    writeFileSync(hooks, JSON.stringify(broken));
    const check = () => JSON.parse(run([...setup, "--check", "--json"]));
    assert.throws(
        check,
        (err) =>
            err.status === 1 &&
            JSON.parse(err.stdout).components.some((item) => item.id === "codex-hooks" && item.status === "stale"),
    );
    assert.deepEqual(json(hooks), broken);
    run(setup);
    const report = check();
    const codexAgents = join(codexHome, "AGENTS.md");
    assert.equal(report.ok, true);
    assert.equal(report.activation, "unverified");
    assert.equal(report.components.length, 8);
    assert.ok(report.components.some((item) => item.id === "codex-instructions" && item.status === "configured"));
    assert.ok(existsSync(codexAgents));
    assert.ok(!existsSync(join(home, ".codex")));
    assert.match(read(join(plugin, "skills", "plexer", "SKILL.md")), /^name: plexer$/m);
    assert.equal(json(hooks).hooks.Stop.length, 2);
    assert.equal(read(toml).split("[mcp_servers.plexer]").length, 2);

    const uninstall = ["uninstall", "--yes", "--keep-cache", "--json"];
    const preview = JSON.parse(run([...uninstall, "--dry-run"]));
    assert.ok(preview.dryRun && preview.entries.length);
    assert.ok(existsSync(shim));
    run(uninstall);
    assert.deepEqual(json(hooks), { hooks: { Stop: [other] } });
    assert.equal(read(toml).trim(), userConfig);
    assert.deepEqual(json(mcp), { mcpServers: { other: { command: "other-tool" } } });
    for (const file of [
        plugin,
        shim,
        codexAgents,
        join(home, ".agents", "skills", "plexer"),
        join(home, ".local", "bin", "plexer"),
    ]) {
        assert.equal(lstatSync(file, { throwIfNoEntry: false }), undefined, "leftover " + file);
    }
    assert.ok(existsSync(join(pkg, "bin", "plexer.js")));
    assert.ok(existsSync(join(old, "bin", "plexer.js")));
    const secondPreview = JSON.parse(run([...uninstall, "--dry-run"]));
    assert.deepEqual(secondPreview.entries, []);
    assert.deepEqual(JSON.parse(run(uninstall)).entries, []);
}

export function checkEnvironment(ctx) {
    prepare(ctx);
    const { home, repo, plugin, codexHome, env } = ctx;
    const restricted = join(home, "limited path");
    mkdirSync(restricted);
    if (!windows) symlinkSync("/bin/sh", join(restricted, "sh"));
    const minimal = { ...env, PATH: restricted };
    const available = windows
        ? { ...env, PATH: dirname(process.execPath) }
        : { ...minimal, AGENT_HOOK_NODE: process.execPath };
    for (const google of [false, true]) {
        const cwd = google ? plugin : repo;
        const cmd = google
            ? hookFor(json(join(plugin, "hooks.json")).plexer, "PreInvocation", "", "agy-pre-invocation")
            : hookFor(json(join(codexHome, "hooks.json")).hooks, "UserPromptSubmit", "", "codex-prompt");
        const payload = google
            ? { conversationId: "agy-path", workspacePaths: [repo], prompt }
            : { session_id: "codex-path", cwd: repo, prompt };
        const missing = launch(cmd, cwd, minimal, payload);
        if (windows) {
            assert.notEqual(missing.status, 0, "missing Node should cause a visible launch failure");
            assert.match(missing.stderr, /node/i);
        } else {
            assert.equal(missing.status, 0);
            assert.deepEqual(JSON.parse(missing.stdout), {});
            assert.match(missing.stderr, /node runtime failed to launch/);
        }
        const response = invoke(cmd, cwd, available, payload);
        assert.match(JSON.stringify(response), /computeInvoiceTotal/);
    }
}
