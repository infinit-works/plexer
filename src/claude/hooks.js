/** What the installed Claude Code hook script runs. */
import { pathToFileURL } from "node:url";
import { dispatchHostEvent } from "../hooks/dispatch.js";

export const main = (event) => dispatchHostEvent(event);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]);
