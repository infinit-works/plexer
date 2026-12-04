import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import {
    collectRepoFileInventory,
    compileGitignoreRules,
    isIgnoredByGitignore,
    isSensitiveSecretPath,
    readJailedSourceExcerpt,
    startVizServer,
    treemapRevStamp,
} from "../src/viz/serve.js";
import { attachDaemonShutdownHooks } from "../sidecars/viz/main.mjs";

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

describe("viz hardening v3.4 (H6, M2, C4)", () => {
    it("compileGitignoreRules handles **/secret/**, **/*.log, and foo/**/bar.js accurately", () => {
        const dir = makeTempDir("plexer-ig-v34-");
        try {
            writeFileSync(
                join(dir, ".gitignore"),
                [
                    "# globstar rules",
                    "**/secret/**",
                    "**/*.log",
                    "foo/**/bar.js",
                    "",
                ].join("\n"),
                "utf8",
            );
            const rules = compileGitignoreRules(dir);
            assert.equal(rules.length, 3);

            // **/secret/**
            assert.equal(isIgnoredByGitignore("secret/token.txt", false, rules), true);
            assert.equal(isIgnoredByGitignore("a/b/secret/nested/file.txt", false, rules), true);
            assert.equal(isIgnoredByGitignore("a/secret/sub", true, rules), true);
            assert.equal(isIgnoredByGitignore("notsecret/file.txt", false, rules), false);
            assert.equal(isIgnoredByGitignore("secret2/file.txt", false, rules), false);

            // **/*.log
            assert.equal(isIgnoredByGitignore("root.log", false, rules), true);
            assert.equal(isIgnoredByGitignore("logs/app.log", false, rules), true);
            assert.equal(isIgnoredByGitignore("a/b/c/debug.log", false, rules), true);
            assert.equal(isIgnoredByGitignore("a/b/debug.log.js", false, rules), false);
            assert.equal(isIgnoredByGitignore("a/b/debugXlog", false, rules), false);

            // foo/**/bar.js
            assert.equal(isIgnoredByGitignore("foo/bar.js", false, rules), true);
            assert.equal(isIgnoredByGitignore("foo/mid/bar.js", false, rules), true);
            assert.equal(isIgnoredByGitignore("foo/a/b/c/bar.js", false, rules), true);
            assert.equal(isIgnoredByGitignore("other/foo/bar.js", false, rules), false);
            assert.equal(isIgnoredByGitignore("foo/xbar.js", false, rules), false);

            // Verify non-git collectRepoFileInventory enforces all 3 globstar rules
            mkdirSync(join(dir, "src"), { recursive: true });
            mkdirSync(join(dir, "a/b/secret"), { recursive: true });
            mkdirSync(join(dir, "logs/deep"), { recursive: true });
            mkdirSync(join(dir, "foo/sub"), { recursive: true });
            writeFileSync(join(dir, "src/index.js"), "export const ok = 1;\n", "utf8");
            writeFileSync(join(dir, "a/b/secret/private.txt"), "nope\n", "utf8");
            writeFileSync(join(dir, "logs/deep/run.log"), "line\n", "utf8");
            writeFileSync(join(dir, "foo/bar.js"), "ignored\n", "utf8");
            writeFileSync(join(dir, "foo/sub/bar.js"), "ignored\n", "utf8");
            writeFileSync(join(dir, "foo/sub/keep.js"), "export const keep = 1;\n", "utf8");

            const inv = collectRepoFileInventory(dir, null);
            assert.equal(inv.has("src/index.js"), true);
            assert.equal(inv.has("foo/sub/keep.js"), true);
            assert.equal(inv.has("a/b/secret/private.txt"), false);
            assert.equal(inv.has("logs/deep/run.log"), false);
            assert.equal(inv.has("foo/bar.js"), false);
            assert.equal(inv.has("foo/sub/bar.js"), false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("/api/source allows source-code secret modules & .env templates while blocking real secrets", () => {
        // Allowed source modules & .env templates
        for (const allowed of [
            "src/secrets.js",
            "src/secret.ts",
            "src/credentials.ts",
            "pkg/secrets.py",
            "cmd/credentials.go",
            "src/secrets.rs",
            "src/secrets.luau",
            ".env.example",
            ".env.sample",
            ".env.template",
            ".env.defaults",
            ".env.dist",
            ".env.schema",
            "config/.env.example",
        ]) {
            assert.equal(isSensitiveSecretPath(allowed), false, `expected allowed: ${allowed}`);
        }

        // Blocked secrets, credential data files, key extensions, and sensitive directories
        for (const blocked of [
            ".env",
            ".env.local",
            ".env.production",
            ".envrc",
            ".env-local",
            ".env_prod",
            ".htpasswd",
            ".pgpass",
            ".my.cnf",
            ".git-credentials",
            "secrets.json",
            "config/secrets.prod.json",
            "credentials.yaml",
            "credentials.yml",
            "secret.toml",
            "secrets.ini",
            "credentials.xml",
            "secrets.txt",
            "secrets",
            "credentials",
            ".docker/config.json",
            ".azure/accessTokens.json",
            ".gcloud/credentials.db",
            ".gem/credentials",
            ".ssh/id_rsa",
            ".gnupg/secring.gpg",
            ".aws/credentials",
            ".kube/config",
            "vault/foo.kdbx",
            "keys/dev.ppk",
            "vpn/office.ovpn",
            "backup.gpg",
            "secret.age",
            "certs/server.pem",
            "certs/server.key",
            "certs/store.p12",
            "certs/store.pfx",
            "certs/store.jks",
            "certs/app.keystore",
            "id_rsa",
            "id_ed25519_work",
            "id_ecdsa.pub",
            "id_dsa",
            ".aws/.env.example",
        ]) {
            assert.equal(isSensitiveSecretPath(blocked), true, `expected blocked: ${blocked}`);
        }

        // End-to-end readJailedSourceExcerpt verification on real files
        const dir = makeTempDir("plexer-src-v34-");
        try {
            mkdirSync(join(dir, "src"), { recursive: true });
            mkdirSync(join(dir, ".docker"), { recursive: true });
            writeFileSync(join(dir, "src/secrets.js"), "export function loadSecret() { return 'ok'; }\n", "utf8");
            writeFileSync(join(dir, ".env.example"), "API_URL=http://localhost\n", "utf8");
            writeFileSync(join(dir, ".env"), "API_KEY=supersecret\n", "utf8");
            writeFileSync(join(dir, ".envrc"), "export API_KEY=1\n", "utf8");
            writeFileSync(join(dir, ".env-local"), "API_KEY=2\n", "utf8");
            writeFileSync(join(dir, ".htpasswd"), "admin:$apr1$xyz\n", "utf8");
            writeFileSync(join(dir, "secrets.json"), '{"token":"abc"}\n', "utf8");
            writeFileSync(join(dir, "credentials.yaml"), "token: abc\n", "utf8");
            writeFileSync(join(dir, ".docker/config.json"), '{"auths":{}}\n', "utf8");
            writeFileSync(join(dir, "foo.kdbx"), "keepass\n", "utf8");

            const okJs = readJailedSourceExcerpt(dir, dir, null, { relPath: "src/secrets.js" });
            assert.equal(okJs.status, 200);
            assert.match(okJs.body.lines[0].text, /loadSecret/);

            const okEnvEx = readJailedSourceExcerpt(dir, dir, null, { relPath: ".env.example" });
            assert.equal(okEnvEx.status, 200);
            assert.match(okEnvEx.body.lines[0].text, /API_URL/);

            for (const denied of [
                ".env",
                ".envrc",
                ".env-local",
                ".htpasswd",
                "secrets.json",
                "credentials.yaml",
                ".docker/config.json",
                "foo.kdbx",
            ]) {
                const res = readJailedSourceExcerpt(dir, dir, null, { relPath: denied });
                assert.equal(res.status, 403, `readJailedSourceExcerpt must block ${denied}`);
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("treemapRevStamp invalidates when linked worktree .git pointer targets change", () => {
        const base = makeTempDir("plexer-wt-v34-");
        try {
            const mainGit = join(base, "main", ".git");
            const wtGit = join(mainGit, "worktrees", "feature-wt");
            const wtRoot = join(base, "worktree-checkout");
            const ctxDir = join(wtRoot, "plexer");
            mkdirSync(join(wtGit, "logs"), { recursive: true });
            mkdirSync(join(ctxDir, ".health"), { recursive: true });

            writeFileSync(join(wtGit, "HEAD"), "ref: refs/heads/feature\n", "utf8");
            writeFileSync(join(wtGit, "logs", "HEAD"), "0000 1111 commit: init\n", "utf8");
            writeFileSync(join(wtGit, "commondir"), "../..\n", "utf8");
            writeFileSync(join(mainGit, "packed-refs"), "# pack-refs\n", "utf8");
            writeFileSync(join(wtRoot, ".git"), `gitdir: ${wtGit}\n`, "utf8");

            const stamp1 = treemapRevStamp(wtRoot, ctxDir);
            assert.ok(!stamp1.endsWith("|missing|missing|missing"), "linked worktree git files must be resolved");

            // Update worktree HEAD (size changes -> guaranteed stamp change even on coarse mtime FS)
            writeFileSync(join(wtGit, "HEAD"), "ref: refs/heads/feature-v2-updated\n", "utf8");
            const stamp2 = treemapRevStamp(wtRoot, ctxDir);
            assert.notEqual(stamp2, stamp1, "changing linked worktree HEAD must invalidate treemapRevStamp");

            // Update worktree logs/HEAD
            writeFileSync(join(wtGit, "logs", "HEAD"), "0000 1111 commit: init\n1111 2222 commit: next\n", "utf8");
            const stamp3 = treemapRevStamp(wtRoot, ctxDir);
            assert.notEqual(stamp3, stamp2, "changing linked worktree logs/HEAD must invalidate treemapRevStamp");

            // Update shared packed-refs via commondir
            writeFileSync(join(mainGit, "packed-refs"), "# pack-refs\n1111111111111111111111111111111111111111 refs/heads/main\n", "utf8");
            const stamp4 = treemapRevStamp(wtRoot, ctxDir);
            assert.notEqual(stamp4, stamp3, "changing commondir packed-refs must invalidate treemapRevStamp");
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    it("startVizServer watches .cache/ so SQLite WAL writes emit live SSE events", async () => {
        const dir = makeTempDir("plexer-sse-cache-v34-");
        const ctxDir = join(dir, "plexer");
        const cacheDir = join(ctxDir, ".cache");
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(join(cacheDir, "index.sqlite"), "placeholder", "utf8");

        const srv = await startVizServer({
            root: dir,
            contextDir: ctxDir,
            viewerDir: join(process.cwd(), "src", "viewer"),
            port: 0,
            repoName: "sse-cache-test",
        });
        try {
            const receivedChange = await new Promise((resolveDone, rejectDone) => {
                const timer = setTimeout(() => rejectDone(new Error("timed out waiting for SSE change from .cache/")), 4000);
                const req = httpRequest(
                    {
                        hostname: "127.0.0.1",
                        port: srv.port,
                        path: "/events",
                        method: "GET",
                        headers: { host: `127.0.0.1:${srv.port}` },
                    },
                    (res) => {
                        let buf = "";
                        let triggered = false;
                        res.setEncoding("utf8");
                        res.on("data", (chunk) => {
                            buf += chunk;
                            if (!triggered && buf.includes(": connected")) {
                                triggered = true;
                                // Trigger a .cache SQLite WAL update after SSE connects
                                writeFileSync(join(cacheDir, "index.sqlite-wal"), `wal-frame-${Date.now()}\n`, "utf8");
                            }
                            if (buf.includes("data: change") || buf.includes("event: delta")) {
                                clearTimeout(timer);
                                req.destroy();
                                resolveDone(true);
                            }
                        });
                    },
                );
                req.on("error", (err) => {
                    if (err?.code === "ECONNRESET") return;
                    clearTimeout(timer);
                    rejectDone(err);
                });
                req.end();
            });
            assert.equal(receivedChange, true);
        } finally {
            await srv.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("attachDaemonShutdownHooks protects draining or replaced daemon sockets via (dev, ino)", async () => {
        if (process.platform === "win32") return;
        const dir = makeTempDir("plexer-c4-sock-v34-");
        try {
            // Case 1: Draining daemon must NOT unlink socket on exit
            const drainingSock = join(dir, "draining.sock");
            writeFileSync(drainingSock, "live", "utf8");
            const drainingProc = new EventEmitter();
            drainingProc.exit = () => {};
            const drainingDaemon = { socketPath: drainingSock, alreadyRunning: false, draining: true, close: async () => {} };
            attachDaemonShutdownHooks(drainingDaemon, drainingProc);
            drainingProc.emit("exit");
            assert.equal(existsSync(drainingSock), true, "draining daemon must not unlink socket");

            // Case 2: Replaced socket (different inode) must NOT be unlinked by old daemon on exit
            const replacedSock = join(dir, "replaced.sock");
            writeFileSync(replacedSock, "old-daemon", "utf8");
            const oldProc = new EventEmitter();
            oldProc.exit = () => {};
            const oldDaemon = { socketPath: replacedSock, alreadyRunning: false, draining: false, close: async () => {} };
            const oldIno = lstatSync(replacedSock).ino;
            attachDaemonShutdownHooks(oldDaemon, oldProc);
            // Simulate replacement daemon binding a fresh socket at the same path (new inode).
            // Create the replacement before atomically swapping it in so filesystems like ext4
            // cannot recycle the unlinked inode immediately (mirroring a live daemon's open fd).
            const nextSock = join(dir, "replaced.sock.next");
            writeFileSync(nextSock, "new-daemon-replacement", "utf8");
            renameSync(nextSock, replacedSock);
            assert.notEqual(lstatSync(replacedSock).ino, oldIno, "test setup must produce a distinct replacement inode");
            oldProc.emit("exit");
            assert.equal(existsSync(replacedSock), true, "old daemon must not unlink replacement daemon socket with new inode");

            // Case 3: Owned, non-draining socket with matching (dev, ino) IS cleanly unlinked on exit
            const ownedSock = join(dir, "owned.sock");
            writeFileSync(ownedSock, "mine", "utf8");
            const ownedProc = new EventEmitter();
            ownedProc.exit = () => {};
            const ownedDaemon = { socketPath: ownedSock, alreadyRunning: false, draining: false, close: async () => {} };
            attachDaemonShutdownHooks(ownedDaemon, ownedProc);
            ownedProc.emit("exit");
            assert.equal(existsSync(ownedSock), false, "owned non-draining socket must be unlinked on exit");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
