/* GALPADI - Monitoring JS: data live + histori telemetry MQTT lokal/server */
const $ = (s, e = document) => e.querySelector(s);
let S = {};
let ESP32_CONNECTED = false;
let MDATE = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
})();
let MON_MODE = "avg";
let MON_ZONE = "A";
let MON_PERIOD = "day";
let chart = null;
let REMOTE_POINTS = [];
let REMOTE_CACHE_KEY = "";
let REMOTE_REQUEST_KEY = "";

const SENS_MON = [
  ["soil", "fas fa-droplet", "Soil Moisture", "%", 0],
  ["tds", "fas fa-layer-group", "TDS", " ppm", 0],
  ["ph", "fas fa-flask", "pH Air", "", 1],
  ["flow", "fas fa-water", "Flow Rate", " L/menit", 1],
  ["temp", "fas fa-temperature-half", "Suhu Udara", " °C", 1],
  ["hum", "fas fa-cloud-rain", "Kelembapan Udara", "%", 0]
];

function localDateKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`;
}

function parseDateKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function f(v, d = 1) {
  return (v == null || v === undefined || v === "" || Number.isNaN(+v)) ? "--" : (+v).toFixed(d).replace(".", ",");
}

function stat(k, v) {
  const result = GalpadiData.evaluateSensorStatus(k, v, GalpadiMQTT.state.actuators || {}, GalpadiData.getAutoParams());
  return [result.text, result.cls];
}

function toggleUserMenu() {
  const dropdown = $("#user-dropdown");
  if (dropdown) dropdown.classList.toggle("hide");
}

function logout() {
  ["galpadi_user", "galpadi_email", "galpadi_avatar", "token", "dev", "mqtt_topic"].forEach(k => localStorage.removeItem(k));
  sessionStorage.removeItem("token");
  fetch("/api/auth/logout", { method: "POST" }).finally(() => { location.href = "login.html"; });
}

window.onclick = function (event) {
  if (!event.target.closest("#user-chip-btn") && !event.target.closest("#user-dropdown")) {
    const dropdown = $("#user-dropdown");
    if (dropdown && !dropdown.classList.contains("hide")) dropdown.classList.add("hide");
  }
};

function initUserAndWeather() {
  const loggedUser = localStorage.getItem("galpadi_user") || "Roni Jaelani";
  if ($("#uname")) $("#uname").innerText = loggedUser;
  if ($("#uname2")) $("#uname2").innerText = loggedUser;
  if ($("#uname-dropdown")) $("#uname-dropdown").innerText = loggedUser;

  const days = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
  const months = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agt", "Sep", "Okt", "Nov", "Des"];
  const now = new Date();
  if ($("#w-day")) $("#w-day").innerText = days[now.getDay()];
  if ($("#w-date")) $("#w-date").innerText = `${now.getDate()} ${months[now.getMonth()]} ${now.getFullYear()}`;
}

function periodBounds() {
  const selected = parseDateKey(MDATE);
  let start = new Date(selected);
  let end = new Date(selected);

  if (MON_PERIOD === "week") {
    const mondayOffset = (selected.getDay() + 6) % 7;
    start.setDate(selected.getDate() - mondayOffset);
    end = new Date(start);
    end.setDate(start.getDate() + 7);
  } else if (MON_PERIOD === "month") {
    start = new Date(selected.getFullYear(), selected.getMonth(), 1);
    end = new Date(selected.getFullYear(), selected.getMonth() + 1, 1);
  } else {
    start.setHours(0, 0, 0, 0);
    end = new Date(start);
    end.setDate(start.getDate() + 1);
  }
  start.setHours(0, 0, 0, 0);
  end.setHours(0, 0, 0, 0);
  return { start, end };
}

function periodLabel() {
  const { start, end } = periodBounds();
  const fmt = d => d.toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" });
  if (MON_PERIOD === "day") return fmt(start);
  if (MON_PERIOD === "week") {
    const e = new Date(end); e.setDate(e.getDate() - 1);
    return `${fmt(start)} - ${fmt(e)}`;
  }
  return start.toLocaleDateString("id-ID", { month: "long", year: "numeric" });
}

function liveSensorForView() {
  if (MON_MODE === "zone" && MON_ZONE === "B") return {};
  return S;
}

function periodCacheKey() {
  const { start, end } = periodBounds();
  return `${start.getTime()}-${end.getTime()}`;
}

function mergeHistoryPoints(remotePoints, localPoints) {
  // Server menyimpan satu titik/menit; data lokal yang lebih baru menimpa titik menit yang sama.
  const byMinute = new Map();
  [...(remotePoints || []), ...(localPoints || [])].forEach(p => {
    if (!p || !Number.isFinite(+p.t)) return;
    byMinute.set(Math.floor(+p.t / 60000), p);
  });
  return Array.from(byMinute.values()).sort((a, b) => a.t - b.t);
}

function getPeriodPoints() {
  if (MON_MODE === "zone" && MON_ZONE === "B") return [];
  const { start, end } = periodBounds();
  const localPoints = GalpadiMQTT.history.range(start.getTime(), end.getTime(), true);
  const remotePoints = REMOTE_CACHE_KEY === periodCacheKey() ? REMOTE_POINTS : [];
  return mergeHistoryPoints(remotePoints, localPoints);
}

function loadRemoteHistory() {
  if (MON_MODE === "zone" && MON_ZONE === "B") {
    REMOTE_POINTS = [];
    REMOTE_CACHE_KEY = "";
    REMOTE_REQUEST_KEY = "";
    return;
  }
  const { start, end } = periodBounds();
  const key = periodCacheKey();
  if (REMOTE_CACHE_KEY === key || REMOTE_REQUEST_KEY === key) return;
  REMOTE_REQUEST_KEY = key;

  const url = `/api/telemetry?start=${encodeURIComponent(start.getTime())}&end=${encodeURIComponent(end.getTime())}&limit=30000`;
  fetch(url)
    .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
    .then(data => {
      // Abaikan respons lama bila user sudah berpindah periode sebelum request selesai.
      if (periodCacheKey() !== key) return;
      REMOTE_POINTS = Array.isArray(data.points) ? data.points : [];
      REMOTE_CACHE_KEY = key;
      REMOTE_REQUEST_KEY = "";
      renderMonitoring(false);
    })
    .catch(() => {
      if (REMOTE_REQUEST_KEY === key) REMOTE_REQUEST_KEY = "";
      // Cache lokal tetap dipakai bila server belum memiliki histori.
    });
}

function averageSensor(points) {
  const keys = ["soil", "tds", "ph", "flow", "temp", "hum"];
  const out = {};
  keys.forEach(k => {
    const vals = points.map(p => p && p.s ? +p.s[k] : NaN).filter(Number.isFinite);
    out[k] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  });
  return out;
}

function buildSeries(points) {
  const keys = ["soil", "tds", "ph", "flow", "temp", "hum"];
  const { start, end } = periodBounds();
  let labels = [];
  let buckets = [];

  if (MON_PERIOD === "day") {
    labels = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, "0")}:00`);
    buckets = Array.from({ length: 24 }, () => []);
    points.forEach(p => buckets[new Date(p.t).getHours()].push(p));
  } else if (MON_PERIOD === "week") {
    labels = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(start); d.setDate(start.getDate() + i);
      return d.toLocaleDateString("id-ID", { weekday: "short", day: "numeric", month: "numeric" });
    });
    buckets = Array.from({ length: 7 }, () => []);
    points.forEach(p => {
      const d = new Date(p.t);
      const idx = Math.floor((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - start) / 86400000);
      if (idx >= 0 && idx < 7) buckets[idx].push(p);
    });
  } else {
    const days = Math.round((end - start) / 86400000);
    labels = Array.from({ length: days }, (_, i) => String(i + 1));
    buckets = Array.from({ length: days }, () => []);
    points.forEach(p => {
      const d = new Date(p.t);
      const idx = d.getDate() - 1;
      if (idx >= 0 && idx < days) buckets[idx].push(p);
    });
  }

  const data = {};
  keys.forEach(k => {
    data[k] = buckets.map(bucket => {
      const vals = bucket.map(p => p && p.s ? +p.s[k] : NaN).filter(Number.isFinite);
      if (!vals.length) return null;
      return +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(k === "tds" ? 0 : 2);
    });
  });
  return { labels, data };
}

