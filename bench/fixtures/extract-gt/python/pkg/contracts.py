from abc import ABC, abstractmethod
from typing import Generic, TypeVar
T = TypeVar("T")
def trace_call(fn):
    return fn
class Storage(ABC):
    @abstractmethod
    def save(self, key: str) -> bool:
        pass
class BoxTarget:
    def deliver(self, msg: str) -> bool:
        return len(msg) > 0
class Box(Generic[T]):
    def __init__(self, item: T):
        self.item = item
    def unwrap(self) -> T:
        return self.item
