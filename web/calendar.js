/* GALPADI - Calendar JS: kalender musim tanam Indonesia + kegiatan editable + timeline budidaya */
const $ = (s, e = document) => e.querySelector(s);
const $$ = (s, e = document) => Array.from(e.querySelectorAll(s));

let SELECTED_DATE = GalpadiData.dateKey(new Date());
let CURRENT_MONTH = GalpadiData.toDate(SELECTED_DATE).getMonth();
let CURRENT_YEAR = GalpadiData.toDate(SELECTED_DATE).getFullYear();
let EDIT_ACTIVITY_ID = null;
let EDIT_ACTIVITY_DATE = null;
let STATUS_TIMER = null;

function showToast(msg, error = false) {
  let toast = $("#cal-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "cal-toast";
    toast.className = "toast-msg";
    document.body.appendChild(toast);
  }
  toast.innerHTML = `<i class="fas ${error ? "fa-circle-exclamation" : "fa-check-circle"}"></i><span>${msg}</span>`;
  toast.classList.toggle("error", error);
  toast.classList.add("show");
  clearTimeout(window.calToastTimer);
  window.calToastTimer = setTimeout(() => toast.classList.remove("show"), 2400);
}

function initUserAndWeather() {
  const loggedUser = localStorage.getItem("galpadi_user") || "Roni Jaelani";
  if ($("#uname")) $("#uname").innerText = loggedUser;
  if ($("#uname2")) $("#uname2").innerText = loggedUser;
  if ($("#uname-dropdown")) $("#uname-dropdown").innerText = loggedUser;
  const now = new Date();
  if ($("#w-day")) $("#w-day").innerText = GalpadiData.DAYS[now.getDay()];
  if ($("#w-date")) $("#w-date").innerText = GalpadiData.formatDate(now);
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
  ["all-activities-modal", "activity-modal", "crop-modal", "date-info-modal"].forEach(id => {
    const modal = $("#" + id);
    if (event.target === modal) closeModal(id);
  });
};

function prevMonth() {
  CURRENT_MONTH--;
  if (CURRENT_MONTH < 0) { CURRENT_MONTH = 11; CURRENT_YEAR--; }
  renderCalendar();
}

function nextMonth() {
  CURRENT_MONTH++;
  if (CURRENT_MONTH > 11) { CURRENT_MONTH = 0; CURRENT_YEAR++; }
  renderCalendar();
}

function selectCalendarDate(key) {
  SELECTED_DATE = key;
  const d = GalpadiData.toDate(key);
  CURRENT_MONTH = d.getMonth();
  CURRENT_YEAR = d.getFullYear();
  renderCalendar();
  if (!GalpadiData.getCropSettings()) openCropModal(key);
  else openDateInfoModal(key);
}

function monthCells(year, month) {
  const first = new Date(year, month, 1);
  const last = new Date(year, month + 1, 0);
  const prevLast = new Date(year, month, 0).getDate();
  const startOffset = first.getDay();
  const cells = [];

  for (let i = startOffset - 1; i >= 0; i--) {
    const d = new Date(year, month - 1, prevLast - i);
    cells.push({ date: d, outside: true });
  }
  for (let day = 1; day <= last.getDate(); day++) cells.push({ date: new Date(year, month, day), outside: false });
  let nextDay = 1;
  while (cells.length < 42) {
    cells.push({ date: new Date(year, month + 1, nextDay++), outside: true });
  }
  return cells;
}

function phaseShort(info) {
  if (!info.configured || info.phase === "Belum mulai") return "";
  if (info.phase === "Pembibitan") return "Bibit";
  if (info.phase.includes("Vegetatif")) return "Veg";
  if (info.phase.includes("Generatif")) return "Gen";
  return "Panen";
}

