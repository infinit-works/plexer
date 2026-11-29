pub trait Store {
    fn put(&self, key: &str) -> bool;
}
pub struct BoxTarget;
impl BoxTarget {
    pub fn deliver(&self, msg: &str) -> bool {
        !msg.is_empty()
    }
}
pub struct Boxed<T> {
    pub item: T,
}
impl<T> Boxed<T> {
    pub fn unwrap(self) -> T {
        self.item
    }
}
