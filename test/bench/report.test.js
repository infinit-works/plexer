import assert from "node:assert/strict";
import { test } from "node:test";
import { hierarchicalRange, macroInterval, range, renderReport } from "../../bench/report.js";

test("the summary compares with the best setting of every other tool", () => {
    const level = { f1: 0.5, precision: 0.5, recall: 0.5 },
        graph = (tool) => ({
            suite: "graph",
            project: "chi",
            tool,
            seconds: 1,
            result: { file: level, function: level, strata: {}, spread: [0, 1] },
        });
    const answer = (search, shipped, printed) => ({
        search,
        shipped,
        named: false,
        shown: [0, 0, 0.5],
        printed,
        whole: 0.5,
        bytes: 100,
    });
    const retrieval = (tool, ...result) => ({ suite: "retrieval", project: "chi", tool, seconds: 1, result });
    const report = renderReport(
        [
            graph("plexer"),
            graph("text"),
            retrieval("plexer", answer("explore", true, 0.4), answer("ask", false, 0.9)),
            retrieval("text", answer("word ranking", true, 0), answer("word ranking, with source", false, 0.6)),
        ],
        { seconds: 1 },
    );
    assert.match(
        report,
        /Source of the code to change printed[^|]*\| 40% \| 60%, no graph `word ranking, with source` \|/,
    );
});

test("summary surfaces 2 KB, 4 KB, module-level values F1, and named-no-code primary metric", () => {
    const level = (f1) => ({ f1, precision: f1, recall: f1, all: 10 });
    const graph = (tool, mainF1, valF1) => ({
        suite: "graph",
        project: "chi",
        tool,
        seconds: 1,
        result: {
            file: level(mainF1),
            function: level(mainF1),
            values: level(valF1),
            all: { file: level((mainF1 + valF1) / 2), function: level(mainF1) },
            strata: {},
            spread: [0, 1],
        },
    });
    const answer = (search, shipped, shown, ready, printed) => ({
        search,
        shipped,
        named: false,
        shown,
        codeReady: ready,
        printed,
        whole: shown[2],
        bytes: 4000,
    });
    const plain = (tool, search, namedUnrelated, bytesUnrelated) => ({
        suite: "plain",
        project: "chi",
        tool,
        seconds: 1,
        result: [
            { question: 0, kind: "function", search, bytes: 3000, shown: [0, 1, 1], codeReady: [0, 1, 1], printed: 1 },
            { unrelated: 0, search, bytes: bytesUnrelated, named: namedUnrelated },
        ],
    });
    const report = renderReport(
        [
            graph("plexer", 0.9, 0.4),
            graph("codebase-memory", 0.7, 0.85),
            {
                suite: "retrieval",
                project: "chi",
                tool: "plexer",
                seconds: 1,
                result: [answer("explore", true, [0.2, 0.4, 0.8], [0.1, 0.3, 0.5], 0.4)],
            },
            {
                suite: "retrieval",
                project: "chi",
                tool: "text",
                seconds: 1,
                result: [answer("word ranking", true, [0.5, 0.6, 0.7], [0, 0, 0], 0)],
            },
            plain("plexer", "explore", 5, 800),
            plain("codegraph", "prompt hook", 0, 0),
        ],
        { seconds: 2 },
    );
    assert.match(report, /Module-level values \(file-level F1\) \| 40% \| 85%, codebase-memory \|/);
    assert.match(report, /Code to change named or printed in 2 KB, request does not name it \| 20% \| 50%, no graph/);
    assert.match(report, /Code to change named or printed in 4 KB, request does not name it \| 40% \| 60%, no graph/);
    assert.match(report, /Code-ready \(>=50% source\) in 4 KB, request does not name it \| 30% \| 0%, no graph/);
    assert.match(report, /Unrelated requests that named no code \| 0% \| 100%, codegraph `prompt hook` \|/);
    assert.match(report, /Primary score: \*\*named no code\*\*/);
    assert.match(report, /### Graph: module-level values \(file-level F1\)/);
    assert.match(report, /### Graph: all definitions including module-level values \(file-level F1\)/);
});

test("macro-average CI uses min-max or definition-level hierarchical bootstrap for <= 6 projects", () => {
    assert.equal(range([0.87, 0.94, 0.96, 0.99]), "87–99");
    assert.equal(macroInterval([0.87, 0.94, 0.96, 0.99]), " (87–99 min–max)");
    const defRows = [
        [
            { hit: 1, all: 1, wrong: 0, unchecked: 0 },
            { hit: 1, all: 1, wrong: 0, unchecked: 0 },
            { hit: 0, all: 1, wrong: 1, unchecked: 0 },
            { hit: 1, all: 1, wrong: 0, unchecked: 0 },
        ],
        [
            { hit: 1, all: 1, wrong: 0, unchecked: 0 },
            { hit: 1, all: 1, wrong: 0, unchecked: 0 },
            { hit: 1, all: 1, wrong: 0, unchecked: 0 },
            { hit: 1, all: 1, wrong: 0, unchecked: 0 },
        ],
    ];
    const [low, high] = hierarchicalRange(defRows);
    assert.ok(low >= 0 && low <= high && high <= 1);
    assert.match(macroInterval([0.75, 1], defRows), /^ \(\d+–\d+\)$/);
});

test("speed table shows MCP output KB and Claude plus Antigravity hook timings", () => {
    const m = (p50, slowest, extra = {}) => ({ p50, slowest, runs: 5, ...extra });
    const report = renderReport(
        [
            {
                suite: "speed",
                project: "chi",
                seconds: 1,
                result: {
                    plexer: {
                        build: m(120, 150, { mb: 40 }),
                        ask: m(30, 40),
                        fresh: m(50, 70),
                        served: m(12, 18, { kb: 7.4 }),
                        promptHook: m(25, 35),
                        hook: m(15, 20),
                        inside: m(10, 15),
                        rename: m(18, 24),
                        large: m(22, 30),
                        stopHook: m(14, 19),
                        agyPreInvocation: m(26, 36),
                        agyPostTool: m(16, 22),
                        agyStop: m(13, 18),
                    },
                },
            },
        ],
        { seconds: 1 },
    );
    assert.match(report, /12 ms \(18 ms, 7\.4 KB\)/);
    assert.match(report, /### Speed: hook timings, typical time \(slowest run\)/);
    assert.match(
        report,
        /Claude prompt.*Claude stop.*Antigravity pre-invocation.*Antigravity post-tool.*Antigravity stop/,
    );
});
