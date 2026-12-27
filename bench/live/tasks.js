/** Real commits as tasks: how they are chosen, what Claude is asked, and how the project's own tests judge the result. */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CACHE, checkout, CORPUS, repository } from "../corpus.js";
import { isTest, SOURCE } from "../truth/files.js";
import { endRun, inSandbox, newRun } from "./sandbox.js";

/** Commits looked at per project, tasks wanted, and how many of those change several files. */
const NEWEST = 600,
    WANTED = 9,
    SEVERAL = 5;
const WEEK = 7 * 24 * 60 * 60;

const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
const homeOf = (task) => join(CACHE, "live", task.commit.slice(0, 12));
const truthOf = (project) => join(CACHE, "checkouts", "truth", project);

const REFERENCE = String.raw`(?:[\w-]+\/[\w.-]+)?(?:#\d+|\bGH-\d+\b)|https?:\/\/[^\s)>\]]+`,
    /** `(#12)`, `Fixes #12, #13` and the like say nothing without the issue. */
    MENTION = new RegExp(
        String.raw`\s*\((?:[^()\n]{0,20}\s)?(?:${REFERENCE})\)|\b(?:clos|fix|resolv)(?:e[sd]?|ing)?:?\s+(?:${REFERENCE})(?:(?:,| and)\s+(?:${REFERENCE}))*[.,;]?`,
        "gi",
    ),
    TRAILER = /^\s*(?:[a-z]+(?:-[a-z]+)*-by|cc|change-id|claude-session|pr-url|pull request|refs?|see also)\s*:/i;

/** The commit message without links, issue numbers and signatures. */
export function requestOf(message) {
    return message
        .replace(/<!--[\s\S]*?-->/g, "")
        .split(/\r?\n/)
        .filter((line) => !TRAILER.test(line))
        .map((line) =>
            line
                .replace(/\[([^\]]+)\]\(https?:[^)]+\)/g, "$1")
                .replace(MENTION, "")
                .replace(new RegExp(REFERENCE, "gi"), "an earlier change")
                .trimEnd(),
        )
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

export function commitsOf(project) {
    const { lang } = CORPUS[project];
    const log = git(
        repository(project),
        ...["log", "--no-merges", "--name-status", "--format=\x01%H\x02%ct\x02%B\x02", "-n", String(NEWEST), "HEAD"],
    );
    const tasks = [];
    for (const block of log.split("\x01").slice(1)) {
        const [commit, time, message, status] = block.split("\x02");
        const changes = status
            .trim()
            .split("\n")
            .map((line) => line.split("\t"))
            .filter(([, file]) => SOURCE[lang].test(file));
        const named = (kinds, wanted) =>
            changes.filter(([kind, file]) => kinds.includes(kind) && wanted(file)).map(([, file]) => file);
        const files = named("AMD", (file) => !isTest(file)),
            tests = named("AM", (file) => isTest(file) && !/^(?:docs|bench|_?examples|perf)/.test(file)),
            request = requestOf(message);
        const isUsable =
            files.length &&
            files.length <= 6 &&
            tests.length &&
            !/^(?:revert|reapply|reland)/i.test(message) &&
            request.split(/\s+/).length >= 8;
        if (isUsable) tasks.push({ project, commit, time: Number(time), request, files, tests });
    }
    return tasks;
}

/** A virtual environment without the project, which would be a later version of it. */
const python = (project, source) => ({
    env: { PATH: ["/root/venv/bin"], VIRTUAL_ENV: "/root/venv", PYTHONDONTWRITEBYTECODE: "1" },
    shared: () => {
        const layer = join(CACHE, "live", `python-${project}`),
            venv = join(layer, "home/venv");
        if (existsSync(layer)) return layer;
        cpSync(source(), venv, { recursive: true, verbatimSymlinks: true });
        const packages = join(venv, "lib", readdirSync(join(venv, "lib"))[0], "site-packages");
        writeFileSync(join(packages, `${project}.pth`), `/home/user/${project}/src\n`);
        for (const name of readdirSync(join(venv, "bin"))) {
            const path = join(venv, "bin", name),
                text = readFileSync(path, "latin1");
            if (text.startsWith("#!")) writeFileSync(path, text.replaceAll(source(), "/root/venv"), "latin1");
        }
        return layer;
    },
    test: (files) => ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", ...files],
});
const go = {
    env: { GOPROXY: "off", GOTOOLCHAIN: "local" },
    mounts: { "go/pkg/mod": "/root/go/pkg/mod" },
    // TestFailGen… of cobra expect that a locked file cannot be written, but root can.
    test: (files) => ["go", "test", "-skip", "TestFailGen", ...new Set(files.map((file) => `./${dirname(file)}`))],
};

