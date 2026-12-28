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
 * Files the checker cannot judge or does not cover count neither way. A false alarm is any claim on an edit that broke nothing.
 *
 * A real change is sent as one Edit per changed place, as an agent would, and judged by all output up to the Stop hook.
 * The rival is a search: which other files contain a name that the edited file no longer declares?
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { CACHE, checkout, CORPUS, pinnedCommit, repository } from "./corpus.js";
import { codeOnly } from "./graph.js";
import { seededRng } from "./stats.js";
import { TOOLS } from "./tools/index.js";
import { COVERS } from "./truth/checkers.js";
import { SOURCE } from "./truth/files.js";
import { applyLineChange, lineChange } from "./truth/edits.js";

const data = (file) => readFileSync(new URL(`./truth/data/${file}`, import.meta.url));

export const loadDrift = (name) => JSON.parse(gunzipSync(data(`drift-${name}.json.gz`)));

/** Checked edits plus the hand-labelled ones, whose settings, flags, routes and docs no type checker follows. */
export function loadEdits(name) {
    const { edits } = loadDrift(name);
    const labelled = JSON.parse(data("text-links.json"))
        .filter((entry) => entry.project === name)
        .map(({ commit, file, token, labels }) => {
            const having = (label) => Object.keys(labels).filter((path) => labels[path] === label);
            return {
                kind: "text",
                commit,
                file,
                token,
                breaks: Object.fromEntries(having("stale").map((path) => [path, true])),
                unsure: having("unsure"),
                judged: Object.keys(labels),
            };
        });
    return [...edits, ...labelled];
}
const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** What an agent would send: the changed lines with just enough context to be unique in the file. */
export function asEditCall(before, after) {
    const [head, removed, lines] = lineChange(before, after),
        a = before.split("\n");
    for (let context = 1; ; context++) {
        const from = Math.max(0, head - context),
            to = Math.min(a.length, head + removed + context);
        const old = a.slice(from, to).join("\n");
        if (before.indexOf(old) === before.lastIndexOf(old) || (from === 0 && to === a.length)) {
            return {
                old_string: old,
                new_string: [...a.slice(from, head), ...lines, ...a.slice(head + removed, to)].join("\n"),
                start_line: from + 1,
                end_line: Math.max(from + 1, to),
            };
        }
    }
}

export const textOf = (payload) => {
    if (!payload?.trim()) return "";
    const json = JSON.parse(payload);
    if (Array.isArray(json.injectSteps)) {
        return json.injectSteps
            .map((step) => step?.systemMessage?.systemMessage ?? step?.systemMessage ?? "")
            .filter((text) => typeof text === "string" && text)
            .join("\n");
    }
    return json.hookSpecificOutput?.additionalContext ?? json.reason ?? json.systemMessage ?? "";
};

/** Project files named in a text, by longest match so that `a/b.go` is not also counted as `b.go`. */
export function filesIn(text, files) {
    const found = new Set();
    for (const [token] of text.matchAll(/[\w@$+.-]+(?:\/[\w@$+.-]+)*\.[A-Za-z]+\b/g))
        if (files.has(token)) found.add(token);
    return found;
}

/** Lines that say something is broken, with or without the warning sign. Files on other lines are only listed as linked. */
export const claimLines = (text) =>
    text
        .split("\n")
        .filter((line) => /⚠|still uses|contract break|\bstale\b|\bbroken\b|with \d+ of \d+ required args/i.test(line))
        .join("\n");

/**
 * Lines that claim stale text/artifact/config/flag/route drift, excluding code-level contract-break warnings.
 * Prevents legitimate code-break warnings from counting as false alarms on "fine" text-links labels.
 */
