# Edits and what they break

Each file has a small project and edits of it. `test/blast/broken-uses.test.js` applies every edit alone and compares what it breaks in other files.

```
-- store.ts --                       a file of the project
export function load(id: string) {}
== store.ts: rename a function       an edit of that file
- export function load(id: string) {}
+ export function fetch(id: string) {}
breaks main.ts:3 load is gone        all lines in other files that broke, or "nothing"
```

What breaks follows what a type checker says about the edited project. Next to every kind of break there is a similar edit that breaks nothing.

The lists were compared with tsc, pyright, go vet, cargo, javac, gcc and g++. They differ in three ways on purpose:

- A lost import breaks each line that uses the name. A compiler reports only the import.
- Swapped parameters of the same type are listed, although they compile.
- A name that a parent outside the project could have is not listed.

Not found yet: a lambda in Java for an interface that asks for another method.
