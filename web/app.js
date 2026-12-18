/* GALPADI - Dashboard JS */
const $ = (s, e = document) => e.querySelector(s);
let S = {};
let ST = { pa: 0, pn: 0, sw: 0, sn: 0, za: 0, zb: 0 };
let DEVICE_ONLINE = false;
let BROKER_ONLINE = false;
let LAST_SEEN = 0;

function f(v, d = 1) {
  return (v == null || v === "") ? "-" : (+v).toFixed(d).replace(".", ",");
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

  const now = new Date();
  const days = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
  const months = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agt", "Sep", "Okt", "Nov", "Des"];
  if ($("#w-day")) $("#w-day").innerText = days[now.getDay()];
  if ($("#w-date")) $("#w-date").innerText = `${now.getDate()} ${months[now.getMonth()]} ${now.getFullYear()}`;
}

function stat(k, v) {
  const result = GalpadiData.evaluateSensorStatus(k, v, ST, GalpadiData.getAutoParams());
  return [result.text, result.cls];
}

function statusBadge(on) {
  return `<span class="badge ${on ? "" : "gray"}">${on ? "ON" : "OFF"}</span>`;
}

function formatSeen(ts) {
  if (!ts) return "Belum ada data";
  const d = new Date(ts);
  return d.toLocaleString("id-ID", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function activityText(log) {
  if (log.output) {
    const mode = log.mode === "auto" ? " · Otomatis" : log.mode === "manual" ? " · Manual" : "";
    return `${GalpadiData.outputLabel(log.output)} ${log.state}${mode}`;
  }
  const action = log.action === "water" ? "Pompa Air" : log.action === "nutrient" ? "Pompa Nutrisi" : "Output";
  const zone = log.zone === "A" ? "Zona A" : log.zone === "B" ? "Zona B" : "Semua Zona";
  return `${action} ${log.state} - ${zone}`;
}

function activityTime(ts) {
  return new Date(ts).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }).replace(".", ":");
}

function renderEmpty(icon, text) {
  return `<div class="empty-state"><i class="fas ${icon}"></i><span>${text}</span></div>`;
}

