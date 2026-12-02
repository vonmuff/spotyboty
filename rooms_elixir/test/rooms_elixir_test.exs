defmodule RoomsElixirTest do
  use ExUnit.Case

  alias RoomsElixir.{RoomServer, TelegramAuth}

  test "TelegramAuth verifies valid HMAC-SHA256 initData and rejects tampered or expired data" do
    bot_token = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11"
    user_json = Jason.encode!(%{"id" => 42, "first_name" => "Alex", "username" => "alex_dev"})
    fresh_ts = Integer.to_string(System.system_time(:second))
    params = [{"auth_date", fresh_ts}, {"user", user_json}]
    data_check_string = Enum.map_join(params, "\n", fn {k, v} -> "#{k}=#{v}" end)
    secret_key = :crypto.mac(:hmac, :sha256, "WebAppData", bot_token)
    hash = :crypto.mac(:hmac, :sha256, secret_key, data_check_string) |> Base.encode16(case: :lower)

    init_data = URI.encode_query(params ++ [{"hash", hash}])
    assert {:ok, %{user_id: 42, name: "Alex", username: "alex_dev"}} = TelegramAuth.verify(init_data, bot_token)
    assert {:error, :invalid_signature} = TelegramAuth.verify(init_data <> "x", bot_token)

    # Expired auth_date (> 24h) must be rejected
    old_params = [{"auth_date", "1700000000"}, {"user", user_json}]
    old_dcs = Enum.map_join(old_params, "\n", fn {k, v} -> "#{k}=#{v}" end)
    old_hash = :crypto.mac(:hmac, :sha256, secret_key, old_dcs) |> Base.encode16(case: :lower)
    old_init_data = URI.encode_query(old_params ++ [{"hash", old_hash}])
    assert {:error, :expired} = TelegramAuth.verify(old_init_data, bot_token)
  end

  test "RoomServer syncs track, playback, permissions, and host transfer" do
    room_id = "test_room_#{System.unique_integer([:positive])}"
    {:ok, _pid} = RoomServer.ensure_started(room_id, 101)

    track = %{
      "file_id" => "AwACAgIAAxkBAA",
      "title" => "Nightcall",
      "performer" => "Kavinsky",
      "stream_url" => "/api/stream?id=1&exp=9999999999&sig=abc",
      "cover_url" => "/api/cover?id=1&exp=9999999999&sig=abc"
    }

    assert {:ok, state} = RoomServer.sync_track(room_id, 101, track, true)
    assert state.track.title == "Nightcall"
    assert state.is_playing == true

    # Guest cannot control in "host" mode
    assert {:error, :forbidden} = RoomServer.sync_playback(room_id, 202, false, 12.5)

    # Host switches mode to "all"
    assert {:ok, state2} = RoomServer.set_control_mode(room_id, 101, "all")
    assert state2.control_mode == "all"

    # Now guest can pause/seek
    assert {:ok, state3} = RoomServer.sync_playback(room_id, 202, false, 15.25)
    assert state3.is_playing == false
    assert state3.position_sec == 15.25

    # Rejects arbitrary external URLs
    bad_track = Map.put(track, "stream_url", "https://evil.example/a.mp3")
    assert {:error, :invalid_media_url} = RoomServer.sync_track(room_id, 101, bad_track, true)
  end

  test "Internal notify endpoint authenticates and broadcasts user events via PubSub" do
    Application.put_env(:rooms_elixir, :internal_notify_secret, "test-secret-123")
    Phoenix.PubSub.subscribe(RoomsElixir.PubSub, "user_events:777")

    opts = RoomsElixirWeb.Router.init([])

    # Unauthorized request must return 401
    bad_conn =
      Plug.Test.conn(:post, "/internal/notify", Jason.encode!(%{user_id: 777, event: "playlist_updated"}))
      |> Plug.Conn.put_req_header("content-type", "application/json")
      |> Plug.Conn.put_req_header("x-internal-secret", "wrong")
      |> RoomsElixirWeb.Router.call(opts)

    assert bad_conn.status == 401

    # Valid request returns 200 and delivers PubSub event
    ok_conn =
      Plug.Test.conn(
        :post,
        "/internal/notify",
        Jason.encode!(%{
          user_id: 777,
          event: "playlist_updated",
          payload: %{action: "added", file_id: "file_abc"}
        })
      )
      |> Plug.Conn.put_req_header("content-type", "application/json")
      |> Plug.Conn.put_req_header("x-internal-secret", "test-secret-123")
      |> RoomsElixirWeb.Router.call(opts)

    assert ok_conn.status == 200
    assert_receive {:user_event, "playlist_updated", %{"action" => "added", "file_id" => "file_abc"}}
  end

  test "TelegramAuth.verify_pwa_session verifies valid sb_session cookie and rejects expired/tampered" do
    bot_token = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11"
    media_key = :crypto.hash(:sha256, "media:" <> bot_token) |> Base.encode16(case: :lower)
    exp = System.system_time(:second) + 3600
    sig =
      :crypto.mac(:hmac, :sha256, media_key, "pwa:session:99:#{exp}")
      |> Base.encode16(case: :lower)
      |> binary_part(0, 32)

    token = "99.#{exp}.#{sig}"
    assert {:ok, %{user_id: 99}} = TelegramAuth.verify_pwa_session(token, bot_token)
    assert {:error, :invalid_signature} = TelegramAuth.verify_pwa_session("99.#{exp}." <> String.duplicate("0", 32), bot_token)

    expired_exp = System.system_time(:second) - 60
    expired_sig =
      :crypto.mac(:hmac, :sha256, media_key, "pwa:session:99:#{expired_exp}")
      |> Base.encode16(case: :lower)
      |> binary_part(0, 32)
    assert {:error, :expired} = TelegramAuth.verify_pwa_session("99.#{expired_exp}.#{expired_sig}", bot_token)
  end
end
