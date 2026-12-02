from __future__ import annotations

import os
import httpx
from dotenv import load_dotenv

MINI_APP_URL = "https://kojegar92-oss.github.io/yaroslavl-bus-miniapp/"


def main() -> None:
    load_dotenv()
    token = os.getenv("BOT_TOKEN", "").strip()
    if not token:
        raise RuntimeError("BOT_TOKEN not found in .env")

    base = f"https://api.telegram.org/bot{token}"
    with httpx.Client(timeout=15.0) as client:
        # 1. Remove any slash commands menu
        r1 = client.post(f"{base}/deleteMyCommands")
        print("deleteMyCommands:", r1.json())

        # 2. Set clean welcome description (shown on empty chat screen)
        r2 = client.post(
            f"{base}/setMyDescription",
            json={
                "description": (
                    "Актуальное расписание городских автобусов Ярославля.\n\n"
                    "Нажмите кнопку «Расписание» внизу слева, чтобы открыть приложение 🚌"
                )
            },
        )
        print("setMyDescription:", r2.json())

        # 3. Set short description (shown in bot profile & share preview)
        r3 = client.post(
            f"{base}/setMyShortDescription",
            json={"short_description": "Расписание городских автобусов Ярославля 🚌"},
        )
        print("setMyShortDescription:", r3.json())

        # 4. Ensure Menu Button opens Mini App
        r4 = client.post(
            f"{base}/setChatMenuButton",
            json={
                "menu_button": {
                    "type": "web_app",
                    "text": "Расписание",
                    "web_app": {"url": MINI_APP_URL},
                }
            },
        )
        print("setChatMenuButton:", r4.json())


if __name__ == "__main__":
    main()