function renderDashboard() {
  initUserAndWeather();
  const crop = GalpadiData.getCropInfo(new Date());
  const todayKey = GalpadiData.dateKey();
  const todaySchedule = GalpadiData.loadActivities(todayKey, true)
    .sort((a, b) => String(a.start).localeCompare(String(b.start)));
  const controlLog = GalpadiData.getTodayControlLog().slice(0, 8);

  const sCard = (k, nm, faIcon, unit, range) => {
    const val = S[k] != null ? f(S[k], k === "ph" || k === "flow" || k === "temp" ? 1 : 0) : "-";
    const [lbl, css] = stat(k, S[k]);
    const maxScale = k === "ph" ? 14 : (k === "tds" ? 1500 : 100);
    const p = Math.max(0, Math.min(100, ((S[k] || 0) / maxScale) * 100));
    const color = css === "warn" ? "#F59E0B" : css === "gray" ? "#94A3B8" : "var(--g)";
    return `<div class="sensor-box">
      <div class="sensor-icon-wrap"><i class="${faIcon}"></i></div>
      <small>${nm}</small>
      <b>${val} <span style="font-size:10px;font-weight:400">${unit}</span></b>
      <div class="st-bar"><i style="width:${p}%;background:${color}"></i></div>
      <span class="st-txt" style="color:${color}">${lbl}</span>
      <div style="font-size:9px;color:var(--tx-light);margin-top:2px">${GalpadiData.autoRangeText(k, GalpadiData.getAutoParams())}</div>
    </div>`;
  };

  const relayRows = [
    ["fas fa-faucet-drip", "Pompa Air", ST.pa],
    ["fas fa-flask-vial", "Pompa Nutrisi", ST.pn],
    ["fas fa-water", "Solenoid Air", ST.sw],
    ["fas fa-vial", "Solenoid Nutrisi", ST.sn],
    ["fas fa-seedling", "Solenoid Zona A", ST.za],
    ["fas fa-seedling", "Solenoid Zona B", ST.zb]
  ].map(([icon, label, on]) => `
    <div class="system-row">
      <div><i class="${icon}"></i><span>${label}</span></div>
      ${statusBadge(Boolean(on))}
    </div>`).join("");

  const connectionBadge = DEVICE_ONLINE
    ? `<div class="badge">● Online</div>`
    : `<div class="badge red">● Offline</div>`;
  const systemMsg = DEVICE_ONLINE
    ? `<div class="system-message ok"><i class="fas fa-circle-check"></i><div><b>Perangkat terhubung</b><small>Status relay mengikuti data ESP32 secara real-time.</small></div></div>`
    : `<div class="system-message offline"><i class="fas fa-triangle-exclamation"></i><div><b>Perangkat belum terhubung</b><small>${BROKER_ONLINE ? "Broker tersambung, menunggu ESP32." : "Menunggu koneksi MQTT."}</small></div></div>`;

  const recentHtml = controlLog.length
    ? `<ul class="timeline-list">${controlLog.map((log, i) => `
        <li>
          <div class="t-dot ${log.result === "success" ? "green" : "yellow"}"></div>
          <span class="t-time">${activityTime(log.timestamp)}</span>
          <span class="t-text">${activityText(log)}</span>
        </li>`).join("")}</ul>`
    : renderEmpty("fa-clock-rotate-left", "Belum ada aktivitas kontrol. Log akan terisi setelah user menjalankan kontrol perangkat.");

  const scheduleHtml = todaySchedule.length
    ? `<ul class="schedule-list">${todaySchedule.slice(0, 5).map(item => {
        const st = GalpadiData.getActivityStatus(item);
        return `<li>
          <div class="sch-dot ${st.cls === "green" ? "green" : st.cls === "blue" ? "blue" : "gray"}"></div>
          <span class="sch-time">${item.start}</span>
          <span class="sch-text">${item.title}</span>
          <span class="schedule-status ${st.cls}">${st.text}</span>
        </li>`;
      }).join("")}</ul>`
    : renderEmpty("fa-calendar-plus", "Belum ada kegiatan untuk hari ini. Tambahkan atau atur kegiatan dari menu Calendar.");

  $("#dash-view").innerHTML = `
    <div class="card row tanaman-main">
      <div style="display:flex;gap:12px;align-items:center;">
        <div class="tanaman-icon-wrap"><i class="fas fa-seedling"></i></div>
        <div>
          <small style="color:var(--b)">Jumlah Tanaman</small>
          <h2>8 <small style="font-size:14px;font-weight:400;">galon</small></h2>
        </div>
      </div>
      <div class="badge">Aktif</div>
    </div>

    <div class="grid g2">
      <div class="card">
        <div class="title" style="margin-bottom:12px"><i class="fas fa-plant-wilt" style="color:var(--g)"></i> Umur Tanaman</div>
        <div style="display:flex;gap:12px;align-items:flex-start;">
          <img src="assets/Proses ${crop.phaseGroup}.png" class="img-padi-small" alt="${crop.phaseGroup}" onerror="this.style.display='none'">
          <div style="flex:1;min-width:0;">
            <small style="color:var(--g);font-weight:600;font-size:10px">Progress Pertumbuhan - ${crop.season.code}</small>
            <h2 style="color:var(--g);font-size:22px;margin:2px 0 6px">${crop.configured ? crop.progress + "%" : "—"}</h2>
            <div class="progress-bar" style="margin:0 0 10px"><i style="width:${crop.progress}%"></i></div>
            <div class="info-row"><i class="fas fa-spa text-g"></i><div><small>Fase</small><br><b>${crop.phase}</b></div></div>
            <div class="info-row"><i class="fas fa-calendar-days text-g"></i><div><small>Umur</small><br><b>${crop.configured ? (crop.hst+" HST") : "Belum diatur"}</b></div></div>
            <div class="info-row"><i class="fas fa-calendar-check text-g"></i><div><small>Tanggal tabur benih</small><br><b>${crop.configured ? GalpadiData.formatDate(crop.seedDate) : "Atur di Calendar"}</b></div></div>
            <div class="season-note"><i class="fas fa-leaf"></i><span>${crop.season.name}: ${crop.season.note}</span></div>
          </div>
        </div>
      </div>

      <div class="card system-card">
        <div class="row" style="margin-bottom:10px;">
          <div class="title" style="margin:0"><i class="fas fa-sliders" style="color:var(--b)"></i> Status Sistem</div>
          ${connectionBadge}
        </div>
        <div class="system-grid">${relayRows}</div>
        ${systemMsg}
      </div>
    </div>

    <div class="card">
      <div class="row" style="margin-bottom:12px">
        <div class="title" style="margin:0"><i class="fas fa-chart-line" style="color:var(--b)"></i> Data Sensor Terkini</div>
        <small style="color:var(--tx-light);font-size:10px">Update: ${formatSeen(LAST_SEEN)}</small>
      </div>
      <div class="grid g-sensor">
        ${sCard("soil", "Soil Moisture", "fas fa-droplet", "%", "")}
        ${sCard("ph", "pH Air", "fas fa-flask", "", "5,5 - 6,5")}
        ${sCard("tds", "TDS", "fas fa-layer-group", "ppm", "")}
        ${sCard("flow", "Flow Rate", "fas fa-water", "L/menit", "")}
        ${sCard("temp", "Suhu", "fas fa-temperature-half", "°C", "")}
        ${sCard("hum", "Kelembapan", "fas fa-cloud-rain", "%", "")}
      </div>
    </div>

    <div class="grid g2">
      <div class="card">
        <div class="row" style="margin-bottom:8px">
          <div class="title" style="margin:0"><i class="fas fa-clock-rotate-left" style="color:var(--b)"></i> Aktivitas Hari Ini</div>
          <a href="control.html" class="card-link">Lihat Control <i class="fas fa-chevron-right"></i></a>
        </div>
        ${recentHtml}
      </div>

      <div class="card">
        <div class="row" style="margin-bottom:8px">
          <div class="title" style="margin:0"><i class="fas fa-calendar-days" style="color:var(--g)"></i> Jadwal Hari Ini</div>
          <a href="calendar.html" class="card-link">Lihat Kalender <i class="fas fa-chevron-right"></i></a>
        </div>
        ${scheduleHtml}
      </div>
    </div>`;
}