function renderMonthGrid() {
  const today = GalpadiData.dateKey();
  return monthCells(CURRENT_YEAR, CURRENT_MONTH).map(cell => {
    const key = GalpadiData.dateKey(cell.date);
    const crop = GalpadiData.getCropInfo(cell.date);
    const hasCrop = crop.configured && GalpadiData.diffDays(cell.date,crop.seedDate)>=0 && GalpadiData.diffDays(cell.date,crop.harvestDate)<=0;
    const eventCount=GalpadiData.getCropSchedule().filter(a=>a.date===key).length;
    const selected = key === SELECTED_DATE;
    const isToday = key === today;
    const classes = ["cal-day", cell.outside ? "outside" : "", selected ? "selected" : "", isToday ? "today" : "", hasCrop ? `period-${crop.phaseGroup.toLowerCase()}` : ""].filter(Boolean).join(" ");
    return `<button class="${classes}" onclick="selectCalendarDate('${key}')" title="${GalpadiData.formatDate(cell.date, true)} - ${crop.season.code} - ${crop.phase}">
      <span class="day-num">${cell.date.getDate()}</span>
      ${!cell.outside ? `${hasCrop ? `<span class="phase-dot ${crop.phaseGroup.toLowerCase()}"></span><small>${phaseShort(crop)}</small>` : ""}${eventCount ? `<span class="crop-event-count" title="${eventCount} agenda budidaya">${eventCount}</span>` : ""}` : ""}
    </button>`;
  }).join("");
}

function activityStatusHtml(item) {
  const st = GalpadiData.getActivityStatus(item);
  return `<span class="activity-status ${st.cls}" data-status-id="${item.id}"><i class="fas ${st.icon}"></i>${st.text}</span>`;
}

function activityRow(item, compact = false) {
  return `<div class="activity-item ${compact ? "compact" : ""}" data-activity-id="${item.id}">
    <div class="activity-time"><b>${item.start}</b><span>${item.end}</span></div>
    <div class="activity-main"><div class="activity-title"><b>${escapeHtml(item.title)}</b><span>${escapeHtml(item.zone)}</span></div><p>${escapeHtml(item.description || item.type || "Kegiatan budidaya")}</p></div>
    <div class="activity-side">${activityStatusHtml(item)}${`<div class="activity-actions"><button onclick="openEditActivity('${item.id}')" title="Ubah"><i class="fas fa-pen"></i></button><button onclick="deleteActivity('${item.id}')" title="Hapus"><i class="fas fa-trash"></i></button></div>`}</div>
  </div>`;
}

function escapeHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>'"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));
}

function timelineData(crop) {
  if (!crop.configured) return [];
  const seed = crop.seedDate, transplant = crop.plantingDate, harvest=crop.harvestDate;
  const a=GalpadiData.addDays;
  const dates=(first,last)=>`${GalpadiData.formatDate(first)} – ${GalpadiData.formatDate(last)}`;
  return [
    {name:"Vegetatif",range:"0–59 HST",start:seed,end:a(seed,59),icon:"fa-leaf",dates:dates(seed,a(seed,59))},
    {name:"Generatif",range:`60–${crop.harvestHst-1} HST`,start:a(seed,60),end:a(harvest,-1),icon:"fa-wheat-awn",dates:dates(a(seed,60),a(harvest,-1))},
    {name:"Panen",range:`±${crop.harvestHst} HST`,start:harvest,end:harvest,icon:"fa-basket-shopping",dates:GalpadiData.formatDate(harvest)}
  ];
}

function renderTimeline(crop) {
  return timelineData(crop).map((step, idx) => {
    const offset=GalpadiData.diffDays(crop.date,step.start), endOffset=GalpadiData.diffDays(crop.date,step.end);
    const state = endOffset>0 ? "done" : offset>=0 ? "active" : "pending";
    return `<div class="timeline-step ${state}">
      <div class="timeline-marker"><span>${state === "done" ? `<i class="fas fa-check"></i>` : `<i class="fas ${step.icon}"></i>`}</span>${idx < timelineData(crop).length-1 ? `<i class="timeline-line"></i>` : ""}</div>
      <div class="timeline-copy"><div><b>${step.name}</b><span>${step.range}</span></div><small>${step.dates}</small></div>
    </div>`;
  }).join("");
}


