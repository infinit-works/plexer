(struct_specifier name: (type_identifier) @name body:(_)) @definition.class

; `class Window::Impl { … }`, outside the class that it belongs to
(_ name: (qualified_identifier
    name: [
      (type_identifier) @name
      (qualified_identifier name: (type_identifier) @name)
      (qualified_identifier name: (qualified_identifier name: (type_identifier) @name))
    ]) body: (field_declaration_list)) @definition.class

(union_specifier name: (type_identifier) @name body: (_)) @definition.class

(namespace_definition name: (namespace_identifier) @name) @definition.module

(preproc_def name: (identifier) @name) @definition.constant

(preproc_function_def name: (identifier) @name) @definition.function

(function_declarator declarator: (identifier) @name) @definition.function

(function_declarator declarator: (field_identifier) @name) @definition.method

(function_declarator
  declarator: (qualified_identifier
    name: [
      (identifier) @name
      (qualified_identifier name: (identifier) @name)
      (qualified_identifier name: (qualified_identifier name: (identifier) @name))
    ])) @definition.method

(type_definition declarator: (_) @name) @definition.type

(enum_specifier name: (type_identifier) @name body: (_)) @definition.enum

(class_specifier name: (type_identifier) @name body: (_)) @definition.class
