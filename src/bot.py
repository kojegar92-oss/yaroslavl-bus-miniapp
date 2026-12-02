from __future__ import annotations

import asyncio
import html
import logging
import os
import re
from typing import Dict, List, Optional, Tuple

from aiogram import Bot, Dispatcher, F, Router
from aiogram.client.default import DefaultBotProperties
from aiogram.enums import ParseMode
from aiogram.exceptions import TelegramBadRequest
from aiogram.filters import Command, CommandStart
from aiogram.types import (
    CallbackQuery,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    KeyboardButton,
    Message,
    ReplyKeyboardMarkup,
)
from dotenv import load_dotenv

from .models import DirectionData, RouteDetails, StopInfo
from .parser import YargortransClient
from .schedule_logic import (
    DAY_LABELS,
    alternate_day_key,
    default_day_key_for_date,
    find_matching_stop_in_opposite,
    format_full_schedule_grid,
    format_wait,
    get_upcoming_trips,
    now_yaroslavl,
    search_stops,
)
from .storage import Storage

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("yaroslavl-bus-bot")

STOPS_PER_PAGE = 8
ROUTE_INPUT_RE = re.compile(r"^\d{1,3}[а-яА-Яa-zA-Z]?$")

DAY_TO_SHORT = {
    "weekday": "w",
    "weekend": "e",
    "saturday": "s",
    "sunday": "u",
    "daily": "d",
}
SHORT_TO_DAY = {v: k for k, v in DAY_TO_SHORT.items()}

# In-memory lightweight context per user for stop-name text filtering:
# user_id -> (rid, direction_code)
USER_STOP_SEARCH_CTX: Dict[int, Tuple[int, str]] = {}

router = Router()
storage: Storage
parser_client: YargortransClient


def main_reply_keyboard() -> ReplyKeyboardMarkup:
    return ReplyKeyboardMarkup(
        keyboard=[
            [
                KeyboardButton(text="⭐ Избранное"),
                KeyboardButton(text="🚌 Все автобусы"),
            ]
        ],
        resize_keyboard=True,
    )


def _dir_short(code: str) -> str:
    return "f" if code == "forward" else "b"


def _dir_full(short: str) -> str:
    return "forward" if short == "f" else "backward"


