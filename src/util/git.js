import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/** Run git in `root`, or return null when git fails (not a repo, unknown ref). */
export function git(root, args, timeoutMs = 30_000) {
    const res = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...args], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeoutMs,
    });
    if (res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
    return res.stdout;
}

const resolveRelOrAbs = (base, target) => (isAbsolute(target) ? resolve(target) : resolve(base, target));
const HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

function isSafeGitRefName(ref) {
    if (!ref || typeof ref !== "string" || !ref.startsWith("refs/")) return false;
    if (/[\0-\x1f\x7f\\:?*[\s~^]/.test(ref) || ref.endsWith("/") || ref.endsWith(".") || ref.endsWith(".lock"))
        return false;
    return !ref.split("/").some((seg) => !seg || seg === "." || seg === "..");
}

function isRealContained(baseDir, candidatePath) {
    try {
        const realBase = realpathSync(baseDir);
        const realCand = realpathSync(candidatePath);
        const rel = relative(realBase, realCand);
        return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
    } catch {
        return false;
    }
}

/** Parse a `.git` file pointer (`gitdir: ...`) and optional `commondir` into resolved paths. */
export function readGitFilePointer(repoRoot) {
    const dotGit = join(repoRoot, ".git");
    const st = lstatSync(dotGit, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    const line = readFileSync(dotGit, "utf8")
        .split(/\r?\n/)
        .find((l) => l.startsWith("gitdir:"));
    if (!line) return null;
    const target = line.slice(7).trim();
    if (!target || target.includes("\0")) return null;
    const gitDir = resolveRelOrAbs(repoRoot, target);
    const commonPath = join(gitDir, "commondir");
    let commonDir = null;
    const commonSt = lstatSync(commonPath, { throwIfNoEntry: false });
    if (commonSt && !commonSt.isSymbolicLink() && commonSt.isFile()) {
        let commonRel = "";
        try {
            commonRel = readFileSync(commonPath, "utf8").trim();
        } catch (err) {
            if (err?.code !== "ENOENT" && err?.code !== "EISDIR") throw err;
        }
        if (commonRel && !commonRel.includes("\0")) {
            const resolvedCommon = resolveRelOrAbs(gitDir, commonRel);
            if (statSync(resolvedCommon, { throwIfNoEntry: false })?.isDirectory()) commonDir = resolvedCommon;
        }
    }
    return { gitDir, commonDir };
}

/** Resolve `.git` directory or gitdir/commondir pointer without following a symlinked `.git`. */
export function resolveGitDirs(root) {
    if (!root || typeof root !== "string") return null;
    const dot = join(root, ".git");
    const st = lstatSync(dot, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return null;
    if (st.isDirectory()) return { gitdir: dot, commonDir: dot, isFile: false };
    if (!st.isFile()) return null;
    const ptr = readGitFilePointer(root);
    if (!ptr) return null;
    return { gitdir: ptr.gitDir, commonDir: ptr.commonDir ?? ptr.gitDir, isFile: true };
}

/** Read current git HEAD commit SHA directly from `.git/HEAD` without spawning git. */
export function readCheckoutHeadSha(repoRoot) {
    if (!repoRoot) return null;
    try {
        const abs = resolve(repoRoot);
        const dirs = resolveGitDirs(abs);
        if (!dirs) return null;
        const { gitdir: gitDir, commonDir } = dirs;
        const headPath = join(gitDir, "HEAD");
        const headSt = lstatSync(headPath, { throwIfNoEntry: false });
        if (!headSt || headSt.isSymbolicLink() || !headSt.isFile()) return null;
        const headRaw = readFileSync(headPath, "utf8").trim();
        if (!headRaw) return null;
        if (!headRaw.startsWith("ref:")) return HEX_SHA_RE.test(headRaw) ? headRaw : null;
        const ref = headRaw.slice(4).trim();
        if (!isSafeGitRefName(ref)) return null;
        for (const base of [gitDir, commonDir]) {
            const refPath = resolve(base, ref);
            const rel = relative(resolve(base), refPath);
            if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) continue;
            const refSt = lstatSync(refPath, { throwIfNoEntry: false });
            if (!refSt || refSt.isSymbolicLink() || !refSt.isFile()) continue;
            if (!isRealContained(base, refPath)) continue;
            const sha = readFileSync(refPath, "utf8").trim();
            return HEX_SHA_RE.test(sha) ? sha : null;
        }
        const packed = join(commonDir, "packed-refs");
        const packedSt = lstatSync(packed, { throwIfNoEntry: false });
        if (packedSt && !packedSt.isSymbolicLink() && packedSt.isFile() && existsSync(packed)) {
            for (const row of readFileSync(packed, "utf8").split(/\r?\n/)) {
                if (!row || row[0] === "#" || row[0] === "^") continue;
                const sp = row.indexOf(" ");
                if (sp > 0 && row.slice(sp + 1).trim() === ref) {
                    const sha = row.slice(0, sp).trim();
                    return HEX_SHA_RE.test(sha) ? sha : null;
                }
            }
        }
    } catch {
        /* non-fatal */
    }
    return null;
}
