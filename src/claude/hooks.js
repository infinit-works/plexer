import { pathToFileURL } from 'node:url';
import { main } from '../hooks/claude-hooks.js';

export * from '../hooks/claude-hooks.js';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await main(process.argv[2]);
}
