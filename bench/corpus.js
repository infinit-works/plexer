/**
 * The pinned public projects every suite runs on.
 *
 * Sources live in a cache outside this repository. Each tool gets its own checkout, because tools write index files
 * that another tool would otherwise read. A checkout holds only the pinned commit and its ancestors, so no tool can
 * see later history.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CACHE = process.env.PLEXER_BENCH_CACHE ?? join(homedir(), ".cache", "plexer-bench");
export const CORPUS = JSON.parse(readFileSync(new URL("./corpus.lock.json", import.meta.url), "utf8"));
/** Commits of history kept per project. */
const HISTORY = 1000;

const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "gc.auto=0", "-c", "core.autocrlf=false", ...args], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 1 << 28,
    }).trim();

export function projects(set) {
    return Object.keys(CORPUS).filter((name) => CORPUS[name].set === set);
}

/** Path of a project's cached repository. Throws when it was never fetched, so a missing project cannot pass silently. */
export function repository(name) {
    const dir = join(CACHE, "repos", name);
    if (!existsSync(join(dir, ".git")))
        throw new Error(`benchmark project "${name}" is missing: run \`node bench/corpus.js\``);
    return dir;
}

/** Commit a project is pinned to. Packages become a one-commit repository. */
export const pinnedCommit = (name) => CORPUS[name].sha ?? git(repository(name), "rev-parse", "HEAD");

async function fetchPackage(entry, dir) {
    const response = await fetch(entry.url);
    if (!response.ok) throw new Error(`${entry.url}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== entry.sha256) throw new Error(`${entry.url}: checksum ${sha256} does not match the lock file`);
    const zip = entry.url.endsWith(".zip");
    const archive = join(dir, "..", `${sha256}.${zip ? "zip" : "tgz"}`);
    const unpacked = mkdtempSync(join(CACHE, "unpack-"));
    writeFileSync(archive, bytes);
    execFileSync(zip ? "unzip" : "tar", zip ? ["-q", archive, "-d", unpacked] : ["-xzf", archive, "-C", unpacked]);
    let root = unpacked;
    for (let entries = readdirSync(root); entries.length === 1; entries = readdirSync(root))
        root = join(root, entries[0]);
    renameSync(root, dir);
    rmSync(unpacked, { recursive: true, force: true });
    rmSync(archive);
    git(dir, "init", "-q");
    git(dir, "add", "-A", "-f");
    git(dir, "-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "commit", "-q", "-m", "Import package");
}

export async function fetchProject(name) {
    const entry = CORPUS[name];
    const dir = join(CACHE, "repos", name);
    if (existsSync(join(dir, ".git"))) return dir;
    mkdirSync(join(CACHE, "repos"), { recursive: true });
    if (entry.url) await fetchPackage(entry, dir);
    else {
        const partial = mkdtempSync(join(CACHE, "fetch-"));
        git(partial, "init", "-q");
        git(partial, "fetch", "-q", `--depth=${HISTORY}`, `https://github.com/${entry.repo}`, entry.sha);
        git(partial, "checkout", "-q", "--detach", entry.sha);
        renameSync(partial, dir);
    }
    git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
    return dir;
}

/** Creates (or resets) one tool's private checkout of a project at a commit and returns its path. */
export function checkout(name, tool, commit = pinnedCommit(name)) {
    const source = repository(name);
    const dir = join(CACHE, "checkouts", tool, name);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // A service of the last run may still write here.
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "fetch", "-q", "--no-tags", "--update-shallow", source, git(source, "rev-parse", commit).trim());
    git(dir, "checkout", "-q", "-B", "main", "FETCH_HEAD");
    rmSync(join(dir, ".git", "FETCH_HEAD"), { force: true });
    rmSync(join(dir, ".git", "logs"), { recursive: true, force: true });
    for (const remote of git(dir, "remote").split("\n").filter(Boolean)) git(dir, "remote", "remove", remote);
    return dir;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    for (const name of Object.keys(CORPUS)) console.log(`${name.padEnd(8)} ${await fetchProject(name)}`);
}
