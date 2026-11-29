defmodule App.Runner do
  alias App.MemStore, as: StoreImpl
  alias App.Store
  def run(items, state) do
    # App.Decoy.put("ignored")
    state
    |> StoreImpl.with_tag("v1")
    |> StoreImpl.commit()
    Enum.map(items, fn x -> Store.format_key(x) end)
    StoreImpl.put("direct")
  end
end
