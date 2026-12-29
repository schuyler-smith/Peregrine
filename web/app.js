/* Peregrine (bird trip planner) — front end.
   Talks only to the local server (server.py), which proxies eBird and place search. */
"use strict";

// ------------------------------------------------------------------ helpers
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => Math.random().toString(36).slice(2, 10);
const pct = (p) => (p >= 0.995 ? "100%" : p > 0 && p < 0.01 ? "<1%" : Math.round(p * 100) + "%");
const binom = (sci) => String(sci || "").trim().split(/\s+/).slice(0, 2).join(" ").toLowerCase();
const normCom = (c) => String(c || "").replace(/\s*\(.*?\)\s*$/, "").trim().toLowerCase();

function todayISO() {
  const d = new Date();
  return iso(d);
}
function iso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function parseISO(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
}
function niceDate(s, withYear = false) {
  const d = parseISO(s);
  if (!d) return "";
  return d.toLocaleDateString(undefined, withYear ? { month: "short", day: "numeric", year: "numeric" } : { month: "short", day: "numeric" });
}
function addDays(d, n) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() + n);
  return x;
}

async function api(url, opts = {}) {
  let r;
  try {
    const method = (opts.method || "GET").toUpperCase();
    const headers = Object.assign({}, opts.headers, method === "GET" ? {} : { "X-Peregrine": "1" });
    r = await fetch(url, Object.assign({}, opts, { headers }));
  } catch (e) {
    throw new Error("Can't reach the planner's local server. Is its window still open?");
  }
  let body = null;
  try { body = await r.json(); } catch (e) { /* not JSON */ }
  if (!r.ok) {
    const err = new Error((body && body.error) || `Request failed (${r.status})`);
    err.status = r.status;
    throw err;
  }
  return body;
}

// Limit how many eBird requests run at once (the server limits too).
const limiter = (() => {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= 3 || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
})();

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

// ------------------------------------------------------------------ state
const hsState = new Map(); // stopId -> {key, status, done, total, candidates, error}
const hsLists = new Map(); // locId -> Set of species codes
let hsVersion = 0;
const LS_KEY = "peregrine.current";
try { // carry over the trip you had open under the old name
  if (!localStorage.getItem(LS_KEY) && localStorage.getItem("birdtrip.current")) {
    localStorage.setItem(LS_KEY, localStorage.getItem("birdtrip.current"));
    localStorage.removeItem("birdtrip.current");
  }
} catch (e) { /* storage unavailable */ }
const state = {
  trip: blankTrip(),
  results: new Map(),   // stopId -> {sig, status, done, total, data, error}
  selected: null,
  tab: "trip",
  filters: { lifers: false, starred: false, min: 0, sort: "p", q: "" },
  lists: [],            // everyone's life lists: {id, name, count, sci:Set, com:Set, filename, importedAt}
  dirty: false,
  mock: false,
};

/* Display choices that belong to this browser, not to a trip. */
const PREFS_KEY = "peregrine.prefs";
const prefs = Object.assign({ hsMode: "each", hsSort: "birds", layer: "Street" },
  (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}"); } catch (e) { return {}; } })());
function savePrefs() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* storage unavailable */ } }

/* The trip's party is a list of life-list ids (null = everyone who has a list).
   priority is "all" or one list id: whose lifers count most. */
function blankTrip() {
  return { id: null, v: 2, name: "", date: "", window: 7, stops: [], stars: [], starFamilies: [], party: null, priority: "all", checklist: cleanChecklist(null) };
}
/* Dates: stop 1 is on the trip's start date; every later stop is the day after the
   stop before it, unless it has its own date, which then restarts the chain. */
function effectiveDates() {
  const out = new Map();
  let prev = "";
  state.trip.stops.forEach((s, i) => {
    const d = s.date || (i === 0 ? state.trip.date : prev ? iso(addDays(parseISO(prev), 1)) : "");
    out.set(s.id, d);
    prev = d;
  });
  return out;
}
function stopDate(stop) { return effectiveDates().get(stop.id) || stop.date || ""; }
function dayNumber(stop) {
  const first = state.trip.date || stopDate(state.trip.stops[0] || {});
  const d = stopDate(stop);
  if (!first || !d) return null;
  return Math.round((parseISO(d) - parseISO(first)) / 86400000) + 1;
}
function tripDateRange() {
  const ds = state.trip.stops.map(stopDate).filter(Boolean).sort();
  if (!ds.length) return state.trip.date ? niceDate(state.trip.date, true) : "";
  return ds[0] === ds[ds.length - 1] ? niceDate(ds[0], true) : `${niceDate(ds[0])} – ${niceDate(ds[ds.length - 1], true)}`;
}
function stopSig(stop) { return `${stop.lat.toFixed(4)},${stop.lng.toFixed(4)}|${stopDate(stop)}|${state.trip.window}`; }
function stopIndex(id) { return state.trip.stops.findIndex((s) => s.id === id); }
function stopById(id) { return state.trip.stops.find((s) => s.id === id); }

function markDirty() {
  state.dirty = true;
  $("#dirty").textContent = "• unsaved changes";
  persistLocal();
}
function markClean() {
  state.dirty = false;
  $("#dirty").textContent = "";
  persistLocal();
}
function persistLocal() {
  try { localStorage.setItem(LS_KEY, JSON.stringify({ trip: state.trip, dirty: state.dirty })); } catch (e) { /* storage unavailable */ }
}

// ------------------------------------------------------------------ likelihood
/* To stay light on eBird, each stop samples DAYS_PER_YEAR days spread evenly
   across the window (date ± N) in each of the YEARS most recent years whose window
   has fully passed: 5 × 4 = 20 requests, cached for good once fetched. */
const DAYS_PER_YEAR = 5, YEARS = 4;
function sampleOffsets(n) {
  const out = new Set();
  for (let i = 0; i < DAYS_PER_YEAR; i++) out.add(Math.round(-n + (i * 2 * n) / (DAYS_PER_YEAR - 1)));
  return Array.from(out);
}
function sampleDays(dateStr, n) {
  const base = parseISO(dateStr);
  const today = parseISO(todayISO());
  const years = [];
  for (let y = today.getFullYear(); years.length < YEARS && y > today.getFullYear() - 12; y--) {
    const center = new Date(y, base.getMonth(), base.getDate());
    if (addDays(center, n) < today) years.push(y);
  }
  const offsets = sampleOffsets(n);
  const days = [];
  for (const y of years) {
    const center = new Date(y, base.getMonth(), base.getDate());
    for (const k of offsets) days.push(addDays(center, k));
  }
  return { days, years, perYear: offsets.length };
}

/* Stops load one at a time, so a whole trip never hits eBird in one burst. */
let stopChain = Promise.resolve();
function inLine(fn) {
  const run = stopChain.then(fn, fn);
  stopChain = run.catch(() => {});
  return run;
}

function haversineKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function findRegion(stop) {
  for (const dist of [25, 75, 200]) {
    const hs = await limiter(() => api(`/api/ebird/ref/hotspot/geo?lat=${stop.lat.toFixed(4)}&lng=${stop.lng.toFixed(4)}&dist=${dist}&fmt=json`));
    if (Array.isArray(hs) && hs.length) {
      hs.sort((a, b) => haversineKm(stop, a) - haversineKm(stop, b));
      const h = hs[0];
      const code = h.subnational2Code || h.subnational1Code || h.countryCode;
      let name = code;
      try {
        const info = await limiter(() => api(`/api/ebird/ref/region/info/${encodeURIComponent(code)}`));
        if (info && info.result) name = info.result;
      } catch (e) { /* keep code */ }
      return { code, name };
    }
  }
  throw new Error("No eBird hotspots within 200 km of this stop, so there's no data to go on.");
}

function loadStop(stop) {
  if (!stopDate(stop)) {
    // No date yet: ask for it, then carry on with this search.
    pendingFind.add(stop.id);
    askDate(true);
    return;
  }
  const sig = stopSig(stop);
  const prev = state.results.get(stop.id);
  if (prev && prev.sig === sig && prev.status !== "error") return;
  const res = { sig, status: "loading", done: 0, total: 0, data: null, error: null, note: "Waiting for the stop before it…" };
  state.results.set(stop.id, res);
  render();
  const stale = () => state.results.get(stop.id) !== res;

  inLine(async () => {
    if (stale()) return;
    res.note = "";
    render();
    try {
      if (!stop.region || stop.regionFor !== `${stop.lat.toFixed(4)},${stop.lng.toFixed(4)}`) {
        stop.region = await findRegion(stop);
        stop.regionFor = `${stop.lat.toFixed(4)},${stop.lng.toFixed(4)}`;
        persistLocal();
      }
      if (stale()) return;
      const date = stopDate(stop);
      const n = state.trip.window;
      const { days, years, perYear } = sampleDays(date, n);
      res.total = days.length;
      const counts = new Map();
      let withData = 0, authError = null, loaded = 0;
      let failedDays = [];

      const fetchDay = (d) => limiter(async () => {
        if (stale() || authError) return;
        try {
          const obs = await api(`/api/ebird/data/obs/${encodeURIComponent(stop.region.code)}/historic/${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}?cat=species&detail=simple`);
          if (Array.isArray(obs) && obs.length) {
            withData++;
            const seenToday = new Set();
            for (const o of obs) {
              if (!o.speciesCode || seenToday.has(o.speciesCode)) continue;
              seenToday.add(o.speciesCode);
              const c = counts.get(o.speciesCode) || { code: o.speciesCode, com: o.comName, sci: o.sciName, n: 0 };
              c.n++;
              counts.set(o.speciesCode, c);
            }
          }
          loaded++;
        } catch (e) {
          if (e.status === 401 || e.status === 400) authError = e;
          failedDays.push(d);
        } finally {
          res.done = Math.min(res.total, loaded + failedDays.length);
          render();
        }
      });

      await Promise.all(days.map(fetchDay));
      // eBird slows down keys that ask a lot; wait, then retry just the missing days.
      for (const pause of [8, 30]) {
        if (stale() || authError || !failedDays.length) break;
        const retry = failedDays;
        failedDays = [];
        res.note = `eBird is busy. Retrying ${retry.length} days in ${pause}s…`;
        res.done = loaded;
        render();
        await new Promise((ok) => setTimeout(ok, pause * 1000));
        res.note = "";
        if (stale()) return;
        await Promise.all(retry.map(fetchDay));
      }
      res.note = "";
      if (stale()) return;
      if (authError) throw authError;
      if (loaded < days.length * 0.5) {
        throw new Error(`eBird is limiting requests right now (it slows down a key that asks a lot). Loaded ${loaded} of ${days.length} days. Those are kept, so wait a few minutes and click Try again.`);
      }

      const species = [];
      for (const c of counts.values()) species.push({ ...c, p: withData ? c.n / withData : 0, recent: false });

      // If the visit is within 30 days of today, add what's been seen nearby lately.
      const diff = Math.round((parseISO(date) - parseISO(todayISO())) / 86400000);
      let recentUsed = false;
      if (diff >= -30 && diff <= 30) {
        try {
          const rec = await limiter(() => api(`/api/ebird/data/obs/geo/recent?lat=${stop.lat.toFixed(4)}&lng=${stop.lng.toFixed(4)}&dist=25&back=30&cat=species`));
          recentUsed = true;
          const byCode = new Map(species.map((s) => [s.code, s]));
          for (const o of rec || []) {
            const s = byCode.get(o.speciesCode);
            if (s) s.recent = true;
            else {
              const ns = { code: o.speciesCode, com: o.comName, sci: o.sciName, n: 0, p: 0, recent: true };
              species.push(ns);
              byCode.set(ns.code, ns);
            }
          }
        } catch (e) { /* recent sightings are a bonus */ }
      }
      if (stale()) return;
      res.data = { species, withData, totalDays: days.length, missing: failedDays.length, years, perYear, window: n, date, recentUsed, region: stop.region };
      res.status = "done";
      stop.result = { sig: res.sig, data: res.data }; // saved with the trip, so reopening needs no new requests
      markDirty();
    } catch (e) {
      if (stale()) return;
      res.status = "error";
      res.error = e.message || String(e);
    }
    render();
  });
}

/* eBird is only asked when you click "Find birds": nothing searches on its own. */
const pendingFind = new Set();
function needsSearch(stop) {
  const r = state.results.get(stop.id);
  if (r && r.status === "loading") return false;
  return !r || r.status !== "done" || r.sig !== stopSig(stop);
}
function findBirds(stops) {
  const todo = stops.filter(needsSearch);
  if (todo.some((s) => !stopDate(s))) {
    todo.forEach((s) => pendingFind.add(s.id));
    askDate(true);
    return;
  }
  todo.forEach((s) => { state.results.delete(s.id); loadStop(s); });
}

// ------------------------------------------------------------------ life lists and party
function toList(obj) {
  const sp = obj.species || [];
  return {
    id: obj.id, name: obj.name || "Life list", count: sp.length,
    species: sp,
    sci: new Set(sp.map((s) => binom(s.sci)).filter(Boolean)),
    com: new Set(sp.map((s) => normCom(s.com)).filter(Boolean)),
    filename: obj.filename || "", importedAt: obj.importedAt || "",
  };
}
function setLists(arr) {
  state.lists = (arr || []).filter((o) => o && o.id).map(toList);
  liferMemo.clear();
}
/** The life lists of the people on this trip. */
function partyLists() {
  const p = state.trip.party;
  return Array.isArray(p) ? state.lists.filter((l) => p.includes(l.id)) : state.lists;
}
/** The one person whose lifers count most, or null for "everyone". */
function priorityList() {
  const pr = state.trip.priority;
  return pr && pr !== "all" ? partyLists().find((l) => l.id === pr) || null : null;
}
function lifeOn() { return partyLists().length > 0; }
function lifeKey() {
  return state.lists.map((l) => l.id + ":" + l.name + ":" + l.count).join(",") + "|" + JSON.stringify(state.trip.party) + "|" + state.trip.priority;
}
function lacks(list, sp) { return !(list.sci.has(binom(sp.sci)) || list.com.has(normCom(sp.com))); }
/** Which people in the party would get this bird as a lifer. */
const liferMemo = new Map();
let liferMemoKey = "";
function liferFor(sp) {
  const k = lifeKey();
  if (k !== liferMemoKey) { liferMemo.clear(); liferMemoKey = k; }
  const key = sp.code + "|" + sp.sci;
  let who = liferMemo.get(key);
  if (!who) { who = partyLists().filter((l) => lacks(l, sp)); liferMemo.set(key, who); }
  return who;
}
/** Words for whose lifers the counts mean: "" for one person, " for Sam", " for anyone". */
function liferWho() {
  const pl = priorityList();
  if (pl) return partyLists().length > 1 ? ` for ${esc(pl.name)}` : "";
  return partyLists().length > 1 ? " for anyone" : "";
}
/** "Sam 12 · Alex 30" when more than one person is on the trip. */
function perPersonHTML(list) {
  const party = partyLists();
  if (party.length < 2) return "";
  return `<p class="per-person">${party.map((l) => `${esc(l.name)} <b>${list.filter((s) => lacks(l, s)).length}</b>`).join(" · ")}</p>`;
}
function liferTagHTML(sp) {
  const who = liferFor(sp);
  if (!who.length) return "";
  const multi = partyLists().length > 1;
  return `<span class="lifer-tag ${isLifer(sp) ? "" : "other"}">${multi ? "Lifer: " + who.map((l) => esc(l.name)).join(", ") : "Lifer"}</span>`;
}
function isDirectlyStarred(sp) { return (state.trip.stars || []).includes(sp.code); }
function familyOfCode(code) { return llTaxIndex()?.byCode.get(code)?.familyComName || ""; }
function isFamilyStarred(fam) { return !!(fam && (state.trip.starFamilies || []).includes(fam)); }
function isStarredByFamily(sp) {
  return !!(state.trip.starFamilies && state.trip.starFamilies.length && isFamilyStarred(familyOfCode(sp.code)));
}
function isStarred(sp) { return isDirectlyStarred(sp) || isStarredByFamily(sp); }
function toggleStar(code) {
  const st = new Set(state.trip.stars || []);
  if (st.has(code)) st.delete(code); else st.add(code);
  state.trip.stars = Array.from(st);
  hsVersion++;
  markDirty();
  render();
}
function toggleStarFamily(fam) {
  const st = new Set(state.trip.starFamilies || []);
  if (st.has(fam)) st.delete(fam); else st.add(fam);
  state.trip.starFamilies = Array.from(st);
  hsVersion++;
  markDirty();
  render();
}
/** A lifer for the prioritized person, or (for "everyone") for anyone in the party. */
function isLifer(sp) {
  if (!lifeOn()) return false;
  const pl = priorityList();
  return pl ? lacks(pl, sp) : liferFor(sp).length > 0;
}

// ------------------------------------------------------------------ map
const map = L.map("map", { zoomControl: true, worldCopyJump: true, doubleClickZoom: false }).setView([39.5, -98.35], 4);
/* Map styles. Street and Terrain are Esri's, which label places in English as well as the
   local language (Seoul, not just 서울특별시). Satellite is Esri imagery with English place
   labels. OpenStreetMap and OpenTopoMap have more trail detail but use local names only.
   The choice is remembered in this browser. */
const EBIRD_CREDIT = ' · bird data <a href="https://ebird.org">eBird</a>';
const OSM_CREDIT = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
const baseLayers = {
  Street: L.tileLayer(ESRI + "World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, maxNativeZoom: 18,
    attribution: "Tiles &copy; Esri &mdash; Source: Esri and its data partners, " + OSM_CREDIT + EBIRD_CREDIT,
  }),
  Satellite: L.layerGroup([
    L.tileLayer(ESRI + "World_Imagery/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19, maxNativeZoom: 18,
      attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics, and the GIS User Community" + EBIRD_CREDIT,
    }),
    L.tileLayer(ESRI + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, maxNativeZoom: 18 }),
  ]),
  Terrain: L.tileLayer(ESRI + "World_Topo_Map/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19, maxNativeZoom: 18,
    attribution: "Tiles &copy; Esri &mdash; Source: Esri and its data partners, " + OSM_CREDIT + EBIRD_CREDIT,
  }),
  OpenStreetMap: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: OSM_CREDIT + EBIRD_CREDIT,
  }),
  OpenTopoMap: L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
    maxZoom: 17, subdomains: "abc",
    attribution: OSM_CREDIT + ', SRTM · style &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)' + EBIRD_CREDIT,
  }),
};
function useLayerClass(name) {
  const el = map.getContainer();
  for (const n of Object.keys(baseLayers)) el.classList.toggle("layer-" + n.toLowerCase(), n === name);
}
const firstLayer = baseLayers[prefs.layer] ? prefs.layer : "Street";
baseLayers[firstLayer].addTo(map);
useLayerClass(firstLayer);
L.control.layers(baseLayers, null, { position: "topright" }).addTo(map);
map.on("baselayerchange", (e) => {
  prefs.layer = e.name;
  savePrefs();
  useLayerClass(e.name);
  if (e.name === "OpenTopoMap" && map.getZoom() > 17) map.setZoom(17);
});
const routeLine = L.polyline([], { color: "#3d5a3a", weight: 3, opacity: 0.6, dashArray: "6 6" }).addTo(map);
const markers = new Map(); // stopId -> marker
let dragging = false;

map.on("dblclick", (e) => {
  const div = document.createElement("div");
  div.className = "add-pop";
  div.innerHTML = `<div>${e.latlng.lat.toFixed(4)}, ${e.latlng.lng.toFixed(4)}</div><button class="primary small">＋ Add stop here</button>`;
  const pop = L.popup({ closeButton: false }).setLatLng(e.latlng).setContent(div).openOn(map);
  div.querySelector("button").addEventListener("click", () => {
    map.closePopup(pop);
    addStop(e.latlng.lat, e.latlng.lng);
  });
});

function pinHTML(stop, i) {
  const r = state.results.get(stop.id);
  let cls = "pin";
  if (stop.id === state.selected) cls += " sel";
  let badge = "";
  if (!r || (r.status === "done" && r.sig !== stopSig(stop))) cls += " waiting";
  if (r && r.status === "loading") cls += " loading";
  else if (r && r.status === "error") cls += " error";
  else if (r && r.status === "done") {
    const list = filteredForCounts(r.data.species);
    if (lifeOn()) {
      const n = list.filter(isLifer).length;
      if (n) badge = `<span class="badge">${n}</span>`;
    } else badge = `<span class="badge plain">${list.length}</span>`;
  }
  return `<div class="${cls}">${i + 1}${badge}</div>`;
}

function renderPins() {
  if (dragging) return;
  const ids = new Set(state.trip.stops.map((s) => s.id));
  for (const [id, m] of markers) if (!ids.has(id)) { m.remove(); markers.delete(id); }
  state.trip.stops.forEach((stop, i) => {
    const html = pinHTML(stop, i);
    let m = markers.get(stop.id);
    if (!m) {
      m = L.marker([stop.lat, stop.lng], { draggable: true, autoPan: true });
      m.on("click", () => selectStop(stop.id, true));
      m.on("dragstart", () => { dragging = true; });
      m.on("dragend", () => {
        dragging = false;
        const ll = m.getLatLng();
        const s = stopById(stop.id);
        if (!s) return;
        s.lat = ll.lat; s.lng = ll.lng;
        s.region = null;
        markDirty();
        nameFromMap(s);
        render();
      });
      m.addTo(map);
      markers.set(stop.id, m);
    }
    if (m._html !== html) {
      m.setIcon(L.divIcon({ className: "pin-wrap", html, iconSize: [30, 30], iconAnchor: [15, 15] }));
      m._html = html;
    }
    m.setLatLng([stop.lat, stop.lng]);
    const r = state.results.get(stop.id);
    let tip = `<b>${i + 1}. ${esc(stop.name)}</b>`;
    if (r && r.status === "done") {
      const list = filteredForCounts(r.data.species);
      tip += `<br>${list.length} species` + (lifeOn() ? ` · ${list.filter(isLifer).length} possible lifers${liferWho()}` : "");
    }
    if (m._tip !== tip) {
      m.unbindTooltip().bindTooltip(tip, { direction: "top", offset: [0, -14], className: "pin-tip" });
      m._tip = tip;
    }
  });
  routeLine.setLatLngs(state.trip.stops.map((s) => [s.lat, s.lng]));
}

function fitToStops() {
  const s = state.trip.stops;
  if (s.length === 1) map.setView([s[0].lat, s[0].lng], 10);
  else if (s.length > 1) map.fitBounds(L.latLngBounds(s.map((x) => [x.lat, x.lng])), { padding: [50, 50] });
}

// ------------------------------------------------------------------ stops
async function placeName(lat, lng) {
  try {
    const r = await api(`/api/reverse?lat=${lat.toFixed(5)}&lng=${lng.toFixed(5)}`);
    const a = (r && r.address) || {};
    const place = r.name || a.city || a.town || a.village || a.hamlet || a.suburb || a.county || a.state;
    const region = a.state || a.country;
    if (place) return region && region !== place ? `${place}, ${region}` : place;
  } catch (e) { /* fall through */ }
  return null;
}
async function nameFromMap(stop) {
  if (stop.nameEdited) return;
  const n = await placeName(stop.lat, stop.lng);
  if (n && !stop.nameEdited && stopById(stop.id)) {
    stop.name = n;
    persistLocal();
    renderStops();
    render();
  }
}

function addStop(lat, lng, name) {
  const stop = { id: uid(), name: name || `Stop ${state.trip.stops.length + 1}`, lat, lng, date: "", region: null, hotspots: 2, hsRadius: DEFAULT_RADIUS };
  if (name) stop.nameEdited = true;
  state.trip.stops.push(stop);
  markDirty();
  state.selected = stop.id;
  renderStops();
  if (!name) nameFromMap(stop);
  render();
}