function setMode(m) {
  MON_MODE = m;
  if (m === "avg") MON_ZONE = "A";
  renderMonitoring();
}

function setZone(z) {
  MON_ZONE = z;
  renderMonitoring();
}

function setPeriod(p) {
  MON_PERIOD = p;
  renderMonitoring();
}

function renderMonitoring(fetchRemote = true) {
  initUserAndWeather();
  const viewSensor = liveSensorForView();
  const points = getPeriodPoints();
  const summary = averageSensor(points);
  const noZoneBSensor = MON_MODE === "zone" && MON_ZONE === "B";
  const periodName = MON_PERIOD === "day" ? "Harian" : MON_PERIOD === "week" ? "Mingguan" : "Bulanan";

  const autoPhase = GalpadiData.getAutoPhase();
  const autoParams = GalpadiData.getAutoParams(autoPhase);
  const monCard = ([k, faIcon, nm, unit, digits]) => {
    const rawVal = viewSensor[k];
    const val = rawVal != null ? f(rawVal, k === "ph" || k === "flow" || k === "temp" ? 1 : 0) : "--";
    const [lbl, css] = noZoneBSensor ? ["Sensor tidak tersedia", "gray"] : stat(k, rawVal);
    const maxScale = k === "ph" ? 14 : (k === "tds" ? 1500 : 100);
    const p = Math.max(0, Math.min(100, ((rawVal || 0) / maxScale) * 100));
    const color = css === "warn" ? "#F59E0B" : css === "gray" ? "#94A3B8" : "var(--g)";
    return `<div class="sensor-box" style="min-width:unset;">
      <div class="sensor-icon-wrap"><i class="${faIcon}"></i></div>
      <small>${nm}</small>
      <b>${val} <span style="font-size:11px;font-weight:400">${unit}</span></b>
      <div class="st-bar"><i style="width:${p}%;background:${color}"></i></div>
      <span class="st-txt" style="color:${color}">${lbl}</span>
      <div style="font-size:9px;color:var(--tx-light);margin-top:2px">${GalpadiData.autoRangeText(k, autoParams)}</div>
    </div>`;
  };

  const sensorWarning = noZoneBSensor
    ? `<div class="sensor-unavailable"><i class="fas fa-circle-info"></i><div><b>Sensor Zona B tidak tersedia</b><span>Zona B tidak memiliki sensor, sehingga data otomatis dan tren sensor Zona B tidak dibuat dari data Zona A. Kontrol manual Zona B tetap dapat digunakan.</span></div></div>`
    : "";

  $("#mon-view").innerHTML = `
    <div id="esp32-status" style="${ESP32_CONNECTED ? "display:none" : "display:flex"};align-items:center;gap:10px;background:#FEF3C7;border:1px solid #FDE68A;border-radius:12px;padding:12px 14px;margin-bottom:4px;">
      <i class="fas fa-wifi" style="color:#D97706;font-size:18px;"></i>
      <div><b style="font-size:12px;color:#92400E;display:block;">ESP32 Tidak Terhubung</b><span style="font-size:11px;color:#B45309;">Menunggu telemetry sensor dari perangkat.</span></div>
    </div>

    <div class="card">
      <div>
        <div class="title" style="margin:0"><i class="fas fa-chart-column" style="color:var(--b)"></i> Monitoring Tanaman</div>
        <div class="sub" style="margin:3px 0 0">${MON_MODE === "avg" ? "Pantau data sensor sistem secara real-time." : `Memantau kondisi Zona ${MON_ZONE}.`} Status Normal/Perlu diperhatikan memakai parameter Automatic Mode fase <b>${autoPhase}</b>.</div>
      </div>
      <div class="row" style="margin-top:12px;gap:8px;">
        <div class="toggle-pill ${MON_MODE === "avg" ? "active" : ""}" onclick="setMode('avg')"><i class="fas fa-chart-line"></i> Rata-rata</div>
        <div class="toggle-pill ${MON_MODE === "zone" ? "active" : ""}" onclick="setMode('zone')"><i class="fas fa-layer-group"></i> Per Zona</div>
      </div>
      ${MON_MODE === "zone" ? `
        <div style="margin-top:12px;padding-top:10px;border-top:1px solid #E2E8F0;">
          <small style="display:block;margin-bottom:8px;font-weight:600;color:var(--b)">Pilih Zona Budidaya:</small>
          <div style="display:flex;gap:8px;">
            <button class="zone-btn ${MON_ZONE === "A" ? "active" : ""}" onclick="setZone('A')"><i class="fas fa-seedling"></i> Zona A <span>(Galon 1 - 4)</span></button>
            <button class="zone-btn ${MON_ZONE === "B" ? "active" : ""}" onclick="setZone('B')"><i class="fas fa-seedling"></i> Zona B <span>(Galon 5 - 8)</span></button>
          </div>
        </div>` : ""}
      ${sensorWarning}
    </div>

    <div class="grid g3">
      ${SENS_MON.map(monCard).join("")}
    </div>

    <div class="card" style="margin-top:16px">
      <div class="trend-head">
        <div>
          <div class="title" style="margin:0"><i class="fas fa-wave-square" style="color:var(--b)"></i> Tren Parameter ${MON_MODE === "zone" ? `(Zona ${MON_ZONE})` : "(Sistem)"}</div>
          <div class="sub" style="margin:3px 0 0">Pilih tanggal acuan dan periode tren yang ingin ditampilkan.</div>
        </div>
        <div class="trend-date"><i class="fas fa-calendar-days"></i><input type="date" id="trend-date" value="${MDATE}" max="${localDateKey()}"></div>
      </div>
      <div class="period-tabs">
        <button class="${MON_PERIOD === "day" ? "active" : ""}" onclick="setPeriod('day')">Harian</button>
        <button class="${MON_PERIOD === "week" ? "active" : ""}" onclick="setPeriod('week')">Mingguan</button>
        <button class="${MON_PERIOD === "month" ? "active" : ""}" onclick="setPeriod('month')">Bulanan</button>
      </div>
      <div class="period-label"><i class="fas fa-calendar-check"></i> ${periodLabel()}</div>
      <div style="position:relative;height:220px;width:100%;"><canvas id="ch"></canvas></div>
      <div class="chart-legend">
        <span><i style="background:#8B5A2B"></i> Soil Moisture</span><span><i style="background:#1E90FF"></i> TDS</span>
        <span><i style="background:#9B4DFF"></i> pH</span><span><i style="background:#FFA500"></i> Flow</span>
        <span><i style="background:#E53935"></i> Suhu</span><span><i style="background:#3B82F6"></i> Kelembapan</span>
      </div>
      ${!points.length ? `<div class="history-empty"><i class="fas fa-database"></i> Belum ada histori telemetry pada periode ini. Grafik akan terisi dari data ESP32 yang tersimpan saat web menerima telemetry.</div>` : ""}
    </div>

    <div class="card">
      <div class="row" style="margin-bottom:4px">
        <div class="title" style="margin:0"><i class="fas fa-clipboard-list" style="color:var(--b)"></i> Ringkasan ${periodName}</div>
        <span class="summary-period">${periodLabel()}</span>
      </div>
      <div class="sub" style="margin:0 0 12px">Nilai pada tabel merupakan rata-rata data yang tersedia pada periode terpilih.</div>
      <div class="tbl"><table>
        <thead><tr><th>Parameter</th><th>Nilai Rata-rata</th><th>Status</th></tr></thead>
        <tbody>${SENS_MON.map(s => {
          const k = s[0];
          const v = noZoneBSensor ? null : summary[k];
          const [label, cls] = noZoneBSensor ? ["Sensor tidak tersedia", "gray"] : stat(k, v);
          const color = cls === "warn" ? "#F59E0B" : cls === "gray" ? "#64748B" : "var(--g)";
          return `<tr>
            <td><div style="display:flex;align-items:center;gap:8px;"><i class="${s[1]}" style="color:var(--g)"></i><span>${s[2]}</span></div></td>
            <td><b>${f(v, s[4])}${v == null ? "" : s[3]}</b></td>
            <td><div style="display:flex;align-items:center;gap:6px;"><span class="dot-status" style="background:${color}"></span><span style="color:${color};font-weight:500">${label}</span></div></td>
          </tr>`;
        }).join("")}</tbody>
      </table></div>
    </div>`;

  const dateInput = $("#trend-date");
  if (dateInput) dateInput.onchange = e => { MDATE = e.target.value || localDateKey(); renderMonitoring(); };
  renderChart(points);
  if (fetchRemote) loadRemoteHistory();
}