function openDateInfoModal(key = SELECTED_DATE) {
  const info = GalpadiData.getCropInfo(key);
  const events = GalpadiData.loadActivities(key, true).sort((a,b)=>a.start.localeCompare(b.start));
  const el = document.getElementById("date-info-body");
  if (!el) return;
  const before = GalpadiData.diffDays(key,info.seedDate) < 0;
  const after = GalpadiData.diffDays(key,info.harvestDate) > 0;
  el.innerHTML = `<div class="date-info-kpi"><span>Fase tanaman</span><strong>${before ? "Belum dimulai" : after ? "Setelah estimasi panen" : info.phase}</strong></div>
  <div class="date-info-kpi"><span>Umur</span><strong>${before ? "Belum tanam" : (info.hst+" HST")}</strong></div>
  <div class="date-info-kpi"><span>Estimasi panen</span><strong>${GalpadiData.formatDate(info.harvestDate)}</strong></div>
  <h4>Agenda pada tanggal ini (${events.length})</h4>
  ${events.length ? events.map(a=>`<div class="date-info-event"><b>${escapeHtml(a.title)}</b><small>${escapeHtml(a.start)}–${escapeHtml(a.end)} · ${escapeHtml(a.description||a.type||"")}</small></div>`).join("") : '<p class="calendar-empty">Tidak ada kegiatan khusus pada tanggal ini.</p>'}`;
  document.getElementById("date-info-heading").textContent = GalpadiData.formatDateWithDay(key);
  openModal("date-info-modal");
}
function openCropModal(key = SELECTED_DATE) {
  document.querySelector("#crop-seed-date").value = (GalpadiData.getCropSettings() || {}).seedDate || key;
  const cfg=GalpadiData.getCropSettings();
  document.querySelector("#crop-harvest-hst").value=cfg ? cfg.harvestHst : 115;
  openModal("crop-modal");
}
function saveCropPlan(event) {
  event.preventDefault();
  try {
    GalpadiData.setCropSettings($("#crop-seed-date").value, 0, +$("#crop-harvest-hst").value);
    closeModal("crop-modal");
    // Sinkronkan seluruh kegiatan otomatis dengan tanggal tabur baru.
    GalpadiData.syncCropActivities();
    renderCalendar();
    showToast("Tanggal tabur benih dan jadwal TABELA telah diperbarui.");
  } catch(err) {showToast(err.message,true);}
}
function openModal(id) { const m = $("#" + id); if (m) m.classList.remove("hide"); }
function closeModal(id) { const m = $("#" + id); if (m) m.classList.add("hide"); }
function openAllActivitiesModal() { refreshAllActivitiesModal(); openModal("all-activities-modal"); }
function closeAllActivitiesModal() { closeModal("all-activities-modal"); }
function closeActivityModal() { closeModal("activity-modal"); EDIT_ACTIVITY_ID = null; EDIT_ACTIVITY_DATE = null; }

function openAddActivityModal() {
  EDIT_ACTIVITY_ID = null;
  EDIT_ACTIVITY_DATE = SELECTED_DATE;
  fillActivityForm({ date: SELECTED_DATE, start: "08:00", end: "08:15", type: "Kegiatan Kustom", title: "", zone: "Semua Zona", description: "" });
  $("#activity-modal-title").innerHTML = `<i class="fas fa-plus-circle"></i> Tambah Kegiatan`;
  openModal("activity-modal");
}

function openEditActivity(id) {
  const item = GalpadiData.loadActivities(SELECTED_DATE, true).find(a => a.id === id);
  if (!item) return;
  EDIT_ACTIVITY_ID = id;
  EDIT_ACTIVITY_DATE = item.date;
  fillActivityForm(item);
  $("#activity-modal-title").innerHTML = `<i class="fas fa-pen-to-square"></i> Ubah Kegiatan`;
  openModal("activity-modal");
}

function fillActivityForm(item) {
  const set = (id, val) => { const el = $(id); if (el) el.value = val || ""; };
  set("#act-date", item.date);
  set("#act-start", item.start);
  set("#act-end", item.end);
  set("#act-type", item.type);
  set("#act-title", item.title);
  set("#act-zone", item.zone);
  set("#act-desc", item.description);
}

