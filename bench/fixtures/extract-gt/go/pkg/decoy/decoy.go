package decoy
type DecoyStore struct{}
func (d *DecoyStore) Put(k string) bool {
    return false
}
type DecoyBox struct{}
func (d *DecoyBox) Get() int {
    return 0
}
