/* GALPADI - Control JS: mode otomatis Zona A, manual semua zona, log ACK nyata */
const $ = (s, e = document) => e.querySelector(s);
let CONTROL_MODE = localStorage.getItem("galpadi_control_mode") || "manual";
let SELECTED_ZONE = localStorage.getItem("galpadi_selected_zone") || "zone_a";
let DEVICE_ONLINE = false;
let BROKER_ONLINE = false;
let ACTUATOR_STATE = { pa: 0, pn: 0, sw: 0, sn: 0, za: 0, zb: 0 };

const PHASE_DEFAULTS = GalpadiData.AUTO_DEFAULTS;

const cropNow = GalpadiData.getCropInfo(new Date());
let PLANT_PHASE = localStorage.getItem("galpadi_phase") || cropNow.phaseGroup;
if (!PHASE_DEFAULTS[PLANT_PHASE]) PLANT_PHASE = cropNow.phaseGroup;
let CURRENT_PARAMS = loadPhaseParams(PLANT_PHASE);

function loadPhaseParams(phase) {
  try {
    const saved = JSON.parse(localStorage.getItem("galpadi_params_" + phase) || "null");
    if (saved && saved.soil && saved.ph && saved.tds && saved.flow && saved.temp && saved.hum) return saved;
  } catch (e) { /* gunakan default */ }
  return JSON.parse(JSON.stringify(PHASE_DEFAULTS[phase] || PHASE_DEFAULTS.Vegetatif));
}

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

function zoneLetter() {
  return SELECTED_ZONE === "zone_b" ? "B" : SELECTED_ZONE === "all" ? "ALL" : "A";
}

function zoneName() {
  return SELECTED_ZONE === "zone_b" ? "Zona B" : SELECTED_ZONE === "all" ? "Semua Zona" : "Zona A";
}

function isAutoAvailable() {
  return SELECTED_ZONE === "zone_a";
}

function toast(msg, color) {
  GalpadiMQTT.toast(msg, color || "#00873E");
}

function setZone(z) {
  SELECTED_ZONE = z;
  localStorage.setItem("galpadi_selected_zone", z);
  if (z !== "zone_a" && CONTROL_MODE === "auto") {
    CONTROL_MODE = "manual";
    localStorage.setItem("galpadi_control_mode", "manual");
    GalpadiMQTT.setMode("manual", "B");
    toast("Automatic Mode hanya diizinkan pada Zona A yang memiliki sensor.", "#D97706");
  }
  renderControl();
}

function setControlMode(mode) {
  if (mode === "auto" && !isAutoAvailable()) {
    toast("Automatic Mode hanya tersedia untuk Zona A. Zona B tetap manual.", "#D97706");
    return;
  }
  CONTROL_MODE = mode;
  localStorage.setItem("galpadi_control_mode", mode);
  const ok = GalpadiMQTT.setMode(mode, zoneLetter());
  if (!ok) return;
  renderControl();
}

function changePlantPhase(phase) {
  PLANT_PHASE = phase;
  localStorage.setItem("galpadi_phase", phase);
  CURRENT_PARAMS = loadPhaseParams(phase);
  window.dispatchEvent(new CustomEvent("galpadi-auto-params-updated", { detail:{ phase, params:CURRENT_PARAMS } }));
  renderControl();
}

function updateParamVal(paramKey, idx, val) {
  if (!isAutoAvailable()) return;
  const n = parseFloat(val);
  if (CURRENT_PARAMS[paramKey] && Number.isFinite(n)) CURRENT_PARAMS[paramKey][idx] = n;
}

function validateParams() {
  for (const key of Object.keys(CURRENT_PARAMS)) {
    const pair = CURRENT_PARAMS[key];
    if (!Array.isArray(pair) || !Number.isFinite(+pair[0]) || !Number.isFinite(+pair[1]) || +pair[0] >= +pair[1]) {
      return `Nilai minimum ${key} harus lebih kecil dari nilai maksimum.`;
    }
  }
  return "";
}

function saveCurrentParams() {
  if (!isAutoAvailable()) return;
  const err = validateParams();
  if (err) { toast(err, "#EF4444"); return; }
  localStorage.setItem("galpadi_params_" + PLANT_PHASE, JSON.stringify(CURRENT_PARAMS));
  window.dispatchEvent(new CustomEvent("galpadi-auto-params-updated", { detail:{ phase:PLANT_PHASE, params:CURRENT_PARAMS } }));
  const ok = GalpadiMQTT.sendConfig({
    phase: PLANT_PHASE,
    zone: zoneLetter(),
    soil: CURRENT_PARAMS.soil,
    ph: CURRENT_PARAMS.ph,
    tds: CURRENT_PARAMS.tds,
    flow: CURRENT_PARAMS.flow,
    temp: CURRENT_PARAMS.temp,
    rh: CURRENT_PARAMS.hum
  });
  if (ok) toast(`Parameter ${PLANT_PHASE} dikirim ke ESP32.`);
}

