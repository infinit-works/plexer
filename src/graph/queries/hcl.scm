; Blocks are defined in `generic.js`, because a query can't join their labels.

(function_call (identifier) @name) @reference.call

(expression
  (variable_expr (identifier) @ignore)
  .
  (get_attr (identifier) @name)
  (#any-of? @ignore "var" "local" "module")) @reference.class
