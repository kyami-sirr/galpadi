/* GALPADI - Jadwal Irigasi & Fertigasi (Manual Mode)
 *
 * Modul tambahan untuk halaman Control. Tidak mengubah logika lain:
 * jadwal hanya memakai perintah manual yang SUDAH ada (GalpadiMQTT.control):
 *   mulai  -> control(zona, "water"|"nutrient", "ON")
 *   selesai-> control(zona, "water"|"nutrient", "OFF")
 *
 * Aturan:
 *  - Hanya berjalan saat slider jadwal AKTIF dan mode kontrol = Manual.
 *  - Hanya satu kegiatan berjalan sekali waktu (sesuai firmware); jadwal yang
 *    bentrok masuk antrean dan dijalankan setelah kegiatan sebelumnya selesai.
 *  - Zona yang didukung perangkat: A, B, Semua Zona. Zona C/D tidak ada di
 *    perangkat, jadi baris tersebut ditandai dan dilewati.
 *  - Jadwal dijalankan oleh halaman Control (browser) -> halaman harus terbuka.
 *  - Data tersimpan lewat localStorage berawalan "galpadi_control_" sehingga
 *    otomatis ikut tersinkron ke SQLite server (server-sync.js) tanpa ubah server.
 */
(function () {
  "use strict";

  const STORE_KEY = "galpadi_control_schedule_v1";
  const RUN_KEY = "galpadi_sched_running";   // tidak disinkron ke server (sengaja)
  const FIRED_KEY = "galpadi_sched_fired";   // tidak disinkron ke server (sengaja)
  const GRACE_MS = 120000;                   // toleransi keterlambatan tick (tab di background)
  const QUEUE_MAX_WAIT_MS = 10 * 60000;
  const MIN_DUR = 1, MAX_DUR = 120;

  const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Senin..Minggu
  const DAY_FULL = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
  const DAY_SHORT = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];
  const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
  const SUPPORTED_ZONES = { A: "A", B: "B", ALL: "ALL" };

  const DEFAULT_ITEMS = () => ([
    { id: "d1", zone: "A", type: "irigasi",   time: "06:00", duration: 10, days: ALL_DAYS.slice(), active: true,  updated: 0 },
    { id: "d2", zone: "A", type: "fertigasi", time: "10:00", duration: 5,  days: ALL_DAYS.slice(), active: true,  updated: 0 },
    { id: "d3", zone: "B", type: "irigasi",   time: "14:00", duration: 10, days: [1, 3, 5],        active: true,  updated: 0 },
    { id: "d4", zone: "C", type: "fertigasi", time: "17:00", duration: 5,  days: ALL_DAYS.slice(), active: true,  updated: 0 },
    { id: "d5", zone: "D", type: "irigasi",   time: "06:30", duration: 10, days: ALL_DAYS.slice(), active: false, updated: 0 }
  ]);

  /* ---------------- penyimpanan ---------------- */
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (s && Array.isArray(s.items)) {
        return { enabled: Boolean(s.enabled), enabledAt: +s.enabledAt || 0, items: s.items.filter(valid) };
      }
    } catch (e) { /* pakai default */ }
    return { enabled: false, enabledAt: 0, items: DEFAULT_ITEMS() };
  }
  function valid(it) {
    return it && typeof it.id === "string" && /^\d{2}:\d{2}$/.test(it.time) &&
      Array.isArray(it.days) && it.days.length && +it.duration >= 1;
  }
  let S = load();
  function save() { localStorage.setItem(STORE_KEY, JSON.stringify(S)); }

  /* ---------------- util ---------------- */
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const zoneLabel = z => z === "ALL" ? "Semua Zona" : "Zona " + z;
  const typeLabel = t => t === "fertigasi" ? "Fertigasi" : "Irigasi";
  const isSupported = z => Object.prototype.hasOwnProperty.call(SUPPORTED_ZONES, z);
  const pad = n => String(n).padStart(2, "0");
  const dateKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const toast = (m, c) => { if (window.GalpadiMQTT) GalpadiMQTT.toast(m, c || "#00873E"); };

  function daysLabel(days) {
    const set = new Set(days.map(Number));
    if (set.size === 7) return "Setiap hari";
    return DAY_ORDER.filter(d => set.has(d)).map(d => DAY_FULL[d]).join(", ");
  }
  function durLabel(m) { return m + " menit"; }
  function fmtLeft(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
  }
  function slotTs(item, base) {
    const [h, m] = item.time.split(":").map(Number);
    const d = new Date(base);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  }
  function manualModeActive() {
    return typeof CONTROL_MODE !== "undefined" && CONTROL_MODE !== "auto";
  }
  function relayOn(action) {
    if (typeof ACTUATOR_STATE === "undefined") return true;
    return Boolean(action === "water" ? ACTUATOR_STATE.pa : ACTUATOR_STATE.pn);
  }
  function mqttReady() {
    const st = window.GalpadiMQTT && GalpadiMQTT.state;
    return Boolean(st && st.broker);
  }

  /* ---------------- mesin jadwal ---------------- */
  let RUN = null;       // { itemId, action, zone, startAt, endAt, label }
  let QUEUE = [];       // { itemId, queuedAt }
  let lastNote = "";

  function readFired() { try { return JSON.parse(localStorage.getItem(FIRED_KEY) || "{}") || {}; } catch (e) { return {}; } }
  function markFired(id, key) {
    const f = readFired(); f[id] = key;
    try { localStorage.setItem(FIRED_KEY, JSON.stringify(f)); } catch (e) { /* abaikan */ }
  }
  function persistRun() {
    try {
      if (RUN) localStorage.setItem(RUN_KEY, JSON.stringify(RUN));
      else localStorage.removeItem(RUN_KEY);
    } catch (e) { /* abaikan */ }
  }
  function note(msg) { lastNote = msg; updateRunUI(); }

  function startRun(item) {
    if (!isSupported(item.zone)) { note(`${zoneLabel(item.zone)} belum didukung perangkat - jadwal dilewati.`); return; }
    if (!mqttReady()) { note(`${typeLabel(item.type)} ${zoneLabel(item.zone)} ${item.time} dilewati: MQTT offline.`); toast("Jadwal dilewati: belum terhubung ke broker MQTT.", "#D97706"); return; }
    const st = GalpadiMQTT.state;
    if (!st.deviceOnline) { note(`${typeLabel(item.type)} ${zoneLabel(item.zone)} ${item.time} dilewati: ESP32 offline.`); toast("Jadwal dilewati: ESP32 sedang offline.", "#D97706"); return; }

    const action = item.type === "fertigasi" ? "nutrient" : "water";
    const zone = SUPPORTED_ZONES[item.zone];
    const ok = GalpadiMQTT.control(zone, action, "ON");
    if (!ok) return;
    const now = Date.now();
    RUN = { itemId: item.id, action, zone, startAt: now, endAt: now + item.duration * 60000, label: `${typeLabel(item.type)} ${zoneLabel(item.zone)}` };
    persistRun();
    lastNote = "";
    toast(`Jadwal berjalan: ${RUN.label} selama ${durLabel(item.duration)}.`);
    updateRunUI();
    rerender();
  }

  /* reason: done (durasi habis) | user (slider/ubah/hapus) | leave (halaman ditutup)
   *         auto (pindah ke Automatic, firmware yang mengambil alih) | rejected (ESP32 menolak) */
  function stopRun(reason) {
    if (!RUN) return;
    const run = RUN;
    const sendOff = reason === "done" || reason === "user" || reason === "leave";
    if (sendOff && (reason === "leave" || relayOn(run.action))) {
      // Pada "done", bila MQTT sedang putus, simpan RUN dan coba lagi di tick berikutnya
      // agar pompa tidak tertinggal menyala.
      if (!mqttReady()) { if (reason === "done") return; }
      else GalpadiMQTT.control(run.zone, run.action, "OFF");
    }
    RUN = null; persistRun();
    if (reason === "done") toast(`Jadwal selesai: ${run.label}.`);
    if (reason === "rejected") note(`${run.label} ditolak ESP32 - jadwal dibatalkan.`);
    updateRunUI();
    rerender();
    if (reason === "done" || reason === "rejected") nextFromQueue();
  }

  function nextFromQueue() {
    const now = Date.now();
    while (QUEUE.length && !RUN) {
      const q = QUEUE.shift();
      if (now - q.queuedAt > QUEUE_MAX_WAIT_MS) continue;
      const item = S.items.find(i => i.id === q.itemId);
      if (item && item.active) startRun(item);
    }
  }

  function tick() {
    updateRunUI();
    const runnable = S.enabled && manualModeActive();

    if (RUN) {
      if (!runnable) { // slider dimatikan / pindah ke Automatic -> hentikan
        stopRun(S.enabled ? "auto" : "user");
        return;
      }
      if (Date.now() >= RUN.endAt) stopRun("done");
    }
    if (!runnable) { QUEUE = []; return; }

    const now = new Date();
    const nowMs = now.getTime();
    const today = dateKey(now);
    const fired = readFired();
    const floor = Math.max(S.enabledAt || 0, 0);

    for (const item of S.items) {
      if (!item.active) continue;
      if (!item.days.map(Number).includes(now.getDay())) continue;
      const ts = slotTs(item, nowMs);
      if (nowMs < ts || nowMs - ts > GRACE_MS) continue;
      if (ts < Math.max(floor, item.updated || 0)) continue; // jangan jalankan slot yang sudah lewat sebelum diaktifkan/diubah
      const key = today + " " + item.time;
      if (fired[item.id] === key) continue;
      markFired(item.id, key);
      if (RUN) { if (!QUEUE.some(q => q.itemId === item.id)) QUEUE.push({ itemId: item.id, queuedAt: nowMs }); }
      else startRun(item);
    }
    if (!RUN && QUEUE.length) nextFromQueue();
  }

  function nextScheduleText() {
    if (!S.enabled) return "";
    const now = Date.now();
    let best = null;
    for (const item of S.items) {
      if (!item.active || !isSupported(item.zone)) continue;
      for (let add = 0; add < 8; add++) {
        const base = new Date(now + add * 86400000);
        if (!item.days.map(Number).includes(base.getDay())) continue;
        const ts = slotTs(item, base.getTime());
        if (ts > now && ts >= Math.max(S.enabledAt || 0, item.updated || 0)) {
          if (!best || ts < best.ts) best = { ts, item, base };
          break;
        }
      }
    }
    if (!best) return "";
    const d = new Date(best.ts);
    const when = dateKey(d) === dateKey(new Date()) ? "hari ini" : DAY_FULL[d.getDay()];
    return `Berikutnya: ${typeLabel(best.item.type)} ${zoneLabel(best.item.zone)} - ${when} ${best.item.time}`;
  }

  function runTextParts() {
    if (RUN) return ["running", "fa-circle-play", `Sedang berjalan: <b>${esc(RUN.label)}</b> - sisa ${fmtLeft(RUN.endAt - Date.now())}`];
    if (lastNote) return ["warn", "fa-triangle-exclamation", esc(lastNote)];
    const nx = nextScheduleText();
    return ["idle", "fa-clock", nx ? esc(nx) : "Tidak ada jadwal aktif berikutnya."];
  }
  function runTextHtml() {
    const [cls, ic, txt] = runTextParts();
    return `<div id="sched-run-text" class="sched-run ${cls}"><i class="fas ${ic}"></i><span>${txt}</span></div>`;
  }
  function updateRunUI() {
    const el = document.getElementById("sched-run-text");
    if (!el) return;
    const [cls, ic, txt] = runTextParts();
    el.className = "sched-run " + cls;
    el.innerHTML = `<i class="fas ${ic}"></i><span>${txt}</span>`;
  }

  function rerender() { if (typeof renderControl === "function") renderControl(); }

  /* ---------------- render kartu ---------------- */
  function rowHtml(it, idx) {
    const unsupported = !isSupported(it.zone);
    const running = RUN && RUN.itemId === it.id;
    return `<tr class="${running ? "sched-row-running" : ""}">
      <td>${idx + 1}</td>
      <td><b>${esc(zoneLabel(it.zone))}</b>${unsupported ? `<span class="sched-warn" title="Zona ini tidak ada pada perangkat; jadwal dilewati.">belum didukung</span>` : ""}</td>
      <td>${typeLabel(it.type)}</td>
      <td>${esc(it.time)}</td>
      <td>${durLabel(it.duration)}</td>
      <td>${esc(daysLabel(it.days))}</td>
      <td><button class="sched-status ${it.active ? "on" : "off"}" onclick="schedToggleItem('${it.id}')">${it.active ? "Aktif" : "Tidak Aktif"}</button></td>
      <td class="sched-actions">
        <button class="sched-icon edit" title="Ubah" onclick="schedOpenForm('${it.id}')"><i class="fas fa-pen"></i></button>
        <button class="sched-icon del" title="Hapus" onclick="schedDelete('${it.id}')"><i class="fas fa-trash"></i></button>
      </td>
    </tr>`;
  }

  window.renderSchedule = function () {
    const on = S.enabled;
    return `
    <div class="card sched-card">
      <div class="sched-head">
        <div class="sched-title"><i class="fas fa-droplet"></i>
          <div>
            <div class="title" style="margin:0">Jadwal Irigasi dan Fertigasi</div>
            <div class="sub" style="margin:3px 0 0">Atur jadwal rutin pemberian air dan nutrisi berdasarkan zona.</div>
          </div>
        </div>
        <label class="sched-switch" title="${on ? "Matikan" : "Aktifkan"} jadwal">
          <input type="checkbox" ${on ? "checked" : ""} onchange="schedSetEnabled(this.checked)">
          <span class="sched-slider"></span>
          <em>${on ? "Aktif" : "Nonaktif"}</em>
        </label>
      </div>
      ${on ? `
        ${runTextHtml()}
        <div class="sched-toolbar"><button class="sched-add" onclick="schedOpenForm()"><i class="fas fa-circle-plus"></i> Tambah Jadwal</button></div>
        <div class="sched-table-wrap"><table class="sched-table">
          <thead><tr><th>No</th><th>Zona</th><th>Jenis Kegiatan</th><th>Waktu Mulai</th><th>Durasi</th><th>Hari</th><th>Status</th><th>Aksi</th></tr></thead>
          <tbody>${S.items.length ? S.items.map(rowHtml).join("") : `<tr><td colspan="8" class="sched-empty">Belum ada jadwal. Tekan "Tambah Jadwal".</td></tr>`}</tbody>
        </table></div>
        <div class="sched-note"><i class="fas fa-circle-info"></i><span>Jadwal dijalankan saat halaman Control terbuka, ESP32 online, dan mode Manual. Pompa dimatikan otomatis setelah durasi selesai. Jadwal bentrok dijalankan bergantian.</span></div>
      ` : `<div class="sched-off-note"><i class="fas fa-toggle-off"></i><span>Aktifkan slider untuk menampilkan dan menjalankan jadwal.</span></div>`}
    </div>`;
  };

  /* ---------------- aksi tabel ---------------- */
  window.schedSetEnabled = function (v) {
    S.enabled = Boolean(v);
    if (S.enabled) S.enabledAt = Date.now();
    save();
    if (!S.enabled) { QUEUE = []; if (RUN) stopRun("user"); }
    toast(S.enabled ? "Jadwal irigasi & fertigasi diaktifkan." : "Jadwal irigasi & fertigasi dimatikan.", S.enabled ? "#00873E" : "#64748B");
    rerender();
  };
  window.schedToggleItem = function (id) {
    const it = S.items.find(i => i.id === id); if (!it) return;
    it.active = !it.active;
    it.updated = Date.now();
    if (!it.active) QUEUE = QUEUE.filter(q => q.itemId !== id);
    save(); rerender();
  };
  window.schedDelete = function (id) {
    const it = S.items.find(i => i.id === id); if (!it) return;
    if (!confirm(`Hapus jadwal ${typeLabel(it.type)} ${zoneLabel(it.zone)} ${it.time}?`)) return;
    if (RUN && RUN.itemId === id) stopRun("user");
    S.items = S.items.filter(i => i.id !== id);
    QUEUE = QUEUE.filter(q => q.itemId !== id);
    save(); rerender();
  };

  /* ---------------- form tambah / ubah (modal di luar #control-view) ---------------- */
  let editingId = null;
  function modalRoot() {
    let r = document.getElementById("sched-modal-root");
    if (!r) { r = document.createElement("div"); r.id = "sched-modal-root"; document.body.appendChild(r); }
    return r;
  }
  window.schedOpenForm = function (id) {
    editingId = id || null;
    const it = id ? S.items.find(i => i.id === id) : { zone: "A", type: "irigasi", time: "06:00", duration: 10, days: ALL_DAYS.slice(), active: true };
    if (!it) return;
    const zones = ["A", "B", "ALL"];
    if (!zones.includes(it.zone)) zones.push(it.zone); // pertahankan C/D bawaan agar tetap bisa diubah ke zona yang didukung
    const days = new Set(it.days.map(Number));
    modalRoot().innerHTML = `
      <div class="sched-overlay" onclick="if(event.target===this)schedCloseForm()">
        <div class="sched-modal" role="dialog" aria-modal="true">
          <div class="sched-modal-head"><b>${id ? "Ubah Jadwal" : "Tambah Jadwal"}</b><button class="sched-x" onclick="schedCloseForm()" aria-label="Tutup"><i class="fas fa-xmark"></i></button></div>
          <div class="sched-form">
            <label>Zona
              <select id="sf-zone">${zones.map(z => `<option value="${z}" ${it.zone === z ? "selected" : ""}>${zoneLabel(z)}${isSupported(z) ? "" : " (belum didukung perangkat)"}</option>`).join("")}</select>
            </label>
            <label>Jenis Kegiatan
              <select id="sf-type"><option value="irigasi" ${it.type === "irigasi" ? "selected" : ""}>Irigasi (Pompa Air)</option><option value="fertigasi" ${it.type === "fertigasi" ? "selected" : ""}>Fertigasi (Pompa Nutrisi)</option></select>
            </label>
            <div class="sched-two">
              <label>Waktu Mulai<input id="sf-time" type="time" value="${esc(it.time)}"></label>
              <label>Durasi (menit)<input id="sf-dur" type="number" min="${MIN_DUR}" max="${MAX_DUR}" step="1" value="${+it.duration}"></label>
            </div>
            <div class="sched-days-label">Hari
              <div class="sched-days">
                ${DAY_ORDER.map(d => `<button type="button" class="sched-day ${days.has(d) ? "on" : ""}" data-day="${d}" onclick="this.classList.toggle('on')">${DAY_SHORT[d]}</button>`).join("")}
              </div>
              <div class="sched-days-quick"><a onclick="schedPickDays('all')">Setiap hari</a><a onclick="schedPickDays('none')">Kosongkan</a></div>
            </div>
            <label class="sched-inline"><input id="sf-active" type="checkbox" ${it.active ? "checked" : ""}> Jadwal aktif</label>
            <div id="sf-err" class="sched-err"></div>
          </div>
          <div class="sched-modal-actions"><button class="secondary" onclick="schedCloseForm()">Batal</button><button class="primary" onclick="schedSubmitForm()"><i class="fas fa-check"></i> Simpan</button></div>
        </div>
      </div>`;
  };
  window.schedPickDays = function (mode) {
    document.querySelectorAll("#sched-modal-root .sched-day").forEach(b => b.classList.toggle("on", mode === "all"));
  };
  window.schedCloseForm = function () { modalRoot().innerHTML = ""; editingId = null; };
  window.schedSubmitForm = function () {
    const zone = document.getElementById("sf-zone").value;
    const type = document.getElementById("sf-type").value;
    const time = document.getElementById("sf-time").value;
    const dur = parseInt(document.getElementById("sf-dur").value, 10);
    const days = [...document.querySelectorAll("#sched-modal-root .sched-day.on")].map(b => +b.dataset.day);
    const active = document.getElementById("sf-active").checked;
    const err = document.getElementById("sf-err");
    if (!/^\d{2}:\d{2}$/.test(time)) { err.textContent = "Waktu mulai wajib diisi."; return; }
    if (!Number.isFinite(dur) || dur < MIN_DUR || dur > MAX_DUR) { err.textContent = `Durasi harus ${MIN_DUR} - ${MAX_DUR} menit.`; return; }
    if (!days.length) { err.textContent = "Pilih minimal satu hari."; return; }
    const data = { zone, type, time, duration: dur, days, active, updated: Date.now() };
    if (editingId) {
      const it = S.items.find(i => i.id === editingId);
      if (it) {
        const wasRunning = RUN && RUN.itemId === it.id;
        Object.assign(it, data);
        if (wasRunning) stopRun("user");
      }
    } else {
      S.items.push(Object.assign({ id: "s" + Date.now().toString(36) + Math.random().toString(16).slice(2, 5) }, data));
    }
    save();
    schedCloseForm();
    toast("Jadwal disimpan.");
    rerender();
  };

  /* ---------------- siklus hidup ---------------- */
  let started = false;
  function recoverInterruptedRun() {
    let rec = null;
    try { rec = JSON.parse(localStorage.getItem(RUN_KEY) || "null"); } catch (e) { /* abaikan */ }
    if (!rec || !rec.endAt) return;
    if (!S.enabled || !manualModeActive()) { sendSafeOff(rec); return; }
    if (rec.endAt > Date.now()) { RUN = rec; updateRunUI(); }  // lanjutkan sisa durasi
    else sendSafeOff(rec);                                      // lewat batas -> pastikan pompa mati
  }
  let pendingSafeOff = null;
  function sendSafeOff(rec) {
    pendingSafeOff = rec;
    trySafeOff();
  }
  function trySafeOff() {
    if (!pendingSafeOff || !mqttReady()) return;
    GalpadiMQTT.control(pendingSafeOff.zone, pendingSafeOff.action, "OFF");
    pendingSafeOff = null;
    try { localStorage.removeItem(RUN_KEY); } catch (e) { /* abaikan */ }
  }

  function init() {
    if (started) return;
    started = true;
    recoverInterruptedRun();
    if (window.GalpadiMQTT) {
      GalpadiMQTT.on("connection", () => { trySafeOff(); });
      GalpadiMQTT.on("ack", ack => {
        if (RUN && ack && typeof ack === "object" && ack.result && ack.result !== "success" &&
            String(ack.state || "").toUpperCase() === "ON") stopRun("rejected");
      });
    }
    setInterval(tick, 1000);
    window.addEventListener("pagehide", () => { if (RUN) stopRun("leave"); });
    tick();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