function renderChart(points) {
  if (chart) chart.destroy();
  const canvas = $("#ch");
  if (!canvas) return;
  const series = buildSeries(points);
  const defs = [
    ["soil", "Soil Moisture (%)", "#8B5A2B"],
    ["tds", "TDS (ppm)", "#1E90FF"],
    ["ph", "pH", "#9B4DFF"],
    ["flow", "Flow (L/mnt)", "#FFA500"],
    ["temp", "Suhu (°C)", "#E53935"],
    ["hum", "Kelembapan (%)", "#3B82F6"]
  ];

  chart = new Chart(canvas, {
    type: "line",
    data: {
      labels: series.labels,
      datasets: defs.map(([key, label, color]) => ({
        label,
        data: series.data[key],
        borderColor: color,
        backgroundColor: color,
        tension: 0.28,
        pointRadius: MON_PERIOD === "month" ? 1.5 : 2,
        pointHoverRadius: 4,
        spanGaps: true,
        borderWidth: 1.7
      }))
    },
    options: {
      animation: false,
      animations: {},
      transitions: { active: { animation: { duration: 0 } } },
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: false } },
      scales: {
        y: { beginAtZero: true, grid: { color: "#F1F5F9" }, ticks: { font: { size: 9 } } },
        x: { grid: { display: false }, ticks: { font: { size: 9 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 12 } }
      }
    }
  });
}

function setEsp32Status(connected) {
  ESP32_CONNECTED = connected;
  const indicator = $("#esp32-status");
  if (indicator) indicator.style.display = connected ? "none" : "flex";
}

S = {};
renderMonitoring();

function connectWs() {
  GalpadiMQTT.on("telemetry", ({ sensor }) => {
    S = Object.assign({}, sensor);
    setEsp32Status(true);
    renderMonitoring();
  });
  GalpadiMQTT.on("connection", ({ deviceOnline }) => {
    setEsp32Status(Boolean(deviceOnline));
    if (!deviceOnline) renderMonitoring();
  });
}
connectWs();
window.addEventListener("galpadi-auto-params-updated", () => renderMonitoring(false));
window.addEventListener("storage", e => {
  if (e.key === "galpadi_phase" || (e.key && e.key.startsWith("galpadi_params_"))) renderMonitoring(false);
});

// Perbarui grafik ketika periode saat ini berganti hari tanpa refresh halaman.
setInterval(() => { if (document.visibilityState !== "visible") return; const now = localDateKey(); if (MDATE !== now && MON_PERIOD === "day" && MDATE === localDateKey(new Date(Date.now()-60000))) { MDATE=now; renderMonitoring(); } }, 30000);
