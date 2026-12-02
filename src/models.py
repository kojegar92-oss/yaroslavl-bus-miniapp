from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Dict, List, Optional


@dataclass
class RouteSummary:
    rid: int
    number: str
    name: str
    transport_type: str = "bus"

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict) -> RouteSummary:
        return cls(**data)


@dataclass
class StopInfo:
    index: int
    station_id: Optional[int]
    name: str
    offset_min: int = 0
    lat: Optional[float] = None
    lon: Optional[float] = None

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict) -> StopInfo:
        return cls(**data)


@dataclass
class DirectionData:
    code: str  # "forward" or "backward"
    title: str  # e.g. "Машприбор → Ярославль Главный"
    origin: str  # e.g. "Машприбор"
    destination: str  # e.g. "Ярославль Главный"
    travel_time_min: int
    stops: List[StopInfo] = field(default_factory=list)
    # day_key -> list of "HH:MM" strings from origin terminal
    # day_key values: "weekday", "weekend", "saturday", "sunday", "daily"
    schedules: Dict[str, List[str]] = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "code": self.code,
            "title": self.title,
            "origin": self.origin,
            "destination": self.destination,
            "travel_time_min": self.travel_time_min,
            "stops": [s.to_dict() for s in self.stops],
            "schedules": self.schedules,
        }

    @classmethod
    def from_dict(cls, data: dict) -> DirectionData:
        return cls(
            code=data["code"],
            title=data["title"],
            origin=data["origin"],
            destination=data["destination"],
            travel_time_min=data["travel_time_min"],
            stops=[StopInfo.from_dict(s) for s in data.get("stops", [])],
            schedules=data.get("schedules", {}),
        )


@dataclass
class RouteDetails:
    rid: int
    number: str
    name: str
    forward: DirectionData
    backward: Optional[DirectionData] = None

    def get_direction(self, code: str) -> Optional[DirectionData]:
        if code == "forward":
            return self.forward
        if code == "backward":
            return self.backward
        return None

    def to_dict(self) -> dict:
        return {
            "rid": self.rid,
            "number": self.number,
            "name": self.name,
            "forward": self.forward.to_dict(),
            "backward": self.backward.to_dict() if self.backward else None,
        }

    @classmethod
    def from_dict(cls, data: dict) -> RouteDetails:
        return cls(
            rid=data["rid"],
            number=data["number"],
            name=data["name"],
            forward=DirectionData.from_dict(data["forward"]),
            backward=(
                DirectionData.from_dict(data["backward"])
                if data.get("backward")
                else None
            ),
        )


@dataclass
class FavoriteStop:
    id: int
    user_id: int
    rid: int
    route_number: str
    direction: str
    stop_index: int
    stop_name: str
    direction_title: str
