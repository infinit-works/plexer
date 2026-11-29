func formatTag(_ s: String) -> String {
    return s
}
func applyClosure(_ items: [String], _ fn: (String) -> String) -> [String] {
    return items.map { fn($0) }
}
func runApp(transport: Transport, items: [String]) -> Bool {
    // DecoyTransport.send("ignored")
    let box: Box<BoxTarget> = Box(item: BoxTarget())
    _ = box.unwrap().deliver("box")
    _ = Builder.create().withRetry(2).build().commit("fluent")
    _ = applyClosure(items) { formatTag($0) }
    return transport.send("cha")
}
