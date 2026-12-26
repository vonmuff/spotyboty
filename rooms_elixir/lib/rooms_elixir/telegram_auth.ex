defmodule RoomsElixir.TelegramAuth do
  @moduledoc """
  Cryptographic verification of Telegram WebApp `initData` (HMAC-SHA256).
  Matches Telegram Bot API specification and aiogram's `safe_parse_webapp_init_data`.
  """

  @max_auth_age_sec 24 * 3600

  @spec verify(String.t(), String.t()) :: {:ok, map()} | {:error, atom()}
  def verify(init_data, bot_token)
      when is_binary(init_data) and is_binary(bot_token) and byte_size(init_data) > 0 and
             byte_size(bot_token) > 0 do
    params = URI.decode_query(init_data)

    case Map.pop(params, "hash") do
      {nil, _} ->
        {:error, :missing_hash}

      {received_hash, rest} ->
        data_check_string =
          rest
          |> Enum.sort_by(fn {k, _} -> k end)
          |> Enum.map_join("\n", fn {k, v} -> "#{k}=#{v}" end)

        secret_key = :crypto.mac(:hmac, :sha256, "WebAppData", bot_token)

        expected_hash =
          :crypto.mac(:hmac, :sha256, secret_key, data_check_string)
          |> Base.encode16(case: :lower)

        if Plug.Crypto.secure_compare(String.downcase(received_hash), expected_hash) do
          with :ok <- check_auth_date(rest) do
            extract_user(rest)
          end
        else
          {:error, :invalid_signature}
        end
    end
  end

  def verify(_, _), do: {:error, :invalid_input}

  @doc """
  Cryptographic verification of SpotyBoty PWA `sb_session` cookie (`uid.exp.sig`).
  Matches Python `web/server.py` `sign_pwa_token` / `verify_pwa_token`.
  """
  @spec verify_pwa_session(String.t() | nil, String.t()) :: {:ok, map()} | {:error, atom()}
  def verify_pwa_session(token, bot_token)
      when is_binary(token) and is_binary(bot_token) and byte_size(token) > 0 and
             byte_size(bot_token) > 0 do
    case String.split(String.trim(token), ".") do
      [raw_uid, raw_exp, received_sig] when byte_size(received_sig) == 32 ->
        with {uid, ""} when uid > 0 <- Integer.parse(raw_uid),
             {exp, ""} <- Integer.parse(raw_exp),
             true <- exp >= System.system_time(:second) do
          media_sign_key =
            :crypto.hash(:sha256, "media:" <> bot_token)
            |> Base.encode16(case: :lower)

          received_low = String.downcase(received_sig)

          valid? =
            Enum.any?(["ws", "session"], fn purpose ->
              payload = "pwa:#{purpose}:#{uid}:#{exp}"

              expected_sig =
                :crypto.mac(:hmac, :sha256, media_sign_key, payload)
                |> Base.encode16(case: :lower)
                |> binary_part(0, 32)

              Plug.Crypto.secure_compare(received_low, expected_sig)
            end)

          if valid? do
            {:ok, %{user_id: uid, name: "PWA", username: ""}}
          else
            {:error, :invalid_signature}
          end
        else
          false -> {:error, :expired}
          _ -> {:error, :invalid_format}
        end

      _ ->
        {:error, :invalid_format}
    end
  end

  def verify_pwa_session(_, _), do: {:error, :invalid_input}

  defp check_auth_date(%{"auth_date" => raw}) when is_binary(raw) do
    case Integer.parse(raw) do
      {ts, ""} ->
        now = System.system_time(:second)
        if now - ts <= @max_auth_age_sec, do: :ok, else: {:error, :expired}

      _ ->
        {:error, :invalid_auth_date}
    end
  end

  defp check_auth_date(_), do: {:error, :missing_auth_date}

  defp extract_user(%{"user" => user_json}) when is_binary(user_json) do
    case Jason.decode(user_json) do
      {:ok, %{"id" => id} = user} when is_integer(id) ->
        first = Map.get(user, "first_name") || ""
        last = Map.get(user, "last_name") || ""
        username = Map.get(user, "username") || ""

        display_name =
          [first, last]
          |> Enum.map(&String.trim/1)
          |> Enum.reject(&(&1 == ""))
          |> Enum.join(" ")
          |> case do
            "" when username != "" -> "@" <> username
            "" -> "Слушатель"
            name -> name
          end

        {:ok,
         %{
           user_id: id,
           name: String.slice(display_name, 0, 32),
           username: username
         }}

      _ ->
        {:error, :invalid_user_json}
    end
  end

  defp extract_user(_), do: {:error, :missing_user}
end
