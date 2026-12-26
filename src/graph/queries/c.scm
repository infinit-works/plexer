(struct_specifier name: (type_identifier) @name body:(_)) @definition.struct

(union_specifier name: (type_identifier) @name body: (_)) @definition.class

(preproc_def name: (identifier) @name) @definition.constant

(preproc_function_def name: (identifier) @name) @definition.function

(function_declarator declarator: (identifier) @name) @definition.function

(type_definition declarator: (_) @name) @definition.type

(enum_specifier name: (type_identifier) @name body: (_)) @definition.type
