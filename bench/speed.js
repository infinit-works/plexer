/**
 * Speed suite: the installed commands as separate processes, the way an agent or a hook starts them.
 *
 *   build    first index of a clean checkout
 *   ask      one command-line question on an up-to-date index
 *   fresh    from saving a file with a new call until the tool's own commands list that call
 *   served   one question to the tool's running MCP server
 *   hook     Plexer's post-edit hook, as registered (no other tool here has one): after adding a function, after an edit inside
 *            one, after renaming one, and after adding one to the largest source file
 *
 * Peak memory is what a build adds, summed over every process with the tool's own home folder, because some index in a
 * background process.
 *
 * Times depend on the machine, so they are only compared within one run. Tools take turns, so a slow moment hits all.
 */
import { spawn, spawnSync } from "node:child_process";
import {
    accessSync,
    constants as fsConstants,
    existsSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as timer } from "node:timers";
import { setTimeout } from "node:timers/promises";
import { checkout, CORPUS } from "./corpus.js";
import { loadAnswers } from "./graph.js";
import { loadQuestions } from "./retrieval.js";
import { quantile } from "./stats.js";
import { TOOLS } from "./tools/index.js";
import { isTest } from "./truth/files.js";

const TIMER = `import json, subprocess, sys, time
began = time.perf_counter()
done = subprocess.run(sys.argv[1:], stdin=sys.stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
ms = (time.perf_counter() - began) * 1000
json.dump({"ms": ms, "code": done.returncode, "out": done.stdout.decode("utf8", "replace"), "err": done.stderr.decode("utf8", "replace")[-500:]}, sys.stdout)`;

function timed(command, { cwd, env, input, mayFindNothing = false }) {
    const result = JSON.parse(
        spawnSync("python3", ["-I", "-c", TIMER, ...command], { cwd, env, input, encoding: "utf8", maxBuffer: 1 << 28 })
            .stdout,
    );
    // Tools exit with status 1 when nothing matches. That is an answer.
    if (result.code && !(mayFindNothing && result.code === 1 && result.out && !result.err))
        throw new Error(`${command.join(" ")} failed: ${result.err}`);
    return result;
}

