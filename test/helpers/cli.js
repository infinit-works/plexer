import { runCli } from "../../src/cli/cli-main.js";

/** Runs a command in this process and returns what it prints. */
export async function captureRunCli(args, cwd, extraIo = {}) {
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
        await runCli(["node", "plexer", ...args], {
            isCaptured: true,
            cwd,
            writeOut: (s) => {
                stdout += String(s);
            },
            writeErr: (s) => {
                stderr += String(s);
            },
            exit: (code = 0) => {
                const err = new Error(`EXIT:${code}`);
                err.exitCode = Number(code) || 0;
                throw err;
            },
            ...extraIo,
        });
    } catch (err) {
        if (err && typeof err.exitCode === "number") exitCode = err.exitCode;
        else throw err;
    }
    return { exitCode, stdout, stderr };
}