export const textClaimLines = (text) =>
    text
        .split("\n")
        .filter((line) => {
            if (/contract break|with \d+ of \d+ required args/i.test(line)) return false;
            if (/⚠\s*stale:|\bstale\b|still uses\b/i.test(line)) return true;
            if (/(?:^|\s)[\w@$+.-]+(?:\/[\w@$+.-]+)*\.[A-Za-z]+(?::L\d+)?\s+lacks\s+[^"'`\s]/.test(line)) return true;
            return false;
        })
        .join("\n");

/** Local variables and nested object keys are not declarations that other files can use. */
const DECLARED = [
    /\b(?:function|def|fn|class|type|interface|struct|enum|trait|static|mod|macro_rules!)\s+(?:mut\s+)?([A-Za-z_]\w*)/g,
    /^(?:export\s+|pub(?:\([^)]*\))?\s+)?(?:const|let|var|local)\s+(?:mut\s+|function\s+)?([A-Za-z_]\w*)/gm,
    /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/g,
    /\bfunction\s+(?:\w+[.:])+([A-Za-z_]\w*)/g,
    /^(?: {0,4}|\t)(?:(?:public|private|protected|static|async|readonly|pub(?:\([^)]*\))?)\s+)*([A-Za-z_]\w*)\??\s*(?::(?!:|=)|\([^)]*\)\s*(?::[^{]+)?\{)/gm,
    /^\t([A-Z]\w*)\s+[\w*[\]]/gm,
];
const declaredIn = (code) =>
    new Set(
        DECLARED.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1])).filter(
            (name) => name.length > 2,
        ),
    );

const filesWith = (names, others) =>
    new Set([...others].filter(([, words]) => names.some((name) => words.has(name))).map(([file]) => file));

/** The other files that contain a name which the edit stopped declaring. */
export function vanishedNames(before, after, others, lang) {
    const left = declaredIn(codeOnly(after, lang));
    return filesWith(
        [...declaredIn(codeOnly(before, lang))].filter((name) => !left.has(name)),
        others,
    );
}

/** The other files that contain a name declared on a line which the edit changed or removed. */
export function touchedNames(before, after, others, lang) {
    const left = Map.groupBy(codeOnly(after, lang).split("\n"), (line) => line);
    return filesWith(
        [
            ...declaredIn(
                codeOnly(before, lang)
                    .split("\n")
                    .filter((line) => !left.get(line)?.pop())
                    .join("\n"),
            ),
        ],
        others,
    );
}

/** A fixed random sample: half real edits, half generated, each spread evenly over its groups. */
export function sampleOf(edits, limit) {
    const random = seededRng(20261225);
    const spread = (list) => {
        const groups = Object.values(
            Object.groupBy(list, (edit) => edit.kind ?? `real ${Object.keys(edit.breaks).length > 0}`),
        ).map((group) =>
            group
                .map((edit) => [random(), edit])
                .sort((a, b) => a[0] - b[0])
                .map(([, edit]) => edit),
        );
        return Array.from({ length: Math.max(0, ...groups.map((group) => group.length)) }, (_, i) =>
            groups.map((group) => group[i]).filter(Boolean),
        ).flat();
    };
    const real = spread(edits.filter((edit) => edit.commit)),
        made = spread(edits.filter((edit) => !edit.commit));
    const fromReal = Math.min(real.length, Math.max(Math.ceil(limit / 2), limit - made.length));
    return [...real.slice(0, fromReal), ...made.slice(0, limit - fromReal)];
}

/** The texts an agent would pass through when it makes a commit's changes to a file one place at a time. */
export function stepsOf(before, after, diff) {
    const texts = [before],
        a = before.split("\n"),
        b = after.split("\n");
    const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(
        ([, from, removed = 1, to, added = 1]) => ({
            from: Number(from) - (Number(removed) ? 1 : 0),
            removed: Number(removed),
            to: Number(to) - (Number(added) ? 1 : 0),
            added: Number(added),
        }),
    );
    // From the end of the file, so that earlier line numbers stay valid.
    for (const { from, removed, to, added } of hunks.reverse()) {
        a.splice(from, removed, ...b.slice(to, to + added));
        texts.push(a.join("\n"));
    }
    if (texts.at(-1) !== after) texts.push(after);
    return texts;
}

/**
 * How an edit reaches the disk: by Claude's Edit tool, by a script in the shell, by a script whose command goes on
 * long enough that Plexer has read the new code before its hook runs, or through Antigravity's hooks
 * (`replace_file_content` / `run_command`, without `originalFile`).
 */
