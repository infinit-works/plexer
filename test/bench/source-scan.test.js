import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CORPUS } from "../../bench/corpus.js";
import { loadEdits } from "../../bench/drift.js";

const root = join(import.meta.dirname, "..", "..");
const SHIPPED = ["src", "bin", "agents", "rules", "skills", "sidecars", "SKILL.md", "hooks.json", "plugin.json"];

function* textFiles(path) {
    if (!statSync(path).isDirectory()) yield path;
    else for (const name of readdirSync(path)) yield* textFiles(join(path, name));
}

/** A framework function that Plexer has to know to find routes, and a Node function that chi happens to share. */
const PUBLIC_API = new Set(["register_blueprint", "timingSafeEqual"]);

/** Project names alone are not enough to forbid: Flask and Hono are frameworks Plexer supports. */
function benchmarkNames() {
    const names = new Set(["plexer-bench"]);
    for (const [name, { repo, sha, suites }] of Object.entries(CORPUS)) {
        if (repo) names.add(repo);
        if (sha) names.add(sha.slice(0, 12));
        if (suites.includes("drift") && existsSync(join(root, "bench/truth/data", `drift-${name}.json.gz`)))
            for (const edit of loadEdits(name))
                if (edit.commit || (edit.name.length >= 14 && !PUBLIC_API.has(edit.name)))
                    names.add(edit.commit?.slice(0, 12) ?? edit.name);
        let questions = [];
        try {
            ({ questions } = JSON.parse(
                readFileSync(join(root, "bench/truth/data", `retrieval-${name}.json`), "utf8"),
            ));
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
        for (const { commit, targets } of questions) {
            names.add(commit.slice(0, 12));
            for (const target of targets)
                if (target.name.length >= 14 && !PUBLIC_API.has(target.name)) names.add(target.name);
        }
    }
    for (const file of readdirSync(join(root, "bench/truth/data")).filter((name) => name.startsWith("plain-"))) {
        for (const { accept } of JSON.parse(readFileSync(join(root, "bench/truth/data", file), "utf8")).questions)
            for (const { name } of accept) if (name.length >= 14) names.add(name);
    }
    return [...names];
}

test("no shipped file mentions a benchmark project, commit or answer", () => {
    const names = benchmarkNames();
    const files = SHIPPED.flatMap((path) => [...textFiles(join(root, path))]).filter((file) =>
        /\.(?:js|cjs|mjs|ts|json|md|sh|html|css|scm|c|h)$/.test(file),
    );
    assert.ok(names.length > 100 && files.length > 150);
    assert.ok(files.some((file) => file.endsWith(".scm")));
    assert.ok(files.some((file) => file.endsWith(".c")));
    const found = files.flatMap((file) => {
        const text = readFileSync(file, "utf8");
        return names.filter((name) => text.includes(name)).map((name) => `${file}: ${name}`);
    });
    assert.deepEqual(found, []);
});
