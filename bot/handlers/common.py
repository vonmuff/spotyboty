import re

from aiogram import F, Router, types
from aiogram.filters import Command, CommandObject, CommandStart
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup, WebAppInfo

from bot.config import WEBAPP_URL
from bot.keyboards import main_keyboard
from web.server import sign_pwa_token, PWA_LOGIN_TOKEN_TTL

router = Router()


_ROOM_CODE_RE = re.compile(r"^[a-zA-Z0-9_-]{4,24}$")


@router.message(CommandStart())
async def cmd_start(message: types.Message, command: CommandObject):
    args = (command.args or "").strip()
    if args.startswith("room_"):
        room_id = args[5:]
        if _ROOM_CODE_RE.match(room_id):
            markup = InlineKeyboardMarkup(inline_keyboard=[
                [InlineKeyboardButton(
                    text="🎧 Войти в Jam-комнату",
                    web_app=WebAppInfo(url=f"{WEBAPP_URL}/?room={room_id}"),
                )]
            ])
            await message.answer(
                f"🎧 Тебя пригласили в Jam-комнату <code>{room_id}</code>!\n"
                "Нажми кнопку ниже, чтобы подключиться:",
                reply_markup=markup,
                parse_mode="HTML",
            )
            return

    if args.startswith("track_"):
        track_id = args[6:]
        if track_id.isdigit():
            markup = InlineKeyboardMarkup(inline_keyboard=[
                [InlineKeyboardButton(
                    text="🎧 Слушать трек",
                    web_app=WebAppInfo(url=f"{WEBAPP_URL}/?track={track_id}"),
                )]
            ])
            await message.answer(
                "🎵 С тобой поделились треком в SpotyBoty!\n"
                "Нажми кнопку ниже, чтобы послушать и сохранить:",
                reply_markup=markup,
                parse_mode="HTML",
            )
            return

    await message.answer(
        "Привет! Я музыкальный бот 🎧\n\n"
        "Отправь мне ссылку на <b>Spotify, YouTube, YouTube Music или SoundCloud</b> либо просто напиши название песни.\n"
        "⚠️ <b>Совет:</b> для точного поиска по тексту пиши ИМЯ АВТОРА и название (например, <code>Queen - Bohemian Rhapsody</code>).",
        reply_markup=main_keyboard,
        parse_mode="HTML",
    )


@router.message(F.text.in_({"How to use", "🆘 How to use", "🆘 Как пользоваться"}))
async def btn_help(message: types.Message):
    await message.answer(
        "<b>How to use SpotyBoty</b>\n\n"
        "• Send a song name (<code>Artist - Title</code> works best) or paste a link from Spotify (track, album, or playlist), YouTube, YouTube Music, or SoundCloud.\n"
        "• Text search shows results you can flip through. Tracks marked with ⚡ are already cached and sent right away.\n"
        "• Open <b>My Playlist</b> to launch the Mini App: search and import Spotify playlists in-app, organize playlists, adjust the EQ, check your listening stats, or start a Jam Room with friends.\n"
        "• Send <code>/app</code> to install SpotyBoty as a standalone PWA with offline playback.",
        parse_mode="HTML",
    )


@router.message(F.text.in_({"About", "ℹ️ About", "ℹ️ О боте"}))
async def btn_info(message: types.Message):
    await message.answer(
        "<b>SpotyBoty</b>\n\n"
        "A self-hosted Telegram music bot, Mini App, and offline PWA. "
        "It searches and downloads tracks, albums, and playlists from Spotify, YouTube, YouTube Music, and SoundCloud, and syncs your library in real time.\n\n"
        "The player includes a 64-bar waveform seekbar, 6-band EQ, EBU R128 loudness normalization, Jam Rooms for synchronized group listening, listening stats, and offline storage via <code>/app</code>.\n\n"
        "Search and downloads for artists from Russia are blocked.",
        parse_mode="HTML",
    )


@router.message(F.text.in_({"My Playlist", "🎵 My Playlist", "🎵 Мой плейлист"}))
async def btn_playlist(message: types.Message):
    markup = InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(
            text="Open Playlist",
            web_app=WebAppInfo(url=WEBAPP_URL),
        )]
    ])
    await message.answer("Manage your saved tracks in the player:", reply_markup=markup)


@router.message(Command("app"))
async def cmd_pwa_app(message: types.Message):
    token = sign_pwa_token(message.from_user.id, ttl_sec=PWA_LOGIN_TOKEN_TTL, purpose="login")
    login_url = f"{WEBAPP_URL}/?pwa_login={token}"
    markup = InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text="📲 Открыть в браузере (PWA / Оффлайн)", url=login_url)]
    ])
    await message.answer(
        "📲 <b>SpotyBoty как отдельное приложение (с оффлайн-режимом)</b>\n\n"
        "1. Нажми кнопку ниже — ссылка откроется в Chrome / Safari (действует 15 мин).\n"
        "2. В браузере выбери <b>«Установить приложение»</b> (Android/ПК) или <b>«Поделиться → На экран Домой»</b> (iPhone).\n"
        "3. Сохраняй треки оффлайн и слушай даже в авиарежиме ✈️",
        reply_markup=markup,
        parse_mode="HTML",
    )
