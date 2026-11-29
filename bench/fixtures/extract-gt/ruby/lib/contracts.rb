module Auditable
  def audit_log(msg)
    msg.strip
  end
end
class BaseStore
  def save(key)
    !key.empty?
  end
end
