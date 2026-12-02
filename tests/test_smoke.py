from __future__ import annotations

import asyncio
from datetime import datetime

from src.parser import YargortransClient
from src.schedule_logic import (
    YAROSLAVL_TZ,
    default_day_key_for_date,
    format_full_schedule_grid,
    get_upcoming_trips,
    search_stops,
)
from src.storage import Storage


async def run_smoke() -> None:
    storage = Storage("data/schedules.db")
    client = YargortransClient(storage)

    routes = await client.refresh_route_index()
    assert len(routes) > 20, f"Expected >20 routes, got {len(routes)}"
    print(f"OK: loaded {len(routes)} routes")

    matches = storage.find_routes_by_number("55")
    assert len(matches) == 1 and matches[0].number == "55"
    details = await client.get_route_details(matches[0].rid)

    assert len(details.forward.stops) > 10
    assert details.backward is not None and len(details.backward.stops) > 10
    assert "weekday" in details.forward.schedules
    assert "weekend" in details.forward.schedules
    print(f"OK: route 55 forward={details.forward.title} ({len(details.forward.stops)} stops)")
    print(f"OK: route 55 backward={details.backward.title} ({len(details.backward.stops)} stops)")

    # Test stop search
    found = search_stops(details.forward, "маркса")
    assert len(found) == 1
    stop = found[0]
    print(f"OK: stop search 'маркса' -> {stop.name} (+{stop.offset_min} min)")

    # Test upcoming trips at 11:15 on a Wednesday
    sample_now = datetime(2026, 12, 2, 11, 15, tzinfo=YAROSLAVL_TZ)
    day_key = default_day_key_for_date(sample_now, details.forward.schedules)
    assert day_key == "weekday"
    trips = get_upcoming_trips(details.forward, stop, day_key, now=sample_now, limit=4)
    assert len(trips) == 4
    print("OK: upcoming trips at 11:15:", [(t.time_str, t.wait_min) for t in trips])

    # Test full schedule grid formatting
    grid = format_full_schedule_grid(details.forward, stop, day_key)
    assert "<code>" in grid
    print("OK: full schedule grid generated")

    # Test bot module imports cleanly
    import src.bot as bot_module

    bot_module.storage = storage
    card_text, kb = bot_module.render_stop_card(
        user_id=12345,
        details=details,
        direction=details.forward,
        stop=stop,
    )
    assert "Автобус № 55" in card_text
    assert len(kb.inline_keyboard) >= 3
    print("OK: bot card rendering verified")


if __name__ == "__main__":
    asyncio.run(run_smoke())