function removeStop(id) {
  state.trip.stops = state.trip.stops.filter((s) => s.id !== id);
  state.results.delete(id);
  if (state.selected === id) state.selected = state.trip.stops[0]?.id || null;
  markDirty();
  renderStops();
  render();
}
function moveStop(id, dir) {
  const i = stopIndex(id), j = i + dir;
  const s = state.trip.stops;
  if (i < 0 || j < 0 || j >= s.length) return;
  [s[i], s[j]] = [s[j], s[i]];
  markDirty();
  renderStops();
  render();
}
function selectStop(id, showTab) {
  state.selected = id;
  if (showTab) setTab("stop");
  $$(".stop-row").forEach((el) => el.classList.toggle("sel", el.dataset.id === id));
  render();
}

function stopStatusHTML(stop) {
  const r = state.results.get(stop.id);
  const btn = (label) => `<button class="find-btn" data-find="${stop.id}">${label}</button>`;
  if (!r) return { meta: `${btn("🔍 Find birds")} <span class="muted">Not searched yet</span>`, cls: "" };
  if (r.status === "loading") {
    const w = r.total ? Math.round((r.done / r.total) * 100) : 4;
    return { meta: r.note || (r.total ? `Checking ${r.done} of ${r.total} sample days…` : "Finding the county…"), progress: r.note && !r.total ? null : w, cls: "" };
  }
  if (r.status === "error") return { meta: `${btn("Try again")} ${esc(r.error)}`, cls: "err" };
  const list = filteredForCounts(r.data.species);
  const where = r.data.region ? esc(r.data.region.name.split(",")[0]) + " · " : "";
  const lif = lifeOn() ? ` · <span class="lifers">${list.filter(isLifer).length} possible lifers${liferWho()}</span>` : "";
  if (r.sig !== stopSig(stop)) return { meta: `${btn("↻ Update")} <span class="stale-note">Changed since the last search</span><br>${where}${list.length} species${lif}`, cls: "" };
  return { meta: `${where}${list.length} species${lif}`, cls: "" };
}

function renderStops() {
  if (stopDrag) return; // redrawn when the drag ends
  const ol = $("#stops");
  if (!state.trip.stops.length) {
    ol.innerHTML = `<li class="empty">No stops yet. Search for a place, click the map, or <a class="import-link" data-import>import a whole route</a>.</li>`;
    return;
  }
  const dates = effectiveDates();
  ol.innerHTML = state.trip.stops.map((s, i) => {
    const d = dates.get(s.id) || "";
    const day = dayNumber(s);
    const how = s.date
      ? `<a class="auto-link" data-auto="${s.id}" title="Go back to the day after the previous stop">↺ auto</a>`
      : (i === 0 ? "trip start" : d ? "day after previous" : "");
    return `
    <li class="stop-row ${s.id === state.selected ? "sel" : ""}" data-id="${s.id}">
      <span class="num">${i + 1}</span>
      <div>
        <input class="stop-name" value="${esc(s.name)}" aria-label="Stop name">
        <div class="stop-sub">
          ${day ? `<span class="day">Day ${day}</span>` : ""}
          <input type="date" class="stop-date ${s.date ? "set" : "auto"}" value="${esc(d)}" title="Date at this stop. Later stops follow on from it.">
          <span class="fine" style="margin:0">${how}</span>
        </div>
        <div class="stop-meta"></div>
        <div class="progress" hidden><i></i></div>
      </div>
      <div class="stop-btns">
        <button class="icon" data-act="up" title="Move up">↑</button>
        <button class="icon" data-act="down" title="Move down">↓</button>
        <button class="icon" data-act="del" title="Remove stop">✕</button>
      </div>
    </li>`;
  }).join("");
  updateStopStatuses();
}

function updateStopStatuses() {
  for (const s of state.trip.stops) {
    const row = $(`.stop-row[data-id="${s.id}"]`);
    if (!row) continue;
    const st = stopStatusHTML(s);
    const meta = $(".stop-meta", row);
    meta.innerHTML = st.meta;
    meta.className = "stop-meta " + st.cls;
    const pr = $(".progress", row);
    pr.hidden = st.progress == null;
    if (st.progress != null) $("i", pr).style.width = st.progress + "%";
  }
}

/* Drag a stop card to move it: anywhere on the card except its fields, buttons and links.
   A press without moving is still a click (opens the stop). On a touch screen a finger on
   the card scrolls the list, so there you drag by the stop's number. */
let stopDrag = null, justDragged = false;
$("#stops").addEventListener("pointerdown", (e) => {
  const row = e.target.closest(".stop-row");
  if (!row || e.button !== 0 || state.trip.stops.length < 2) return;
  const onNum = !!e.target.closest(".num");
  if (e.pointerType === "touch" && !onNum) return;
  if (!onNum && e.target.closest("input, button, a, select, textarea, label")) return;
  e.preventDefault();
  row.setPointerCapture(e.pointerId);
  stopDrag = { row, startY: e.clientY, moved: false, scroll: 0, timer: null };
});
$("#stops").addEventListener("pointermove", (e) => {
  const d = stopDrag;
  if (!d) return;
  if (!d.moved && Math.abs(e.clientY - d.startY) < 5) return;
  if (!d.moved) { d.moved = true; d.row.classList.add("dragging"); document.body.classList.add("drag-stops"); }
  // Put the row before the first other row whose middle is below the pointer.
  const ol = $("#stops");
  const others = $$(".stop-row", ol).filter((r) => r !== d.row);
  const before = others.find((r) => { const b = r.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
  if (before) { if (d.row.nextElementSibling !== before) ol.insertBefore(d.row, before); }
  else if (ol.lastElementChild !== d.row) ol.appendChild(d.row);
  // Scroll the panel when dragging near its top or bottom edge.
  const pane = $("#tab-trip"), pb = pane.getBoundingClientRect();
  d.scroll = e.clientY < pb.top + 40 ? -12 : e.clientY > pb.bottom - 40 ? 12 : 0;
  if (d.scroll && !d.timer) d.timer = setInterval(() => { if (stopDrag && stopDrag.scroll) pane.scrollTop += stopDrag.scroll; }, 30);
});
function endStopDrag() {
  const d = stopDrag;
  if (!d) return;
  stopDrag = null;
  clearInterval(d.timer);
  document.body.classList.remove("drag-stops");
  d.row.classList.remove("dragging");
  if (!d.moved) return;
  justDragged = true;
  setTimeout(() => { justDragged = false; }, 0);
  const order = $$("#stops .stop-row").map((r) => r.dataset.id);
  const before = state.trip.stops.map((s) => s.id).join(",");
  state.trip.stops.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  if (state.trip.stops.map((s) => s.id).join(",") !== before) markDirty();
  renderStops();
  render();
}
$("#stops").addEventListener("pointerup", endStopDrag);
$("#stops").addEventListener("pointercancel", endStopDrag);

$("#stops").addEventListener("click", (e) => {
  if (justDragged) return;
  const row = e.target.closest(".stop-row");
  if (!row) return;
  const id = row.dataset.id;
  if (e.target.closest("[data-find], a")) return; // handled elsewhere; stay on this tab
  const auto = e.target.closest("[data-auto]");
  if (auto) {
    const st = stopById(auto.dataset.auto);
    if (st) { st.date = ""; markDirty(); renderStops(); render(); }
    return;
  }
  const act = e.target.closest("button")?.dataset.act;
  if (act === "up") return moveStop(id, -1);
  if (act === "down") return moveStop(id, 1);
  if (act === "del") return removeStop(id);
  if (e.target.matches("input")) { if (state.selected !== id) selectStop(id, false); return; }
  selectStop(id, true);
  const s = stopById(id);
  if (s) map.panTo([s.lat, s.lng]);
});
$("#stops").addEventListener("input", (e) => {
  const row = e.target.closest(".stop-row");
  const s = row && stopById(row.dataset.id);
  if (!s) return;
  if (e.target.classList.contains("stop-name")) {
    s.name = e.target.value;
    s.nameEdited = true;
    markDirty();
    render();
  }
});
$("#stops").addEventListener("change", (e) => {
  const row = e.target.closest(".stop-row");
  const s = row && stopById(row.dataset.id);
  if (!s || !e.target.classList.contains("stop-date")) return;
  const v = e.target.value || "";
  if (stopIndex(s.id) === 0 && !s.date) {
    // Changing the first stop's date moves the whole trip's start.
    if (v) { setTripDate(v, state.trip.window); renderStops(); }
    return;
  }
  s.date = v;
  markDirty();
  renderStops();
  render();
});

// ------------------------------------------------------------------ species lists
function tierOf(p) { return p >= 0.5 ? "t1" : p >= 0.15 ? "t2" : "t3"; }

/** What counts toward the headline numbers: the likelihood filter only. */
function filteredForCounts(species) {
  const min = state.filters.min;
  return species.filter((s) => s.p >= min || (min === 0 && s.recent));
}
function applyFilters(species) {
  const f = state.filters;
  let list = filteredForCounts(species);
  if (f.lifers) list = list.filter(isLifer);
  if (f.starred) list = list.filter(isStarred);
  if (f.q) {
    const q = f.q.toLowerCase();
    list = list.filter((s) => (s.com || "").toLowerCase().includes(q) || (s.sci || "").toLowerCase().includes(q));
  }
  list = list.slice();
  if (f.sort === "az") list.sort((a, b) => a.com.localeCompare(b.com));
  else list.sort((a, b) => b.p - a.p || (b.recent - a.recent) || a.com.localeCompare(b.com));
  return list;
}

function spRow(s, extra = "", titleText = "") {
  const lifer = isLifer(s);
  const direct = isDirectlyStarred(s);
  const byFam = !direct && isStarredByFamily(s);
  const on = direct || byFam;
  const tier = tierOf(s.p);
  const barTitle = titleText || (s.p ? `Reported on ${pct(s.p)} of sampled days` : "Not in the historic sample; seen nearby in the last 30 days");
  const starTip = direct
    ? "Remove from targets"
    : byFam
      ? `Target via starred family (${familyOfCode(s.code)}). Click to also star this species.`
      : "Star as a target";
  return `<li class="sp ${tier} ${lifer ? "lifer" : ""} ${on ? "starred" : ""}">
    <div>
      <button class="star-btn ${on ? "on" : ""} ${byFam ? "via-fam" : ""}" data-star="${esc(s.code)}" title="${esc(starTip)}" aria-pressed="${on}">${on ? "★" : "☆"}</button><a href="https://ebird.org/species/${encodeURIComponent(s.code)}" target="_blank" rel="noopener">${esc(s.com)}</a>${liferTagHTML(s)}${s.recent ? `<span class="tag" title="Reported within 25 km in the last 30 days">recent nearby</span>` : ""}
      <div class="sci">${esc(s.sci)}</div>${extra}
    </div>
    <div class="sp-bar" title="${esc(barTitle)}"><div class="bar"><i style="width:${Math.max(2, Math.round(s.p * 100))}%"></i></div><span class="pct">${s.p ? pct(s.p) : "—"}</span></div>
  </li>`;
}

function tiersHTML(list) {
  const t1 = list.filter((s) => s.p >= 0.5).length, t2 = list.filter((s) => s.p >= 0.15 && s.p < 0.5).length;
  return `<div class="tiers"><span class="t1">Likely (50%+): ${t1}</span><span class="t2">Possible (15–50%): ${t2}</span><span class="t3">Long shot: ${list.length - t1 - t2}</span></div>`;
}
function lifeNudge() {
  if (lifeOn()) return "";
  return state.lists.length
    ? `<div class="nudge">Nobody with a life list is ticked in this trip's birding party, so lifers aren't shown. Pick who's coming in the Party tab.</div>`
    : `<div class="nudge">Import your eBird life list to see which of these would be lifers. <a data-open-settings>Open Settings</a></div>`;
}

function renderStopTab() {
  const el = $("#tab-stop");
  const stop = stopById(state.selected);
  if (!stop) {
    el.innerHTML = `<div class="empty">Click a pin on the map, or a stop in the Itinerary tab, to see its birds.</div>`;
    return;
  }
  const i = stopIndex(stop.id);
  const r = state.results.get(stop.id);
  const n = state.trip.stops.length;
  const nav = `<div class="stop-nav">
      <button class="ghost small" data-nav="-1" ${i === 0 ? "disabled" : ""} title="Previous stop (← key)">‹ Prev</button>
      <span>Stop ${i + 1} of ${n}</span>
      <button class="ghost small" data-nav="1" ${i === n - 1 ? "disabled" : ""} title="Next stop (→ key)">Next ›</button>
    </div>`;
  let html = nav + `<div class="sum"><h2>${i + 1}. ${esc(stop.name)}</h2>
    <div class="where">${dayNumber(stop) ? `Day ${dayNumber(stop)} · ` : ""}${niceDate(stopDate(stop), true)}${r?.data?.region ? " · " + esc(r.data.region.name) : stop.region ? " · " + esc(stop.region.name) : ""}</div>`;
  if (!r) {
    const d = stopDate(stop);
    el.innerHTML = html + `</div><div class="find-box">
      <p>${d ? `Ready to look up birds for <b>${niceDate(d, true)}</b> (±${state.trip.window} days).` : `Set the trip's start date first.`} Check the date and window, then:</p>
      <button class="primary" data-find="${stop.id}">🔍 Find birds for this stop</button>
      <p class="fine">About 25 eBird requests (fewer if some days were looked up before).</p></div>`;
    return;
  }
  if (r.status === "loading") {
    const w = r && r.total ? Math.round((r.done / r.total) * 100) : 3;
    html += `</div><div class="loading-box">${r && r.note ? esc(r.note) + "<br>" : ""}${r && r.total ? `Checking ${r.total} sample days on eBird… ${r.done}/${r.total}` : r && r.note ? "" : "Finding the nearest eBird county…"}<div class="progress"><i style="width:${w}%"></i></div></div>`;
    el.innerHTML = html;
    return;
  }
  if (r.status === "error") {
    html += `</div><div class="nudge" style="background:#f7e1da;border-color:#e3b3a4">${esc(r.error)} ${/key|settings/i.test(r.error) ? `<a data-open-settings>Open Settings</a> · ` : ""}<a data-retry="${stop.id}">Try again</a></div>`;
    el.innerHTML = html;
    return;
  }
  const d = r.data;
  if (r.sig !== stopSig(stop)) {
    html += `<div class="nudge stale-box">These results are for <b>${niceDate(d.date, true)}</b>, ±${d.window} days${stop.region && d.region && stop.region.code !== d.region.code ? ` in ${esc(d.region.name.split(",")[0])}` : ""}. The stop has changed since. <button class="primary small" data-find="${stop.id}">↻ Update</button></div>`;
  }
  const counted = filteredForCounts(d.species);
  const lifers = counted.filter(isLifer).length;
  html += lifeOn()
    ? `<p class="big"><b>${lifers}</b>possible lifer${lifers === 1 ? "" : "s"}${liferWho()} here</p>` + perPersonHTML(counted)
    : `<p class="big plain"><b>${counted.length}</b>species possible here</p>`;
  html += `<p class="method">${counted.length} species reported in ${esc(d.region.name.split(",")[0])} on sample days within ±${d.window} of ${niceDate(d.date)}, ${d.years[d.years.length - 1]}–${d.years[0]} (${d.perYear} days spread across the window in each year; ${d.withData} of ${d.totalDays} sample days had checklists${d.missing ? `; ${d.missing} days couldn't be fetched from eBird, so <a data-retry="${stop.id}">try again</a> later to fill them in` : ""})${d.recentUsed ? ", plus sightings within 25 km in the last 30 days" : ""}.</p>`;
  html += tiersHTML(counted) + `</div>` + lifeNudge() + hotspotBoxHTML(stop, d);
  const list = applyFilters(d.species);
  html += list.length
    ? `<ul class="splist">${list.map((s) => spRow(s, "", s.p ? `Reported on ${s.n} of ${d.withData} days` : "")).join("")}</ul>`
    : `<div class="empty">No birds match these filters.</div>`;
  el.innerHTML = html;
}

function wholeTrip() {
  const agg = new Map();
  let loaded = 0;
  state.trip.stops.forEach((stop, i) => {
    const r = state.results.get(stop.id);
    if (!r || r.status !== "done") return;
    loaded++;
    for (const s of filteredForCounts(r.data.species)) {
      let a = agg.get(s.code);
      if (!a) agg.set(s.code, (a = { code: s.code, com: s.com, sci: s.sci, p: 0, recent: false, at: [] }));
      a.at.push({ i, id: stop.id, p: s.p });
      if (s.p > a.p) a.p = s.p;
      a.recent = a.recent || s.recent;
    }
  });
  return { species: Array.from(agg.values()), loaded };
}

function renderWholeTab() {
  const el = $("#tab-whole");
  const n = state.trip.stops.length;
  if (!n) {
    el.innerHTML = `<div class="empty">Add some stops and the combined list for the whole trip will appear here.</div>`;
    return;
  }
  const { species, loaded } = wholeTrip();
  const lifers = species.filter(isLifer).length;
  let html = `<div class="sum"><h2>${esc(state.trip.name || "This trip")}</h2>
    <div class="where">${n} stop${n === 1 ? "" : "s"} · ${tripDateRange() ? tripDateRange() + ` · ±${state.trip.window} days` : `no date yet (<a data-ask-date>set it</a>)`}</div>`;
  const starredN = species.filter(isStarred).length;
  html += `<p class="big plain"><b>${species.length}</b>species possible${lifeOn() ? ` · <span style="color:var(--gold)"><b style="font-size:inherit">${lifers}</b> lifer${lifers === 1 ? "" : "s"}${liferWho()}</span>` : ""}${starredN ? ` · <span class="starred-count">★ ${starredN} starred</span>` : ""}</p>` + (lifeOn() ? perPersonHTML(species) : "");
  const unsearched = state.trip.stops.filter(needsSearch).length;
  if (unsearched) html += `<div class="nudge">${unsearched} of ${n} stop${n === 1 ? "" : "s"} ${unsearched === 1 ? "hasn't" : "haven't"} been searched${loaded ? " or changed since" : ""}. <button class="primary small" data-find-all>🔍 Find birds for ${unsearched === 1 ? "it" : "them"}</button></div>`;
  else if (loaded < n) html += `<p class="method">Still loading ${n - loaded} of ${n} stops…</p>`;
  else html += `<p class="method">Each bird shows its best chance at any one stop. Numbered chips show where it's been reported; gold is the best stop. Click a chip to open that stop.</p>`;
  html += tiersHTML(species) + `</div>` + lifeNudge();
  const list = applyFilters(species);
  html += list.length
    ? `<ul class="splist">${list.map((s) => {
        const best = s.at.reduce((a, b) => (b.p > a.p ? b : a));
        const chips = s.at.sort((a, b) => a.i - b.i).map((x) => `<button class="chip ${x === best ? "best" : ""}" data-stop="${x.id}" title="${esc(state.trip.stops[x.i]?.name)}: ${x.p ? pct(x.p) : "recent"}">${x.i + 1}</button>`).join("");
        return spRow(s, `<div class="at">${chips} ${s.at.length} of ${n} stop${n === 1 ? "" : "s"}</div>`, `Best stop: ${state.trip.stops[best.i]?.name}`);
      }).join("")}</ul>`
    : `<div class="empty">${loaded ? "No birds match these filters." : "Loading…"}</div>`;
  el.innerHTML = html;
}

/* The birding party (Party tab) and the "lifers for" picker (filter bar). */
let partyKey = "";
function renderParty() {
  const key = lifeKey();
  if (key === partyKey) return;
  partyKey = key;
  const box = $("#party");
  const party = partyLists();
  const pl = priorityList();
  const whoOpts = `<option value="all" ${pl ? "" : "selected"}>Everyone</option>` +
    party.map((l) => `<option value="${esc(l.id)}" ${pl && pl.id === l.id ? "selected" : ""}>${esc(l.name)}</option>`).join("");
  if (!state.lists.length) {
    box.innerHTML = `<h2 class="party-h">Birding party</h2>
      <div class="empty">No life lists yet. <a data-open-settings>Import them in Settings</a>, one for each person you bird with, then pick who's on this trip here.</div>`;
  } else {
    box.innerHTML = `<h2 class="party-h">Birding party</h2>
      <p class="fine">Tick who's on this trip. Star (☆) one person to put their lifers first, or leave everyone unstarred to plan for the whole party. Saved with the trip.</p>
      <ul class="party-list">${state.lists.map((l) => {
        const on = party.includes(l);
        const star = pl && pl.id === l.id;
        return `<li class="${on ? "on" : ""} ${star ? "prio" : ""}">
          <label class="party-who"><input type="checkbox" data-party="${esc(l.id)}" ${on ? "checked" : ""}> <b>${esc(l.name)}</b></label>
          <span class="fine">${l.count} species</span>
          <button type="button" class="star-btn ${star ? "on" : ""}" data-prio="${esc(l.id)}" ${on ? "" : "disabled"}
            title="${!on ? "Add them to the party first" : star ? "Stop prioritizing (plan for everyone)" : `Prioritize ${esc(l.name)}'s lifers`}" aria-pressed="${star}">${star ? "★" : "☆"}</button>
        </li>`;
      }).join("")}</ul>
      <p class="party-mode">${!party.length ? "Nobody is ticked, so lifers aren't shown."
        : pl ? `<b>★ ${esc(pl.name)}</b> is prioritized: their lifers count most, and lifers for the others only break ties.`
        : party.length > 1 ? "<b>Planning for everyone:</b> a bird counts as a lifer if it's new for anyone, and birds new for more of the party rank higher."
        : `Planning for <b>${esc(party[0].name)}</b>.`}</p>
      <p class="life-status"><a data-open-settings>Add or manage life lists</a></p>`;
  }
  const f = $("#fWho");
  f.innerHTML = whoOpts;
  f.hidden = party.length < 2;
}
function setParty(ids) {
  // Everyone ticked is stored as "everyone" so new lists join the trip automatically.
  state.trip.party = ids.length === state.lists.length ? null : ids;
  if (state.trip.priority !== "all" && !ids.includes(state.trip.priority)) state.trip.priority = "all";
  hsVersion++;
  markDirty();
  render();
}
function setPriority(v) {
  state.trip.priority = v || "all";
  hsVersion++;
  markDirty();
  render();
}
document.addEventListener("change", (e) => {
  if (e.target.matches("[data-party]")) setParty($$("[data-party]").filter((c) => c.checked).map((c) => c.dataset.party));
  if (e.target.matches("#fWho")) setPriority(e.target.value);
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-prio]");
  if (b && !b.disabled) setPriority(state.trip.priority === b.dataset.prio ? "all" : b.dataset.prio);
});

// ------------------------------------------------------------------ lifelist tab
const EYE_OPEN = `<svg class="ll-eye-ico" viewBox="0 0 20 20" aria-hidden="true"><path d="M1.5 10s3.2-5.5 8.5-5.5S18.5 10 18.5 10s-3.2 5.5-8.5 5.5S1.5 10 1.5 10Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><circle cx="10" cy="10" r="2.6" fill="currentColor"/></svg>`;
const EYE_CLOSED = `<svg class="ll-eye-ico" viewBox="0 0 20 20" aria-hidden="true"><path d="M2 8.5c2 3.2 4.8 4.8 8 4.8s6-1.6 8-4.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M4.5 11.4 3 13.8M8 13l-.7 2.6M12 13l.7 2.6M15.5 11.4 17 13.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
const ll = { selected: null, q: "", showSeen: true, showNotSeen: false, famSeen: new Map(), famNotSeen: new Map(), starredOnly: false, open: new Set(), shellKey: "", bodyKey: "" };
const hmReg = { code: "", name: "", prevTab: "trip", lifersOnly: true, starredOnly: false, minDays: 1, q: "", shellKey: "", bodyKey: "" };
const hmRegFreq = new Map(); // regionCode -> {status, done, total, withData, failed, counts, note, error, version}
let llTaxCache = null;

function llTaxIndex() {
  if (!ck.all) return null;
  if (llTaxCache) return llTaxCache;
  const sorted = ck.all.slice().sort((a, b) => (a.taxonOrder || 0) - (b.taxonOrder || 0));
  const famMap = new Map();
  const byCode = new Map();
  const bySci = new Map();
  const byCom = new Map();
  for (const t of sorted) {
    const fam = t.familyComName || "Other";
    let f = famMap.get(fam);
    if (!f) { f = { name: fam, total: 0, species: [] }; famMap.set(fam, f); }
    f.total++;
    f.species.push(t);
    if (t.speciesCode) byCode.set(t.speciesCode, t);
    const sKey = binom(t.sciName);
    if (sKey && !bySci.has(sKey)) bySci.set(sKey, t);
    const cKey = normCom(t.comName);
    if (cKey && !byCom.has(cKey)) byCom.set(cKey, t);
  }
  llTaxCache = { families: Array.from(famMap.values()), byCode, bySci, byCom };
  return llTaxCache;
}

function llSelectedLists() {
  const party = partyLists();
  if (party.length <= 1 || ll.selected === null) return party;
  return party.filter((l) => ll.selected.has(l.id));
}

function llMerged(selected, idx) {
  const seen = new Map();
  const seenByCode = new Map();
  for (const l of selected) {
    for (const s of l.species || []) {
      const t = idx.bySci.get(binom(s.sci)) || idx.byCom.get(normCom(s.com)) || null;
      const key = t ? t.speciesCode : (binom(s.sci) || normCom(s.com));
      if (!key) continue;
      let item = seen.get(key);
      if (!item) {
        item = {
          code: t ? t.speciesCode : "",
          com: t ? t.comName : (s.com || s.sci),
          sci: t ? t.sciName : (s.sci || ""),
          order: t ? (t.taxonOrder ?? 1e9) : 1e9,
          fam: t ? (t.familyComName || "Other") : null,
          who: [l.name],
        };
        seen.set(key, item);
        if (t && t.speciesCode) seenByCode.set(t.speciesCode, item);
      } else if (!item.who.includes(l.name)) {
        item.who.push(l.name);
      }
    }
  }
  const byFam = new Map();
  const unmatched = [];
  for (const item of seen.values()) {
    if (item.fam) {
      let arr = byFam.get(item.fam);
      if (!arr) { arr = []; byFam.set(item.fam, arr); }
      arr.push(item);
    } else {
      unmatched.push(item);
    }
  }
  for (const arr of byFam.values()) arr.sort((a, b) => a.order - b.order || a.com.localeCompare(b.com));
  unmatched.sort((a, b) => a.com.localeCompare(b.com));
  return { total: seen.size, seenByCode, byFam, unmatched };
}

function renderLifelist() {
  const box = $("#lifelist");
  const party = partyLists();
  const selected = llSelectedLists();
  const selIds = selected.map((l) => l.id).join(",");
  const taxState = ck.all ? "ok:" + ck.all.length : ck.allLoading ? "loading" : "err:" + (ck.allError || "");
  const shellKey = lifeKey() + "|" + selIds + "|" + taxState;
  if (shellKey !== ll.shellKey) {
    ll.shellKey = shellKey;
    ll.bodyKey = "";
    if (!state.lists.length) {
      box.innerHTML = `<h2 class="party-h">Life list</h2>
        <div class="empty">No life lists yet. <a data-open-settings>Import them in Settings</a> to browse your life list by bird family.</div>`;
      return;
    }
    if (!party.length) {
      box.innerHTML = `<h2 class="party-h">Life list</h2>
        <div class="empty">Nobody with a life list is ticked in this trip's birding party. Pick who's coming in the Party tab.</div>`;
      return;
    }
    let html = `<h2 class="party-h">Life list</h2>`;
    if (party.length > 1) {
      html += `<div class="ll-who" role="group" aria-label="Include life lists">${party.map((l) => {
        const on = selected.includes(l);
        return `<label class="ll-pick ${on ? "on" : ""}"><input type="checkbox" data-ll-who="${esc(l.id)}" ${on ? "checked" : ""}><b>${esc(l.name)}</b> <span class="fine">(${l.count})</span></label>`;
      }).join("")}</div>`;
    }
    if (!ck.all) {
      if (ck.allLoading) {
        html += `<div class="loading-box">Loading eBird's bird families…</div>`;
      } else if (ck.allError) {
        html += `<div class="nudge" style="background:#f7e1da;border-color:#e3b3a4">Couldn't load bird families from eBird (${esc(ck.allError)}). ${/key|settings/i.test(ck.allError) ? `<a data-open-settings>Open Settings</a> · ` : ""}<a data-ll-tax-retry>Try again</a></div>`;
      } else {
        setTimeout(() => loadAllTaxonomy());
        html += `<div class="loading-box">Loading eBird's bird families…</div>`;
      }
      box.innerHTML = html;
      return;
    }
    html += `<div id="llSummary"></div>
      <div class="ll-bar">
        <input id="llSearch" type="search" placeholder="Find a bird or family…" value="${esc(ll.q)}" aria-label="Find a bird or family">
        <button type="button" class="ghost small" id="llToggleAll">Expand all</button>
      </div>
      <div class="ll-filters">
        <button type="button" id="llShowSeen" class="ll-eye-btn ${ll.showSeen ? "on" : ""}" aria-pressed="${ll.showSeen}" title="Toggle seen species across all families">${EYE_OPEN} Seen</button>
        <button type="button" id="llShowNotSeen" class="ll-eye-btn ${ll.showNotSeen ? "on" : ""}" aria-pressed="${ll.showNotSeen}" title="Toggle unseen species across all families">${EYE_CLOSED} Unseen</button>
        <label class="toggle starred-toggle"><input type="checkbox" id="llStarred" ${ll.starredOnly ? "checked" : ""}> ★ Starred only</label>
      </div>
      <div id="llFams" class="ll-fams"></div>`;
    box.innerHTML = html;
  }
  if (ck.all && party.length) renderLifelistBody(selected);
}

