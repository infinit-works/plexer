/**
 * Rebuilds the frozen answers of the drift suite: node bench/truth/drift.js [--generated] [project...]
 *
 * Two sources of edits, one judge. Real edits are the files of real commits, each applied alone to the commit's parent.
 * Generated edits come from edits.js. In both cases an edit breaks another file when the type checker reports an error
 * there that it did not report before. `--generated` keeps the real edits, which take most of the time.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { gunzipSync, gzipSync } from "node:zlib";
import { CACHE, checkout, CORPUS, pinnedCommit } from "../corpus.js";
import { loadAnswers } from "../graph.js";
import { CHECK } from "./checkers.js";
import { generateEdits, lineChange } from "./edits.js";
import { isTest, SOURCE } from "./files.js";
import { INSTALL } from "./graph.js";

/**
 * Real edits are searched newest first. Every one that breaks another file is kept, up to a limit. Few real edits do, so
 * only the newest of the others are kept, to measure false alarms. The file records how many were searched.
 */
const SEARCHED = 600,
    KEPT_BREAKS = 40,
    KEPT_OTHERS = 40,
    PER_KIND = 6,
    WORKERS = 4,
    ROUND = 24;

/**
 * When the edited file itself no longer compiles, cargo does not check the crates that depend on it, and other checkers may
 * skip code too. Such edits count what was found, but nothing else is held against a warning.
 */
const ownErrorsIn = (file, before, after) =>
    after.some((error) => error.startsWith(`${file}:`) && !before.includes(error)) ? { ownErrors: true } : {};

/** A line every working checker rejects. */
const CANARY = {
    typescript: "canaryUndefined;",
    python: "canary_undefined",
    go: "var _ = canaryUndefined",
    rust: "const CANARY: u8 = canary_undefined;",
    luau: ")canary(",
};

const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** Files other than the edited one with new errors, each with its first new line and message. */
function breaks(before, after, edited) {
    const known = new Set(before),
        out = {};
    for (const error of after) {
        const [place, message] = error.split("\t"),
            file = place.slice(0, place.lastIndexOf(":"));
        if (known.has(error) || file === edited) continue;
        out[file] ??= [Number(place.slice(file.length + 1)), message.slice(0, 100)];
    }
    return out;
}

function realCommits(root, lang) {
    const commits = [];
    for (const block of git(root, "log", "--no-merges", "--diff-filter=M", "--name-only", "--format=@%H", "HEAD")
        .split("@")
        .slice(1)) {
        const [sha, ...files] = block.split("\n").filter(Boolean);
        const sources = files.filter((file) => SOURCE[lang].test(file));
        const edited = sources.filter((file) => !isTest(file));
        // One-file commits cannot need a matching change elsewhere, and very large ones are mostly mechanical.
        if (edited.length && sources.length > 1 && sources.length <= 15) commits.push({ sha, files: edited });
    }
    return commits;
}

/**
 * A build takes up to an hour, so it saves its state and a restarted one continues. The key covers everything that decides
 * the result, so a changed rule starts afresh.
 */
function progressOf(name) {
    const inputs = ["drift.js", "checkers.js", "edits.js", "files.js", `data/graph-${name}.json.gz`].map((file) =>
        readFileSync(new URL(file, import.meta.url)),
    );
    const key = inputs
        .reduce((hash, bytes) => hash.update(bytes), createHash("sha256"))
        .update(pinnedCommit(name))
        .digest("hex")
        .slice(0, 16);
    const dir = join(CACHE, "progress"),
        file = join(dir, `drift-${name}-${key}.json`);
    mkdirSync(dir, { recursive: true });
    return {
        load: () =>
            existsSync(file)
                ? JSON.parse(readFileSync(file, "utf8"))
                : { edits: [], generated: 0, next: 0, searched: 0, broken: 0, others: 0, unreadable: 0 },
        save(state) {
            const { bavail, bsize } = statfsSync(dir);
            if (bavail * bsize < 5e9)
                throw new Error(`less than 5 GB of disk is free; make room and run this again to continue ${name}`);
            writeFileSync(`${file}.new`, JSON.stringify(state));
            renameSync(`${file}.new`, file);
        },
    };
}

