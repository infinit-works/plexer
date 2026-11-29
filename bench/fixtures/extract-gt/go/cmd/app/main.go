package main
import (
    "example.com/extractgt/pkg/builder"
    "example.com/extractgt/pkg/store"
)
func formatKey(s string) string {
    return s
}
func applyFn(v string, fn func(string) string) string {
    return fn(v)
}
func Run(s store.Store, items []string) bool {
    // DecoyStore.Put("ignored")
    box := &store.Box[*store.BoxTarget]{Val: &store.BoxTarget{}}
    box.Get().Deliver("box")
    builder.NewBuilder().WithTag("v1").Build().Commit("fluent")
    fac := store.NewStore()
    fac.Put("factory")
    applyFn(items[0], formatKey)
    fn := func(x string) bool { return s.Put(x) }
    return fn("cha")
}
