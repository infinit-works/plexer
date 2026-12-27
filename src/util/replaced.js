/** Names of older versions, and what gives the same answer now. The command line and the MCP server share this list. */
const COMMANDS = {
    ask: 'plexer explore "<question>"',
    pack: "plexer explore <symbol>",
    trace: "plexer explore <from> <to>",
    dossier: "plexer map",
    skeleton: "plexer read --skeleton <file>",
    outline: "plexer read --skeleton <file>",
    symbols: "plexer read --skeleton <file>",
};
const MCP_TOOLS = {
    plexer_find_code: "plexer_explore",
    plexer_file_api: 'plexer_read with "skeleton": true',
    ask: 'op "explore"',
    find: 'op "explore"',
    trace: 'op "explore" with both names',
    dossier: 'op "map"',
    skeleton: 'op "read" with "skeleton": true',
};

const noteOf = (names, name) => (Object.hasOwn(names, name) ? `"${name}" was replaced by ${names[name]}` : null);
export const replacedCommand = (name) => noteOf(COMMANDS, name);
export const replacedMcpName = (name) => noteOf(MCP_TOOLS, name);
