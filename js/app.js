/*
 * app.js — glue between networking, the engine, and the UI.
 *
 * Host runs the GameEngine and sends a per-player filtered view whenever
 * state changes. Clients just receive views and render them. All UI buttons are
 * delegated through data-act attributes handled here.
 *
 * Identity: every browser tab has a secret random token. A client sends it in
 * its `hello`; the host maps token -> public player id. When a phone drops and
 * reconnects (new PeerJS peer id), the same token puts it back in its seat.
 * Tokens never appear in the state that is broadcast to other players.
 */
(function () {
  "use strict";

  var CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  var HOST_PID = "host";
  // Resumable game: kept per tab (sessionStorage, survives reloads) and, as a
  // fallback for when a phone browser throws the tab away, in localStorage.
  var SESSION_KEY = "pwparty.session.v1";
  var SESSION_MAX_AGE = 6 * 60 * 60 * 1000;
  var HELLO_TIMEOUT_MS = 10000;
  var TAP_GUARD_MS = 350; // ignore taps right after the screen changes

  var net = null;
  var engine = null; // host only
  var currentView = null;
  var timeOffset = 0; // serverNow - clientNow
  var timerInterval = null;
  var sound = null;
  var myToken = null;
  var lastSeq = null;
  var lastScreenChange = 0;
  var wakeLock = null;
  var bc = null; // BroadcastChannel: lets tabs of this browser see each other

  // host-only identity maps
  var tokens = {}; // token -> playerId
  var peerToPlayer = {}; // peerId -> playerId
  var playerToPeer = {}; // playerId -> peerId
  var helloTimers = {}; // peerId -> timeout
  var roomCode = null;

  // client-only reconnect state
  var client = null; // { code, name, reconnecting, attempts, timer, gen }

  var $ = function (id) {
    return document.getElementById(id);
  };

  /* ------------------------------ helpers ----------------------------- */

  function randomHex(bytes) {
    var a = new Uint8Array(bytes);
    (window.crypto || window.msCrypto).getRandomValues(a);
    return Array.prototype.map
      .call(a, function (b) {
        return ("0" + b.toString(16)).slice(-2);
      })
      .join("");
  }

  function genCode(len) {
    var a = new Uint8Array(len || 4);
    window.crypto.getRandomValues(a);
    var s = "";
    for (var i = 0; i < a.length; i++) s += CODE_CHARS[a[i] % CODE_CHARS.length];
    return s;
  }

  function cleanCode(code) {
    return String(code || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 8);
  }

  function store(kind) {
    try {
      return window[kind];
    } catch (e) {
      return null;
    }
  }

  function readSession(kind) {
    try {
      var s = JSON.parse(store(kind).getItem(SESSION_KEY) || "null");
      if (!s || !s.code || Date.now() - (s.ts || 0) > SESSION_MAX_AGE) return null;
      return s;
    } catch (e) {
      return null;
    }
  }

  // This tab's own game first; otherwise the browser-wide last game.
  function loadSession() {
    return readSession("sessionStorage") || readSession("localStorage");
  }

  function saveSession(s) {
    s.ts = Date.now();
    var json = JSON.stringify(s);
    try {
      store("sessionStorage").setItem(SESSION_KEY, json);
    } catch (e) {}
    try {
      store("localStorage").setItem(SESSION_KEY, json);
    } catch (e) {}
  }

  function clearSession() {
    ["sessionStorage", "localStorage"].forEach(function (k) {
      try {
        store(k).removeItem(SESSION_KEY);
      } catch (e) {}
    });
  }

  /* ---------------- other tabs of this browser (testing on one PC) ------- */

  function inGame() {
    return !!(currentView && (engine || client));
  }

  function setupTabChannel() {
    if (!window.BroadcastChannel) return;
    try {
      bc = new BroadcastChannel("pwparty");
    } catch (e) {
      return;
    }
    bc.addEventListener("message", function (e) {
      var m = e.data || {};
      if (m.q === "who" && inGame()) {
        bc.postMessage({
          a: "here",
          id: m.id,
          code: engine ? roomCode : client.code,
          role: engine ? "host" : "client",
          token: engine ? null : myToken,
        });
      }
    });
  }

  // Calls back with true if session `s` is already being played in another
  // tab of this browser (so offering to "Rejoin" it here would clash).
  function sessionLiveElsewhere(s, cb) {
    if (!bc) return cb(false);
    var id = randomHex(4);
    var found = false;
    function onAnswer(e) {
      var m = e.data || {};
      if (m.a !== "here" || m.id !== id) return;
      if (s.role === "host" ? m.role === "host" && m.code === s.code : m.token === s.token)
        found = true;
    }
    bc.addEventListener("message", onAnswer);
    bc.postMessage({ q: "who", id: id });
    setTimeout(function () {
      bc.removeEventListener("message", onAnswer);
      cb(found);
    }, 300);
  }

  function errType(err) {
    return err && err.type ? err.type : String(err);
  }

  function setStatus(msg, isError) {
    var el = $("status");
    el.textContent = msg || "";
    el.className = "status" + (isError ? " error" : "") + (msg ? " show" : "");
  }

  function setBusy(busy) {
    $("createBtn").disabled = busy;
    $("joinBtn").disabled = busy;
    var r = $("resumeBtn");
    if (r) r.disabled = busy;
  }

  function showApp() {
    $("home").classList.add("hidden");
    $("app").classList.remove("hidden");
    requestWakeLock();
  }

  function showHome() {
    $("app").classList.add("hidden");
    $("app").classList.remove("offline");
    $("app").innerHTML = "";
    $("home").classList.remove("hidden");
    var foot = $("footer");
    if (foot) foot.style.display = "";
    currentView = null;
    if (sound) sound.stopTicking();
    releaseWakeLock();
    renderResume();
    setBusy(false);
  }

  /* ----------------------------- host path ---------------------------- */

  function resetHostMaps() {
    tokens = {};
    peerToPlayer = {};
    playerToPeer = {};
    for (var p in helloTimers) clearTimeout(helloTimers[p]);
    helloTimers = {};
  }

  // opts.code + opts.saved => resume a saved game under the same room code.
  function createLobby(name, opts, attempt) {
    opts = opts || {};
    attempt = attempt || 0;
    var code = opts.code || genCode(4);
    setStatus(opts.saved ? "Restoring lobby " + code + "…" : "Creating lobby…");
    setBusy(true);
    stopClient();
    if (net) net.destroy();
    net = new Net();
    if (engine) engine.destroy();
    engine = null;
    resetHostMaps();

    net.on("peeropen", function (peerId) {
      // A connection that never says hello is dropped.
      helloTimers[peerId] = setTimeout(function () {
        delete helloTimers[peerId];
        if (!peerToPlayer[peerId]) net.closePeer(peerId);
      }, HELLO_TIMEOUT_MS);
    });
    net.on("data", function (peerId, msg) {
      if (!engine) return;
      if (msg.type === "hello") onHello(peerId, msg);
      else if (msg.type === "action") {
        var pid = peerToPlayer[peerId];
        if (pid) engine.dispatch(pid, msg.action);
      }
    });
    net.on("peerclose", function (peerId) {
      clearTimeout(helloTimers[peerId]);
      delete helloTimers[peerId];
      var pid = peerToPlayer[peerId];
      delete peerToPlayer[peerId];
      if (pid && playerToPeer[pid] === peerId) {
        delete playerToPeer[pid];
        if (engine) engine.removePlayer(pid);
      }
    });
    net.on("error", function (err) {
      // Transient signalling hiccups are retried automatically.
      var t = errType(err);
      if (t === "network" || t === "server-error" || t === "socket-error" || t === "socket-closed") {
        setStatus("Connection hiccup — retrying…", true);
        setTimeout(function () {
          if (net) net.ensureSignalling();
        }, 2000);
      }
    });

    net
      .host(code)
      .then(function () {
        roomCode = code;
        if (opts.saved) {
          engine = GameEngine.restore(opts.saved.engine, onEngineChange);
          tokens = opts.saved.tokens || {};
          engine.state.roomCode = code;
          engine.resumeTimers();
          engine.change();
        } else {
          engine = new GameEngine(onEngineChange);
          engine.state.roomCode = code;
          engine.setHost(HOST_PID, name);
        }
        if (sound) sound.playLocal("skip");
        setStatus("");
        setBusy(false);
        showApp();
      })
      .catch(function (err) {
        if (errType(err) === "unavailable-id" && attempt < 6) {
          if (opts.code) {
            // Our old id may linger on the server for a few seconds after a reload.
            setTimeout(function () {
              createLobby(name, opts, attempt + 1);
            }, 2500);
          } else {
            createLobby(name, opts, attempt + 1);
          }
        } else {
          if (net) net.destroy();
          net = null;
          setBusy(false);
          setStatus("Could not create lobby: " + errType(err), true);
        }
      });
  }

  function onHello(peerId, msg) {
    clearTimeout(helloTimers[peerId]);
    delete helloTimers[peerId];
    if (peerToPlayer[peerId]) {
      // Already seated: a repeat hello is just a rename.
      engine.rename(peerToPlayer[peerId], msg.name);
      return;
    }
    var token = typeof msg.token === "string" ? msg.token : "";
    if (!/^[0-9a-f]{32}$/.test(token)) {
      net.closePeer(peerId);
      return;
    }
    var pid = tokens[token];
    if (!pid || pid === HOST_PID) {
      pid = "p" + randomHex(4);
      tokens[token] = pid;
    }
    // Same player reconnecting: retire their old link first.
    var oldPeer = playerToPeer[pid];
    if (oldPeer && oldPeer !== peerId) {
      delete peerToPlayer[oldPeer];
      delete playerToPeer[pid];
      net.kickPeer(oldPeer);
    }
    peerToPlayer[peerId] = pid;
    playerToPeer[pid] = peerId;
    engine.addPlayer(pid, msg.name); // triggers a broadcast incl. this peer
  }

  function onEngineChange(state) {
    currentView = GameEngine.viewFor(state, HOST_PID);
    timeOffset = 0;
    renderApp();
    for (var peerId in peerToPlayer) {
      net.sendTo(peerId, {
        type: "state",
        state: GameEngine.viewFor(state, peerToPlayer[peerId]),
      });
    }
    saveSession({
      role: "host",
      code: roomCode,
      name: (state.players[HOST_PID] || {}).name || "Host",
      engine: engine ? engine.serialize() : { state: state },
      tokens: tokens,
    });
  }

  /* ---------------------------- client path --------------------------- */

  function stopClient() {
    if (client) {
      clearTimeout(client.timer);
      client.gen++;
    }
    client = null;
  }

  function joinLobby(code, name) {
    code = cleanCode(code);
    if (!code) {
      setStatus("Enter a room code to join.", true);
      return;
    }
    stopClient();
    if (engine) engine.destroy();
    engine = null;
    client = { code: code, name: name, reconnecting: false, attempts: 0, timer: null, gen: 0 };
    setBusy(true);
    setStatus("Joining " + code + "…");
    connectClient();
  }

  function connectClient() {
    var c = client;
    if (!c) return;
    var gen = ++c.gen;
    if (net) net.destroy();
    net = new Net();

    net.on("data", function (peerId, msg) {
      if (msg.type === "state" && msg.state && typeof msg.state === "object") {
        applyState(msg.state);
      }
    });
    net.on("hostclose", function () {
      if (client === c && c.gen === gen) beginReconnect();
    });
    net.on("kicked", function () {
      // Our seat was claimed by another tab/device with the same identity.
      // Stop here instead of fighting over it forever.
      if (client !== c || c.gen !== gen) return;
      stopClient();
      if (net) net.destroy();
      net = null;
      try {
        store("sessionStorage").removeItem(SESSION_KEY);
      } catch (e) {}
      showHome();
      setStatus("You were signed out because this player joined from another tab or device.", true);
    });

    net
      .join(c.code)
      .then(function () {
        if (client !== c || c.gen !== gen) return;
        net.sendToHost({ type: "hello", name: c.name, token: myToken });
        saveSession({ role: "client", code: c.code, name: c.name, token: myToken });
        if (!c.reconnecting && sound) sound.playLocal("skip");
        c.reconnecting = false;
        c.attempts = 0;
        $("app").classList.remove("offline");
        setStatus("");
        setBusy(false);
        showApp();
      })
      .catch(function (err) {
        if (client !== c || c.gen !== gen) return;
        if (c.reconnecting) {
          scheduleReconnect();
          return;
        }
        var t = errType(err);
        var friendly =
          t === "peer-unavailable"
            ? "No lobby found with code " + c.code + "."
            : t === "timeout"
            ? "Couldn't reach the host. Check the code and that you're both online."
            : "Could not join: " + t;
        stopClient();
        if (net) net.destroy();
        net = null;
        setBusy(false);
        setStatus(friendly, true);
      });
  }

  function beginReconnect() {
    if (!client) return;
    client.reconnecting = true;
    client.attempts = 0;
    $("app").classList.add("offline");
    if (sound) sound.stopTicking();
    setStatus("Connection lost — reconnecting…", true);
    scheduleReconnect(300);
  }

  function scheduleReconnect(delay) {
    var c = client;
    if (!c) return;
    c.attempts++;
    if (c.attempts > 40) {
      stopClient();
      if (net) net.destroy();
      net = null;
      showHome();
      setStatus("Lost connection to the host. Tap Rejoin to try again.", true);
      return;
    }
    clearTimeout(c.timer);
    var wait = delay != null ? delay : Math.min(5000, 1000 + c.attempts * 500);
    setStatus("Connection lost — reconnecting (try " + c.attempts + ")…", true);
    c.timer = setTimeout(connectClient, wait);
  }

  function applyState(view) {
    currentView = view;
    timeOffset = (Number(view.serverNow) || Date.now()) - Date.now();
    renderApp();
  }

  /* --------------------------- action sending ------------------------- */

  function sendAction(action) {
    if (!net) return;
    if (engine) engine.dispatch(HOST_PID, action);
    else if (net.hostConnected()) net.sendToHost({ type: "action", action: action });
  }

  function myId() {
    return engine ? HOST_PID : currentView && currentView.you;
  }

  /* ------------------------------ rendering --------------------------- */

  // Re-rendering replaces #app's HTML; keep whatever the user is typing or
  // dragging so a state update from someone else doesn't wipe it.
  function captureFocus() {
    var el = document.activeElement;
    if (!el || !$("app").contains(el) || el.tagName !== "INPUT") return null;
    var key = el.id ? "#" + el.id : el.getAttribute("data-cfg") ? '[data-cfg="' + el.getAttribute("data-cfg") + '"]' : null;
    if (!key) return null;
    var f = { key: key, value: el.value, start: null, end: null };
    try {
      f.start = el.selectionStart;
      f.end = el.selectionEnd;
    } catch (e) {}
    return f;
  }

  function restoreFocus(f) {
    if (!f) return;
    var el = document.querySelector("#app " + f.key);
    if (!el || el.disabled) return;
    el.value = f.value;
    try {
      el.focus({ preventScroll: true });
    } catch (e) {
      el.focus();
    }
    try {
      if (f.start != null) el.setSelectionRange(f.start, f.end);
    } catch (e) {}
    var unit = el.getAttribute("data-unit");
    if (unit != null) {
      var out = document.querySelector('[data-cfg-val="' + el.getAttribute("data-cfg") + '"]');
      if (out) out.textContent = el.value + unit;
    }
  }

  function renderApp() {
    if (!currentView) return;
    var ctx = { myId: myId(), isHost: !!engine };
    if (currentView.seq !== lastSeq) {
      lastSeq = currentView.seq;
      lastScreenChange = Date.now();
    }
    var focus = captureFocus();
    $("app").innerHTML = UI.render(currentView, ctx);
    restoreFocus(focus);
    var foot = $("footer");
    if (foot) foot.style.display = currentView.phase === "lobby" ? "" : "none";
    if (sound) sound.consumeCue(currentView.soundCue, Number(currentView.serverNow) || Date.now());
    startTimerTick();
  }

  function startTimerTick() {
    if (timerInterval) clearInterval(timerInterval);
    updateTimer();
    timerInterval = setInterval(updateTimer, 100);
  }

  function updateTimer() {
    var fill = $("timerFill");
    var text = $("timerText");
    var box = document.querySelector(".timer");
    if (!currentView || !currentView.deadline || !fill || !box) {
      if (sound) sound.stopTicking();
      return;
    }
    var total = parseInt(box.getAttribute("data-total"), 10) || 1;
    var remaining = currentView.deadline - (Date.now() + timeOffset);
    if (remaining < 0) remaining = 0;
    var pct = Math.max(0, Math.min(1, remaining / total));
    fill.style.width = pct * 100 + "%";
    if (text) text.textContent = Math.ceil(remaining / 1000) + "s";
    if (pct < 0.34) fill.classList.add("low");
    else fill.classList.remove("low");

    // Tick only during active turns and only for the final 4 seconds.
    var offline = $("app").classList.contains("offline");
    if (sound) {
      if (currentView.phase === "turn" && !offline && remaining > 0 && remaining <= 4000)
        sound.startTicking();
      else sound.stopTicking();
    }
  }

  /* ---------------------- screen wake lock (phones) ------------------- */

  function requestWakeLock() {
    if (!("wakeLock" in navigator) || wakeLock || document.visibilityState !== "visible") return;
    navigator.wakeLock
      .request("screen")
      .then(function (lock) {
        wakeLock = lock;
        lock.addEventListener("release", function () {
          wakeLock = null;
        });
      })
      .catch(function () {});
  }

  function releaseWakeLock() {
    if (wakeLock) {
      try {
        wakeLock.release();
      } catch (e) {}
    }
    wakeLock = null;
  }

  function onVisible() {
    if (document.visibilityState !== "visible") return;
    if (!$("app").classList.contains("hidden")) requestWakeLock();
    if (engine && net) net.ensureSignalling();
    // Phone came back from sleep: if the host link died, reconnect right away.
    if (client && !client.reconnecting && net && !net.hostConnected() && currentView) {
      beginReconnect();
    }
  }

  /* ------------------------------ audio UI ---------------------------- */

  function bindAudioControls() {
    var soundUi = $("soundUi");
    var toggle = $("soundToggle");
    var menu = $("soundMenu");
    var music = $("musicVolume");
    var fx = $("fxVolume");
    var musicVal = $("musicVolumeValue");
    var fxVal = $("fxVolumeValue");
    if (!sound || !soundUi || !toggle || !menu || !music || !fx || !musicVal || !fxVal)
      return;

    function openMenu() {
      menu.classList.remove("hidden");
      toggle.setAttribute("aria-expanded", "true");
    }

    function closeMenu() {
      menu.classList.add("hidden");
      toggle.setAttribute("aria-expanded", "false");
    }

    toggle.addEventListener("click", function () {
      if (menu.classList.contains("hidden")) openMenu();
      else closeMenu();
    });

    document.addEventListener("click", function (e) {
      if (menu.classList.contains("hidden")) return;
      if (!soundUi.contains(e.target)) closeMenu();
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeMenu();
    });

    function asPercent(unitValue) {
      return Math.round(unitValue * 100);
    }

    function setText(el, percent) {
      el.textContent = percent + "%";
    }

    var musicPct = asPercent(sound.settings.music);
    var fxPct = asPercent(sound.settings.fx);
    music.value = String(musicPct);
    fx.value = String(fxPct);
    setText(musicVal, musicPct);
    setText(fxVal, fxPct);

    music.addEventListener("input", function () {
      var pct = parseInt(music.value, 10) || 0;
      sound.setMusicVolume(pct / 100);
      setText(musicVal, pct);
    });

    fx.addEventListener("input", function () {
      var pct = parseInt(fx.value, 10) || 0;
      sound.setFxVolume(pct / 100);
      setText(fxVal, pct);
    });
  }

  /* --------------------------- event wiring --------------------------- */

  function onAppClick(e) {
    var btn = e.target.closest("[data-act]");
    if (!btn || btn.disabled || !currentView) return;
    var act = btn.getAttribute("data-act");
    var inGame = act === "decision" || act === "result" || act === "ready";
    // A tap that lands just as the screen changes was meant for the old screen.
    if (inGame && Date.now() - lastScreenChange < TAP_GUARD_MS) return;
    var seq = currentView.seq;
    switch (act) {
      case "pick":
        sendAction({
          type: "pickTeam",
          team: btn.getAttribute("data-team"),
          role: btn.getAttribute("data-role"),
        });
        break;
      case "leave":
        sendAction({ type: "leaveTeam" });
        break;
      case "start":
        sendAction({ type: "start" });
        break;
      case "decision":
        sendAction({ type: "decision", choice: btn.getAttribute("data-choice"), seq: seq });
        break;
      case "result":
        sendAction({ type: "turnResult", result: btn.getAttribute("data-result"), seq: seq });
        break;
      case "ready":
        sendAction({ type: "ready", seq: seq });
        break;
      case "returnLobby":
        sendAction({ type: "returnLobby" });
        break;
      case "resetDefaults":
        sendAction({ type: "resetConfig" });
        break;
      case "rename":
        doRename();
        break;
      case "copyCode":
        copyText(currentView.roomCode, btn, "Copied!");
        break;
      case "copyLink":
        copyText(btn.getAttribute("data-link"), btn, "Copied!");
        break;
      case "leaveGame":
        leaveGame();
        break;
      default:
        break;
    }
  }

  function doRename() {
    var input = $("nameInput");
    var name = input ? GameEngine.cleanName(input.value, "") : "";
    if (!name) return;
    if (client) {
      client.name = name;
      saveSession({ role: "client", code: client.code, name: name, token: myToken });
    }
    sendAction({ type: "rename", name: name });
    if (input) input.blur();
  }

  function leaveGame() {
    var msg = engine
      ? "Leave and end the game for everyone?"
      : "Leave this game?";
    if (!window.confirm(msg)) return;
    clearSession();
    stopClient();
    if (engine) engine.destroy();
    engine = null;
    if (net) net.destroy();
    net = null;
    setStatus("");
    showHome();
  }

  function onAppChange(e) {
    var input = e.target.closest("[data-cfg]");
    if (!input || !engine) return;
    var cfg = {};
    document.querySelectorAll("[data-cfg]").forEach(function (el) {
      cfg[el.getAttribute("data-cfg")] = el.value;
    });
    sendAction({ type: "setConfig", config: cfg });
  }

  // Live-update a slider's value readout while dragging (no network traffic).
  function onAppInput(e) {
    var input = e.target.closest("[data-cfg]");
    if (!input) return;
    var key = input.getAttribute("data-cfg");
    var unit = input.getAttribute("data-unit") || "";
    var out = document.querySelector('[data-cfg-val="' + key + '"]');
    if (out) out.textContent = input.value + unit;
  }

  function copyText(text, btn, okLabel) {
    var restore = btn.textContent;
    function done() {
      btn.textContent = okLabel;
      setTimeout(function () {
        btn.textContent = restore;
      }, 1200);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch (e) {}
      document.body.removeChild(ta);
      done();
    }
  }

  /* --------------------------- resume banner -------------------------- */

  function renderResume() {
    var box = $("resume");
    if (!box) return;
    box.classList.add("hidden");
    var s = loadSession();
    if (!s) return;
    sessionLiveElsewhere(s, function (live) {
      if (live || inGame()) return;
      $("resumeText").textContent =
        s.role === "host"
          ? "You were hosting room " + s.code + "."
          : "You were in room " + s.code + " as " + (s.name || "Player") + ".";
      box.classList.remove("hidden");
    });
  }

  function resume() {
    var s = loadSession();
    if (!s) {
      renderResume();
      return;
    }
    if (s.role === "host" && s.engine) {
      createLobby(s.name, { code: s.code, saved: s });
    } else if (s.role === "client" && s.token) {
      myToken = s.token;
      joinLobby(s.code, s.name || "Player");
    }
  }

  /* ------------------------------- boot ------------------------------- */

  function boot() {
    myToken = randomHex(16);
    setupTabChannel();
    try {
      sound = new SoundManager();
    } catch (e) {
      sound = null;
    }
    bindAudioControls();

    var params = new URLSearchParams(location.search);
    var presetRoom = cleanCode(params.get("room"));
    if (presetRoom) $("joinCode").value = presetRoom;
    renderResume();

    $("createBtn").addEventListener("click", function () {
      var name = GameEngine.cleanName($("hostName").value, "Host");
      createLobby(name);
    });
    $("joinBtn").addEventListener("click", function () {
      var name = GameEngine.cleanName($("joinName").value, "Player");
      // A fresh join is always a fresh identity (only Rejoin reuses one), so
      // duplicated tabs can never end up fighting over the same seat.
      myToken = randomHex(16);
      joinLobby($("joinCode").value, name);
    });
    $("resumeBtn").addEventListener("click", resume);
    $("resumeDismiss").addEventListener("click", function () {
      clearSession();
      renderResume();
    });

    document.addEventListener("click", function (e) {
      if (e.target.closest("#app")) onAppClick(e);
    });
    $("app").addEventListener("change", onAppChange);
    $("app").addEventListener("input", onAppInput);
    $("app").addEventListener("keydown", function (e) {
      if (e.key === "Enter" && e.target.id === "nameInput") doRename();
    });

    // Enter-to-submit conveniences.
    $("hostName").addEventListener("keydown", function (e) {
      if (e.key === "Enter") $("createBtn").click();
    });
    $("joinName").addEventListener("keydown", function (e) {
      if (e.key === "Enter") $("joinBtn").click();
    });
    $("joinCode").addEventListener("keydown", function (e) {
      if (e.key === "Enter") $("joinBtn").click();
    });

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    window.addEventListener("online", onVisible);
    window.addEventListener("beforeunload", function (e) {
      // Warn a host mid-game; their tab IS the server (the game can be resumed).
      if (engine && currentView && currentView.phase !== "lobby") {
        e.preventDefault();
        e.returnValue = "";
      }
    });
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
