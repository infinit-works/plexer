import { isoDay } from "./owners.js";
import { MAX_EVIDENCE, impactedEvidence, reachTerms, seedEvidence } from "./evidence.js";
import { fileReader, plural } from "../util/spans.js";

const BEHAVIOURAL = new Set(["function", "method", "class", "constructor"]);

const nodeOwners = (owners) =>
    owners?.length
        ? owners.map((o) => ({ name: o.name, handle: o.handle, commits: o.commits, last: isoDay(o.last) }))
        : undefined;

function listNames(names) {
    if (!Array.isArray(names) || names.length === 0) return "";
    const shown = names.slice(0, 3);
    const rest = names.length - shown.length;
    const tail = rest > 0 ? `${rest} more` : shown.pop();
    return shown.length === 0 ? String(tail) : `${shown.join(", ")} and ${tail}`;
}

function testNote(a) {
    return {
        changed: `A test that reaches it changed too — ${a.reached} of ${plural(a.behavioural, "function")} covered.`,
        stale: `Tests reach it, and this diff left all ${plural(a.testFiles.length, "of them", "of them")} alone.`,
        none: "No test reaches this code.",
        na: "No function or class changed here — types, config or comments only.",
    }[a.tests];
}

function changedSummary(a, seeds) {
    const named = seeds.filter((s) => !s.wholeFile);
    const behaviour = named.filter((s) => BEHAVIOURAL.has(s.kind)).map((s) => s.name);
    const rest = named.filter((s) => !BEHAVIOURAL.has(s.kind)).map((s) => s.name);
    const what =
        behaviour.length > 0
            ? `Edits ${listNames(behaviour)}${rest.length > 0 ? `, plus ${listNames(rest)}` : ""}`
            : rest.length > 0
              ? `Edits ${listNames(rest)}`
              : `Changes ${plural(a.seeds, "region")} outside any symbol`;
    return `${what} in ${plural(a.files.length, "file")}. ${testNote(a)}`;
}

function emptyNote(r) {
    if (r.changed.length === 0) return "This pull request changes no files.";
    if (r.unindexed.length === r.changed.length) {
        const tail = r.unindexed.length > 3 ? `, +${r.unindexed.length - 3} more` : "";
        return `Nothing to draw: no parser claims ${plural(r.unindexed.length, "changed file")} (${r.unindexed.slice(0, 3).join(", ")}${tail}), so this change has no symbols to trace.`;
    }
    return "Nothing to draw: the changed symbols have no resolved dependents at this depth.";
}

export function blastVizGraph(r, opts = {}) {
    const byPath = new Map(r.changed.map((f) => [f.path, f]));
    const reach = reachTerms(r.seeds, r.changed);
    const read = fileReader(opts.root);
    const nodes = [
        ...r.areas.map((a) => {
            const files = new Set(a.files);
            const mine = r.seeds.filter((s) => files.has(s.path));
            const evidence = mine
                .slice(0, MAX_EVIDENCE)
                .map((s) => seedEvidence(s, byPath.get(s.path)))
                .filter(Boolean);
            return {
                id: `changed:${a.key}`,
                name: a.label,
                type: "changed",
                summary: changedSummary(a, mine),
                sources: a.files,
                evidence: evidence.length ? evidence : undefined,
                owners: nodeOwners(a.owners),
            };
        }),
        ...r.modules.map((m) => {
            const nearest = m.symbols[0];
            const how = nearest ? ` — nearest is ${nearest.name}, ${plural(nearest.depth, "hop")} away.` : ".";
            const evidence = m.symbols
                .slice(0, MAX_EVIDENCE)
                .map((s) => impactedEvidence(s, reach, read))
                .filter(Boolean);
            return {
                id: `affected:${m.key}`,
                name: m.label,
                type: "affected",
                summary: `Not edited by this PR. ${plural(m.symbols.length, "symbol")} here ${m.symbols.length === 1 ? "reaches" : "reach"} code it changed${how}`,
                sources: m.symbols.map((s) => `${s.path} · ${s.span}`),
                evidence: evidence.length ? evidence : undefined,
                owners: nodeOwners(m.owners),
            };
        }),
    ];
    const areaOf = new Map();
    for (const a of r.areas) for (const f of a.files) areaOf.set(f, `changed:${a.key}`);
    const edges = [];
    const seen = new Set();
    for (const m of r.modules) {
        for (const from of m.from) {
            const source = areaOf.get(from);
            if (!source) continue;
            const affected = `affected:${m.key}`;
            const key = `${affected}→${source}`;
            if (seen.has(key)) continue;
            seen.add(key);
            edges.push({
                source: affected,
                target: source,
                relation: "depends_on",
                description: "this area calls or imports code the PR changed",
            });
        }
    }
    return {
        meta: {
            nodeCount: nodes.length,
            edgeCount: edges.length,
            emptyNote: nodes.length === 0 ? emptyNote(r) : undefined,
            skippedFiles: r.unindexed.length,
            droppedEdges: 0,
        },
        nodes,
        edges,
    };
}
