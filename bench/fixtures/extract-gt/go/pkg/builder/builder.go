package builder
type FluentTarget struct{}
func (f *FluentTarget) Commit(tag string) bool {
    return len(tag) > 0
}
type Builder struct {
    tag string
}
func NewBuilder() *Builder {
    return &Builder{}
}
func (b *Builder) WithTag(t string) *Builder {
    b.tag = t
    return b
}
func (b *Builder) Build() *FluentTarget {
    return &FluentTarget{}
}
