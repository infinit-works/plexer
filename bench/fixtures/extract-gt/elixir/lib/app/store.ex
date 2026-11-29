defmodule App.Store do
  @callback put(String.t()) :: boolean()
  def format_key(k), do: String.trim(k)
end