function resetParamsToDefault() {
  if (!isAutoAvailable()) return;
  CURRENT_PARAMS = JSON.parse(JSON.stringify(PHASE_DEFAULTS[PLANT_PHASE]));
  localStorage.setItem("galpadi_params_" + PLANT_PHASE, JSON.stringify(CURRENT_PARAMS));
  window.dispatchEvent(new CustomEvent("galpadi-auto-params-updated", { detail:{ phase:PLANT_PHASE, params:CURRENT_PARAMS } }));
  renderControl();
}

function controlPump(src) {
  const action = src === "air" ? "water" : "nutrient";
  const current = src === "air" ? ACTUATOR_STATE.pa : ACTUATOR_STATE.pn;
  const next = current ? "OFF" : "ON";
  const ok = GalpadiMQTT.control(zoneLetter(), action, next);
  if (!ok) return;
  /* Tampilan menunggu status/ACK dari ESP32; tidak memalsukan state lokal. */
  toast(`Perintah ${action === "water" ? "Pompa Air" : "Pompa Nutrisi"} ${next} dikirim.`);
}

function actuatorRow(icon, name, key) {
  const on = Boolean(ACTUATOR_STATE[key]);
  return `<div class="relay-mini"><div><i class="${icon}"></i><span>${name}</span></div><b class="${on ? "on" : "off"}">${on ? "ON" : "OFF"}</b></div>`;
}

function paramBox(key, icon, color, label, unit, step) {
  const disabled = !isAutoAvailable();
  return `<div class="auto-param-box ${disabled ? "disabled" : ""}">
    <div class="param-title"><i class="${icon}" style="color:${color}"></i><small>${label}${unit ? ` (${unit})` : ""}</small></div>
    <div class="param-pair">
      <label><span>Min</span><input ${disabled ? "disabled" : ""} type="number" step="${step}" class="param-input" value="${CURRENT_PARAMS[key][0]}" oninput="updateParamVal('${key}',0,this.value)"></label>
      <label><span>Maks</span><input ${disabled ? "disabled" : ""} type="number" step="${step}" class="param-input" value="${CURRENT_PARAMS[key][1]}" oninput="updateParamVal('${key}',1,this.value)"></label>
    </div>
  </div>`;
}

function logLabel(log) {
  const action = log.action === "water" ? "Pompa Air" : "Pompa Nutrisi";
  return `${action} ${log.state}`;
}

function renderLog() {
  const logs = GalpadiData.getControlLog();
  if (!logs.length) {
    return `<div class="control-log-empty"><i class="fas fa-clipboard"></i><span>Belum ada log aktivitas. Tabel akan terisi setelah ESP32 mengirim ACK atas perintah kontrol yang sebenarnya.</span></div>`;
  }
  return `<div class="tbl"><table><thead><tr><th>Waktu</th><th>Zona</th><th>Aktivitas</th><th style="text-align:right">Status</th></tr></thead><tbody>
    ${logs.slice(0, 30).map(log => {
      const d = new Date(log.timestamp);
      const time = d.toLocaleString("id-ID", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
      const z = log.zone === "A" ? "Zona A" : log.zone === "B" ? "Zona B" : "Semua Zona";
      const ok = log.result === "success";
      return `<tr><td><span class="log-time">${time}</span></td><td><b>${z}</b></td><td>${logLabel(log)}</td><td style="text-align:right"><span class="log-result ${ok ? "ok" : "fail"}">${ok ? "Berhasil" : log.result}</span></td></tr>`;
    }).join("")}
  </tbody></table></div>`;
}

