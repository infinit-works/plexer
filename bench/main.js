#!/usr/bin/env node
/**
 * node bench/main.js            Plexer on the tuning projects. Two to three minutes; run it after every change.
 * node bench/main.js --full     Every question and edit, the other tools, and speed. Writes bench/RESULTS.md.
 * node bench/main.js --sealed   The full run on the sealed projects. Appends the look to bench/sealed-looks.md.
 *
 * Options: --suite graph,drift   --project hono,chi   --tool plexer,codegraph   --json FILE
 *          --search "prompt hook" asks every question of the retrieval suite, but with this search only.
 *          The tool "baseline" is an older commit of Plexer (bench/tools/plexer.js).
 *          PLEXER_BENCH_ROOT=<checkout> scores another version of Plexer.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, symlinkSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CORPUS, projects } from "./corpus.js";
import { renderReport } from "./report.js";
import { TOOLS } from "./tools/index.js";
import { plainFile } from "./truth/retrieval.js";
import * as baseline from "./tools/plexer.js?baseline";

const self = fileURLToPath(import.meta.url),
    SEALED_LOOKS = new URL("./sealed-looks.md", import.meta.url);
/** Seconds the everyday run may take before it fails. */
const LIMIT = 150;
/** Everyday sample per project. The full run uses everything. */
const SAMPLE = { questions: 20, edits: 22, ways: ["tool", "script and tests", "agy-tool"] };

const { values: options } = parseArgs({
    options: {
        full: { type: "boolean" },
        sealed: { type: "boolean" },
        suite: { type: "string" },
        project: { type: "string" },
        tool: { type: "string" },
        search: { type: "string" },
        json: { type: "string" },
        job: { type: "string" },
    },
});

const JOBS = {
    async graph({ project, tool }) {
        const [{ checkout }, { TOOLS }, graph] = await Promise.all([
            import("./corpus.js"),
            import("./tools/index.js"),
            import("./graph.js"),
        ]);
        const adapter = TOOLS[tool],
            root = checkout(project, `${tool}-graph`);
        adapter.index(root);
        const answers = graph.prepare(graph.loadAnswers(project), root, CORPUS[project].lang);
        const { nodes, links } = await adapter.graph(root, answers);
        if (!links.length) throw new Error(`${tool} stored no links for ${project}: the setup is broken`);
        const claims = graph.claimsOf(answers, links);
        const { rows, fnRows, valueRows, allRows, ...score } = graph.score(
            answers,
            claims,
            adapter.defaultTiers ? (tier) => adapter.defaultTiers.includes(tier) : undefined,
        );
        const unfiltered = adapter.defaultTiers ? graph.score(answers, claims) : null;
        return {
            ...score,
            allEdges: unfiltered
                ? {
                      file: unfiltered.file,
                      function: unfiltered.function,
                      values: unfiltered.values,
                      all: unfiltered.all,
                  }
                : { file: score.file, function: score.function, values: score.values, all: score.all },
            located: graph.located(answers, nodes),
            spread: graph.spread(rows),
            defRows: { file: rows, function: fnRows, values: valueRows, all: allRows },
        };
    },
    async retrieval({ project, tool, part, parts, limit, search }) {
        const { answerQuestions } = await import("./retrieval.js");
        return answerQuestions(project, tool, { part, parts, limit, search });
    },
    async plain({ project, tool, search }) {
        const { answerPlain } = await import("./retrieval.js");
        return answerPlain(project, tool, { search });
    },
    async drift({ project, tool, part, parts, limit, ways }) {
        const { runDrift } = await import("./drift.js");
        return runDrift(project, { tool, part, parts, limit, ways });
    },
    async shadow({ project, tool, limit }) {
        const { runShadow } = await import("./shadow.js");
        return runShadow(project, { tool, limit });
    },
    async speed({ project, tools, rounds }) {
        const { measureSpeed } = await import("./speed.js");
        return measureSpeed(project, { tools, rounds });
    },
};

function runJob(job) {
    return new Promise((resolve) => {
        const began = performance.now();
        const child = spawn(process.execPath, ["--no-warnings", self, "--job", JSON.stringify(job)], {
            stdio: ["ignore", "ignore", "inherit", "ipc"],
        });
        let result;
        child.on("message", (message) => {
            result = message;
        });
        child.on("exit", (code) =>
            resolve(
                code || !result
                    ? { ...job, failed: true }
                    : { ...job, result, seconds: Math.round((performance.now() - began) / 1000) },
            ),
        );
    });
}

/**
 * Runs jobs side by side, except that codebase-memory-mcp jobs wait for each other: they share one service and index store.
 * Results keep the order of the jobs, so that two runs write the same report.
 */
async function pool(jobs, width) {
    const shared = jobs.filter((job) => job.tool === "codebase-memory"),
        queue = jobs.filter((job) => job.tool !== "codebase-memory"),
        done = new Map();
    const work = async (list) => {
        while (list.length) {
            const job = list.shift();
            done.set(job, await runJob(job));
        }
    };
    await Promise.all(
        Array.from({ length: width }, async (_, i) => {
            if (i === 0) await work(shared);
            await work(queue);
        }),
    );
    return jobs.map((job) => done.get(job));
}

