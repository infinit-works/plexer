// Prints named function ranges of Go files as JSON: go run scopes.go ROOT < files.
package main

import (
	"bufio"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
)

type scopes struct {
	Functions [][3]int `json:"functions"`
	Imports   [][2]int `json:"imports"`
}

func main() {
	out := map[string]scopes{}
	files := token.NewFileSet()
	lines := bufio.NewScanner(os.Stdin)
	for lines.Scan() {
		tree, err := parser.ParseFile(files, filepath.Join(os.Args[1], lines.Text()), nil, 0)
		if err != nil {
			continue
		}
		line := func(p token.Pos) int { return files.Position(p).Line }
		found := scopes{Functions: [][3]int{}, Imports: [][2]int{}}
		for _, spec := range tree.Imports {
			found.Imports = append(found.Imports, [2]int{line(spec.Pos()), line(spec.End())})
		}
		for _, decl := range tree.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok {
				found.Functions = append(found.Functions, [3]int{line(fn.Pos()), line(fn.End()), line(fn.Name.Pos())})
			}
		}
		out[lines.Text()] = found
	}
	json.NewEncoder(os.Stdout).Encode(out)
}