function llRowHTML(b, multi, notSeen = false) {
  const direct = b.code && isDirectlyStarred(b);
  const byFam = b.code && !direct && isStarredByFamily(b);
  const on = direct || byFam;
  const starTip = direct
    ? "Remove from targets"
    : byFam
      ? `Target via starred family (${familyOfCode(b.code)}). Click to also star this species.`
      : "Star as a target";
  const starBtn = b.code
    ? `<button type="button" class="star-btn ${on ? "on" : ""} ${byFam ? "via-fam" : ""}" data-star="${esc(b.code)}" title="${esc(starTip)}" aria-pressed="${on}">${on ? "★" : "☆"}</button>`
    : "";
  const linkCode = b.linkCode || b.code;
  const link = linkCode
    ? `<a href="https://ebird.org/species/${encodeURIComponent(linkCode)}" target="_blank" rel="noopener">${esc(b.com)}</a>`
    : `<b>${esc(b.com)}</b>`;
  return `<li class="${notSeen ? "ll-not-seen" : ""} ${on ? "starred" : ""}">
    <div class="ll-sp-main">${starBtn}<div>${link}<div class="sci">${esc(b.sci)}</div></div></div>
    ${!notSeen && multi ? `<span class="ll-owners">${esc(b.who.join(", "))}</span>` : ""}
  </li>`;
}

function renderLifelistBody(selected) {
  const famsEl = $("#llFams");
  const sumEl = $("#llSummary");
  if (!famsEl || !sumEl) return;
  const openKey = Array.from(ll.open).sort().join("|");
  const famSeenKey = Array.from(ll.famSeen.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => k + "=" + (v ? 1 : 0)).join("|");
  const famNotSeenKey = Array.from(ll.famNotSeen.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => k + "=" + (v ? 1 : 0)).join("|");
  const filterKey = `${ll.showSeen ? 1 : 0}${ll.showNotSeen ? 1 : 0}${ll.starredOnly ? 1 : 0}:${famSeenKey}:${famNotSeenKey}`;
  const starsKey = JSON.stringify([state.trip.stars, state.trip.starFamilies]);
  const bodyKey = selected.map((l) => l.id + ":" + l.count).join(",") + "|" + ll.q + "|" + openKey + "|" + filterKey + "|" + starsKey;
  if (bodyKey === ll.bodyKey) return;
  ll.bodyKey = bodyKey;
  const gSeen = $("#llShowSeen"), gUnseen = $("#llShowNotSeen");
  if (gSeen) { gSeen.classList.toggle("on", ll.showSeen); gSeen.setAttribute("aria-pressed", String(ll.showSeen)); }
  if (gUnseen) { gUnseen.classList.toggle("on", ll.showNotSeen); gUnseen.setAttribute("aria-pressed", String(ll.showNotSeen)); }
  if (!selected.length) {
    sumEl.innerHTML = "";
    famsEl.innerHTML = `<div class="empty">Tick at least one person above to view their life list.</div>`;
    return;
  }
  const idx = llTaxIndex();
  const merged = llMerged(selected, idx);
  const multi = selected.length > 1;
  const seenFams = idx.families.filter((f) => (merged.byFam.get(f.name) || []).length > 0).length;
  const starFamN = (state.trip.starFamilies || []).length;
  const starSpN = (state.trip.stars || []).length;
  const starNote = [
    starFamN ? `${starFamN} famil${starFamN === 1 ? "y" : "ies"}` : "",
    starSpN ? `${starSpN} species` : "",
  ].filter(Boolean).join(", ");
  sumEl.innerHTML = `<p class="big plain"><b>${merged.total}</b>species <span class="ll-fam-tot">in ${seenFams} of ${idx.families.length} families${starNote ? ` · <span class="ll-star-note">★ ${starNote} targeted</span>` : ""}</span></p>`;
  const q = ll.q.toLowerCase();
  const directStars = new Set(state.trip.stars || []);
  const matchedStarCodes = new Set();
  const tripSpByCode = new Map();
  if (ll.starredOnly && directStars.size) {
    for (const sp of ckSpecies()) tripSpByCode.set(sp.code, sp);
  }
  // Also map any starred code from an older taxonomy version to its current taxonomy entry.
  const aliasStarCode = new Map(); // current speciesCode -> original starred code
  if (directStars.size) {
    for (const code of directStars) {
      if (idx.byCode.has(code)) continue;
      const sp = tripSpByCode.get(code) || ckSpecies().find((s) => s.code === code);
      if (!sp) continue;
      const t = idx.bySci.get(binom(sp.sci)) || idx.byCom.get(normCom(sp.com));
      if (t && t.speciesCode) aliasStarCode.set(t.speciesCode, code);
    }
  }
  const expandableFams = [];
  let html = "";
  for (const f of idx.families) {
    const birds = merged.byFam.get(f.name) || [];
    const seenCount = birds.length;
    const notSeenCount = f.total - seenCount;
    const famStar = isFamilyStarred(f.name);
    const showFamSeen = ll.famSeen.has(f.name) ? ll.famSeen.get(f.name) : ll.showSeen;
    const showFamNotSeen = ll.famNotSeen.has(f.name) ? ll.famNotSeen.get(f.name) : ll.showNotSeen;
    const famMatch = q ? f.name.toLowerCase().includes(q) : false;
    let items = null;
    let hasDirectStar = false;
    if (ll.starredOnly || q || ll.open.has(f.name)) {
      items = [];
      for (const t of f.species) {
        const origStar = directStars.has(t.speciesCode) ? t.speciesCode : (aliasStarCode.get(t.speciesCode) || "");
        const isDirect = !!origStar;
        if (isDirect) matchedStarCodes.add(origStar);
        const seenItem = merged.seenByCode.get(t.speciesCode);
        const isSeen = !!seenItem;
        if (ll.starredOnly) {
          if (!isDirect && !famStar) continue;
          if (!isDirect) {
            if (isSeen && !showFamSeen) continue;
            if (!isSeen && !showFamNotSeen) continue;
          }
        } else {
          if (isSeen && !showFamSeen) continue;
          if (!isSeen && !showFamNotSeen) continue;
        }
        if (q && !famMatch && !(t.comName || "").toLowerCase().includes(q) && !(t.sciName || "").toLowerCase().includes(q)) continue;
        if (isDirect) hasDirectStar = true;
        items.push({
          code: origStar || t.speciesCode,
          linkCode: t.speciesCode,
          com: t.comName,
          sci: t.sciName,
          who: seenItem ? seenItem.who : [],
          notSeen: !isSeen,
        });
      }
      if (ll.starredOnly && !famStar && !items.length) continue;
      if (q && !famMatch && !items.length) continue;
    }
    if (seenCount > 0 || (ll.starredOnly && hasDirectStar)) expandableFams.push(f.name);
    const open = (q && items && items.length > 0) || (ll.starredOnly && hasDirectStar) || ll.open.has(f.name);
    let inner = "";
    if (open) {
      if (items && items.length) {
        inner += `<ul class="ll-list">${items.map((b) => llRowHTML(b, multi, b.notSeen)).join("")}</ul>`;
      } else if (!ll.starredOnly) {
        inner += `<div class="ll-fam-empty fine">${!showFamSeen && !showFamNotSeen ? "Toggle the eye icons above to show species." : seenCount === 0 ? "No seen species yet — click the closed-eye icon above to show unseen." : "No species shown with current toggles."}</div>`;
      }
    }
    const famEyes = open && !ll.starredOnly
      ? `<button type="button" class="ll-eye-btn icon-only ${showFamSeen ? "on" : ""}" data-ll-fam-seen="${esc(f.name)}" aria-pressed="${showFamSeen}" ${seenCount ? "" : `aria-disabled="true"`} title="${showFamSeen ? "Hide" : "Show"} seen (${seenCount})">${EYE_OPEN}</button>` +
        `<button type="button" class="ll-eye-btn icon-only ${showFamNotSeen ? "on" : ""}" data-ll-fam-notseen="${esc(f.name)}" aria-pressed="${showFamNotSeen}" ${notSeenCount ? "" : `aria-disabled="true"`} title="${showFamNotSeen ? "Hide" : "Show"} unseen (${notSeenCount})">${EYE_CLOSED}</button>`
      : "";
    html += `<details class="ll-fam ${seenCount ? "" : "zero"} ${famStar ? "starred" : ""}" data-ll-fam="${esc(f.name)}" ${open ? "open" : ""}>
      <summary class="ll-fam-h">
        <span class="ll-fam-name">${esc(f.name)}</span>
        <span class="ll-fam-right">
          ${famEyes}
          <span class="ll-fam-cnt">${seenCount} / ${f.total}</span>
          <button type="button" class="star-btn ${famStar ? "on" : ""}" data-star-fam="${esc(f.name)}" title="${famStar ? "Remove family from targets" : "Star family to prioritize as targets"}" aria-pressed="${famStar}">${famStar ? "★" : "☆"}</button>
        </span>
      </summary>
      ${inner}
    </details>`;
  }
  if (ll.starredOnly && directStars.size > matchedStarCodes.size) {
    const leftover = [];
    for (const code of directStars) {
      if (matchedStarCodes.has(code) || idx.byCode.has(code)) continue;
      const sp = tripSpByCode.get(code);
      const com = sp ? sp.com : code;
      const sci = sp ? sp.sci : "";
      if (q && !com.toLowerCase().includes(q) && !sci.toLowerCase().includes(q)) continue;
      leftover.push({ code, com, sci, who: [], notSeen: false });
    }
    if (leftover.length) {
      html += `<details class="ll-fam" data-ll-fam="__starred_other__" open>
        <summary class="ll-fam-h"><span class="ll-fam-name">Other starred species</span><span class="ll-fam-cnt">${leftover.length}</span></summary>
        <ul class="ll-list">${leftover.map((b) => llRowHTML(b, false, false)).join("")}</ul>
      </details>`;
    }
  }
  if (merged.unmatched.length && ll.showSeen && !ll.starredOnly) {
    const show = q ? merged.unmatched.filter((b) => "other unmatched".includes(q) || (b.com || "").toLowerCase().includes(q) || (b.sci || "").toLowerCase().includes(q)) : merged.unmatched;
    if (show.length) {
      expandableFams.push("__unmatched__");
      const open = q ? true : ll.open.has("__unmatched__");
      html += `<details class="ll-fam" data-ll-fam="__unmatched__" ${open ? "open" : ""}>
        <summary class="ll-fam-h"><span class="ll-fam-name">Other / Unmatched</span><span class="ll-fam-cnt">${merged.unmatched.length}</span></summary>
        ${open ? `<ul class="ll-list">${show.map((b) => llRowHTML(b, multi, false)).join("")}</ul>` : ""}
      </details>`;
    }
  }
  famsEl.innerHTML = html || `<div class="empty">${ll.starredOnly ? "No starred species or families yet. Click ☆ next to any family or bird to star it." : `No birds or families match “${esc(ll.q)}”.`}</div>`;
  const btn = $("#llToggleAll");
  if (btn) {
    const allOpen = expandableFams.length > 0 && expandableFams.every((n) => ll.open.has(n));
    btn.textContent = allOpen ? "Collapse all" : "Expand all";
    btn.dataset.allOpen = allOpen ? "1" : "0";
    btn.disabled = !expandableFams.length || !!q;
  }
}

$("#lifelist").addEventListener("change", (e) => {
  if (e.target.matches("[data-ll-who]")) {
    const party = partyLists();
    const checked = $$("[data-ll-who]", $("#lifelist")).filter((c) => c.checked).map((c) => c.dataset.llWho);
    ll.selected = checked.length === party.length ? null : new Set(checked);
    render();
  } else if (e.target.id === "llStarred") {
    ll.starredOnly = e.target.checked;
    renderLifelistBody(llSelectedLists());
  }
});
$("#lifelist").addEventListener("input", (e) => {
  if (e.target.id === "llSearch") {
    ll.q = e.target.value.trim();
    renderLifelistBody(llSelectedLists());
  }
});
$("#lifelist").addEventListener("click", (e) => {
  if (e.target.closest("#llShowSeen")) {
    ll.showSeen = !ll.showSeen;
    ll.famSeen.clear();
    renderLifelistBody(llSelectedLists());
    return;
  }
  if (e.target.closest("#llShowNotSeen")) {
    ll.showNotSeen = !ll.showNotSeen;
    ll.famNotSeen.clear();
    renderLifelistBody(llSelectedLists());
    return;
  }
  const famSeenBtn = e.target.closest("[data-ll-fam-seen]");
  if (famSeenBtn) {
    e.preventDefault();
    e.stopPropagation();
    if (famSeenBtn.getAttribute("aria-disabled") === "true") return;
    const fam = famSeenBtn.dataset.llFamSeen;
    const cur = ll.famSeen.has(fam) ? ll.famSeen.get(fam) : ll.showSeen;
    ll.famSeen.set(fam, !cur);
    renderLifelistBody(llSelectedLists());
    return;
  }
  const famNotSeenBtn = e.target.closest("[data-ll-fam-notseen]");
  if (famNotSeenBtn) {
    e.preventDefault();
    e.stopPropagation();
    if (famNotSeenBtn.getAttribute("aria-disabled") === "true") return;
    const fam = famNotSeenBtn.dataset.llFamNotseen;
    const cur = ll.famNotSeen.has(fam) ? ll.famNotSeen.get(fam) : ll.showNotSeen;
    ll.famNotSeen.set(fam, !cur);
    renderLifelistBody(llSelectedLists());
    return;
  }
  const starFam = e.target.closest("[data-star-fam]");
  if (starFam) {
    e.preventDefault();
    e.stopPropagation();
    toggleStarFamily(starFam.dataset.starFam);
    return;
  }
  if (e.target.closest("[data-ll-tax-retry]")) {
    e.preventDefault();
    ck.allError = "";
    loadAllTaxonomy();
    return;
  }
  if (e.target.id === "llToggleAll") {
    const idx = llTaxIndex();
    if (!idx) return;
    if (e.target.dataset.allOpen === "1") {
      ll.open.clear();
    } else {
      const merged = llMerged(llSelectedLists(), idx);
      for (const f of idx.families) if ((merged.byFam.get(f.name) || []).length) ll.open.add(f.name);
      if (merged.unmatched.length) ll.open.add("__unmatched__");
    }
    renderLifelistBody(llSelectedLists());
  }
});
$("#lifelist").addEventListener("toggle", (e) => {
  const d = e.target;
  if (!d.matches("details[data-ll-fam]") || ll.q) return;
  const fam = d.dataset.llFam;
  const wasOpen = ll.open.has(fam);
  if (d.open === wasOpen) return;
  if (d.open) ll.open.add(fam); else ll.open.delete(fam);
  renderLifelistBody(llSelectedLists());
}, true);

// ------------------------------------------------------------------ render loop
let rafPending = false;
const lastKeys = { stop: "", whole: "" };
function render() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    renderPins();
    renderHotspotLayer();
    updateStopStatuses();
    renderFindAll();
    const common = JSON.stringify([state.filters, lifeKey(), prefs, state.trip.name, state.trip.date, state.trip.window, state.trip.stops.map((s) => [s.id, s.name, stopDate(s)]), state.trip.stars, state.trip.starFamilies, hsVersion]);
    if (state.tab === "stop") {
      const r = state.results.get(state.selected);
      const selStop = stopById(state.selected);
      const key = common + "|" + state.selected + "|" + (selStop ? stopSig(selStop) : "") + "|" + (r ? r.status + r.done + r.total + r.sig + (r.note || "") : "none") + "|" + JSON.stringify(selStop?.hotspots) + selStop?.hsRadius + "|" + selStop?.hsMinutes + Array.from(hsOpen).join(",");
      if (key !== lastKeys.stop) { lastKeys.stop = key; renderStopTab(); }
    }
    if (state.tab === "whole") {
      const key = common + "|" + state.trip.stops.map((s) => { const r = state.results.get(s.id); return stopSig(s) + (r ? r.status + r.sig : "-"); }).join(",");
      if (key !== lastKeys.whole) { lastKeys.whole = key; renderWholeTab(); }
    }
    renderParty();
    if (state.tab === "lifelist") renderLifelist();
    if (state.tab === "hm-region") renderHmRegion();
    if (prefs.view === "checklist") renderChecklist();
    if (prefs.view === "heatmap") renderHeatmap();
  });
}

function setTab(tab) {
  if (tab !== "hm-region" && state.tab !== "hm-region") hmReg.prevTab = tab;
  else if (tab === "hm-region" && state.tab !== "hm-region") hmReg.prevTab = state.tab;
  state.tab = tab;
  $$(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $("#tab-trip").hidden = tab !== "trip";
  $("#tab-stop").hidden = tab !== "stop";
  $("#tab-whole").hidden = tab !== "whole";
  $("#tab-party").hidden = tab !== "party";
  $("#tab-lifelist").hidden = tab !== "lifelist";
  $("#tab-hm-region").hidden = tab !== "hm-region";
  $("#filters").hidden = tab === "trip" || tab === "party" || tab === "lifelist" || tab === "hm-region";
  lastKeys.stop = lastKeys.whole = "";
  ll.shellKey = ll.bodyKey = "";
  hmReg.shellKey = hmReg.bodyKey = "";
  if ((tab === "lifelist" || tab === "hm-region") && !ck.all && !ck.allLoading) loadAllTaxonomy();
  render();
}
$$(".tabs button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-open-settings]")) { e.preventDefault(); openSettings(); }
  if (e.target.closest("[data-ask-date]")) { e.preventDefault(); askDate(true); }
  const nav = e.target.closest("[data-nav]");
  if (nav) { stepStop(+nav.dataset.nav); return; }
  const star = e.target.closest("[data-star]");
  if (star) { e.preventDefault(); toggleStar(star.dataset.star); return; }
  const hmList = e.target.closest("[data-hm-list]");
  if (hmList) { e.preventDefault(); e.stopPropagation(); openHmRegionList(hmList.dataset.hmList); return; }
  const hsRun = e.target.closest("[data-hs-run]");
  if (hsRun) { const st = stopById(hsRun.dataset.hsRun); if (st) runHotspots(st); }
  if (e.target.closest("[data-import]")) { e.preventDefault(); $("#btnImportRoute").click(); }
  const chip = e.target.closest(".chip[data-stop]");
  if (chip) { selectStop(chip.dataset.stop, true); const s = stopById(chip.dataset.stop); if (s) map.panTo([s.lat, s.lng]); }
  const retry = e.target.closest("[data-retry]");
  if (retry) { const s = stopById(retry.dataset.retry); if (s) { state.results.delete(s.id); findBirds([s]); } }
  const find = e.target.closest("[data-find]");
  if (find) { e.preventDefault(); const s = stopById(find.dataset.find); if (s) findBirds([s]); return; }
  if (e.target.closest("[data-find-all]")) { e.preventDefault(); findBirds(state.trip.stops); return; }
});

