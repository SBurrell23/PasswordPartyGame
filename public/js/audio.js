(function () {
  "use strict";

  var STORAGE_KEY = "password.audio.v1";
  var DEFAULTS = { music: 0.3, fx: 0.5 };
  var PLAY_PASS_GAIN = 2.25;

  function clamp01(n, fallback) {
    var x = Number(n);
    if (isNaN(x)) return fallback;
    if (x < 0) return 0;
    if (x > 1) return 1;
    return x;
  }

  function fxWithGain(baseFx, gain) {
    var g = typeof gain === "number" ? gain : 1;
    return Math.min(1, Math.max(0, baseFx * g));
  }

  function loadSettings() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { music: DEFAULTS.music, fx: DEFAULTS.fx };
      var parsed = JSON.parse(raw);
      return {
        music: clamp01(parsed.music, DEFAULTS.music),
        fx: clamp01(parsed.fx, DEFAULTS.fx),
      };
    } catch (e) {
      return { music: DEFAULTS.music, fx: DEFAULTS.fx };
    }
  }

  function SoundManager() {
    this.settings = loadSettings();
    this.lastCueId = null;
    this.ctx = null; // Web Audio context (created on first user gesture)
    this.gains = null; // Map-like: element index -> GainNode
    this.unlocked = false;

    this.effects = {
      correct: new Audio("assets/sounds/effects/correct.wav"),
      playPass: new Audio("assets/sounds/effects/play-pass.wav"),
      skip: new Audio("assets/sounds/effects/skip.wav"),
      nextTurn: new Audio("assets/sounds/effects/next-turn.wav"),
      wrongTimeout: new Audio("assets/sounds/effects/wrong-timeout.wav"),
    };

    this.tick = new Audio("assets/sounds/effects/clock-ticking.mp3");
    this.tick.loop = true;

    this.music = new Audio("assets/sounds/music/password-music-looping.mp3");
    this.music.loop = true;

    this._forEachAudio(function (a) {
      a.preload = "auto";
    });

    this.applyVolumes();
    this.prime();
    this.startMusic();
    this.installAutoplayRecovery();
  }

  SoundManager.prototype._all = function () {
    return [
      this.effects.correct,
      this.effects.playPass,
      this.effects.skip,
      this.effects.nextTurn,
      this.effects.wrongTimeout,
      this.tick,
      this.music,
    ];
  };

  // Volume for an element: iOS ignores HTMLMediaElement.volume, so once Web
  // Audio is available each element is routed through its own GainNode.
  SoundManager.prototype._setVol = function (audio, v) {
    var i = this._all().indexOf(audio);
    if (this.gains && this.gains[i]) {
      this.gains[i].gain.value = v;
      audio.volume = 1;
    } else {
      audio.volume = v;
    }
  };

  // Must run inside a user gesture. Unlocks every element for later
  // programmatic play() (iOS/Safari), and sets up Web Audio gain routing.
  SoundManager.prototype.unlock = function () {
    var self = this;
    if (!this.ctx) {
      try {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (AC) {
          var ctx = new AC();
          var gains = [];
          this._all().forEach(function (a) {
            var src = ctx.createMediaElementSource(a);
            var g = ctx.createGain();
            src.connect(g);
            g.connect(ctx.destination);
            gains.push(g);
          });
          this.ctx = ctx;
          this.gains = gains;
          this.applyVolumes();
        }
      } catch (e) {
        this.ctx = null;
        this.gains = null;
      }
    }
    if (this.ctx && this.ctx.state !== "running") {
      try {
        var r = this.ctx.resume();
        if (r && r.catch) r.catch(function () {});
      } catch (e) {}
    }
    if (this.unlocked) return;
    this.unlocked = true;
    this._all().forEach(function (a) {
      if (a === self.music || !a.paused) return;
      try {
        a.muted = true;
        var p = a.play();
        var done = function () {
          a.pause();
          a.currentTime = 0;
          a.muted = false;
        };
        if (p && p.then) p.then(done, function () {
          a.muted = false;
        });
        else done();
      } catch (e) {
        a.muted = false;
      }
    });
  };

  SoundManager.prototype._forEachAudio = function (fn) {
    fn(this.effects.correct);
    fn(this.effects.playPass);
    fn(this.effects.skip);
    fn(this.effects.nextTurn);
    fn(this.effects.wrongTimeout);
    fn(this.tick);
    fn(this.music);
  };

  SoundManager.prototype.prime = function () {
    this._forEachAudio(function (a) {
      try {
        a.load();
      } catch (e) {}
    });
  };

  SoundManager.prototype.saveSettings = function () {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch (e) {}
  };

  SoundManager.prototype.applyVolumes = function () {
    var fx = this.settings.fx;
    this._setVol(this.music, this.settings.music);
    this._setVol(this.tick, fx);
    this._setVol(this.effects.correct, fx);
    this._setVol(this.effects.playPass, fxWithGain(fx, PLAY_PASS_GAIN));
    this._setVol(this.effects.skip, fx);
    this._setVol(this.effects.nextTurn, fx);
    this._setVol(this.effects.wrongTimeout, fx);
  };

  SoundManager.prototype.setMusicVolume = function (v) {
    this.settings.music = clamp01(v, this.settings.music);
    this.applyVolumes();
    this.saveSettings();
  };

  SoundManager.prototype.setFxVolume = function (v) {
    this.settings.fx = clamp01(v, this.settings.fx);
    this.applyVolumes();
    this.saveSettings();
  };

  SoundManager.prototype.playLocal = function (name) {
    if (name === "correct") this._playEffect(this.effects.correct);
    else if (name === "play-pass")
      this._playEffect(this.effects.playPass, PLAY_PASS_GAIN);
    else if (name === "skip") this._playEffect(this.effects.skip);
    else if (name === "next-turn") this._playEffect(this.effects.nextTurn);
    else if (name === "wrong-timeout")
      this._playEffect(this.effects.wrongTimeout);
  };

  SoundManager.prototype.startMusic = function () {
    var p;
    try {
      p = this.music.play();
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  };

  SoundManager.prototype.installAutoplayRecovery = function () {
    var self = this;
    // Every gesture re-checks: iOS suspends audio after calls/app switches.
    function onGesture() {
      self.unlock();
      if (self.music.paused) self.startMusic();
    }
    document.addEventListener("pointerdown", onGesture, true);
    document.addEventListener("keydown", onGesture, true);
    document.addEventListener("touchend", onGesture, true);
  };

  SoundManager.prototype._playEffect = function (audio, gain) {
    if (!audio) return;
    try {
      audio.currentTime = 0;
    } catch (e) {}
    this._setVol(audio, fxWithGain(this.settings.fx, gain));
    var p;
    try {
      p = audio.play();
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  };

  // `hostNow` is the host's clock when the view was built; comparing against it
  // (not this device's clock) keeps cues working when phone clocks disagree.
  SoundManager.prototype.consumeCue = function (cue, hostNow) {
    if (!cue || typeof cue.id === "undefined") return;
    if (this.lastCueId === cue.id) return;
    this.lastCueId = cue.id;

    // Ignore old cues received during a reconnect/join snapshot.
    var now = typeof hostNow === "number" ? hostNow : Date.now();
    if (cue.ts && now - cue.ts > 4000) return;

    if (cue.name === "correct") this._playEffect(this.effects.correct);
    else if (cue.name === "play-pass")
      this._playEffect(this.effects.playPass, PLAY_PASS_GAIN);
    else if (cue.name === "skip") this._playEffect(this.effects.skip);
    else if (cue.name === "next-turn") this._playEffect(this.effects.nextTurn);
    else if (cue.name === "wrong-timeout")
      this._playEffect(this.effects.wrongTimeout);
  };

  SoundManager.prototype.startTicking = function () {
    if (!this.tick.paused) return;
    this.tick.currentTime = 0;
    var p;
    try {
      p = this.tick.play();
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  };

  SoundManager.prototype.stopTicking = function () {
    if (this.tick.paused) return;
    this.tick.pause();
    this.tick.currentTime = 0;
  };

  window.SoundManager = SoundManager;
})();