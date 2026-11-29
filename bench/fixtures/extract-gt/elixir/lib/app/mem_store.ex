defmodule App.MemStore do
  @behaviour App.Store
  defstruct [:name]
  @impl App.Store
  def put(k), do: byte_size(k) > 0
  def with_tag(state, _tag), do: state
  def commit(state), do: put(state.name)
  defp secret_check(v), do: v
end
