/* GALPADI - MQTT client (browser -> EMQX Cloud lewat WSS)
 * API utama:
 *   GalpadiMQTT.on("telemetry"|"status"|"ack"|"alert"|"connection", fn)
 *   GalpadiMQTT.control(zone, action, state)
 *   GalpadiMQTT.setMode(mode, zone)
 *   GalpadiMQTT.sendConfig(cfg)
 *   GalpadiMQTT.history.all() / .range(startMs, endMs)
 *   GalpadiMQTT.state
 */
(function () {
  let C = {};
  const T = { all: "", telemetry: "", status: "", control: "", ack: "", alert: "" };
  const OFFLINE_AFTER_MS = 30000;
  const HISTORY_KEY = "galpadi_telemetry_history_v2";
  const HISTORY_SAMPLE_MS = 60000;
  const HISTORY_RETENTION_MS = 180 * 86400000;
  const HISTORY_MAX = 25000;

  function setTopics(id) {
    const base = `galpadi/${id}`;
    Object.assign(T, {
      all: `${base}/#`, telemetry: `${base}/telemetry`, status: `${base}/status`,
      control: `${base}/control`, ack: `${base}/ack`, alert: `${base}/alert`
    });
  }

  const listeners = {};
  const state = {
    broker: false,
    deviceOnline: false,
    deviceId: null,
    sensor: {},
    actuators: { pa: 0, pn: 0, sw: 0, sn: 0, za: 0, zb: 0 },
    mode: null,
    autoZone: null,
    lastSeen: 0
  };

  let client = null;
  let offlineTimer = null;
  let lastHistoryWrite = 0;
  let previousActuators = null;

  function inferZone(a) {
    if (a.za && a.zb) return "ALL";
    if (a.za) return "A";
    if (a.zb) return "B";
    return "ALL";
  }

  function recordActuatorTransitions(current) {
    const now = Date.now();
    const snapshot = { pa:+!!current.pa, pn:+!!current.pn, sw:+!!current.sw, sn:+!!current.sn, za:+!!current.za, zb:+!!current.zb };
    if (previousActuators === null) { previousActuators = snapshot; return; }
    if (window.GalpadiData && typeof window.GalpadiData.addControlLog === "function") {
      for (const key of ["pa","pn","sw","sn","za","zb"]) {
        if (snapshot[key] !== previousActuators[key]) {
          window.GalpadiData.addControlLog({
            timestamp: now, output:key, state:snapshot[key] ? "ON" : "OFF",
            zone:inferZone(snapshot), mode:state.mode || "", result:"success"
          });
        }
      }
    }
    previousActuators = snapshot;
  }

  function emit(evt, data) {
    (listeners[evt] || []).forEach(fn => {
      try { fn(data); } catch (e) { console.error(e); }
    });
  }

  function on(evt, fn) {
    (listeners[evt] = listeners[evt] || []).push(fn);
    if (evt === "connection") fn({ broker: state.broker, deviceOnline: state.deviceOnline });
    if (evt === "telemetry" && state.lastSeen) fn({ sensor: { ...state.sensor }, actuators: { ...state.actuators }, lastSeen: state.lastSeen });
    if (evt === "status" && state.lastSeen) fn({ actuators: { ...state.actuators }, mode: state.mode, autoZone: state.autoZone, lastSeen: state.lastSeen });
  }

  const num = v => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const bool = v => (v === true || v === 1 || v === "1" || String(v).toUpperCase() === "ON" || String(v).toLowerCase() === "true") ? 1 : 0;
  const pick = (o, keys) => {
    for (const k of keys) if (o && o[k] != null) return o[k];
    return undefined;
  };

  function normSensor(d) {
    const src = pick(d, ["s", "sensor", "sensors", "data"]) || d;
    const out = {};
    const map = {
      soil: ["soil", "soil_moisture", "soilMoisture", "moisture"],
      tds: ["tds", "tds_ppm"],
      ph: ["ph", "pH"],
      flow: ["flow", "flow_rate", "flowRate"],
      temp: ["temp", "temperature", "suhu"],
      hum: ["hum", "humidity", "rh"]
    };
    for (const k in map) {
      const v = num(pick(src, map[k]));
      if (v !== undefined) out[k] = v;
    }
    return out;
  }

  function normActuators(d) {
    if (!d || typeof d !== "object") return {};
    const nested = pick(d, ["a", "actuators", "actuator", "relay", "relays", "state"]);
    const src = nested && typeof nested === "object" ? nested : d;
    const out = {};
    const map = {
      pa: ["pa", "pump_water", "water_pump", "pompa_air", "CH1", "ch1"],
      pn: ["pn", "pump_nutrient", "nutrient_pump", "pompa_nutrisi", "CH2", "ch2"],
      sw: ["sw", "sv_water", "solenoid_water", "solenoid_air", "CH3", "ch3"],
      sn: ["sn", "sv_nutrient", "solenoid_nutrient", "solenoid_nutrisi", "CH4", "ch4"],
      za: ["za", "zone_a", "zoneA", "zona_a", "CH5", "ch5"],
      zb: ["zb", "zone_b", "zoneB", "zona_b", "CH6", "ch6"]
    };
    for (const k in map) {
      const v = pick(src, map[k]);
      if (v !== undefined) out[k] = bool(v);
    }
    return out;
  }

  function readHistory() {
    try {
      const arr = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      console.warn("Histori telemetry tidak dapat dibaca", e);
      return [];
    }
  }

  function writeHistory(arr) {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(arr)); }
    catch (e) { console.warn("Histori telemetry tidak dapat disimpan", e); }
  }

  function persistHistoryPoint(point) {
    // Simpan juga ke server agar tren tetap tersedia lintas halaman/perangkat/browser.
    // Gagal tersimpan ke server tidak mengganggu monitoring real-time maupun cache lokal.
    fetch("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ts: point.t,
        sensor: point.s,
        actuators: point.a
      })
    }).catch(() => {});
  }

  function recordHistory(force = false) {
    const now = Date.now();
    if (!force && now - lastHistoryWrite < HISTORY_SAMPLE_MS) return;
    if (!Object.keys(state.sensor).length) return;
    lastHistoryWrite = now;

    const cutoff = now - HISTORY_RETENTION_MS;
    const arr = readHistory().filter(p => p && p.t >= cutoff);
    const point = { t: now, s: { ...state.sensor }, a: { ...state.actuators } };
    arr.push(point);
    writeHistory(arr.slice(-HISTORY_MAX));
    persistHistoryPoint(point);
  }

  const history = {
    all(includeLive = true) {
      const arr = readHistory();
      if (includeLive && state.lastSeen && Object.keys(state.sensor).length) {
        const last = arr[arr.length - 1];
        if (!last || Math.abs(state.lastSeen - last.t) > 5000) {
          arr.push({ t: state.lastSeen, s: { ...state.sensor }, a: { ...state.actuators }, live: true });
        }
      }
      return arr;
    },
    range(startMs, endMs, includeLive = true) {
      return history.all(includeLive).filter(p => p && p.t >= startMs && p.t < endMs);
    },
    clear() { localStorage.removeItem(HISTORY_KEY); }
  };

  function markAlive() {
    state.lastSeen = Date.now();
    if (!state.deviceOnline) {
      state.deviceOnline = true;
      emit("connection", { broker: state.broker, deviceOnline: true });
    }
  }

  function recordControlAck(d) {
    // Aktivitas sukses dicatat dari perubahan output fisik/status ESP32, bukan dari klik/perintah.
    // ACK gagal tetap dicatat agar penolakan perintah dapat diaudit.
    if (!d || typeof d !== "object") return;
    const result = String(d.result || "").toLowerCase();
    if (!result || result === "success") return;
    if (window.GalpadiData && typeof window.GalpadiData.addControlLog === "function") {
      window.GalpadiData.addControlLog({
        timestamp:Date.now(), zone:String(d.zone || "ALL").toUpperCase(),
        action:String(d.action || "").toLowerCase(), state:String(d.state || "").toUpperCase(),
        result
      });
    }
  }

  function onMessage(topic, payload) {
    const raw = payload.toString();
    let d = null;
    try { d = JSON.parse(raw); } catch (e) { /* payload non JSON */ }

    if (topic === T.telemetry) {
      if (!d || typeof d !== "object") return;
      state.sensor = Object.assign({}, state.sensor, normSensor(d));
      // Jika firmware menandai pembacaan pH tidak valid, jangan mempertahankan
      // nilai pH lama di UI. Monitoring akan menampilkan -- sampai sensor valid.
      if (d.ph_valid === false) delete state.sensor.ph;
      Object.assign(state.actuators, normActuators(d));
      if (d.mode) state.mode = String(d.mode).toLowerCase();
      if (d.auto_zone) state.autoZone = String(d.auto_zone).toUpperCase();
      recordActuatorTransitions(state.actuators);
      markAlive();
      recordHistory(false);
      emit("telemetry", { sensor: { ...state.sensor }, actuators: { ...state.actuators }, lastSeen: state.lastSeen });
      return;
    }

    if (topic === T.status) {
      const txt = (d && typeof d === "object") ? (d.status || d.online) : raw.replace(/"/g, "");
      if (typeof txt === "string" && txt.toLowerCase() === "offline") {
        state.deviceOnline = false;
        emit("connection", { broker: state.broker, deviceOnline: false });
        return;
      }
      if (typeof txt === "string" && txt.toLowerCase() === "online") markAlive();
      if (d && typeof d === "object") {
        Object.assign(state.actuators, normActuators(d));
        if (d.mode) state.mode = String(d.mode).toLowerCase();
        if (d.auto_zone) state.autoZone = String(d.auto_zone).toUpperCase();
        recordActuatorTransitions(state.actuators);
        markAlive();
        emit("status", { actuators: { ...state.actuators }, mode: state.mode, autoZone: state.autoZone, lastSeen: state.lastSeen });
      }
      return;
    }

    if (topic === T.ack) {
      recordControlAck(d);
      emit("ack", d || raw);
      return;
    }

    if (topic === T.alert) {
      emit("alert", d || raw);
      toast("Peringatan: " + (d && (d.message || d.msg) || raw), "#EF4444");
    }
  }

  let connecting = false;
  async function connect() {
    if (client || connecting) return;
    if (typeof mqtt === "undefined") {
      console.error("mqtt.js belum dimuat");
      return;
    }
    connecting = true;
    try {
      const r = await fetch("/api/mqtt-config");
      if (r.status === 401) { location.href = "login.html"; return; }
      if (r.status === 404) { location.href = "device.html"; return; }
      if (!r.ok) {
        toast((await r.json().catch(() => ({}))).detail || "Konfigurasi MQTT gagal dimuat.", "#EF4444");
        return;
      }
      C = await r.json();
    } catch (e) {
      console.error(e);
      toast("Server tidak tersedia.", "#EF4444");
      return;
    } finally {
      connecting = false;
    }

    setTopics(C.device_id);
    state.deviceId = C.device_id;
    const clientId = `${C.client_prefix}-${Math.random().toString(16).slice(2, 8)}`;
    client = mqtt.connect(C.url, {
      clientId,
      username: C.username,
      password: C.password,
      protocolVersion: 4,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 4000,
      connectTimeout: 10000
    });

    client.on("connect", () => {
      state.broker = true;
      client.subscribe(T.all, { qos: 0 }, err => { if (err) console.error("subscribe gagal", err); });
      emit("connection", { broker: true, deviceOnline: state.deviceOnline });
    });
    client.on("close", () => {
      state.broker = false;
      state.deviceOnline = false;
      emit("connection", { broker: false, deviceOnline: false });
    });
    client.on("error", e => console.error("MQTT error:", e && e.message || e));
    client.on("message", onMessage);

    clearInterval(offlineTimer);
    offlineTimer = setInterval(() => {
      if (state.deviceOnline && Date.now() - state.lastSeen > OFFLINE_AFTER_MS) {
        state.deviceOnline = false;
        emit("connection", { broker: state.broker, deviceOnline: false });
      }
    }, 5000);
  }

  function publish(obj) {
    if (!client || !state.broker) {
      toast("Belum terhubung ke broker MQTT.", "#EF4444");
      return false;
    }
    client.publish(T.control, JSON.stringify(obj), { qos: 1 });
    return true;
  }

  function control(zone, action, st) {
    return publish({ mode: "manual", zone, action, state: st });
  }

  function setMode(mode, zone) {
    const payload = { mode };
    if (zone) payload.zone = zone;
    return publish(payload);
  }

  function sendConfig(cfg) {
    return publish({ mode: "config", config: cfg });
  }

  function toast(msg, color) {
    const n = document.createElement("div");
    n.style.cssText = `position:fixed;top:16px;right:16px;background:${color || "#00873E"};color:#fff;padding:10px 18px;border-radius:10px;font-size:12px;font-weight:700;z-index:9999;box-shadow:0 4px 12px rgba(0,0,0,.15);max-width:80vw`;
    n.textContent = msg;
    document.body.appendChild(n);
    setTimeout(() => n.remove(), 3500);
  }

  window.GalpadiMQTT = { on, connect, control, setMode, sendConfig, state, topics: T, toast, history };
  connect();
})();
