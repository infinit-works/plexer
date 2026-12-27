/**
 * Runs a command where only one project exists. Linux as root only.
 *
 * Its home folder is /root and the project is in /home/user. This repository, the benchmark cache and other runs are
 * not there, nor are other processes. What the command writes goes to a layer of its own above the shared files.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

export const PROJECTS = "/home/user";
const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/** Copies of the tested projects that this machine has for other reasons. Some are newer than the task. */
const HIDDEN = [
    "/opt/node-tools/node_modules/zod",
    "/usr/local/lib/python3.13/dist-packages/click",
    "/usr/local/share/doc/git-lfs",
].filter(existsSync);

/** What a program needs to reach the network from here. */
const NETWORK = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
        /^(?:https?_proxy|no_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE)$/i.test(name),
    ),
);

/** Turns on 127.0.0.1, which is off in a new network. */
const LOOPBACK =
    "import fcntl, socket, struct; fcntl.ioctl(socket.socket(), 0x8914, struct.pack('16sh', b'lo', 0x1 | 0x40))";
const RUN = "/var/tmp/live-";

/** A place for what one run writes. */
export function newRun() {
    const dir = mkdtempSync(RUN);
    for (const name of ["home", "projects", "home.new", "projects.new", "home.work", "projects.work"])
        mkdirSync(join(dir, name));
    return dir;
}

/** Removes what a run wrote. */
export function endRun(run) {
    if (!/^\/var\/tmp\/live-\w{6}$/.test(run)) throw new Error(`not a run: ${run}`);
    rmSync(run, { recursive: true, force: true });
}

/**
 * `layers` are folders that hold `home` and `projects`, the first one on top. `mounts` maps places in the home folder to
 * folders that can be read there. Without `network`, ports are not shared with other runs either.
 */
export function inSandbox(
    run,
    layers,
    [command, ...args],
    { cwd, env = {}, mounts = {}, minutes = 10, network = true, onOutput } = {},
) {
    const overlay = (name) => {
        const lower = layers.map((layer) => join(layer, name)).filter(existsSync);
        const at = join(run, name);
        return `mount -t overlay overlay -o ${quote(`lowerdir=${lower.join(":")},upperdir=${at}.new,workdir=${at}.work`)} ${quote(at)}`;
    };
    const readOnly = Object.entries({ ".ccr": "/root/.ccr", ...mounts }).map(([to, from]) => {
        const at = quote(join(run, "home", to));
        return `mkdir -p ${at} && mount --rbind ${quote(from)} ${at} && mount -o remount,bind,ro ${at}`;
    });
    const script = [
        "set -e",
        "mount --make-rprivate /",
        overlay("home"),
        overlay("projects"),
        ...readOnly,
        ...HIDDEN.map((dir) => `mount -t tmpfs tmpfs ${dir}`),
        `mount --rbind ${quote(join(run, "home"))} /root`,
        `mount --rbind ${quote(join(run, "projects"))} ${PROJECTS}`,
        network ? ":" : `python3 -I -c ${quote(LOOPBACK)}`,
        "mount -t tmpfs tmpfs /tmp",
        "mount -t tmpfs tmpfs /var/tmp",
        `cd ${quote(join(PROJECTS, cwd))}`,
        `exec ${[command, ...args].map(quote).join(" ")}`,
    ].join("\n");
    const { PATH: path = [], ...others } = env,
        isolation = ["--mount", "--pid", ...(network ? [] : ["--net"])];
    const child = spawn("unshare", [...isolation, "--fork", "--mount-proc", "--kill-child", "sh", "-c", script], {
        env: {
            HOME: "/root",
            LANG: "C.UTF-8",
            PATH: [...path, "/usr/local/bin", "/opt/node22/bin", "/usr/local/go/bin", "/usr/bin", "/bin"].join(":"),
            ...NETWORK,
            ...others,
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    const result = { stdout: "", stderr: "", timedOut: false };
    const timer = setTimeout(() => {
        result.timedOut = true;
        child.kill("SIGKILL");
    }, minutes * 60_000);
    for (const name of ["stdout", "stderr"])
        child[name].setEncoding("utf8").on("data", (text) => {
            result[name] += text;
            onOutput?.(name, text);
        });
    return new Promise((done, fail) => {
        child.on("error", fail);
        child.on("close", (status) => {
            clearTimeout(timer);
            done({ status, ...result });
        });
    });
}
