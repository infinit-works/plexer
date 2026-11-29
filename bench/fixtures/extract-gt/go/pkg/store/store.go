package store
type Store interface {
    Put(k string) bool
    Has(k string) bool
}
type MemStore struct{}
func (m *MemStore) Put(k string) bool {
    return len(k) > 0
}
func (m *MemStore) Has(k string) bool {
    return len(k) > 0
}
type BoxTarget struct{}
func (bt *BoxTarget) Deliver(msg string) bool {
    return len(msg) > 0
}
type Box[T any] struct {
    Val T
}
func (b *Box[T]) Get() T {
    return b.Val
}
func NewStore() Store {
    return &MemStore{}
}