function timedAsync(command, { cwd, env, input, mayFindNothing = false }) {
    return new Promise((done, fail) => {
        const began = performance.now();
        const child = spawn(command[0], command.slice(1), {
            cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.setEncoding("utf8").on("data", (c) => {
            out += c;
        });
        child.stderr.setEncoding("utf8").on("data", (c) => {
            err += c;
        });
        child.on("error", fail);
        child.stdin.on("error", () => {});
        child.on("close", (code) => {
            const ms = performance.now() - began;
            if (code && !(mayFindNothing && code === 1 && out && !err)) {
                fail(new Error(`${command.join(" ")} failed (exit ${code}): ${err.slice(-500)}`));
                return;
            }
            done({ ms, code: code ?? 0, out, err, bytes: Buffer.byteLength(out, "utf8") });
        });
        child.stdin.end(input ?? "");
    });
}

function isExecutable(filePath) {
    if (!filePath || !existsSync(filePath)) return false;
    try {
        if (!statSync(filePath).isFile()) return false;
        if (process.platform !== "win32") accessSync(filePath, fsConstants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function ensureBenchShimBinary(pkgRoot, env) {
    if (process.platform === "win32") return null;
    const cacheHome = env.XDG_CACHE_HOME || (env.HOME ? join(env.HOME, ".cache") : null);
    if (!cacheHome) return null;
    const shimPath = join(cacheHome, "plexer", "bin", "plexer-shim");
    if (isExecutable(shimPath)) return shimPath;
    const buildScript = join(pkgRoot, "scripts", "build-shim.js");
    if (!existsSync(buildScript)) return null;
    spawnSync(process.execPath, [buildScript, "--quiet", "--out", shimPath], {
        cwd: pkgRoot,
        env: { ...env, PLEXER_NO_DAEMON: "1" },
        stdio: "ignore",
        timeout: 15_000,
    });
    return isExecutable(shimPath) ? shimPath : null;
}

/** Times hot-daemon Node CLI (`daemonAsk`) and native C shim (`shimAsk`) `explore` queries against warm `plexerd`. */
export function daemonAskRuns({ tool, root }, questions) {
    const baseCmd = tool?.speed?.command;
    if (!Array.isArray(baseCmd) || !baseCmd.includes("--no-daemon") || !questions?.length) return {};
    const daemonCmd = baseCmd.filter((arg) => arg !== "--no-daemon");
    const env = { ...tool.env, ...tool.speed.serverEnv };
    const cliEntry = daemonCmd[1];
    const runOne = (cmd, question) => {
        const res = timed([...cmd, ...tool.speed.ask(root, question)], { cwd: root, env, mayFindNothing: true });
        return { ms: res.ms, bytes: Buffer.byteLength(res.out, "utf8") };
    };

    // Warm daemon + hot-RAM graph once before timing.
    runOne(daemonCmd, "how are errors reported");
    const daemonRuns = questions.map((q) => runOne(daemonCmd, q));
    const out = { daemonAsk: summarize(daemonRuns) };

    const pkgRoot = cliEntry ? resolve(dirname(cliEntry), "..") : null;
    const shimWrapper = cliEntry ? join(dirname(cliEntry), "plexer") : null;
    const shimBin = pkgRoot && shimWrapper && isExecutable(shimWrapper) ? ensureBenchShimBinary(pkgRoot, env) : null;
    if (shimBin) {
        const shimEnv = { ...env, PLEXER_PKG_ROOT: pkgRoot, PLEXER_NO_SHIM: "0" };
        const runShim = (question) => {
            const res = timed([shimWrapper, ...tool.speed.ask(root, question)], {
                cwd: root,
                env: shimEnv,
                mayFindNothing: true,
            });
            return { ms: res.ms, bytes: Buffer.byteLength(res.out, "utf8") };
        };
        runShim("how are errors reported");
        out.shimAsk = summarize(questions.map(runShim));
    }
    return out;
}

export const summarize = (runs) => ({
    p50: quantile(
        runs.map((r) => r.ms),
        0.5,
    ),
    slowest: Math.max(...runs.map((r) => r.ms)),
    runs: runs.length,
    ...(runs.some((r) => typeof r.bytes === "number")
        ? {
              kb: Number(
                  (
                      quantile(
                          runs.map((r) => r.bytes),
                          0.5,
                      ) / 1024
                  ).toFixed(1),
              ),
          }
        : {}),
});

/** The processes whose HOME is the tool's, Linux only. */
const processesOf = (home) =>
    readdirSync("/proc").filter((name) => {
        try {
            return (
                /^\d+$/.test(name) && readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(`HOME=${home}`)
            );
        } catch {
            return false;
        } // it ended
    });

function residentMemory(pid) {
    try {
        return Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
    } catch {
        return 0;
    }
}

/** Runs one more build, untimed, and samples the memory in MB that it adds, in its own processes and in ones that ran already. */
async function peakMemory({ tool, root }) {
    if (!existsSync("/proc/self/environ")) return null;
    const { HOME } = tool.env,
        earlier = new Map(processesOf(HOME).map((pid) => [pid, residentMemory(pid)]));
    const [command, ...args] = [...tool.speed.command, ...tool.speed.build(root)],
        child = spawn(command, args, { cwd: root, env: tool.env, stdio: ["ignore", "pipe", "ignore"] });
    let peak = 0,
        done = false,
        stdout = "";
    child.stdout.on("data", (chunk) => {
        stdout += chunk;
    });
    child.on("exit", () => {
        done = true;
    });
    while (!done) {
        peak = Math.max(
            peak,
            processesOf(HOME).reduce((sum, pid) => sum + Math.max(0, residentMemory(pid) - (earlier.get(pid) ?? 0)), 0),
        );
        await setTimeout(10);
    }
    tool.speed.onBuild?.(root, stdout);
    return Math.round(peak);
}

/** Calls one tool of a running MCP server and returns the time of each call. */
async function served(tool, root, questions) {
    const { command, server, serverEnv, call } = tool.speed;
    const child = spawn(command[0], [...command.slice(1).filter((arg) => arg !== "--no-daemon"), ...server(root)], {
        cwd: root,
        env: { ...tool.env, ...serverEnv },
        stdio: ["pipe", "pipe", "ignore"],
    });
    const waiting = new Map();
    let buffer = "",
        id = 0;
    child.stdout.on("data", (data) => {
        buffer += data;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
            const message = line.startsWith("{") ? JSON.parse(line) : {};
            waiting.get(message.id)?.(message);
        }
    });
    const request = (method, params) =>
        new Promise((resolve, reject) => {
            waiting.set(++id, resolve);
            child.on("exit", () => reject(new Error("the server stopped")));
            timer(() => reject(new Error(`no answer to ${method} in 60 s`)), 60_000).unref();
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });
    try {
        await request("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "bench", version: "1" },
        });
        child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        const runs = [];
        for (const [i, question] of ["how are errors reported", ...questions].entries()) {
            const began = performance.now();
            const { result } = await request("tools/call", call(root, question));
            if (!result || result.isError)
                throw new Error(`the server answered with an error: ${JSON.stringify(result).slice(0, 200)}`);
            const bytes = Buffer.byteLength(
                Array.isArray(result.content)
                    ? result.content.map((item) => item?.text ?? JSON.stringify(item)).join("\n")
                    : JSON.stringify(result),
            );
            if (i) runs.push({ ms: performance.now() - began, bytes }); // the first call only warms the server up
        }
        return runs;
    } finally {
        child.stdin.end();
        child.kill();
    }
}

const CALL = {
    typescript: (name, n) => `\nexport function benchCaller${n}() {\n  return ${name}()\n}\n`,
    python: (name, n) => `\n\ndef bench_caller_${n}():\n    return ${name}()\n`,
    go: (name, n) => `\nfunc benchCaller${n}() {\n\t${name}()\n}\n`,
    rust: (name, n) => `\nfn bench_caller_${n}() {\n    ${name}();\n}\n`,
};

export async function measureSpeed(name, { tools = ["plexer"], rounds = 5 } = {}) {
    const { lang } = CORPUS[name],
        questions = loadQuestions(name)
            .slice(0, rounds * 2)
            .map((q) => q.question);
    const state = tools.map((id) => ({
        id,
        tool: TOOLS[id],
        root: checkout(name, `${id}-speed`),
        build: [],
        ask: [],
        fresh: [],
        hook: [],
    }));
    const answers = loadAnswers(name),
        [file, called] = localCall(answers, state[0].root),
        { files } = answers;
    const exec = ({ tool, root }, args, input, mayFindNothing) =>
        timed([...tool.speed.command, ...args], { cwd: root, env: tool.env, input, mayFindNothing });
    const clear = (s) => {
        for (const path of s.tool.speed.remove)
            rmSync(isAbsolute(path) ? path : join(s.root, path), { recursive: true, force: true });
    };
    for (let round = 0; round < rounds; round++)
        for (const s of state) {
            clear(s);
            const res = exec(s, s.tool.speed.build(s.root));
            s.tool.speed.onBuild?.(s.root, res.out);
            s.build.push(res);
        }
    for (const s of state) {
        clear(s);
        s.mb = await peakMemory(s);
        if (s.tool.speed.before) exec(s, s.tool.speed.before);
    }
    for (const question of questions)
        for (const s of state) s.ask.push(exec(s, s.tool.speed.ask(s.root, question), undefined, true));
    for (let round = 0; round < rounds; round++) {
        for (const s of state) {
            const path = join(s.root, file),
                text = readFileSync(path, "utf8"),
                wanted = `${lang === "python" || lang === "rust" ? "bench_caller_" : "benchCaller"}${round}`;
            writeFileSync(path, text + CALL[lang](called, round));
            const began = performance.now();
            let correct = false;
            for (let attempt = 0; attempt < 5 && !correct; attempt++) {
                if (s.tool.speed.update) exec(s, s.tool.speed.update(s.root));
                correct = exec(s, s.tool.speed.callers(s.root, called)).out.includes(wanted);
            }
            s.fresh.push({ ms: correct ? performance.now() - began : Infinity });
        }
    }
    for (const s of state) if (s.tool.speed.after) exec(s, s.tool.speed.after);
    const out = {};
    for (const s of state) {
        out[s.id] = {
            build: { ...summarize(s.build), mb: s.mb },
            ask: summarize(s.ask),
            fresh: summarize(s.fresh),
            served: summarize(await served(s.tool, s.root, questions)),
            ...daemonAskRuns(s, questions),
            ...(s.tool.speed.hook ? await hookTimes(s, file, lang, called, files, questions) : {}),
        };
    }
    return out;
}

/**
 * A globally unique top-level function called inside its own file. Uniqueness ensures `codebase-memory trace_path`
 * resolves it unambiguously without a file filter.
 */
export function localCall(answers, root) {
    const { definitions, refs, files, names, functions } = answers;
    const CALL_USE = 1;
    let perName = null;
    const isUnique = (def) => {
        if (answers.unique) return answers.unique[def];
        if (!perName) {
            perName = new Map();
            for (const [, name] of definitions) perName.set(name, (perName.get(name) ?? 0) + 1);
        }
        return perName.get(definitions[def][1]) === 1;
    };
    const local = new Set(
        refs.filter(([def, file, , use]) => use === CALL_USE && definitions[def][0] === file).map(([def]) => def),
    );
    const candidates = [];
    for (const def of local) {
        const [file, name, kind, line, ...overloads] = definitions[def];
        if (
            kind !== "function" ||
            overloads.length ||
            !isUnique(def) ||
            isTest(files[file]) ||
            ["init", "main"].includes(names[name])
        )
            continue;
        if (functions[file].some(([start, end, own]) => own !== line && start < line && end >= line)) continue;
        const text = readFileSync(join(root, files[file]), "utf8").split("\n")[line - 1];
        if (/^(?:export |pub |async )*(?:def |func [A-Za-z]|function |fn )/.test(text))
            return [files[file], names[name]];
        if (/^(?:export |pub |async |const )/.test(text)) candidates.push([files[file], names[name]]);
    }
    if (candidates.length) return candidates[0];
    throw new Error("no function to call");
}

async function hookTimes(state, file, lang, called, files, questions) {
    const added = (text, n) => [text.slice(-60), text.slice(-60) + CALL[lang](called, 100 + n)];
    const renamed = (text, n) => {
        const now = `${called}${n}`,
            line = text
                .split("\n")
                .find((one) => new RegExp(`(?:function|def|func|fn|const) (?:${called}|${called}\\d+)\\b`).test(one));
        return [line, line.replace(new RegExp(`\\b${called}\\d*\\b`), now)];
    };
    // One more call at the start of the function that the first added edit left behind.
    const [, head, call] = CALL[lang](called, 100)
            .trimStart()
            .split(/^(.+)\n(.+)$/m),
        again = `${head}\n${call.replace("return ", "")}`;
    const inside = () => [head, again];
    const isSource = (path) => path.endsWith(extname(file)) && !isTest(path) && existsSync(join(state.root, path));
    const sourceFiles = files.filter(isSource);
    const largest = [...sourceFiles].sort(
        (a, b) => statSync(join(state.root, b)).size - statSync(join(state.root, a)).size,
    )[0];
    const hooks = state.tool.speed.hooks ?? {};
    const origFile = readFileSync(join(state.root, file), "utf8"),
        origLargest = largest ? readFileSync(join(state.root, largest), "utf8") : null;
    try {
        const burst4 = hooks.agyPostTool
            ? summarize(await burst4HookRuns(state, sourceFiles.length ? sourceFiles : [file], lang, called, hooks, 5))
            : null;
        return {
            hook: summarize(hookRuns(state, file, added, 20)),
            inside: summarize(hookRuns(state, file, inside, 20)),
            rename: summarize(hookRuns(state, file, renamed, 20)),
            large: summarize(hookRuns(state, largest, added, 20)),
            ...(hooks.prompt
                ? { promptHook: summarize(promptHookRuns(state, hooks.prompt, questions, "claude")) }
                : {}),
            ...(hooks.stop ? { stopHook: summarize(stopHookRuns(state, file, added, hooks, "claude", 10)) } : {}),
            ...(hooks.agyPreInvocation
                ? { agyPreInvocation: summarize(promptHookRuns(state, hooks.agyPreInvocation, questions, "agy")) }
                : {}),
            ...(hooks.agyPostTool
                ? { agyPostTool: summarize(agyPostToolRuns(state, file, added, hooks.agyPostTool, 20)) }
                : {}),
            ...(burst4 ? { burst4 } : {}),
            ...(hooks.agyStop ? { agyStop: summarize(stopHookRuns(state, file, added, hooks, "agy", 10)) } : {}),
        };
    } finally {
        writeFileSync(join(state.root, file), origFile);
        if (largest && origLargest !== null) writeFileSync(join(state.root, largest), origLargest);
    }
}

/**
 * Times a parallel 4-edit (`k=4`) burst of concurrent `agy-post-tool` hook invocations against
 * the shared `plexerd` daemon, followed by `agy-pre-invocation` (or `agy-stop`) drain.
 */
export async function burst4HookRuns({ tool, root }, sourceFiles, lang, called, hooks, rounds = 5) {
    if (!hooks?.agyPostTool || !sourceFiles?.length) return [];
    const env = { ...tool.env, ...tool.speed.serverEnv };
    const uniqueFiles = [...new Set(sourceFiles)].slice(0, 4);
    const originals = new Map(uniqueFiles.map((rel) => [rel, readFileSync(join(root, rel), "utf8")]));
    const buildSnippet = CALL[lang] ?? CALL.typescript;
    const runs = [];
    try {
        for (let r = 0; r <= rounds; r++) {
            for (const [rel, orig] of originals) writeFileSync(join(root, rel), orig);
            const conversationId = `speed-burst4-${r}`;
            const payloads = [];
            const latestByRel = new Map(originals);
            for (let i = 0; i < 4; i++) {
                const rel = uniqueFiles[i % uniqueFiles.length];
                const abs = join(root, rel);
                const before = latestByRel.get(rel);
                const tail = before.slice(-60);
                const snippet = buildSnippet(called, 400 + r * 10 + i);
                const after = before + snippet;
                const startLine = before.slice(0, Math.max(0, before.length - tail.length)).split("\n").length;
                const endLine = startLine + tail.split("\n").length - 1;
                latestByRel.set(rel, after);
                writeFileSync(abs, after);
                payloads.push(
                    JSON.stringify({
                        conversationId,
                        workspacePaths: [root],
                        cwd: root,
                        toolCall: {
                            name: "replace_file_content",
                            args: {
                                TargetFile: abs,
                                StartLine: startLine,
                                EndLine: endLine,
                                TargetContent: tail,
                                ReplacementContent: tail + snippet,
                                AllowMultiple: false,
                            },
                        },
                    }),
                );
            }
            const began = performance.now();
            await Promise.all(payloads.map((input) => timedAsync(hooks.agyPostTool, { cwd: root, env, input })));
            if (hooks.agyPreInvocation) {
                await timedAsync(hooks.agyPreInvocation, {
                    cwd: root,
                    env,
                    input: JSON.stringify({ conversationId, workspacePaths: [root], cwd: root }),
                });
            } else if (hooks.agyStop) {
                await timedAsync(hooks.agyStop, {
                    cwd: root,
                    env,
                    input: JSON.stringify({
                        conversationId,
                        workspacePaths: [root],
                        cwd: root,
                        terminationReason: "NO_TOOL_CALL",
                        fullyIdle: true,
                        continuationActive: false,
                        executionNum: 0,
                    }),
                });
            }
            const ms = performance.now() - began;
            if (r) runs.push({ ms });
        }
        return runs;
    } finally {
        for (const [rel, orig] of originals) writeFileSync(join(root, rel), orig);
    }
}

/** Times user-prompt-submit (Claude) or agy-pre-invocation (Antigravity) across real questions. */
function promptHookRuns({ tool, root }, command, questions, host) {
    const env = { ...tool.env, ...tool.speed.serverEnv },
        runs = [];
    for (const [n, prompt] of ["how are errors reported", ...questions].entries()) {
        const input = JSON.stringify(
            host === "agy"
                ? { conversationId: `speed-agy-prompt-${n}`, workspacePaths: [root], cwd: root, prompt }
                : {
                      session_id: `speed-prompt-${n}`,
                      prompt_id: "p1",
                      cwd: root,
                      hook_event_name: "UserPromptSubmit",
                      prompt,
                  },
        );
        const { ms } = timed(command, { cwd: root, env, input });
        if (n) runs.push({ ms });
    }
    return runs;
}

/** Times Antigravity agy-post-tool with authentic replace_file_content payloads (without originalFile). */
function agyPostToolRuns({ tool, root }, file, edit, command, count) {
    const path = join(root, file),
        env = { ...tool.env, ...tool.speed.serverEnv },
        runs = [];
    for (let n = 0; n <= count; n++) {
        const before = readFileSync(path, "utf8"),
            [oldString, newString] = edit(before, 200 + n),
            at = before.indexOf(oldString),
            startLine = at >= 0 ? before.slice(0, at).split("\n").length : 1,
            endLine = startLine + oldString.split("\n").length - 1;
        writeFileSync(
            path,
            before.replace(oldString, () => newString),
        );
        const input = JSON.stringify({
            conversationId: `speed-agy-post-${n}`,
            workspacePaths: [root],
            cwd: root,
            toolCall: {
                name: "replace_file_content",
                args: {
                    TargetFile: path,
                    StartLine: startLine,
                    EndLine: endLine,
                    TargetContent: oldString,
                    ReplacementContent: newString,
                    AllowMultiple: false,
                },
            },
        });
        const { ms } = timed(command, { cwd: root, env, input });
        if (n) runs.push({ ms });
    }
    return runs;
}

/** Times stop (Claude) or agy-stop (Antigravity) after an edit in the same session. */
function stopHookRuns({ tool, root }, file, edit, hooks, host, count) {
    const path = join(root, file),
        env = { ...tool.env, ...tool.speed.serverEnv },
        runs = [];
    for (let n = 0; n <= count; n++) {
        const before = readFileSync(path, "utf8"),
            [oldString, newString] = edit(before, 300 + n);
        writeFileSync(
            path,
            before.replace(oldString, () => newString),
        );
        if (host === "agy") {
            const conversationId = `speed-agy-stop-${n}`;
            if (hooks.agyPreInvocation)
                timed(hooks.agyPreInvocation, {
                    cwd: root,
                    env,
                    input: JSON.stringify({ conversationId, workspacePaths: [root], cwd: root, prompt: "Apply edit." }),
                });
            if (hooks.agyPostTool)
                timed(hooks.agyPostTool, {
                    cwd: root,
                    env,
                    input: JSON.stringify({
                        conversationId,
                        workspacePaths: [root],
                        cwd: root,
                        toolCall: {
                            name: "replace_file_content",
                            args: { TargetFile: path, TargetContent: oldString, ReplacementContent: newString },
                        },
                    }),
                });
            const { ms } = timed(hooks.agyStop, {
                cwd: root,
                env,
                input: JSON.stringify({
                    conversationId,
                    workspacePaths: [root],
                    cwd: root,
                    terminationReason: "NO_TOOL_CALL",
                    fullyIdle: true,
                    continuationActive: false,
                    executionNum: 0,
                }),
            });
            if (n) runs.push({ ms });
        } else {
            const session_id = `speed-stop-${n}`;
            if (hooks.postEdit)
                timed(hooks.postEdit, {
                    cwd: root,
                    env,
                    input: JSON.stringify({
                        session_id,
                        prompt_id: "p1",
                        cwd: root,
                        hook_event_name: "PostToolUse",
                        tool_name: "Edit",
                        tool_input: { file_path: path, old_string: oldString, new_string: newString },
                        tool_response: { filePath: path, oldString, newString, originalFile: before },
                    }),
                });
            const { ms } = timed(hooks.stop, {
                cwd: root,
                env,
                input: JSON.stringify({
                    session_id,
                    prompt_id: "p1",
                    cwd: root,
                    hook_event_name: "Stop",
                    stop_hook_active: false,
                }),
            });
            if (n) runs.push({ ms });
        }
    }
    return runs;
}

/** Edits a file repeatedly and times the registered hook command, with the background service it starts by itself. */
function hookRuns({ tool, root }, file, edit, count) {
    const path = join(root, file),
        env = { ...tool.env, ...tool.speed.serverEnv },
        runs = [];
    for (let n = 0; n <= count; n++) {
        const before = readFileSync(path, "utf8"),
            [oldString, newString] = edit(before, n);
        writeFileSync(
            path,
            before.replace(oldString, () => newString),
        );
        const input = JSON.stringify({
            session_id: `speed-${n}`,
            prompt_id: "p1",
            cwd: root,
            hook_event_name: "PostToolUse",
            tool_name: "Edit",
            tool_input: { file_path: path, old_string: oldString, new_string: newString },
            tool_response: { filePath: path, oldString, newString, originalFile: before },
        });
        const { ms } = timed(tool.speed.hook, { cwd: root, env, input });
        if (n) runs.push({ ms }); // the first call starts the service
    }
    return runs;
}
