import { findBreaks, whenReady } from "../../src/blast/breaks.js";
import { buildGraph } from "../../src/graph/build.js";
import { describeBreak } from "../../src/util/confidence.js";
import { writeFiles } from "./fixture.js";

/** What an edit breaks in its own file and others of a project that was indexed before it, each as `cost is gone -> buyer.js:L2`. */
export async function breaksAfter(root, file, before, after) {
    writeFiles(root, { [file]: before });
    await buildGraph(root);
    writeFiles(root, { [file]: after });
    return whenReady([{ root, file }], () => findBreaks(root, file, before, after, { withOwnFile: true }).map(describeBreak));
}