// filters
$("#fLifers").addEventListener("change", (e) => { state.filters.lifers = e.target.checked; render(); });
$("#fStarred").addEventListener("change", (e) => { state.filters.starred = e.target.checked; render(); });
document.addEventListener("change", (e) => {
  const c = e.target.closest("[data-hs-count]");
  const lim = e.target.closest("[data-hs-limit]");
  const st = stopById(c?.dataset.hsCount || lim?.dataset.hsLimit);
  if (!st) return;
  if (c) st.hotspots = +c.value;
  if (lim) {
    const [kind, v] = lim.value.split(":");
    if (kind === "min") st.hsMinutes = +v;
    else { st.hsMinutes = null; st.hsRadius = +v; }
  }
  hsVersion++;
  markDirty();
  render();
});
$("#fMin").addEventListener("change", (e) => { state.filters.min = +e.target.value; render(); });
$("#fSort").addEventListener("change", (e) => { state.filters.sort = e.target.value; render(); });
$("#fSearch").addEventListener("input", (e) => { state.filters.q = e.target.value.trim(); render(); });

// ------------------------------------------------------------------ trip controls
$("#tripName").addEventListener("input", (e) => { state.trip.name = e.target.value; markDirty(); render(); });
$("#tripDate").addEventListener("change", (e) => {
  if (!e.target.value) { e.target.value = state.trip.date; return; }
  setTripDate(e.target.value, state.trip.window);
});

function setTripDate(date, win) {
  state.trip.date = date;
  state.trip.window = win;
  $("#tripDate").value = date;
  $("#tripWindow").value = String(win);
  updateDateNeed();
  markDirty();
  renderStops();
  render();
}
function updateDateNeed() {
  const need = !state.trip.date;
  $("#tripDate").classList.toggle("need", need);
  $("#dateNeed").hidden = !need;
}

/** Ask for the trip date (once per trip unless the person asks for it). */
let dateAsked = false;
function askDate(force = false) {
  const dlg = $("#dateDlg");
  if (dlg.open || (!force && dateAsked)) return;
  dateAsked = true;
  $("#dlgDate").value = state.trip.date || "";
  $("#dlgWindow").value = String(state.trip.window);
  for (const d of $$("dialog[open]")) d.close();
  dlg.showModal();
  setTimeout(() => $("#dlgDate").focus(), 50);
}
$("#dateForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("#dlgDate").value;
  if (!parseISO(v)) { $("#dlgDate").focus(); return; }
  $("#dateDlg").close();
  setTripDate(v, +$("#dlgWindow").value);
  // If the date was asked for because you clicked "Find birds", carry on with that search.
  const waiting = state.trip.stops.filter((st) => pendingFind.has(st.id));
  pendingFind.clear();
  if (waiting.length) findBirds(waiting);
});
$("#dateDlg").addEventListener("close", () => { if (!state.trip.date) pendingFind.clear(); });
$("#tripWindow").addEventListener("change", (e) => { state.trip.window = +e.target.value; markDirty(); renderStops(); render(); });

$("#searchForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = $("#searchInput").value.trim();
  const ul = $("#searchResults");
  if (!q) { ul.innerHTML = ""; return; }
  ul.innerHTML = `<li class="fine">Searching…</li>`;
  try {
    const res = await api(`/api/geocode?q=${encodeURIComponent(q)}`);
    if (!res.length) { ul.innerHTML = `<li class="fine">No places found. Try adding a state or country.</li>`; return; }
    ul.innerHTML = res.map((r, i) => `<li data-i="${i}"><b>＋</b> ${esc(r.display_name)}</li>`).join("");
    $$("li[data-i]", ul).forEach((li) => li.addEventListener("click", () => {
      const r = res[+li.dataset.i];
      const short = r.name || r.display_name.split(",").slice(0, 2).join(",");
      addStop(parseFloat(r.lat), parseFloat(r.lon), short);
      ul.innerHTML = "";
      $("#searchInput").value = "";
      fitToStops();
    }));
  } catch (err) {
    ul.innerHTML = `<li class="fine">${esc(err.message)}</li>`;
  }
});

/* Hotspot search distances. Trips saved with the old 25 km choice become 20 km. */
const RADII = [1, 5, 10, 20, 50], DEFAULT_RADIUS = 10;
/* Or a drive-time limit: hotspots are searched within a straight-line distance that a
   drive of that long could reach, then kept only if the road route fits the time. */
const DRIVE_MINS = [15, 30, 45, 60, 90];
function limitOf(stop) {
  const m = DRIVE_MINS.includes(+stop.hsMinutes) ? +stop.hsMinutes : null;
  return m ? { min: m, km: Math.min(50, Math.max(5, Math.ceil(m * 0.9))) } : { min: null, km: radiusOf(stop.hsRadius) };
}
function limitText(stop) {
  const l = limitOf(stop);
  return l.min ? `a ${l.min} min drive` : `${l.km} km`;
}
function radiusOf(v) {
  v = +v;
  if (RADII.includes(v)) return v;
  return v === 25 ? 20 : DEFAULT_RADIUS;
}

function loadTrip(trip, { clean = true } = {}) {
  const t = blankTrip();
  state.trip = {
    id: trip.id || null,
    name: trip.name || "",
    v: 2,
    stars: Array.isArray(trip.stars) ? trip.stars.filter((x) => typeof x === "string") : [],
    starFamilies: Array.isArray(trip.starFamilies) ? trip.starFamilies.filter((x) => typeof x === "string") : [],
    party: Array.isArray(trip.party) ? trip.party.filter((x) => typeof x === "string") : null,
    priority: typeof trip.priority === "string" ? trip.priority : "all",
    checklist: cleanChecklist(trip.checklist),
    date: parseISO(trip.date) ? trip.date : "",
    window: [3, 5, 7, 10, 15].includes(+trip.window) ? +trip.window : 7,
    stops: (trip.stops || []).filter((s) => isFinite(s.lat) && isFinite(s.lng)).map((s) => ({
      id: s.id || uid(), name: s.name || "Stop", lat: +s.lat, lng: +s.lng,
      date: parseISO(s.date) ? s.date : (!(trip.v >= 2) && parseISO(trip.date) ? trip.date : ""),
      region: s.region || null, regionFor: s.regionFor, nameEdited: !!s.nameEdited,
      hotspots: [1, 2, 3, 4, 5].includes(+s.hotspots) ? +s.hotspots : 2,
      hsRadius: radiusOf(s.hsRadius),
      hsMinutes: DRIVE_MINS.includes(+s.hsMinutes) ? +s.hsMinutes : null,
      result: s.result && s.result.sig && s.result.data ? s.result : null,
      hsCache: s.hsCache && s.hsCache.key && Array.isArray(s.hsCache.candidates) ? s.hsCache : null,
    })),
  };
  state.results.clear();
  hsState.clear();
  hsVersion++;
  // Bring back saved results and hotspot plans (no eBird requests).
  for (const st of state.trip.stops) {
    if (st.result) state.results.set(st.id, { sig: st.result.sig, status: "done", data: st.result.data });
    if (st.hsCache) {
      for (const c of st.hsCache.candidates) hsLists.set(c.locId, new Set(c.codes || []));
      hsState.set(st.id, { key: st.hsCache.key, status: "done", candidates: st.hsCache.candidates.map(({ codes, ...c }) => c),
        maybe: Array.isArray(st.hsCache.maybe) ? st.hsCache.maybe : [], note: st.hsCache.note || "" });
    }
  }
  state.selected = state.trip.stops[0]?.id || null;
  $("#tripName").value = state.trip.name;
  $("#tripDate").value = state.trip.date;
  $("#tripWindow").value = String(state.trip.window);
  dateAsked = false;
  updateDateNeed();
  if (clean) markClean(); else markDirty();
  if (state.trip.starFamilies.length && !ck.all && !ck.allLoading) loadAllTaxonomy();
  renderStops();
  fitToStops();
  render();
}

function confirmDiscard() {
  return !state.dirty || !state.trip.stops.length || confirm("You have unsaved changes to this trip. Discard them?");
}

$("#btnNew").addEventListener("click", () => {
  if (!confirmDiscard()) return;
  loadTrip(blankTrip());
  map.setView([39.5, -98.35], 4);
  setTab("trip");
  $("#tripName").focus();
});

$("#btnSave").addEventListener("click", saveTrip);
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveTrip(); }
});
async function saveTrip() {
  if (!state.trip.name.trim()) {
    const n = prompt("Name this trip:", "");
    if (n === null) return;
    state.trip.name = n.trim() || "Untitled trip";
    $("#tripName").value = state.trip.name;
  }
  try {
    const saved = await api("/api/trips", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(state.trip) });
    state.trip.id = saved.id;
    markClean();
    toast(`Saved “${state.trip.name}”`);
  } catch (e) {
    toast("Couldn't save: " + e.message);
  }
}

$("#btnTrips").addEventListener("click", openTrips);
async function openTrips() {
  const ul = $("#tripsList");
  ul.innerHTML = `<li class="fine">Loading…</li>`;
  $("#tripsDlg").showModal();
  try {
    const trips = await api("/api/trips");
    if (!trips.length) { ul.innerHTML = `<li class="fine">No saved trips yet. Build one and press Save.</li>`; return; }
    ul.innerHTML = trips.map((t) => `<li>
      <div class="tn"><b>${esc(t.name || "Untitled trip")}</b><span>${niceDate(t.date, true)} · ${t.stops} stop${t.stops === 1 ? "" : "s"}</span></div>
      <button class="primary small" data-open="${esc(t.id)}">Open</button>
      <button class="ghost small" data-del="${esc(t.id)}" data-name="${esc(t.name)}">Delete</button></li>`).join("");
  } catch (e) {
    ul.innerHTML = `<li class="fine">${esc(e.message)}</li>`;
  }
}
$("#tripsList").addEventListener("click", async (e) => {
  const open = e.target.closest("[data-open]");
  const del = e.target.closest("[data-del]");
  if (open) {
    if (!confirmDiscard()) return;
    try {
      const t = await api(`/api/trips/${encodeURIComponent(open.dataset.open)}`);
      $("#tripsDlg").close();
      loadTrip(t);
      setTab(state.trip.stops.length ? "whole" : "trip");
    } catch (err) { toast(err.message); }
  } else if (del) {
    if (!confirm(`Delete “${del.dataset.name || "this trip"}”? This can't be undone.`)) return;
    await api(`/api/trips/${encodeURIComponent(del.dataset.del)}`, { method: "DELETE" }).catch((err) => toast(err.message));
    if (state.trip.id === del.dataset.del) { state.trip.id = null; markDirty(); }
    openTrips();
  }
});

$("#btnExport").addEventListener("click", () => {
  const data = { app: "peregrine", version: 1, trip: state.trip };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = (state.trip.name || "trip").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$("#btnImport").addEventListener("click", () => $("#importFile").click());
$("#importFile").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f || !confirmDiscard()) return;
  try {
    const obj = JSON.parse(await f.text());
    const trip = obj.trip || obj;
    if (!Array.isArray(trip.stops)) throw new Error("not a trip file");
    trip.id = null; // importing makes a new trip; Save won't overwrite another one
    loadTrip(trip, { clean: false });
    toast(`Imported “${trip.name || "trip"}”. Press Save to keep it.`);
  } catch (err) {
    toast("That file isn't a Peregrine trip.");
  }
});

// ------------------------------------------------------------------ settings
$$("[data-close]").forEach((b) => b.addEventListener("click", () => b.closest("dialog").close()));

async function openSettings(welcome = false) {
  $("#welcome").hidden = !welcome;
  $("#keyMsg").textContent = "";
  $("#lifeMsg").textContent = "";
  renderListsManager();
  try {
    const s = await api("/api/settings");
    $("#keyInput").placeholder = s.keyHint ? `Key saved (${s.keyHint}). Paste a new one to replace it.` : "Paste your eBird API key";
  } catch (e) { /* ignore */ }
  if (!$("#settingsDlg").open) $("#settingsDlg").showModal();
}
$("#btnSettings").addEventListener("click", () => openSettings());

$("#keyForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const m = $("#keyMsg");
  const key = $("#keyInput").value.trim();
  if (!key) return;
  m.className = "msg"; m.textContent = "Checking with eBird…";
  try {
    const r = await api("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ apiKey: key }) });
    m.className = "msg " + (r.ok ? "ok" : "bad");
    m.textContent = r.message;
    $("#keyInput").value = "";
    if (r.ok) {
      // retry any stops that failed for lack of a key
      toast("Key saved. Click Find birds to search.");
    }
  } catch (err) { m.className = "msg bad"; m.textContent = err.message; }
});