function renderControl() {
  initUserAndWeather();
  const autoAvailable = isAutoAvailable();
  const isAuto = CONTROL_MODE === "auto" && autoAvailable;
  const onlineText = DEVICE_ONLINE ? "ESP32 Online" : BROKER_ONLINE ? "Menunggu ESP32" : "MQTT Offline";
  const onlineClass = DEVICE_ONLINE ? "ok" : "off";

  $("#control-view").innerHTML = `
    <div class="card">
      <div class="row" style="align-items:flex-start;">
        <div><div class="title" style="margin:0"><i class="fas fa-gear" style="color:var(--b)"></i> Control Tanaman</div><div class="sub" style="margin:4px 0 0">Kelola irigasi dan fertigasi melalui ESP32. Semua relay berada pada kondisi OFF saat perangkat melakukan boot.</div></div>
        <span class="device-pill ${onlineClass}"><i class="fas fa-circle"></i>${onlineText}</span>
      </div>
    </div>

    <div class="card">
      <div class="title" style="margin-bottom:4px"><i class="fas fa-layer-group" style="color:var(--b)"></i> Pilih Zona</div>
      <div class="sub" style="margin-bottom:12px">Zona B tidak memiliki sensor, tetapi kontrol manualnya tetap aktif.</div>
      <div class="grid g3 control-zone-grid">
        ${[
          ["all", "fas fa-users", "Semua Zona", "Galon 1 - 8"],
          ["zone_a", "fas fa-seedling", "Zona A", "Galon 1 - 4 · sensor tersedia"],
          ["zone_b", "fas fa-seedling", "Zona B", "Galon 5 - 8 · tanpa sensor"]
        ].map(([id, icon, title, sub]) => `<button class="control-zone ${SELECTED_ZONE === id ? "active" : ""}" onclick="setZone('${id}')"><i class="${icon}"></i><span><b>${title}</b><small>${sub}</small></span><i class="fas ${SELECTED_ZONE === id ? "fa-circle-check" : "fa-circle"} check"></i></button>`).join("")}
      </div>
    </div>

    <div class="card">
      <div class="title" style="margin-bottom:4px"><i class="fas fa-sliders" style="color:var(--b)"></i> Mode Kontrol - ${zoneName()}</div>
      <div class="sub" style="margin-bottom:12px">Automatic Mode memakai sensor sebagai acuan. Manual Mode mengirim perintah relay langsung.</div>
      <div class="grid g2 mode-grid">
        <button class="mode-card ${isAuto ? "active" : ""} ${!autoAvailable ? "disabled" : ""}" ${!autoAvailable ? "disabled" : ""} onclick="setControlMode('auto')">
          <i class="fas fa-gears"></i><span><b>Automatic Mode</b><small>${autoAvailable ? ("Aktif berdasarkan batas parameter sensor Zona A.") : "Tidak tersedia; pengaturan otomatis hanya untuk Zona A."}</small></span>
        </button>
        <button class="mode-card ${!isAuto ? "active" : ""}" onclick="setControlMode('manual')"><i class="fas fa-hand"></i><span><b>Manual Mode</b><small>Kendalikan pompa dan solenoid sesuai zona yang dipilih.</small></span></button>
      </div>
    </div>

    ${isAuto ? `
      <div class="card auto-card">
        <div class="auto-card-head"><div><div class="title" style="margin:0"><i class="fas fa-sliders" style="color:var(--b)"></i> Pengaturan Parameter Otomatis</div><div class="sub" style="margin-top:3px">Batas bawah dan atas dipakai ESP32 untuk keputusan otomatis.</div></div>
          <select onchange="changePlantPhase(this.value)"><option ${PLANT_PHASE === "Pembibitan" ? "selected" : ""}>Pembibitan</option><option ${PLANT_PHASE === "Vegetatif" ? "selected" : ""}>Vegetatif</option><option ${PLANT_PHASE === "Generatif" ? "selected" : ""}>Generatif</option><option ${PLANT_PHASE === "Panen" ? "selected" : ""}>Panen</option></select>
        </div>
        <div class="grid g3 auto-param-grid">
          ${paramBox("soil", "fas fa-droplet", "#8B5A2B", "Soil Moisture", "%", "1")}
          ${paramBox("ph", "fas fa-flask", "#9B4DFF", "pH Air", "", "0.1")}
          ${paramBox("tds", "fas fa-layer-group", "#1E90FF", "TDS", "ppm", "10")}
          ${paramBox("flow", "fas fa-water", "#FFA500", "Flow Rate", "L/m", "0.1")}
          ${paramBox("temp", "fas fa-temperature-half", "#E53935", "Suhu Udara", "°C", "0.5")}
          ${paramBox("hum", "fas fa-cloud-rain", "#3B82F6", "Kelembapan", "%", "1")}
        </div>
        <div class="auto-note"><i class="fas fa-circle-info"></i><span>Zona A: tanah &lt; minimum → irigasi, tanah mencapai maksimum → berhenti; TDS &lt; minimum → fertigasi, mencapai maksimum → berhenti. pH di luar batas memblokir fertigasi; debit tidak normal setelah pompa stabil menghentikan pompa. Suhu/RH hanya monitoring.</span></div>
        <div class="auto-actions"><button class="secondary" onclick="resetParamsToDefault()"><i class="fas fa-rotate-left"></i> Default Fase</button><button class="primary" onclick="saveCurrentParams()"><i class="fas fa-check"></i> Simpan Parameter</button></div>
      </div>` : (!autoAvailable ? `
      <div class="card auto-disabled-panel">
        <div class="disabled-overlay"><i class="fas fa-lock"></i><b>Pengaturan Parameter Otomatis Dinonaktifkan</b><span>Mode otomatis hanya tersedia pada Zona A. Zona B tidak memiliki sensor; semua pengaturan otomatis untuk pilihan ini dikunci.</span></div>
        <div class="disabled-param-preview"><div class="grid g3 auto-param-grid">${paramBox("soil", "fas fa-droplet", "#8B5A2B", "Soil Moisture", "%", "1")}${paramBox("ph", "fas fa-flask", "#9B4DFF", "pH Air", "", "0.1")}${paramBox("tds", "fas fa-layer-group", "#1E90FF", "TDS", "ppm", "10")}</div></div>
      </div>` : "")}

    ${!isAuto ? `
      <div class="card">
        <div class="row" style="margin-bottom:10px"><div><div class="title" style="margin:0"><i class="fas fa-toggle-on" style="color:var(--b)"></i> Kontrol Manual - ${zoneName()}</div><div class="sub" style="margin-top:3px">Status berikut berasal dari status relay ESP32.</div></div></div>
        <div class="relay-status-grid">
          ${actuatorRow("fas fa-faucet", "Pompa Air", "pa")}${actuatorRow("fas fa-flask", "Pompa Nutrisi", "pn")}${actuatorRow("fas fa-water", "Solenoid Air", "sw")}${actuatorRow("fas fa-vial", "Solenoid Nutrisi", "sn")}${actuatorRow("fas fa-seedling", "Solenoid Zona A", "za")}${actuatorRow("fas fa-seedling", "Solenoid Zona B", "zb")}
        </div>
        <div class="manual-actions">
          <button class="manual-btn water ${ACTUATOR_STATE.pa ? "on" : ""}" onclick="controlPump('air')"><i class="fas ${ACTUATOR_STATE.pa ? "fa-stop" : "fa-play"}"></i>${ACTUATOR_STATE.pa ? "Matikan" : "Nyalakan"} Pompa Air</button>
          <button class="manual-btn nutrient ${ACTUATOR_STATE.pn ? "on" : ""}" onclick="controlPump('nutrisi')"><i class="fas ${ACTUATOR_STATE.pn ? "fa-stop" : "fa-play"}"></i>${ACTUATOR_STATE.pn ? "Matikan" : "Nyalakan"} Pompa Nutrisi</button>
        </div>
        ${SELECTED_ZONE === "zone_b" ? `<div class="manual-b-note"><i class="fas fa-circle-check"></i> Manual Mode Zona B tetap normal dan tidak memerlukan sensor Zona B.</div>` : ""}
      </div>` : ""}

    ${!isAuto && typeof renderSchedule === "function" ? renderSchedule() : ""}

    <div class="card">
      <div class="title" style="margin-bottom:4px"><i class="fas fa-clipboard-list" style="color:var(--b)"></i> Log Aktivitas</div>
      <div class="sub" style="margin-bottom:10px">Riwayat perubahan output nyata dari ESP32, baik Manual maupun Automatic Mode.</div>
      ${renderLog()}
    </div>`;
}

function connectWebSocket() {
  GalpadiMQTT.on("telemetry", ({ actuators }) => {
    ACTUATOR_STATE = Object.assign(ACTUATOR_STATE, actuators || {});
    renderControl();
  });
  GalpadiMQTT.on("status", ({ actuators, mode }) => {
    ACTUATOR_STATE = Object.assign(ACTUATOR_STATE, actuators || {});
    if ((mode === "auto" || mode === "manual") && !(SELECTED_ZONE === "zone_b" && mode === "auto")) {
      CONTROL_MODE = mode;
      localStorage.setItem("galpadi_control_mode", mode);
    }
    renderControl();
  });
  GalpadiMQTT.on("connection", ({ broker, deviceOnline }) => {
    BROKER_ONLINE = Boolean(broker);
    DEVICE_ONLINE = Boolean(deviceOnline);
    renderControl();
  });
  GalpadiMQTT.on("ack", ack => {
    if (ack && typeof ack === "object" && ack.result && ack.result !== "success") {
      toast(`ESP32 menolak (${ack.result}). Periksa firmware ESP32 terbaru dan zona A.`, "#EF4444");
    }
    renderControl();
  });
}

document.addEventListener("DOMContentLoaded", () => {
  renderControl();
  connectWebSocket();
});
