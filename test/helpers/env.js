// Preloaded by `npm test` so results do not depend on the developer's machine.
import { delimiter, join, resolve } from "node:path";

// Never talk to the user's own daemon.
process.env.PLEXER_NO_DAEMON = "1";
// Nor use what the user's own checkouts share.
process.env.PLEXER_NO_AST_CAS = "1";
process.env.PLEXER_NO_HEALTH_CAS = "1";
// Never inherit host-specific output caps from whichever IDE/agent runs `npm test`.
delete process.env.ANTIGRAVITY_AGENT;
delete process.env.AGY_PIPE_CAP;
// Hooks behave differently when `plexer` is on PATH, so always provide this checkout's.
process.env.PATH = [join(resolve(import.meta.dirname, "../.."), "bin"), process.env.PATH].join(delimiter);