/** What each project needs to run its tests, without the project itself. `PATH` and `mounts` are for the sandbox. */
const TOOLCHAIN = {
    zod: {
        shared: () => {
            const layer = join(CACHE, "live", "node-zod"),
                source = truthOf("zod");
            if (existsSync(layer)) return layer;
            const packages = readdirSync(join(source, "packages")).map((name) => join("packages", name));
            for (const dir of [".", ...packages].map((name) => join(name, "node_modules"))) {
                if (!existsSync(join(source, dir))) continue;
                mkdirSync(dirname(join(layer, "projects/zod", dir)), { recursive: true });
                execFileSync("cp", ["-al", join(source, dir), join(layer, "projects/zod", dir)]);
            }
            return layer;
        },
        test: (files) => ["node_modules/.bin/vitest", "run", ...files],
    },
    click: python("click", () => join(truthOf("click"), ".venv")),
    cobra: go,
    // Only for checking the setups.
    chi: go,
    flask: python("flask", () => join(CACHE, "tools", "live-python")),
    clap: {
        // Compiled files with debug information would take 4 GB per task.
        env: {
            PATH: ["/root/.cargo/bin"],
            CARGO_NET_OFFLINE: "true",
            CARGO_INCREMENTAL: "0",
            CARGO_PROFILE_DEV_DEBUG: "0",
        },
        mounts: { ".rustup": "/root/.rustup" },
        prepare: copyCrates,
        test: (files, projectDir) => [
            "sh",
            "-c",
            [...new Set(files.map((file) => packageOf(projectDir, file)))]
                .map((dir) => (dir === "." ? `cargo test -q --features '${CLAP_FEATURES}'` : `cargo test -q -p ${dir}`))
                .join(" && "),
        ],
    },
};
/** The features of `make test-full`, but not `unicode`, which needs a crate that this machine does not have. */
const CLAP_FEATURES = "deprecated derive cargo env string wrap_help unstable-ext";

function packageOf(projectDir, file) {
    let dir = dirname(file);
    while (dir !== "." && !existsSync(join(projectDir, dir, "Cargo.toml"))) dir = dirname(dir);
    return dir;
}

/** The crates that the task's own lock file names. The cache of this machine holds later versions of clap. */
function copyCrates(layer, projectDir) {
    const lock = readFileSync(join(projectDir, "Cargo.lock"), "utf8");
    const wanted = new Set(
        [...lock.matchAll(/name = "(.+)"\nversion = "(.+)"\nsource/g)].map(([, name, version]) => `${name}-${version}`),
    );
    const from = "/root/.cargo",
        to = join(layer, "home/.cargo");
    mkdirSync(to, { recursive: true });
    execFileSync("cp", ["-a", join(from, "bin"), join(to, "bin")]);
    mkdirSync(join(to, "registry"));
    execFileSync("cp", ["-al", join(from, "registry/index"), join(to, "registry/index")]);
    for (const kind of ["cache", "src"]) {
        for (const registry of readdirSync(join(from, "registry", kind))) {
            const target = join(to, "registry", kind, registry);
            mkdirSync(target, { recursive: true });
            for (const name of readdirSync(join(from, "registry", kind, registry))) {
                if (wanted.has(name.replace(/\.crate$/, "")))
                    execFileSync("cp", ["-al", join(from, "registry", kind, registry, name), join(target, name)]);
            }
        }
    }
}

const toolchain = (project) => {
    const { env = {}, mounts = {}, test, shared, prepare } = TOOLCHAIN[project];
    return { env, mounts, test, prepare, layers: shared ? [shared()] : [] };
};

const preparing = new Map();

/** The state before the commit, with everything the tests need. Its tests have run once, so compiled files are there. */
export function prepareTask(task) {
    if (!preparing.has(task.commit)) preparing.set(task.commit, prepare(task));
    return preparing.get(task.commit);
}

