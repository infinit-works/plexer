import assert from "node:assert/strict";
import { test } from "node:test";
import { renderReport } from "../../bench/report.js";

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
