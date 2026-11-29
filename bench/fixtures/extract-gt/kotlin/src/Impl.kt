package acme
@Tracked
open class JsonEncoder : Encoder {
    override fun encode(v: String): String = v.trim()
}
class FluentTarget {
    fun commit(tag: String): Boolean = tag.isNotEmpty()
}
class Builder {
    fun withMode(m: String): Builder = this
    fun build(): FluentTarget = FluentTarget()
    companion object {
        fun create(): Builder = Builder()
    }
}