async function prepare(task) {
    const layer = homeOf(task),
        dir = join(layer, "projects", task.project);
    if (existsSync(join(layer, "ready"))) return layer;
    rmSync(layer, { recursive: true, force: true });
    mkdirSync(join(layer, "home"), { recursive: true });
    const start = checkout(task.project, "live", `${task.commit}^`);
    cpSync(start, dir, { recursive: true, verbatimSymlinks: true });
    rmSync(start, { recursive: true, force: true });
    writeFileSync(join(dir, ".git/start"), git(dir, "rev-parse", "HEAD"));
    rmSync(join(dir, ".git/FETCH_HEAD"), { force: true }); // It names the cache.
    toolchain(task.project).prepare?.(layer, dir);
    for (const [name, files] of [
        ["tests", task.tests],
        ["files", task.files],
    ])
        for (const file of files) {
            const path = join(layer, "answer", name, file);
            mkdirSync(dirname(path), { recursive: true });
            try {
                writeFileSync(path, git(repository(task.project), "show", `${task.commit}:${file}`));
            } catch {
                rmSync(path, { force: true }); // The commit deletes it.
            }
        }
    const run = newRun();
    const { layers, env, mounts, test } = toolchain(task.project);
    await inSandbox(
        run,
        [layer, ...layers],
        test(
            task.tests.filter((file) => existsSync(join(dir, file))),
            dir,
        ),
        {
            cwd: task.project,
            env,
            mounts,
        },
    );
    // What compiling left behind belongs to the start of every session.
    for (const [from, to] of [
        [join(run, "home.new"), join(layer, "home")],
        [join(run, "projects.new"), join(layer, "projects")],
    ])
        execFileSync("cp", ["-a", `${from}/.`, to]);
    for (const name of [".ccr", ...Object.keys(mounts)])
        rmSync(join(layer, "home", name), { recursive: true, force: true });
    endRun(run);
    writeFileSync(join(layer, "ready"), "");
    return layer;
}

/** The sandbox options and layers for one task. */
export const sandboxFor = (task) => {
    const { env, mounts, layers } = toolchain(task.project);
    return { layers: [homeOf(task), ...layers], options: { cwd: task.project, env, mounts, minutes: 10 } };
};

const shell = (script, ...args) => ["sh", "-c", script, "sh", ...args];

/**
 * Puts the commit's tests in place and runs them. Tests that Claude wrote or changed are taken back first, because two
 * tests of the same name do not compile.
 */
export async function testsPass(task, run, { solved = false } = {}) {
    const { layers, options } = sandboxFor(task),
        [layer] = layers;
    Object.assign(options, { mounts: { ...options.mounts, answer: join(layer, "answer") }, network: false });
    const { stdout } = await inSandbox(
        run,
        layers,
        shell('git diff --name-only "$(cat .git/start)"; git ls-files -o --exclude-standard'),
        options,
    );
    const changed = stdout.split("\n").filter((file) => SOURCE[CORPUS[task.project].lang].test(file) && isTest(file));
    const deleted = solved ? task.files.filter((file) => !existsSync(join(layer, "answer/files", file))) : [];
    const steps = [
        `for file in ${changed.map((file) => `'${file}'`).join(" ")}; do git checkout -q "$(cat .git/start)" -- "$file" 2>/dev/null || rm -f "$file"; done`,
        "cp -r /root/answer/tests/. .",
        solved ? `cp -r /root/answer/files/. .; rm -f ${deleted.map((file) => `'${file}'`).join(" ")}` : ":",
        'exec "$@"',
    ];
    const test = toolchain(task.project).test(task.tests, join(layer, "projects", task.project));
    const result = await inSandbox(run, layers, shell(steps.join("\n"), ...test), options);
    return { passed: result.status === 0, output: `${result.stdout}${result.stderr}`.slice(-4000) };
}

/** Why the tests cannot judge a task. They have to fail before the commit and pass after it, twice. */
async function whyUndecidable(task) {
    await prepareTask(task);
    for (const solved of [false, true, false, true]) {
        const run = newRun();
        const { passed } = await testsPass(task, run, { solved });
        endRun(run);
        if (passed !== solved) return solved ? "its tests fail here even with the change" : "its tests pass without it";
    }
    return null;
}

/** Newest first. Later commits to the same files within a week are follow-ups, not tasks of their own. */
export async function findTasks(project, log = () => {}) {
    const commits = commitsOf(project),
        chosen = [],
        refused = new Set();
    const isFollowUp = (task) =>
        chosen.some(
            (other) =>
                Math.abs(other.time - task.time) < WEEK && task.files.every((file) => other.files.includes(file)),
        );
    const choose = async (candidates, count) => {
        for (const task of candidates) {
            if (count <= 0) return;
            if (chosen.includes(task) || refused.has(task) || isFollowUp(task)) continue;
            const problem = await whyUndecidable(task);
            log(`${project} ${task.commit.slice(0, 8)} ${task.files.length} files: ${problem ?? "chosen"}`);
            if (problem) {
                rmSync(homeOf(task), { recursive: true, force: true });
                refused.add(task);
                continue;
            }
            chosen.push(task);
            count -= 1;
        }
    };
    const several = commits.filter((task) => task.files.length > 1);
    await choose(several, SEVERAL);
    await choose(
        commits.filter((task) => task.files.length === 1),
        WANTED - chosen.length,
    );
    await choose(several, WANTED - chosen.length);
    return chosen.sort((a, b) => b.time - a.time);
}
