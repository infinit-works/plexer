protocol Transport {
    func send(_ payload: String) -> Bool
}
class BoxTarget {
    func deliver(_ msg: String) -> Bool {
        return !msg.isEmpty
    }
}
struct Box<T> {
    let item: T
    func unwrap() -> T {
        return item
    }
}