/** Unpacks the older Plexer that full runs compare against. */
function prepareBaseline() {
    if (existsSync(join(baseline.source, "node_modules")) && existsSync(join(baseline.source, "grammars"))) return;
    const repository = join(import.meta.dirname, "..");
    mkdirSync(baseline.source, { recursive: true });
    const files = execFileSync(
        "git",
        [
            "archive",
            baseline.BASELINE,
            "bin",
            "src",
            "grammars",
            "agents",
            "rules",
            "skills",
            "sidecars",
            "package.json",
            "plugin.json",
            "hooks.json",
            "SKILL.md",
        ],
        { cwd: repository, maxBuffer: 1 << 28 },
    );
    execFileSync("tar", ["-x", "-C", baseline.source], { input: files });
    if (!existsSync(join(baseline.source, "node_modules")))
        symlinkSync(join(repository, "node_modules"), join(baseline.source, "node_modules"));
}

async function main() {
    const everyday = !options.full && !options.sealed;
    const chosen = options.project?.split(",") ?? projects(options.sealed ? "sealed" : "tuning");
    const aside = chosen.filter((name) => !options.sealed && projects("sealed").includes(name));
    if (aside.length) throw new Error(`${aside.join(", ")}: a sealed project. Add --sealed, which logs the look.`);
    const suites =
        options.suite?.split(",") ??
        (everyday ? ["graph", "retrieval", "drift"] : ["graph", "retrieval", "drift", "speed"]);
    const tools =
        options.tool?.split(",") ??
        (everyday ? ["plexer"] : ["plexer", "baseline", "codegraph", "codebase-memory", "text"]);
    if (tools.includes("baseline")) prepareBaseline();
    const has = (project, suite) => CORPUS[project].suites.includes(suite);
    const today = new Date().toISOString().slice(0, 10),
        jobs = [],
        began = Date.now(),
        width = Math.min(4, availableParallelism());
    const parts = everyday ? 2 : 4,
        limit = everyday && !options.search ? SAMPLE : {},
        search = options.search ?? (everyday ? "default" : undefined);
    if (suites.includes("drift"))
        for (const project of chosen.filter((p) => has(p, "drift")))
            for (const tool of tools.filter((t) => ["plexer", "baseline"].includes(t))) {
                for (let part = 0; part < parts; part++)
                    jobs.push({
                        suite: "drift",
                        project,
                        tool,
                        part,
                        parts,
                        limit: limit.edits,
                        ways: tool === "baseline" ? ["tool"] : limit.ways,
                    });
            }
    if (suites.includes("shadow"))
        for (const project of chosen.filter((p) => has(p, "drift")))
            for (const tool of tools.filter((t) => t === "plexer"))
                jobs.push({ suite: "shadow", project, tool, limit: limit.edits });
    if (suites.includes("retrieval"))
        for (const project of chosen.filter((p) => has(p, "retrieval")))
            for (const tool of tools) {
                for (let part = 0; part < parts; part++)
                    jobs.push({ suite: "retrieval", project, tool, part, parts, limit: limit.questions, search });
            }
    if (suites.includes("retrieval"))
        for (const project of chosen.filter((p) => existsSync(plainFile(p))))
            for (const tool of tools) jobs.push({ suite: "plain", project, tool, search });
    if (suites.includes("graph"))
        for (const project of chosen) for (const tool of tools) jobs.push({ suite: "graph", project, tool });

    const results = await pool(jobs, width);
    // Timing needs the machine to itself.
    if (suites.includes("speed"))
        for (const project of chosen.filter((p) => has(p, "speed")))
            results.push(
                await runJob({ suite: "speed", project, tools: tools.filter((t) => t !== "text"), rounds: 5 }),
            );

    const seconds = Math.round((Date.now() - began) / 1000);
    if (options.json) writeFileSync(options.json, JSON.stringify(results));
    const failed = results.filter((job) => job.failed);
    if (failed.length) {
        for (const { failed: _, ...job } of failed) console.error(`failed: ${JSON.stringify(job)}`);
        console.error("No report: a missing part would skew the averages.");
        if (options.sealed)
            appendFileSync(
                SEALED_LOOKS,
                `\n## ${today}, ${chosen.join(", ")}\n\nThe run failed and showed no scores.\n`,
            );
        process.exit(1);
    }
    const versions = everyday
        ? ""
        : `Measured on ${today}, ${cpus()[0].model.trim()}, ${width} cores, with ${tools
              .filter((tool) => tool !== "text")
              .map((tool) =>
                  tool === "baseline"
                      ? `Plexer ${baseline.BASELINE} (before this benchmark)`
                      : `${tool} ${TOOLS[tool].version()}`,
              )
              .join(", ")}.`;
    const report = renderReport(results, { seconds, sealed: options.sealed, versions });
    console.log(report);
    if (options.full && !options.suite && !options.project && !options.tool) {
        const path = new URL("./RESULTS.md", import.meta.url),
            [, live = ""] = readFileSync(path, "utf8").split(/^(?=## Live:)/m);
        // The live suite costs money, so its results stay until someone runs it again.
        writeFileSync(path, `${report.trimEnd()}\n${live && `\n${live}`}`);
    }
    if (options.sealed) appendFileSync(SEALED_LOOKS, `\n## ${today}, ${chosen.join(", ")}\n\n${report}`);
    if (everyday && !options.suite && seconds > LIMIT) {
        console.error(`The everyday run took ${seconds} s; the limit is ${LIMIT} s.`);
        process.exitCode = 1;
    }
}

if (options.job) {
    const { suite, ...job } = JSON.parse(options.job);
    process.send(await JOBS[suite](job), () => process.exit());
} else await main();
