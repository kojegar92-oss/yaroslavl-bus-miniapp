from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple

from .models import DirectionData, StopInfo

# Yaroslavl is UTC+3 (Europe/Moscow), fixed offset (no DST in Russia)
YAROSLAVL_TZ = timezone(timedelta(hours=3))

DAY_LABELS = {
    "weekday": "Рабочие дни (Пн–Пт)",
    "weekend": "Выходные дни (Сб–Вс)",
    "saturday": "Суббота",
    "sunday": "Воскресенье",
    "daily": "Ежедневно",
}


def now_yaroslavl() -> datetime:
    return datetime.now(YAROSLAVL_TZ)


def default_day_key_for_date(dt: datetime, available: Dict[str, List[str]]) -> Optional[str]:
    if not available:
        return None
    wd = dt.weekday()  # 0=Mon .. 5=Sat, 6=Sun
    if wd == 5:
        for k in ("saturday", "weekend", "daily", "weekday"):
            if k in available:
                return k
    elif wd == 6:
        for k in ("sunday", "weekend", "daily", "weekday"):
            if k in available:
                return k
    else:
        for k in ("weekday", "daily", "weekend"):
            if k in available:
                return k
    return next(iter(available.keys()))


def alternate_day_key(current: str, available: Dict[str, List[str]]) -> Optional[str]:
    keys = list(available.keys())
    if len(keys) <= 1:
        return None
    if current in keys:
        idx = (keys.index(current) + 1) % len(keys)
        return keys[idx]
    return keys[0]


def _hhmm_to_minutes(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def _minutes_to_hhmm(total_min: int) -> str:
    total_min = total_min % (24 * 60)
    return f"{total_min // 60:02d}:{total_min % 60:02d}"


def stop_times_for_day(
    direction: DirectionData, stop: StopInfo, day_key: str
) -> List[int]:
    """Return sorted arrival times in minutes-since-midnight (may exceed 1440 after midnight)."""
    base_times = direction.schedules.get(day_key, [])
    return sorted(_hhmm_to_minutes(t) + stop.offset_min for t in base_times)


@dataclass
class UpcomingTrip:
    time_str: str
    wait_min: int
    is_tomorrow: bool = False


def get_upcoming_trips(
    direction: DirectionData,
    stop: StopInfo,
    day_key: str,
    now: Optional[datetime] = None,
    limit: int = 4,
) -> List[UpcomingTrip]:
    now = now or now_yaroslavl()
    now_min = now.hour * 60 + now.minute
    times = stop_times_for_day(direction, stop, day_key)
    if not times:
        return []

    upcoming: List[UpcomingTrip] = []
    for t in times:
        if t >= now_min:
            upcoming.append(
                UpcomingTrip(
                    time_str=_minutes_to_hhmm(t),
                    wait_min=t - now_min,
                    is_tomorrow=False,
                )
            )
            if len(upcoming) >= limit:
                return upcoming

    # If fewer than `limit` left today, add first trips of tomorrow
    tomorrow = now + timedelta(days=1)
    tomorrow_key = default_day_key_for_date(tomorrow, direction.schedules) or day_key
    tomorrow_times = stop_times_for_day(direction, stop, tomorrow_key)
    for t in tomorrow_times:
        if len(upcoming) >= limit:
            break
        wait = (24 * 60 - now_min) + t
        upcoming.append(
            UpcomingTrip(
                time_str=_minutes_to_hhmm(t),
                wait_min=wait,
                is_tomorrow=True,
            )
        )
    return upcoming


def format_wait(wait_min: int) -> str:
    if wait_min == 0:
        return "прямо сейчас"
    hours, mins = divmod(wait_min, 60)
    if hours == 0:
        return f"через {mins} мин"
    if mins == 0:
        return f"через {hours} ч"
    return f"через {hours} ч {mins} мин"


def format_full_schedule_grid(
    direction: DirectionData, stop: StopInfo, day_key: str
) -> str:
    times = stop_times_for_day(direction, stop, day_key)
    if not times:
        return "Расписание на этот день не найдено."

    by_hour: Dict[int, List[str]] = defaultdict(list)
    for t in times:
        h = (t // 60) % 24
        m = t % 60
        by_hour[h].append(f"{m:02d}")

    lines: List[str] = []
    # Sort hours starting from 04..23, then 00..03 for night trips
    ordered_hours = sorted(by_hour.keys(), key=lambda h: h if h >= 4 else h + 24)
    for h in ordered_hours:
        mins_str = " ".join(by_hour[h])
        lines.append(f"<code>{h:02d}:</code> {mins_str}")
    return "\n".join(lines)


def search_stops(direction: DirectionData, query: str) -> List[StopInfo]:
    q = query.strip().lower().replace("ё", "е")
    if not q:
        return direction.stops
    matches: List[StopInfo] = []
    for s in direction.stops:
        name_norm = s.name.lower().replace("ё", "е")
        if q in name_norm:
            matches.append(s)
    return matches


def find_matching_stop_in_opposite(
    opposite: DirectionData, stop_name: str
) -> Optional[StopInfo]:
    target = stop_name.strip().lower().replace("ё", "е")
    for s in opposite.stops:
        if s.name.strip().lower().replace("ё", "е") == target:
            return s
    return None
