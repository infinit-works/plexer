package acme
fun normalize(s: String): String = s.lowercase()
fun runBlock(items: List<String>, fn: (String) -> String): List<String> = items.map { fn(it) }
fun execute(enc: Encoder, items: List<String>) {
    // DecoyEncoder.encode("ignored")
    val b: Box<BoxTarget> = Box(BoxTarget())
    b.unwrap().deliver("box")
    Builder.create().withMode("fast").build().commit("fluent")
    runBlock(items) { normalize(it) }
    enc.encode("cha")
}