export const WAYS = ["tool", "script", "script and tests", "agy-tool", "agy-script"];

/** Sends hook events of one session and returns what each says. */
function hooksFor(dispatchHostEvent, session) {
    const options = { sessionStore: new Map(), captureStdout: true, warmContracts: false, envFlags: {} };
    return async (event, input) => textOf(await dispatchHostEvent(event, { ...session, ...input }, options));
}

async function editByTool(send, path, texts) {
    const replies = [];
    for (let step = 1; step < texts.length; step++) {
        const originalFile = texts[step - 1],
            call = asEditCall(originalFile, texts[step]);
        writeFileSync(path, texts[step]);
        replies.push(
            await send("post-edit", {
                hook_event_name: "PostToolUse",
                tool_name: "Edit",
                tool_input: { file_path: path, old_string: call.old_string, new_string: call.new_string },
                tool_response: {
                    filePath: path,
                    oldString: call.old_string,
                    newString: call.new_string,
                    originalFile,
                },
            }),
        );
    }
    return replies;
}

/** A script makes all changes at once, and its command does not say which file it writes. */
async function editByScript(send, path, after, meanwhile) {
    const call = { tool_name: "Bash", tool_use_id: "edit", tool_input: { command: "python3 /tmp/edit.py" } };
    await send("pre-tool-use", { hook_event_name: "PreToolUse", ...call });
    writeFileSync(path, after);
    await meanwhile();
    const tool_response = { stdout: "", stderr: "", interrupted: false };
    return [await send("post-tool-use", { hook_event_name: "PostToolUse", ...call, tool_response })];
}

/** Antigravity edit replay: `replace_file_content` without `originalFile`, draining advisories on `agy-pre-invocation`. */
async function editByAgyTool(send, path, texts) {
    await send("agy-pre-invocation", { prompt: "Apply the requested edit." });
    const replies = [];
    for (let step = 1; step < texts.length; step++) {
        const call = asEditCall(texts[step - 1], texts[step]);
        const payload = {
            toolCall: {
                name: "replace_file_content",
                args: {
                    TargetFile: path,
                    StartLine: call.start_line,
                    EndLine: call.end_line,
                    TargetContent: call.old_string,
                    ReplacementContent: call.new_string,
                    AllowMultiple: false,
                },
            },
        };
        await send("agy-pre-tool", payload);
        writeFileSync(path, texts[step]);
        await send("agy-post-tool", payload);
        replies.push(await send("agy-pre-invocation", {}));
    }
    return replies;
}

/** Antigravity shell-script replay: `run_command` without `originalFile`, draining advisories on `agy-pre-invocation`. */
async function editByAgyScript(send, root, path, after) {
    await send("agy-pre-invocation", { prompt: "Apply the requested edit." });
    const pre = {
        tool_use_id: "edit",
        toolCall: { name: "run_command", args: { CommandLine: "python3 /tmp/edit.py", Cwd: root } },
    };
    await send("agy-pre-tool", pre);
    writeFileSync(path, after);
    await send("agy-post-tool", {
        ...pre,
        toolCall: { ...pre.toolCall, output: { exitCode: 0, text: "" } },
    });
    return [await send("agy-pre-invocation", {})];
}