def build_directions_keyboard(details: RouteDetails) -> InlineKeyboardMarkup:
    rows: List[List[InlineKeyboardButton]] = []
    rows.append(
        [
            InlineKeyboardButton(
                text=f"➡️ {details.forward.title}",
                callback_data=f"dr:{details.rid}:f",
            )
        ]
    )
    if details.backward and details.backward.stops:
        rows.append(
            [
                InlineKeyboardButton(
                    text=f"⬅️ {details.backward.title}",
                    callback_data=f"dr:{details.rid}:b",
                )
            ]
        )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def build_stops_keyboard(
    details: RouteDetails,
    direction: DirectionData,
    stops: List[StopInfo],
    page: int = 0,
    is_filtered: bool = False,
) -> InlineKeyboardMarkup:
    d_short = _dir_short(direction.code)
    total_pages = max(1, (len(stops) + STOPS_PER_PAGE - 1) // STOPS_PER_PAGE)
    page = max(0, min(page, total_pages - 1))
    chunk = stops[page * STOPS_PER_PAGE : (page + 1) * STOPS_PER_PAGE]

    rows: List[List[InlineKeyboardButton]] = []
    for s in chunk:
        label = f"{s.index + 1}. {s.name}"
        if s.offset_min > 0:
            label += f" (+{s.offset_min} мин)"
        rows.append(
            [
                InlineKeyboardButton(
                    text=label,
                    callback_data=f"st:{details.rid}:{d_short}:{s.index}:a:0",
                )
            ]
        )

    if not is_filtered and total_pages > 1:
        nav: List[InlineKeyboardButton] = []
        if page > 0:
            nav.append(
                InlineKeyboardButton(
                    text="⬅️ Назад",
                    callback_data=f"sp:{details.rid}:{d_short}:{page - 1}",
                )
            )
        nav.append(
            InlineKeyboardButton(
                text=f"{page + 1}/{total_pages}",
                callback_data="noop",
            )
        )
        if page < total_pages - 1:
            nav.append(
                InlineKeyboardButton(
                    text="Вперёд ➡️",
                    callback_data=f"sp:{details.rid}:{d_short}:{page + 1}",
                )
            )
        rows.append(nav)

    rows.append(
        [
            InlineKeyboardButton(
                text="🔁 Сменить направление",
                callback_data=f"rt:{details.rid}",
            )
        ]
    )
    return InlineKeyboardMarkup(inline_keyboard=rows)


def render_stop_card(
    user_id: int,
    details: RouteDetails,
    direction: DirectionData,
    stop: StopInfo,
    day_short: str = "a",
    show_full: bool = False,
) -> Tuple[str, InlineKeyboardMarkup]:
    now = now_yaroslavl()
    if day_short == "a" or SHORT_TO_DAY.get(day_short) not in direction.schedules:
        day_key = default_day_key_for_date(now, direction.schedules)
    else:
        day_key = SHORT_TO_DAY[day_short]

    d_short = _dir_short(direction.code)
    cur_day_short = DAY_TO_SHORT.get(day_key or "", "a")
    is_approx = stop.offset_min > 0
    prefix = "~" if is_approx else ""

    lines = [
        f"🚌 <b>Автобус № {html.escape(details.number)}</b>",
        f"➡️ {html.escape(direction.title)}",
        f"🚏 <b>{html.escape(stop.name)}</b>",
    ]

    if not day_key:
        lines.append("\n⚠️ Расписание для этого направления пока недоступно на сайте.")
    else:
        day_label = DAY_LABELS.get(day_key, day_key)
        lines.append(f"📅 <i>{day_label}</i> · сейчас {now.strftime('%H:%M')}")

        upcoming = get_upcoming_trips(direction, stop, day_key, now=now, limit=4)
        if upcoming:
            lines.append("\n<b>Ближайшие рейсы:</b>")
            for idx, trip in enumerate(upcoming):
                bullet = "🟢" if idx == 0 else "▫️"
                tomorrow_mark = " (завтра)" if trip.is_tomorrow else ""
                lines.append(
                    f"{bullet} <b>{prefix}{trip.time_str}</b>{tomorrow_mark} — {format_wait(trip.wait_min)}"
                )
        else:
            lines.append("\nРейсов не найдено.")

        if show_full:
            grid = format_full_schedule_grid(direction, stop, day_key)
            lines.append(f"\n<b>Полное расписание ({day_label.lower()}):</b>\n{grid}")

        if is_approx:
            lines.append(
                f"\n<i>~ расчётное время (+{stop.offset_min} мин от «{html.escape(direction.origin)}»)</i>"
            )
        else:
            lines.append("\n<i>Точное время отправления от конечной по расписанию Яргортранса</i>")

    # Buttons
    rows: List[List[InlineKeyboardButton]] = []
    toggle_full_val = 0 if show_full else 1
    toggle_full_text = "🔼 Скрыть полное расписание" if show_full else "📅 Всё расписание на день"
    rows.append(
        [
            InlineKeyboardButton(
                text=toggle_full_text,
                callback_data=f"st:{details.rid}:{d_short}:{stop.index}:{cur_day_short}:{toggle_full_val}",
            )
        ]
    )

    second_row: List[InlineKeyboardButton] = []
    if day_key:
        alt = alternate_day_key(day_key, direction.schedules)
        if alt:
            alt_short = DAY_TO_SHORT.get(alt, "a")
            alt_label = "Будни" if alt == "weekday" else ("Выходные" if alt == "weekend" else DAY_LABELS.get(alt, alt))
            second_row.append(
                InlineKeyboardButton(
                    text=f"📆 {alt_label}",
                    callback_data=f"st:{details.rid}:{d_short}:{stop.index}:{alt_short}:{1 if show_full else 0}",
                )
            )
    second_row.append(
        InlineKeyboardButton(
            text="🔄 Обновить",
            callback_data=f"st:{details.rid}:{d_short}:{stop.index}:{cur_day_short}:{1 if show_full else 0}",
        )
    )
    rows.append(second_row)

    # Opposite direction quick switch
    opp_code = "backward" if direction.code == "forward" else "forward"
    opp_dir = details.get_direction(opp_code)
    if opp_dir and opp_dir.stops:
        opp_short = _dir_short(opp_code)
        matched_stop = find_matching_stop_in_opposite(opp_dir, stop.name)
        if matched_stop is not None:
            opp_cb = f"st:{details.rid}:{opp_short}:{matched_stop.index}:a:0"
        else:
            opp_cb = f"dr:{details.rid}:{opp_short}"
        rows.append(
            [
                InlineKeyboardButton(
                    text="🔁 Обратное направление",
                    callback_data=opp_cb,
                )
            ]
        )

    is_fav = storage.is_favorite(user_id, details.rid, direction.code, stop.index)
    fav_text = "★ Убрать из избранного" if is_fav else "⭐ В избранное"
    rows.append(
        [
            InlineKeyboardButton(
                text=fav_text,
                callback_data=f"fv:{details.rid}:{d_short}:{stop.index}",
            ),
            InlineKeyboardButton(
                text="🚏 Другая остановка",
                callback_data=f"dr:{details.rid}:{d_short}",
            ),
        ]
    )

    return "\n".join(lines), InlineKeyboardMarkup(inline_keyboard=rows)


async def send_directions_for_route(target: Message, rid: int) -> None:
    details = await parser_client.get_route_details(rid)
    text = (
        f"🚌 <b>Автобус № {html.escape(details.number)}</b>\n"
        f"{html.escape(details.name)}\n\n"
        f"Выберите направление движения:"
    )
    await target.answer(text, reply_markup=build_directions_keyboard(details))


async def show_favorites(message: Message, user_id: int) -> None:
    favs = storage.list_favorites(user_id)
    if not favs:
        await message.answer(
            "⭐ В избранном пока пусто.\n\n"
            "Выберите любой маршрут и остановку, затем нажмите «⭐ В избранное» — "
            "и сможете проверять время в один клик."
        )
        return

    rows: List[List[InlineKeyboardButton]] = []
    for fav in favs:
        d_short = _dir_short(fav.direction)
        rows.append(
            [
                InlineKeyboardButton(
                    text=f"🚌 {fav.route_number} · {fav.stop_name} ({fav.direction_title})",
                    callback_data=f"st:{fav.rid}:{d_short}:{fav.stop_index}:a:0",
                )
            ]
        )
    await message.answer(
        "⭐ <b>Ваши избранные остановки:</b>\nНажмите, чтобы узнать ближайшее прибытие:",
        reply_markup=InlineKeyboardMarkup(inline_keyboard=rows),
    )


@router.message(CommandStart())
async def cmd_start(message: Message) -> None:
    USER_STOP_SEARCH_CTX.pop(message.from_user.id, None)
    await message.answer(
        "Привет! Я бот расписания городских автобусов Ярославля (по данным Яргортранса).\n\n"
        "<b>Как пользоваться:</b>\n"
        "1. Просто отправьте номер автобуса — например, <code>55</code> или <code>40с</code>.\n"
        "2. Выберите направление (А → Б или Б → А).\n"
        "3. Выберите остановку из списка или напишите часть её названия.\n"
        "4. Сохраните частые остановки в ⭐ Избранное, чтобы открывать их в один клик.",
        reply_markup=main_reply_keyboard(),
    )


@router.message(Command("help"))
async def cmd_help(message: Message) -> None:
    await cmd_start(message)


@router.message(Command("fav"))
@router.message(F.text == "⭐ Избранное")
async def cmd_fav(message: Message) -> None:
    await show_favorites(message, message.from_user.id)


@router.message(Command("routes"))
@router.message(F.text == "🚌 Все автобусы")
async def cmd_routes(message: Message) -> None:
    routes = await parser_client.refresh_route_index()
    if not routes:
        await message.answer("Не удалось загрузить список маршрутов. Попробуйте чуть позже.")
        return
    nums = ", ".join(f"<code>{html.escape(r.number)}</code>" for r in routes)
    await message.answer(
        f"🚌 <b>Доступные городские автобусы Ярославля ({len(routes)}):</b>\n\n"
        f"{nums}\n\n"
        "Отправьте нужный номер в чат, чтобы посмотреть расписание."
    )


@router.message(F.text)
async def handle_text(message: Message) -> None:
    text = (message.text or "").strip()
    if not text or text.startswith("/"):
        return

    user_id = message.from_user.id

    # If user is choosing a stop and typed non-route text, search stops by name
    if user_id in USER_STOP_SEARCH_CTX and not ROUTE_INPUT_RE.match(text):
        rid, dir_code = USER_STOP_SEARCH_CTX[user_id]
        try:
            details = await parser_client.get_route_details(rid)
        except Exception:
            logger.exception("Failed to load route %s", rid)
            await message.answer("Не удалось загрузить маршрут. Попробуйте ещё раз.")
            return
        direction = details.get_direction(dir_code)
        if direction:
            matched = search_stops(direction, text)
            if not matched:
                await message.answer(
                    f"По запросу «{html.escape(text)}» остановки на маршруте № {html.escape(details.number)} не найдены.\n"
                    "Попробуйте ввести другое слово (например, часть улицы) или выберите из списка выше."
                )
                return
            if len(matched) == 1:
                USER_STOP_SEARCH_CTX.pop(user_id, None)
                card_text, kb = render_stop_card(user_id, details, direction, matched[0])
                await message.answer(card_text, reply_markup=kb)
                return
            await message.answer(
                f"🚏 Найденные остановки на маршруте № {html.escape(details.number)} ({html.escape(direction.title)}):",
                reply_markup=build_stops_keyboard(
                    details, direction, matched, page=0, is_filtered=True
                ),
            )
            return

    # Otherwise treat input as a bus route number
    USER_STOP_SEARCH_CTX.pop(user_id, None)
    await parser_client.refresh_route_index()
    matches = storage.find_routes_by_number(text)
    if not matches:
        await message.answer(
            f"Автобус № «{html.escape(text)}» не найден.\n"
            "Отправьте номер маршрута (например, <code>55</code>) или нажмите «🚌 Все автобусы»."
        )
        return

    if len(matches) == 1:
        try:
            await send_directions_for_route(message, matches[0].rid)
        except Exception:
            logger.exception("Failed to fetch route details for rid=%s", matches[0].rid)
            await message.answer(
                "Не удалось получить расписание с сайта Яргортранса. Попробуйте через минуту."
            )
        return

    rows = [
        [
            InlineKeyboardButton(
                text=f"🚌 {r.number} · {r.name}",
                callback_data=f"rt:{r.rid}",
            )
        ]
        for r in matches[:10]
    ]
    await message.answer(
        "Найдено несколько маршрутов — выберите нужный:",
        reply_markup=InlineKeyboardMarkup(inline_keyboard=rows),
    )


@router.callback_query(F.data == "noop")
async def cb_noop(callback: CallbackQuery) -> None:
    await callback.answer()


@router.callback_query(F.data.startswith("rt:"))
async def cb_route(callback: CallbackQuery) -> None:
    rid = int(callback.data.split(":")[1])
    USER_STOP_SEARCH_CTX.pop(callback.from_user.id, None)
    await callback.answer()
    try:
        details = await parser_client.get_route_details(rid)
    except Exception:
        logger.exception("Failed to load route %s", rid)
        await callback.message.answer("Не удалось загрузить расписание маршрута.")
        return

    text = (
        f"🚌 <b>Автобус № {html.escape(details.number)}</b>\n"
        f"{html.escape(details.name)}\n\n"
        f"Выберите направление движения:"
    )
    await _safe_edit(callback, text, build_directions_keyboard(details))


@router.callback_query(F.data.startswith("dr:"))
async def cb_direction(callback: CallbackQuery) -> None:
    _, rid_s, d_short = callback.data.split(":")
    rid = int(rid_s)
    dir_code = _dir_full(d_short)
    await callback.answer()

    try:
        details = await parser_client.get_route_details(rid)
    except Exception:
        logger.exception("Failed to load route %s", rid)
        await callback.message.answer("Не удалось загрузить остановки маршрута.")
        return

    direction = details.get_direction(dir_code)
    if not direction or not direction.stops:
        await callback.message.answer("Список остановок для этого направления не найден.")
        return

    USER_STOP_SEARCH_CTX[callback.from_user.id] = (rid, dir_code)
    text = (
        f"🚌 <b>Автобус № {html.escape(details.number)}</b>\n"
        f"➡️ {html.escape(direction.title)}\n\n"
        f"Выберите остановку из списка или просто <b>напишите часть её названия</b> в чат:"
    )
    kb = build_stops_keyboard(details, direction, direction.stops, page=0)
    await _safe_edit(callback, text, kb)


@router.callback_query(F.data.startswith("sp:"))
async def cb_stops_page(callback: CallbackQuery) -> None:
    _, rid_s, d_short, page_s = callback.data.split(":")
    rid = int(rid_s)
    dir_code = _dir_full(d_short)
    page = int(page_s)
    await callback.answer()

    details = await parser_client.get_route_details(rid)
    direction = details.get_direction(dir_code)
    if not direction:
        return

    USER_STOP_SEARCH_CTX[callback.from_user.id] = (rid, dir_code)
    text = (
        f"🚌 <b>Автобус № {html.escape(details.number)}</b>\n"
        f"➡️ {html.escape(direction.title)}\n\n"
        f"Выберите остановку из списка или просто <b>напишите часть её названия</b> в чат:"
    )
    kb = build_stops_keyboard(details, direction, direction.stops, page=page)
    await _safe_edit(callback, text, kb)


@router.callback_query(F.data.startswith("st:"))
async def cb_stop_schedule(callback: CallbackQuery) -> None:
    _, rid_s, d_short, idx_s, day_short, full_s = callback.data.split(":")
    rid = int(rid_s)
    dir_code = _dir_full(d_short)
    stop_idx = int(idx_s)
    show_full = full_s == "1"

    USER_STOP_SEARCH_CTX.pop(callback.from_user.id, None)
    await callback.answer()

    try:
        details = await parser_client.get_route_details(rid)
    except Exception:
        logger.exception("Failed to load route %s", rid)
        await callback.message.answer("Не удалось загрузить расписание.")
        return

    direction = details.get_direction(dir_code)
    if not direction or not (0 <= stop_idx < len(direction.stops)):
        await callback.message.answer("Остановка не найдена — возможно, маршрут обновился.")
        return

    stop = direction.stops[stop_idx]
    text, kb = render_stop_card(
        callback.from_user.id,
        details,
        direction,
        stop,
        day_short=day_short,
        show_full=show_full,
    )
    await _safe_edit(callback, text, kb)


@router.callback_query(F.data.startswith("fv:"))
async def cb_toggle_favorite(callback: CallbackQuery) -> None:
    _, rid_s, d_short, idx_s = callback.data.split(":")
    rid = int(rid_s)
    dir_code = _dir_full(d_short)
    stop_idx = int(idx_s)
    user_id = callback.from_user.id

    details = await parser_client.get_route_details(rid)
    direction = details.get_direction(dir_code)
    if not direction or not (0 <= stop_idx < len(direction.stops)):
        await callback.answer("Остановка не найдена", show_alert=True)
        return

    stop = direction.stops[stop_idx]
    if storage.is_favorite(user_id, rid, dir_code, stop_idx):
        storage.remove_favorite(user_id, rid, dir_code, stop_idx)
        await callback.answer("Убрано из избранного")
    else:
        storage.add_favorite(
            user_id=user_id,
            rid=rid,
            route_number=details.number,
            direction=dir_code,
            stop_index=stop_idx,
            stop_name=stop.name,
            direction_title=direction.title,
        )
        await callback.answer("Добавлено в избранное ⭐")

    text, kb = render_stop_card(user_id, details, direction, stop)
    await _safe_edit(callback, text, kb)


async def _safe_edit(
    callback: CallbackQuery, text: str, reply_markup: InlineKeyboardMarkup
) -> None:
    try:
        await callback.message.edit_text(text, reply_markup=reply_markup)
    except TelegramBadRequest as exc:
        if "message is not modified" not in str(exc).lower():
            logger.warning("edit_text failed: %s", exc)


async def main() -> None:
    global storage, parser_client
    load_dotenv()

    token = os.getenv("BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError(
            "Не задан BOT_TOKEN. Скопируйте .env.example в .env и укажите токен от @BotFather."
        )

    cache_ttl_hours = int(os.getenv("CACHE_TTL_HOURS", "24"))
    storage = Storage("data/schedules.db")
    parser_client = YargortransClient(storage, cache_ttl_hours=cache_ttl_hours)

    # Pre-warm route index on startup
    try:
        routes = await parser_client.refresh_route_index()
        logger.info("Loaded %d bus routes from yargortrans.ru", len(routes))
    except Exception:
        logger.exception("Failed to pre-load route index on startup (will retry on demand)")

    bot = Bot(
        token=token,
        default=DefaultBotProperties(parse_mode=ParseMode.HTML),
    )
    dp = Dispatcher()
    dp.include_router(router)

    logger.info("Bot started (polling)...")
    await dp.start_polling(bot)


if __name__ == "__main__":
    asyncio.run(main())
