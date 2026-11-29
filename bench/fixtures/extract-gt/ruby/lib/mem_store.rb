require_relative "contracts"
class MemStore < BaseStore
  include Auditable
  def save(key)
    audit_log(key)
    super(key)
  end
end
class StoreBuilder
  def with_tag(tag)
    self
  end
  def build
    MemStore.new
  end
  def self.create
    new
  end
end
