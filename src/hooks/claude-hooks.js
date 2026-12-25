import { pathToFileURL } from 'node:url';
import { editedFilePath, handlePostEdit, handleStop, readOrientation, recordFileEdit, triggerBackgroundSync, underPlexer } from './engine/post-tool.js';
import { MIN_PROMPT_CHARS, LEADING_SLASH_COMMANDS_RE, READ_ONLY_SLASH_RE, stripLeadingSlashCommands, isSyntheticOrMetaPrompt, cleanPromptBoilerplate, detectPromptIntent } from './prompt/intent.js';
import { HOOK_BUDGETS } from './prompt/budget.js';
import { computeCoEditPointers, lastFileScopeHint } from './prompt/search.js';
import { queryPromptContext } from './prompt/pin.js';

export {
    MIN_PROMPT_CHARS, LEADING_SLASH_COMMANDS_RE, READ_ONLY_SLASH_RE,
    stripLeadingSlashCommands, isSyntheticOrMetaPrompt,
    cleanPromptBoilerplate, detectPromptIntent,
    HOOK_BUDGETS, computeCoEditPointers, lastFileScopeHint,
    underPlexer, editedFilePath, recordFileEdit, readOrientation,
    handlePostEdit, triggerBackgroundSync, handleStop, queryPromptContext,
};

export async function main(event = process.argv[2], input = undefined, opts = {}) {
    const url = new URL(['..', 'hooks', 'index.js'].join('/'), import.meta.url).href;
    const { dispatchHostEvent } = await import(url);
    return dispatchHostEvent(event, input, opts);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await main();
}
