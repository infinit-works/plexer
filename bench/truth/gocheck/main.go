// Prints every type error in a Go module as "file:line<TAB>message", tests included: gocheck DIR
//
// `go build` and `go vet` stop at the first broken package, which hides broken callers in packages that import it.
// go/packages keeps going.
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/tools/go/packages"
)

func main() {
	root, _ := filepath.Abs(os.Args[1])
	mode := packages.NeedName | packages.NeedFiles | packages.NeedSyntax | packages.NeedTypes | packages.NeedTypesInfo | packages.NeedDeps | packages.NeedImports | packages.NeedModule
	loaded, err := packages.Load(&packages.Config{Mode: mode, Dir: root, Tests: true}, "./...")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	seen := map[string]bool{}
	packages.Visit(loaded, nil, func(pkg *packages.Package) {
		for _, problem := range pkg.Errors {
			at := strings.SplitN(problem.Pos, ":", 3)
			rel, err := filepath.Rel(root, at[0])
			if len(at) < 2 || err != nil || strings.HasPrefix(rel, "..") {
				continue
			}
			seen[fmt.Sprintf("%s:%s\t%s", filepath.ToSlash(rel), at[1], strings.ReplaceAll(problem.Msg, "\n", " "))] = true
		}
	})
	out := make([]string, 0, len(seen))
	for line := range seen {
		out = append(out, line)
	}
	sort.Strings(out)
	fmt.Println(strings.Join(out, "\n"))
}
