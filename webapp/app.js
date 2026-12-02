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
    returnToView: "route", // where Back from "stop" goes ("route" | "home")
    homeTab: "number", // "number" | "ab"
    routesIndex: [],
    stopsIndex: null, // { stops: string[], routes: [...] }
    updatedAt: "",
    routeCache: new Map(),
    routeSearch: "",
    stopSearch: "",
    // A -> B search state
    abFromText: "",
    abToText: "",
    abFromId: null,
    abToId: null,
    abActiveField: null, // "from" | "to" | null
    abSelectedSide: "all", // "all" or sideKey string (physical stop side)
    abMatches: [],
    abLoadingEtas: false,
    // Current route/stop view
    currentRoute: null,
    currentDir: "forward",
    currentStopIdx: 0,
    currentDayKey: null,
    hidePastTimes: false,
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
  async function loadInitialData() {
    const [routesRes, stopsRes] = await Promise.all([
      fetch("data/routes.json"),
      fetch("data/stops_index.json").catch(() => null),
    ]);
    if (!routesRes.ok) throw new Error(`HTTP ${routesRes.status}`);
    const payload = await routesRes.json();
    state.routesIndex = payload.routes || [];
    state.updatedAt = payload.updated_at || "";

    if (stopsRes && stopsRes.ok) {
      state.stopsIndex = await stopsRes.json();
    }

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

  // --- A -> B Search Logic ---
  function searchStopNames(query, limit = 8) {
    if (!state.stopsIndex) return [];
    const q = normText(query);
    if (!q) return [];
    const results = [];
    const stops = state.stopsIndex.stops;
    for (let id = 0; id < stops.length; id++) {
      const name = stops[id];
      const norm = normText(name);
      const pos = norm.indexOf(q);
      if (pos !== -1) {
        results.push({ id, name, score: pos === 0 ? 0 : 1 });
      }
    }
    results.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name, "ru"));
    return results.slice(0, limit);
  }

  function findRoutesFromSingleStop(fromId) {
    if (!state.stopsIndex || fromId === null) return [];
    const stops = state.stopsIndex.stops;
    const matches = [];
    for (const r of state.stopsIndex.routes) {
      for (const [dirCode, arrKey, offKey, sidKey] of [
        ["forward", "f", "fo", "fs"],
        ["backward", "b", "bo", "bs"],
      ]) {
        const stopsArr = r[arrKey] || [];
        const offArr = r[offKey] || [];
        const sidArr = r[sidKey] || [];
        if (stopsArr.length < 2) continue;
        const fromIdx = stopsArr.indexOf(fromId);
        // Exclude if this stop is only the final terminus (nowhere left to go)
        if (fromIdx === -1 || fromIdx >= stopsArr.length - 1) continue;
        const nextStopId = stopsArr[fromIdx + 1];
        const destStopId = stopsArr[stopsArr.length - 1];
        const nextStopName = stops[nextStopId] || "";
        const destName = stops[destStopId] || "";
        const stationId = sidArr[fromIdx] != null ? String(sidArr[fromIdx]) : `next:${nextStopName}`;
        matches.push({
          rid: r.rid,
          number: r.n,
          name: r.name,
          dir: dirCode,
          destination: destName,
          nextStop: nextStopName,
          sideKey: stationId,
          fromIdx,
          toIdx: null,
          stopsCount: null,
          rideMin: null,
          nextTrip: null,
          isApprox: (offArr[fromIdx] || 0) > 0,
        });
      }
    }
    return matches;
  }

  function buildStopSides(matches) {
    // 1. Group by physical stop (station_id) to determine each stop side's primary next stop
    const byStation = new Map();
    for (const m of matches) {
      const key = m.sideKey || m.nextStop || "other";
      if (!byStation.has(key)) {
        byStation.set(key, { items: [], nextCounts: new Map() });
      }
      const g = byStation.get(key);
      g.items.push(m);
      if (m.nextStop) {
        g.nextCounts.set(m.nextStop, (g.nextCounts.get(m.nextStop) || 0) + 1);
      }
    }

    // 2. Merge physical stops that share the same primary direction label (e.g. adjacent bays)
    const byLabel = new Map();
    for (const g of byStation.values()) {
      const topNext = Array.from(g.nextCounts.entries()).sort((a, b) => b[1] - a[1]);
      const label = topNext.length ? topNext[0][0] : "Направление";
      for (const m of g.items) {
        m.sideLabel = label;
      }
      byLabel.set(label, (byLabel.get(label) || 0) + g.items.length);
    }

    const sides = Array.from(byLabel.entries()).map(([label, count]) => ({
      key: label,
      label,
      count,
    }));
    sides.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "ru"));
    return sides;
  }

  function findDirectRoutesAB(fromId, toId) {
    if (!state.stopsIndex || fromId === null || toId === null || fromId === toId) {
      return [];
    }
    const stops = state.stopsIndex.stops;
    const matches = [];
    for (const r of state.stopsIndex.routes) {
      for (const [dirCode, arrKey, offKey] of [
        ["forward", "f", "fo"],
        ["backward", "b", "bo"],
      ]) {
        const stopsArr = r[arrKey] || [];
        const offArr = r[offKey] || [];
        const fromIdx = stopsArr.indexOf(fromId);
        if (fromIdx === -1) continue;
        // Find the first occurrence of toId strictly after fromIdx
        let toIdx = -1;
        for (let i = fromIdx + 1; i < stopsArr.length; i++) {
          if (stopsArr[i] === toId) {
            toIdx = i;
            break;
          }
        }
        if (toIdx !== -1) {
          const rideMin = Math.max(1, (offArr[toIdx] || 0) - (offArr[fromIdx] || 0));
          const destStopId = stopsArr[stopsArr.length - 1];
          matches.push({
            rid: r.rid,
            number: r.n,
            name: r.name,
            dir: dirCode,
            destination: stops[destStopId] || "",
            fromIdx,
            toIdx,
            stopsCount: toIdx - fromIdx,
            rideMin,
            nextTrip: null,
            isApprox: (offArr[fromIdx] || 0) > 0,
          });
          break;
        }
      }
    }
    return matches;
  }

  async function computeABMatches() {
    if (state.abFromId === null) {
      state.abMatches = [];
      state.abLoadingEtas = false;
      return;
    }

    const isSingleStop = state.abToId === null;
    state.abSelectedSide = "all";
    const matches = isSingleStop
      ? findRoutesFromSingleStop(state.abFromId)
      : findDirectRoutesAB(state.abFromId, state.abToId);

    state.abMatches = matches;
    if (!matches.length) {
      state.abLoadingEtas = false;
      renderHome();
      return;
    }

    state.abLoadingEtas = true;
    renderHome();

    const now = nowYaroslavl();
    await Promise.all(
      matches.map(async (m) => {
        try {
          const details = await loadRouteDetails(m.rid);
          const dirData = m.dir === "backward" && details.backward ? details.backward : details.forward;
          const stop = dirData.stops[m.fromIdx];
          if (!stop) return;
          const dk = defaultDayKey(now, dirData.schedules);
          if (!dk) return;
          const trips = getUpcomingTrips(dirData, stop, dk, now, 1);
          if (trips.length) {
            m.nextTrip = trips[0];
          }
        } catch {
          // ignore individual fetch error
        }
      })
    );

    // Sort by soonest departure
    matches.sort((a, b) => {
      const wa = a.nextTrip ? a.nextTrip.wait : 99999;
      const wb = b.nextTrip ? b.nextTrip.wait : 99999;
      return wa - wb || (a.rideMin || 0) - (b.rideMin || 0) || a.number.localeCompare(b.number, "ru", { numeric: true });
    });

    state.abLoadingEtas = false;
    if (state.view === "home" && state.homeTab === "ab") {
      renderHome();
    }
  }

  // --- Navigation ---
  function goBack() {
    clearRefreshTimer();
    if (state.view === "stop") {
      state.view = state.returnToView === "home" ? "home" : "route";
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
      elTopSub.textContent = "Расписание Яргортранса";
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

  function renderHomeNumberTab() {
    const q = normText(state.routeSearch);
    const hasQuery = q.length > 0;

    let bodyHtml = "";
    if (hasQuery) {
      const filtered = state.routesIndex.filter(
        (r) => normText(r.number).includes(q) || normText(r.name).includes(q)
      );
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
               Введите номер автобуса (например, <b>55</b>) или название конечной остановки.<br/><br/>
               Частые остановки можно сохранить в <b>⭐ Избранное</b> для доступа в один клик.
             </div>`
          : "";

      bodyHtml = `${favHtml}${recentHtml}${emptyHint}`;
    }

    return `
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
  }

  function renderHomeABTab() {
    if (!state.stopsIndex) {
      return `<div class="empty-state">Индекс остановок ещё не загружен.</div>`;
    }

    const activeSuggestions =
      state.abActiveField === "from" && state.abFromId === null
        ? searchStopNames(state.abFromText)
        : state.abActiveField === "to" && state.abToId === null
        ? searchStopNames(state.abToText)
        : [];

    const suggestHtml =
      activeSuggestions.length > 0
        ? `<div class="suggest-list">
            ${activeSuggestions
              .map(
                (s) =>
                  `<button class="suggest-item" data-suggest-id="${s.id}" data-suggest-name="${escapeHtml(s.name)}">${escapeHtml(s.name)}</button>`
              )
              .join("")}
          </div>`
        : "";

    let resultsHtml = "";
    if (state.abFromId !== null) {
      const isSingleStop = state.abToId === null;
      if (!isSingleStop && state.abFromId === state.abToId) {
        resultsHtml = `<div class="empty-state">Выберите разные остановки «Откуда» и «Куда».</div>`;
      } else if (state.abMatches.length === 0) {
        resultsHtml = isSingleStop
          ? `<div class="empty-state">От этой остановки маршруты не найдены.</div>`
          : `<div class="empty-state">Прямых автобусов между этими остановками не найдено.</div>`;
      } else {
        let sideFilterHtml = "";
        let shownMatches = state.abMatches;
        if (isSingleStop) {
          const sides = buildStopSides(state.abMatches);
          if (sides.length > 1) {
            sideFilterHtml = `
              <div class="section-title">Сторона дороги (в сторону остановки)</div>
              <div class="side-chips">
                <button class="side-chip ${state.abSelectedSide === "all" ? "active" : ""}" data-side="all">
                  Все (${state.abMatches.length})
                </button>
                ${sides
                  .map(
                    (s) => `
                  <button class="side-chip ${state.abSelectedSide === s.key ? "active" : ""}" data-side="${escapeHtml(s.key)}">
                    → ${escapeHtml(s.label)} (${s.count})
                  </button>
                `
                  )
                  .join("")}
              </div>
            `;
            if (state.abSelectedSide !== "all") {
              shownMatches = state.abMatches.filter((m) => m.sideLabel === state.abSelectedSide);
            }
          }
        }

        const title = isSingleStop
          ? `🚌 Автобусы (${shownMatches.length})`
          : `🚌 Прямые автобусы (${shownMatches.length})`;
        resultsHtml = `
          ${sideFilterHtml}
          <div class="section-title">${title}</div>
          <div class="list">
            ${shownMatches
              .map((m) => {
                const origIdx = state.abMatches.indexOf(m);
                const prefix = m.isApprox ? "~" : "";
                const etaHtml = m.nextTrip
                  ? `<div class="ab-eta">
                       <div class="ab-eta-time">${prefix}${m.nextTrip.time}</div>
                       <div class="ab-eta-wait">${formatWait(m.nextTrip.wait)}</div>
                     </div>`
                  : state.abLoadingEtas
                  ? `<div class="ab-eta"><div class="ab-eta-wait">…</div></div>`
                  : "";
                const mainLine = m.destination ? `→ ${m.destination}` : m.name;
                const subLine =
                  m.rideMin !== null
                    ? `~${m.rideMin} мин в пути · ${m.stopsCount} ост.`
                    : m.nextStop
                    ? `далее: ${m.nextStop}`
                    : m.name;
                return `
                  <button class="route-card" data-ab-idx="${origIdx}">
                    <div class="bus-badge">${escapeHtml(m.number)}</div>
                    <div class="route-info">
                      <div class="route-name">${escapeHtml(mainLine)}</div>
                      <div class="route-meta">${escapeHtml(subLine)}</div>
                    </div>
                    ${etaHtml}
                  </button>
                `;
              })
              .join("")}
          </div>
        `;
      }
    } else if (!activeSuggestions.length) {
      resultsHtml = `
        <div class="home-hint">
          Выберите остановку <b>«Откуда»</b> — сразу покажем все проходящие автобусы, их конечную и ближайшее время.<br/><br/>
          Если дополнительно указать <b>«Куда»</b>, останутся только прямые маршруты до нужной остановки.
        </div>
      `;
    }

    return `
      <div class="ab-box">
        <div class="ab-row">
          <div class="ab-fields">
            <div class="ab-field-wrap">
              <span class="ab-dot from"></span>
              <input
                id="abFromInput"
                class="ab-input ${state.abFromId !== null ? "selected" : ""}"
                type="text"
                placeholder="Откуда (остановка)..."
                value="${escapeHtml(state.abFromText)}"
                autocomplete="off"
              />
              ${state.abFromText ? `<button id="clearAbFrom" class="search-clear">×</button>` : ""}
            </div>
            <div class="ab-field-wrap">
              <span class="ab-dot to"></span>
              <input
                id="abToInput"
                class="ab-input ${state.abToId !== null ? "selected" : ""}"
                type="text"
                placeholder="Куда (необязательно)..."
                value="${escapeHtml(state.abToText)}"
                autocomplete="off"
              />
              ${state.abToText ? `<button id="clearAbTo" class="search-clear">×</button>` : ""}
            </div>
          </div>
          <button id="swapAbBtn" class="swap-btn" title="Поменять местами">⇅</button>
        </div>
        ${suggestHtml}
      </div>
      ${resultsHtml}
    `;
  }

  function renderHome() {
    const tabsHtml = `
      <div class="segmented">
        <button class="seg-btn ${state.homeTab === "number" ? "active" : ""}" data-home-tab="number">
          🚌 По номеру
        </button>
        <button class="seg-btn ${state.homeTab === "ab" ? "active" : ""}" data-home-tab="ab">
          🚏 По остановкам
        </button>
      </div>
    `;

    elContent.innerHTML =
      tabsHtml + (state.homeTab === "number" ? renderHomeNumberTab() : renderHomeABTab());

    // Tab switch listeners
    elContent.querySelectorAll("[data-home-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.homeTab = btn.dataset.homeTab;
        renderHome();
      });
    });

    if (state.homeTab === "number") {
      const input = document.getElementById("routeSearchInput");
      if (input) {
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
      }
      const clearBtn = document.getElementById("clearRouteSearch");
      if (clearBtn) {
        clearBtn.addEventListener("click", () => {
          state.routeSearch = "";
          renderHome();
        });
      }
      elContent.querySelectorAll("[data-rid]").forEach((btn) => {
        btn.addEventListener("click", () => openRoute(Number(btn.dataset.rid)));
      });
      elContent.querySelectorAll("[data-fav-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const fav = state.favorites[Number(btn.dataset.favIdx)];
          if (fav) openStopDirect(fav.rid, fav.dir, fav.stopIdx, "home");
        });
      });
    } else {
      const fromInput = document.getElementById("abFromInput");
      const toInput = document.getElementById("abToInput");

      if (fromInput) {
        fromInput.addEventListener("focus", () => {
          state.abActiveField = "from";
        });
        fromInput.addEventListener("input", (e) => {
          const pos = e.target.selectionStart;
          state.abFromText = e.target.value;
          state.abFromId = null;
          state.abActiveField = "from";
          state.abMatches = [];
          renderHome();
          const next = document.getElementById("abFromInput");
          if (next) {
            next.focus();
            next.setSelectionRange(pos, pos);
          }
        });
      }

      if (toInput) {
        toInput.addEventListener("focus", () => {
          state.abActiveField = "to";
        });
        toInput.addEventListener("input", (e) => {
          const pos = e.target.selectionStart;
          state.abToText = e.target.value;
          state.abToId = null;
          state.abActiveField = "to";
          state.abMatches = [];
          renderHome();
          const next = document.getElementById("abToInput");
          if (next) {
            next.focus();
            next.setSelectionRange(pos, pos);
          }
        });
      }

      const clearFrom = document.getElementById("clearAbFrom");
      if (clearFrom) {
        clearFrom.addEventListener("click", () => {
          state.abFromText = "";
          state.abFromId = null;
          state.abActiveField = "from";
          state.abMatches = [];
          renderHome();
          const next = document.getElementById("abFromInput");
          if (next) next.focus();
        });
      }

      const clearTo = document.getElementById("clearAbTo");
      if (clearTo) {
        clearTo.addEventListener("click", () => {
          state.abToText = "";
          state.abToId = null;
          state.abActiveField = null;
          if (state.abFromId !== null) {
            computeABMatches();
          } else {
            state.abMatches = [];
            renderHome();
          }
        });
      }

      const swapBtn = document.getElementById("swapAbBtn");
      if (swapBtn) {
        swapBtn.addEventListener("click", () => {
          [state.abFromText, state.abToText] = [state.abToText, state.abFromText];
          [state.abFromId, state.abToId] = [state.abToId, state.abFromId];
          state.abActiveField = null;
          if (state.abFromId !== null) {
            computeABMatches();
          } else {
            state.abMatches = [];
            renderHome();
          }
        });
      }

      elContent.querySelectorAll("[data-suggest-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const id = Number(btn.dataset.suggestId);
          const name = btn.dataset.suggestName;
          if (state.abActiveField === "from") {
            state.abFromId = id;
            state.abFromText = name;
            state.abActiveField = null;
          } else {
            state.abToId = id;
            state.abToText = name;
            state.abActiveField = state.abFromId === null ? "from" : null;
          }
          if (state.abFromId !== null) {
            computeABMatches();
          } else {
            renderHome();
            const nextEl = document.getElementById("abFromInput");
            if (nextEl) nextEl.focus();
          }
        });
      });

      elContent.querySelectorAll("[data-side]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.abSelectedSide = btn.dataset.side;
          renderHome();
        });
      });

      elContent.querySelectorAll("[data-ab-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const m = state.abMatches[Number(btn.dataset.abIdx)];
          if (m) openStopDirect(m.rid, m.dir, m.fromIdx, "home");
        });
      });
    }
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
    } catch {
      elContent.innerHTML = `<div class="empty-state">Не удалось загрузить маршрут.</div>`;
    }
  }

  async function openStopDirect(rid, dirCode, stopIdx, returnTo = "route") {
    elContent.innerHTML = `<div class="loading">Загружаем расписание…</div>`;
    try {
      const details = await loadRouteDetails(rid);
      addRecentRoute(details);
      state.currentRoute = details;
      state.currentDir = dirCode === "backward" && details.backward ? "backward" : "forward";
      const dirData = getCurrentDirData();
      state.currentStopIdx = Math.min(stopIdx, Math.max(0, dirData.stops.length - 1));
      state.currentDayKey = null;
      state.returnToView = returnTo;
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
        state.returnToView = "route";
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

      const allTimes = getStopTimes(dir, stop, dayKey);
      const nextAbs = first && !first.tomorrow ? first.absMin : -1;
      const isTodaySchedule = dayKey === defaultDayKey(now, dir.schedules);
      const visibleTimes =
        state.hidePastTimes && isTodaySchedule
          ? allTimes.filter((t) => t >= nowMin)
          : allTimes;

      const filterBtnHtml = isTodaySchedule
        ? `<button id="togglePastBtn" class="tt-filter-btn ${state.hidePastTimes ? "active" : ""}">
             ${state.hidePastTimes ? "Показать все" : "Только оставшиеся"}
           </button>`
        : "";

      const cellsHtml =
        visibleTimes.length === 0
          ? `<div class="empty-state">На сегодня рейсов больше нет</div>`
          : `<div class="timetable-grid">
              ${visibleTimes
                .map((t) => {
                  const timeLabel = minToHhmm(t);
                  let cls = "tt-cell";
                  if (t === nextAbs && isTodaySchedule) cls += " next";
                  else if (t < nowMin && isTodaySchedule) cls += " past";
                  return `<div class="${cls}">${timeLabel}</div>`;
                })
                .join("")}
            </div>`;

      timetableHtml = `
        <div class="tt-header">
          <div class="section-title">📅 Расписание (${escapeHtml(DAY_LABELS[dayKey] || dayKey)})</div>
          ${filterBtnHtml}
        </div>
        ${cellsHtml}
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

    const togglePastBtn = document.getElementById("togglePastBtn");
    if (togglePastBtn) {
      togglePastBtn.addEventListener("click", () => {
        state.hidePastTimes = !state.hidePastTimes;
        renderStop();
      });
    }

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
  loadInitialData()
    .then(() => render())
    .catch((err) => {
      elContent.innerHTML = `<div class="empty-state">Не удалось загрузить данные.<br/><small>${escapeHtml(err.message)}</small></div>`;
    });
})();
