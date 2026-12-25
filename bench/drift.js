/**
 * Drift suite: after an edit, does the hook warn about code the edit broke, and stay quiet otherwise?
 *
 * Every edit goes through the real PostToolUse and Stop hooks. The type checker decided beforehand which other files
 * broke (bench/truth/drift.js). Three scores, kept apart because they answer different questions:
 *   warned:  edits that broke another file and got an explicit claim naming one of the broken files.
 *   claims:  files named in explicit claims that are broken (precision), and broken files that were named (recall).
 *   linked:  broken files mentioned anywhere in the output, including the plain list of callers and tests.
 * Settings, flags, routes and docs have their own table, labelled by hand from real commits without seeing any tool's
 * output (truth/data/text-links.json). There, only the files that mention the changed name are judged.
 * Files the checker cannot judge count neither way. A false alarm is any claim on an edit that broke nothing.
 *
 * The floor to beat is "vanished names": search the project for names the edit removed from the file.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { checkout } from "./corpus.js";
import * as plexer from "./tools/plexer.js";
import { applyLineChange, lineChange } from "./truth/edits.js";

const data = (file) => readFileSync(new URL(`./truth/data/${file}`, import.meta.url));

/** Checked edits plus the hand-labelled ones, whose settings, flags, routes and docs no type checker follows. */
export function loadEdits(name) {
    const { edits } = JSON.parse(gunzipSync(data(`drift-${name}.json.gz`)));
    const labelled = JSON.parse(data("text-links.json")).filter((entry) => entry.project === name).map(({ commit, file, labels }) => {
        const having = (label) => Object.keys(labels).filter((path) => labels[path] === label);
        return { kind: "text", commit, file, breaks: Object.fromEntries(having("stale").map((path) => [path, true])), unsure: having("unsure"), judged: Object.keys(labels) };
    });
    return [...edits, ...labelled];
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** What an agent would send: the changed lines with just enough context to be unique in the file. */
export function asEditCall(before, after) {
    const [head, removed, lines] = lineChange(before, after), a = before.split("\n");
    for (let context = 1; ; context++) {
        const from = Math.max(0, head - context), to = Math.min(a.length, head + removed + context);
        const old = a.slice(from, to).join("\n");
        if (before.indexOf(old) === before.lastIndexOf(old) || (from === 0 && to === a.length)) {
            return { old_string: old, new_string: [...a.slice(from, head), ...lines, ...a.slice(head + removed, to)].join("\n") };
        }
    }
}

const textOf = (payload) => {
    if (!payload?.trim()) return "";
    const json = JSON.parse(payload);
    return json.hookSpecificOutput?.additionalContext ?? json.reason ?? json.systemMessage ?? "";
};

/** Project files named in a text, by longest match so that `a/b.go` is not also counted as `b.go`. */
export function filesIn(text, files) {
    const found = new Set();
    for (const [token] of text.matchAll(/[\w@$+.-]+(?:\/[\w@$+.-]+)*\.[A-Za-z]+\b/g)) if (files.has(token)) found.add(token);
    return found;
}

export const claimLines = (text) => text.split("\n").filter((line) => line.includes("⚠")).join("\n");

/** Names on the removed lines that no longer occur in the file, and the other files that still contain them. */
export function vanishedNames(before, after, others) {
    const [head, removed] = lineChange(before, after);
    const left = new Set(after.match(/[A-Za-z_]\w{2,}/g));
    const gone = new Set((before.split("\n").slice(head, head + removed).join("\n").match(/[A-Za-z_]\w{2,}/g) ?? []).filter((name) => !left.has(name)));
    const found = new Set();
    if (gone.size) for (const [file, words] of others) for (const name of gone) if (words.has(name)) { found.add(file); break; }
    return found;
}

/** An even share of the edits: every kind of generated edit, and real edits that did and did not break something. */
function sampleOf(edits, limit) {
    const groups = Object.values(Object.groupBy(edits, (edit) => edit.kind ?? `real ${Object.keys(edit.breaks).length > 0}`));
    const picked = [];
    for (let i = 0; picked.length < Math.min(limit, edits.length); i++) for (const group of groups) if (group[i]) picked.push(group[i]);
    return picked.slice(0, limit);
}

/** Runs a share of one project's edits and returns a row per edit. */
export async function runDrift(name, { part = 0, parts = 1, limit } = {}) {
    const edits = limit ? sampleOf(loadEdits(name), limit) : loadEdits(name);
    // Forget the caller's environment, so no language server or user setting reaches the hooks.
    for (const key of Object.keys(process.env)) if (!/^(?:PLEXER_BENCH|LANG|TMPDIR)/.test(key)) delete process.env[key];
    Object.assign(process.env, plexer.env, { PLEXER_NO_DAEMON: "1" });
    const load = (path) => import(pathToFileURL(join(plexer.source, "src", path)));
    const { dispatchHostEvent } = await load("hooks/dispatch.js");
    const { buildGraph } = await load("graph/build.js");
    const root = checkout(name, `plexer-drift-${part}`);
        const age = new Map(git(root, "rev-list", "HEAD").trim().split("\n").map((sha, i) => [sha, i]));
    const order = [...edits.keys()].sort((a, b) => (edits[a].commit ? age.get(edits[a].commit) : -1) - (edits[b].commit ? age.get(edits[b].commit) : -1));
    // Neighbouring commits stay together, so a rebuild between them is small.
    const share = order.slice(Math.floor((order.length * part) / parts), Math.floor((order.length * (part + 1)) / parts));

    const rows = [];
    let at = null, files, words;
    for (const i of share) {
        const edit = edits[i], start = edit.commit ? `${edit.commit}^` : "main";
        if (start !== at) {
            git(root, "checkout", "-q", "-f", start);
            await buildGraph(root, { quiet: true });
            files = new Set(git(root, "ls-files").split("\n").filter(Boolean));
            words = null;
            at = start;
        }
        const path = join(root, edit.file), before = readFileSync(path, "utf8");
        const after = edit.commit ? git(root, "show", `${edit.commit}:${edit.file}`) : applyLineChange(before, edit.change);
        if (before === after) continue;
        const extension = edit.file.slice(edit.file.lastIndexOf("."));
        words ??= new Map([...files].filter((file) => file.endsWith(extension) && existsSync(join(root, file))).map((file) => [file, new Set(readFileSync(join(root, file), "utf8").match(/[A-Za-z_]\w{2,}/g))]));
        const others = new Map([...words].filter(([file]) => file !== edit.file));

        const session = { session_id: `bench-${name}-${i}`, prompt_id: "p1", cwd: root };
        const options = { sessionStore: new Map(), captureStdout: true, warmContracts: false, envFlags: {} };
        const call = asEditCall(before, after);
        writeFileSync(path, after);
        const began = performance.now();
        const reply = textOf(await dispatchHostEvent("post-edit", { ...session, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: path, ...call }, tool_response: { filePath: path, oldString: call.old_string, newString: call.new_string, originalFile: before } }, options));
        const ms = performance.now() - began;
        const stop = textOf(await dispatchHostEvent("stop", { ...session, hook_event_name: "Stop", stop_hook_active: false }, options));
        writeFileSync(path, before);

        const output = `${reply}\n${stop}`;
        const other = (set) => [...set].filter((file) => file !== edit.file);
        rows[i] = {
            kind: edit.kind ?? "real", harmless: edit.harmless ?? false, file: edit.file, commit: edit.commit,
            broken: Object.keys(edit.breaks), unsure: edit.unsure ?? [], judged: edit.judged, ownErrors: edit.ownErrors ?? false,
            claimed: other(filesIn(claimLines(output), files)), linked: other(filesIn(output, files)), search: [...vanishedNames(before, after, others)],
            bytes: Buffer.byteLength(reply) + Buffer.byteLength(stop), ms,
            languageServer: /\[lsp\]|lspVerified/.test(output),
        };
    }
    return rows.filter(Boolean);
}

/** Scores one way of answering (claimed, linked or search) over rows. */
export function scoreDrift(rows, field) {
    const total = { broke: 0, warned: 0, right: 0, wrong: 0, files: 0, quiet: 0, alarms: 0 };
    for (const row of rows) {
        const broken = new Set(row.broken), named = row.judged ? row[field].filter((file) => row.judged.includes(file)) : row[field];
        const right = named.filter((file) => broken.has(file)).length;
        // A checker that stopped at the edited file's own errors says nothing about the files it never reached.
        const judged = row.ownErrors ? 0 : named.filter((file) => !broken.has(file) && !row.unsure.includes(file)).length;
        total.right += right;
        total.wrong += judged;
        total.files += broken.size;
        if (broken.size) { total.broke++; if (right) total.warned++; } else if (!row.unsure.length && !row.ownErrors) { total.quiet++; if (named.length) total.alarms++; }
    }
    const share = (a, b) => (b ? a / b : null);
    return { ...total, warnedShare: share(total.warned, total.broke), precision: share(total.right, total.right + total.wrong), recall: share(total.right, total.files), alarmsPer100: total.quiet ? (100 * total.alarms) / total.quiet : null };
}
