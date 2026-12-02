from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path
from typing import List, Optional

from .models import FavoriteStop, RouteDetails, RouteSummary


class Storage:
    def __init__(self, db_path: str | Path = "data/schedules.db") -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS route_index (
                    rid INTEGER PRIMARY KEY,
                    number TEXT NOT NULL,
                    number_norm TEXT NOT NULL,
                    name TEXT NOT NULL,
                    transport_type TEXT NOT NULL DEFAULT 'bus',
                    updated_at REAL NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_route_number_norm
                    ON route_index(number_norm);

                CREATE TABLE IF NOT EXISTS route_details_cache (
                    rid INTEGER PRIMARY KEY,
                    payload TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS favorites (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    rid INTEGER NOT NULL,
                    route_number TEXT NOT NULL,
                    direction TEXT NOT NULL,
                    stop_index INTEGER NOT NULL,
                    stop_name TEXT NOT NULL,
                    direction_title TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    UNIQUE(user_id, rid, direction, stop_index)
                );
                """
            )

    @staticmethod
    def normalize_number(raw: str) -> str:
        text = raw.strip().lower()
        # Normalize common Latin lookalikes to Cyrillic for letters like с/к/а/т
        replacements = str.maketrans(
            {
                "c": "с",
                "k": "к",
                "a": "а",
                "e": "е",
                "o": "о",
                "p": "р",
                "t": "т",
                "m": "м",
                "x": "х",
            }
        )
        return text.translate(replacements)

    def save_route_index(self, routes: List[RouteSummary]) -> None:
        now = time.time()
        with self._connect() as conn:
            conn.execute("DELETE FROM route_index")
            conn.executemany(
                """
                INSERT INTO route_index (rid, number, number_norm, name, transport_type, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        r.rid,
                        r.number,
                        self.normalize_number(r.number),
                        r.name,
                        r.transport_type,
                        now,
                    )
                    for r in routes
                ],
            )

    def is_route_index_fresh(self, ttl_seconds: int) -> bool:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT MAX(updated_at) AS ts, COUNT(*) AS cnt FROM route_index"
            ).fetchone()
            if not row or not row["cnt"] or not row["ts"]:
                return False
            return (time.time() - float(row["ts"])) < ttl_seconds

    def list_all_routes(self) -> List[RouteSummary]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT rid, number, name, transport_type FROM route_index ORDER BY CAST(number AS INTEGER), number"
            ).fetchall()
            return [
                RouteSummary(
                    rid=row["rid"],
                    number=row["number"],
                    name=row["name"],
                    transport_type=row["transport_type"],
                )
                for row in rows
            ]

    def find_routes_by_number(self, query: str) -> List[RouteSummary]:
        norm = self.normalize_number(query)
        if not norm:
            return []
        with self._connect() as conn:
            exact = conn.execute(
                "SELECT rid, number, name, transport_type FROM route_index WHERE number_norm = ?",
                (norm,),
            ).fetchall()
            if exact:
                return [
                    RouteSummary(
                        rid=r["rid"],
                        number=r["number"],
                        name=r["name"],
                        transport_type=r["transport_type"],
                    )
                    for r in exact
                ]
            # Fallback: prefix match (e.g. "40" matches "40С")
            prefix = conn.execute(
                "SELECT rid, number, name, transport_type FROM route_index WHERE number_norm LIKE ? ORDER BY number",
                (f"{norm}%",),
            ).fetchall()
            return [
                RouteSummary(
                    rid=r["rid"],
                    number=r["number"],
                    name=r["name"],
                    transport_type=r["transport_type"],
                )
                for r in prefix
            ]

    def get_route_summary(self, rid: int) -> Optional[RouteSummary]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT rid, number, name, transport_type FROM route_index WHERE rid = ?",
                (rid,),
            ).fetchone()
            if not row:
                return None
            return RouteSummary(
                rid=row["rid"],
                number=row["number"],
                name=row["name"],
                transport_type=row["transport_type"],
            )

    def get_cached_route_details(
        self, rid: int, ttl_seconds: int
    ) -> Optional[RouteDetails]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT payload, updated_at FROM route_details_cache WHERE rid = ?",
                (rid,),
            ).fetchone()
            if not row:
                return None
            if (time.time() - float(row["updated_at"])) >= ttl_seconds:
                return None
            return RouteDetails.from_dict(json.loads(row["payload"]))

    def save_route_details(self, details: RouteDetails) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO route_details_cache (rid, payload, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(rid) DO UPDATE SET
                    payload = excluded.payload,
                    updated_at = excluded.updated_at
                """,
                (details.rid, json.dumps(details.to_dict(), ensure_ascii=False), time.time()),
            )

    def add_favorite(
        self,
        user_id: int,
        rid: int,
        route_number: str,
        direction: str,
        stop_index: int,
        stop_name: str,
        direction_title: str,
    ) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT OR IGNORE INTO favorites
                    (user_id, rid, route_number, direction, stop_index, stop_name, direction_title, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    user_id,
                    rid,
                    route_number,
                    direction,
                    stop_index,
                    stop_name,
                    direction_title,
                    time.time(),
                ),
            )

    def remove_favorite(
        self, user_id: int, rid: int, direction: str, stop_index: int
    ) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                DELETE FROM favorites
                WHERE user_id = ? AND rid = ? AND direction = ? AND stop_index = ?
                """,
                (user_id, rid, direction, stop_index),
            )

    def is_favorite(
        self, user_id: int, rid: int, direction: str, stop_index: int
    ) -> bool:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT 1 FROM favorites
                WHERE user_id = ? AND rid = ? AND direction = ? AND stop_index = ?
                """,
                (user_id, rid, direction, stop_index),
            ).fetchone()
            return row is not None

    def list_favorites(self, user_id: int) -> List[FavoriteStop]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, user_id, rid, route_number, direction, stop_index, stop_name, direction_title
                FROM favorites
                WHERE user_id = ?
                ORDER BY created_at DESC
                """,
                (user_id,),
            ).fetchall()
            return [
                FavoriteStop(
                    id=r["id"],
                    user_id=r["user_id"],
                    rid=r["rid"],
                    route_number=r["route_number"],
                    direction=r["direction"],
                    stop_index=r["stop_index"],
                    stop_name=r["stop_name"],
                    direction_title=r["direction_title"],
                )
                for r in rows
            ]
