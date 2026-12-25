/**
 * The tools under test. Each adapter exposes:
 *   version(), index(root), links(root), and later suites add ask() and callers().
 *
 * links() returns every "X is used here" claim a tool stores, as
 *   { name, file, start, end, by: { file, start, end }, sites: [line], tier }
 * where file/start/end locate the definition and `by` locates the code that uses it.
 */
import * as codegraph from "./codegraph.js";
import * as memory from "./codebase-memory.js";
import * as plexer from "./plexer.js";
import * as text from "./text.js";

export const TOOLS = { plexer, codegraph, "codebase-memory": memory, text };
