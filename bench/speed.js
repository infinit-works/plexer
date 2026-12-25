/**
 * Speed suite: the installed commands as separate processes, the way an agent or a hook starts them.
 *
 *   build    first index of a clean checkout
 *   ask      one command-line question on an up-to-date index
 *   fresh    from saving a file with a new call until the tool's own commands list that call
 *   served   one question to the tool's running MCP server
 *   hook     Plexer's post-edit hook, as registered (no other tool here has one)
 *
 * Times depend on the machine, so they are only compared within one run. Tools take turns, so a slow moment hits all.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { checkout, CORPUS } from "./corpus.js";
import { loadAnswers } from "./graph.js";
import { loadQuestions } from "./retrieval.js";
import { quantile } from "./stats.js";
import { TOOLS } from "./tools/index.js";
import { isTest } from "./truth/files.js";

/** Python's resource module is the simplest portable way to read a child's peak memory. */
const TIMER = `import json, resource, subprocess, sys, time
began = time.perf_counter()
done = subprocess.run(sys.argv[1:], stdin=sys.stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
ms = (time.perf_counter() - began) * 1000
json.dump({"ms": ms, "kb": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss, "code": done.returncode, "out": done.stdout.decode("utf8", "replace"), "err": done.stderr.decode("utf8", "replace")[-500:]}, sys.stdout)`;

function timed(command, { cwd, env, input }) {
    const result = JSON.parse(spawnSync("python3", ["-I", "-c", TIMER, ...command], { cwd, env, input, encoding: "utf8", maxBuffer: 1 << 28 }).stdout);
    if (result.code) throw new Error(`${command.join(" ")} failed: ${result.err}`);
    return result;
}

const summarize = (runs) => ({ p50: quantile(runs.map((r) => r.ms), 0.5), p95: quantile(runs.map((r) => r.ms), 0.95), mb: Math.round(Math.max(...runs.map((r) => r.kb ?? 0)) / 1024) || null, runs: runs.length });

/** Calls one tool of a running MCP server and returns the time of each call. */
async function served(tool, root, questions) {
    const { command, server, serverEnv, call } = tool.speed;
    const child = spawn(command[0], [...command.slice(1).filter((arg) => arg !== "--no-daemon"), ...server(root)], { cwd: root, env: { ...tool.env, ...serverEnv }, stdio: ["pipe", "pipe", "ignore"] });
    const waiting = new Map();
    let buffer = "", id = 0;
    child.stdout.on("data", (data) => {
        buffer += data;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) { const message = line.startsWith("{") ? JSON.parse(line) : {}; waiting.get(message.id)?.(message); }
    });
    const request = (method, params) => new Promise((resolve, reject) => {
        waiting.set(++id, resolve);
        child.on("exit", () => reject(new Error("the server stopped")));
        setTimeout(() => reject(new Error(`no answer to ${method} in 60 s`)), 60_000).unref();
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    try {
        await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1" } });
        child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        const runs = [];
        for (const [i, question] of [questions[0], ...questions].entries()) {
            const began = performance.now();
            const { result } = await request("tools/call", call(root, question));
            if (!result || result.isError) throw new Error(`the server answered with an error: ${JSON.stringify(result).slice(0, 200)}`);
            if (i) runs.push({ ms: performance.now() - began }); // the first call only warms the server up
        }
        return runs;
    } finally { child.stdin.end(); child.kill(); }
}

const CALL = {
    typescript: (name, n) => `\nexport function benchCaller${n}() {\n  return ${name}()\n}\n`,
    python: (name, n) => `\n\ndef bench_caller_${n}():\n    return ${name}()\n`,
    go: (name, n) => `\nfunc benchCaller${n}() {\n\t${name}()\n}\n`,
    rust: (name, n) => `\nfn bench_caller_${n}() {\n    ${name}();\n}\n`,
};

export async function measureSpeed(name, { tools = ["plexer"], rounds = 5 } = {}) {
    const { lang } = CORPUS[name], questions = loadQuestions(name).slice(0, rounds * 2).map((q) => q.question);
    const state = tools.map((id) => ({ id, tool: TOOLS[id], root: checkout(name, `${id}-speed`), build: [], ask: [], fresh: [], hook: [] }));
    const [file, called] = localCall(loadAnswers(name), state[0].root);
    const exec = ({ tool, root }, args, input) => timed([...tool.speed.command, ...args], { cwd: root, env: tool.env, input });
    for (let round = 0; round < rounds; round++) {
        for (const s of state) {
            for (const path of s.tool.speed.remove) rmSync(isAbsolute(path) ? path : join(s.root, path), { recursive: true, force: true });
            s.build.push(exec(s, s.tool.speed.build(s.root)));
        }
    }
    for (const question of questions) for (const s of state) s.ask.push(exec(s, s.tool.speed.ask(s.root, question)));
    for (let round = 0; round < rounds; round++) {
        for (const s of state) {
            const path = join(s.root, file), text = readFileSync(path, "utf8"), wanted = `${lang === "python" || lang === "rust" ? "bench_caller_" : "benchCaller"}${round}`;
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
    const out = {};
    for (const s of state) {
        out[s.id] = { build: summarize(s.build), ask: summarize(s.ask), fresh: summarize(s.fresh), served: summarize(await served(s.tool, s.root, questions)), ...(s.tool.speed.hook ? { hook: summarize(hookRuns(s, file, lang, called, rounds * 4)) } : {}) };
    }
    return out;
}

/** A top-level function that is called inside its own file. Every tool resolves those, so this times tools and does not grade them. */
function localCall({ definitions, refs, files, names, functions }, root) {
    const CALL_USE = 1;
    const local = new Set(refs.filter(([def, file, , use]) => use === CALL_USE && definitions[def][0] === file).map(([def]) => def));
    for (const def of local) {
        const [file, name, kind, line, ...overloads] = definitions[def];
        if (kind !== "function" || overloads.length || isTest(files[file]) || ["init", "main"].includes(names[name])) continue;
        if (functions[file].some(([start, end, own]) => own !== line && start < line && end >= line)) continue;
        const text = readFileSync(join(root, files[file]), "utf8").split("\n")[line - 1];
        if (/^(?:export |pub |async |def |func [A-Za-z]|function |fn |const )/.test(text)) return [files[file], names[name]];
    }
    throw new Error("no function to call");
}

/** Edits a file repeatedly and times the registered hook command, with the background service it starts by itself. */
function hookRuns({ tool, root }, file, lang, called, count) {
    const path = join(root, file), env = { ...tool.env, ...tool.speed.serverEnv }, runs = [];
    for (let n = 0; n <= count; n++) {
        const before = readFileSync(path, "utf8"), added = CALL[lang](called, 100 + n), tail = before.slice(-60);
        writeFileSync(path, before + added);
        const input = JSON.stringify({ session_id: `speed-${n}`, prompt_id: "p1", cwd: root, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: path, old_string: tail, new_string: tail + added }, tool_response: { filePath: path, oldString: tail, newString: tail + added, originalFile: before } });
        const { ms } = timed(tool.speed.hook, { cwd: root, env, input });
        if (n) runs.push({ ms }); // the first call starts the service
    }
    return runs;
}