function saveActivity(event) {
  event.preventDefault();
  const payload = {
    date: $("#act-date").value,
    start: $("#act-start").value,
    end: $("#act-end").value,
    type: $("#act-type").value.trim() || "Kegiatan Kustom",
    title: $("#act-title").value.trim(),
    zone: $("#act-zone").value,
    description: $("#act-desc").value.trim()
  };
  if (!payload.title || !payload.date || !payload.start || !payload.end) {
    showToast("Tanggal, waktu, dan nama kegiatan wajib diisi.", true);
    return;
  }
  if (payload.end <= payload.start) {
    showToast("Waktu selesai harus setelah waktu mulai.", true);
    return;
  }

  const wasEdit = Boolean(EDIT_ACTIVITY_ID);
  if (wasEdit) GalpadiData.updateActivity(EDIT_ACTIVITY_ID, EDIT_ACTIVITY_DATE, payload);
  else GalpadiData.addActivity(payload);
  SELECTED_DATE = payload.date;
  CURRENT_MONTH = GalpadiData.toDate(payload.date).getMonth();
  CURRENT_YEAR = GalpadiData.toDate(payload.date).getFullYear();
  closeActivityModal();
  renderCalendar();
  showToast(wasEdit ? "Kegiatan berhasil diperbarui." : "Kegiatan baru berhasil ditambahkan.");
}

function deleteActivity(id) {
  const item = GalpadiData.loadActivities(SELECTED_DATE, true).find(a => a.id === id);
  if (!item) return;
  if (!confirm(`Hapus kegiatan "${item.title}"?`)) return;
  GalpadiData.deleteActivity(id, SELECTED_DATE);
  renderCalendar();
  showToast("Kegiatan berhasil dihapus.");
}

function refreshAllActivitiesModal() {
  const list = $("#all-activities-list");
  const title = $("#all-activities-date");
  if (!list) return;
  const activities = GalpadiData.loadActivities(SELECTED_DATE, true).sort((a, b) => String(a.start).localeCompare(String(b.start)));
  if (title) title.textContent = GalpadiData.formatDateWithDay(SELECTED_DATE);
  list.innerHTML = activities.length ? activities.map(a => activityRow(a, true)).join("") : `<div class="calendar-empty">Tidak ada kegiatan.</div>`;
}

function refreshActivityStatuses() {
  const activities = GalpadiData.loadActivities(SELECTED_DATE, true);
  const map = Object.fromEntries(activities.map(a => [a.id, a]));
  $$('[data-status-id]').forEach(el => {
    const item = map[el.dataset.statusId];
    if (!item) return;
    const st = GalpadiData.getActivityStatus(item);
    el.className = `activity-status ${st.cls}`;
    el.innerHTML = `<i class="fas ${st.icon}"></i>${st.text}`;
  });
}

