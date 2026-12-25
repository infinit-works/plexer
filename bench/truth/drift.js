/**
 * Rebuilds the frozen answers of the drift suite: node bench/truth/drift.js [project...]
 *
 * Two sources of edits, one judge. Real edits are the files of real commits, each applied alone to the commit's parent.
 * Generated edits come from edits.js. In both cases an edit breaks another file when the type checker reports an error
 * there that it did not report before.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { checkout, CORPUS, pinnedCommit } from "../corpus.js";
import { loadAnswers } from "../graph.js";
import { CHECK } from "./checkers.js";
import { generateEdits, lineChange } from "./edits.js";
import { isTest, SOURCE } from "./files.js";
import { INSTALL } from "./graph.js";

/**
 * Real edits are searched newest first. Every one that breaks another file is kept, up to a limit. Few real edits do, so
 * only the newest of the others are kept, to measure false alarms. The file records how many were searched.
 */
const SEARCHED = 600, KEPT_BREAKS = 40, KEPT_OTHERS = 40, PER_KIND = 6;

/** A line every working checker rejects. */
const CANARY = { typescript: "canaryUndefined;", python: "canary_undefined", go: "var _ = canaryUndefined", rust: "const CANARY: u8 = canary_undefined;", luau: ")canary(" };

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** Files other than the edited one with new errors, each with its first new line and message. */
function breaks(before, after, edited) {
    const known = new Set(before), out = {};
    for (const error of after) {
        const [place, message] = error.split("\t"), file = place.slice(0, place.lastIndexOf(":"));
        if (known.has(error) || file === edited) continue;
        out[file] ??= [Number(place.slice(file.length + 1)), message.slice(0, 100)];
    }
    return out;
}

function realCommits(root, lang) {
    const commits = [];
    for (const block of git(root, "log", "--no-merges", "--diff-filter=M", "--name-only", "--format=@%H", "HEAD").split("@").slice(1)) {
        const [sha, ...files] = block.split("\n").filter(Boolean);
        const sources = files.filter((file) => SOURCE[lang].test(file));
        const edited = sources.filter((file) => !isTest(file));
        // One-file commits cannot need a matching change elsewhere, and very large ones are mostly mechanical.
        if (edited.length && sources.length > 1 && sources.length <= 15) commits.push({ sha, files: edited });
    }
    return commits;
}

export async function buildDrift(name) {
    const { lang } = CORPUS[name];
    const root = checkout(name, "truth-drift"), check = () => CHECK[lang](root);
    INSTALL[lang](root);
    const edits = [];

    const answers = loadAnswers(name), clean = check();
    const read = (file) => readFileSync(join(root, file), "utf8");
    for (const { after, definition, ...edit } of generateEdits({ answers, lang, read, perKind: PER_KIND, isTest })) {
        const before = read(edit.file);
        writeFileSync(join(root, edit.file), after);
        const found = breaks(clean, check(), edit.file);
        writeFileSync(join(root, edit.file), before);
        // Files that use the definition but show no error may still be broken where the checker sees no types.
        const unsure = [...new Set(answers.refs.filter((r) => r[0] === definition).map((r) => answers.files[r[1]]))].filter((file) => file !== edit.file && !found[file]);
        edits.push({ ...edit, name: answers.names[answers.definitions[definition][1]], change: lineChange(before, after), breaks: found, unsure: edit.harmless ? [] : unsure });
    }

    // A checker that cannot load an old commit reports nothing, which must not read as "nothing broke".
    const seesErrorsIn = (file, base) => {
        const before = read(file);
        writeFileSync(join(root, file), `${before}\n${CANARY[lang]}\n`);
        const seen = check().some((error) => error.startsWith(`${file}:`) && !base.includes(error));
        writeFileSync(join(root, file), before);
        return seen;
    };
    let searched = 0, broken = 0, others = 0, unreadable = 0;
    for (const { sha, files } of realCommits(root, lang)) {
        if (searched >= SEARCHED || broken >= KEPT_BREAKS) break;
        git(root, "checkout", "-q", "-f", `${sha}^`);
        const present = files.filter((file) => existsSync(join(root, file)));
        const base = check();
        if (!present.length || !seesErrorsIn(present[0], base)) { unreadable++; continue; }
        for (const file of present) {
            const before = read(file);
            writeFileSync(join(root, file), git(root, "show", `${sha}:${file}`));
            const errors = check();
            writeFileSync(join(root, file), before);
            searched++;
            const found = breaks(base, errors, file), breaking = Object.keys(found).length > 0;
            if (breaking ? broken++ >= KEPT_BREAKS : others++ >= KEPT_OTHERS) continue;
            // When the edited file itself no longer compiles, some checkers skip the code that depends on it.
            const ownErrors = errors.some((e) => e.startsWith(`${file}:`) && !base.includes(e));
            edits.push({ commit: sha, file, breaks: found, ...(ownErrors ? { ownErrors } : {}) });
        }
    }
    return { project: name, commit: pinnedCommit(name), searched, broken, unreadable, edits };
}

export const driftFile = (name) => fileURLToPath(new URL(`data/drift-${name}.json.gz`, import.meta.url));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    for (const name of process.argv.slice(2)) {
        const started = Date.now();
        const result = await buildDrift(name);
        writeFileSync(driftFile(name), gzipSync(JSON.stringify(result), { level: 9 }));
        const broke = (list) => `${list.filter((e) => Object.keys(e.breaks).length).length}/${list.length}`;
        console.log(`${name}: generated ${broke(result.edits.filter((e) => e.kind && !e.harmless))} break, harmless ${broke(result.edits.filter((e) => e.harmless))} break, real ${broke(result.edits.filter((e) => e.commit))} break, ${result.broken} breaks in ${result.searched} real edits searched, ${result.unreadable} commits the checker could not load, ${Math.round((Date.now() - started) / 1000)}s`);
    }
}
