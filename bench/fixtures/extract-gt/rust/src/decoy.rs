pub struct DecoyStore;
impl DecoyStore {
    pub fn put(&self, _key: &str) -> bool { false }
}
pub struct ShadowBox;
impl ShadowBox {
    pub fn unwrap(self) -> i32 { 0 }
}