/** Runs a share of one project's edits and returns a row per edit and way. */
export async function runDrift(name, { tool = "plexer", part = 0, parts = 1, limit, ways = WAYS } = {}) {
    const plexer = TOOLS[tool];
    const edits = limit ? sampleOf(loadEdits(name), limit) : loadEdits(name);
    const tmpDir = join(CACHE, "tmp", `${tool}-drift-${part}`);
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });
    // Forget the caller's environment, so no language server or user setting reaches the hooks.
    for (const key of Object.keys(process.env)) if (!/^(?:PLEXER_BENCH|LANG)/.test(key)) delete process.env[key];
    Object.assign(process.env, plexer.env, { TMPDIR: tmpDir, PLEXER_NO_DAEMON: "1" });
    const load = (path) => import(pathToFileURL(join(plexer.source, "src", path)));
    const { dispatchHostEvent } = await load("hooks/dispatch.js");
    const { buildGraph } = await load("graph/build.js");
    // Plexer loads its syntax checker in the background after the first edit, so without this the first notes depend on
    // how busy the machine is.
    const { warmAstSlopModule } = await load("hooks/engine/ast-guard.js"),
        { warmGrammars, warmAstGuardGrammars, warmHealthGrammars } = Object.assign(
            {},
            ...(await Promise.all(
                ["graph/grammars.js", "graph/ast-guard.js", "health/ast-slop.js"].map((path) =>
                    load(path).catch(() => ({})),
                ),
            )),
        );
    const samples = [...new Set(edits.map((edit) => edit.file))].filter(
        (file, i, all) => all.findIndex((other) => extname(other) === extname(file)) === i,
    );
    await Promise.all([
        warmAstSlopModule(),
        ...(warmGrammars ? [warmGrammars] : [warmAstGuardGrammars, warmHealthGrammars]).map((warm) => warm(samples)),
    ]); // the older one has two functions for it
    const { lang } = CORPUS[name],
        source = repository(name),
        pinned = pinnedCommit(name),
        age = new Map(
            git(source, "rev-list", "HEAD")
                .trim()
                .split("\n")
                .map((sha, i) => [sha, i]),
        );
    const order = [...edits.keys()].sort(
        (a, b) => (edits[a].commit ? age.get(edits[a].commit) : -1) - (edits[b].commit ? age.get(edits[b].commit) : -1),
    );
    // Neighbouring commits stay together, so a rebuild between them is small. Real edits need one each, so they weigh more.
    const cost = order.map((i) => (edits[i].commit ? 8 : 1)),
        total = cost.reduce((a, b) => a + b, 0);
    let spent = 0;
    const share = order.filter((_, n) => {
        const mine = Math.floor((spent / total) * parts) === part;
        spent += cost[n];
        return mine;
    });

    const rows = [];
    let root = null,
        at = null,
        files,
        words;
    for (const i of share) {
        const edit = edits[i],
            start = edit.commit ? `${edit.commit}^` : pinned;
        if (start !== at) {
            // Fresh parent-only checkout: strips future commits, refs, reflogs, and FETCH_HEAD from .git.
            root = checkout(name, `${tool}-drift-${part}`, start);
            files = new Set(git(root, "ls-files").split("\n").filter(Boolean));
            words = null;
            at = start;
        }
        const path = join(root, edit.file),
            before = readFileSync(path, "utf8");
        const after = edit.commit
            ? git(source, "show", `${edit.commit}:${edit.file}`)
            : applyLineChange(before, edit.change);
        if (before === after) continue;
        words ??= new Map(
            [...files]
                .filter((file) => SOURCE[lang].test(file) && existsSync(join(root, file)))
                .map((file) => [file, new Set(readFileSync(join(root, file), "utf8").match(/[A-Za-z_]\w{2,}/g))]),
        );
        const others = new Map([...words].filter(([file]) => file !== edit.file));

        const texts = edit.commit
            ? stepsOf(before, after, git(source, "diff", "-U0", `${edit.commit}^`, edit.commit, "--", edit.file))
            : [before, after];
        for (const by of ways) {
            // Every edit starts from a graph of the unedited code. Plexer rebuilds in the background when a turn ends, so
            // wait for that.
            await buildGraph(root, { quiet: true, lockTimeoutMs: 120_000 });
            const isAgy = by.startsWith("agy-");
            const send = hooksFor(
                dispatchHostEvent,
                isAgy
                    ? { conversationId: `bench-${name}-${i}-${by}`, workspacePaths: [root], cwd: root }
                    : { session_id: `bench-${name}-${i}-${by}`, prompt_id: "p1", cwd: root },
            );
            const replies =
                by === "tool"
                    ? await editByTool(send, path, texts)
                    : by === "agy-tool"
                      ? await editByAgyTool(send, path, texts)
                      : by === "agy-script"
                        ? await editByAgyScript(send, root, path, after)
                        : await editByScript(send, path, after, async () => {
                              if (by === "script and tests")
                                  await buildGraph(root, { quiet: true, lockTimeoutMs: 120_000 });
                          });
            const stop = isAgy
                ? await send("agy-stop", {
                      terminationReason: "NO_TOOL_CALL",
                      fullyIdle: true,
                      continuationActive: false,
                      executionNum: 0,
                  })
                : await send("stop", { hook_event_name: "Stop", stop_hook_active: false });
            writeFileSync(path, before);
            rows.push({ by, ...judge(edit, { replies, stop, files, others, before, after, lang, name }) });
        }
    }
    return rows;
}

