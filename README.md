# Автобусы Ярославля — Telegram Mini App и бот

Автономное Telegram Mini App (и чат-бот) для просмотра расписания городских автобусов Ярославля по данным официального сайта `yargortrans.ru`.

## Как устроена автономная работа (Mini App за 0 ₽)
- **GitHub Actions** (`.github/workflows/update-schedules.yml`) автоматически каждые **3 дня** заходит на `yargortrans.ru`, обновляет расписания всех городских автобусов в `webapp/data/` и публикует Mini App на **GitHub Pages**.
- **Ваш Mac не нужен** — приложение работает 24/7 с телефона, открывается прямо внутри вашего Telegram-бота и само адаптируется под светлую/тёмную тему Telegram.

## Что умеет Mini App
- Мгновенный поиск автобуса по номеру (`55`, `40С`) или названию конечной (`Глобус`, `Машприбор`).
- Переключатель направления (`А → Б` / `Б → А`) в один тап.
- Живой поиск по остановкам маршрута.
- Крупный блок **ближайшего автобуса** с обратным отсчётом («через 12 мин») и автообновлением каждые 30 секунд.
- Полная сетка расписания на день (будни / выходные) с подсветкой ближайшего рейса.
- Быстрый переход в обратное направление на ту же остановку.
- **⭐ Избранное** — сохраняется на устройстве для доступа в один клик.

---

## Как выложить Mini App в интернет (1 раз, бесплатно)

1. **Создайте публичный репозиторий на GitHub** (например, `yaroslavl-bus-miniapp`).
2. **Загрузите туда этот проект:**
   ```bash
   cd /Users/denisogarkov/.gemini/antigravity/scratch/yaroslavl-bus-bot
   git init
   git add .
   git commit -m "Initial commit: Yaroslavl bus Mini App"
   git branch -M main
   git remote add origin https://github.com/<ВАШ_ЛОГИН>/yaroslavl-bus-miniapp.git
   git push -u origin main
   ```
3. **Включите GitHub Pages:**
   - В репозитории откройте **Settings → Pages**.
   - В разделе **Build and deployment → Source** выберите **GitHub Actions**.
   - Откройте вкладку **Actions** и дождитесь завершения воркфлоу `Update Yaroslavl Bus Schedules & Deploy Mini App` (~1–2 минуты).
   - Вы получите HTTPS-ссылку вида: `https://<ВАШ_ЛОГИН>.github.io/yaroslavl-bus-miniapp/`
4. **Привяжите Mini App к вашему боту в `@BotFather`:**
   - Отправьте `@BotFather` команду `/mybots` → выберите `@yaroslavl_bus76_bot` → **Bot Settings → Menu Button → Configure menu button**.
   - Вставьте вашу ссылку `https://<ВАШ_ЛОГИН>.github.io/yaroslavl-bus-miniapp/` и задайте текст кнопки, например: `Расписание`.
   - Готово! Теперь в боте есть кнопка **«Расписание»**, которая работает 24/7 без компьютера.

---

## Локальный просмотр Mini App на Mac
```bash
cd /Users/denisogarkov/.gemini/antigravity/scratch/yaroslavl-bus-bot
python3 -m http.server 8080 --directory webapp
```
Затем откройте в браузере `http://localhost:8080`.

## Обновление расписания вручную (локально)
```bash
.venv/bin/python -m src.export_json --out webapp/data --concurrency 2 --delay 0.4
```

## Запуск обычного чат-бота (опционально)
```bash
cp .env.example .env   # вставьте BOT_TOKEN от @BotFather
.venv/bin/python -m src.bot
```
