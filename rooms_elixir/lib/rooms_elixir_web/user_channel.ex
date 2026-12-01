defmodule RoomsElixirWeb.UserChannel do
  @moduledoc """
  Personal real-time channel (`user:me`) for each authenticated user.
  Receives server-pushed events (playlist updates, download progress, etc.)
  multiplexed over the same Phoenix WebSocket used by Jam Rooms.
  """

  use Phoenix.Channel

  @impl true
  def join("user:me", _params, socket) do
    user = socket.assigns.user
    Phoenix.PubSub.subscribe(RoomsElixir.PubSub, user_topic(user.user_id))
    {:ok, %{user_id: user.user_id}, socket}
  end

  def join("user:" <> _other, _params, _socket) do
    {:error, %{reason: "forbidden"}}
  end

  @impl true
  def handle_info({:user_event, event, payload}, socket) when is_binary(event) and is_map(payload) do
    push(socket, event, payload)
    {:noreply, socket}
  end

  def handle_info(_msg, socket) do
    {:noreply, socket}
  end

  @spec broadcast_user_event(integer(), String.t(), map()) :: :ok | {:error, term()}
  def broadcast_user_event(user_id, event, payload)
      when is_integer(user_id) and is_binary(event) and is_map(payload) do
    Phoenix.PubSub.broadcast(
      RoomsElixir.PubSub,
      user_topic(user_id),
      {:user_event, event, payload}
    )
  end

  defp user_topic(user_id), do: "user_events:#{user_id}"
end