function renderCalendar() {
  initUserAndWeather();
  const view = $("#calendar-view");
  if (!view) return;

  const crop = GalpadiData.getCropInfo(SELECTED_DATE);
  const season = crop.season;
  const activities = GalpadiData.loadActivities(SELECTED_DATE, true).sort((a, b) => String(a.start).localeCompare(String(b.start)));
  const visible = activities.slice(0, 4);
  const isToday = SELECTED_DATE === GalpadiData.dateKey();
  const activityTitle = isToday ? "Kegiatan Hari Ini" : `Kegiatan ${GalpadiData.formatDate(SELECTED_DATE)}`;

  view.innerHTML = `
    <section class="card calendar-card-main">
      <div class="calendar-title-row">
        <div><div class="title" style="margin:0"><i class="fas fa-calendar-days" style="color:var(--g)"></i> Kalender Budidaya Padi</div><div class="sub">Tetapkan tanggal tabur benih sekali. Klik setiap tanggal untuk melihat kartu informasi fase dan kegiatan.</div></div>
        <button class="crop-setup-button" onclick="openCropModal()"><i class="fas fa-seedling"></i> ${crop.configured ? "Ubah Tanggal Tabur" : "Tetapkan Tanggal Tabur"}</button>
      </div>

      <div class="season-info">
        <div><i class="fas fa-seedling"></i><span><b>${crop.configured ? `Tabur benih: ${GalpadiData.formatDate(crop.seedDate)}` : "Tanggal tabur benih belum ditentukan"}</b><small>${season.code} (${season.climate}) · jadwal tanam menyesuaikan lokasi dan varietas.</small></span></div>
        <div><i class="fas fa-clock"></i><span><b>${crop.configured ? `${crop.phase} · ${crop.hst + " HST"}` : "Tetapkan tanggal tabur benih"}</b><small>${crop.configured ? `Estimasi panen ${GalpadiData.formatDate(crop.harvestDate)}` : "Atur sekali tanggal awal tanam untuk memulai siklus."}</small></span></div>
      </div>

      <div class="calendar-toolbar">
        <button onclick="prevMonth()" title="Bulan sebelumnya"><i class="fas fa-chevron-left"></i></button>
        <b>${GalpadiData.MONTHS_LONG[CURRENT_MONTH]} ${CURRENT_YEAR}</b>
        <button onclick="nextMonth()" title="Bulan berikutnya"><i class="fas fa-chevron-right"></i></button>
      </div>
      <div class="calendar-weekdays"><span>Min</span><span>Sen</span><span>Sel</span><span>Rab</span><span>Kam</span><span>Jum</span><span>Sab</span></div>
      <div class="calendar-grid">${renderMonthGrid()}</div>
      <div class="calendar-legend"><span><i class="phase-dot pembibitan"></i> Tanam</span><span><i class="phase-dot vegetatif"></i> Vegetatif</span><span><i class="phase-dot generatif"></i> Generatif</span><span><i class="phase-dot panen"></i> Panen</span></div>
      <div class="calendar-source-note"><i class="fas fa-circle-info"></i><span>Acuan TABELA bersifat estimasi: pemupukan awal ±10 HST, susulan ±28 dan 43 HST, serta penyiangan ±20 dan 40 HST. Sesuaikan varietas, cuaca, analisis tanah, dan kondisi lapangan.</span></div>
    </section>

    <div class="calendar-bottom-grid">
      <section class="card activities-card">
        <div class="activities-head"><div><div class="title" style="margin:0"><i class="fas fa-list-check" style="color:var(--b)"></i> ${activityTitle}</div><div class="sub">${GalpadiData.formatDateWithDay(SELECTED_DATE)} · status berubah otomatis sesuai waktu.</div></div><button class="add-activity-btn" onclick="openAddActivityModal()"><i class="fas fa-plus"></i> Tambah</button></div>
        <div class="activities-list">${visible.length ? visible.map(a => activityRow(a)).join("") : `<div class="calendar-empty"><i class="fas fa-calendar-xmark"></i><span>Belum ada kegiatan pada tanggal ini.</span></div>`}</div>
        ${activities.length > 4 ? `<button class="see-all-btn" onclick="openAllActivitiesModal()">Lihat Semua Kegiatan (${activities.length}) <i class="fas fa-chevron-right"></i></button>` : ""}
      </section>

      <section class="card timeline-card">
        <div class="title" style="margin:0"><i class="fas fa-route" style="color:var(--g)"></i> Timeline Budidaya</div>
        <div class="sub timeline-sub">${crop.configured ? `Periode TABELA ${GalpadiData.formatDate(crop.seedDate)} – panen ${GalpadiData.formatDate(crop.harvestDate)}.` : "Belum ada siklus tanaman; tetapkan tanggal awal tanam."}</div>
        <div class="crop-progress"><div><span>Progress siklus</span><b>${crop.progress}%</b></div><i><span style="width:${crop.progress}%"></span></i></div>
        <div class="timeline-list-new">${crop.configured ? renderTimeline(crop) : `<div class="calendar-empty">Tetapkan tanggal awal tanam untuk membuat timeline.</div>`}</div>
        <div class="timeline-reference"><i class="fas fa-book-open"></i><span>HST = hari setelah tabur benih langsung (TABELA). Panen merupakan estimasi, disesuaikan varietas dan tingkat kematangan bulir.</span></div>
      </section>
    </div>

    <div id="crop-modal" class="modal-backdrop hide"><div class="modal-box"><div class="modal-head"><div><b><i class="fas fa-seedling"></i> Pengaturan Siklus Tanam Padi</b><span>Pengaturan awal sekali saja; gunakan tombol ini bila perlu mengoreksi tanggal.</span></div><button onclick="closeModal('crop-modal')"><i class="fas fa-xmark"></i></button></div><form class="activity-form" onsubmit="saveCropPlan(event)"><label><span>Tanggal tabur benih langsung (TABELA)</span><input type="date" id="crop-seed-date" required></label><label><span>Estimasi panen (85–160 HST sejak tabur)</span><input type="number" min="85" max="160" id="crop-harvest-hst" value="115" required></label><p class="crop-form-hint">Agenda tabur benih, pemupukan, penyiangan, pemantauan, dan estimasi panen dijadwalkan otomatis. Kegiatan dapat disunting atau dihapus melalui daftar.</p><div class="form-actions"><button type="button" class="secondary" onclick="closeModal('crop-modal')">Batal</button><button class="primary" type="submit"><i class="fas fa-check"></i> Terapkan Kalender</button></div></form></div></div>
    <div id="date-info-modal" class="modal-backdrop hide"><div class="modal-box"><div class="modal-head"><div><b><i class="fas fa-calendar-check"></i> Informasi Tanggal</b><span id="date-info-heading"></span></div><button onclick="closeModal('date-info-modal')"><i class="fas fa-xmark"></i></button></div><div id="date-info-body" class="date-info-body"></div><div class="form-actions"><button class="secondary" onclick="closeModal('date-info-modal')">Tutup</button></div></div></div>
    <div id="all-activities-modal" class="modal-backdrop hide">
      <div class="modal-box wide"><div class="modal-head"><div><b><i class="fas fa-list-check"></i> Semua Kegiatan</b><span id="all-activities-date">${GalpadiData.formatDateWithDay(SELECTED_DATE)}</span></div><button onclick="closeAllActivitiesModal()"><i class="fas fa-xmark"></i></button></div><div id="all-activities-list" class="modal-list"></div></div>
    </div>

    <div id="activity-modal" class="modal-backdrop hide">
      <div class="modal-box"><div class="modal-head"><div><b id="activity-modal-title"><i class="fas fa-plus-circle"></i> Tambah Kegiatan</b><span>Kegiatan default maupun kustom dapat diubah.</span></div><button onclick="closeActivityModal()"><i class="fas fa-xmark"></i></button></div>
        <form onsubmit="saveActivity(event)" class="activity-form">
          <div class="form-grid two"><label><span>Tanggal</span><input id="act-date" type="date" required></label><label><span>Zona</span><select id="act-zone"><option>Semua Zona</option><option>Zona A</option><option>Zona B</option></select></label></div>
          <div class="form-grid two"><label><span>Mulai</span><input id="act-start" type="time" required></label><label><span>Selesai</span><input id="act-end" type="time" required></label></div>
          <label><span>Jenis Kegiatan</span><input id="act-type" type="text" placeholder="Contoh: Penyiraman, Pemupukan, Kegiatan Kustom"></label>
          <label><span>Nama Kegiatan</span><input id="act-title" type="text" placeholder="Tulis nama kegiatan" required></label>
          <label><span>Deskripsi</span><textarea id="act-desc" rows="3" placeholder="Keterangan kegiatan..."></textarea></label>
          <div class="form-actions"><button type="button" class="secondary" onclick="closeActivityModal()">Batal</button><button type="submit" class="primary"><i class="fas fa-check"></i> Simpan</button></div>
        </form>
      </div>
    </div>`;

  if (STATUS_TIMER) clearInterval(STATUS_TIMER);
  STATUS_TIMER = setInterval(() => {
    const today = GalpadiData.dateKey();
    if (window.GALPADI_CALENDAR_DAY !== today) { window.GALPADI_CALENDAR_DAY = today; renderCalendar(); }
    else refreshActivityStatuses();
  }, 30000);
  window.GALPADI_CALENDAR_DAY = GalpadiData.dateKey();
}

document.addEventListener("DOMContentLoaded", renderCalendar);

window.addEventListener("galpadi-crop-updated", () => renderCalendar());
window.addEventListener("storage", e => {
  if (e.key === "galpadi_crop_cycle_v3" || (e.key && e.key.startsWith("galpadi_calendar_activities_"))) renderCalendar();
});
