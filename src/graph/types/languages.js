/** The languages whose types and uses `collect.js` reads, by the name that `../languages.js` gives them. */
import { go } from "./go.js";
import { python } from "./python.js";
import { typescript } from "./typescript.js";

export const TYPE_LANGUAGES = { go, python, typescript, tsx: typescript, javascript: typescript };
