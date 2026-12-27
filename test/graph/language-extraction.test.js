import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { FILE_NODE_KINDS } from "../../src/util/fs.js";
import { ARTIFACT_LINK_RELATIONS, isArtifactNode } from "../../src/util/graph-types.js";
import { spanRange } from "../../src/util/spans.js";
import { checkoutFixture } from "../helpers/fixture.js";

const FIXTURES = join(import.meta.dirname, "../fixtures");

/** Builds the graph of the sources in `<fixture>.txt` and reads what it must contain from `<fixture>.json`. */
async function graphOf(t, fixture) {
    const expected = JSON.parse(readFileSync(join(FIXTURES, `${fixture}.json`), "utf8"));
    const { contextDir } = await buildGraph(checkoutFixture(t, fixture), { reuse: false, graphOnly: true });
    return { expected, graph: loadGraphCached(contextDir) };
}

const ownerOf = (node) => node.owner ?? node.id.split(/[#.]/).at(-2);

function matchesNode(node, spec) {
    if (node?.path !== spec.path) return false;
    if (spec.anySymbol) return true;
    if (!spec.name) return node.kind === "file";
    return (
        node.name === spec.name &&
        (!spec.kind || [spec.kind].flat().includes(node.kind)) &&
        (!spec.owner || ownerOf(node) === spec.owner) &&
        (!spec.startLine || spanRange(node.span)?.start === spec.startLine)
    );
}

const nodeLabel = ({ path, owner, name, startLine }) =>
    `${path}${name ? `#${owner ? `${owner}.` : ""}${name}` : ""}${startLine ? `:${startLine}` : ""}`;
const edgeLabel = ({ relation, source, target }) => `${relation} ${nodeLabel(source)} -> ${nodeLabel(target)}`;

/** Pairs each expected item with one actual item and returns what is left over on both sides. */
function pairUp(expected, actual, matches) {
    const extra = [...actual],
        pairs = [],
        missing = [];
    for (const spec of expected) {
        const index = extra.findIndex((item) => matches(item, spec));
        if (index === -1) missing.push(spec);
        else pairs.push([spec, extra.splice(index, 1)[0]]);
    }
    return { pairs, missing, extra };
}

const LANGUAGES = readdirSync(join(FIXTURES, "languages"))
    .filter((file) => file.endsWith(".json"))
    .map((file) => basename(file, ".json"));

for (const language of LANGUAGES) {
    test(language, async (t) => {
        const { expected, graph } = await graphOf(t, `languages/${language}`);
        const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
        const edges = graph.edges.filter(
            ({ relation }) => relation !== "contains" && !ARTIFACT_LINK_RELATIONS.has(relation),
        );
        const joins = (edge, spec) =>
            matchesNode(nodes.get(edge.source), spec.source) && matchesNode(nodes.get(edge.target), spec.target);
        const matchesEdge = (edge, spec) => edge.relation === spec.relation && joins(edge, spec);

        // Edges that are correct without being listed: imports of external packages, the import
        // behind a re-export, and a reference between symbols already joined by a listed edge.
        const isImplied = (edge) => {
            if (
                ["imports", "extends", "implements"].includes(edge.relation) &&
                !nodes.has(edge.target) &&
                !/^\.|[\\/]/.test(edge.target)
            )
                return true;
            if (edge.relation === "imports")
                return expected.edges.some((spec) => spec.relation === "reexports" && joins(edge, spec));
            return (
                edge.relation === "references" &&
                expected.edges.some((spec) => spec.source.name && spec.target.name && joins(edge, spec))
            );
        };

        await t.test("finds every symbol and no others", () => {
            const symbols = graph.nodes.filter((node) => node.kind !== "file" && !isArtifactNode(node));
            const { missing, extra } = pairUp(expected.symbols, symbols, matchesNode);
            assert.deepEqual(
                { missing: missing.map(nodeLabel), extra: extra.map(({ id }) => id) },
                { missing: [], extra: [] },
            );
        });

        const { pairs, missing, extra } = pairUp(expected.edges, edges, matchesEdge);
        await t.test("finds every relation and no others", () => {
            const unexpected = extra
                .filter((edge) => !isImplied(edge))
                .map(({ relation, source, target }) => `${relation} ${source} -> ${target}`);
            assert.deepEqual({ missing: missing.map(edgeLabel), unexpected }, { missing: [], unexpected: [] });
        });

        const calls = pairs.filter(([spec]) => spec.callSiteLines);
        if (calls.length)
            await t.test("records the line of every call", () => {
                for (const [spec, edge] of calls) {
                    for (const line of spec.callSiteLines)
                        assert.ok(edge.sites?.includes(line), `${edgeLabel(spec)} at line ${line}, got ${edge.sites}`);
                }
            });

        for (const { reason, ...spec } of expected.forbidden) {
            await t.test(reason, () =>
                assert.equal(
                    edges.find((edge) => matchesEdge(edge, spec)),
                    undefined,
                ),
            );
        }
    });
}

test("docs, manifests, workflows and assets", async (t) => {
    const { expected, graph } = await graphOf(t, "linked-files");
    const links = graph.edges.filter(({ relation }) => ARTIFACT_LINK_RELATIONS.has(relation));
    const sorted = (items, label) => items.map(label).sort();

    await t.test("indexes every file with its kind and no others", () => {
        const label = ({ path, kind }) => `${path} ${kind}`;
        assert.deepEqual(
            sorted(
                graph.nodes.filter(({ kind }) => FILE_NODE_KINDS.has(kind)),
                label,
            ),
            sorted(expected.files, label),
        );
    });

    await t.test("finds every link, marks the broken ones and adds no others", () => {
        assert.deepEqual(
            sorted(
                links,
                ({ relation, source, target, broken, reason }) =>
                    `${relation} ${source} -> ${target}${broken ? ` (${reason})` : ""}`,
            ),
            sorted(
                expected.edges,
                ({ relation, source, target, broken }) =>
                    `${relation} ${source.path} -> ${target.path}${broken ? ` (${broken})` : ""}`,
            ),
        );
    });

    for (const { reason, excludedPath, noBrokenFrom, relation, source, target } of expected.forbidden) {
        await t.test(reason, () => {
            if (excludedPath) assert.ok(!graph.nodes.some(({ path }) => path === excludedPath));
            else if (noBrokenFrom) assert.ok(!links.some((link) => link.source === noBrokenFrom && link.broken));
            else
                assert.ok(
                    !links.some(
                        (link) =>
                            link.relation === relation && link.source === source.path && link.target === target.path,
                    ),
                );
        });
    }
});
