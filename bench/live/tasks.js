/** Real commits as tasks: how they are chosen, what the agent is asked, and how the project's own tests judge the result. */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
    chmodSync,
    cpSync,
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
import { dirname, join } from "node:path";
import { CACHE, checkout, CORPUS, fetchProject, pinnedCommit, repository } from "../corpus.js";
import { isTest, SOURCE } from "../truth/files.js";
import { endRun, inSandbox, newRun } from "./sandbox.js";

/** Commits looked at per project, tasks wanted, and how many of those change several files. */
const NEWEST = 600,
    WANTED = 9,
    SEVERAL = 5;
const WEEK = 7 * 24 * 60 * 60;
const TEST_TIMEOUT_MS = 10 * 60_000;

const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
const homeOf = (task) => join(CACHE, "live", task.commit.slice(0, 12));
const directHomeOf = (task) => join(CACHE, "live", "direct", task.commit.slice(0, 12));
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
    // TestFailGen... of cobra expect that a locked file cannot be written, but root can.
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

/* -------------------------------------------------------------------------- */
/* Non-root direct preparation, materialization, and test execution (`agy`)   */
/* -------------------------------------------------------------------------- */

function copyTreeReflink(src, dst) {
    mkdirSync(dirname(dst), { recursive: true });
    execFileSync("cp", ["-a", "--reflink=auto", src, dst], { stdio: ["ignore", "ignore", "pipe"] });
}

