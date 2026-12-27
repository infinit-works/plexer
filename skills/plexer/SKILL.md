---
name: plexer
description: >-
  Finds the code behind a request with a map of this repository.
  One `plexer explore` call returns the relevant source with its callers, call
  paths, and what a change would break. Load it first, before grepping or
  reading files, when a request to fix, add, change, improve, or remove
  something does not say which file to edit, and for questions about how
  something works, where it lives, what uses it, or what breaks if it changes.
  Also use for /plexer and for renames, moves, or signature changes across
  files. Skip for edits to one known file, docs, config, git, running commands,
  and codebase health audits (`plexer-health`).
---

# Plexer (`/plexer`)

Start with one call:

```bash
plexer explore "how does an upload get retried when storage fails"   # the flow, with source
plexer explore "handleUpload writeBlob"                              # the call path between symbols
plexer explore "src/upload/store.js:storeWithRetry"                  # one symbol: body, callers, tests, impact
```

It prints line-numbered source from the current files, so treat those lines as already read and edit from them. Further places follow, best first: `plexer read` the ones you need. If the answer misses, ask again with a name it showed or a word the code would use.

## Pick the next step

- **Find text:** `plexer grep "<pattern>" --in src` groups hits by the function around them. Plain `rg` is fine for docs, logs, and config.
- **Read more:** `plexer read a.js:parseRow b.js:L10-L40` takes several symbols or ranges at once.
- **Before changing shared code:** `plexer callers <symbol>` lists every call site.
- **Change many files:** `plexer rename <file:symbol> <new>`, `plexer move <src> <dst>`, or `plexer refactor change-signature`. The first two write at once, and `--dry-run` only shows the change. `refactor` only shows it until you add `--apply`. `--test` runs the tests that the change reaches.
- **After editing:** `plexer blast --diff` says what broke, who uses what you changed, and which docs and settings name it. `plexer test` runs only the tests your change reaches.

Combine independent lookups in one call: `plexer batch "read a.js:L1-L40" "callers parseRow"`. Run `plexer --help` or `plexer <command> --help` for everything else.

## Know the limits

The map comes from reading the code, not running it. Calls made through reflection, macros, or string lookups can be missing, so "no static call path" does not prove two things are unrelated. Before a breaking change, grep for the name as well.

If a command fails or the repository has no `plexer/` index, use your normal tools and say so once. `plexer build` creates the index, and `plexer setup --check` says what is wrong with the setup.
