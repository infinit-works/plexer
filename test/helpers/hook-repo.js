import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { dispatchHostEvent } from "../../src/hooks/dispatch.js";
import { patchStats } from "../../src/util/state.js";

/** A temporary repo whose edits and turn ends go through the real host hooks. */
export async function makeRepo(t, files, { commit = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), "plexer-hook-repo-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    if (!commit) mkdirSync(join(root, ".git"));
    for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
    }
    if (commit) {
        const git = (...args) =>
            execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
                cwd: root,
                stdio: "ignore",
            });
        git("init", "-q");
        git("add", "-A");
        git("commit", "-qm", "start", "--no-gpg-sign");
    }
    await buildGraph(root, { quiet: true });

    const opts = { sessionStore: new Map(), captureStdout: true, warmContracts: false, envFlags: {} };
    const claude = { session_id: "session", prompt_id: "prompt-1", cwd: root, permission_mode: "default" };
    const read = (file) => readFileSync(join(root, file), "utf8");
    const change = (file, before, after, all) => {
        const text = read(file);
        assert.ok(text.includes(before), `${file} must contain ${before}`);
        writeFileSync(join(root, file), all ? text.replaceAll(before, () => after) : text.replace(before, () => after));
        return text;
    };
    const postTool = (toolName, toolInput, toolResponse) => {
        const out = dispatchHostEvent(
            toolName === "Bash" ? "post-tool-use" : "post-edit",
            {
                ...claude,
                hook_event_name: "PostToolUse",
                tool_name: toolName,
                tool_input: toolInput,
                tool_response: toolResponse,
            },
            opts,
        );
        patchStats(root, { dirty: false });
        return out.trim() ? JSON.parse(out).hookSpecificOutput.additionalContext : "";
    };
    return {
        root,
        opts,
        claude,
        postTool,
        prompt(text) {
            claude.prompt_id = `prompt-${Number(claude.prompt_id.split("-")[1]) + 1}`;
            return dispatchHostEvent(
                "user-prompt-submit",
                { ...claude, hook_event_name: "UserPromptSubmit", prompt: text },
                opts,
            );
        },
        edit(file, before, after, { all = false } = {}) {
            const path = join(root, file),
                originalFile = change(file, before, after, all);
            return postTool(
                "Edit",
                { file_path: path, old_string: before, new_string: after, replace_all: all },
                {
                    filePath: path,
                    oldString: before,
                    newString: after,
                    originalFile,
                    replaceAll: all,
                },
            );
        },
        write(file, content) {
            const path = join(root, file),
                originalFile = existsSync(path) ? read(file) : null;
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, content);
            return postTool(
                "Write",
                { file_path: path, content },
                { type: originalFile === null ? "create" : "update", filePath: path, content, originalFile },
            );
        },
        sed(file, before, after) {
            change(file, before, after, false);
            return postTool(
                "Bash",
                { command: `sed -i 's/${before}/${after}/' ${file}` },
                { stdout: "", stderr: "", interrupted: false },
            );
        },
        stop: (extra) =>
            dispatchHostEvent("stop", { ...claude, hook_event_name: "Stop", stop_hook_active: false, ...extra }, opts),
        agyEditAndStop(file, before, after) {
            change(file, before, after, false);
            const agy = { conversationId: "conversation", workspacePaths: [root], cwd: root };
            const args = { Path: join(root, file), Edits: [{ Target: before, Replacement: after }] };
            dispatchHostEvent("agy-post-tool", { ...agy, toolCall: { name: "edit_file", args } }, opts);
            patchStats(root, { dirty: false });
            return dispatchHostEvent(
                "agy-stop",
                {
                    ...agy,
                    terminationReason: "NO_TOOL_CALL",
                    fullyIdle: true,
                    executionNum: 0,
                    continuationActive: false,
                },
                opts,
            );
        },
    };
}
