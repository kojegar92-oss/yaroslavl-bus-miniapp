from __future__ import annotations

import math
import re
from datetime import datetime
from typing import Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

import httpx
from bs4 import BeautifulSoup

from .models import DirectionData, RouteDetails, RouteSummary, StopInfo
from .storage import Storage

BASE_URL = "https://yargortrans.ru"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; YaroslavlBusBot/1.0)"
}
TIME_RE = re.compile(r"\b(\d{1,2}:\d{2})\b")
PLACEMARK_RE = re.compile(
    r"new\s+ymaps\.Placemark\(\[\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\].*?station\.php\?id=(\d+)",
    re.S,
)


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = (
        math.sin(dphi / 2) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2) ** 2
    )
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def _normalize_day_key(label: str) -> Optional[str]:
    low = label.strip().lower()
    if not low:
        return None
    if "ежеднев" in low or "все дни" in low:
        return "daily"
    if "рабоч" in low or "будн" in low or "пн" in low or "понедельник" in low:
        return "weekday"
    if "выходн" in low:
        return "weekend"
    if "суббот" in low or low == "сб":
        return "saturday"
    if "воскрес" in low or low == "вс":
        return "sunday"
    return None


def _season_matches(period_label: str, month: int) -> bool:
    low = period_label.strip().lower()
    if not low or "круглогодич" in low:
        return True
    is_summer = 5 <= month <= 9
    if "летн" in low:
        return is_summer
    if "зимн" in low or "осен" in low:
        return not is_summer
    return True


def _extract_times(text: str) -> List[str]:
    result: List[str] = []
    for match in TIME_RE.findall(text):
        h_str, m_str = match.split(":")
        h, m = int(h_str), int(m_str)
        if 0 <= h <= 23 and 0 <= m <= 59:
            result.append(f"{h:02d}:{m:02d}")
    return result


