/**
 * The tools under test. Each adapter exposes:
 *   version(), index(root), graph(root), which returns { nodes, links }, and searches: named commands from (root, question) to text.
 *
 * A node is { name, file, start, end }. A link is a stored "this node is used here" claim: the used node's fields plus
 * by: the node that uses it, sites: the lines it is used on when the tool keeps them, and tier: the tool's own label.
 */
import * as codegraph from "./codegraph.js";
import * as memory from "./codebase-memory.js";
import * as plexer from "./plexer.js";
import * as baseline from "./plexer.js?baseline";
import * as text from "./text.js";

export const TOOLS = { plexer, baseline, codegraph, "codebase-memory": memory, text };