/**
 * What Plexer claimed and listed after an edit, next to what broke and what the searches would name.
 * Separates final-state claims (last edit step + Stop hook) from transient intermediate hunk claims,
 * and filters code-break warnings out of text-links claims.
 */
export function judge(edit, { replies, stop, files, others, before, after, lang, name }) {
    const intermediate = replies.slice(0, -1),
        finalReply = replies.at(-1) ?? "";
    const output = [...replies, stop].join("\n");
    const isText = edit.kind === "text";
    const claims = isText
        ? [textClaimLines(finalReply), textClaimLines(stop)].filter(Boolean).join("\n")
        : [claimLines(finalReply), stop].filter(Boolean).join("\n");
    const transientText = intermediate
        .map(isText ? textClaimLines : claimLines)
        .filter(Boolean)
        .join("\n");
    // The same servers produce the correct answers, so their help would be Plexer copying them.
    if (/\[lsp\]|lspVerified/.test(output)) throw new Error(`a language server answered for ${name} ${edit.file}`);
    const other = (set) => [...set].filter((file) => file !== edit.file),
        judged = (set) => other(set).filter((file) => edit.judged || COVERS[lang].test(file));
    const claimed = judged(filesIn(claims, files)),
        claimedSet = new Set(claimed);
    const transient = judged(filesIn(transientText, files)).filter((file) => !claimedSet.has(file));
    return {
        kind: edit.kind ?? "real",
        harmless: edit.harmless ?? false,
        file: edit.file,
        commit: edit.commit,
        broken: Object.keys(edit.breaks),
        unsure: edit.unsure ?? [],
        judged: edit.judged,
        ownErrors: edit.ownErrors ?? false,
        claimed,
        transient,
        linked: judged(filesIn(output, files)),
        search: judged(vanishedNames(before, after, others, lang)),
        touched: judged(touchedNames(before, after, others, lang)),
        unjudged: other(filesIn(claims, files)).filter((file) => !edit.judged && !COVERS[lang].test(file)).length,
        bytes: Buffer.byteLength(output.trim()),
        note: output.trim(),
    };
}

/** Scores one way of answering (claimed, linked or search) over rows. */
export function scoreDrift(rows, field) {
    const total = { broke: 0, warned: 0, right: 0, sure: 0, wrong: 0, files: 0, quiet: 0, alarms: 0 };
    for (const row of rows) {
        const broken = new Set(row.broken),
            named = row.judged ? row[field].filter((file) => row.judged.includes(file)) : row[field];
        const right = named.filter((file) => broken.has(file)).length;
        // A checker that stopped at the edited file's own errors says nothing about the files it never reached, so such an
        // edit does not count for precision at all.
        if (!row.ownErrors) {
            total.sure += right;
            total.wrong += named.filter((file) => !broken.has(file) && !row.unsure.includes(file)).length;
        }
        total.right += right;
        total.files += broken.size;
        if (broken.size) {
            total.broke++;
            if (right) total.warned++;
        } else if (!row.unsure.length && !row.ownErrors) {
            total.quiet++;
            if (named.length) total.alarms++;
        }
    }
    const share = (a, b) => (b ? a / b : null);
    return {
        ...total,
        warnedShare: share(total.warned, total.broke),
        precision: share(total.sure, total.sure + total.wrong),
        recall: share(total.right, total.files),
        alarmsPer100: total.quiet ? (100 * total.alarms) / total.quiet : null,
    };
}