def _compute_stop_offsets(
    stops: List[StopInfo],
    travel_time_min: int,
    coords: Dict[int, Tuple[float, float]],
) -> None:
    if not stops:
        return

    for s in stops:
        if s.station_id is not None and s.station_id in coords:
            s.lat, s.lon = coords[s.station_id]

    n = len(stops)
    if n == 1 or travel_time_min <= 0:
        for s in stops:
            s.offset_min = 0
        return

    # Check if we have enough coordinates to use distance-weighted offsets
    have_coords = [s for s in stops if s.lat is not None and s.lon is not None]
    if len(have_coords) >= max(2, n // 2):
        cum_dist = [0.0] * n
        for i in range(1, n):
            prev_s, curr_s = stops[i - 1], stops[i]
            if (
                prev_s.lat is not None
                and prev_s.lon is not None
                and curr_s.lat is not None
                and curr_s.lon is not None
            ):
                seg = _haversine_km(prev_s.lat, prev_s.lon, curr_s.lat, curr_s.lon)
                # Ensure a small minimum segment so identical-coord stops still advance
                cum_dist[i] = cum_dist[i - 1] + max(seg, 0.15)
            else:
                cum_dist[i] = cum_dist[i - 1] + 0.5

        total_dist = cum_dist[-1]
        if total_dist > 0:
            for i, s in enumerate(stops):
                if i == 0:
                    s.offset_min = 0
                elif i == n - 1:
                    s.offset_min = travel_time_min
                else:
                    s.offset_min = round(travel_time_min * (cum_dist[i] / total_dist))
            return

    # Fallback: linear interpolation by stop index
    for i, s in enumerate(stops):
        s.offset_min = round(travel_time_min * (i / (n - 1)))


class YargortransClient:
    def __init__(self, storage: Storage, cache_ttl_hours: int = 24) -> None:
        self.storage = storage
        self.cache_ttl_seconds = cache_ttl_hours * 3600

    async def _fetch_cp1251(self, path: str) -> str:
        url = f"{BASE_URL}/{path.lstrip('/')}"
        async with httpx.AsyncClient(
            headers=HEADERS, timeout=20.0, follow_redirects=True
        ) as client:
            resp = await client.get(url)
            resp.raise_for_status()
            return resp.content.decode("cp1251", errors="replace")

    async def refresh_route_index(self, force: bool = False) -> List[RouteSummary]:
        if not force and self.storage.is_route_index_fresh(self.cache_ttl_seconds):
            return self.storage.list_all_routes()

        html = await self._fetch_cp1251("list.php?vt=1")
        routes = self.parse_route_index_html(html, transport_type="bus")
        if routes:
            self.storage.save_route_index(routes)
        return routes

    @staticmethod
    def parse_route_index_html(
        html: str, transport_type: str = "bus"
    ) -> List[RouteSummary]:
        soup = BeautifulSoup(html, "html.parser")
        routes: List[RouteSummary] = []
        seen_rids = set()

        for li in soup.select("li.route_list_item"):
            a = li.find("a", href=True)
            if not a:
                continue
            href = a["href"]
            qs = parse_qs(urlparse(href).query)
            if "rid" not in qs:
                continue
            try:
                rid = int(qs["rid"][0])
            except ValueError:
                continue
            if rid in seen_rids:
                continue
            seen_rids.add(rid)

            raw_text = " ".join(a.get_text(" ", strip=True).split())
            # Format: "55. Машприбор - Ярославль Главный"
            if "." in raw_text:
                num_part, name_part = raw_text.split(".", 1)
                number = num_part.strip()
                name = name_part.strip()
            else:
                number = raw_text
                name = raw_text

            routes.append(
                RouteSummary(
                    rid=rid,
                    number=number,
                    name=name,
                    transport_type=transport_type,
                )
            )
        return routes

    async def get_route_details(
        self, rid: int, force: bool = False
    ) -> RouteDetails:
        if not force:
            cached = self.storage.get_cached_route_details(
                rid, self.cache_ttl_seconds
            )
            if cached is not None:
                return cached

        config_html = await self._fetch_cp1251(f"config.php?rid={rid}")
        coords: Dict[int, Tuple[float, float]] = {}
        try:
            mroute_html = await self._fetch_cp1251(f"mroute.php?rid={rid}")
            coords = self.parse_mroute_coords(mroute_html)
        except Exception:
            # Coordinates are optional — fallback to uniform stop spacing
            coords = {}

        summary = self.storage.get_route_summary(rid)
        details = self.parse_route_config_html(
            rid=rid,
            html=config_html,
            coords=coords,
            fallback_number=summary.number if summary else str(rid),
            fallback_name=summary.name if summary else "",
        )
        self.storage.save_route_details(details)
        return details

    @staticmethod
    def parse_mroute_coords(html: str) -> Dict[int, Tuple[float, float]]:
        coords: Dict[int, Tuple[float, float]] = {}
        for lon_s, lat_s, sid_s in PLACEMARK_RE.findall(html):
            try:
                coords[int(sid_s)] = (float(lat_s), float(lon_s))
            except ValueError:
                continue
        return coords

    @staticmethod
    def parse_route_config_html(
        rid: int,
        html: str,
        coords: Optional[Dict[int, Tuple[float, float]]] = None,
        fallback_number: str = "",
        fallback_name: str = "",
        current_month: Optional[int] = None,
    ) -> RouteDetails:
        coords = coords or {}
        month = current_month or datetime.now().month
        soup = BeautifulSoup(html, "html.parser")
        main = soup.find("div", id="main") or soup

        # Route number & title
        h1 = main.find("h1")
        number = fallback_number
        if h1:
            m = re.search(r"№\s*([^\s]+)", h1.get_text(" ", strip=True))
            if m:
                number = m.group(1).strip()

        h2 = main.find("h2")
        route_name = (
            " ".join(h2.get_text(" ", strip=True).split())
            if h2
            else fallback_name
        )

        # Travel times from "Сведения о маршруте"
        fwd_time = 0
        bwd_time = 0
        info_table = main.find("table", class_="width60")
        if info_table:
            for tr in info_table.find_all("tr"):
                tds = [td.get_text(" ", strip=True) for td in tr.find_all("td")]
                if len(tds) >= 4:
                    dir_label = tds[0].lower()
                    m_time = re.search(r"\d+", tds[3])
                    minutes = int(m_time.group(0)) if m_time else 0
                    if "прям" in dir_label:
                        fwd_time = minutes
                    elif "обрат" in dir_label:
                        bwd_time = minutes

        # Stops lists
        station_divs = main.find_all("div", class_="stations_list")

        def _parse_stops_div(div) -> List[StopInfo]:
            stops: List[StopInfo] = []
            for idx, a in enumerate(div.find_all("a", href=True)):
                qs = parse_qs(urlparse(a["href"]).query)
                sid = int(qs["id"][0]) if "id" in qs and qs["id"][0].isdigit() else None
                name = " ".join(a.get_text(" ", strip=True).split())
                if name:
                    stops.append(StopInfo(index=idx, station_id=sid, name=name))
            return stops

        fwd_stops = _parse_stops_div(station_divs[0]) if len(station_divs) >= 1 else []
        bwd_stops = _parse_stops_div(station_divs[1]) if len(station_divs) >= 2 else []

        _compute_stop_offsets(fwd_stops, fwd_time, coords)
        _compute_stop_offsets(bwd_stops, bwd_time or fwd_time, coords)

        # Schedule table
        fwd_schedules: Dict[str, List[str]] = {}
        bwd_schedules: Dict[str, List[str]] = {}
        sched_table = main.find("table", class_="width90")
        if sched_table:
            current_period = "Круглогодично"
            tbody = sched_table.find("tbody") or sched_table
            # First pass: collect by period so we can pick matching season
            period_rows: List[Tuple[str, str, List[str], List[str]]] = []
            for tr in tbody.find_all("tr"):
                ths = tr.find_all("th")
                if ths and not tr.find_all("td"):
                    current_period = " ".join(
                        ths[0].get_text(" ", strip=True).split()
                    )
                    continue
                tds = tr.find_all("td")
                if len(tds) < 2:
                    continue
                day_key = _normalize_day_key(tds[0].get_text(" ", strip=True))
                if not day_key:
                    continue
                col1 = _extract_times(tds[1].get_text(" ", strip=True))
                col2 = (
                    _extract_times(tds[2].get_text(" ", strip=True))
                    if len(tds) >= 3
                    else []
                )
                period_rows.append((current_period, day_key, col1, col2))

            # Prefer matching season rows; if none matched, take all
            matching = [
                row for row in period_rows if _season_matches(row[0], month)
            ]
            chosen = matching if matching else period_rows
            for _, day_key, col1, col2 in chosen:
                if col1 and day_key not in fwd_schedules:
                    fwd_schedules[day_key] = col1
                if col2 and day_key not in bwd_schedules:
                    bwd_schedules[day_key] = col2

        fwd_origin = fwd_stops[0].name if fwd_stops else "Начало"
        fwd_dest = fwd_stops[-1].name if fwd_stops else "Конечная"
        forward = DirectionData(
            code="forward",
            title=f"{fwd_origin} → {fwd_dest}",
            origin=fwd_origin,
            destination=fwd_dest,
            travel_time_min=fwd_time,
            stops=fwd_stops,
            schedules=fwd_schedules,
        )

        backward: Optional[DirectionData] = None
        if bwd_stops or bwd_schedules:
            bwd_origin = bwd_stops[0].name if bwd_stops else fwd_dest
            bwd_dest = bwd_stops[-1].name if bwd_stops else fwd_origin
            backward = DirectionData(
                code="backward",
                title=f"{bwd_origin} → {bwd_dest}",
                origin=bwd_origin,
                destination=bwd_dest,
                travel_time_min=bwd_time or fwd_time,
                stops=bwd_stops,
                schedules=bwd_schedules,
            )

        return RouteDetails(
            rid=rid,
            number=number,
            name=route_name,
            forward=forward,
            backward=backward,
        )


if __name__ == "__main__":
    import argparse
    import asyncio

    async def _main() -> None:
        ap = argparse.ArgumentParser(description="Test yargortrans.ru parser")
        ap.add_argument("--route", default="55", help="Bus route number, e.g. 55")
        args = ap.parse_args()

        storage = Storage()
        client = YargortransClient(storage)
        routes = await client.refresh_route_index()
        print(f"Loaded {len(routes)} bus routes.")
        matches = storage.find_routes_by_number(args.route)
        if not matches:
            print(f"Route '{args.route}' not found.")
            return
        for r in matches:
            print(f"\n=== Route {r.number}: {r.name} (rid={r.rid}) ===")
            details = await client.get_route_details(r.rid)
            for d in (details.forward, details.backward):
                if not d:
                    continue
                print(f"  Direction [{d.code}]: {d.title} ({d.travel_time_min} min, {len(d.stops)} stops)")
                for s in d.stops[:5]:
                    print(f"    #{s.index:02d} +{s.offset_min:2d}m  {s.name}")
                if len(d.stops) > 5:
                    print(f"    ... (+{len(d.stops) - 5} more stops)")
                for dk, times in d.schedules.items():
                    print(f"    Schedule [{dk}]: {len(times)} trips ({times[0]} .. {times[-1]})")

    asyncio.run(_main())
