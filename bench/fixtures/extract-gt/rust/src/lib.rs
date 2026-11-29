pub mod contracts;
pub mod impls;
pub mod inner;
pub mod decoy;
pub use inner::format_key;
use contracts::{BoxTarget, Boxed, Store};
use impls::Builder;
fn apply_cb(s: &str, cb: fn(&str) -> String) -> String {
    cb(s)
}
pub fn run_all(store: &dyn Store, raw: &str) -> bool {
    // DecoyStore::put("ignored")
    let b = Boxed { item: BoxTarget };
    b.unwrap().deliver("box");
    Builder::new().with_tag("v1").build().commit("fluent");
    apply_cb(raw, format_key);
    let closure = |k: &str| store.put(k);
    closure("cha")
}
