from .contracts import Box, BoxTarget, Storage
from .impl import create_builder
from . import normalize_item
def apply_all(items, fn):
    return [fn(x) for x in items]
def run_pipeline(store: Storage, unknown_dep, items):
    # DecoyStorage.save("ignored")
    box = Box[BoxTarget](BoxTarget())
    box.unwrap().deliver("box")
    create_builder().limit(5).build().commit("fluent")
    apply_all(items, normalize_item)
    unknown_dep.save("trap")
    return store.save("cha")
