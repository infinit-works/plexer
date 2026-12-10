import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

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

/** Parse a `.git` file pointer (`gitdir: ...`) and optional `commondir` into resolved paths. */
export function readGitFilePointer(repoRoot) {
    const line = readFileSync(join(repoRoot, ".git"), "utf8").split(/\r?\n/).find((l) => l.startsWith("gitdir:"));
    if (!line) return null;
    const target = line.slice(7).trim();
    if (!target) return null;
    const gitDir = resolveRelOrAbs(repoRoot, target);
    const commonPath = join(gitDir, "commondir");
    let commonRel = "";
    if (existsSync(commonPath)) {
        try { commonRel = readFileSync(commonPath, "utf8").trim(); }
        catch (err) { if (err?.code !== "ENOENT" && err?.code !== "EISDIR") throw err; }
    }
    return { gitDir, commonDir: commonRel ? resolveRelOrAbs(gitDir, commonRel) : null };
}

/** Read current git HEAD commit SHA directly from `.git/HEAD` without spawning git. */
export function readCheckoutHeadSha(repoRoot) {
    if (!repoRoot) return null;
    try {
        const abs = resolve(repoRoot);
        const dotGit = join(abs, ".git");
        let gitDir = dotGit, commonDir = dotGit;
        if (statSync(dotGit).isFile()) {
            const ptr = readGitFilePointer(abs);
            if (!ptr) return null;
            gitDir = ptr.gitDir;
            commonDir = ptr.commonDir ?? ptr.gitDir;
        }
        const headRaw = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
        if (!headRaw) return null;
        if (!headRaw.startsWith("ref:")) return headRaw;
        const ref = headRaw.slice(4).trim();
        for (const base of [gitDir, commonDir]) {
            const refPath = join(base, ref);
            if (existsSync(refPath)) return readFileSync(refPath, "utf8").trim() || null;
        }
        const packed = join(commonDir, "packed-refs");
        if (existsSync(packed)) {
            for (const row of readFileSync(packed, "utf8").split(/\r?\n/)) {
                if (!row || row[0] === "#" || row[0] === "^") continue;
                const sp = row.indexOf(" ");
                if (sp > 0 && row.slice(sp + 1).trim() === ref) return row.slice(0, sp).trim();
            }
        }
    } catch { /* non-fatal */ }
    return null;
}
