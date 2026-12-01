defmodule RoomsElixirWeb.Router do
  use Plug.Router

  plug :match
  plug Plug.Parsers, parsers: [:json], pass: ["application/json"], json_decoder: Jason
  plug :dispatch

  get "/health" do
    body =
      Jason.encode!(%{
        status: "ok",
        service: "rooms_elixir",
        active_rooms: RoomsElixir.RoomServer.active_room_count()
      })

    conn
    |> put_resp_content_type("application/json")
    |> send_resp(200, body)
  end

  post "/internal/notify" do
    expected = Application.get_env(:rooms_elixir, :internal_notify_secret, "")
    provided = conn |> Plug.Conn.get_req_header("x-internal-secret") |> List.first() || ""

    if byte_size(expected) == 0 or not Plug.Crypto.secure_compare(provided, expected) do
      conn
      |> put_resp_content_type("application/json")
      |> send_resp(401, Jason.encode!(%{error: "unauthorized"}))
    else
      case conn.body_params do
        %{"user_id" => user_id, "event" => event} = params
        when is_integer(user_id) and is_binary(event) and byte_size(event) > 0 ->
          payload =
            case Map.get(params, "payload") do
              p when is_map(p) -> p
              _ -> %{}
            end

          RoomsElixirWeb.UserChannel.broadcast_user_event(user_id, event, payload)

          conn
          |> put_resp_content_type("application/json")
          |> send_resp(200, Jason.encode!(%{ok: true}))

        _ ->
          conn
          |> put_resp_content_type("application/json")
          |> send_resp(400, Jason.encode!(%{error: "invalid_payload"}))
      end
    end
  end

  match _ do
    send_resp(conn, 404, "Not found")
  end
end
