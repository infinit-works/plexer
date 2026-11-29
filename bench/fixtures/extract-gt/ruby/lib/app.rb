require_relative "mem_store"
def normalize_key(k)
  k.downcase
end
def run_with_block(items)
  items.each { |x| yield(x) }
end
def execute(items, unknown_dep)
  # DecoyStore.new.save("ignored")
  StoreBuilder.create.with_tag("v1").build.save("fluent")
  run_with_block(items) { |x| normalize_key(x) }
  unknown_dep.save("trap")
end
