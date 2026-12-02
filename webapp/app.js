(() => {
  "use strict";

  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  if (tg) {
    tg.ready();
    tg.expand();
  }

  const FAV_STORAGE_KEY = "yar_bus_favorites_v1";
  const RECENT_STORAGE_KEY = "yar_bus_recent_v1";
  const DAY_LABELS = {
    weekday: "Будни (Пн–Пт)",
    weekend: "Выходные (Сб–Вс)",
    saturday: "Суббота",
    sunday: "Воскресенье",
    daily: "Ежедневно",
  };

  const state = {
    view: "home", // "home" | "route" | "stop"
    routesIndex: [],
    updatedAt: "",
    routeCache: new Map(),
    routeSearch: "",
    showAllRoutes: false,
    stopSearch: "",
    currentRoute: null,
    currentDir: "forward",
    currentStopIdx: 0,
    currentDayKey: null,
    favorites: loadJson(FAV_STORAGE_KEY, []),
    recent: loadJson(RECENT_STORAGE_KEY, []),
    refreshTimer: null,
  };

  const elContent = document.getElementById("content");
  const elTopTitle = document.getElementById("topbarTitle");
  const elTopSub = document.getElementById("topbarSubtitle");
  const elBackBtn = document.getElementById("backBtn");
  const elFavActionBtn = document.getElementById("favActionBtn");
  const elFooter = document.getElementById("footer");

  // --- Helpers ---
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function normText(str) {
    const map = { c: "с", k: "к", a: "а", e: "е", o: "о", p: "р", t: "т", m: "м", x: "х" };
    return String(str)
      .trim()
      .toLowerCase()
      .replace(/ё/g, "е")
      .replace(/[ckaeoptmx]/g, (ch) => map[ch] || ch);
  }

  function nowYaroslavl() {
    // Yaroslavl is always UTC+3 (no DST)
    const now = new Date();
    const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
    return new Date(utcMs + 3 * 3600000);
  }

  function defaultDayKey(dt, schedules) {
    const keys = Object.keys(schedules || {});
    if (!keys.length) return null;
    const wd = dt.getDay(); // 0=Sun, 6=Sat
    if (wd === 6) {
      for (const k of ["saturday", "weekend", "daily", "weekday"]) {
        if (schedules[k]) return k;
      }
    } else if (wd === 0) {
      for (const k of ["sunday", "weekend", "daily", "weekday"]) {
        if (schedules[k]) return k;
      }
    } else {
      for (const k of ["weekday", "daily", "weekend"]) {
        if (schedules[k]) return k;
      }
    }
    return keys[0];
  }

  function hhmmToMin(hhmm) {
    const [h, m] = hhmm.split(":").map(Number);
    return h * 60 + m;
  }

  function minToHhmm(totalMin) {
    const m = ((totalMin % 1440) + 1440) % 1440;
    const hh = String(Math.floor(m / 60)).padStart(2, "0");
    const mm = String(m % 60).padStart(2, "0");
    return `${hh}:${mm}`;
  }

  function formatWait(waitMin) {
    if (waitMin <= 0) return "прямо сейчас";
    const h = Math.floor(waitMin / 60);
    const m = waitMin % 60;
    if (h === 0) return `через ${m} мин`;
    if (m === 0) return `через ${h} ч`;
    return `через ${h} ч ${m} мин`;
  }

  function getStopTimes(dirData, stop, dayKey) {
    const base = (dirData.schedules && dirData.schedules[dayKey]) || [];
    return base.map((t) => hhmmToMin(t) + (stop.offset_min || 0)).sort((a, b) => a - b);
  }

  function getUpcomingTrips(dirData, stop, dayKey, nowDt, limit = 4) {
    const nowMin = nowDt.getHours() * 60 + nowDt.getMinutes();
    const times = getStopTimes(dirData, stop, dayKey);
    const result = [];

    for (const t of times) {
      if (t >= nowMin) {
        result.push({ time: minToHhmm(t), wait: t - nowMin, tomorrow: false, absMin: t });
        if (result.length >= limit) return result;
      }
    }

    const tomorrow = new Date(nowDt.getTime() + 86400000);
    const tKey = defaultDayKey(tomorrow, dirData.schedules) || dayKey;
    const tTimes = getStopTimes(dirData, stop, tKey);
    for (const t of tTimes) {
      if (result.length >= limit) break;
      result.push({
        time: minToHhmm(t),
        wait: 1440 - nowMin + t,
        tomorrow: true,
        absMin: t,
      });
    }
    return result;
  }

  // --- Storage (Favorites & Recent) ---
  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // ignore storage errors
    }
  }

  function saveFavorites() {
    saveJson(FAV_STORAGE_KEY, state.favorites);
  }

  function addRecentRoute(details) {
    state.recent = state.recent.filter((r) => r.rid !== details.rid);
    state.recent.unshift({
      rid: details.rid,
      number: details.number,
      name: details.name,
    });
    if (state.recent.length > 5) state.recent = state.recent.slice(0, 5);
    saveJson(RECENT_STORAGE_KEY, state.recent);
  }

  function isFav(rid, dir, stopIdx) {
    return state.favorites.some(
      (f) => f.rid === rid && f.dir === dir && f.stopIdx === stopIdx
    );
  }

  function toggleFav(route, dirData, stop) {
    const idx = state.favorites.findIndex(
      (f) => f.rid === route.rid && f.dir === dirData.code && f.stopIdx === stop.index
    );
    if (idx >= 0) {
      state.favorites.splice(idx, 1);
    } else {
      state.favorites.unshift({
        rid: route.rid,
        number: route.number,
        dir: dirData.code,
        dirTitle: dirData.title,
        stopIdx: stop.index,
        stopName: stop.name,
      });
    }
    saveFavorites();
    if (tg && tg.HapticFeedback) {
      tg.HapticFeedback.impactOccurred("light");
    }
  }

  // --- Data loading ---
  async function loadRoutesIndex() {
    const res = await fetch("data/routes.json");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    state.routesIndex = payload.routes || [];
    state.updatedAt = payload.updated_at || "";
    elFooter.textContent = state.updatedAt
      ? `Данные Яргортранса · обновлено ${state.updatedAt}`
      : "Данные Яргортранса";
  }

  async function loadRouteDetails(rid) {
    if (state.routeCache.has(rid)) {
      return state.routeCache.get(rid);
    }
    const res = await fetch(`data/routes/${rid}.json`);
    if (!res.ok) throw new Error(`Route ${rid} HTTP ${res.status}`);
    const data = await res.json();
    state.routeCache.set(rid, data);
    return data;
  }

  // --- Navigation ---
  function goBack() {
    clearRefreshTimer();
    if (state.view === "stop") {
      state.view = "route";
      render();
    } else if (state.view === "route") {
      state.view = "home";
      state.stopSearch = "";
      render();
    }
  }

  function updateTopbar() {
    const showBack = state.view !== "home";
    elBackBtn.classList.toggle("hidden", !showBack);
    if (tg && tg.BackButton) {
      if (showBack) tg.BackButton.show();
      else tg.BackButton.hide();
    }

    if (state.view === "home") {
      elTopTitle.textContent = "Автобусы Ярославля";
      elTopSub.textContent = `${state.routesIndex.length} городских маршрутов`;
      elFavActionBtn.classList.add("hidden");
    } else if (state.view === "route" && state.currentRoute) {
      elTopTitle.textContent = `Автобус № ${state.currentRoute.number}`;
      elTopSub.textContent = state.currentRoute.name;
      elFavActionBtn.classList.add("hidden");
    } else if (state.view === "stop" && state.currentRoute) {
      const dir = getCurrentDirData();
      const stop = dir && dir.stops[state.currentStopIdx];
      elTopTitle.textContent = `№ ${state.currentRoute.number} · ${stop ? stop.name : ""}`;
      elTopSub.textContent = dir ? dir.title : "";
      elFavActionBtn.classList.remove("hidden");
      const active = stop && isFav(state.currentRoute.rid, dir.code, stop.index);
      elFavActionBtn.textContent = active ? "★" : "☆";
      elFavActionBtn.classList.toggle("fav-active", Boolean(active));
    }
  }

  function getCurrentDirData() {
    if (!state.currentRoute) return null;
    return state.currentDir === "backward" && state.currentRoute.backward
      ? state.currentRoute.backward
      : state.currentRoute.forward;
  }

  function clearRefreshTimer() {
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
  }

  // --- Views ---
  function renderRouteCard(r) {
    return `
      <button class="route-card" data-rid="${r.rid}">
        <div class="bus-badge">${escapeHtml(r.number)}</div>
        <div class="route-info">
          <div class="route-name">${escapeHtml(r.name)}</div>
        </div>
        <span class="chevron">›</span>
      </button>
    `;
  }

  function renderHome() {
    const q = normText(state.routeSearch);
    const hasQuery = q.length > 0;

    let bodyHtml = "";
    if (hasQuery) {
      const filtered = state.routesIndex.filter(
        (r) => normText(r.number).includes(q) || normText(r.name).includes(q)
      );
      // Prioritize exact number match, then prefix match
      filtered.sort((a, b) => {
        const na = normText(a.number);
        const nb = normText(b.number);
        const aExact = na === q ? 0 : na.startsWith(q) ? 1 : 2;
        const bExact = nb === q ? 0 : nb.startsWith(q) ? 1 : 2;
        return aExact - bExact;
      });
      bodyHtml =
        filtered.length === 0
          ? `<div class="empty-state">Автобус «${escapeHtml(state.routeSearch)}» не найден</div>`
          : `<div class="section-title">Найдено (${filtered.length})</div>
             <div class="list">${filtered.map(renderRouteCard).join("")}</div>`;
    } else {
      let favHtml = "";
      if (state.favorites.length > 0) {
        favHtml = `
          <div class="section-title">⭐ Избранное</div>
          <div class="list">
            ${state.favorites
              .map(
                (f, i) => `
              <button class="fav-card" data-fav-idx="${i}">
                <div class="bus-badge">${escapeHtml(f.number)}</div>
                <div class="route-info">
                  <div class="route-name">${escapeHtml(f.stopName)}</div>
                  <div class="route-meta">${escapeHtml(f.dirTitle)}</div>
                </div>
                <span class="chevron">›</span>
              </button>
            `
              )
              .join("")}
          </div>
        `;
      }

      let recentHtml = "";
      if (state.recent.length > 0) {
        recentHtml = `
          <div class="section-title">🕒 Недавние маршруты</div>
          <div class="list">${state.recent.map(renderRouteCard).join("")}</div>
        `;
      }

      const emptyHint =
        state.favorites.length === 0 && state.recent.length === 0
          ? `<div class="home-hint">
               Введите номер автобуса (например, <b>55</b>) или название конечной остановки в поиске выше.<br/><br/>
               Частые остановки можно сохранить в <b>⭐ Избранное</b>, чтобы открывать их в один клик.
             </div>`
          : "";

      const allRoutesBlock = state.showAllRoutes
        ? `<div class="section-title">🚌 Все маршруты (${state.routesIndex.length})</div>
           <div class="list">${state.routesIndex.map(renderRouteCard).join("")}</div>
           <button id="toggleAllRoutesBtn" class="ghost-btn">Скрыть список всех маршрутов</button>`
        : `<button id="toggleAllRoutesBtn" class="ghost-btn">Показать все маршруты (${state.routesIndex.length})</button>`;

      bodyHtml = `${favHtml}${recentHtml}${emptyHint}${allRoutesBlock}`;
    }

    elContent.innerHTML = `
      <div class="search-wrap">
        <input
          id="routeSearchInput"
          class="search-input"
          type="text"
          placeholder="Введите номер автобуса (например, 55)..."
          value="${escapeHtml(state.routeSearch)}"
          autocomplete="off"
        />
        ${state.routeSearch ? `<button id="clearRouteSearch" class="search-clear">×</button>` : ""}
      </div>
      ${bodyHtml}
    `;

    const input = document.getElementById("routeSearchInput");
    input.addEventListener("input", (e) => {
      const pos = e.target.selectionStart;
      state.routeSearch = e.target.value;
      renderHome();
      const nextInput = document.getElementById("routeSearchInput");
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(pos, pos);
      }
    });

    const clearBtn = document.getElementById("clearRouteSearch");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        state.routeSearch = "";
        renderHome();
      });
    }

    const toggleAllBtn = document.getElementById("toggleAllRoutesBtn");
    if (toggleAllBtn) {
      toggleAllBtn.addEventListener("click", () => {
        state.showAllRoutes = !state.showAllRoutes;
        renderHome();
      });
    }

    elContent.querySelectorAll("[data-rid]").forEach((btn) => {
      btn.addEventListener("click", () => openRoute(Number(btn.dataset.rid)));
    });

    elContent.querySelectorAll("[data-fav-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const fav = state.favorites[Number(btn.dataset.favIdx)];
        if (fav) openStopDirect(fav.rid, fav.dir, fav.stopIdx);
      });
    });
  }

  async function openRoute(rid) {
    elContent.innerHTML = `<div class="loading">Загружаем маршрут…</div>`;
    try {
      const details = await loadRouteDetails(rid);
      addRecentRoute(details);
      state.currentRoute = details;
      state.currentDir = "forward";
      state.stopSearch = "";
      state.view = "route";
      render();
    } catch (err) {
      elContent.innerHTML = `<div class="empty-state">Не удалось загрузить маршрут.</div>`;
    }
  }

  async function openStopDirect(rid, dirCode, stopIdx) {
    elContent.innerHTML = `<div class="loading">Загружаем расписание…</div>`;
    try {
      const details = await loadRouteDetails(rid);
      state.currentRoute = details;
      state.currentDir = dirCode === "backward" && details.backward ? "backward" : "forward";
      const dirData = getCurrentDirData();
      state.currentStopIdx = Math.min(stopIdx, Math.max(0, dirData.stops.length - 1));
      state.currentDayKey = null;
      state.view = "stop";
      render();
    } catch {
      elContent.innerHTML = `<div class="empty-state">Не удалось загрузить расписание.</div>`;
    }
  }

  function renderRoute() {
    const route = state.currentRoute;
    const dir = getCurrentDirData();
    if (!route || !dir) return;

    const q = normText(state.stopSearch);
    const stops = dir.stops.filter((s) => !q || normText(s.name).includes(q));

    const hasBackward = Boolean(route.backward && route.backward.stops && route.backward.stops.length);
    const dirSwitcher = hasBackward
      ? `
        <div class="segmented">
          <button class="seg-btn ${state.currentDir === "forward" ? "active" : ""}" data-dir="forward">
            → ${escapeHtml(route.forward.destination)}
          </button>
          <button class="seg-btn ${state.currentDir === "backward" ? "active" : ""}" data-dir="backward">
            → ${escapeHtml(route.backward.destination)}
          </button>
        </div>
      `
      : "";

    const stopsHtml =
      stops.length === 0
        ? `<div class="empty-state">Остановка «${escapeHtml(state.stopSearch)}» не найдена</div>`
        : `<div class="list">
            ${stops
              .map(
                (s) => `
              <button class="stop-item" data-stop-idx="${s.index}">
                <span class="stop-num">${s.index + 1}</span>
                <span class="stop-name">${escapeHtml(s.name)}</span>
                <span class="stop-offset">${s.offset_min > 0 ? `+${s.offset_min} мин` : "конечная"}</span>
              </button>
            `
              )
              .join("")}
          </div>`;

    elContent.innerHTML = `
      ${dirSwitcher}
      <div class="search-wrap">
        <input
          id="stopSearchInput"
          class="search-input"
          type="text"
          placeholder="Поиск остановки (например, Маркса)..."
          value="${escapeHtml(state.stopSearch)}"
          autocomplete="off"
        />
        ${state.stopSearch ? `<button id="clearStopSearch" class="search-clear">×</button>` : ""}
      </div>
      <div class="section-title">🚏 Остановки (${stops.length})</div>
      ${stopsHtml}
    `;

    elContent.querySelectorAll("[data-dir]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.currentDir = btn.dataset.dir;
        state.stopSearch = "";
        render();
      });
    });

    const input = document.getElementById("stopSearchInput");
    input.addEventListener("input", (e) => {
      const pos = e.target.selectionStart;
      state.stopSearch = e.target.value;
      renderRoute();
      const nextInput = document.getElementById("stopSearchInput");
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(pos, pos);
      }
    });

    const clearBtn = document.getElementById("clearStopSearch");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        state.stopSearch = "";
        renderRoute();
      });
    }

    elContent.querySelectorAll("[data-stop-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.currentStopIdx = Number(btn.dataset.stopIdx);
        state.currentDayKey = null;
        state.view = "stop";
        render();
      });
    });
  }

  function renderStop() {
    clearRefreshTimer();
    const route = state.currentRoute;
    const dir = getCurrentDirData();
    const stop = dir && dir.stops[state.currentStopIdx];
    if (!route || !dir || !stop) return;

    const now = nowYaroslavl();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const nowStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

    const schedKeys = Object.keys(dir.schedules || {});
    if (!state.currentDayKey || !dir.schedules[state.currentDayKey]) {
      state.currentDayKey = defaultDayKey(now, dir.schedules);
    }
    const dayKey = state.currentDayKey;
    const isApprox = stop.offset_min > 0;
    const prefix = isApprox ? "~" : "";

    // Day switcher
    const daySwitcher =
      schedKeys.length > 1
        ? `<div class="segmented">
            ${schedKeys
              .map(
                (k) => `
              <button class="seg-btn ${k === dayKey ? "active" : ""}" data-day="${k}">
                ${escapeHtml(DAY_LABELS[k] || k)}
              </button>
            `
              )
              .join("")}
          </div>`
        : "";

    let heroHtml = "";
    let timetableHtml = "";

    if (!dayKey) {
      heroHtml = `<div class="hero-card"><div class="empty-state">Расписание не найдено</div></div>`;
    } else {
      const upcoming = getUpcomingTrips(dir, stop, dayKey, now, 4);
      const first = upcoming[0];
      const rest = upcoming.slice(1);

      heroHtml = `
        <div class="hero-card">
          <div class="hero-label">
            <span>Ближайший автобус</span>
            <span>Ярославль · ${nowStr}</span>
          </div>
          ${
            first
              ? `
            <div class="hero-next-row">
              <div class="hero-time">${prefix}${first.time}</div>
              <div class="hero-wait">${formatWait(first.wait)}${first.tomorrow ? " (завтра)" : ""}</div>
            </div>
            ${
              rest.length
                ? `<div class="upcoming-chips">
                    ${rest
                      .map(
                        (t) =>
                          `<div class="chip">${prefix}${t.time}<span>${formatWait(t.wait)}</span></div>`
                      )
                      .join("")}
                  </div>`
                : ""
            }
          `
              : `<div class="empty-state">Рейсов не найдено</div>`
          }
          <div class="approx-note">
            ${
              isApprox
                ? `~ расчётное время (+${stop.offset_min} мин от «${escapeHtml(dir.origin)}»)`
                : "Точное время отправления от конечной по расписанию Яргортранса"
            }
          </div>
        </div>
      `;

      // Full grid
      const allTimes = getStopTimes(dir, stop, dayKey);
      const nextAbs = first && !first.tomorrow ? first.absMin : -1;
      const byHour = new Map();
      for (const t of allTimes) {
        const h = Math.floor(t / 60) % 24;
        if (!byHour.has(h)) byHour.set(h, []);
        byHour.get(h).push(t);
      }
      const hours = Array.from(byHour.keys()).sort(
        (a, b) => (a >= 4 ? a : a + 24) - (b >= 4 ? b : b + 24)
      );

      timetableHtml = `
        <div class="section-title">📅 Всё расписание (${escapeHtml(DAY_LABELS[dayKey] || dayKey)})</div>
        <div class="timetable">
          ${hours
            .map((h) => {
              const mins = byHour
                .get(h)
                .map((t) => {
                  const mm = String(t % 60).padStart(2, "0");
                  let cls = "tt-min";
                  if (t === nextAbs) cls += " next";
                  else if (t < nowMin) cls += " past";
                  return `<span class="${cls}">${mm}</span>`;
                })
                .join("");
              return `
                <div class="tt-row">
                  <div class="tt-hour">${String(h).padStart(2, "0")}:</div>
                  <div class="tt-mins">${mins}</div>
                </div>
              `;
            })
            .join("")}
        </div>
      `;
    }

    const oppCode = dir.code === "forward" ? "backward" : "forward";
    const oppDir = oppCode === "backward" ? route.backward : route.forward;
    const hasOpp = Boolean(oppDir && oppDir.stops && oppDir.stops.length);

    elContent.innerHTML = `
      ${heroHtml}
      ${daySwitcher}
      <div class="action-row">
        ${hasOpp ? `<button id="oppDirBtn" class="action-btn">🔁 Обратное направление</button>` : ""}
        <button id="chooseStopBtn" class="action-btn">🚏 Другая остановка</button>
      </div>
      ${timetableHtml}
    `;

    elContent.querySelectorAll("[data-day]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.currentDayKey = btn.dataset.day;
        renderStop();
      });
    });

    const oppBtn = document.getElementById("oppDirBtn");
    if (oppBtn && oppDir) {
      oppBtn.addEventListener("click", () => {
        const targetNorm = normText(stop.name);
        const match = oppDir.stops.find((s) => normText(s.name) === targetNorm);
        state.currentDir = oppCode;
        state.currentDayKey = null;
        if (match) {
          state.currentStopIdx = match.index;
          render();
        } else {
          state.view = "route";
          render();
        }
      });
    }

    const chooseStopBtn = document.getElementById("chooseStopBtn");
    if (chooseStopBtn) {
      chooseStopBtn.addEventListener("click", () => {
        state.view = "route";
        render();
      });
    }

    // Auto-refresh countdown every 30s
    state.refreshTimer = setInterval(() => {
      if (state.view === "stop") renderStop();
    }, 30000);
  }

  function render() {
    updateTopbar();
    if (state.view === "home") renderHome();
    else if (state.view === "route") renderRoute();
    else if (state.view === "stop") renderStop();
  }

  // --- Global listeners ---
  elBackBtn.addEventListener("click", goBack);
  if (tg && tg.BackButton) {
    tg.BackButton.onClick(goBack);
  }

  elFavActionBtn.addEventListener("click", () => {
    if (state.view !== "stop" || !state.currentRoute) return;
    const dir = getCurrentDirData();
    const stop = dir && dir.stops[state.currentStopIdx];
    if (dir && stop) {
      toggleFav(state.currentRoute, dir, stop);
      updateTopbar();
    }
  });

  // --- Init ---
  loadRoutesIndex()
    .then(() => render())
    .catch((err) => {
      elContent.innerHTML = `<div class="empty-state">Не удалось загрузить список маршрутов.<br/><small>${escapeHtml(err.message)}</small></div>`;
    });
})();
