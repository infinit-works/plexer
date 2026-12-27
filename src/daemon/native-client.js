/**
 * The background process's side of the C client (src/native/plexer-shim.c).
 *
 * The client only copies bytes, so every decision is made here. It sends one line, `plexer-client 1 <length>`, and
 * then that many bytes: strings that end with a zero byte. The answer is one of these lines:
 *   use-node                       Node.js runs the command. The client's input is still unread, or it is kept.
 *   need-input                     The client sends `<length>` in a line and then its whole input.
 *   done <code> <length> <length>  Exit code, then what goes to the output and to the error output.
 */
import { batchNeedsStdin, batchPayloadBypassesDaemon, runsInDaemon, sessionIdFrom } from "../cli/daemon-rules.js";
import hookRules from "../hooks/client-rules.cjs";

const GREETING = "plexer-client 1 ";
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_INPUT_BYTES = 64 * 1024 * 1024;

export const isNativeClient = (chunk) => chunk.toString("latin1", 0, GREETING.length) === GREETING;

/** Reads lines and byte counts from a connection. */
function reader(conn, first) {
    let held = first;
    const more = conn[Symbol.asyncIterator]();
    const next = async () => {
        const { value, done } = await more.next();
        if (done) throw new Error("the client left");
        return value;
    };
    return {
        async line() {
            let end;
            while ((end = held.indexOf(10)) < 0) {
                if (held.length > 100) throw new Error("not a line");
                held = Buffer.concat([held, await next()]);
            }
            const line = held.toString("latin1", 0, end);
            held = held.subarray(end + 1);
            return line;
        },
        async bytes(count, limit) {
            if (!(count <= limit)) throw new Error(`${count} bytes are too many`);
            const parts = [held];
            for (let size = held.length; size < count; size += parts.at(-1).length) parts.push(await next());
            const all = Buffer.concat(parts);
            held = all.subarray(count);
            return all.toString("utf8", 0, count);
        },
    };
}

function parseRequest(text) {
    const [token, hash, root, cwd, terminal, count, ...rest] = text.split("\0");
    const argv = rest.slice(0, Number(count));
    const env = Object.fromEntries(
        rest.slice(argv.length, -1).map((entry) => {
            const at = entry.indexOf("=");
            return [entry.slice(0, at), entry.slice(at + 1)];
        }),
    );
    return { token, hash, root, cwd, terminal: terminal === "1", argv, env };
}

function parseInput(text) {
    try {
        const input = JSON.parse(text);
        return input && typeof input === "object" && !Array.isArray(input) ? input : {};
    } catch {
        return {};
    }
}

async function answerHook({ argv, cwd, env, root }, text, service) {
    const [, event, script] = argv,
        input = parseInput(text),
        neutral = hookRules.neutralAnswer(event);
    if (hookRules.isUnwatchedTool(event, input) || hookRules.isDuplicateSetup({ event, script, input, env, cwd }))
        return { exitCode: 0, stdout: neutral };
    const request = { event, parsedInput: input, version: service.version, pkgRoot: root, env, cwd };
    const { stdout } = await service.answer(hookRules.buildHookRequest(request)).catch(() => ({}));
    return { exitCode: 0, stdout: stdout ? stdout.replace(/\n?$/, "\n") : neutral };
}

export async function serveNativeClient(conn, first, service) {
    const input = reader(conn, first);
    const length = Number((await input.line()).slice(GREETING.length));
    const request = parseRequest(await input.bytes(length, MAX_REQUEST_BYTES)),
        { argv, cwd, env } = request,
        isHook = argv[0] === "--hook";
    if (!service.accepts(request) || !(isHook || runsInDaemon(argv, env))) return void conn.end("use-node\n");

    let text;
    if (isHook || batchNeedsStdin(argv, request.terminal)) {
        conn.write("need-input\n");
        text = await input.bytes(Number(await input.line()), MAX_INPUT_BYTES);
    }
    if (!isHook && batchPayloadBypassesDaemon(argv, text)) return void conn.end("use-node\n");
    const { exitCode, stdout, stderr } = isHook
        ? await answerHook(request, text, service)
        : await service.answer({ type: "cli", argv, cwd, sessionId: sessionIdFrom(env), stdinText: text });
    const out = Buffer.from(stdout ?? ""),
        err = Buffer.from(stderr ?? "");
    conn.end(Buffer.concat([Buffer.from(`done ${exitCode ?? 0} ${out.length} ${err.length}\n`), out, err]));
}
