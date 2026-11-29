package acme
annotation class Tracked
interface Encoder {
    fun encode(v: String): String
}
class BoxTarget {
    fun deliver(msg: String): Boolean = msg.isNotEmpty()
}
class Box<T>(val value: T) {
    fun unwrap(): T = value
}