/* Life lists: one per person, each with a name. */
function renderListsManager() {
  const ul = $("#listsList");
  ul.innerHTML = state.lists.length ? state.lists.map((l) => `<li data-list="${esc(l.id)}">
      <input class="list-name" value="${esc(l.name)}" aria-label="Name for this life list" maxlength="40">
      <span class="fine">${l.count} species${l.importedAt ? ` · ${esc(l.importedAt.slice(0, 10))}` : ""}</span>
      <label class="ghost small file-btn" title="Load a newer CSV for this person">Update<input type="file" accept=".csv,text/csv" data-replace="${esc(l.id)}" hidden></label>
      <button class="ghost small" type="button" data-del-list="${esc(l.id)}">Delete</button></li>`).join("")
    : `<li class="fine">No life lists yet.</li>`;
}
async function reloadLists() {
  setLists(await api("/api/lifelists"));
  hsVersion++;
  renderListsManager();
  render();
}
async function uploadList(file, { id = "", name = "" } = {}) {
  const m = $("#lifeMsg");
  m.className = "msg"; m.textContent = "Reading…";
  try {
    const obj = await api(`/api/lifelists${id ? "?id=" + encodeURIComponent(id) : ""}`, {
      method: "POST",
      headers: { "Content-Type": "text/csv", "X-Filename": encodeURIComponent(file.name), "X-List-Name": encodeURIComponent(name) },
      body: await file.text(),
    });
    // A new person joins the open trip's party.
    if (!id && Array.isArray(state.trip.party)) { state.trip.party.push(obj.id); markDirty(); }
    await reloadLists();
    m.className = "msg ok"; m.textContent = `${obj.name}: ${obj.species.length} species loaded from ${obj.filename}.`;
  } catch (err) { m.className = "msg bad"; m.textContent = err.message; }
}
$("#lifeFile").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  await uploadList(f, { name: $("#newListName").value.trim() });
  $("#newListName").value = "";
});
$("#listsList").addEventListener("change", async (e) => {
  const li = e.target.closest("[data-list]");
  if (!li) return;
  if (e.target.matches("[data-replace]")) {
    const f = e.target.files[0];
    e.target.value = "";
    if (f) await uploadList(f, { id: li.dataset.list });
  } else if (e.target.matches(".list-name")) {
    try {
      await api(`/api/lifelists/${encodeURIComponent(li.dataset.list)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: e.target.value }) });
      await reloadLists();
    } catch (err) { $("#lifeMsg").className = "msg bad"; $("#lifeMsg").textContent = err.message; }
  }
});
$("#listsList").addEventListener("click", async (e) => {
  const del = e.target.closest("[data-del-list]");
  if (!del) return;
  const l = state.lists.find((x) => x.id === del.dataset.delList);
  if (!l || !confirm(`Remove ${l.name}'s life list from the planner? You can import it again later.`)) return;
  await api(`/api/lifelists/${encodeURIComponent(l.id)}`, { method: "DELETE" }).catch((err) => toast(err.message));
  await reloadLists();
  $("#lifeMsg").className = "msg"; $("#lifeMsg").textContent = `${l.name}'s life list removed.`;
});

// ------------------------------------------------------------------ import a route
function addStops(list, replace) {
  if (replace) { state.trip.stops = []; state.results.clear(); }
  const added = list.map((p, i) => {
    const s = { id: uid(), name: p.name || `Stop ${state.trip.stops.length + i + 1}`, lat: +p.lat, lng: +p.lng, date: p.date || "", region: null, hotspots: 2, hsRadius: DEFAULT_RADIUS };
    if (p.name) s.nameEdited = true;
    return s;
  });
  state.trip.stops.push(...added);
  if (added.length) state.selected = added[0].id;
  markDirty();
  updateDateNeed();
  renderStops();
  fitToStops();
  for (const s of added) if (!s.nameEdited) nameFromMap(s);
  render();
}

$("#btnImportRoute").addEventListener("click", () => {
  $("#importMsg").textContent = "";
  $("#importMsg").className = "msg";
  if (!$("#importDay1").value && state.trip.date) $("#importDay1").value = state.trip.date;
  $("#importDlg").showModal();
  setTimeout(() => $("#importText").focus(), 50);
});
$("#btnDoImport").addEventListener("click", async () => {
  const m = $("#importMsg");
  const file = $("#importRouteFile").files[0];
  const text = $("#importText").value.trim();
  if (!file && !text) { m.className = "msg bad"; m.textContent = "Paste a link or some places, or choose a file."; return; }
  const hasDays = !file && /^\s*(?:days?|nights?|d)\s*\d/im.test(text);
  const day1 = $("#importDay1").value;
  if (hasDays && !parseISO(day1)) { m.className = "msg bad"; m.textContent = "Your list has day numbers. Set the date of Day 1 so each stop gets the right date."; $("#importDay1").focus(); return; }
  const btn = $("#btnDoImport");
  btn.disabled = true;
  m.className = "msg";
  m.textContent = "Finding the places… (about a second each)";
  try {
    const r = file
      ? await api("/api/import-route", { method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(file.name) }, body: await file.arrayBuffer() })
      : await api("/api/import-route", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, suffix: $("#importSuffix").value.trim() }) });
    if (!r.stops.length) {
      m.className = "msg bad";
      m.textContent = "Couldn't find any of those places." + (r.failed.length ? " Try adding the state or country to each line." : "");
      return;
    }
    const replace = $("#importReplace").checked;
    if (hasDays) {
      for (const st of r.stops) if (st.day) st.date = iso(addDays(parseISO(day1), st.day - 1));
      if (replace || !state.trip.date || !state.trip.stops.length) {
        state.trip.date = day1;
        $("#tripDate").value = day1;
      }
    }
    addStops(r.stops, replace);
    const extra = [...(r.notes || [])];
    if (r.failed.length) extra.push(`Couldn't find: ${r.failed.join("; ")}. Try adding the state or country, or add those by searching.`);
    if (extra.length) {
      m.className = "msg " + (r.failed.length ? "bad" : "ok");
      m.textContent = `Added ${r.stops.length} stop${r.stops.length === 1 ? "" : "s"}. ` + extra.join(" ");
      $("#importText").value = r.failed.join("\n");
      $("#importRouteFile").value = "";
    } else {
      $("#importDlg").close();
      $("#importText").value = "";
      $("#importRouteFile").value = "";
      toast(`Added ${r.stops.length} stop${r.stops.length === 1 ? "" : "s"}`);
    }
  } catch (e) {
    m.className = "msg bad";
    m.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

// ------------------------------------------------------------------ start
window.addEventListener("beforeunload", () => persistLocal());

(async function init() {
  let restored = null;
  try { restored = JSON.parse(localStorage.getItem(LS_KEY) || "null"); } catch (e) { /* ignore */ }
  try { setLists(await api("/api/lifelists")); } catch (e) { /* none */ }
  let settings = { hasKey: false };
  try { settings = await api("/api/settings"); } catch (e) { toast(e.message); }
  if (settings.version) {
    const v = "v" + settings.version;
    const bv = $("#appVer");
    if (bv) { bv.textContent = v; bv.hidden = false; }
    const sv = $("#settingsVer");
    if (sv) sv.textContent = "Peregrine " + v;
  }
  state.mock = !!settings.mock;
  $("#mockBanner").hidden = !state.mock;
  if (restored && restored.trip) loadTrip(restored.trip, { clean: !restored.dirty });
  else loadTrip(blankTrip());
  if (!settings.hasKey) openSettings(true);
})();

// ------------------------------------------------------------------ best hotspots at a stop
/* For a stop, look at the eBird hotspots within the chosen distance that have the most
   species (up to 10), and read each one's all-time species list (1 request each, saved
   30 days). Two ways to show them:
   - "Each on its own": every hotspot is ranked by the birds on its own list.
   - "Best combination": the set of N hotspots that together cover the most, shown in
     the order that adds the most first (B shows what it adds on top of A).
   A bird's value is its likelihood around the date, multiplied by 100 if starred, then by
   how many people in the party it's a lifer for (or, with one person prioritized, mostly
   whether it's a lifer for them), and almost nothing otherwise. */
const MAX_CANDIDATES = 10;
const LETTERS = "ABCDEFGHIJ";
const hsOpen = new Set();   // "stopId|locId" rows that show their birds
const hsDays = new Map();   // daysKey -> what each hotspot reported around the dates
const driveTried = new Set();

function hsKey(stop) {
  const l = limitOf(stop);
  return `${stop.lat.toFixed(4)},${stop.lng.toFixed(4)}|${l.min ? l.min + "min" : l.km}`;
}
const DRIVE_POOL = 25;       // most places one routing request can take
const LONG_WAY = 3;          // road km more than this times the straight-line km...
const LONG_WAY_FACTOR = 0.8; // ...ranks a hotspot a little lower in "Best birds"

async function runHotspots(stop) {
  const key = hsKey(stop);
  const st = { key, status: "loading", done: 0, total: 0, candidates: [], maybe: [], note: "", error: null };
  hsState.set(stop.id, st);
  hsVersion++;
  render();
  const stale = () => hsState.get(stop.id) !== st;
  try {
    const lim = limitOf(stop);
    const radius = lim.km;
    const hs = await limiter(() => api(`/api/ebird/ref/hotspot/geo?lat=${stop.lat.toFixed(4)}&lng=${stop.lng.toFixed(4)}&dist=${radius}&fmt=json`));
    if (stale()) return;
    let near = (Array.isArray(hs) ? hs : [])
      .map((h) => ({ locId: h.locId, name: h.locName, lat: h.lat, lng: h.lng, n: h.numSpeciesAllTime || 0, dist: haversineKm(stop, h) }))
      .filter((h) => h.locId && h.dist <= radius)   // exactly within the distance chosen
      .sort((a, b) => b.n - a.n || a.dist - b.dist);
    if (lim.min && near.length) {
      // Drive-time limit: route to the busiest hotspots first, keep the ones that fit.
      const pool = near.slice(0, DRIVE_POOL);
      let r = null;
      try { r = await driveRequest(stop, pool); } catch (e) { /* fall back to straight-line distance */ }
      if (stale()) return;
      if (r) {
        pool.forEach((c, i) => { c.drive = driveFrom(r, i); });
        near = pool.filter((c) => c.drive && c.drive.min <= lim.min);
        // Over the time only because no mapped road reaches them: they may really be closer.
        st.maybe = pool.filter((c) => c.drive && c.drive.approx && c.drive.min > lim.min)
          .sort((a, b) => a.dist - b.dist).slice(0, 4);
        if (!near.length) throw new Error(`No eBird hotspots within ${limitText(stop)} of this stop. Try a longer drive.`);
      } else {
        st.note = `Driving times aren't available right now, so this used straight-line distance (up to ${radius} km) instead of ${limitText(stop)}.`;
      }
    }
    const cands = near.slice(0, MAX_CANDIDATES);
    if (!cands.length) throw new Error(`No eBird hotspots within ${radius} km of this stop. Try a bigger distance.`);
    st.total = cands.length;
    await Promise.all(cands.map((c) => limiter(async () => {
      if (stale()) return;
      if (!hsLists.has(c.locId)) {
        try {
          const codes = await api(`/api/ebird/product/spplist/${encodeURIComponent(c.locId)}`);
          hsLists.set(c.locId, new Set(Array.isArray(codes) ? codes : []));
        } catch (e) {
          if (e.status === 401) throw e;
          hsLists.set(c.locId, null); // couldn't load this one; skip it
        }
      }
      st.done++;
      hsVersion++;
      render();
    })));
    if (stale()) return;
    st.candidates = cands.filter((c) => hsLists.get(c.locId));
    if (!st.candidates.length) throw new Error("Couldn't load the hotspot species lists from eBird. Try again in a few minutes.");
    st.status = "done";
    stop.hsCache = { key, candidates: st.candidates.map((c) => ({ ...c, codes: Array.from(hsLists.get(c.locId)) })), maybe: st.maybe, note: st.note };
    markDirty();
    fetchDrive(stop);
  } catch (e) {
    if (stale()) return;
    st.status = "error";
    st.error = e.message || String(e);
  }
  hsVersion++;
  render();
}

/* Driving time from the stop's pin to each hotspot: one request for all of them. */
function driveRequest(stop, places) {
  const to = places.map((c) => `${(+c.lat).toFixed(5)},${(+c.lng).toFixed(5)}`).join("|");
  return api(`/api/drive?from=${stop.lat.toFixed(5)},${stop.lng.toFixed(5)}&to=${encodeURIComponent(to)}`);
}
function driveFrom(r, i) {
  const offRoad = (m) => m != null && m > 500;
  const d = r.dests[i];
  return d && d.min != null ? { min: d.min, km: d.km, approx: offRoad(d.snapM) || offRoad(r.srcSnapM) } : null;
}
/** Road distance far longer than straight-line: a mountain, lake or river in the way. */
function longWay(h) {
  const d = h.drive;
  return !!(d && d.km != null && h.dist >= 0.5 && d.km > LONG_WAY * h.dist && d.km - h.dist > 5);
}
async function fetchDrive(stop) {
  const st = hsState.get(stop.id);
  if (!st || st.status !== "done" || !st.candidates.length) return;
  if (st.candidates.every((c) => c.drive !== undefined)) return;
  const tryKey = stop.id + "|" + st.key;
  if (driveTried.has(tryKey)) return;
  driveTried.add(tryKey);
  st.driveStatus = "loading";
  hsVersion++;
  render();
  try {
    const r = await driveRequest(stop, st.candidates);
    if (hsState.get(stop.id) !== st) return;
    st.candidates.forEach((c, i) => {
      c.drive = driveFrom(r, i);
      const saved = stop.hsCache && stop.hsCache.candidates.find((x) => x.locId === c.locId);
      if (saved) saved.drive = c.drive;
    });
    st.driveStatus = "done";
    markDirty();
  } catch (e) {
    st.driveStatus = "error";
    st.driveError = e.message;
  }
  hsVersion++;
  render();
}
function driveMin(h) { return h.drive && h.drive.min != null ? h.drive.min : Infinity; }
function driveHTML(h) {
  if (h.drive === undefined) return "";
  if (!h.drive) return ` · <span class="drive" title="The routing service found no road route">no road route</span>`;
  const m = Math.round(h.drive.min);
  const t = m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
  const tip = (h.drive.approx ? "Approximate: the stop or hotspot is away from roads, so this goes to the nearest road point. " : "") +
    "Driving time by car on OpenStreetMap roads, without traffic.";
  return ` · <span class="drive" title="${esc(tip)}">🚗 ${h.drive.approx ? "~" : ""}${t} (${h.drive.km} km by road)</span>`;
}

function birdValue(sp) {
  const base = 0.25 + (sp.p || 0);
  if (isDirectlyStarred(sp)) return 100 * base;
  const famStar = isStarredByFamily(sp);
  if (!lifeOn()) return (famStar ? 50 : 1) * base;
  const who = liferFor(sp);
  const pl = priorityList();
  let mult;
  if (pl) {
    const mine = who.includes(pl);
    const others = who.length - (mine ? 1 : 0);
    mult = mine ? 1 + 0.05 * others : 0.01 + 0.01 * others;
  } else {
    mult = who.length || 0.01;
  }
  if (famStar) return (who.length ? 50 * mult : 10) * base;
  return mult * base;
}

function* combos(n, k, start = 0, acc = []) {
  if (acc.length === k) { yield acc.slice(); return; }
  for (let i = start; i <= n - (k - acc.length); i++) { acc.push(i); yield* combos(n, k, i + 1, acc); acc.pop(); }
}

/** Hotspots for this stop's birds, either each on its own or the best combination of N. */
function planHotspots(stop, data) {
  const st = hsState.get(stop.id);
  if (!st || st.status !== "done" || st.key !== hsKey(stop)) return null;
  const birds = data.species.filter((s) => s.p > 0 || s.recent);
  const value = new Map(birds.map((b) => [b.code, birdValue(b)]));
  const byCode = new Map(birds.map((b) => [b.code, b]));
  const cands = st.candidates;
  const listOf = (c) => hsLists.get(c.locId) || new Set();
  const combined = prefs.hsMode === "combined";
  const covered = new Set();
  let steps;
  if (combined) {
    const k = Math.min(stop.hotspots || 2, cands.length);
    let best = null, bestScore = -1;
    for (const combo of combos(cands.length, k)) {
      const seen = new Set();
      let score = 0;
      for (const ci of combo) for (const code of listOf(cands[ci])) {
        if (!seen.has(code) && value.has(code)) { seen.add(code); score += value.get(code); }
      }
      score -= combo.reduce((a, ci) => a + cands[ci].dist, 0) * 1e-6; // tie-break: closer wins
      if (score > bestScore) { bestScore = score; best = combo; }
    }
    // Present them in the order that adds the most first, with what each adds.
    const remaining = best.slice();
    steps = [];
    while (remaining.length) {
      let pick = 0, pickGain = -1;
      remaining.forEach((ci, idx) => {
        let g = 0;
        for (const code of listOf(cands[ci])) if (!covered.has(code) && value.has(code)) g += value.get(code);
        if (g > pickGain) { pickGain = g; pick = idx; }
      });
      const ci = remaining.splice(pick, 1)[0];
      const adds = [];
      for (const code of listOf(cands[ci])) if (!covered.has(code) && byCode.has(code)) { covered.add(code); adds.push(byCode.get(code)); }
      adds.sort((a, b) => birdValue(b) - birdValue(a));
      steps.push({ hotspot: cands[ci], adds });
    }
  } else {
    steps = cands.map((c) => {
      const adds = [];
      for (const code of listOf(c)) if (byCode.has(code)) { adds.push(byCode.get(code)); covered.add(code); }
      adds.sort((a, b) => birdValue(b) - birdValue(a));
      const score = adds.reduce((a, b) => a + value.get(b.code), 0) * (longWay(c) ? LONG_WAY_FACTOR : 1);
      return { hotspot: c, adds, score };
    });
    if (prefs.hsSort === "drive") steps.sort((a, b) => driveMin(a.hotspot) - driveMin(b.hotspot) || a.hotspot.dist - b.hotspot.dist);
    else steps.sort((a, b) => b.score - a.score || a.hotspot.dist - b.hotspot.dist);
  }
  const starred = birds.filter(isStarred);
  const lifers = birds.filter(isLifer);
  const missedStarred = starred.filter((b) => !covered.has(b.code)).map((b) => ({
    bird: b, elsewhere: cands.filter((c) => listOf(c).has(b.code)).map((c) => c.name),
  }));
  return {
    combined, steps, covered,
    starredTotal: starred.length, starredCovered: starred.length - missedStarred.length,
    liferTotal: lifers.length, liferCovered: lifers.filter((b) => covered.has(b.code)).length,
    speciesTotal: birds.length, missedStarred, candidates: cands.length,
  };
}

function namesList(list, max = 6) {
  const names = list.slice(0, max).map((b) => (isStarred(b) ? "★ " : "") + esc(b.com));
  return names.join(", ") + (list.length > max ? `, +${list.length - max} more` : "");
}

/* What one hotspot reported, day by day, around the stop's date in the most recent year
   whose window has passed (this year if it's already over, otherwise last year). */
function windowYear(dateStr, n) {
  const base = parseISO(dateStr), today = parseISO(todayISO());
  for (let y = today.getFullYear(); ; y--) {
    if (addDays(new Date(y, base.getMonth(), base.getDate()), n) < today) return y;
  }
}
function daysKey(stop, locId) { return `${locId}|${stopDate(stop)}|${state.trip.window}`; }

async function loadHotspotDays(stop, h) {
  const date = stopDate(stop);
  if (!date) return;
  const key = daysKey(stop, h.locId);
  const prev = hsDays.get(key);
  if (prev && (prev.status === "loading" || (prev.status === "done" && !prev.failed))) return;
  const n = state.trip.window, year = windowYear(date, n), base = parseISO(date);
  const center = new Date(year, base.getMonth(), base.getDate());
  const days = [];
  for (let k = -n; k <= n; k++) days.push(addDays(center, k));
  const d = { status: "loading", year, from: iso(days[0]), to: iso(days[days.length - 1]), total: days.length, done: 0, withLists: 0, failed: 0, counts: new Map(), error: null };
  hsDays.set(key, d);
  hsVersion++;
  render();
  let authErr = null;
  await Promise.all(days.map((day) => limiter(async () => {
    try {
      if (authErr) throw authErr;
      const obs = await api(`/api/ebird/data/obs/${encodeURIComponent(h.locId)}/historic/${day.getFullYear()}/${day.getMonth() + 1}/${day.getDate()}?cat=species&detail=simple`);
      if (Array.isArray(obs) && obs.length) {
        d.withLists++;
        const seen = new Set();
        for (const o of obs) {
          if (!o.speciesCode || seen.has(o.speciesCode)) continue;
          seen.add(o.speciesCode);
          const c = d.counts.get(o.speciesCode) || { code: o.speciesCode, com: o.comName, sci: o.sciName, n: 0, p: 0 };
          c.n++;
          d.counts.set(o.speciesCode, c);
        }
      }
    } catch (e) {
      d.failed++;
      if (e.status === 401 || e.status === 400) authErr = authErr || e;
    } finally {
      d.done++;
      hsVersion++;
      render();
    }
  })));
  for (const c of d.counts.values()) c.p = d.withLists ? c.n / d.withLists : 0;
  d.status = authErr ? "error" : "done";
  if (authErr) d.error = authErr.message;
  hsVersion++;
  render();
}

function hsDaysHTML(stop, h) {
  const d = hsDays.get(daysKey(stop, h.locId));
  if (!d) { setTimeout(() => loadHotspotDays(stop, h)); return `<div class="hs-days fine">Loading…</div>`; }
  const range = `${niceDate(d.from)} – ${niceDate(d.to)}, ${d.year}`;
  if (d.status === "loading") {
    return `<div class="hs-days fine">Checking ${d.total} days at this hotspot (${range})… ${d.done}/${d.total}<div class="progress"><i style="width:${Math.round((d.done / d.total) * 100)}%"></i></div></div>`;
  }
  const retry = `<a data-hs-days-retry="${esc(stop.id)}|${esc(h.locId)}">try again</a>`;
  if (d.status === "error") return `<div class="hs-days msg bad">${esc(d.error)} ${retry}</div>`;
  const miss = d.failed ? ` ${d.failed} day${d.failed === 1 ? "" : "s"} couldn't be loaded from eBird (${retry}).` : "";
  if (!d.withLists) return `<div class="hs-days fine">No checklists at this hotspot between ${range}.${miss}</div>`;
  const f = state.filters;
  let list = Array.from(d.counts.values());
  if (f.lifers) list = list.filter(isLifer);
  if (f.starred) list = list.filter(isStarred);
  if (f.q) { const q = f.q.toLowerCase(); list = list.filter((s) => (s.com || "").toLowerCase().includes(q) || (s.sci || "").toLowerCase().includes(q)); }
  list.sort((a, b) => b.n - a.n || a.com.localeCompare(b.com));
  const narrowed = f.lifers || f.starred || f.q ? ` (${list.length} match your filters)` : "";
  return `<div class="hs-days">
    <p class="fine">${d.counts.size} species reported here on the <b>${d.withLists}</b> of ${d.total} days that had checklists, ${range}${narrowed}. The count is how many of those days each bird was reported.${miss}</p>
    ${list.length ? `<ul class="hd-list">${list.map((s) => `<li class="${isLifer(s) ? "lifer" : ""} ${isStarred(s) ? "starred" : ""}">
      <span class="hd-n">${s.n}/${d.withLists}</span><span class="bar"><i style="width:${Math.max(3, Math.round(s.p * 100))}%"></i></span>
      <span class="hd-name"><button class="star-btn ${isStarred(s) ? "on" : ""}" data-star="${esc(s.code)}" title="Star as a target">${isStarred(s) ? "★" : "☆"}</button>${esc(s.com)}${liferTagHTML(s)}</span></li>`).join("")}</ul>`
    : `<p class="fine">No birds here match your filters.</p>`}
  </div>`;
}

function hotspotBoxHTML(stop, data) {
  const st = hsState.get(stop.id);
  const fresh = st && st.key === hsKey(stop);
  const radius = radiusOf(stop.hsRadius);
  const lim = limitOf(stop);
  const limVal = lim.min ? `min:${lim.min}` : `km:${radius}`;
  const limOpts = `<optgroup label="Distance">${RADII.map((v) => `<option value="km:${v}" ${limVal === "km:" + v ? "selected" : ""}>${v} km</option>`).join("")}</optgroup>` +
    `<optgroup label="Drive time">${DRIVE_MINS.map((m) => `<option value="min:${m}" ${limVal === "min:" + m ? "selected" : ""}>${m} min drive</option>`).join("")}</optgroup>`;
  const opts = (vals, cur, fmt) => vals.map((v) => `<option value="${v}" ${v === cur ? "selected" : ""}>${fmt(v)}</option>`).join("");
  const combined = prefs.hsMode === "combined";
  let html = `<div class="hs-box">
    <div class="hs-head">
      <b>Best hotspots</b>
      <span>within <select data-hs-limit="${stop.id}" title="Straight-line distance, or how long the drive is">${limOpts}</select></span>
      ${fresh && st.status !== "error" ? "" : `<button class="primary small" data-hs-run="${stop.id}">Find best hotspots</button>`}
    </div>
    <div class="hs-modes">
      <span class="seg" role="group" aria-label="How to rank hotspots">
        <button type="button" data-hs-mode="each" class="${combined ? "" : "on"}" aria-pressed="${!combined}">Each on its own</button><button type="button" data-hs-mode="combined" class="${combined ? "on" : ""}" aria-pressed="${combined}">Best combination</button>
      </span>
      ${combined
        ? `<span>Visit <select data-hs-count="${stop.id}">${opts([1, 2, 3, 4, 5], stop.hotspots || 2, (v) => v)}</select></span>`
        : `<span>Sort <select data-hs-sort>${opts(["birds", "drive"], prefs.hsSort, (v) => (v === "birds" ? "Best birds" : "Shortest drive"))}</select></span>`}
    </div>`;
  if (!fresh) {
    const nStar = data.species.filter(isStarred).length;
    html += `<p class="fine">Ranks the eBird hotspots within ${limitText(stop)} by the ${lifeOn() ? `lifers${liferWho()}` : "species"} on their lists${nStar ? `, with your <b>${nStar} starred</b> bird${nStar === 1 ? "" : "s"} first` : ". Star (☆) the birds you want most and they'll count first"}, and shows the driving time to each. Uses about ${MAX_CANDIDATES} eBird requests the first time, saved for 30 days.</p>`;
  } else if (st.status === "loading") {
    html += `<p class="fine">Reading hotspot species lists… ${st.done}/${st.total || "?"}</p>`;
  } else if (st.status === "error") {
    html += `<p class="msg bad">${esc(st.error)}</p>`;
  } else {
    const plan = planHotspots(stop, data);
    if (st.candidates.some((c) => c.drive === undefined) && st.driveStatus !== "loading") setTimeout(() => fetchDrive(stop));
    const parts = [];
    if (plan.starredTotal) parts.push(`<b>★ ${plan.starredCovered} of ${plan.starredTotal}</b> starred`);
    if (lifeOn()) parts.push(`<b>${plan.liferCovered} of ${plan.liferTotal}</b> possible lifers${liferWho()}`);
    else parts.push(`<b>${plan.covered.size} of ${plan.speciesTotal}</b> species`);
    html += combined
      ? `<p class="hs-sum">${plan.steps.length === 1 ? "This hotspot covers" : `These ${plan.steps.length} together cover`} ${parts.join(" and ")} at this stop.</p>`
      : `<p class="hs-sum">${plan.steps.length} hotspot${plan.steps.length === 1 ? "" : "s"} within ${limitText(stop)}, each judged on its own list, ${prefs.hsSort === "drive" ? "nearest drive first" : "best first"}. Between them they have ${parts.join(" and ")} at this stop.</p>`;
    if (st.note) html += `<p class="fine">${esc(st.note)}</p>`;
    if (st.driveStatus === "loading") html += `<p class="fine">Working out driving times…</p>`;
    if (st.driveStatus === "error") html += `<p class="fine">Driving times aren't available right now (${esc(st.driveError)}). Straight-line distances are shown instead.</p>`;
    html += `<ol class="hs-list">`;
    const party = partyLists();
    // Which past dates "what's been reported" looks at: the trip's dates in the latest year already over.
    const lookRange = (() => {
      const date = stopDate(stop);
      if (!date) return "around your dates";
      const n = state.trip.window, y = windowYear(date, n), base = parseISO(date);
      const c = new Date(y, base.getMonth(), base.getDate());
      return `${niceDate(iso(addDays(c, -n)))} – ${niceDate(iso(addDays(c, n)))}, ${y}`;
    })();
    plan.steps.forEach((step, i) => {
      const h = step.hotspot;
      const starAdds = step.adds.filter(isStarred);
      const liferAdds = lifeOn() ? step.adds.filter((b) => isLifer(b) && !isStarred(b)) : [];
      const other = step.adds.length - starAdds.length - liferAdds.length;
      const bits = [];
      if (starAdds.length) bits.push(`<span class="hs-star">${namesList(starAdds)}</span>`);
      if (liferAdds.length) bits.push(`${liferAdds.length} lifer${liferAdds.length === 1 ? "" : "s"}${liferWho()}: ${namesList(liferAdds)}`);
      if (other > 0) bits.push(`+${other} other species`);
      const verb = combined ? (i ? "Adds " : "Covers ") : "Has ";
      const who = party.length > 1 ? `<div class="hs-who">Lifers ${combined && i ? "added " : ""}by person: ${party.map((l) => `${esc(l.name)} <b>${step.adds.filter((b) => lacks(l, b)).length}</b>`).join(" · ")}</div>` : "";
      const openKey = `${stop.id}|${h.locId}`;
      const open = hsOpen.has(openKey);
      html += `<li><span class="hs-letter">${LETTERS[i]}</span><div>
        <a href="https://ebird.org/hotspot/${encodeURIComponent(h.locId)}" target="_blank" rel="noopener"><b>${esc(h.name)}</b></a>
        <span class="fine">${h.dist.toFixed(1)} km away${driveHTML(h)} · ${h.n} species all-time</span>
        ${longWay(h) ? `<div class="hs-long" title="Ranked a little lower in Best birds">⚠ Long way round: ${h.drive.km} km by road to get ${h.dist.toFixed(1)} km away${h.drive.approx ? ". No mapped road reaches it, so it may be closer than this" : ""}.</div>` : ""}
        <div class="hs-adds">${verb}${bits.join(" · ") || "nothing new"}</div>${who}
        <button type="button" class="link-btn" data-hs-open="${esc(openKey)}" aria-expanded="${open}">${open ? "▾ Hide" : "▸ Show"} what's been reported here ${lookRange}</button>
        ${open ? hsDaysHTML(stop, h) : ""}</div></li>`;
    });
    html += `</ol>`;
    if (lim.min && st.maybe && st.maybe.length) {
      html += `<div class="hs-maybe"><p class="fine">Left out, but maybe closer than they look: these are within ${lim.km} km and over ${lim.min} min only by the nearest mapped road, which doesn't reach them. A track or trail missing from the map may get you there faster.</p><ul>${st.maybe.map((h) => `<li><a href="https://ebird.org/hotspot/${encodeURIComponent(h.locId)}" target="_blank" rel="noopener">${esc(h.name)}</a> <span class="fine">${h.dist.toFixed(1)} km away${driveHTML(h)} · ${h.n} species all-time</span></li>`).join("")}</ul></div>`;
    }
    if (plan.missedStarred.length) {
      html += `<p class="hs-miss">Not covered: ${plan.missedStarred.map((m) => `★ ${esc(m.bird.com)}${m.elsewhere.length ? ` (reported at ${esc(m.elsewhere[0])}${m.elsewhere.length > 1 ? ` and ${m.elsewhere.length - 1} more` : ""}; try visiting more hotspots)` : ` (not on any hotspot list within ${limitText(stop)})`}`).join("; ")}.</p>`;
    }
    html += `<p class="fine">From the ${plan.candidates} hotspots with the most species within ${limitText(stop)}, using each hotspot's all-time eBird list weighted by how likely each bird is around your date. Starred birds count most, then lifers${party.length > 1 ? (priorityList() ? ` (${esc(priorityList().name)}'s first)` : " (birds that are lifers for more of the party count more)") : ""}.${combined ? "" : " Switch to <b>Best combination</b> to plan several hotspots together."}</p>`;
  }
  return html + `</div>`;
}

const hotspotLayer = L.layerGroup().addTo(map);
let hotspotLayerKey = "";
function renderHotspotLayer() {
  const stop = stopById(state.selected);
  const r = stop && state.results.get(stop.id);
  let plan = null;
  if (stop && r && r.status === "done" && state.tab === "stop") plan = planHotspots(stop, r.data);
  const key = plan ? stop.id + hsVersion + lifeKey() + JSON.stringify(prefs) + plan.steps.map((s) => s.hotspot.locId).join(",") + JSON.stringify([state.trip.stars, state.trip.starFamilies]) : "";
  if (key === hotspotLayerKey) return;
  hotspotLayerKey = key;
  hotspotLayer.clearLayers();
  if (!plan) return;
  plan.steps.forEach((step, i) => {
    const h = step.hotspot;
    const icon = L.divIcon({ className: "pin-wrap", html: `<div class="hs-pin">${LETTERS[i]}</div>`, iconSize: [24, 24], iconAnchor: [12, 12] });
    const starAdds = step.adds.filter(isStarred).length;
    const lif = step.adds.filter(isLifer).length;
    L.marker([h.lat, h.lng], { icon, zIndexOffset: -100 })
      .bindTooltip(`<b>${LETTERS[i]}. ${esc(h.name)}</b><br>${starAdds ? `★ ${starAdds} starred · ` : ""}${lifeOn() ? `${lif} lifers` : `${step.adds.length} species`}${h.drive ? ` · ${h.drive.approx ? "~" : ""}${Math.round(h.drive.min)} min drive` : ""}`, { direction: "top", offset: [0, -10] })
      .bindPopup(`<b>${esc(h.name)}</b><br><a href="https://ebird.org/hotspot/${encodeURIComponent(h.locId)}" target="_blank" rel="noopener">Open on eBird ↗</a> · <a href="https://www.google.com/maps/dir/?api=1&origin=${stop.lat.toFixed(5)},${stop.lng.toFixed(5)}&destination=${(+h.lat).toFixed(5)},${(+h.lng).toFixed(5)}" target="_blank" rel="noopener">Directions ↗</a>`)
      .addTo(hotspotLayer);
  });
}

document.addEventListener("click", (e) => {
  const mode = e.target.closest("[data-hs-mode]");
  if (mode) { prefs.hsMode = mode.dataset.hsMode; savePrefs(); hsVersion++; render(); return; }
  const open = e.target.closest("[data-hs-open]");
  if (open) {
    const k = open.dataset.hsOpen;
    if (hsOpen.has(k)) hsOpen.delete(k);
    else {
      hsOpen.add(k);
      const [sid, loc] = k.split("|");
      const stop = stopById(sid), h = hsState.get(sid)?.candidates.find((c) => c.locId === loc);
      if (stop && h) loadHotspotDays(stop, h);
    }
    hsVersion++;
    render();
    return;
  }
  const again = e.target.closest("[data-hs-days-retry]");
  if (again) {
    const [sid, loc] = again.dataset.hsDaysRetry.split("|");
    const stop = stopById(sid), h = hsState.get(sid)?.candidates.find((c) => c.locId === loc);
    if (stop && h) loadHotspotDays(stop, h);
  }
});
document.addEventListener("change", (e) => {
  if (e.target.matches("[data-hs-sort]")) { prefs.hsSort = e.target.value; savePrefs(); hsVersion++; render(); }
});

// ------------------------------------------------------------------ previous / next stop
function stepStop(dir) {
  const stops = state.trip.stops;
  if (!stops.length) return;
  const i = Math.max(0, stopIndex(state.selected));
  const j = Math.min(stops.length - 1, Math.max(0, i + dir));
  if (j === i && stopIndex(state.selected) >= 0) return;
  selectStop(stops[j].id, true);
  map.panTo([stops[j].lat, stops[j].lng]);
  $("#tab-stop").scrollTop = 0;
}
document.addEventListener("keydown", (e) => {
  if (state.tab !== "stop" || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest("input, select, textarea, [contenteditable]") || document.querySelector("dialog[open]")) return;
  if (e.key === "ArrowLeft") { e.preventDefault(); stepStop(-1); }
  if (e.key === "ArrowRight") { e.preventDefault(); stepStop(1); }
});

function renderFindAll() {
  const bar = $("#findAll");
  const todo = state.trip.stops.filter(needsSearch);
  bar.hidden = !todo.length;
  if (!todo.length) return;
  const label = todo.length === state.trip.stops.length ? `all ${todo.length} stop${todo.length === 1 ? "" : "s"}` : `${todo.length} stop${todo.length === 1 ? "" : "s"} not yet searched`;
  const html = `<button class="primary" data-find-all>🔍 Find birds for ${label}</button><span class="fine">about ${todo.length * 25} eBird requests, fewer for anything looked up before</span>`;
  if (bar.dataset.html !== html) { bar.innerHTML = html; bar.dataset.html = html; }
}

// ------------------------------------------------------------------ trip checklist
/* A field checklist for the trip: species down the side in taxonomic order (grouped by
   family), one column per stop. Click a box to cycle ✓ → H → F → G → O → clear.
   Saved with the trip in trip.checklist:
     marks   {"code|stopId": "X" | "H" | "F" | "G" | "O"}
     names   {code: {com, sci}}   for every marked bird, so it never drops off the list
     extra   [{code, com, sci}]   species added by hand
     status  {code: "E" | "N" | "I" | "V" | "P"}  set by hand: endemic, native, introduced,
                                  vagrant, pelagic (older trips' endemic list becomes "E")
     tax     {code: [taxonOrder, family]}  from eBird, so reopening needs no requests */
function cleanChecklist(c) {
  c = c && typeof c === "object" ? c : {};
  const ok = { X: 1, H: 1, F: 1, G: 1, O: 1 };
  const obj = (o) => (o && typeof o === "object" && !Array.isArray(o) ? o : {});
  return {
    marks: Object.fromEntries(Object.entries(obj(c.marks)).filter(([, v]) => ok[v])),
    names: obj(c.names),
    extra: Array.isArray(c.extra) ? c.extra.filter((x) => x && typeof x.code === "string") : [],
    status: Object.assign(
      Object.fromEntries((Array.isArray(c.endemic) ? c.endemic : []).filter((x) => typeof x === "string").map((x) => [x, "E"])),
      Object.fromEntries(Object.entries(obj(c.status)).filter(([, v]) => ({ E: 1, N: 1, I: 1, V: 1, P: 1 })[v]))),
    tax: obj(c.tax),
    iucn: Object.fromEntries(Object.entries(obj(c.iucn)).filter(([, v]) => v === "" || ({ LC: 1, NT: 1, VU: 1, EN: 1, CR: 1, EW: 1, EX: 1, DD: 1 })[v])),
  };
}
/* IUCN Red List category per species, from Wikidata, saved with the trip in checklist.iucn. */
const IUCN_NAME = { LC: "Least Concern", NT: "Near Threatened", VU: "Vulnerable", EN: "Endangered", CR: "Critically Endangered", EW: "Extinct in the Wild", EX: "Extinct", DD: "Data Deficient" };
const THREATENED = new Set(["VU", "EN", "CR", "EW"]);
function iucnHTML(code) {
  const v = ckData().iucn[code];
  return v ? `<span class="iucn iucn-${v}" title="IUCN Red List: ${IUCN_NAME[v]} (via Wikidata)">${v}</span>` : "";
}
async function ensureIucn(list) {
  const c = ckData();
  const need = list.filter((sp) => !(sp.code in c.iucn) && sp.sci);
  if (!need.length || ck.iucnLoading) return;
  ck.iucnLoading = true;
  ck.iucnError = "";
  try {
    const sciOf = (sp) => sp.sci.trim().split(/\s+/).slice(0, 2).join(" ");
    const res = await api("/api/iucn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ names: need.map(sciOf) }) });
    for (const sp of need) c.iucn[sp.code] = res[sciOf(sp)] || "";
    markDirty();
  } catch (e) {
    ck.iucnError = e.message;
  }
  ck.iucnLoading = false;
  ck.version++;
  render();
}
const MARKS = ["", "X", "H", "F", "G", "O"];
const MARK_SHOW = { X: "✓", H: "H", F: "F", G: "G", O: "O" };
const MARK_NAME = { X: "seen", H: "heard only", F: "fly-by", G: "guide only", O: "others only" };
const YOURS = new Set(["X", "H", "F"]); // what counts toward your own list
const ck = { q: "", show: "all", lifers: false, version: 0, key: "", taxLoading: false, taxError: "", all: null, allLoading: false };

function ckData() {
  if (!state.trip.checklist) state.trip.checklist = cleanChecklist(null);
  return state.trip.checklist;
}

/** Every bird on the trip: predicted at any stop, added by hand, or already marked. */
function ckSpecies() {
  const c = ckData();
  const by = new Map();
  for (const stop of state.trip.stops) {
    const r = state.results.get(stop.id);
    if (r && r.status === "done" && r.data) for (const s of r.data.species) if (!by.has(s.code)) by.set(s.code, { code: s.code, com: s.com, sci: s.sci });
  }
  for (const s of c.extra) if (!by.has(s.code)) by.set(s.code, { code: s.code, com: s.com, sci: s.sci, extra: true });
  for (const [code, n] of Object.entries(c.names)) if (!by.has(code)) by.set(code, { code, com: n.com, sci: n.sci });
  return Array.from(by.values());
}

async function ensureTaxonomy(codes) {
  const c = ckData();
  const need = codes.filter((code) => !c.tax[code]);
  if (!need.length || ck.taxLoading) return;
  ck.taxLoading = true;
  ck.taxError = "";
  ck.version++;
  render();
  try {
    for (let i = 0; i < need.length; i += 100) {
      const part = need.slice(i, i + 100);
      const res = await limiter(() => api(`/api/ebird/ref/taxonomy/ebird?fmt=json&species=${encodeURIComponent(part.join(","))}`));
      for (const t of Array.isArray(res) ? res : []) c.tax[t.speciesCode] = [t.taxonOrder, t.familyComName || ""];
      for (const code of part) if (!c.tax[code]) c.tax[code] = [1e9, ""]; // not in eBird's taxonomy: list it last
    }
    markDirty();
  } catch (e) {
    ck.taxError = e.message;
  }
  ck.taxLoading = false;
  ck.version++;
  render();
}

function ckMark(code, stopId) { return ckData().marks[code + "|" + stopId] || ""; }
function ckRowMarks(code) { return state.trip.stops.map((s) => ckMark(code, s.id)).filter(Boolean); }
const STATUSES = ["", "E", "N", "I", "V", "P"];
const STATUS_NAME = { E: "Endemic", N: "Native", I: "Introduced", V: "Vagrant", P: "Pelagic" };
function ckStatus(code) { return ckData().status[code] || ""; }
function isEndemic(code) { return ckStatus(code) === "E"; }
function ckStatusHTML(code) {
  const s = ckStatus(code);
  return `<span class="ck-st st-${s || "0"}" data-ck-st="${esc(code)}" title="${s ? STATUS_NAME[s] + ". " : ""}Click: endemic → native → introduced → vagrant → pelagic. Right-click clears.">${s}</span>`;
}

function ckSorted() {
  const c = ckData();
  const tax = (sp) => (c.tax[sp.code] ? c.tax[sp.code][0] : 2e9);
  return ckSpecies().sort((a, b) => tax(a) - tax(b) || a.com.localeCompare(b.com));
}
function ckVisible(sp) {
  if (ck.lifers && !isLifer(sp)) return false;
  if (ck.q) {
    const q = ck.q.toLowerCase();
    if (!(sp.com || "").toLowerCase().includes(q) && !(sp.sci || "").toLowerCase().includes(q)) return false;
  }
  if (ck.show !== "all") {
    const any = ckRowMarks(sp.code).length > 0;
    if ((ck.show === "marked") !== any) return false;
  }
  return true;
}

function ckColHead(stop, i) {
  const day = dayNumber(stop);
  const d = stopDate(stop);
  const first = day ? `Day ${day}` : `Stop ${i + 1}`;
  // Angled labels spill to the right over the next headings, so each heading sits above the ones after it.
  return `<th class="ck-col" data-ck-stop="${esc(stop.id)}" style="z-index:${state.trip.stops.length - i + 3}" title="${esc(`${first}${d ? " · " + niceDate(d, true) : ""} · ${stop.name}`)}. Click to open this stop.">
    <div class="ck-ang"><span><b>${esc(first)}</b>${d ? ` ${esc(niceDate(d))}` : ""}</span></div><div class="ck-n" data-ck-n="${esc(stop.id)}"></div></th>`;
}

function renderChecklist() {
  const c = ckData();
  const stops = state.trip.stops;
  const key = JSON.stringify([stops.map((s) => [s.id, s.name, stopDate(s), state.results.get(s.id)?.status, state.results.get(s.id)?.sig]),
    lifeKey(), c.extra.map((x) => x.code), Object.keys(c.tax).length, Object.keys(c.iucn).length, ck.q, ck.show, ck.lifers, ck.version]);
  if (key === ck.key) return;
  ck.key = key;
  const wrap = $("#ckWrap");
  const list = ckSorted();
  if (!stops.length) { wrap.innerHTML = `<div class="empty ck-empty">Add some stops and click <b>Find birds</b>; their birds make up the checklist.</div>`; updateCkTotals(); return; }
  if (!list.length) { wrap.innerHTML = `<div class="empty ck-empty">No birds yet. Click <b>Find birds</b> for your stops (Itinerary tab), or add species with <b>＋ Add a species</b>.</div>`; updateCkTotals(); return; }
  const missing = list.filter((sp) => !c.tax[sp.code]).map((sp) => sp.code);
  if (missing.length && !ck.taxLoading && !ck.taxError) setTimeout(() => ensureTaxonomy(missing));
  if (list.some((sp) => !(sp.code in c.iucn)) && !ck.iucnLoading && !ck.iucnError) setTimeout(() => ensureIucn(list));
  const cols = stops.length + 2;
  let html = "";
  if (ck.taxLoading) html += `<p class="fine ck-note">Putting the birds in taxonomic order (from eBird)…</p>`;
  if (ck.taxError) html += `<p class="fine ck-note">Couldn't get the taxonomic order from eBird (${esc(ck.taxError)}), so some birds are listed A–Z at the end. <a data-ck-tax-retry>Try again</a></p>`;
  if (ck.iucnError) html += `<p class="fine ck-note">Couldn't get conservation status from Wikidata (${esc(ck.iucnError)}). <a data-ck-iucn-retry>Try again</a></p>`;
  html += `<table class="ck"><thead><tr><th class="ck-sp"><div class="ck-spin"><span class="ck-name">Species <span class="fine">(${list.length})</span></span><span class="ck-st-h" title="Endemic, Native, Introduced, Vagrant or Pelagic. You set this.">Status</span></div></th>${stops.map(ckColHead).join("")}<th class="ck-col ck-tot" title="How many days each bird was recorded"><div class="ck-ang"><span><b>Total</b></span></div><div class="ck-n"></div></th></tr></thead><tbody>`;
  let fam = null, shown = 0;
  for (const sp of list) {
    if (!ckVisible(sp)) continue;
    shown++;
    const t = c.tax[sp.code];
    const f = t ? (t[1] || "Other") : "Not sorted yet";
    if (f !== fam) { fam = f; html += `<tr class="ck-fam"><th colspan="${cols}"><span>${esc(f)}</span></th></tr>`; }
    const marks = ckRowMarks(sp.code);
    html += `<tr class="${isLifer(sp) ? "lifer" : ""}" data-code="${esc(sp.code)}">
      <th class="ck-sp"><div class="ck-spin"><span class="ck-name" title="${esc(sp.sci)}">${esc(sp.com)}</span>${iucnHTML(sp.code)}${liferTagHTML(sp)}${sp.extra && !marks.length ? `<button type="button" class="ck-del" data-ck-del="${esc(sp.code)}" title="Remove from the checklist">✕</button>` : ""}${ckStatusHTML(sp.code)}</div></th>
      ${stops.map((s) => { const m = ckMark(sp.code, s.id); return `<td class="ck-c m-${m || "0"}" data-ck="${esc(sp.code)}|${esc(s.id)}"${m ? ` title="${MARK_NAME[m]}"` : ""}>${m ? MARK_SHOW[m] : ""}</td>`; }).join("")}
      <td class="ck-t">${marks.length || ""}</td></tr>`;
  }
  html += `</tbody></table>`;
  if (!shown) html += `<div class="empty ck-empty">No birds match these filters.</div>`;
  wrap.innerHTML = html;
  updateCkTotals();
}

/** Column counts and the trip totals, updated in place so marking doesn't redraw the table. */
function updateCkTotals() {
  const c = ckData();
  const stops = state.trip.stops;
  const yours = new Set(), group = new Set();
  const perStop = new Map(stops.map((s) => [s.id, 0]));
  for (const [k, m] of Object.entries(c.marks)) {
    const [code, sid] = k.split("|");
    if (!perStop.has(sid)) continue;
    group.add(code);
    if (YOURS.has(m)) { yours.add(code); perStop.set(sid, perStop.get(sid) + 1); }
  }
  for (const [sid, n] of perStop) { const el = $(`[data-ck-n="${sid}"]`); if (el) el.textContent = n || ""; }
  const sp = ckSpecies();
  const byCode = new Map(sp.map((s) => [s.code, s]));
  const party = partyLists();
  let lif = "";
  if (party.length && yours.size) {
    const got = (l) => Array.from(yours).filter((code) => byCode.has(code) && lacks(l, byCode.get(code))).length;
    lif = ` · new lifers: ${party.map((l) => `${party.length > 1 ? esc(l.name) + " " : ""}<b>${got(l)}</b>`).join(" · ")}`;
  }
  const endN = Array.from(yours).filter(isEndemic).length;
  const thrN = Array.from(yours).filter((code) => THREATENED.has(c.iucn[code])).length;
  if (thrN) lif = ` · <b>${thrN}</b> threatened <span class="fine">(VU/EN/CR)</span>` + lif;
  $("#ckTotal").innerHTML = `<b>${yours.size}</b> species recorded${group.size > yours.size ? ` <span class="fine">(${group.size} with guide-only and others-only)</span>` : ""}${endN ? ` · <b>${endN}</b> endemic${endN === 1 ? "" : "s"}` : ""}${lif}`;
}

function ckCycle(td, back, clear = false) {
  const [code, sid] = td.dataset.ck.split("|");
  const c = ckData();
  const k = code + "|" + sid;
  if (clear && !c.marks[k]) return;
  const cur = MARKS.indexOf(c.marks[k] || "");
  const next = clear ? "" : MARKS[(cur + (back ? MARKS.length - 1 : 1)) % MARKS.length];
  if (next) c.marks[k] = next; else delete c.marks[k];
  if (next && !c.names[code]) {
    const sp = ckSpecies().find((s) => s.code === code);
    if (sp) c.names[code] = { com: sp.com, sci: sp.sci };
  }
  td.className = `ck-c m-${next || "0"}`;
  td.textContent = next ? MARK_SHOW[next] : "";
  td.title = next ? MARK_NAME[next] : "";
  const row = td.closest("tr");
  const n = ckRowMarks(code).length;
  $(".ck-t", row).textContent = n || "";
  const del = $(".ck-del", row);
  if (del && n) del.remove();
  updateCkTotals();
  markDirty();
}

/** Status box next to a bird's name: E → N → I → V → P → clear (back with shift, clear with right-click). */
function ckStatusCycle(el, back, clear = false) {
  const c = ckData(), code = el.dataset.ckSt;
  const cur = STATUSES.indexOf(c.status[code] || "");
  const next = clear ? "" : STATUSES[(cur + (back ? STATUSES.length - 1 : 1)) % STATUSES.length];
  if (next) c.status[code] = next; else delete c.status[code];
  el.outerHTML = ckStatusHTML(code);
  updateCkTotals();
  markDirty();
}
$("#checklist").addEventListener("mousedown", (e) => { if (e.target.closest("td.ck-c, [data-ck-st]") && (e.shiftKey || e.detail > 1)) e.preventDefault(); });
$("#checklist").addEventListener("contextmenu", (e) => {
  const td = e.target.closest("td.ck-c");
  const st = e.target.closest("[data-ck-st]");
  if (!td && !st) return; // the normal menu everywhere else
  e.preventDefault();
  if (td) ckCycle(td, false, true); // right-click clears the box
  else ckStatusCycle(st, false, true);
});
$("#checklist").addEventListener("click", (e) => {
  const td = e.target.closest("td.ck-c");
  if (td) { ckCycle(td, e.shiftKey); return; }
  const st = e.target.closest("[data-ck-st]");
  if (st) { ckStatusCycle(st, e.shiftKey); return; }
  const del = e.target.closest("[data-ck-del]");
  if (del) { const c = ckData(); c.extra = c.extra.filter((x) => x.code !== del.dataset.ckDel); markDirty(); render(); return; }
  const col = e.target.closest("[data-ck-stop]");
  if (col) { selectStop(col.dataset.ckStop, true); return; }
  if (e.target.closest("[data-ck-tax-retry]")) { ck.taxError = ""; ck.version++; render(); return; }
  if (e.target.closest("[data-ck-iucn-retry]")) { ck.iucnError = ""; ck.version++; render(); return; }
  const add = e.target.closest("[data-ck-add]");
  if (add) {
    const t = ck.all && ck.all.find((x) => x.speciesCode === add.dataset.ckAdd);
    if (t) {
      const c = ckData();
      if (!c.extra.some((x) => x.code === t.speciesCode)) c.extra.push({ code: t.speciesCode, com: t.comName, sci: t.sciName });
      c.tax[t.speciesCode] = [t.taxonOrder, t.familyComName || ""];
      $("#ckAdd").value = ""; $("#ckAddRes").hidden = true;
      markDirty(); render();
      toast(`Added ${t.comName}`);
    }
  }
});
$("#ckQ").addEventListener("input", (e) => { ck.q = e.target.value.trim(); render(); });
$("#ckShow").addEventListener("change", (e) => { ck.show = e.target.value; render(); });
$("#ckLifers").addEventListener("change", (e) => { ck.lifers = e.target.checked; render(); });

/* ＋ Add a species: search eBird's full species list (one download, saved 30 days). */
async function loadAllTaxonomy() {
  if (ck.all || ck.allLoading) return;
  ck.allLoading = true;
  ck.allError = "";
  showAddResults();
  if (state.tab === "lifelist") render();
  try {
    const res = await api("/api/ebird/ref/taxonomy/ebird?fmt=json&cat=species");
    ck.all = Array.isArray(res) ? res : [];
    llTaxCache = null;
  } catch (e) {
    ck.allError = e.message;
  }
  ck.allLoading = false;
  showAddResults();
  if (state.trip.starFamilies && state.trip.starFamilies.length) hsVersion++;
  if (state.tab === "lifelist" || state.tab === "hm-region" || prefs.view === "heatmap" || (state.trip.starFamilies && state.trip.starFamilies.length)) render();
}
function showAddResults() {
  const ul = $("#ckAddRes");
  const q = $("#ckAdd").value.trim().toLowerCase();
  if (!q) { ul.hidden = true; return; }
  ul.hidden = false;
  if (ck.allLoading) { ul.innerHTML = `<li class="fine">Loading eBird's species list (first time only)…</li>`; return; }
  if (ck.allError && !ck.all) { ul.innerHTML = `<li class="fine">${esc(ck.allError)}</li>`; return; }
  if (!ck.all) { loadAllTaxonomy(); return; }
  const have = new Set(ckSpecies().map((s) => s.code));
  const hits = ck.all.filter((t) => (t.comName || "").toLowerCase().includes(q) || (t.sciName || "").toLowerCase().includes(q))
    .sort((a, b) => (a.comName.toLowerCase().startsWith(q) ? 0 : 1) - (b.comName.toLowerCase().startsWith(q) ? 0 : 1) || a.taxonOrder - b.taxonOrder)
    .slice(0, 8);
  ul.innerHTML = hits.length ? hits.map((t) => have.has(t.speciesCode)
      ? `<li class="fine">${esc(t.comName)} (already listed)</li>`
      : `<li data-ck-add="${esc(t.speciesCode)}"><b>＋</b> ${esc(t.comName)} <i>${esc(t.sciName)}</i></li>`).join("")
    : `<li class="fine">No species match.</li>`;
}
$("#ckAdd").addEventListener("input", showAddResults);
$("#ckAdd").addEventListener("focus", () => { loadAllTaxonomy(); showAddResults(); });
$("#ckAdd").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { $("#ckAdd").value = ""; $("#ckAddRes").hidden = true; }
  if (e.key === "Enter") { const first = $("#ckAddRes [data-ck-add]"); if (first) first.click(); }
});
document.addEventListener("click", (e) => { if (!e.target.closest(".ck-add")) $("#ckAddRes").hidden = true; });

/* Export the checklist as a CSV (opens in Excel or Sheets). */
$("#ckCsv").addEventListener("click", () => {
  const c = ckData();
  const stops = state.trip.stops;
  const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const head = ["Family", "Common name", "Scientific name", "Status", "IUCN", "Lifer for",
    ...stops.map((s, i) => { const day = dayNumber(s); return `${day ? "Day " + day : "Stop " + (i + 1)} ${stopDate(s) || ""} ${s.name}`.trim(); }), "Days recorded"];
  const rows = [head.map(q).join(",")];
  for (const sp of ckSorted()) {
    const t = c.tax[sp.code];
    const marks = stops.map((s) => ckMark(sp.code, s.id));
    rows.push([t ? t[1] : "", sp.com, sp.sci, STATUS_NAME[ckStatus(sp.code)] || "", IUCN_NAME[c.iucn[sp.code]] || "", liferFor(sp).map((l) => l.name).join("; "),
      ...marks.map((m) => (m ? MARK_SHOW[m] : "")), marks.filter(Boolean).length || ""].map(q).join(","));
  }
  rows.push("", q("✓ seen · H heard only · F fly-by · G guide only · O others only"));
  const blob = new Blob(["\uFEFF" + rows.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = (state.trip.name || "trip").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") + "-checklist.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// ------------------------------------------------------------------ lifer heatmap
/* World (countries) -> click a country -> States/Provinces (subnational1).
   Uses eBird's product/spplist/{regionCode} (cached 30 days on disk) + lightweight
   Natural Earth / geoBoundaries polygons (cached 90 days on disk). Once cached,
   switching party members or toggling ★ Starred only recalculates instantly. */
const HM_RAMP = ["#f6ebc3", "#f2d084", "#eeab4d", "#e57f2d", "#d44d23", "#b2281e", "#7d1219"];
const hm = {
  map: null,
  polyLayer: null,
  markerLayer: null,
  worldGeo: null,
  worldRegions: null,        // [{code, name}] from eBird
  countryMeta: new Map(),    // countryCode -> {code, iso3, name}
  adm1Geo: new Map(),        // iso3 -> GeoJSON
  adm1Regions: new Map(),    // countryCode -> [{code, name}]
  spplists: new Map(),       // regionCode -> string[]
  spplistTs: new Map(),      // regionCode -> unix seconds cached
  centers: new Map(),        // regionCode -> [lat, lng] (fallback for unmatched polygons)
  featureLayers: new Map(),  // regionCode -> Leaflet layer
  level: "world",            // "world" | "country"
  country: null,             // {code, iso3, name}
  mode: "count",             // "count" | "pct"
  starredOnly: false,
  topOpen: true,
  loading: false,
  runId: 0,
  done: 0,
  total: 0,
  error: "",
  version: 0,
  renderKey: "",
  seenMemoKey: "",
  seenMemo: null,
};

function ensureHmMap() {
  if (hm.map) return;
  hm.map = L.map("hmMap", { zoomControl: true, worldCopyJump: true, minZoom: 2, maxZoom: 12 }).setView([20, 10], 2);
  L.tileLayer(ESRI + "Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 16,
    attribution: "Tiles &copy; Esri" + EBIRD_CREDIT + ' · boundaries <a href="https://www.naturalearthdata.com" target="_blank" rel="noopener">Natural Earth</a> / <a href="https://www.geoboundaries.org" target="_blank" rel="noopener">geoBoundaries</a>',
  }).addTo(hm.map);
  L.tileLayer(ESRI + "Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}", { maxZoom: 16, opacity: 0.75, pane: "overlayPane" }).addTo(hm.map);
  hm.polyLayer = L.layerGroup().addTo(hm.map);
  hm.markerLayer = L.layerGroup().addTo(hm.map);
}

function hmPartySeenSets() {
  const idx = llTaxIndex();
  if (!idx) return null;
  const key = lifeKey() + "|" + (ck.all ? ck.all.length : 0);
  if (key === hm.seenMemoKey && hm.seenMemo) return hm.seenMemo;
  const party = partyLists();
  const perList = party.map((l) => {
    const codes = new Set();
    for (const s of l.species || []) {
      const t = idx.bySci.get(binom(s.sci)) || idx.byCom.get(normCom(s.com));
      if (t && t.speciesCode) codes.add(t.speciesCode);
    }
    return { id: l.id, name: l.name, codes };
  });
  const pl = priorityList();
  const prio = pl ? perList.find((x) => x.id === pl.id) || null : null;
  hm.seenMemoKey = key;
  hm.seenMemo = { party: perList, prio };
  return hm.seenMemo;
}

function hmStats(regionCode) {
  const raw = hm.spplists.get(regionCode);
  if (!raw) return null;
  const idx = llTaxIndex();
  if (!idx) return null;
  const seenInfo = hmPartySeenSets();
  const directStars = hm.starredOnly ? new Set(state.trip.stars || []) : null;
  const starFams = hm.starredOnly ? new Set(state.trip.starFamilies || []) : null;
  const party = seenInfo ? seenInfo.party : [];
  const prio = seenInfo ? seenInfo.prio : null;
  let total = 0;
  let lifers = 0;
  const perPerson = party.length > 1 ? party.map((p) => ({ name: p.name, n: 0 })) : null;
  for (const code of raw) {
    const t = idx.byCode.get(code);
    if (!t) continue;
    if (hm.starredOnly && !directStars.has(code) && !starFams.has(t.familyComName || "")) continue;
    total++;
    if (!party.length) {
      lifers++;
    } else if (prio) {
      if (!prio.codes.has(code)) lifers++;
      if (perPerson) {
        for (let i = 0; i < party.length; i++) if (!party[i].codes.has(code)) perPerson[i].n++;
      }
    } else {
      let any = false;
      for (let i = 0; i < party.length; i++) {
        if (!party[i].codes.has(code)) {
          any = true;
          if (perPerson) perPerson[i].n++;
        }
      }
      if (any) lifers++;
    }
  }
  return { total, lifers, pct: total ? lifers / total : 0, perPerson };
}

function hmColor(val, max) {
  if (val == null) return "#e6e2d6";
  if (val <= 0 || max <= 0) return "#f3efe3";
  const ratio = hm.mode === "pct" ? Math.min(1, val / max) : Math.pow(Math.min(1, val / max), 0.7);
  const i = Math.min(HM_RAMP.length - 1, Math.floor(ratio * HM_RAMP.length));
  return HM_RAMP[i];
}

function hmNormAdmin(s, stripWords = false) {
  let out = String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/['’`]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  if (stripWords) {
    out = out.replace(/\b(state of|province of|department of|region of|republic of|autonomous|community of|comunidad de|comunidad|estado de|estado|departamento de|departamento|provincia de|provincia|region|province|state|department|prefecture|oblast|krai|governorate|district|county|parish|municipality|canton|voivodeship|voivodship|territory|federal|capital|metropolitan|city|division|commune|island|islands|special|administrative)\b/g, " ")
      .replace(/\s+/g, " ").trim();
  }
  return out;
}

function hmMatchAdm1(features, regions, countryCode) {
  const byCode = new Map(regions.map((r) => [r.code.toUpperCase(), r]));
  const byExact = new Map();
  const byLoose = new Map();
  for (const r of regions) {
    const e = hmNormAdmin(r.name, false);
    if (e && !byExact.has(e)) byExact.set(e, r);
    const l = hmNormAdmin(r.name, true);
    if (l && !byLoose.has(l)) byLoose.set(l, r);
  }
  const matched = new Map(); // feature index -> region
  const used = new Set();
  // Pass 1: exact ISO 3166-2 match
  features.forEach((f, i) => {
    const iso = (f.properties?.iso || "").toUpperCase().replace(/_/g, "-");
    const hit = byCode.get(iso) || (iso && !iso.includes("-") ? byCode.get(countryCode + "-" + iso) : null);
    if (hit) { matched.set(i, hit); used.add(hit.code); }
  });
  // Pass 2: exact normalized name
  features.forEach((f, i) => {
    if (matched.has(i)) return;
    const hit = byExact.get(hmNormAdmin(f.properties?.name, false));
    if (hit && !used.has(hit.code)) { matched.set(i, hit); used.add(hit.code); }
  });
  // Pass 3: stripped admin words / substring fallback
  features.forEach((f, i) => {
    if (matched.has(i)) return;
    const loose = hmNormAdmin(f.properties?.name, true);
    let hit = byLoose.get(loose);
    if (!hit && loose.length >= 4) {
      hit = regions.find((r) => !used.has(r.code) && (hmNormAdmin(r.name, true).includes(loose) || loose.includes(hmNormAdmin(r.name, true))));
    }
    if (hit && !used.has(hit.code)) { matched.set(i, hit); used.add(hit.code); }
  });
  const unmatched = regions.filter((r) => !used.has(r.code));
  return { matched, unmatched };
}

function hmSafeBounds(geoOrLayer) {
  const b = geoOrLayer.getBounds ? geoOrLayer.getBounds() : L.geoJSON(geoOrLayer).getBounds();
  if (!b || !b.isValid()) return null;
  if (b.getEast() - b.getWest() <= 200) return b;
  // Antimeridian-spanning country (e.g. US, Russia, NZ, Fiji): zoom to largest polygon ring.
  const gj = geoOrLayer.toGeoJSON ? geoOrLayer.toGeoJSON() : geoOrLayer;
  const feats = gj.type === "FeatureCollection" ? gj.features : [gj];
  let bestB = null, bestScore = -1;
  for (const f of feats) {
    const g = f.geometry;
    if (!g) continue;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
    for (const poly of polys) {
      const ring = poly[0] || [];
      if (!ring.length) continue;
      let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
      for (const [lng, lat] of ring) {
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
      if (maxLng - minLng > 180) continue;
      const area = (maxLng - minLng) * (maxLat - minLat);
      if (area > bestScore) { bestScore = area; bestB = L.latLngBounds([minLat, minLng], [maxLat, maxLng]); }
    }
  }
  return bestB || b;
}

async function hmHydrateCache(codes) {
  const need = codes.filter((c) => !hm.spplists.has(c));
  if (!need.length) return;
  try {
    const res = await api("/api/cached-spplists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ codes: need }),
    });
    const lists = (res && res.lists) || res || {};
    const ts = (res && res.timestamps) || {};
    for (const [c, list] of Object.entries(lists)) {
      if (Array.isArray(list)) {
        hm.spplists.set(c, list);
        if (ts[c]) hm.spplistTs.set(c, ts[c]);
      }
    }
    hm.version++;
  } catch (e) { /* ignore cache hydration errors */ }
}

async function hmFetchRegions(codes, { force = false } = {}) {
  const todo = force ? codes.slice() : codes.filter((c) => !hm.spplists.has(c));
  if (!todo.length) { hm.loading = false; hm.version++; renderHeatmap(); return; }
  const myRun = ++hm.runId;
  hm.loading = true;
  hm.error = "";
  hm.done = 0;
  hm.total = todo.length;
  hm.version++;
  renderHeatmap();
  let lastPaint = 0;
  const suffix = force ? "?refresh=1" : "";
  for (const code of todo) {
    if (hm.runId !== myRun) return;
    try {
      const list = await limiter(() => api(`/api/ebird/product/spplist/${encodeURIComponent(code)}${suffix}`));
      if (hm.runId !== myRun) return;
      hm.spplists.set(code, Array.isArray(list) ? list : []);
      hm.spplistTs.set(code, Math.floor(Date.now() / 1000));
    } catch (e) {
      if (hm.runId !== myRun) return;
      if (e.status === 401 || e.status === 400 || e.status === 429) {
        hm.error = e.message;
        hm.loading = false;
        hm.version++;
        renderHeatmap();
        return;
      }
      if (!force) hm.spplists.set(code, []);
    }
    hm.done++;
    const now = Date.now();
    if (now - lastPaint > 250 || hm.done === hm.total) {
      lastPaint = now;
      hm.version++;
      renderHeatmap();
    }
  }
  if (hm.runId !== myRun) return;
  hm.loading = false;
  hm.version++;
  renderHeatmap();
}

async function hmLoadFallbackCenters(regions, countryCode) {
  const todo = regions.filter((r) => !hm.centers.has(r.code));
  if (!todo.length) return;
  for (const r of todo) {
    if (hm.level !== "country" || hm.country?.code !== countryCode) return;
    try {
      const info = await limiter(() => api(`/api/ebird/ref/region/info/${encodeURIComponent(r.code)}`));
      if (hm.level !== "country" || hm.country?.code !== countryCode) return;
      const b = info && info.bounds;
      if (b && isFinite(b.minX) && isFinite(b.maxX) && isFinite(b.minY) && isFinite(b.maxY)) {
        hm.centers.set(r.code, [(b.minY + b.maxY) / 2, (b.minX + b.maxX) / 2]);
      } else {
        hm.centers.set(r.code, null);
      }
    } catch (e) {
      hm.centers.set(r.code, null);
    }
    hm.version++;
    renderHeatmap();
  }
}

async function enterHeatmap() {
  ensureHmMap();
  setTimeout(() => hm.map.invalidateSize());
  if (!ck.all && !ck.allLoading) loadAllTaxonomy();
  if (!hm.worldGeo) {
    hm.error = "";
    hm.version++;
    renderHeatmap();
    try {
      const [geo, regs] = await Promise.all([
        api("/api/boundaries/world"),
        api("/api/ebird/ref/region/list/country/world").catch(() => []),
      ]);
      hm.worldGeo = geo;
      hm.worldRegions = Array.isArray(regs) ? regs : [];
      const regByCode = new Map(hm.worldRegions.map((r) => [r.code.toUpperCase(), r.name]));
      for (const f of geo.features || []) {
        const p = f.properties || {};
        if (p.code) {
          hm.countryMeta.set(p.code, { code: p.code, iso3: p.iso3 || "", name: regByCode.get(p.code) || p.name || p.code });
        }
      }
      await hmHydrateCache(Array.from(hm.countryMeta.keys()));
    } catch (e) {
      hm.error = e.message || "Couldn't load world map boundaries.";
    }
    hm.version++;
  }
  renderHeatmap();
}

async function openHmCountry(code, bounds = null) {
  const meta = hm.countryMeta.get(code) || { code, iso3: "", name: code };
  hm.runId++;
  const myRun = hm.runId;
  hm.loading = false;
  hm.error = "";
  hm.level = "country";
  hm.country = meta;
  hm.version++;
  renderHeatmap();
  if (bounds && bounds.isValid()) {
    hm.map.fitBounds(bounds, { padding: [24, 24], maxZoom: 6 });
  }
  try {
    const [regs, geo] = await Promise.all([
      hm.adm1Regions.has(code)
        ? Promise.resolve(hm.adm1Regions.get(code))
        : api(`/api/ebird/ref/region/list/subnational1/${encodeURIComponent(code)}`).catch(() => []),
      meta.iso3
        ? (hm.adm1Geo.has(meta.iso3)
          ? Promise.resolve(hm.adm1Geo.get(meta.iso3))
          : api(`/api/boundaries/adm1/${encodeURIComponent(meta.iso3)}`).catch(() => ({ type: "FeatureCollection", features: [] })))
        : Promise.resolve({ type: "FeatureCollection", features: [] }),
    ]);
    if (hm.runId !== myRun || hm.level !== "country" || hm.country?.code !== code) return;
    hm.adm1Regions.set(code, Array.isArray(regs) ? regs : []);
    if (meta.iso3) hm.adm1Geo.set(meta.iso3, geo);
    const list = hm.adm1Regions.get(code);
    if (geo && geo.features && geo.features.length) {
      const gb = hmSafeBounds(geo);
      if (gb) hm.map.fitBounds(gb, { padding: [24, 24], maxZoom: 7 });
    }
    if (list.length) {
      await hmHydrateCache([code, ...list.map((r) => r.code)]);
      if (hm.runId !== myRun) return;
      hm.version++;
      renderHeatmap();
      const missing = [code, ...list.map((r) => r.code)].filter((c) => !hm.spplists.has(c));
      if (missing.length) hmFetchRegions(missing);
      const { unmatched } = hmMatchAdm1((geo && geo.features) || [], list, code);
      if (unmatched.length && unmatched.length <= 40) hmLoadFallbackCenters(unmatched, code);
    } else {
      await hmHydrateCache([code]);
      if (!hm.spplists.has(code)) hmFetchRegions([code]);
      else { hm.version++; renderHeatmap(); }
    }
  } catch (e) {
    if (hm.runId !== myRun) return;
    hm.error = e.message || "Couldn't load regions for " + meta.name;
    hm.version++;
    renderHeatmap();
  }
}

function hmBackToWorld() {
  hm.runId++;
  hm.loading = false;
  hm.error = "";
  hm.level = "world";
  hm.country = null;
  hm.version++;
  if (hm.map) hm.map.setView([20, 10], 2);
  renderHeatmap();
}

function hmPopupHTML(code, name, st) {
  const countHTML = st
    ? `<button type="button" class="link-btn hm-pop-lifers" data-hm-list="${esc(code)}" title="Show list in right panel">${st.lifers.toLocaleString()} ${hm.starredOnly ? "starred " : ""}${lifeOn() ? "possible lifers" : "species"} →</button> <span class="fine">of ${st.total.toLocaleString()}</span>`
    : `<span class="fine">Not loaded yet</span>`;
  return `<b>${esc(name)}</b><br>${countHTML}<br><a href="https://ebird.org/region/${encodeURIComponent(code)}" target="_blank" rel="noopener">Open on eBird ↗</a>`;
}

function hmRegionName(code) {
  if (hm.countryMeta.has(code)) return hm.countryMeta.get(code).name;
  for (const [cc, list] of hm.adm1Regions) {
    const hit = list.find((r) => r.code === code);
    if (hit) {
      const cn = hm.countryMeta.get(cc)?.name;
      return cn ? `${hit.name}, ${cn}` : hit.name;
    }
  }
  return code;
}

function openHmRegionList(code) {
  if (!code) return;
  hmReg.code = code;
  hmReg.name = hmRegionName(code);
  hmReg.lifersOnly = lifeOn();
  hmReg.starredOnly = hm.starredOnly;
  hmReg.minDays = 1;
  hmReg.q = "";
  hmReg.shellKey = hmReg.bodyKey = "";
  setTab("hm-region");
  $("#tab-hm-region").scrollTop = 0;
}

/** 24 sample dates: the 15th of each month over 2 full years, ending >60 days ago so eBird caches them permanently. */
function hmRegSampleDays() {
  const now = new Date();
  const days = [];
  for (let i = 0; i < 24; i++) {
    days.push(new Date(now.getFullYear(), now.getMonth() - 3 - i, 15));
  }
  return days;
}

async function loadHmRegionFreq(code) {
  if (!code) return;
  const prev = hmRegFreq.get(code);
  if (prev && prev.status === "loading") return;
  const days = hmRegSampleDays();
  const st = { status: "loading", done: 0, total: days.length, withData: 0, failed: 0, counts: new Map(), note: "", error: "", version: 0 };
  hmRegFreq.set(code, st);
  const bump = () => {
    st.version++;
    if (hmReg.code === code) renderHmRegionList();
  };
  bump();

  let authError = null;
  let loaded = 0;
  let failedDays = [];
  const fetchDay = (d) => limiter(async () => {
    if (hmRegFreq.get(code) !== st || authError) return;
    try {
      const obs = await api(`/api/ebird/data/obs/${encodeURIComponent(code)}/historic/${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}?cat=species&detail=simple`);
      if (Array.isArray(obs) && obs.length) {
        st.withData++;
        const seenToday = new Set();
        for (const o of obs) {
          if (!o.speciesCode || seenToday.has(o.speciesCode)) continue;
          seenToday.add(o.speciesCode);
          st.counts.set(o.speciesCode, (st.counts.get(o.speciesCode) || 0) + 1);
        }
      }
      loaded++;
    } catch (e) {
      if (e.status === 401 || e.status === 400) authError = e;
      failedDays.push(d);
    } finally {
      st.done = Math.min(st.total, loaded + failedDays.length);
      bump();
    }
  });

  await Promise.all(days.map(fetchDay));
  if (hmRegFreq.get(code) !== st) return;
  if (!authError && failedDays.length) {
    const retry = failedDays;
    failedDays = [];
    st.note = `eBird is busy. Retrying ${retry.length} day${retry.length === 1 ? "" : "s"} in 6s…`;
    st.done = loaded;
    bump();
    await new Promise((ok) => setTimeout(ok, 6000));
    if (hmRegFreq.get(code) !== st) return;
    st.note = "";
    await Promise.all(retry.map(fetchDay));
    if (hmRegFreq.get(code) !== st) return;
  }
  st.note = "";
  st.failed = failedDays.length;
  if (authError) {
    st.status = "error";
    st.error = authError.message || "Couldn't load sample days from eBird.";
  } else if (loaded < days.length * 0.5) {
    st.status = "error";
    st.error = `eBird is limiting requests right now (loaded ${loaded} of ${days.length} sample days). Wait a moment and try again.`;
  } else {
    st.status = "done";
    if (hmReg.code === code && st.withData > 0 && hmReg.minDays === 0) hmReg.minDays = 1;
  }
  bump();
}

function renderHmRegion() {
  const box = $("#hmRegion");
  if (!box) return;
  if (!hmReg.code) {
    box.innerHTML = `<div class="empty">Click a region's lifer count on the Heatmap to view its species here.</div>`;
    return;
  }
  const hasList = hm.spplists.has(hmReg.code);
  const taxReady = !!ck.all;
  const shellKey = hmReg.code + "|" + (hasList ? 1 : 0) + "|" + (taxReady ? 1 : 0) + "|" + (lifeOn() ? 1 : 0);
  if (shellKey !== hmReg.shellKey) {
    hmReg.shellKey = shellKey;
    hmReg.bodyKey = "";
    let html = `<div class="hm-reg-top">
      <button type="button" class="ghost small" id="hmRegBack">← Back</button>
      <a class="fine" style="margin:0" href="https://ebird.org/region/${encodeURIComponent(hmReg.code)}" target="_blank" rel="noopener">Open on eBird ↗</a>
    </div>
    <div class="sum"><h2>${esc(hmReg.name)}</h2></div>`;
    if (!taxReady || !hasList) {
      html += `<div class="loading-box">${!taxReady ? "Loading eBird species list…" : "Loading region species…"}</div>`;
      box.innerHTML = html;
      return;
    }
    html += `<div id="hmRegSum"></div>
      <div id="hmRegFreq"></div>
      <div class="hm-reg-filters">
        ${lifeOn() ? `<label class="toggle"><input type="checkbox" id="hmRegLifers" ${hmReg.lifersOnly ? "checked" : ""}> Lifers only</label>` : ""}
        <label class="toggle starred-toggle"><input type="checkbox" id="hmRegStarred" ${hmReg.starredOnly ? "checked" : ""}> ★ Starred only</label>
        <input id="hmRegSearch" type="search" placeholder="Find a bird or family…" value="${esc(hmReg.q)}" aria-label="Find a bird or family">
      </div>
      <div id="hmRegList"></div>`;
    box.innerHTML = html;
  }
  if (hasList && taxReady) renderHmRegionList();
}

function renderHmRegionList() {
  const sumEl = $("#hmRegSum");
  const freqEl = $("#hmRegFreq");
  const listEl = $("#hmRegList");
  if (!sumEl || !listEl) return;
  const freq = hmRegFreq.get(hmReg.code) || null;
  const bodyKey = JSON.stringify([
    hmReg.code, hmReg.lifersOnly, hmReg.starredOnly, hmReg.minDays, hmReg.q,
    lifeKey(), state.trip.stars, state.trip.starFamilies,
    hm.spplists.get(hmReg.code)?.length || 0,
    freq ? [freq.status, freq.done, freq.withData, freq.failed, freq.note, freq.error, freq.version] : null,
  ]);
  if (bodyKey === hmReg.bodyKey) return;
  hmReg.bodyKey = bodyKey;
  const idx = llTaxIndex();
  const raw = hm.spplists.get(hmReg.code) || [];
  const allSp = [];
  for (const code of raw) {
    const t = idx.byCode.get(code);
    if (t) allSp.push({ code: t.speciesCode, com: t.comName, sci: t.sciName, order: t.taxonOrder ?? 1e9, fam: t.familyComName || "Other" });
  }
  allSp.sort((a, b) => a.order - b.order || a.com.localeCompare(b.com));

  const hasFreq = !!(freq && freq.status === "done" && freq.withData > 0);
  const filteringVagrants = hasFreq && hmReg.minDays > 0;
  const baseSp = filteringVagrants ? allSp.filter((s) => (freq.counts.get(s.code) || 0) >= hmReg.minDays) : allSp;
  const hiddenVagrants = allSp.length - baseSp.length;

  const liferList = lifeOn() ? baseSp.filter(isLifer) : baseSp;
  const starredN = baseSp.filter(isStarred).length;
  const scopeWord = filteringVagrants ? "regular" : "all-time";
  const hiddenNote = filteringVagrants && hiddenVagrants > 0 ? ` · ${hiddenVagrants.toLocaleString()} vagrant/unrecorded hidden` : "";
  sumEl.innerHTML = (lifeOn()
    ? `<p class="big"><b>${liferList.length.toLocaleString()}</b>possible lifer${liferList.length === 1 ? "" : "s"}${liferWho()} <span class="ll-fam-tot">of ${baseSp.length.toLocaleString()} ${scopeWord}${hiddenNote}${starredN ? ` · <span class="ll-star-note">★ ${starredN} starred</span>` : ""}</span></p>` + perPersonHTML(baseSp)
    : `<p class="big plain"><b>${baseSp.length.toLocaleString()}</b>${scopeWord} species${hiddenNote ? ` <span class="ll-fam-tot">(${hiddenVagrants.toLocaleString()} vagrant/unrecorded hidden)</span>` : ""}${starredN ? ` <span class="ll-fam-tot">· <span class="ll-star-note">★ ${starredN} starred</span></span>` : ""}</p>`);

  if (freqEl) {
    if (!freq) {
      freqEl.innerHTML = `<div class="hm-reg-freq">
        <div class="hm-reg-freq-row">
          <button type="button" class="ghost small" id="hmRegSample">Filter out vagrants</button>
          <span class="fine">Samples 24 days across 2 years (1/month, cached locally) to drop historical strays.</span>
        </div>
      </div>`;
    } else if (freq.status === "loading") {
      const pctW = Math.max(3, Math.round((freq.done / Math.max(1, freq.total)) * 100));
      freqEl.innerHTML = `<div class="hm-reg-freq">
        <div class="fine">${freq.note ? esc(freq.note) : `Checking ${freq.total} sample days across 2 years… ${freq.done}/${freq.total}`}</div>
        <div class="progress"><i style="width:${pctW}%"></i></div>
      </div>`;
    } else if (freq.status === "error") {
      freqEl.innerHTML = `<div class="hm-reg-freq"><div class="msg bad" style="margin:0">${esc(freq.error)} <a id="hmRegSampleRetry">Try again</a></div></div>`;
    } else if (!freq.withData) {
      freqEl.innerHTML = `<div class="hm-reg-freq"><p class="fine" style="margin:0">No eBird checklists found on those ${freq.total} sample days for this region, so all-time species are shown.</p></div>`;
    } else {
      const miss = freq.failed ? ` ${freq.failed} day${freq.failed === 1 ? "" : "s"} couldn't be loaded (<a id="hmRegSampleRetry">retry</a>).` : "";
      freqEl.innerHTML = `<div class="hm-reg-freq done">
        <div class="hm-reg-freq-row">
          <label class="hm-reg-freq-lbl">Regularity
            <select id="hmRegMin" aria-label="Filter out vagrants by regularity">
              <option value="0" ${hmReg.minDays === 0 ? "selected" : ""}>All-time (include vagrants)</option>
              <option value="1" ${hmReg.minDays === 1 ? "selected" : ""}>Hide vagrants (1+ of ${freq.withData} days)</option>
              <option value="2" ${hmReg.minDays === 2 ? "selected" : ""}>Regular only (2+ of ${freq.withData} days)</option>
              <option value="4" ${hmReg.minDays === 4 ? "selected" : ""}>Common only (4+ of ${freq.withData} days)</option>
            </select>
          </label>
        </div>
        <p class="fine" style="margin:4px 0 0">Sampled 1 day/month over 2 years (${freq.withData} of ${freq.total} days had checklists).${miss}</p>
      </div>`;
    }
  }

  const q = hmReg.q.toLowerCase();
  let shown = baseSp;
  if (lifeOn() && hmReg.lifersOnly) shown = shown.filter(isLifer);
  if (hmReg.starredOnly) shown = shown.filter(isStarred);
  if (q) {
    shown = shown.filter((s) =>
      s.com.toLowerCase().includes(q) || s.sci.toLowerCase().includes(q) || s.fam.toLowerCase().includes(q));
  }
  if (!shown.length) {
    listEl.innerHTML = `<div class="empty">No birds match these filters.</div>`;
    return;
  }
  const byFam = new Map();
  for (const s of shown) {
    let arr = byFam.get(s.fam);
    if (!arr) { arr = []; byFam.set(s.fam, arr); }
    arr.push(s);
  }
  let html = "";
  for (const [fam, birds] of byFam) {
    const famStar = isFamilyStarred(fam);
    html += `<div class="hm-reg-fam ${famStar ? "starred" : ""}">
      <span>${esc(fam)}</span>
      <span class="hm-reg-fam-r"><span>${birds.length}</span><button type="button" class="star-btn ${famStar ? "on" : ""}" data-star-fam="${esc(fam)}" title="${famStar ? "Remove family from targets" : "Star family to prioritize as targets"}" aria-pressed="${famStar}">${famStar ? "★" : "☆"}</button></span>
    </div>
    <ul class="hm-reg-list">${birds.map((s) => {
      const direct = isDirectlyStarred(s);
      const byF = !direct && isStarredByFamily(s);
      const on = direct || byF;
      const tip = direct ? "Remove from targets" : byF ? `Target via starred family (${fam}). Click to also star this species.` : "Star as a target";
      const n = hasFreq ? (freq.counts.get(s.code) || 0) : null;
      const rateHTML = hasFreq
        ? `<span class="hm-reg-rate" title="Reported on ${n} of ${freq.withData} sample days across 2 years"><span class="hm-reg-n">${n}/${freq.withData}</span><span class="bar"><i style="width:${n ? Math.max(6, Math.round((n / freq.withData) * 100)) : 0}%"></i></span></span>`
        : "";
      return `<li class="${isLifer(s) ? "lifer" : ""} ${on ? "starred" : ""} ${hasFreq && n === 0 ? "hm-reg-miss" : ""}">
        <button type="button" class="star-btn ${on ? "on" : ""} ${byF ? "via-fam" : ""}" data-star="${esc(s.code)}" title="${esc(tip)}" aria-pressed="${on}">${on ? "★" : "☆"}</button>
        <div class="hm-reg-sp"><a href="https://ebird.org/species/${encodeURIComponent(s.code)}" target="_blank" rel="noopener">${esc(s.com)}</a>${liferTagHTML(s)}<div class="sci">${esc(s.sci)}</div></div>
        ${rateHTML}
      </li>`;
    }).join("")}</ul>`;
  }
  listEl.innerHTML = html;
}

$("#hmRegion").addEventListener("click", (e) => {
  if (e.target.closest("#hmRegBack")) { setTab(hmReg.prevTab || "trip"); return; }
  if (e.target.closest("#hmRegSample, #hmRegSampleRetry")) { e.preventDefault(); loadHmRegionFreq(hmReg.code); return; }
  const starFam = e.target.closest("[data-star-fam]");
  if (starFam) { e.preventDefault(); toggleStarFamily(starFam.dataset.starFam); }
});
$("#hmRegion").addEventListener("change", (e) => {
  if (e.target.id === "hmRegLifers") { hmReg.lifersOnly = e.target.checked; renderHmRegionList(); }
  if (e.target.id === "hmRegStarred") { hmReg.starredOnly = e.target.checked; renderHmRegionList(); }
  if (e.target.id === "hmRegMin") { hmReg.minDays = +e.target.value || 0; renderHmRegionList(); }
});
$("#hmRegion").addEventListener("input", (e) => {
  if (e.target.id === "hmRegSearch") { hmReg.q = e.target.value.trim(); renderHmRegionList(); }
});

function hmTooltipHTML(name, st, clickable) {
  if (!st) {
    return `<b>${esc(name)}</b><br><span class="hm-tip-sub">${clickable ? "Not loaded yet · click to open states" : "Not loaded yet"}</span>`;
  }
  const noun = hm.starredOnly
    ? (lifeOn() ? `starred lifer${st.lifers === 1 ? "" : "s"}` : `starred species`)
    : (lifeOn() ? `possible lifer${st.lifers === 1 ? "" : "s"}${liferWho()}` : "species");
  let html = `<b>${esc(name)}</b><br><span class="hm-tip-num">${st.lifers.toLocaleString()}</span> ${noun}`;
  if (lifeOn() && st.total) html += `<br><span class="hm-tip-sub">of ${st.total.toLocaleString()} ${hm.starredOnly ? "starred " : ""}species (${pct(st.pct)})</span>`;
  if (st.perPerson) {
    html += `<br><span class="hm-tip-sub">${st.perPerson.map((p) => `${esc(p.name)}: <b>${p.n.toLocaleString()}</b>`).join(" · ")}</span>`;
  }
  if (clickable) html += `<br><span class="hm-tip-sub">Click to view states / provinces</span>`;
  return html;
}

function renderHeatmap() {
  if (prefs.view !== "heatmap" || !hm.map) return;
  const key = JSON.stringify([
    hm.level, hm.country?.code, hm.mode, hm.starredOnly, hm.topOpen,
    hm.loading, hm.done, hm.total, hm.error, hm.version,
    lifeKey(), state.trip.stars, state.trip.starFamilies,
    ck.all ? ck.all.length : 0, ck.allLoading, ck.allError,
  ]);
  if (key === hm.renderKey) return;
  hm.renderKey = key;

  const isCountry = hm.level === "country" && hm.country;
  $("#hmBack").hidden = !isCountry;
  $("#hmTitle").textContent = isCountry ? hm.country.name : "World";
  $("#hmMode").value = hm.mode;
  $("#hmStarred").checked = hm.starredOnly;
  const ccBtn = $("#hmCountryCount");
  if (ccBtn) {
    const cst = isCountry ? hmStats(hm.country.code) : null;
    ccBtn.hidden = !cst;
    if (cst) {
      ccBtn.dataset.hmList = hm.country.code;
      ccBtn.textContent = `${cst.lifers.toLocaleString()} ${hm.starredOnly ? "starred " : ""}${lifeOn() ? "lifers" : "species"}`;
      ccBtn.title = `Show ${hm.country.name}'s ${lifeOn() ? "lifers" : "species"} list in the right panel`;
    }
  }

  // Determine the active regions & GeoJSON for the current level
  const regionList = isCountry
    ? (hm.adm1Regions.get(hm.country.code) || [])
    : Array.from(hm.countryMeta.values());
  const activeCodes = isCountry
    ? (regionList.length ? regionList.map((r) => r.code) : [hm.country.code])
    : Array.from(hm.countryMeta.keys());
  const loadedCodes = activeCodes.filter((c) => hm.spplists.has(c));
  const missingCount = activeCodes.length - loadedCodes.length;

  // Bar controls & status
  const loadBtn = $("#hmLoad");
  const refreshBtn = $("#hmRefresh");
  const stopBtn = $("#hmStop");
  const statusEl = $("#hmStatus");
  const progEl = $("#hmProgress");
  stopBtn.hidden = !hm.loading;
  progEl.hidden = !hm.loading;
  if (hm.loading && hm.total) {
    $("i", progEl).style.width = Math.max(3, Math.round((hm.done / hm.total) * 100)) + "%";
  }

  let oldestTs = Infinity;
  for (const c of loadedCodes) {
    const ts = hm.spplistTs.get(c);
    if (ts && ts < oldestTs) oldestTs = ts;
  }
  const cacheDate = isFinite(oldestTs)
    ? new Date(oldestTs * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
    : "";

  if (hm.error) {
    statusEl.className = "hm-status err";
    statusEl.textContent = hm.error;
  } else if (ck.allLoading) {
    statusEl.className = "hm-status";
    statusEl.textContent = "Loading eBird species list…";
  } else if (!hm.worldGeo) {
    statusEl.className = "hm-status";
    statusEl.textContent = "Loading world map…";
  } else if (hm.loading) {
    statusEl.className = "hm-status";
    statusEl.textContent = `Fetching ${hm.done} of ${hm.total} ${isCountry ? "states/provinces" : "countries"}…`;
  } else if (isCountry && !hm.adm1Regions.has(hm.country.code)) {
    statusEl.className = "hm-status";
    statusEl.textContent = `Loading regions for ${hm.country.name}…`;
  } else if (isCountry && !regionList.length) {
    statusEl.className = "hm-status";
    statusEl.textContent = "No states/provinces on eBird — showing country total.";
  } else if (loadedCodes.length) {
    statusEl.className = "hm-status";
    const countTxt = missingCount
      ? `${loadedCodes.length} of ${activeCodes.length} ${isCountry ? "regions" : "countries"} cached locally`
      : `${loadedCodes.length} ${isCountry ? "regions" : "countries"} cached locally`;
    statusEl.textContent = `${countTxt}${cacheDate ? ` (since ${cacheDate})` : ""}.${!isCountry ? " Click any country for states." : ""}`;
  } else {
    statusEl.className = "hm-status";
    statusEl.textContent = isCountry ? "" : "Click Load world to cache country species lists locally, or click any country to view its states.";
  }

  loadBtn.hidden = hm.loading || !hm.worldGeo || !missingCount || (isCountry && !hm.adm1Regions.has(hm.country.code));
  if (!loadBtn.hidden) {
    loadBtn.textContent = loadedCodes.length
      ? `Load missing (${missingCount})`
      : `Load ${isCountry ? "states" : "world"} (${missingCount})`;
  }
  refreshBtn.hidden = hm.loading || !hm.worldGeo || !loadedCodes.length || (isCountry && !hm.adm1Regions.has(hm.country.code));

  // Compute stats & max for color scaling
  const statsByCode = new Map();
  let maxVal = 0;
  for (const c of loadedCodes) {
    const st = hmStats(c);
    if (!st) continue;
    statsByCode.set(c, st);
    const v = hm.mode === "pct" ? st.pct : st.lifers;
    if (v > maxVal) maxVal = v;
  }

  // Draw polygons & fallback markers
  hm.polyLayer.clearLayers();
  hm.markerLayer.clearLayers();
  hm.featureLayers.clear();

  if (!isCountry && hm.worldGeo) {
    L.geoJSON(hm.worldGeo, {
      style: (f) => {
        const c = f.properties?.code;
        const st = statsByCode.get(c);
        const v = st ? (hm.mode === "pct" ? st.pct : st.lifers) : null;
        return {
          fillColor: hmColor(v, maxVal),
          fillOpacity: st ? 0.78 : 0.45,
          color: st ? "#6b624d" : "#a8a18e",
          weight: 0.9,
          dashArray: st ? null : "2 2",
        };
      },
      onEachFeature: (f, layer) => {
        const c = f.properties?.code;
        const meta = hm.countryMeta.get(c) || { code: c, iso3: f.properties?.iso3 || "", name: f.properties?.name || c };
        const st = statsByCode.get(c);
        hm.featureLayers.set(c, layer);
        layer.bindTooltip(hmTooltipHTML(meta.name, st, true), { sticky: true, className: "hm-tip" });
        layer.on("mouseover", () => layer.setStyle({ weight: 2, color: "#26302a", fillOpacity: st ? 0.9 : 0.65 }));
        layer.on("mouseout", () => layer.setStyle({ weight: 0.9, color: st ? "#6b624d" : "#a8a18e", fillOpacity: st ? 0.78 : 0.45 }));
        layer.on("click", () => openHmCountry(meta.code, hmSafeBounds(layer)));
      },
    }).addTo(hm.polyLayer);
  } else if (isCountry) {
    const geo = hm.country.iso3 ? hm.adm1Geo.get(hm.country.iso3) : null;
    if (regionList.length && geo && geo.features && geo.features.length) {
      const { matched, unmatched } = hmMatchAdm1(geo.features, regionList, hm.country.code);
      geo.features.forEach((f, idx) => {
        const reg = matched.get(idx);
        const st = reg ? statsByCode.get(reg.code) : null;
        const v = st ? (hm.mode === "pct" ? st.pct : st.lifers) : null;
        const layer = L.geoJSON(f, {
          style: {
            fillColor: hmColor(v, maxVal),
            fillOpacity: st ? 0.8 : 0.4,
            color: st ? "#5c5340" : "#a8a18e",
            weight: 1,
            dashArray: st ? null : "2 2",
          },
        });
        const label = reg ? reg.name : (f.properties?.name || "");
        if (reg) hm.featureLayers.set(reg.code, layer);
        layer.bindTooltip(hmTooltipHTML(label, st, false), { sticky: true, className: "hm-tip" });
        if (reg) {
          layer.bindPopup(hmPopupHTML(reg.code, reg.name, st));
        }
        layer.on("mouseover", () => layer.setStyle({ weight: 2.2, color: "#26302a", fillOpacity: st ? 0.92 : 0.6 }));
        layer.on("mouseout", () => layer.setStyle({ weight: 1, color: st ? "#5c5340" : "#a8a18e", fillOpacity: st ? 0.8 : 0.4 }));
        layer.addTo(hm.polyLayer);
      });
      // Fallback circle markers for any eBird subnational1 regions that didn't match a polygon
      for (const r of unmatched) {
        const pt = hm.centers.get(r.code);
        if (!pt) continue;
        const st = statsByCode.get(r.code);
        const v = st ? (hm.mode === "pct" ? st.pct : st.lifers) : null;
        const m = L.circleMarker(pt, {
          radius: 9,
          fillColor: hmColor(v, maxVal),
          fillOpacity: 0.9,
          color: "#26302a",
          weight: 1.5,
        });
        hm.featureLayers.set(r.code, m);
        m.bindTooltip(hmTooltipHTML(r.name, st, false), { className: "hm-tip" });
        m.bindPopup(hmPopupHTML(r.code, r.name, st));
        m.addTo(hm.markerLayer);
      }
    } else if (hm.worldGeo) {
      // No ADM1 polygons available: show country outline + circle markers for any regions with centers
      const cf = (hm.worldGeo.features || []).find((f) => f.properties?.code === hm.country.code);
      if (cf) {
        const st = !regionList.length ? statsByCode.get(hm.country.code) : null;
        const v = st ? (hm.mode === "pct" ? st.pct : st.lifers) : null;
        const cl = L.geoJSON(cf, {
          style: { fillColor: hmColor(v, maxVal), fillOpacity: st ? 0.78 : 0.25, color: "#5c5340", weight: 1.5 },
        }).bindTooltip(hmTooltipHTML(hm.country.name, st, false), { sticky: true, className: "hm-tip" });
        if (st) cl.bindPopup(hmPopupHTML(hm.country.code, hm.country.name, st));
        cl.addTo(hm.polyLayer);
      }
      for (const r of regionList) {
        const pt = hm.centers.get(r.code);
        if (!pt) continue;
        const st = statsByCode.get(r.code);
        const v = st ? (hm.mode === "pct" ? st.pct : st.lifers) : null;
        const m = L.circleMarker(pt, {
          radius: 9, fillColor: hmColor(v, maxVal), fillOpacity: 0.9, color: "#26302a", weight: 1.5,
        });
        hm.featureLayers.set(r.code, m);
        m.bindTooltip(hmTooltipHTML(r.name, st, false), { className: "hm-tip" });
        m.bindPopup(hmPopupHTML(r.code, r.name, st));
        m.addTo(hm.markerLayer);
      }
    }
  }

  // Legend
  const leg = $("#hmLegend");
  if (statsByCode.size) {
    leg.hidden = false;
    const title = hm.starredOnly
      ? (hm.mode === "pct" ? "% of starred targets" : (lifeOn() ? "Starred lifers" : "Starred species"))
      : (hm.mode === "pct" ? "% lifers of region" : (lifeOn() ? `Possible lifers${liferWho()}` : "Species recorded"));
    const mid = hm.mode === "pct" ? pct(maxVal / 2) : Math.round(maxVal / 2).toLocaleString();
    const top = hm.mode === "pct" ? pct(maxVal) : maxVal.toLocaleString();
    leg.innerHTML = `<div class="hm-leg-title">${title}</div>
      <div class="hm-leg-ramp">${HM_RAMP.map((c) => `<span style="background:${c}"></span>`).join("")}</div>
      <div class="hm-leg-ticks"><span>0</span><span>${mid}</span><span>${top}</span></div>
      ${missingCount ? `<div class="hm-leg-unloaded"><i></i>Not loaded yet</div>` : ""}`;
  } else {
    leg.hidden = true;
  }

  // Top regions panel
  const topEl = $("#hmTop");
  if (statsByCode.size) {
    topEl.hidden = false;
    const ranked = [];
    for (const [code, st] of statsByCode) {
      const name = isCountry
        ? (regionList.find((r) => r.code === code)?.name || hm.country.name)
        : (hm.countryMeta.get(code)?.name || code);
      const val = hm.mode === "pct" ? st.pct : st.lifers;
      if (val > 0 || !hm.starredOnly) ranked.push({ code, name, st, val });
    }
    ranked.sort((a, b) => b.val - a.val || b.st.lifers - a.st.lifers || a.name.localeCompare(b.name));
    const shown = ranked.slice(0, 15);
    topEl.innerHTML = `<div class="hm-top-h" data-hm-top-toggle><span>Top ${isCountry ? "regions" : "countries"}</span><span>${hm.topOpen ? "▾" : "▸"}</span></div>` +
      (hm.topOpen ? `<ol class="hm-top-list">${shown.length ? shown.map((x) => `<li title="${esc(x.name)}: ${x.st.lifers.toLocaleString()} of ${x.st.total.toLocaleString()}">
        <span class="hm-top-name" data-hm-drill="${esc(x.code)}" title="${isCountry ? "Zoom to region" : "Open states / provinces"}">${esc(x.name)}</span>
        <button type="button" class="hm-top-val" data-hm-list="${esc(x.code)}" title="Show possible lifers in right panel">${hm.mode === "pct" ? pct(x.st.pct) : x.st.lifers.toLocaleString()}</button>
      </li>`).join("") : `<li class="fine" style="padding:6px 10px">No matches</li>`}</ol>` : "");
  } else {
    topEl.hidden = true;
  }
}

$("#hmBack").addEventListener("click", hmBackToWorld);
$("#hmLoad").addEventListener("click", () => {
  const isCountry = hm.level === "country" && hm.country;
  const regs = isCountry ? (hm.adm1Regions.get(hm.country.code) || []) : null;
  const codes = isCountry
    ? (regs.length ? [hm.country.code, ...regs.map((r) => r.code)] : [hm.country.code])
    : Array.from(hm.countryMeta.keys());
  hmFetchRegions(codes);
});
$("#hmRefresh").addEventListener("click", async () => {
  const isCountry = hm.level === "country" && hm.country;
  if (isCountry) {
    const cc = hm.country.code;
    try {
      const freshRegs = await api(`/api/ebird/ref/region/list/subnational1/${encodeURIComponent(cc)}?refresh=1`);
      if (Array.isArray(freshRegs)) hm.adm1Regions.set(cc, freshRegs);
    } catch (e) { /* keep existing region list */ }
    const regs = hm.adm1Regions.get(cc) || [];
    const codes = regs.length ? [cc, ...regs.map((r) => r.code)] : [cc];
    if (codes.length > 50 && !confirm(`Re-fetch all ${codes.length} regions for ${hm.country.name} from eBird to update your local cache?`)) return;
    hmFetchRegions(codes, { force: true });
  } else {
    const codes = Array.from(hm.countryMeta.keys());
    if (!confirm(`Re-fetch all ${codes.length} countries from eBird to update your local cache? (Takes about 1–2 minutes.)`)) return;
    hmFetchRegions(codes, { force: true });
  }
});
$("#hmStop").addEventListener("click", () => {
  hm.runId++;
  hm.loading = false;
  hm.version++;
  renderHeatmap();
});
$("#hmMode").addEventListener("change", (e) => { hm.mode = e.target.value; renderHeatmap(); });
$("#hmStarred").addEventListener("change", (e) => { hm.starredOnly = e.target.checked; renderHeatmap(); });
$("#hmTop").addEventListener("click", (e) => {
  if (e.target.closest("[data-hm-top-toggle]")) { hm.topOpen = !hm.topOpen; renderHeatmap(); return; }
  const li = e.target.closest("[data-hm-drill]");
  if (!li) return;
  const code = li.dataset.hmDrill;
  const layer = hm.featureLayers.get(code);
  if (hm.level === "world") {
    openHmCountry(code, layer ? hmSafeBounds(layer) : null);
  } else if (layer) {
    if (layer.getBounds) hm.map.fitBounds(hmSafeBounds(layer), { padding: [40, 40], maxZoom: 7 });
    else if (layer.getLatLng) hm.map.panTo(layer.getLatLng());
    if (layer.openPopup) layer.openPopup();
  }
});

/* Map / Checklist / Heatmap switch for the big pane. */
function applyView() {
  const view = prefs.view === "checklist" || prefs.view === "heatmap" ? prefs.view : "map";
  $("#map").hidden = view !== "map";
  $("#checklist").hidden = view !== "checklist";
  $("#heatmap").hidden = view !== "heatmap";
  $(".view-float").hidden = view !== "map";
  $$("[data-view]").forEach((b) => { b.classList.toggle("on", b.dataset.view === view); b.setAttribute("aria-pressed", String(b.dataset.view === view)); });
  if (view === "checklist") { ck.key = ""; render(); }
  else if (view === "heatmap") enterHeatmap();
  else setTimeout(() => map.invalidateSize());
}
document.addEventListener("click", (e) => {
  const v = e.target.closest("[data-view]");
  if (!v) return;
  prefs.view = v.dataset.view;
  savePrefs();
  applyView();
});
applyView();