S = {};
renderDashboard();

function connectWs() {
  GalpadiMQTT.on("telemetry", ({ sensor, actuators, lastSeen }) => {
    S = Object.assign({}, sensor);
    ST = Object.assign(ST, actuators || {});
    LAST_SEEN = lastSeen || Date.now();
    renderDashboard();
  });
  GalpadiMQTT.on("status", ({ actuators, lastSeen }) => {
    ST = Object.assign(ST, actuators || {});
    LAST_SEEN = lastSeen || LAST_SEEN;
    renderDashboard();
  });
  GalpadiMQTT.on("connection", ({ broker, deviceOnline }) => {
    BROKER_ONLINE = broker;
    DEVICE_ONLINE = deviceOnline;
    renderDashboard();
  });
  GalpadiMQTT.on("ack", () => renderDashboard());
}
connectWs();

window.addEventListener("galpadi-crop-updated", () => renderDashboard());
window.addEventListener("galpadi-output-log-updated", () => renderDashboard());
window.addEventListener("galpadi-auto-params-updated", () => renderDashboard());
window.addEventListener("storage", e => {
  if (e.key === "galpadi_crop_cycle_v3" ||
      (e.key && e.key.startsWith("galpadi_calendar_activities_")) ||
      e.key === "galpadi_control_log_v2" || e.key === "galpadi_phase" ||
      (e.key && e.key.startsWith("galpadi_params_"))) renderDashboard();
});

setInterval(() => { if (document.visibilityState === "visible") renderDashboard(); }, 30000);