export async function buildDrift(name, { generatedOnly = false } = {}) {
    const { lang } = CORPUS[name];
    const saved = generatedOnly ? JSON.parse(gunzipSync(readFileSync(driftFile(name)))) : null;
    const root = checkout(name, "truth-drift"),
        check = () => CHECK[lang](root);
    INSTALL[lang](root);
    const progress = progressOf(name),
        state = progress.load();

    const answers = loadAnswers(name),
        clean = check();
    const read = (file) => readFileSync(join(root, file), "utf8");
    for (const { after, definition, ...edit } of generateEdits({
        answers,
        lang,
        read,
        perKind: PER_KIND,
        isTest,
    }).slice(state.generated)) {
        const before = read(edit.file);
        writeFileSync(join(root, edit.file), after);
        const errors = check(),
            found = breaks(clean, errors, edit.file);
        writeFileSync(join(root, edit.file), before);
        // Files that use the definition but show no error may still be broken where the checker sees no types.
        const unsure = [
            ...new Set(answers.refs.filter((r) => r[0] === definition).map((r) => answers.files[r[1]])),
        ].filter((file) => file !== edit.file && !found[file]);
        state.edits.push({
            ...edit,
            name: answers.names[answers.definitions[definition][1]],
            change: lineChange(before, after),
            breaks: found,
            unsure: edit.harmless ? [] : unsure,
            ...ownErrorsIn(edit.file, clean, errors),
        });
        state.generated++;
        progress.save(state);
    }
    if (saved)
        return {
            ...saved,
            edits: [...state.edits.filter((edit) => !edit.commit), ...saved.edits.filter((edit) => edit.commit)],
        };

    return { project: name, commit: pinnedCommit(name), ...(await realEdits(name, state, progress)) };
}

/** Applies each source file of one commit alone to the commit's parent. Null when the checker cannot load that parent. */
function checkCommit(root, lang, { sha, files }) {
    const check = () => CHECK[lang](root),
        read = (file) => readFileSync(join(root, file), "utf8");
    git(root, "checkout", "-q", "-f", `${sha}^`);
    const present = files.filter((file) => existsSync(join(root, file)));
    if (!present.length) return null;
    const withText = (file, text) => {
        const before = read(file);
        writeFileSync(join(root, file), text);
        const errors = check();
        writeFileSync(join(root, file), before);
        return errors;
    };
    const base = check();
    // A checker that cannot load an old commit reports nothing, which must not read as "nothing broke".
    if (
        !withText(present[0], `${read(present[0])}\n${CANARY[lang]}\n`).some(
            (error) => error.startsWith(`${present[0]}:`) && !base.includes(error),
        )
    )
        return null;
    return present.map((file) => {
        const errors = withText(file, git(root, "show", `${sha}:${file}`));
        return { commit: sha, file, breaks: breaks(base, errors, file), ...ownErrorsIn(file, base, errors) };
    });
}

/** Commits are checked side by side in rounds, and counted in history order, so the result does not depend on speed. */
async function realEdits(name, state, progress) {
    const { lang } = CORPUS[name],
        commits = realCommits(checkout(name, "truth-drift"), lang);
    const workers = Array.from(
        { length: WORKERS },
        (_, id) => new Worker(new URL(import.meta.url), { workerData: { name, id } }),
    );
    const ask = (worker, commit) =>
        new Promise((resolve, reject) => {
            worker.once("message", resolve);
            worker.once("error", reject);
            worker.postMessage(commit);
        });
    while (state.next < commits.length && state.searched < SEARCHED && state.broken < KEPT_BREAKS) {
        const round = commits.slice(state.next, state.next + ROUND),
            queue = [...round.keys()],
            results = [];
        await Promise.all(
            workers.map(async (worker) => {
                while (queue.length) {
                    const i = queue.shift();
                    results[i] = await ask(worker, round[i]);
                    worker.removeAllListeners("error");
                }
            }),
        );
        for (const result of results) {
            if (state.searched >= SEARCHED || state.broken >= KEPT_BREAKS) break;
            if (!result) {
                state.unreadable++;
                continue;
            }
            for (const edit of result) {
                state.searched++;
                if (Object.keys(edit.breaks).length ? state.broken++ < KEPT_BREAKS : state.others++ < KEPT_OTHERS)
                    state.edits.push(edit);
            }
        }
        state.next += ROUND;
        progress.save(state);
    }
    await Promise.all(workers.map((worker) => worker.terminate()));
    const { searched, broken, unreadable, edits } = state;
    return { searched, broken, unreadable, edits };
}

export const driftFile = (name) => fileURLToPath(new URL(`data/drift-${name}.json.gz`, import.meta.url));

if (!isMainThread) {
    const { name, id } = workerData,
        { lang } = CORPUS[name],
        root = checkout(name, `truth-drift-${id}`);
    INSTALL[lang](root);
    parentPort.on("message", (commit) => parentPort.postMessage(checkCommit(root, lang, commit)));
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const generatedOnly = process.argv.includes("--generated");
    for (const name of process.argv.slice(2).filter((arg) => arg !== "--generated")) {
        const started = Date.now();
        const result = await buildDrift(name, { generatedOnly });
        writeFileSync(driftFile(name), gzipSync(JSON.stringify(result), { level: 9 }));
        const broke = (list) => `${list.filter((e) => Object.keys(e.breaks).length).length}/${list.length}`;
        console.log(
            `${name}: generated ${broke(result.edits.filter((e) => e.kind && !e.harmless))} break, harmless ${broke(result.edits.filter((e) => e.harmless))} break, real ${broke(result.edits.filter((e) => e.commit))} break, ${result.broken} breaks in ${result.searched} real edits searched, ${result.unreadable} commits the checker could not load, ${Math.round((Date.now() - started) / 1000)}s`,
        );
    }
}
