/*
 * app.js — the page's controller: talks to the game room over net.js,
 * renders whatever state the room sends (ui.js) and turns taps into actions.
 *
 * The game itself runs on Cloudflare (a Durable Object per room), so no phone
 * is "the server": anyone — host included — can drop and come back.
 *
 * Identity: each join gets a secret random token, sent in `hello`. The room
 * maps token -> public player id, so reconnecting with the same token puts you
 * back in your seat. Tokens never appear in the state sent to other players.
 */
(function () {
  "use strict";

  // Resumable game: kept per tab (sessionStorage, survives reloads) and, as a
  // fallback for when a phone browser throws the tab away, in localStorage.
  var SESSION_KEY = "pwparty.session.v2";
  var SESSION_MAX_AGE = 6 * 60 * 60 * 1000;
  var TAP_GUARD_MS = 350; // ignore taps right after the screen changes
  var MAX_RECONNECTS = 60;

  var net = null;
  var game = null; // { code, name, token, hostKey, gotState, reconnecting, attempts, timer, gen }
  var currentView = null;
  var timeOffset = 0; // serverNow - clientNow
  var timerInterval = null;
  var sound = null;
  var lastSeq = null;
  var lastScreenChange = 0;
  var wakeLock = null;
  var bc = null; // BroadcastChannel: lets tabs of this browser see each other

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

  // Same rule the server applies; done here too so the UI shows what's kept.
  function cleanName(name, fallback) {
    if (typeof name !== "string") return fallback;
    var n = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
    n = Array.from(n).slice(0, 20).join("");
    return n || fallback;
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
    return !!(currentView && game);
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
        bc.postMessage({ a: "here", id: m.id, code: game.code, token: game.token });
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
      if (m.token === s.token) found = true;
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

  /* ------------------------- joining / reconnecting ------------------- */

  function createLobby(name) {
    setBusy(true);
    setStatus("Creating lobby…");
    Net.createRoom()
      .then(function (r) {
        startGame({ code: r.code, name: name, token: randomHex(16), hostKey: r.hostKey });
      })
      .catch(function (err) {
        setBusy(false);
        setStatus(
          errType(err) === "rate"
            ? "Too many lobbies created from your network. Wait a minute and try again."
            : "Could not create a lobby (" + errType(err) + "). Check your connection and try again.",
          true
        );
      });
  }

  function joinLobby(code, name, token) {
    code = cleanCode(code);
    if (!code) {
      setStatus("Enter a room code to join.", true);
      return;
    }
    setBusy(true);
    setStatus("Joining " + code + "…");
    startGame({ code: code, name: name, token: token || randomHex(16) });
  }

  function startGame(s) {
    stopGame();
    game = {
      code: s.code,
      name: s.name,
      token: s.token,
      hostKey: s.hostKey || null,
      gotState: false,
      reconnecting: false,
      attempts: 0,
      timer: null,
      gen: 0,
    };
    connect();
  }

  function stopGame() {
    if (game) {
      clearTimeout(game.timer);
      game.gen++;
    }
    game = null;
    if (net) net.destroy();
    net = null;
  }

  function connect() {
    var g = game;
    if (!g) return;
    var gen = ++g.gen;
    if (net) net.destroy();
    net = new Net();
    var mine = function () {
      return game === g && g.gen === gen;
    };

    net.on("message", function (msg) {
      if (!mine() || msg.type !== "state" || !msg.state || typeof msg.state !== "object") return;
      var first = !g.gotState;
      var wasReconnecting = g.reconnecting;
      g.gotState = true;
      g.reconnecting = false;
      g.attempts = 0;
      $("app").classList.remove("offline");
      if (first || wasReconnecting) {
        setStatus("");
        setBusy(false);
        saveSession({ code: g.code, name: g.name, token: g.token });
      }
      if (first) {
        if (sound) sound.playLocal("skip");
        showApp();
      }
      applyState(msg.state);
    });
    net.on("kicked", function (reason) {
      // Removed by the host, or this player connected from another tab/device.
      // Either way: stop, don't fight or reconnect.
      if (!mine()) return;
      stopGame();
      try {
        store("sessionStorage").removeItem(SESSION_KEY);
      } catch (e) {}
      showHome();
      setStatus(
        reason === "host"
          ? "The host removed you from that room."
          : "You were signed out because this player joined from another tab or device.",
        true
      );
    });
    net.on("lost", function (err) {
      if (!mine()) return;
      onLost(err);
    });

    net
      .connect(g.code)
      .then(function () {
        if (!mine()) return;
        net.send({ type: "hello", token: g.token, name: g.name, hostKey: g.hostKey || undefined });
      })
      .catch(function (err) {
        if (mine()) onLost(err);
      });
  }

  function onLost(err) {
    var g = game;
    var t = errType(err);
    if (t === "no-room") {
      stopGame();
      clearSession();
      showHome();
      setStatus(
        g && g.gotState
          ? "This game has ended (the room no longer exists)."
          : "No lobby found with code " + (g ? g.code : "") + ".",
        true
      );
      return;
    }
    if (t === "full") {
      stopGame();
      showHome();
      setStatus("That room is full.", true);
      return;
    }
    if (t === "rate" && !g.gotState) {
      stopGame();
      setBusy(false);
      setStatus("Too many attempts from your network. Wait a minute and try again.", true);
      return;
    }
    // Rate-limited mid-game: keep retrying, but slowly.
    if (t === "rate" && g) g.attempts = Math.max(g.attempts, 10);
    if (!g.gotState && !g.reconnecting) {
      // First connection failed: retry a few times quietly, then give up.
      if (g.attempts < 3) {
        g.attempts++;
        clearTimeout(g.timer);
        g.timer = setTimeout(connect, 1000 * g.attempts);
        return;
      }
      stopGame();
      setBusy(false);
      setStatus("Couldn't connect to the game server. Check your connection and try again.", true);
      return;
    }
    beginReconnect();
  }

  function beginReconnect() {
    if (!game) return;
    if (!game.reconnecting) {
      game.reconnecting = true;
      game.attempts = 0;
      $("app").classList.add("offline");
      if (sound) sound.stopTicking();
    }
    scheduleReconnect();
  }

  function scheduleReconnect() {
    var g = game;
    if (!g) return;
    g.attempts++;
    if (g.attempts > MAX_RECONNECTS) {
      stopGame();
      showHome();
      setStatus("Lost connection to the game. Tap Rejoin to try again.", true);
      return;
    }
    clearTimeout(g.timer);
    var wait = g.attempts === 1 ? 200 : Math.min(5000, 500 * g.attempts);
    setStatus("Connection lost — reconnecting" + (g.attempts > 1 ? " (try " + g.attempts + ")" : "") + "…", true);
    g.timer = setTimeout(connect, wait);
  }

  function applyState(view) {
    currentView = view;
    timeOffset = (Number(view.serverNow) || Date.now()) - Date.now();
    renderApp();
  }

  /* --------------------------- action sending ------------------------- */

  function sendAction(action) {
    if (net) net.send({ type: "action", action: action });
  }

  function myId() {
    return currentView && currentView.you;
  }

  function amHost() {
    return !!(currentView && currentView.you && currentView.you === currentView.hostId);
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
    var ctx = { myId: myId(), isHost: amHost() };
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
    // Phone came back from sleep: if the link died, reconnect right away.
    if (game && game.gotState && !game.reconnecting && (!net || !net.connected())) {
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
      case "kick":
        if (window.confirm("Remove " + (btn.getAttribute("data-name") || "this player") + " from the room?"))
          sendAction({ type: "kick", id: btn.getAttribute("data-id") });
        break;
      default:
        break;
    }
  }

  function doRename() {
    var input = $("nameInput");
    var name = input ? cleanName(input.value, "") : "";
    if (!name) return;
    if (game) {
      game.name = name;
      saveSession({ code: game.code, name: name, token: game.token });
    }
    sendAction({ type: "rename", name: name });
    if (input) input.blur();
  }

  function leaveGame() {
    if (!window.confirm("Leave this game?")) return;
    if (net) net.send({ type: "leave" });
    clearSession();
    var n = net;
    net = null;
    if (game) {
      clearTimeout(game.timer);
      game.gen++;
    }
    game = null;
    // Give the "leave" message a moment to go out before closing.
    setTimeout(function () {
      if (n) n.destroy();
    }, 300);
    setStatus("");
    showHome();
  }

  function onAppChange(e) {
    var input = e.target.closest("[data-cfg]");
    if (!input || !amHost()) return;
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
        "You were in room " + s.code + " as " + (s.name || "Player") + ".";
      box.classList.remove("hidden");
    });
  }

  function resume() {
    var s = loadSession();
    if (!s) {
      renderResume();
      return;
    }
    if (s.token) joinLobby(s.code, s.name || "Player", s.token);
  }

  /* ------------------------------- boot ------------------------------- */

  function boot() {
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
      var name = cleanName($("hostName").value, "Host");
      createLobby(name);
    });
    $("joinBtn").addEventListener("click", function () {
      var name = cleanName($("joinName").value, "Player");
      // A fresh join is always a fresh identity (only Rejoin reuses one), so
      // duplicated tabs can never end up fighting over the same seat.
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
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