function runCommandAsync([command, ...args], { cwd, env, timeoutMs = TEST_TIMEOUT_MS }) {
    return new Promise((resolveDone) => {
        const child = spawn(command, args, {
            cwd,
            env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let killTimer = null;
        const timer = setTimeout(() => {
            timedOut = true;
            try {
                child.kill("SIGTERM");
            } catch {
                // Ignore
            }
            killTimer = setTimeout(() => {
                try {
                    child.kill("SIGKILL");
                } catch {
                    // Ignore
                }
            }, 5000);
            killTimer.unref?.();
        }, timeoutMs);
        timer.unref?.();

        child.stdout.setEncoding("utf8").on("data", (chunk) => {
            stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk) => {
            stderr += chunk;
        });
        child.on("error", (err) => {
            clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
            resolveDone({ status: 127, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
        });
        child.on("close", (status) => {
            clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
            resolveDone({ status: status ?? 1, stdout, stderr, timedOut });
        });
    });
}

async function ensureRepo(project) {
    if (!existsSync(join(CACHE, "repos", project, ".git"))) {
        await fetchProject(project);
    }
}

let pnpmInitPromise = null;

function resolvePnpmEntry(toolDir) {
    for (const rel of ["node_modules/pnpm/bin/pnpm.mjs", "node_modules/pnpm/bin/pnpm.cjs"]) {
        const candidate = join(toolDir, rel);
        if (existsSync(candidate)) return candidate;
    }
    return null;
}

function ensurePnpmWrapper(toolDir, entry) {
    const binDir = join(toolDir, "bin");
    const wrapper = join(binDir, "pnpm");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
        wrapper,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(entry)} "$@"\n`,
        "utf8",
    );
    chmodSync(wrapper, 0o755);
    return wrapper;
}

function ensurePnpmBin() {
    if (!pnpmInitPromise) {
        pnpmInitPromise = (async () => {
            const toolDir = join(CACHE, "tools", "pnpm");
            let entry = resolvePnpmEntry(toolDir);
            if (entry) return ensurePnpmWrapper(toolDir, entry);
            mkdirSync(join(CACHE, "tools"), { recursive: true });
            const stage = join(CACHE, "tools", `.pnpm-${process.pid}-${randomBytes(4).toString("hex")}`);
            mkdirSync(stage, { recursive: true });
            try {
                execFileSync("npm", ["install", "--prefix", stage, "--no-audit", "--no-fund", "pnpm"], {
                    stdio: ["ignore", "ignore", "pipe"],
                });
                try {
                    renameSync(stage, toolDir);
                } catch {
                    if (!resolvePnpmEntry(toolDir)) throw new Error(`failed to install pnpm at ${toolDir}`);
                    rmSync(stage, { recursive: true, force: true });
                }
            } catch (err) {
                rmSync(stage, { recursive: true, force: true });
                throw err;
            }
            entry = resolvePnpmEntry(toolDir);
            if (!entry) throw new Error(`pnpm entry script not found under ${toolDir}`);
            return ensurePnpmWrapper(toolDir, entry);
        })();
    }
    return pnpmInitPromise;
}

let zodDepsPromise = null;

function ensureZodDepsDir() {
    if (!zodDepsPromise) {
        zodDepsPromise = (async () => {
            const depsDir = join(CACHE, "live", "direct-shared", "zod-deps");
            if (existsSync(join(depsDir, "ready"))) return depsDir;
            await ensureRepo("zod");
            const pnpmBin = await ensurePnpmBin();
            mkdirSync(join(CACHE, "live", "direct-shared"), { recursive: true });
            const stage = join(
                CACHE,
                "live",
                "direct-shared",
                `.zod-deps-${process.pid}-${randomBytes(4).toString("hex")}`,
            );
            const repoStage = join(stage, "repo");
            mkdirSync(repoStage, { recursive: true });
            try {
                const src = repository("zod");
                const pin = pinnedCommit("zod");
                git(repoStage, "init", "-q");
                git(repoStage, "fetch", "-q", "--no-tags", "--update-shallow", src, git(src, "rev-parse", pin).trim());
                git(repoStage, "checkout", "-q", "-B", "main", "FETCH_HEAD");
                // Strip non-pnpm packageManager field in the throwaway staging copy so pnpm can install from pnpm-lock.yaml.
                const stagePkgPath = join(repoStage, "package.json");
                if (existsSync(stagePkgPath)) {
                    const pkg = JSON.parse(readFileSync(stagePkgPath, "utf8"));
                    if (pkg.packageManager && !String(pkg.packageManager).startsWith("pnpm@")) {
                        delete pkg.packageManager;
                        writeFileSync(stagePkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
                    }
                }
                const installEnv = {
                    ...process.env,
                    TMPDIR: "/var/tmp",
                    npm_config_manage_package_manager_versions: "false",
                    pnpm_config_manage_package_manager_versions: "false",
                    pnpm_config_package_manager_strict: "false",
                };
                try {
                    execFileSync(pnpmBin, ["install", "--frozen-lockfile", "--ignore-scripts"], {
                        cwd: repoStage,
                        env: installEnv,
                        stdio: ["ignore", "ignore", "pipe"],
                    });
                } catch {
                    execFileSync(pnpmBin, ["install", "--no-frozen-lockfile", "--fix-lockfile", "--ignore-scripts"], {
                        cwd: repoStage,
                        env: installEnv,
                        stdio: ["ignore", "ignore", "pipe"],
                    });
                }
                const outStage = join(stage, "out");
                mkdirSync(outStage, { recursive: true });
                const pkgDirs = existsSync(join(repoStage, "packages"))
                    ? readdirSync(join(repoStage, "packages")).map((name) => join("packages", name))
                    : [];
                for (const rel of [".", ...pkgDirs].map((name) => join(name, "node_modules"))) {
                    const from = join(repoStage, rel);
                    if (!existsSync(from)) continue;
                    copyTreeReflink(from, join(outStage, rel));
                }
                writeFileSync(join(outStage, "ready"), "");
                try {
                    renameSync(outStage, depsDir);
                } catch {
                    if (!existsSync(join(depsDir, "ready"))) throw new Error(`failed to stage zod deps at ${depsDir}`);
                }
            } finally {
                rmSync(stage, { recursive: true, force: true });
            }
            return depsDir;
        })();
    }
    return zodDepsPromise;
}

function attachZodNodeModules(depsDir, projectDir) {
    const pkgDirs = existsSync(join(depsDir, "packages"))
        ? readdirSync(join(depsDir, "packages")).map((name) => join("packages", name))
        : [];
    for (const rel of [".", ...pkgDirs].map((name) => join(name, "node_modules"))) {
        const from = join(depsDir, rel);
        const to = join(projectDir, rel);
        if (!existsSync(from)) continue;
        rmSync(to, { recursive: true, force: true });
        copyTreeReflink(from, to);
    }
}

function livePythonVenv() {
    const venv = join(CACHE, "tools", "live-python");
    if (!existsSync(join(venv, "bin", "python"))) {
        throw new Error(`live-python venv missing at ${venv}`);
    }
    return venv;
}

function ensurePythonDistInfo(project, workDir, runDir) {
    const metaRoot = join(runDir, "pymeta");
    let version = "0.0.0";
    const pyproject = join(workDir, "pyproject.toml");
    if (existsSync(pyproject)) {
        const match = /^\s*version\s*=\s*["']([^"']+)["']/m.exec(readFileSync(pyproject, "utf8"));
        if (match) version = match[1];
    }
    if (version === "0.0.0") {
        const initPy = join(workDir, "src", project, "__init__.py");
        if (existsSync(initPy)) {
            const match = /^\s*__version__\s*=\s*["']([^"']+)["']/m.exec(readFileSync(initPy, "utf8"));
            if (match) version = match[1];
        }
    }
    const distInfoDir = join(metaRoot, `${project}-${version}.dist-info`);
    mkdirSync(distInfoDir, { recursive: true });
    writeFileSync(
        join(distInfoDir, "METADATA"),
        `Metadata-Version: 2.1\nName: ${project}\nVersion: ${version}\n`,
        "utf8",
    );
    return metaRoot;
}

/** Build non-root toolchain environment variables for a materialized project run. */
export function toolchainDirectEnv(project, { workDir, runDir, offline = true } = {}) {
    if (project === "zod") {
        const pnpmDir = join(CACHE, "tools", "pnpm", "bin");
        const pathEntries = [join(workDir, "node_modules", ".bin")];
        if (existsSync(pnpmDir)) pathEntries.push(pnpmDir);
        return { PATH: pathEntries };
    }
    if (project === "click" || project === "flask") {
        const venv = livePythonVenv();
        const metaRoot = ensurePythonDistInfo(project, workDir, runDir);
        return {
            PATH: [join(venv, "bin")],
            VIRTUAL_ENV: venv,
            PYTHONPATH: `${join(workDir, "src")}:${metaRoot}`,
            PYTHONDONTWRITEBYTECODE: "1",
        };
    }
    if (project === "clap") {
        const home = homedir();
        return {
            PATH: [join(home, ".cargo", "bin")],
            CARGO_HOME: join(home, ".cargo"),
            RUSTUP_HOME: join(home, ".rustup"),
            CARGO_TARGET_DIR: join(runDir, "target"),
            CARGO_INCREMENTAL: "0",
            CARGO_PROFILE_DEV_DEBUG: "0",
            ...(offline ? { CARGO_NET_OFFLINE: "true" } : {}),
        };
    }
    if (project === "cobra" || project === "chi") {
        return {
            PATH: [],
            GOPROXY: offline ? "off" : "https://proxy.golang.org,direct",
            GOTOOLCHAIN: "local",
        };
    }
    return { PATH: [] };
}

function directTestCommand(project, files, projectDir, { noRun = false } = {}) {
    if (project === "zod") {
        return [join(projectDir, "node_modules", ".bin", "vitest"), "run", ...files];
    }
    if (project === "click" || project === "flask") {
        const venv = livePythonVenv();
        return [join(venv, "bin", "python"), "-m", "pytest", "-q", "-p", "no:cacheprovider", ...files];
    }
    if (project === "clap") {
        const dirs = [...new Set(files.map((file) => packageOf(projectDir, file)))];
        const flag = noRun ? "--no-run " : "";
        const cmd = (dirs.length ? dirs : ["."])
            .map((dir) =>
                dir === "." ? `cargo test ${flag}-q --features '${CLAP_FEATURES}'` : `cargo test ${flag}-q -p ${dir}`,
            )
            .join(" && ");
        return ["sh", "-c", cmd];
    }
    if (project === "cobra" || project === "chi") {
        return ["go", "test", ...new Set(files.map((file) => `./${dirname(file)}`))];
    }
    throw new Error(`unsupported project for direct test execution: ${project}`);
}

function buildDirectExecEnv(toolchainEnv = {}) {
    const { PATH: extraPath = [], ...rest } = toolchainEnv;
    const basePath = String(process.env.PATH || "/usr/local/bin:/usr/bin:/bin")
        .split(":")
        .filter(Boolean);
    return {
        ...process.env,
        ...rest,
        PATH: [...new Set([...extraPath, ...basePath])].join(":"),
        TMPDIR: "/var/tmp",
    };
}

const preparingDirect = new Map();

/** Prepare one task for non-root execution under `~/.cache/plexer-bench/live/direct/<commit12>`. */
export function prepareTaskDirect(task) {
    if (!preparingDirect.has(task.commit)) preparingDirect.set(task.commit, prepareDirect(task));
    return preparingDirect.get(task.commit);
}

async function prepareDirect(task) {
    const layer = directHomeOf(task);
    if (existsSync(join(layer, "ready"))) return layer;

    await ensureRepo(task.project);
    const zodDepsDir = task.project === "zod" ? await ensureZodDepsDir() : null;

    const stage = `${layer}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const stageProject = join(stage, "project");
    mkdirSync(stageProject, { recursive: true });
    try {
        const src = repository(task.project);
        const parentSha = git(src, "rev-parse", `${task.commit}^`).trim();
        git(stageProject, "init", "-q");
        git(stageProject, "fetch", "-q", "--no-tags", "--update-shallow", src, parentSha);
        git(stageProject, "checkout", "-q", "-B", "main", "FETCH_HEAD");
        writeFileSync(join(stageProject, ".git", "start"), `${parentSha}\n`);
        rmSync(join(stageProject, ".git", "FETCH_HEAD"), { force: true });
        rmSync(join(stageProject, ".git", "ORIG_HEAD"), { force: true });

        for (const [kind, files] of [
            ["tests", task.tests],
            ["files", task.files],
        ]) {
            for (const file of files) {
                const outPath = join(stage, "answer", kind, file);
                mkdirSync(dirname(outPath), { recursive: true });
                try {
                    writeFileSync(outPath, git(src, "show", `${task.commit}:${file}`));
                } catch {
                    rmSync(outPath, { force: true }); // Deleted by the commit.
                }
            }
        }

        if (task.project === "zod" && zodDepsDir) {
            attachZodNodeModules(zodDepsDir, stageProject);
        }

        if (task.project === "clap") {
            const sharedTarget = join(CACHE, "live", "direct-shared", "clap-target");
            const stageTarget = join(stage, "target");
            if (existsSync(sharedTarget)) {
                copyTreeReflink(sharedTarget, stageTarget);
            } else {
                mkdirSync(stageTarget, { recursive: true });
            }
            const warmEnv = buildDirectExecEnv(
                toolchainDirectEnv("clap", { workDir: stageProject, runDir: stage, offline: false }),
            );
            const warmCmd = directTestCommand("clap", task.tests, stageProject, { noRun: true });
            const warmRes = await runCommandAsync(warmCmd, { cwd: stageProject, env: warmEnv });
            if (warmRes.status !== 0) {
                throw new Error(
                    `clap pre-compile failed for ${task.commit.slice(0, 8)}: ${(warmRes.stdout + warmRes.stderr).slice(-1200)}`,
                );
            }
            if (!existsSync(sharedTarget)) {
                mkdirSync(dirname(sharedTarget), { recursive: true });
                const seedTmp = `${sharedTarget}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
                try {
                    copyTreeReflink(stageTarget, seedTmp);
                    renameSync(seedTmp, sharedTarget);
                } catch {
                    rmSync(seedTmp, { recursive: true, force: true });
                }
            }
        }

        writeFileSync(join(stage, "ready"), "");
        rmSync(layer, { recursive: true, force: true });
        mkdirSync(dirname(layer), { recursive: true });
        try {
            renameSync(stage, layer);
        } catch {
            if (!existsSync(join(layer, "ready"))) throw new Error(`failed to finalize prepared task at ${layer}`);
            rmSync(stage, { recursive: true, force: true });
        }
    } catch (err) {
        rmSync(stage, { recursive: true, force: true });
        throw err;
    }
    return layer;
}

/** Materialize an isolated per-run workspace copy under `runDir` without root or overlayfs. */
export function materializeRunDirect(task, runDir) {
    const layer = directHomeOf(task);
    if (!existsSync(join(layer, "ready"))) {
        throw new Error(`task ${task.commit.slice(0, 8)} is not prepared: call prepareTaskDirect first`);
    }
    const workDir = join(runDir, task.project);
    copyTreeReflink(join(layer, "project"), workDir);
    if (task.project === "clap" && existsSync(join(layer, "target"))) {
        copyTreeReflink(join(layer, "target"), join(runDir, "target"));
    }
    const env = toolchainDirectEnv(task.project, { workDir, runDir, offline: true });
    return { workDir, env };
}

/**
 * Put the commit's held-out tests in place inside `workDir` and run them non-root.
 * Restores any test files edited or added by the agent first so duplicate tests do not fail to compile.
 */
export async function runTestsDirect(task, workDir, { solved = false, env = null, runDir = dirname(workDir) } = {}) {
    const layer = directHomeOf(task);
    const answerDir = join(layer, "answer");
    const startSha = readFileSync(join(workDir, ".git", "start"), "utf8").trim();

    const diffOut = git(workDir, "diff", "--name-only", startSha);
    const untrackedOut = git(workDir, "ls-files", "-o", "--exclude-standard");
    const langRe = SOURCE[CORPUS[task.project].lang];
    const changedTests = [
        ...new Set(
            `${diffOut}\n${untrackedOut}`
                .split("\n")
                .map((line) => line.trim())
                .filter((file) => file && langRe.test(file) && isTest(file)),
        ),
    ];
    for (const file of changedTests) {
        try {
            git(workDir, "checkout", "-q", startSha, "--", file);
        } catch {
            rmSync(join(workDir, file), { force: true });
        }
    }

    const answerTestsDir = join(answerDir, "tests");
    if (existsSync(answerTestsDir)) {
        cpSync(answerTestsDir, workDir, { recursive: true, force: true });
    }
    if (solved) {
        const answerFilesDir = join(answerDir, "files");
        if (existsSync(answerFilesDir)) {
            cpSync(answerFilesDir, workDir, { recursive: true, force: true });
        }
        for (const file of task.files) {
            if (!existsSync(join(answerFilesDir, file))) {
                rmSync(join(workDir, file), { force: true });
            }
        }
    }

    const tcEnv = env ?? toolchainDirectEnv(task.project, { workDir, runDir, offline: true });
    const execEnv = buildDirectExecEnv(tcEnv);
    const cmd = directTestCommand(task.project, task.tests, workDir);
    const result = await runCommandAsync(cmd, { cwd: workDir, env: execEnv });
    return {
        passed: result.status === 0 && !result.timedOut,
        output: `${result.stdout}${result.stderr}`.slice(-4000),
    };
}

/** Why the tests cannot judge a task. They have to fail before the commit and pass after it, twice. */
async function whyUndecidable(task, { direct = false } = {}) {
    if (direct) {
        await prepareTaskDirect(task);
        for (const solved of [false, true, false, true]) {
            const runDir = mkdtempSync("/var/tmp/live-");
            try {
                const { workDir, env } = materializeRunDirect(task, runDir);
                const { passed } = await runTestsDirect(task, workDir, { solved, env, runDir });
                if (passed !== solved) {
                    return solved ? "its tests fail here even with the change" : "its tests pass without it";
                }
            } finally {
                rmSync(runDir, { recursive: true, force: true });
            }
        }
        return null;
    }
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
export async function findTasks(project, log = () => {}, opts = {}) {
    const { excludeCommits = new Set(), wanted = WANTED, several = SEVERAL, direct = false } = opts;
    if (direct) await ensureRepo(project);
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
            if (excludeCommits.has(task.commit) || chosen.includes(task) || refused.has(task) || isFollowUp(task))
                continue;
            const problem = await whyUndecidable(task, { direct });
            log(`${project} ${task.commit.slice(0, 8)} ${task.files.length} files: ${problem ?? "chosen"}`);
            if (problem) {
                rmSync(direct ? directHomeOf(task) : homeOf(task), { recursive: true, force: true });
                refused.add(task);
                continue;
            }
            chosen.push(task);
            count -= 1;
        }
    };
    const multi = commits.filter((task) => task.files.length > 1);
    await choose(multi, several);
    await choose(
        commits.filter((task) => task.files.length === 1),
        wanted - chosen.length,
    );
    await choose(multi, wanted - chosen.length);
    return chosen.sort((a, b) => b.time - a.time);
}
