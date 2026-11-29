class HttpTransport: Transport {
    func send(_ payload: String) -> Bool {
        return !payload.isEmpty
    }
}
class FluentTarget {
    func commit(_ tag: String) -> Bool {
        return !tag.isEmpty
    }
}
class Builder {
    func withRetry(_ n: Int) -> Builder {
        return self
    }
    func build() -> FluentTarget {
        return FluentTarget()
    }
    static func create() -> Builder {
        return Builder()
    }
}
