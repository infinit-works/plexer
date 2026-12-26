# Who uses what, line by line

Small projects, named after their language; in one of them Kotlin and Java use each other. A comment at the end of a line names the definitions that the line uses:

```
repo.save(user)     // -> Repo.save
```

- `->` names everything the line links to: calls, types, constants, parents. A line without it links to nothing.
- A target is the part of an id after `#`. With several definitions of that name, it is the whole id: `src/a.ts#Repo`.
- A call that can reach overrides names those too.
- `?` in front of a target means that Plexer does not find this link yet. The test fails when it starts to, so the mark goes.
- Not listed: imports, local variables and parameters, a definition that names itself without calling itself, and
  uses of definitions that Plexer has no node for, such as the fields of a Python class.

`test/graph/uses.test.js` checks each line.
