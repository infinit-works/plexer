// Preloaded by `npm test` so results do not depend on the developer's machine.
import { delimiter, join, resolve } from 'node:path';

// Never talk to the user's own daemon.
process.env.PLEXER_NO_DAEMON = '1';
// Hooks behave differently when `plexer` is on PATH, so always provide this checkout's.
process.env.PATH = [join(resolve(import.meta.dirname, '../..'), 'bin'), process.env.PATH].join(delimiter);
