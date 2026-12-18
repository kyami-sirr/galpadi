/* GALPADI - Data bersama: kalender tanam padi, kegiatan, dan log kontrol. */
(function () {
  const ACTIVITY_PREFIX = "galpadi_calendar_activities_";
  const CONTROL_LOG_KEY = "galpadi_control_log_v2";
  const PHASE_KEY = "galpadi_phase";

  const DAY = 86400000;
  const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agt", "Sep", "Okt", "Nov", "Des"];
  const MONTHS_LONG = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
  const DAYS = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];

  // Satu sumber acuan untuk Automatic Mode, Monitoring, dan Dashboard.
  const AUTO_DEFAULTS = {
    Pembibitan: { soil:[60,85], ph:[5.5,6.5], tds:[400,600], flow:[0.5,1.5], temp:[22,32], hum:[60,90] },
    Vegetatif:  { soil:[30,80], ph:[5.5,6.5], tds:[500,1000], flow:[0.5,2.0], temp:[20,35], hum:[50,90] },
    Generatif:  { soil:[60,85], ph:[5.5,6.5], tds:[1000,1400], flow:[0.5,2.5], temp:[22,34], hum:[55,85] },
    Panen:      { soil:[30,50], ph:[5.5,6.5], tds:[300,600], flow:[0.2,1.0], temp:[20,35], hum:[40,80] }
  };

  function getAutoPhase(value = new Date()) {
    const saved = localStorage.getItem(PHASE_KEY);
    if (saved && AUTO_DEFAULTS[saved]) return saved;
    const crop = getCropInfo(value);
    return AUTO_DEFAULTS[crop.phaseGroup] ? crop.phaseGroup : "Vegetatif";
  }

  function getAutoParams(phase = getAutoPhase()) {
    const fallback = AUTO_DEFAULTS[phase] || AUTO_DEFAULTS.Vegetatif;
    try {
      const saved = JSON.parse(localStorage.getItem("galpadi_params_" + phase) || "null");
      const valid = saved && ["soil","ph","tds","flow","temp","hum"].every(k =>
        Array.isArray(saved[k]) && saved[k].length >= 2 && Number.isFinite(+saved[k][0]) && Number.isFinite(+saved[k][1]) && +saved[k][0] < +saved[k][1]);
      if (valid) return JSON.parse(JSON.stringify(saved));
    } catch (e) {}
    return JSON.parse(JSON.stringify(fallback));
  }

  function autoRangeText(key, params = getAutoParams()) {
    const pair = params && params[key];
    if (!Array.isArray(pair)) return "";
    const unit = {soil:"%",tds:" ppm",ph:"",flow:" L/menit",temp:" °C",hum:"%"}[key] || "";
    const dec = (key === "ph" || key === "flow" || key === "temp") ? 1 : 0;
    const n = v => (+v).toFixed(dec).replace(".", ",");
    return `Acuan Auto: ${n(pair[0])}–${n(pair[1])}${unit}`;
  }

  function evaluateSensorStatus(key, value, actuators = {}, params = getAutoParams()) {
    const n = +value;
    if (!Number.isFinite(n)) return { text:"Belum ada data", cls:"gray", reason:"no_data" };
    const pair = params && params[key];
    if (!Array.isArray(pair)) return { text:"Normal", cls:"green", reason:"normal" };

    // Flow hanya dinilai saat salah satu pompa benar-benar ON. Saat pompa OFF, 0 L/menit adalah standby, bukan gangguan.
    if (key === "flow" && !(actuators.pa || actuators.pn))
      return { text:"Standby", cls:"gray", reason:"standby" };

    const min = +pair[0], max = +pair[1];
    if (n < min) return { text:"Perlu diperhatikan · di bawah batas", cls:"warn", reason:"below", min, max };
    if (n > max) return { text:"Perlu diperhatikan · di atas batas", cls:"warn", reason:"above", min, max };
    return { text:"Normal", cls:"green", reason:"normal", min, max };
  }

  function pad(n) { return String(n).padStart(2, "0"); }

  function toDate(value) {
    if (value instanceof Date) return new Date(value.getFullYear(), value.getMonth(), value.getDate(), value.getHours(), value.getMinutes(), value.getSeconds(), value.getMilliseconds());
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const [y, m, d] = value.split("-").map(Number);
      return new Date(y, m - 1, d);
    }
    const d = value ? new Date(value) : new Date();
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
  }

  function dateKey(value = new Date()) {
    const d = toDate(value);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function formatDate(value, longMonth = false) {
    const d = toDate(value);
    const months = longMonth ? MONTHS_LONG : MONTHS_SHORT;
    return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
  }

  function formatDateWithDay(value) {
    const d = toDate(value);
    return `${DAYS[d.getDay()]}, ${formatDate(d, true)}`;
  }

  function addDays(value, days) {
    const d = toDate(value);
    d.setDate(d.getDate() + days);
    return d;
  }

  function diffDays(a, b) {
    const da = toDate(a); da.setHours(0, 0, 0, 0);
    const db = toDate(b); db.setHours(0, 0, 0, 0);
    return Math.floor((da - db) / DAY);
  }

  /*
   * Kalender musim tanam umum Indonesia.
   * Pembagian operasional aplikasi: MT I Okt-Jan, MT II Feb-Mei, MT III Jun-Sep.
   * Ini adalah acuan umum nasional; waktu lokal tetap dapat bergeser mengikuti hujan dan air tersedia.
   */
  function getSeasonInfo(value = new Date()) {
    const d = toDate(value);
    const y = d.getFullYear();
    const m = d.getMonth();
    let code, name, start, end, climate, note;

    if (m >= 9) {
      code = "MT I";
      name = "Musim Tanam I";
      start = new Date(y, 9, 1);
      end = new Date(y + 1, 0, 31);
      climate = "awal musim hujan";
      note = "Acuan umum nasional: Oktober–Januari.";
    } else if (m === 0) {
      code = "MT I";
      name = "Musim Tanam I";
      start = new Date(y - 1, 9, 1);
      end = new Date(y, 0, 31);
      climate = "musim hujan";
      note = "Acuan umum nasional: Oktober–Januari.";
    } else if (m >= 1 && m <= 4) {
      code = "MT II";
      name = "Musim Tanam II";
      start = new Date(y, 1, 1);
      end = new Date(y, 4, 31);
      climate = "akhir musim hujan / marengan";
      note = "Acuan umum nasional: Februari–Mei.";
    } else {
      code = "MT III";
      name = "Musim Tanam III";
      start = new Date(y, 5, 1);
      end = new Date(y, 8, 30);
      climate = "musim kemarau";
      note = "Acuan umum nasional: Juni–September.";
    }

    return { code, name, start, end, climate, note };
  }

  // TABELA: semua usia dihitung sejak benih ditebar langsung di lahan (HST).
  const CROP_KEY = "galpadi_crop_cycle_v3";
  function getCropSettings() {
    try {
      const v = JSON.parse(localStorage.getItem(CROP_KEY) || "null");
      if (v && /^\d{4}-\d{2}-\d{2}$/.test(v.seedDate) && Number.isInteger(v.harvestHst))
        return {seedDate:v.seedDate, nurseryDays:0, harvestHst:v.harvestHst};
    } catch(e) { /* belum ada pengaturan */ }
    return null;
  }
  function setCropSettings(seedDate, nurseryDays = 0, harvestHst = 115) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(seedDate) || dateKey(toDate(seedDate)) !== seedDate) throw Error("Tanggal tabur benih tidak valid.");
    if (!Number.isInteger(+harvestHst) || +harvestHst < 85 || +harvestHst > 160) throw Error("Perkiraan panen 85–160 hari setelah tabur.");
    const v = {seedDate, nurseryDays:0, harvestHst:+harvestHst, cultivation:"tabela"};
    localStorage.setItem(CROP_KEY, JSON.stringify(v));
    window.dispatchEvent(new Event("galpadi-crop-updated"));
    return v;
  }
  function getCropSchedule() {
    const cfg = getCropSettings();
    if (!cfg) return [];
    const seed = toDate(cfg.seedDate);
    const milestones = [
      [-7,"Persiapan lahan","Persiapan","Olah lahan, ratakan permukaan, cek saluran dan ketersediaan air."],
      [0,"Tabur benih langsung (TABELA)","Tanam","Benih ditebar langsung di lahan; hari ini dihitung sebagai 0 HST."],
      [5,"Pemeriksaan perkecambahan","Monitoring","Cek kemunculan kecambah, kelembapan tanah, dan gangguan OPT."],
      [10,"Pemupukan awal","Pemupukan","Evaluasi kebutuhan pupuk berdasarkan rekomendasi setempat dan hasil uji tanah."],
      [14,"Pemeriksaan populasi dan gulma","Perawatan","Periksa kerapatan tanaman serta pertumbuhan gulma."],
      [20,"Penyiangan gulma 1","Penyiangan","Penyiangan dini sesuai kepadatan gulma di sistem tanam benih langsung."],
      [28,"Pemupukan susulan 1","Pemupukan","Pemupukan susulan sesuai varietas, rekomendasi lokal, dan kondisi tanaman."],
      [40,"Penyiangan gulma 2","Penyiangan","Periksa gulma sebelum memasuki fase pembentukan malai."],
      [43,"Pemupukan susulan 2","Pemupukan","Tinjau kebutuhan pupuk berdasarkan status hara dan fase pertumbuhan."],
      [60,"Pemantauan fase generatif","Monitoring","Amati primordia dan kemunculan malai; waktu aktual tergantung varietas."],
      [80,"Pemantauan pembungaan dan pengisian gabah","Monitoring","Pantau kondisi air, penyakit malai, dan pembentukan gabah."],
      [cfg.harvestHst-10,"Pemeriksaan kematangan gabah","Panen","Evaluasi gabah masak dan cuaca sebelum menetapkan panen aktual."],
      [cfg.harvestHst,"Estimasi panen","Panen","Estimasi berdasarkan umur varietas; panen setelah pemeriksaan kematangan gabah."]
    ];
    return milestones.map(([offset,title,type,description],i)=>({id:`crop-${cfg.seedDate}-${i}`,date:dateKey(addDays(seed,offset)),title,type,description,zone:"Semua Zona",start:"08:00",end:"08:30",source:"crop",offset}));
  }
  function getCropInfo(value = new Date()) {
    const date=toDate(value), cfg=getCropSettings();
    const season=getSeasonInfo(cfg ? cfg.seedDate : date);
    if(!cfg) return {date,configured:false,season,hst:0,hss:0,phase:"Belum diatur",phaseGroup:"Pembibitan",progress:0,plantingDate:null,seedDate:null,harvestDate:null};
    const seedDate=toDate(cfg.seedDate), plantingDate=seedDate;
    const days=diffDays(date,seedDate), harvestDate=addDays(seedDate,cfg.harvestHst);
    let phase="Vegetatif",phaseGroup="Vegetatif";
    if(days<0){phase="Belum mulai";phaseGroup="Pembibitan";}
    else if(days>=cfg.harvestHst){phase="Panen (estimasi)";phaseGroup="Panen";}
    else if(days>=60){phase="Generatif";phaseGroup="Generatif";}
    const progress=Math.max(0,Math.min(100,Math.round(days/cfg.harvestHst*100)));
    return {date,configured:true,season,hst:Math.max(0,days),hss:Math.max(0,days),phase,phaseGroup,progress,plantingDate,seedDate,harvestDate,harvestHst:cfg.harvestHst,nurseryDays:0};
  }

  function defaultActivityTemplate(value) {
    const k=dateKey(value);
    const routine=[
      {start:"06:00",end:"06:20",type:"Monitoring",title:"Pemeriksaan air dan kondisi tanaman",zone:"Semua Zona",description:"Evaluasi kebutuhan irigasi berdasarkan kondisi aktual, bukan penyiraman wajib."},
      {start:"16:00",end:"16:15",type:"Monitoring",title:"Pemantauan sore",zone:"Semua Zona",description:"Periksa pertumbuhan, kesehatan tanaman dan kebutuhan air."}
    ];
    const milestones=getCropSchedule().filter(a=>a.date===k);
    return [...routine.map((a,i)=>({id:`routine-${k}-${i}`,date:k,source:"default",...a})),...milestones];
  }

  function syncCropActivities() {
    const cfg=getCropSettings();
    const version="galpadi_crop_synced_"+(cfg?cfg.seedDate+"_"+cfg.nurseryDays+"_"+cfg.harvestHst:"none");
    if(localStorage.getItem("galpadi_last_crop_sync")===version) return;
    const oldPrefix=ACTIVITY_PREFIX;
    for(let i=localStorage.length-1;i>=0;i--){
      const key=localStorage.key(i);
      if(!key || !key.startsWith(oldPrefix)) continue;
      try {
        const arr=JSON.parse(localStorage.getItem(key)||"[]");
        if(Array.isArray(arr)) localStorage.setItem(key,JSON.stringify(arr.filter(a=>a.source!=="crop")));
      }catch(e){}
    }
    localStorage.setItem("galpadi_last_crop_sync",version);
  }
  function activityStorageKey(value) { return ACTIVITY_PREFIX + dateKey(value); }

  function loadActivities(value, seedDefaults = true) {
    const key = activityStorageKey(value);
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const defaults=defaultActivityTemplate(value).filter(a=>a.source==="crop");
          const removed=JSON.parse(localStorage.getItem("galpadi_deleted_crop_"+dateKey(value))||"[]");
          const existing=new Set(parsed.map(a=>a.id));
          return [...parsed,...defaults.filter(a=>!existing.has(a.id)&&!removed.includes(a.id))];
        }
      }
    } catch (e) { console.warn("Gagal membaca kegiatan", e); }

    if (!seedDefaults) return [];
    const seeded = defaultActivityTemplate(value);
    saveActivities(value, seeded);
    return seeded;
  }

  function saveActivities(value, activities) {
    try { localStorage.setItem(activityStorageKey(value), JSON.stringify(activities)); } catch (e) { console.warn("Gagal menyimpan kegiatan", e); }
    return activities;
  }

  function getCustomActivities(value) {
    return loadActivities(value, false).filter(a => a.source === "custom");
  }

  function addActivity(activity) {
    const date = activity.date || dateKey();
    const arr = loadActivities(date, true);
    const item = {
      id: activity.id || `custom-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
      date,
      source: "custom",
      start: activity.start || "08:00",
      end: activity.end || activity.start || "08:15",
      type: activity.type || "Kegiatan",
      title: activity.title || activity.type || "Kegiatan",
      zone: activity.zone || "Semua Zona",
      description: activity.description || ""
    };
    arr.push(item);
    arr.sort((a, b) => String(a.start).localeCompare(String(b.start)));
    saveActivities(date, arr);
    return item;
  }

  function updateActivity(id, previousDate, patch) {
    const oldDate = previousDate || patch.date || dateKey();
    const oldArr = loadActivities(oldDate, true);
    const idx = oldArr.findIndex(a => a.id === id);
    if (idx < 0) return null;
    const current = oldArr[idx];
    const newDate = patch.date || current.date || oldDate;
    // Kegiatan default yang diedit user dianggap kegiatan manual/kustom sehingga
    // dapat muncul pula pada ringkasan jadwal manual di Dashboard.
    const source = patch.source || (current.source === "default" ? "custom" : current.source);
    const updated = { ...current, ...patch, id, date: newDate, source };

    if (dateKey(newDate) !== dateKey(oldDate)) {
      oldArr.splice(idx, 1);
      saveActivities(oldDate, oldArr);
      const newArr = loadActivities(newDate, true);
      newArr.push(updated);
      newArr.sort((a, b) => String(a.start).localeCompare(String(b.start)));
      saveActivities(newDate, newArr);
    } else {
      oldArr[idx] = updated;
      oldArr.sort((a, b) => String(a.start).localeCompare(String(b.start)));
      saveActivities(oldDate, oldArr);
    }
    return updated;
  }

  function deleteActivity(id, value) {
    if (String(id).startsWith("crop-")) {
      const key="galpadi_deleted_crop_"+dateKey(value);
      let deleted=[];
      try {deleted=JSON.parse(localStorage.getItem(key)||"[]");}catch(e){}
      if(!deleted.includes(id)) deleted.push(id);
      localStorage.setItem(key,JSON.stringify(deleted));
    }
    const arr = loadActivities(value, true);
    const next = arr.filter(a => a.id !== id);
    saveActivities(value, next);
    return next.length !== arr.length;
  }

  function minutesOf(time) {
    const m = String(time || "00:00").match(/^(\d{1,2}):(\d{2})/);
    return m ? (+m[1] * 60 + +m[2]) : 0;
  }

  function getActivityStatus(activity, now = new Date()) {
    const current = toDate(now);
    const currentKey = dateKey(current);
    const activityKey = dateKey(activity.date);
    if (activityKey < currentKey) return { text: "Selesai", cls: "green", icon: "fa-check" };
    if (activityKey > currentKey) return { text: "Terjadwal", cls: "gray", icon: "fa-clock" };

    const nowMin = current.getHours() * 60 + current.getMinutes();
    const start = minutesOf(activity.start);
    const end = Math.max(start + 1, minutesOf(activity.end));
    if (nowMin < start) return { text: "Terjadwal", cls: "gray", icon: "fa-clock" };
    if (nowMin <= end) return { text: "Berjalan", cls: "blue", icon: "fa-play" };
    return { text: "Selesai", cls: "green", icon: "fa-check" };
  }

  function getControlLog() {
    try {
      const arr = JSON.parse(localStorage.getItem(CONTROL_LOG_KEY) || "[]");
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function addControlLog(entry) {
    const arr = getControlLog();
    const ts = entry.timestamp || Date.now();
    const item = {
      id: entry.id || `log-${ts}-${Math.random().toString(16).slice(2, 6)}`,
      timestamp: ts,
      zone: entry.zone || "ALL",
      action: entry.action || "",
      output: entry.output || "",
      mode: entry.mode || "",
      state: entry.state || "",
      result: entry.result || "success"
    };
    // Hindari log ganda dari status + telemetry yang membawa keadaan output sama.
    const duplicate = arr.find(x =>
      x.output === item.output && x.action === item.action && x.state === item.state &&
      Math.abs((+x.timestamp || 0) - ts) < 1500);
    if (duplicate) return duplicate;
    arr.unshift(item);
    try { localStorage.setItem(CONTROL_LOG_KEY, JSON.stringify(arr.slice(0, 500))); } catch (e) { console.warn("Gagal menyimpan log kontrol", e); }
    window.dispatchEvent(new CustomEvent("galpadi-output-log-updated", { detail:item }));
    return item;
  }

  function getTodayControlLog(value = new Date()) {
    const key = dateKey(value);
    return getControlLog().filter(x => dateKey(new Date(+x.timestamp || 0)) === key);
  }

  function outputLabel(key) {
    return ({pa:"Pompa Air",pn:"Pompa Nutrisi",sw:"Solenoid Air",sn:"Solenoid Nutrisi",za:"Solenoid Zona A",zb:"Solenoid Zona B"})[key] || key || "Output";
  }

  function clearControlLog() {
    localStorage.removeItem(CONTROL_LOG_KEY);
  }

  window.GalpadiData = {
    dateKey,
    toDate,
    addDays,
    diffDays,
    formatDate,
    formatDateWithDay,
    getSeasonInfo,
    getCropInfo,
    getCropSettings,
    setCropSettings,
    getCropSchedule,
    syncCropActivities,
    defaultActivityTemplate,
    loadActivities,
    saveActivities,
    getCustomActivities,
    addActivity,
    updateActivity,
    deleteActivity,
    getActivityStatus,
    getControlLog,
    addControlLog,
    clearControlLog,
    getTodayControlLog,
    outputLabel,
    getAutoPhase,
    getAutoParams,
    autoRangeText,
    evaluateSensorStatus,
    AUTO_DEFAULTS,
    MONTHS_SHORT,
    MONTHS_LONG,
    DAYS
  };
})();
