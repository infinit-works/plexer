use crate::contracts::Store;
#[derive(Default)]
pub struct MemStore;
impl Store for MemStore {
    fn put(&self, key: &str) -> bool {
        !key.is_empty()
    }
}
pub struct FluentTarget;
impl FluentTarget {
    pub fn commit(&self, tag: &str) -> bool {
        !tag.is_empty()
    }
}
pub struct Builder;
impl Builder {
    pub fn new() -> Self { Self }
    pub fn with_tag(self, _tag: &str) -> Self { self }
    pub fn build(self) -> FluentTarget { FluentTarget }
}
