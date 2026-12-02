from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Dict, List, Optional

from .models import RouteDetails, RouteSummary
from .parser import YargortransClient
from .storage import Storage

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger("export-json")

YAROSLAVL_TZ = timezone(timedelta(hours=3))


def build_stops_index(output_dir: str | Path = "webapp/data") -> int:
    """Build compact stops_index.json from exported route JSON files for A -> B search."""
    out_path = Path(output_dir)
    index_file = out_path / "routes.json"
    routes_dir = out_path / "routes"
    if not index_file.exists():
        raise FileNotFoundError(f"{index_file} not found")

    index_data = json.loads(index_file.read_text(encoding="utf-8"))
    stop_name_to_id: Dict[str, int] = {}
    stop_names: List[str] = []

    def _get_stop_id(name: str) -> int:
        clean = " ".join(name.split())
        key = clean.lower().replace("ё", "е")
        if key not in stop_name_to_id:
            stop_name_to_id[key] = len(stop_names)
            stop_names.append(clean)
        return stop_name_to_id[key]

    route_entries = []
    for r in index_data.get("routes", []):
        rid = r["rid"]
        rf = routes_dir / f"{rid}.json"
        if not rf.exists():
            continue
        details = json.loads(rf.read_text(encoding="utf-8"))

        fwd_stops = details.get("forward", {}).get("stops", [])
        bwd_data = details.get("backward") or {}
        bwd_stops = bwd_data.get("stops", [])

        route_entries.append(
            {
                "rid": rid,
                "n": details.get("number", r["number"]),
                "name": details.get("name", r["name"]),
                "f": [_get_stop_id(s["name"]) for s in fwd_stops],
                "fo": [int(s.get("offset_min", 0)) for s in fwd_stops],
                "fs": [s.get("station_id") for s in fwd_stops],
                "b": [_get_stop_id(s["name"]) for s in bwd_stops],
                "bo": [int(s.get("offset_min", 0)) for s in bwd_stops],
                "bs": [s.get("station_id") for s in bwd_stops],
            }
        )

    payload = {
        "stops": stop_names,
        "routes": route_entries,
    }
    (out_path / "stops_index.json").write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    logger.info(
        "Built stops_index.json: %d unique stops across %d routes.",
        len(stop_names),
        len(route_entries),
    )
    return len(stop_names)


async def export_all_routes(
    output_dir: str | Path = "webapp/data",
    concurrency: int = 1,
    delay: float = 0.6,
    limit: Optional[int] = None,
    resume: bool = False,
) -> int:
    out_path = Path(output_dir)
    routes_dir = out_path / "routes"
    routes_dir.mkdir(parents=True, exist_ok=True)

    storage = Storage("data/schedules.db")
    client = YargortransClient(storage, cache_ttl_hours=0)

    logger.info("Fetching route list from yargortrans.ru...")
    routes: List[RouteSummary] = []
    for attempt in range(3):
        try:
            routes = await client.refresh_route_index(force=True)
            break
        except Exception as exc:
            logger.warning("Route index fetch attempt %d failed: %s", attempt + 1, exc)
            await asyncio.sleep(3.0 * (attempt + 1))

    if not routes:
        routes = storage.list_all_routes()
        if routes:
            logger.info("Using %d cached routes from SQLite index.", len(routes))
        else:
            raise RuntimeError("Could not fetch route index from yargortrans.ru")

    if limit is not None:
        routes = routes[:limit]
    logger.info(
        "Exporting %d bus routes (concurrency=%d, delay=%.2fs)...",
        len(routes),
        concurrency,
        delay,
    )

    sem = asyncio.Semaphore(concurrency)
    exported: List[RouteSummary] = []
    failed: List[str] = []

    async def _fetch_one(summary: RouteSummary) -> None:
        route_file = routes_dir / f"{summary.rid}.json"
        if resume and route_file.exists() and route_file.stat().st_size > 100:
            exported.append(summary)
            return

        async with sem:
            last_err: Optional[Exception] = None
            for attempt in range(4):
                try:
                    if delay > 0:
                        await asyncio.sleep(delay)
                    details: RouteDetails = await client.get_route_details(
                        summary.rid, force=True
                    )
                    route_file.write_text(
                        json.dumps(
                            details.to_dict(),
                            ensure_ascii=False,
                            separators=(",", ":"),
                        ),
                        encoding="utf-8",
                    )
                    exported.append(summary)
                    return
                except Exception as exc:
                    last_err = exc
                    backoff = 3.0 * (attempt + 1)
                    logger.warning(
                        "Route %s attempt %d failed (%s), retrying in %.0fs...",
                        summary.number,
                        attempt + 1,
                        type(exc).__name__,
                        backoff,
                    )
                    await asyncio.sleep(backoff)
            logger.warning(
                "Failed to export route %s (rid=%s): %s",
                summary.number,
                summary.rid,
                last_err,
            )
            failed.append(f"{summary.number} (rid={summary.rid})")

    await asyncio.gather(*(_fetch_one(r) for r in routes))

    # Preserve original route order from list.php
    exported_rids = {r.rid for r in exported}
    ordered_index = [r.to_dict() for r in routes if r.rid in exported_rids]

    if len(ordered_index) == 0:
        raise RuntimeError("No routes were exported; keeping existing data untouched.")

    if limit is None and len(ordered_index) < max(10, len(routes) // 2):
        raise RuntimeError(
            f"Too few routes exported ({len(ordered_index)}/{len(routes)}); keeping existing data untouched."
        )

    index_payload = {
        "city": "Ярославль",
        "source": "yargortrans.ru",
        "updated_at": datetime.now(YAROSLAVL_TZ).strftime("%Y-%m-%d %H:%M"),
        "count": len(ordered_index),
        "routes": ordered_index,
    }
    (out_path / "routes.json").write_text(
        json.dumps(index_payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )

    build_stops_index(out_path)

    logger.info(
        "Export complete: %d succeeded, %d failed.", len(ordered_index), len(failed)
    )
    if failed:
        logger.warning("Failed routes: %s", ", ".join(failed))
    return len(ordered_index)


if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser(
        description="Export Yaroslavl bus schedules to JSON for Mini App"
    )
    ap.add_argument("--out", default="webapp/data", help="Output directory")
    ap.add_argument("--concurrency", type=int, default=1, help="Parallel requests")
    ap.add_argument("--delay", type=float, default=0.6, help="Delay between requests (sec)")
    ap.add_argument("--limit", type=int, default=None, help="Limit number of routes")
    ap.add_argument("--resume", action="store_true", help="Skip already exported routes")
    ap.add_argument(
        "--stops-index-only",
        action="store_true",
        help="Only rebuild stops_index.json from existing exported routes",
    )
    args = ap.parse_args()

    if args.stops_index_only:
        build_stops_index(args.out)
    else:
        asyncio.run(
            export_all_routes(
                output_dir=args.out,
                concurrency=args.concurrency,
                delay=args.delay,
                limit=args.limit,
                resume=args.resume,
            )
        )
