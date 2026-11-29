/* YUNCO — Sincronización en la nube (Firebase / Firestore)
 * Se carga como PRIMER script de cada página. No cambia cómo funciona el sistema:
 * sigue guardando en localStorage y, además, copia cada cambio a la nube y trae
 * los cambios de los otros dispositivos.
 */
(function () {
  if (window.__yuncoSync) return;
  window.__yuncoSync = true;

  var FIREBASE_CONFIG = {
    apiKey: "AIzaSyB4n2IiduGSEmJnqdSkXZiwSdPouuOLy_Y",
    authDomain: "yunco-sistema.firebaseapp.com",
    projectId: "yunco-sistema",
    storageBucket: "yunco-sistema.firebasestorage.app",
    messagingSenderId: "939602449504",
    appId: "1:939602449504:web:2da2c366f0f36bf8869f05"
  };
  var SDK = "https://www.gstatic.com/firebasejs/10.12.2/";
  var COL = "yunco_data", COL_CH = "yunco_chunks";
  var CHUNK = 300000;                       // caracteres por documento (límite Firestore ~1 MB)
  var EXCLUIR = { yunco_session: 1, yunco_sync_meta: 1 };
  var LENTOS = { yunco_audit_op: 1, yunco_audit_sys: 1 };

  var ls = window.localStorage;
  var P = Storage.prototype;
  var nSet = P.setItem, nRem = P.removeItem, nGet = P.getItem;

  var listo = false;          // terminó la primera sincronización
  var aplicando = false;      // estamos escribiendo un cambio que vino de la nube
  var db = null, fbAuth = null;
  var sucios = {};            // claves que la página escribió antes de terminar la primera sincronización
  var escuchando = false;
  var pendientes = {};        // clave -> timer
  var estadoEl = null;

  function sincronizable(k) {
    return typeof k === "string" && k.indexOf("yunco_") === 0 && !EXCLUIR[k];
  }
  function leerMeta() {
    try { return JSON.parse(nGet.call(ls, "yunco_sync_meta") || "{}"); } catch (e) { return {}; }
  }
  function guardarMeta(m) { try { nSet.call(ls, "yunco_sync_meta", JSON.stringify(m)); } catch (e) {} }
  function setMeta(k, t) { var m = leerMeta(); m[k] = t; guardarMeta(m); }

  // ── Interceptar escrituras de localStorage ─────────────────────
  P.setItem = function (k, v) {
    nSet.call(this, k, v);
    if (this === ls && !aplicando && sincronizable(k)) cambioLocal(k, false);
  };
  P.removeItem = function (k) {
    nRem.call(this, k);
    if (this === ls && !aplicando && sincronizable(k)) cambioLocal(k, true);
  };

  function cambioLocal(k, borrado) {
    if (!listo) { sucios[k] = 1; return; }   // antes de sincronizar no marcamos nada (evita pisar la nube con datos por defecto)
    setMeta(k, Date.now());
    programarPush(k, borrado);
  }
  function programarPush(k, borrado) {
    if (pendientes[k]) clearTimeout(pendientes[k]);
    pendientes[k] = setTimeout(function () {
      delete pendientes[k];
      push(k, borrado);
    }, LENTOS[k] ? 8000 : 1200);
    estado("sync");
  }

  // ── Subir a la nube ────────────────────────────────────────────
  function push(k, borrado) {
    if (!db || !fbAuth || !fbAuth.currentUser) return Promise.resolve();
    var t = leerMeta()[k] || Date.now();
    var ref = db.collection(COL).doc(k);
    if (borrado || nGet.call(ls, k) === null) {
      return ref.set({ t: t, del: true, n: 0, v: "" }).then(ok, fallo);
    }
    var v = nGet.call(ls, k);
    if (v.length <= CHUNK) {
      return ref.set({ t: t, del: false, n: 1, v: v }).then(ok, fallo);
    }
    var partes = [];
    for (var i = 0; i < v.length; i += CHUNK) partes.push(v.substr(i, CHUNK));
    var batch = db.batch();
    partes.forEach(function (p, i) { batch.set(db.collection(COL_CH).doc(k + "__" + i), { v: p }); });
    return batch.commit().then(function () {
      return ref.set({ t: t, del: false, n: partes.length, v: "" });
    }).then(ok, fallo);
  }
  function ok() { if (!Object.keys(pendientes).length) estado("ok"); }
  function fallo(e) { console.warn("[sync] error al subir", e); estado("error"); }

  // ── Bajar de la nube ───────────────────────────────────────────
  function leerValor(doc) {
    var d = doc.data();
    if (d.del) return Promise.resolve(null);
    if ((d.n || 1) <= 1) return Promise.resolve(d.v || "");
    var ps = [];
    for (var i = 0; i < d.n; i++) ps.push(db.collection(COL_CH).doc(doc.id + "__" + i).get());
    return Promise.all(ps).then(function (snaps) {
      return snaps.map(function (s) { return s.exists ? s.data().v : ""; }).join("");
    });
  }
  function aplicarRemoto(k, t, valor) {
    aplicando = true;
    try {
      if (valor === null) nRem.call(ls, k); else nSet.call(ls, k, valor);
      setMeta(k, t);
    } finally { aplicando = false; }
  }

  function sincronizarInicial() {
    estado("sync");
    return db.collection(COL).get().then(function (snap) {
      var meta = leerMeta();
      var nube = {};
      var tareas = [];
      var cambios = 0;
      snap.forEach(function (doc) {
        var k = doc.id, d = doc.data();
        nube[k] = d.t || 0;
        if (!sincronizable(k)) return;
        var tl = meta[k] || 0;
        if ((d.t || 0) > tl || sucios[k]) {
          tareas.push(leerValor(doc).then(function (val) {
            var actual = nGet.call(ls, k);
            if (actual !== val) cambios++;
            aplicarRemoto(k, d.t, val);
          }));
        }
      });
      return Promise.all(tareas).then(function () {
        // lo que existe sólo acá o es más nuevo acá → subir
        var subidas = [];
        var m = leerMeta();
        for (var i = 0; i < ls.length; i++) {
          var k = ls.key(i);
          if (!sincronizable(k)) continue;
          var tn = nube[k];
          var tl = m[k] || 0;
          if (tn === undefined || tl > tn) {
            if (tn === undefined) { tl = tl || Date.now(); setMeta(k, tl); }
            subidas.push(push(k, false));
          }
        }
        return Promise.all(subidas).then(function () { return cambios; });
      });
    }).then(function (cambios) {
      sucios = {};
      listo = true;
      estado("ok");
      escucharCambios();
      var flag = "yunco_sync_recargado";
      if (cambios > 0 && !sessionStorage.getItem(flag)) {
        sessionStorage.setItem(flag, "1");
        location.reload();
        return;
      }
      if (cambios === 0) sessionStorage.removeItem(flag);
      try { window.dispatchEvent(new Event("yunco-sync-listo")); } catch (e) {}
    }).catch(function (e) {
      console.warn("[sync] sin conexión o sin permiso, trabajo local", e);
      listo = true;                          // seguimos con datos locales; se sube al reconectar
      estado("offline");
    });
  }

  function escucharCambios() {
    if (escuchando) return;
    escuchando = true;
    db.collection(COL).onSnapshot(function (snap) {
      snap.docChanges().forEach(function (ch) {
        if (ch.type === "removed") return;
        var doc = ch.doc;
        if (doc.metadata.hasPendingWrites) return;      // lo escribimos nosotros
        var k = doc.id, d = doc.data();
        if (!sincronizable(k)) return;
        if ((d.t || 0) <= (leerMeta()[k] || 0)) return;
        leerValor(doc).then(function (val) {
          aplicarRemoto(k, d.t, val);
          try { window.dispatchEvent(new CustomEvent("yunco-sync-cambio", { detail: { clave: k } })); } catch (e) {}
          aviso("Datos actualizados desde otro dispositivo");
        });
      });
    }, function (e) { console.warn("[sync] escucha", e); });
  }

  // ── Interfaz: login de Firebase + estado ──────────────────────
  function estilo() {
    var s = document.createElement("style");
    s.textContent =
      "#ysOverlay{position:fixed;inset:0;z-index:2147483000;background:#0d1b2a;display:flex;align-items:center;justify-content:center;padding:20px;font-family:Arial,sans-serif}" +
      "#ysBox{background:#fff;color:#12263a;border-radius:14px;padding:26px 22px;width:100%;max-width:340px;box-shadow:0 10px 40px rgba(0,0,0,.4)}" +
      "#ysBox h2{margin:0 0 6px;font-size:20px}#ysBox p{margin:0 0 16px;font-size:13px;color:#5a6b7c}" +
      "#ysBox input{width:100%;box-sizing:border-box;padding:12px;margin-bottom:10px;border:1px solid #c5d0db;border-radius:8px;font-size:16px}" +
      "#ysBox button{width:100%;padding:13px;border:0;border-radius:8px;background:#1a73e8;color:#fff;font-size:16px;font-weight:700;cursor:pointer}" +
      "#ysErr{color:#c0392b;font-size:13px;min-height:18px;margin-bottom:8px}" +
      "#ysEstado{position:fixed;left:8px;bottom:8px;z-index:2147482000;font:600 11px Arial,sans-serif;padding:4px 9px;border-radius:12px;background:#12263a;color:#fff;opacity:.85;pointer-events:none}" +
      "#ysAviso{position:fixed;left:50%;transform:translateX(-50%);bottom:40px;z-index:2147482000;font:600 13px Arial,sans-serif;padding:9px 16px;border-radius:10px;background:#1a7a3c;color:#fff;display:none}";
    document.head.appendChild(s);
  }
  function pantallaLogin() {
    if (document.getElementById("ysOverlay")) return;
    var o = document.createElement("div");
    o.id = "ysOverlay";
    o.innerHTML =
      '<div id="ysBox"><h2>☁️ YUNCO en la nube</h2>' +
      '<p>Ingresá el usuario de la empresa para sincronizar los datos. Se pide una sola vez por dispositivo.</p>' +
      '<input id="ysMail" type="email" placeholder="Correo" autocomplete="username">' +
      '<input id="ysPass" type="password" placeholder="Contraseña" autocomplete="current-password">' +
      '<div id="ysErr"></div><button id="ysBtn">Ingresar</button>' +
      '<button id="ysSkip" style="margin-top:10px;background:#e6ecf2;color:#12263a;font-weight:600;font-size:14px">Trabajar sin nube por ahora</button></div>';
    document.body.appendChild(o);
    function entrar() {
      var m = document.getElementById("ysMail").value.trim();
      var p = document.getElementById("ysPass").value;
      var err = document.getElementById("ysErr");
      err.textContent = "";
      if (!m || !p) { err.textContent = "Completá correo y contraseña."; return; }
      document.getElementById("ysBtn").textContent = "Ingresando…";
      fbAuth.signInWithEmailAndPassword(m, p).catch(function (e) {
        document.getElementById("ysBtn").textContent = "Ingresar";
        err.textContent = (e && e.code === "auth/network-request-failed")
          ? "Sin internet. Probá de nuevo." : "Correo o contraseña incorrectos.";
      });
    }
    document.getElementById("ysBtn").onclick = entrar;
    document.getElementById("ysSkip").onclick = function () {
      sessionStorage.setItem("yunco_sync_skip", "1");
      listo = true; sacarLogin(); estado("offline");
    };
    document.getElementById("ysPass").addEventListener("keydown", function (e) { if (e.key === "Enter") entrar(); });
  }
  function sacarLogin() {
    var o = document.getElementById("ysOverlay");
    if (o) o.remove();
  }
  function estado(e) {
    if (!estadoEl) {
      if (!document.body) return;
      estadoEl = document.createElement("div");
      estadoEl.id = "ysEstado";
      document.body.appendChild(estadoEl);
    }
    estadoEl.textContent = { ok: "☁️ Sincronizado", sync: "☁️ Sincronizando…", offline: "☁️ Sin conexión", error: "☁️ Error al sincronizar" }[e] || "";
  }
  function aviso(t) {
    var a = document.getElementById("ysAviso");
    if (!a) { a = document.createElement("div"); a.id = "ysAviso"; document.body.appendChild(a); }
    a.textContent = t; a.style.display = "block";
    clearTimeout(a._t); a._t = setTimeout(function () { a.style.display = "none"; }, 3500);
  }

  // ── Arranque ───────────────────────────────────────────────────
  function cargar(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement("script");
      s.src = src; s.onload = res; s.onerror = function () { rej(new Error("no se pudo cargar " + src)); };
      document.head.appendChild(s);
    });
  }
  function iniciarFirebase() {
    var p = window.firebase ? Promise.resolve() :
      cargar(SDK + "firebase-app-compat.js")
        .then(function () { return cargar(SDK + "firebase-auth-compat.js"); })
        .then(function () { return cargar(SDK + "firebase-firestore-compat.js"); });
    return p.then(function () {
      if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
      fbAuth = firebase.auth();
      db = firebase.firestore();
      fbAuth.onAuthStateChanged(function (u) {
        if (!u) {
          if (sessionStorage.getItem("yunco_sync_skip")) { listo = true; estado("offline"); return; }
          listo = false; pantallaLogin(); return;
        }
        sacarLogin();
        sincronizarInicial();
      });
    });
  }
  function arrancar() {
    estilo();
    estado("sync");
    iniciarFirebase().catch(function (e) {
      console.warn("[sync] Firebase no disponible, trabajo local", e);
      listo = true; estado("offline");
    });
    window.addEventListener("online", function () {
      if (fbAuth && fbAuth.currentUser) sincronizarInicial();
    });
  }
  window.yuncoSync = {
    ahora: function () { if (fbAuth && fbAuth.currentUser) return sincronizarInicial(); },
    salir: function () { if (fbAuth) return fbAuth.signOut(); }
  };

  if (document.body) arrancar();
  else document.addEventListener("DOMContentLoaded", arrancar);
})();
