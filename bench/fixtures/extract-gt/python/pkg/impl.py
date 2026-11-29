from .contracts import Storage, trace_call
class DiskStorage(Storage):
    @trace_call
    def save(self, key: str) -> bool:
        return len(key) > 0
class FluentTarget:
    def commit(self, tag: str) -> bool:
        return len(tag) > 0
class QueryBuilder:
    def limit(self, n: int) -> "QueryBuilder":
        return self
    def build(self) -> FluentTarget:
        return FluentTarget()
def create_builder() -> QueryBuilder:
    return QueryBuilder()
