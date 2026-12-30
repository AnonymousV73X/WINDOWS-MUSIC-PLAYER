/**
 * NovaTune — Renderer Entry Point  [v1.1.11]
 * Wires the user's custom UI to the Electron backend.
 * Uses window.novaAPI (from preload.js) for all IPC communication.
 *
 * CHANGES v1.1.7:
 * - EQ playing animation now persists across back-navigation in Artists, Albums & Playlists
 * - Fixed: renderPlaylistDetail rows were missing data-track-id (animation was never findable)
 * - Added _applyPlayingStateToDetailRows() — re-applies active/is-playing + eq-icon
 * .  after every detail view render (Album, Artist & Playlist detail renderers)
 * - Fixed: virtual list translateY gap when songs are prepended/sorted to top
 * - Added Startup Section setting — user can choose which section the app opens to on launch
 * - Fixed: newly created playlists now appear in realtime without needing a restart
 *
 * CHANGES v1.1.4:
 * - Build a search-optimized track object for iTunes/Deezer queries
 * - Sibling cover fallback & Unknown Artist heuristic for YouTube rips
 * - 128px thumbnails for true retina quality on 4K displays (was 96px)
 * - One-time thumbnail migration: delete old 48px/96px WebP cache files
 *
 * CHANGES v2 (revolutionary performance):
 * - SingleFlight request deduplication: same thumbnail requested by 50 tracks = 1 IPC call
 * - Album Art Fingerprint Cache: tracks from same album reuse resolved URL (no re-resolution)
 * - Parallel collage generation: load all 4 images simultaneously (4x faster)
 * - Protocol URL reuse: same artPath+size returns cached result instantly
 * - In-flight dedupe for _getThumb, _attachEagerThumb, _loadThumbFallback
 *
 * CHANGES TO BE INSTATED v1:
 * - playTrack() uses _resolveCoverArtSrc() instead of raw track.coverArt check (BUG 1)
 * - Album/artist detail views wrap <img> in .cover-img-container (BUG 3)
 * - _getProtocolThumbUrl uses nova-media://thumb/ for sized thumbnails (BUG 4)
 * - _createTrackRow onerror uses _loadThumbFallback instead of redundant retry (BUG 5)
 * - _attachEagerThumb fallback chain now works because protocol returns 404 (BUG 2)
 */

// ─── Audio Engine ──────────────────────────────────────────────────
const AudioEngine = require("./audio/AudioEngine");
const EQEngine = require("./audio/EQEngine");

// ─── Binary manifest decoder (renderer side) ──────────────────────
// Pure-JS wrapper around the ArrayBuffer received from main via the
// `library:get-manifest-buffer` IPC. Skips N paginated IPC round-trips
// and N×500 JSON.parse calls on startup. Falls back silently to the
// SQLite paginated path if the manifest is missing/corrupt.
const ManifestDecoder = require("./services/ManifestDecoder");
const DiscoveryView = require("./ui/DiscoveryView");
let manifestDecoder = null; // initialized lazily in _loadLibrary()

const arg = process.argv.find((a) => a.startsWith("--accent-color="));
if (arg) {
  const accentColor = arg.split("=")[1];
  if (accentColor) {
    document.documentElement.style.setProperty("--green", accentColor);
    document.documentElement.style.setProperty("--green-hover", accentColor);
  }
}

// ─── Splash subsystem status (live system status during boot) ──────
// Shows the user what's loading / scanning / waiting in real time so
// they know exactly when the app is ready to play. Driven by
// _updateSplashStatus() calls scattered through the init sequence.
//
// Subsystems tracked:
//   boot        — initial DOMContentLoaded
//   settings    — settings.json load
//   library     — library load (manifest or SQLite paginated)
//   playlists   — playlists DB load
//   queue       — last-played track restore
//   audio       — audio engine play-ready
//   fingerprint — folder fingerprint check + background scan
const _splashSubsystems = [
  { id: "boot", label: "Booting" },
  { id: "settings", label: "Settings" },
  { id: "library", label: "Library" },
  { id: "playlists", label: "Playlists" },
  { id: "queue", label: "Last track" },
  { id: "audio", label: "Audio engine" },
  { id: "fingerprint", label: "Library check" },
];
const _splashStatus = {}; // id → { state, message, ts }

function _updateSplashStatus(subsystem, status, message) {
  if (!_splashStatus[subsystem] || _splashStatus[subsystem].state !== status) {
    _splashStatus[subsystem] = {
      state: status,
      message: message || "",
      ts: Date.now(),
    };
  } else if (message) {
    _splashStatus[subsystem].message = message;
  } else {
    return; // no change, no message → skip DOM update
  }
  _renderSplashStatus();
}

// Splash icon cycler — handshake-based: the next icon is only activated
// AFTER the previous one is confirmed fully hidden (transitionend + computed
// opacity check), so two icons can never be visible together, however long
// the main thread stalls. A stalled thread just delays the swap.
(function _startSplashIconCycle() {
  const wrap = document.querySelector(".splash-icon-wrap");
  if (!wrap) return;
  const icons = Array.from(wrap.querySelectorAll(".splash-cycle-icon"));
  if (icons.length < 2) return;
  wrap.classList.add("is-cycling");
  let cur = 0;
  icons[0].classList.add("is-active");

  const whenHidden = (el, done) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      if (parseFloat(getComputedStyle(el).opacity) > 0.01) {
        setTimeout(finish, 50); // not fully faded yet — keep waiting
        return;
      }
      finished = true;
      el.removeEventListener("transitionend", finish);
      done();
    };
    el.addEventListener("transitionend", finish);
    setTimeout(finish, 450); // fallback if transitionend never fires
  };

  const swap = () => {
    if (!wrap.isConnected) return; // splash removed
    const old = icons[cur];
    old.classList.remove("is-active");
    whenHidden(old, () => {
      if (!wrap.isConnected) return;
      cur = (cur + 1) % icons.length;
      icons[cur].classList.add("is-active");
      setTimeout(swap, 3000);
    });
  };
  setTimeout(swap, 3000);
})();

// Native-app feel: no zoom, no stray browser context menu, no file-drop
// navigation. Inputs keep their native menu (cut/copy/paste).
(function _lockBrowserBehaviors() {
  window.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) e.preventDefault();
    },
    { passive: false },
  );
  window.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (["+", "=", "-", "_", "0"].includes(e.key)) e.preventDefault();
  });
  // Ctrl+R → quick refresh, Ctrl+F5 → full (heavy) refresh
  window.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.repeat) return;
    const key = e.key.toLowerCase();
    const id =
      key === "r"
        ? "sidebar-quick-refresh-btn"
        : e.key === "F5"
          ? "sidebar-refresh-btn"
          : null;
    if (!id) return;
    e.preventDefault();
    const btn = document.getElementById(id);
    if (btn && !btn.classList.contains("spinning")) btn.click();
  });
  // ── Minimal text context menu: Cut / Copy / Paste / Select all ──
  let _txMenu = null;
  const _txClose = () => {
    if (_txMenu) _txMenu.remove();
    _txMenu = null;
  };
  const _NON_TEXT =
    /^(button|checkbox|radio|range|color|file|submit|reset|image)$/i;
  const _txSelection = (el) =>
    el && el.selectionStart != null && typeof el.value === "string"
      ? el.value.substring(el.selectionStart, el.selectionEnd)
      : String(window.getSelection() || "");
  async function _txRun(act, el) {
    if (el && el.focus) el.focus();
    const sel = _txSelection(el);
    try {
      if (act === "copy" || act === "cut") {
        try {
          await navigator.clipboard.writeText(sel);
          if (act === "cut") document.execCommand("delete");
        } catch (_) {
          document.execCommand(act);
        }
      } else if (act === "paste") {
        try {
          const text = await navigator.clipboard.readText();
          if (text) document.execCommand("insertText", false, text);
        } catch (_) {
          document.execCommand("paste");
        }
      } else if (act === "all") {
        if (el && el.select) el.select();
        else document.execCommand("selectAll");
      }
    } catch (_) {}
  }
  function _txOpen(x, y, el, editable, sel) {
    _txClose();
    const items = [];
    if (editable && sel) items.push(["cut", "Cut", "Ctrl+X"]);
    if (sel) items.push(["copy", "Copy", "Ctrl+C"]);
    if (editable) items.push(["paste", "Paste", "Ctrl+V"]);
    if (editable) items.push(["all", "Select all", "Ctrl+A"]);
    if (!items.length) return;
    const m = document.createElement("div");
    m.className = "text-ctx-menu";
    m.innerHTML = items
      .map(
        ([a, l, k]) =>
          `<button type="button" data-a="${a}">${l}<span>${k}</span></button>`,
      )
      .join("");
    m.addEventListener("mousedown", (ev) => ev.preventDefault()); // keep focus + selection
    m.addEventListener("click", (ev) => {
      const b = ev.target.closest("button[data-a]");
      if (!b) return;
      if (b.dataset.a === "all") {
        // stay open: re-render so Cut / Copy appear for the new selection
        _txRun("all", el).then(() =>
          _txOpen(x, y, el, editable, _txSelection(el)),
        );
        return;
      }
      _txClose();
      _txRun(b.dataset.a, el);
    });
    document.body.appendChild(m);
    const r = m.getBoundingClientRect();
    m.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + "px";
    m.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + "px";
    _txMenu = m;
  }
  document.addEventListener(
    "mousedown",
    (e) => {
      if (_txMenu && !_txMenu.contains(e.target)) _txClose();
    },
    true,
  );
  window.addEventListener("keydown", (e) => e.key === "Escape" && _txClose());
  window.addEventListener("blur", _txClose);
  window.addEventListener("resize", _txClose);
  window.addEventListener("wheel", _txClose, { passive: true });
  window.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const t =
      e.target.closest &&
      e.target.closest(
        "input, textarea, [contenteditable='true'], .lyrics-body",
      );
    const editable =
      !!t &&
      !t.readOnly &&
      !t.disabled &&
      (t.isContentEditable ||
        t.tagName === "TEXTAREA" ||
        (t.tagName === "INPUT" && !_NON_TEXT.test(t.type)));
    if (!editable && e.target.closest(".track-row, .playlist-song-row"))
      return _txClose();
    const el = t || null;
    _txOpen(e.clientX, e.clientY, el, editable, _txSelection(el));
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
})();

function _renderSplashStatus() {
  const panel = document.getElementById("splash-status");
  if (!panel) return; // splash may already be removed
  // Build rows once, update on subsequent calls
  let rows = panel.querySelectorAll(".splash-status-row");
  if (rows.length !== _splashSubsystems.length) {
    panel.innerHTML = _splashSubsystems
      .map(
        (s) =>
          `<div class="splash-status-row" data-id="${s.id}">
         <span class="splash-status-dot"></span>
         <span class="splash-status-label">${s.label}</span>
         <span class="splash-status-msg"></span>
       </div>`,
      )
      .join("");
    rows = panel.querySelectorAll(".splash-status-row");
  }
  for (const row of rows) {
    const id = row.dataset.id;
    const sub = _splashSubsystems.find((s) => s.id === id);
    const info = _splashStatus[id];
    const dot = row.querySelector(".splash-status-dot");
    const msg = row.querySelector(".splash-status-msg");
    row.classList.remove("is-loading", "is-done", "is-error", "is-skipped");
    if (!info) {
      // Not started yet — leave dim (default state, no class needed)
      msg.textContent = "";
    } else if (info.state === "loading") {
      row.classList.add("is-loading");
      msg.textContent = info.message || "";
    } else if (info.state === "done") {
      row.classList.add("is-done");
      msg.textContent = info.message || "";
    } else if (info.state === "error") {
      row.classList.add("is-error");
      msg.textContent = info.message || "Error";
    } else if (info.state === "skipped") {
      row.classList.add("is-skipped");
      msg.textContent = info.message || "Skipped";
    }
  }

  // ── Update progress bar (v2.6) ──────────────────────────────────
  // Overall completion = (done + skipped) / total * 100
  // "skipped" counts as complete because the subsystem decided no work
  // was needed — the user doesn't need to wait for it.
  const total = _splashSubsystems.length;
  let completed = 0;
  for (const sub of _splashSubsystems) {
    const info = _splashStatus[sub.id];
    if (info && (info.state === "done" || info.state === "skipped")) {
      completed++;
    }
  }
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const fill = document.getElementById("splash-progress-fill");
  if (fill) {
    fill.style.width = pct + "%";
  }
}

// ─── State ─────────────────────────────────────────────────────────
let _cachedSettings = {};
try {
  const _raw = localStorage.getItem("novatune_settings");
  if (_raw) _cachedSettings = JSON.parse(_raw) || {};
} catch (_) {}

const state = {
  tracks: [],
  filteredTracks: [],
  queue: [],
  queueIndex: -1,
  currentTrack: null,
  isPlaying: false,
  shuffleEnabled: false,
  repeatMode: "off", // off | all | one
  volume: 0.5,
  currentView: "library",
  currentTab: "songs",
  sortKey: _cachedSettings.sortKey || "dateAdded",
  sortAsc:
    typeof _cachedSettings.sortAsc === "boolean"
      ? _cachedSettings.sortAsc
      : false,
  overlayOpen: false,
  sidebarOpen: false,
  activeNavSection: "library",
  playlists: [],
  favoritesPlaylistId: null,
  activePlaylistId: null,
  playingPlaylistId: null,
  _playingFromPlaylistCard: false,
  queueSource: null, // { type: 'artist'|'album'|'playlist', name: string } | null (null = music library)
  settings: _cachedSettings,
  equalizer: new Array(10).fill(0),
  eqEnabled: true,
  volumeBoost: 1.0,
  recentlyPlayed: [],
  dynamicAccentColor: false,
  showRemainingTime: false,
};

const audioEngine = AudioEngine.getInstance();
let eqEngine = null;

/**
 * Get the TOTAL track count (not just what's loaded in state.tracks so far).
 * During progressive loading, state.tracks may only have 500 tracks while
 * the full library has 1127. This function returns the correct total by
 * checking the manifest decoder first, then falling back to state.tracks.length.
 *
 * CHANGED v2.8: Was using state.tracks.length directly in renderHome(),
 * which showed "500 songs in library" during progressive loading instead
 * of the real total (1127).
 */
function _getTotalTrackCount() {
  if (manifestDecoder && manifestDecoder.isReady) {
    return manifestDecoder.trackCount;
  }
  return state.tracks.length;
}

// ─── Squiggly Progress (AOSP port) — OffscreenCanvas Worker ────────
// The wave RAF loop runs in a dedicated Worker via OffscreenCanvas.
// Main thread never touches the canvas; janky audio callbacks can't drop frames.
// Falls back to main-thread rendering when OffscreenCanvas is unavailable.

const _squigglyWorkerCode = `
  "use strict";
  let canvas, ctx;
  let dpr = 1, cssWidth = 100, cssHeight = 20;
  let progress = 0, playing = false, heightFraction = 0, _heightTarget = 0;
  let phaseOffset = 0, lastFrameTime = null, rafId = null;
  let waveColor = "#1ed760", overlay = false, themeMode = "dark";
  let waveLength = 48, lineAmplitude = 3.5, phaseSpeed = 3.5;
  let strokeWidth = 2;
  let thumbWidth = 10.6, thumbHeight = 6, thumbRadius = 4;
  let thumbStyle = "circle";
  const transitionPeriods = 1.5, minWaveEndpoint = 0.2, matchedWaveEndpoint = 0.6, edgeTaperPx = 12;

  function _lerp(a, b, t) { return a + (b - a) * t; }
  function _lerpInv(a, b, v) { return b === a ? 0 : (v - a) / (b - a); }
  function _lerpInvSat(a, b, v) { return Math.max(0, Math.min(1, _lerpInv(a, b, v))); }
  function _shade(hex, factor) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
    if (!m) return factor < 1 ? "#0a2e14" : "#ffffff";
    const num = parseInt(m[1], 16);
    const r = Math.max(0, Math.min(255, Math.round(((num >> 16) & 0xff) * factor)));
    const g = Math.max(0, Math.min(255, Math.round(((num >> 8) & 0xff) * factor)));
    const b = Math.max(0, Math.min(255, Math.round((num & 0xff) * factor)));
    return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  }

  function _drawThumb(x, cy, r) {
    ctx.beginPath();
    if (thumbStyle === "amoeba") {
      ctx.roundRect(x - thumbWidth / 2, cy - thumbHeight / 2, thumbWidth, thumbHeight, thumbRadius);
    } else {
      const cr = overlay ? 3.5 : 4.5;
      ctx.arc(x, cy, cr, 0, Math.PI * 2);
    }
    ctx.fillStyle = (overlay && themeMode !== "light") ? "#fff" : waveColor;
    ctx.fill();
  }

  function _drawSegmentTrail(startX, endX, cy) {
    const segLen = 7, gap = 1.4;
    let i = 0;
    for (let x = startX; x < endX; x += segLen) {
      const w = Math.min(segLen - gap, endX - x);
      if (w <= 0) break;
      ctx.beginPath();
      ctx.roundRect(x, cy - 3, w, 6, 2);
      ctx.fillStyle = (overlay && themeMode !== "light") ? "#fff" : waveColor;
      ctx.globalAlpha = i % 2 === 0 ? 1 : (overlay && themeMode !== "light" ? 0.55 : 0.6);
      ctx.fill();
      ctx.globalAlpha = 1;
      i++;
    }
  }

  function _drawGameProgress(style) {
    const W = cssWidth, cy = cssHeight / 2;
    const leftInset = strokeWidth + 4, rightInset = strokeWidth + 4;
    const trackW = Math.max(0, W - leftInset - rightInset);
    const headR = overlay ? 5 : 5.5;
    const totalProgressPx = Math.max(leftInset, Math.min(W - rightInset, W * progress));

    if (style === "pacman") {
      const pmBodyEnd = totalProgressPx - headR * 0.6;
      if (pmBodyEnd > leftInset) _drawSegmentTrail(leftInset, pmBodyEnd, cy);
      const dotSpacing = 9, dotR = overlay ? 1.6 : 1.4;
      const dotColor = (overlay && themeMode !== "light") ? "rgba(255,255,255,0.5)" : (themeMode === "light" ? "rgba(0,0,0,0.3)" : "rgba(255,255,255,0.35)");
      const n = Math.floor(trackW / dotSpacing);
      for (let i = 0; i <= n; i++) {
        const dx = leftInset + i * dotSpacing;
        if (dx < totalProgressPx + headR + 2) continue;
        const isLast = i === n;
        const r = isLast ? dotR * 2.2 * (0.85 + 0.15 * Math.sin(phaseOffset * 2)) : dotR;
        ctx.beginPath();
        ctx.arc(dx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = isLast ? ((overlay && themeMode !== "light") ? "#fff" : waveColor) : dotColor;
        ctx.fill();
      }
      const mouthMax = 0.78;
      const mouthT = playing ? (Math.sin(phaseOffset * 6) * 0.5 + 0.5) : 0.35;
      const mouth = 0.12 + mouthMax * mouthT;
      ctx.beginPath();
      ctx.moveTo(totalProgressPx, cy);
      ctx.arc(totalProgressPx, cy, headR, mouth, Math.PI * 2 - mouth);
      ctx.closePath();
      ctx.fillStyle = (overlay && themeMode !== "light") ? "#fff" : waveColor;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(totalProgressPx - headR * 0.15, cy - headR * 0.55, headR * 0.13, 0, Math.PI * 2);
      ctx.fillStyle = (overlay && themeMode !== "light") ? "#333" : _shade(waveColor, 0.25);
      ctx.fill();
      return;
    }

    if (style === "snake") {
      const bodyEnd = totalProgressPx - headR * 0.7;
      _drawSegmentTrail(leftInset, bodyEnd, cy);
      const dotSpacing = 11, dotR = 1.3;
      const n = Math.floor((W - rightInset - totalProgressPx) / dotSpacing);
      for (let j = 1; j <= n; j++) {
        const dx = totalProgressPx + headR + j * dotSpacing;
        if (dx > W - rightInset) break;
        const isLast = dx + dotSpacing > W - rightInset;
        ctx.beginPath();
        ctx.arc(dx, cy, isLast ? dotR * 2 : dotR, 0, Math.PI * 2);
        ctx.fillStyle = isLast ? _shade(waveColor, 1.7) : ((overlay && themeMode !== "light") ? "rgba(255,255,255,0.4)" : (themeMode === "light" ? "rgba(0,0,0,0.3)" : "rgba(255,255,255,0.35)"));
        ctx.fill();
      }
      ctx.beginPath();
      ctx.roundRect(totalProgressPx - headR, cy - headR * 0.85, headR * 1.9, headR * 1.7, headR * 0.6);
      ctx.fillStyle = (overlay && themeMode !== "light") ? "#fff" : waveColor;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(totalProgressPx + headR * 0.5, cy - headR * 0.35, headR * 0.16, 0, Math.PI * 2);
      ctx.arc(totalProgressPx + headR * 0.5, cy + headR * 0.15, headR * 0.16, 0, Math.PI * 2);
      ctx.fillStyle = (overlay && themeMode !== "light") ? "#222" : _shade(waveColor, 0.25);
      ctx.fill();
      if (playing && Math.sin(phaseOffset * 5) > 0.6) {
        ctx.beginPath();
        ctx.moveTo(totalProgressPx + headR * 1.9, cy);
        ctx.lineTo(totalProgressPx + headR * 2.6, cy - 1.6);
        ctx.moveTo(totalProgressPx + headR * 1.9, cy);
        ctx.lineTo(totalProgressPx + headR * 2.6, cy + 1.6);
        ctx.strokeStyle = _shade(waveColor, 1.7);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      return;
    }

    if (style === "ant") {
      const bodyColor = (overlay && themeMode !== "light") ? "#fff" : waveColor;
      const legColor = (overlay && themeMode !== "light") ? "rgba(255,255,255,0.85)" : _shade(waveColor, 0.55);
      const eyeColor = (overlay && themeMode !== "light") ? "#333" : _shade(waveColor, 0.25);
      const headCX = totalProgressPx, headCY = cy;
      const hR = headR * 0.55;
      const thoraxR = headR * 0.5;
      const thoraxX = headCX - headR * 1.15;
      const gasterRX = headR * 0.95, gasterRY = headR * 0.62;
      const gasterX = headCX - headR * 2.55;

      const trailEnd = gasterX - gasterRX * 0.7;
      if (trailEnd > leftInset) _drawSegmentTrail(leftInset, trailEnd, cy);

      ctx.beginPath();
      ctx.ellipse(gasterX, cy, gasterRX, gasterRY, 0, 0, Math.PI * 2);
      ctx.fillStyle = bodyColor;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(gasterX + gasterRX * 0.6, cy);
      ctx.lineTo(thoraxX - thoraxR * 0.8, cy);
      ctx.strokeStyle = bodyColor;
      ctx.lineWidth = 1.4;
      ctx.stroke();

      const legLen = headR * 1.05;
      const legBaseX = [thoraxX + thoraxR * 0.5, thoraxX - thoraxR * 0.1, thoraxX - thoraxR * 0.8];
      const legBaseAngle = [0.55, 0.05, -0.55];
      const legGait = [1, -1, 1];
      const swing = playing ? Math.sin(phaseOffset * 6) : 0;
      for (let li = 0; li < 3; li++) {
        const hipX = legBaseX[li], hipY = cy + thoraxR * 0.35;
        const angle = legBaseAngle[li] + legGait[li] * 0.4 * swing;
        const kneeX = hipX + Math.sin(angle) * legLen * 0.55;
        const kneeY = hipY + Math.cos(angle) * legLen * 0.55;
        const footAngle = angle * 0.5;
        const footX = kneeX + Math.sin(footAngle) * legLen * 0.5;
        const footY = kneeY + Math.cos(footAngle) * legLen * 0.5;
        ctx.beginPath();
        ctx.moveTo(hipX, hipY);
        ctx.lineTo(kneeX, kneeY);
        ctx.lineTo(footX, footY);
        ctx.strokeStyle = legColor;
        ctx.lineWidth = 0.9;
        ctx.lineCap = "round";
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(thoraxX, cy, thoraxR, 0, Math.PI * 2);
      ctx.fillStyle = bodyColor;
      ctx.fill();

      const crumbX = W - rightInset - 3;
      if (crumbX > headCX + hR * 1.5) {
        ctx.beginPath();
        ctx.roundRect(crumbX - 2.5, cy - 2.5, 5, 5, 1);
        ctx.fillStyle = (overlay && themeMode !== "light") ? "rgba(255,255,255,0.55)" : _shade(waveColor, 1.6);
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(headCX, headCY, hR, 0, Math.PI * 2);
      ctx.fillStyle = bodyColor;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(headCX + hR * 0.5, headCY - hR * 0.6);
      ctx.quadraticCurveTo(headCX + hR * 1.6, headCY - hR * 1.5, headCX + hR * 2.1, headCY - hR * 1.1);
      ctx.moveTo(headCX + hR * 0.5, headCY + hR * 0.1);
      ctx.quadraticCurveTo(headCX + hR * 1.6, headCY - hR * 0.7, headCX + hR * 2.1, headCY - hR * 0.2);
      ctx.strokeStyle = bodyColor;
      ctx.lineWidth = 0.9;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(headCX + hR * 0.2, headCY - hR * 0.25, hR * 0.32, 0, Math.PI * 2);
      ctx.fillStyle = eyeColor;
      ctx.fill();
      return;
    }

    if (style === "firefly") {
      const glowR = headR * (0.75 + 0.25 * Math.sin(phaseOffset * 4));
      const dotSpacing = 8, dotR = 1.3;
      const headGap = headR * 2.2;
      const bodyEnd = totalProgressPx - headGap;
      const span = Math.max(1, bodyEnd - leftInset);
      for (let x = bodyEnd; x > leftInset; x -= dotSpacing) {
        const distT = (bodyEnd - x) / span;
        ctx.beginPath();
        ctx.arc(x, cy, dotR, 0, Math.PI * 2);
        ctx.globalAlpha = Math.max(0.08, 1 - distT) * ((overlay && themeMode !== "light") ? 0.7 : 0.55);
        ctx.fillStyle = (overlay && themeMode !== "light") ? "#fff" : waveColor;
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      const aheadStart = totalProgressPx + headGap;
      const rightEdge = W - rightInset;
      if (aheadStart < rightEdge) {
        for (let x = aheadStart; x < rightEdge; x += dotSpacing) {
          ctx.beginPath();
          ctx.arc(x, cy, dotR * 0.8, 0, Math.PI * 2);
          ctx.globalAlpha = (overlay && themeMode !== "light") ? 0.28 : 0.22;
          ctx.fillStyle = (overlay && themeMode !== "light") ? "#fff" : waveColor;
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      }
      ctx.save();
      ctx.shadowColor = (overlay && themeMode !== "light") ? "#fff" : waveColor;
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.arc(totalProgressPx, cy, glowR, 0, Math.PI * 2);
      ctx.fillStyle = (overlay && themeMode !== "light") ? "#fff" : waveColor;
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(totalProgressPx - glowR * 0.3, cy - glowR * 0.2, glowR * 0.18, 0, Math.PI * 2);
      ctx.arc(totalProgressPx + glowR * 0.3, cy - glowR * 0.2, glowR * 0.18, 0, Math.PI * 2);
      ctx.fillStyle = (overlay && themeMode !== "light") ? "#333" : _shade(waveColor, 0.25);
      ctx.fill();
      return;
    }
  }

  function _draw() {
    if (!ctx || !cssWidth || !cssHeight) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.scale(dpr, dpr);

    if (thumbStyle === "pacman" || thumbStyle === "snake" || thumbStyle === "ant" || thumbStyle === "firefly") {
      _drawGameProgress(thumbStyle);
      ctx.restore();
      return;
    }

    const W = cssWidth, cy = cssHeight / 2;
    const thumbR = overlay ? 3 : 3.5;
    const leftInset = strokeWidth + 4, rightInset = strokeWidth + 4;
    const totalProgressPx = Math.max(leftInset, Math.min(W - rightInset, W * progress));
    const waveEndPx = Math.max(0, totalProgressPx - thumbR - 1);
    const waveProgressPx = W * (progress > matchedWaveEndpoint ? progress : _lerp(minWaveEndpoint, matchedWaveEndpoint, _lerpInv(0, matchedWaveEndpoint, progress)));

    const greyEnd = W - rightInset;
    const greyStart = progress <= 0 ? leftInset : Math.min(totalProgressPx + thumbR + 1, greyEnd);
    if (greyStart < greyEnd) {
      ctx.beginPath(); ctx.moveTo(greyStart, cy); ctx.lineTo(greyEnd, cy);
      ctx.strokeStyle = (overlay && themeMode !== "light")
        ? "rgba(255,255,255,0.18)"
        : (themeMode === "light" ? "rgba(0,0,0,0.22)" : "rgba(255,255,255,0.18)");
      ctx.lineWidth = 2.3; ctx.lineCap = "round"; ctx.stroke();
    }
    if (progress > 0 && totalProgressPx > leftInset + thumbR * 2) {
      ctx.beginPath(); ctx.arc(leftInset, cy, strokeWidth / 2, 0, Math.PI * 2);
      ctx.fillStyle = (overlay && themeMode !== "light") ? "rgba(255,255,255,0.4)" : waveColor; ctx.fill();
    }
    if (waveEndPx < 1) {
      if (progress > 0) _drawThumb(totalProgressPx, cy, thumbR);
      ctx.restore(); return;
    }

    if (thumbStyle === "boring" || thumbStyle === "simple") {
      ctx.beginPath();
      ctx.moveTo(leftInset, cy);
      ctx.lineTo(waveEndPx, cy);
      ctx.strokeStyle = (overlay && themeMode !== "light") ? "#fff" : waveColor;
      ctx.lineWidth = strokeWidth;
      ctx.lineCap = "round";
      ctx.stroke();

      _drawThumb(totalProgressPx, cy, thumbR);
      ctx.restore();
      return;
    }

    const amp = lineAmplitude, hf = heightFraction, tp = transitionPeriods, edgeTaper = edgeTaperPx;
    const k = (2 * Math.PI) / waveLength, phase = phaseOffset;
    const computeAmp = (x) => {
      const length = tp * waveLength;
      const headCoeff = _lerpInvSat(waveProgressPx + length / 2, waveProgressPx - length / 2, x);
      const leftCoeff = _lerpInvSat(leftInset, leftInset + edgeTaper, x);
      const rightCoeff = _lerpInvSat(waveEndPx, waveEndPx - edgeTaper, x);
      return hf * amp * headCoeff * leftCoeff * rightCoeff;
    };

    ctx.save();
    ctx.beginPath(); ctx.rect(leftInset, 0, Math.max(0, waveEndPx - leftInset), cssHeight); ctx.clip();
    ctx.beginPath();
    const step = 2; let first = true;
    for (let x = leftInset; x <= waveEndPx; x += step) {
      const envelope = computeAmp(x);
      const y = cy + Math.sin(k * x + phase) * envelope;
      if (first) { ctx.moveTo(x, y); first = false; } else ctx.lineTo(x, y);
    }
    if (!first) {
      const envelope = computeAmp(waveEndPx);
      ctx.lineTo(waveEndPx, cy + Math.sin(k * waveEndPx + phase) * envelope);
    }
    ctx.strokeStyle = (overlay && themeMode !== "light") ? "#fff" : waveColor;
    ctx.lineWidth = strokeWidth; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.stroke();
    ctx.restore();

    _drawThumb(totalProgressPx, cy, thumbR);
    ctx.restore();
  }

  function _raf(now) {
    rafId = requestAnimationFrame(_raf);
    const dt = Math.min((now - (lastFrameTime || now)) / 1000, 0.05);
    lastFrameTime = now;
    const diff = _heightTarget - heightFraction;
    const speed = _heightTarget > heightFraction ? 2.2 : 1.6;
    heightFraction += diff * Math.min(dt * speed * 5, 1);
    if (Math.abs(diff) < 0.001) heightFraction = _heightTarget;
    if (playing || heightFraction > 0.01) phaseOffset += dt * phaseSpeed;
    _draw();
  }

  self.onmessage = function(e) {
    const msg = e.data;
    switch (msg.type) {
      case "init":
        canvas = msg.canvas;
        ctx = canvas.getContext("2d");
        overlay = msg.overlay;
        waveLength = msg.waveLength;
        lineAmplitude = msg.lineAmplitude;
        phaseSpeed = msg.phaseSpeed;
        strokeWidth = msg.strokeWidth;
        thumbWidth = msg.thumbWidth ?? thumbWidth;
        thumbHeight = msg.thumbHeight ?? thumbHeight;
        thumbRadius = msg.thumbRadius ?? thumbRadius;
        thumbStyle = msg.thumbStyle || "circle";
        waveColor = msg.waveColor;
        themeMode = msg.themeMode || "dark";
        lastFrameTime = performance.now();
        rafId = requestAnimationFrame(_raf);
        break;
      case "resize":
        dpr = msg.dpr; cssWidth = msg.cssWidth; cssHeight = msg.cssHeight;
        const newW = Math.round(cssWidth * dpr), newH = Math.round(cssHeight * dpr);
        if (canvas.width !== newW || canvas.height !== newH) { canvas.width = newW; canvas.height = newH; }
        break;
      case "setPlaying":
        playing = msg.playing;
        _heightTarget = playing ? 1 : 0;
        break;
      case "setProgress":
        progress = Math.max(0, Math.min(1, msg.progress));
        break;
      case "setWaveColor":
        waveColor = msg.waveColor;
        break;
      case "setThemeMode":
        themeMode = msg.themeMode || "dark";
        _draw();
        break;
      case "setThumbStyle":
        thumbStyle = msg.thumbStyle || "circle";
        _draw();
        break;
      case "destroy":
        if (rafId) cancelAnimationFrame(rafId);
        rafId = null;
        break;
    }
  };
`;

class SquigglyProgress {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.progress = 0;
    this.playing = false;
    this.waveColor = null;
    this.overlay = opts.overlay ?? false;
    this._heightTarget = 0;
    this._useWorker = false;
    this.worker = null;
    this.themeMode =
      document.documentElement.getAttribute("data-theme") === "light"
        ? "light"
        : "dark";

    // Common config
    this.waveLength = opts.waveLength ?? 48;
    this.lineAmplitude = opts.lineAmplitude ?? 3.5;
    this.phaseSpeed = opts.phaseSpeed ?? 3.5;
    this.strokeWidth = opts.strokeWidth ?? 2;
    this.thumbWidth = opts.thumbWidth ?? 10.6;
    this.thumbHeight = opts.thumbHeight ?? 6;
    this.thumbRadius = opts.thumbRadius ?? 4;
    this.thumbStyle =
      opts.thumbStyle ||
      (typeof state !== "undefined" &&
        state.settings &&
        state.settings.squigglyThumbStyle) ||
      "circle";

    // Resolve wave color eagerly so we can pass it to the Worker
    this.waveColor =
      getComputedStyle(document.documentElement)
        .getPropertyValue("--green")
        .trim() || "#1ed760";

    // ── Try OffscreenCanvas + Worker path ──
    if (
      typeof HTMLCanvasElement !== "undefined" &&
      typeof HTMLCanvasElement.prototype.transferControlToOffscreen ===
        "function"
    ) {
      try {
        const blob = new Blob([_squigglyWorkerCode], {
          type: "application/javascript",
        });
        const blobUrl = URL.createObjectURL(blob);
        this.worker = new Worker(blobUrl);
        URL.revokeObjectURL(blobUrl);

        const offscreen = canvas.transferControlToOffscreen();
        this.worker.postMessage(
          {
            type: "init",
            canvas: offscreen,
            overlay: this.overlay,
            waveLength: this.waveLength,
            lineAmplitude: this.lineAmplitude,
            phaseSpeed: this.phaseSpeed,
            strokeWidth: this.strokeWidth,
            thumbWidth: this.thumbWidth,
            thumbHeight: this.thumbHeight,
            thumbRadius: this.thumbRadius,
            thumbStyle: this.thumbStyle,
            waveColor: this.waveColor,
            themeMode: this.themeMode,
          },
          [offscreen],
        );

        // ResizeObserver on main thread → sends resize to Worker
        this._resizeObserver = new ResizeObserver(() => {
          const rect = this.canvas.getBoundingClientRect();
          const cssW = Math.round(rect.width) || 100;
          const cssH = Math.round(rect.height) || 20;
          this.worker.postMessage({
            type: "resize",
            dpr: window.devicePixelRatio || 1,
            cssWidth: cssW,
            cssHeight: cssH,
          });
        });
        this._resizeObserver.observe(canvas);
        // Send initial size
        const initRect = canvas.getBoundingClientRect();
        this.worker.postMessage({
          type: "resize",
          dpr: window.devicePixelRatio || 1,
          cssWidth: Math.round(initRect.width) || 100,
          cssHeight: Math.round(initRect.height) || 20,
        });

        this._useWorker = true;
        return; // Worker handles everything — no main-thread RAF needed
      } catch (e) {
        // Worker creation failed — canvas was NOT transferred, safe to fallback
        this.worker = null;
        console.warn(
          "SquigglyProgress: OffscreenCanvas Worker failed, falling back to main thread:",
          e.message,
        );
      }
    }

    // ── Main-thread fallback ──
    this.ctx = canvas.getContext("2d");
    this.heightFraction = 0;
    this.phaseOffset = 0;
    this.lastFrameTime = null;
    this.rafId = null;
    this.transitionPeriods = 1.5;
    this.minWaveEndpoint = 0.2;
    this.matchedWaveEndpoint = 0.6;
    this.edgeTaperPx = 12;

    this._resizeObserver = new ResizeObserver(() => this._resize());
    this._resizeObserver.observe(canvas);
    this._resize();

    this._raf = this._raf.bind(this);
    this._startRaf();
  }

  _resize() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const cssW = Math.round(rect.width) || 100;
    const cssH = Math.round(rect.height) || 20;
    const newW = Math.round(cssW * dpr);
    const newH = Math.round(cssH * dpr);
    if (this.canvas.width !== newW || this.canvas.height !== newH) {
      this.canvas.width = newW;
      this.canvas.height = newH;
    }
    this.dpr = dpr;
    this.cssWidth = cssW;
    this.cssHeight = cssH;
  }

  setPlaying(playing) {
    this.playing = playing;
    this._heightTarget = playing ? 1 : 0;
    if (this._useWorker) {
      this.worker.postMessage({ type: "setPlaying", playing });
      return;
    }
  }

  setProgress(pct) {
    this.progress = Math.max(0, Math.min(1, pct));
    if (this._useWorker) {
      this.worker.postMessage({ type: "setProgress", progress: this.progress });
      return;
    }
  }

  _startRaf() {
    if (this.rafId) return;
    this.lastFrameTime = performance.now();
    this.rafId = requestAnimationFrame(this._raf);
  }

  _raf(now) {
    this.rafId = requestAnimationFrame(this._raf);
    const dt = Math.min((now - (this.lastFrameTime || now)) / 1000, 0.05);
    this.lastFrameTime = now;

    const diff = this._heightTarget - this.heightFraction;
    const speed = this._heightTarget > this.heightFraction ? 2.2 : 1.6;
    this.heightFraction += diff * Math.min(dt * speed * 5, 1);
    if (Math.abs(diff) < 0.001) this.heightFraction = this._heightTarget;

    if (this.playing || this.heightFraction > 0.01) {
      this.phaseOffset += dt * this.phaseSpeed;
    }

    this._draw();
  }

  _draw() {
    const { ctx, canvas, dpr, cssWidth, cssHeight } = this;
    if (!ctx || !cssWidth || !cssHeight) return;

    if (!this.waveColor) {
      this.waveColor =
        getComputedStyle(document.documentElement)
          .getPropertyValue("--green")
          .trim() || "#1ed760";
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.scale(dpr, dpr);

    if (
      this.thumbStyle === "pacman" ||
      this.thumbStyle === "snake" ||
      this.thumbStyle === "ant" ||
      this.thumbStyle === "firefly"
    ) {
      this._drawGameProgress(ctx, this.thumbStyle);
      ctx.restore();
      return;
    }

    const W = cssWidth;
    const cy = cssHeight / 2;
    const progress = this.progress;
    const thumbR = this.overlay ? 3 : 3.5;
    const leftInset = this.strokeWidth + 4;
    const rightInset = this.strokeWidth + 4;
    const totalProgressPx = Math.max(
      leftInset,
      Math.min(W - rightInset, W * progress),
    );
    const waveEndPx = Math.max(0, totalProgressPx - thumbR - 1);

    const waveProgressPx =
      W *
      (progress > this.matchedWaveEndpoint
        ? progress
        : this._lerp(
            this.minWaveEndpoint,
            this.matchedWaveEndpoint,
            this._lerpInv(0, this.matchedWaveEndpoint, progress),
          ));

    const greyEnd = W - rightInset;
    const greyStart =
      progress <= 0
        ? leftInset
        : Math.min(totalProgressPx + thumbR + 1, greyEnd);
    if (greyStart < greyEnd) {
      ctx.beginPath();
      ctx.moveTo(greyStart, cy);
      ctx.lineTo(greyEnd, cy);
      ctx.strokeStyle =
        this.overlay && this.themeMode !== "light"
          ? "rgba(255,255,255,0.18)"
          : this.themeMode === "light"
            ? "rgba(0,0,0,0.22)"
            : "rgba(255,255,255,0.18)";
      ctx.lineWidth = 2.3;
      ctx.lineCap = "round";
      ctx.stroke();
    }

    if (progress > 0 && totalProgressPx > leftInset + thumbR * 2) {
      ctx.beginPath();
      ctx.arc(leftInset, cy, this.strokeWidth / 2, 0, Math.PI * 2);
      ctx.fillStyle =
        this.overlay && this.themeMode !== "light"
          ? "rgba(255,255,255,0.4)"
          : this.waveColor;
      ctx.fill();
    }

    if (waveEndPx < 1) {
      if (progress > 0) this._drawThumb(ctx, totalProgressPx, cy, thumbR);
      ctx.restore();
      return;
    }

    if (this.thumbStyle === "boring" || this.thumbStyle === "simple") {
      ctx.beginPath();
      ctx.moveTo(leftInset, cy);
      ctx.lineTo(waveEndPx, cy);
      ctx.strokeStyle =
        this.overlay && this.themeMode !== "light" ? "#fff" : this.waveColor;
      ctx.lineWidth = this.strokeWidth;
      ctx.lineCap = "round";
      ctx.stroke();

      this._drawThumb(ctx, totalProgressPx, cy, thumbR);
      ctx.restore();
      return;
    }

    const amp = this.lineAmplitude;
    const hf = this.heightFraction;
    const tp = this.transitionPeriods;
    const edgeTaper = this.edgeTaperPx;
    const k = (2 * Math.PI) / this.waveLength;
    const phase = this.phaseOffset;

    const computeAmp = (x) => {
      const length = tp * this.waveLength;
      const headCoeff = this._lerpInvSat(
        waveProgressPx + length / 2,
        waveProgressPx - length / 2,
        x,
      );
      const leftCoeff = this._lerpInvSat(leftInset, leftInset + edgeTaper, x);
      const rightCoeff = this._lerpInvSat(waveEndPx, waveEndPx - edgeTaper, x);
      return hf * amp * headCoeff * leftCoeff * rightCoeff;
    };

    ctx.save();
    ctx.beginPath();
    ctx.rect(leftInset, 0, Math.max(0, waveEndPx - leftInset), cssHeight);
    ctx.clip();

    ctx.beginPath();
    const step = 2;
    let first = true;
    for (let x = leftInset; x <= waveEndPx; x += step) {
      const envelope = computeAmp(x);
      const y = cy + Math.sin(k * x + phase) * envelope;
      if (first) {
        ctx.moveTo(x, y);
        first = false;
      } else ctx.lineTo(x, y);
    }
    if (!first) {
      const envelope = computeAmp(waveEndPx);
      ctx.lineTo(waveEndPx, cy + Math.sin(k * waveEndPx + phase) * envelope);
    }
    ctx.strokeStyle =
      this.overlay && this.themeMode !== "light" ? "#fff" : this.waveColor;
    ctx.lineWidth = this.strokeWidth;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();
    ctx.restore();

    this._drawThumb(ctx, totalProgressPx, cy, thumbR);
    ctx.restore();
  }

  setThumbStyle(style) {
    this.thumbStyle = style || "circle";
    if (this._useWorker && this.worker) {
      this.worker.postMessage({
        type: "setThumbStyle",
        thumbStyle: this.thumbStyle,
      });
      return;
    }
    this._draw();
  }

  setThemeMode(mode) {
    this.themeMode = mode || "dark";
    if (this._useWorker && this.worker) {
      this.worker.postMessage({
        type: "setThemeMode",
        themeMode: this.themeMode,
      });
      return;
    }
    this._draw();
  }

  _shade(hex, factor) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
    if (!m) return factor < 1 ? "#0a2e14" : "#ffffff";
    const num = parseInt(m[1], 16);
    const r = Math.max(
      0,
      Math.min(255, Math.round(((num >> 16) & 0xff) * factor)),
    );
    const g = Math.max(
      0,
      Math.min(255, Math.round(((num >> 8) & 0xff) * factor)),
    );
    const b = Math.max(0, Math.min(255, Math.round((num & 0xff) * factor)));
    return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  }

  _drawSegmentTrail(ctx, startX, endX, cy) {
    const overlay = this.overlay,
      waveColor = this.waveColor;
    const segLen = 7,
      gap = 1.4;
    let i = 0;
    for (let x = startX; x < endX; x += segLen) {
      const w = Math.min(segLen - gap, endX - x);
      if (w <= 0) break;
      ctx.beginPath();
      ctx.roundRect(x, cy - 3, w, 6, 2);
      ctx.fillStyle = overlay ? "#fff" : waveColor;
      ctx.globalAlpha = i % 2 === 0 ? 1 : overlay ? 0.55 : 0.6;
      ctx.fill();
      ctx.globalAlpha = 1;
      i++;
    }
  }

  _drawGameProgress(ctx, style) {
    const W = this.cssWidth,
      cy = this.cssHeight / 2;
    const overlay = this.overlay,
      progress = this.progress,
      phaseOffset = this.phaseOffset,
      playing = this.playing;
    const strokeWidth = this.strokeWidth,
      waveColor = this.waveColor;
    const leftInset = this.strokeWidth + 4,
      rightInset = this.strokeWidth + 4;
    const trackW = Math.max(0, W - leftInset - rightInset);
    const headR = overlay ? 5 : 5.5;
    const totalProgressPx = Math.max(
      leftInset,
      Math.min(W - rightInset, W * progress),
    );

    if (style === "pacman") {
      const pmBodyEnd = totalProgressPx - headR * 0.6;
      if (pmBodyEnd > leftInset)
        this._drawSegmentTrail(ctx, leftInset, pmBodyEnd, cy);
      const dotSpacing = 9,
        dotR = overlay ? 1.6 : 1.4;
      const dotColor = overlay
        ? "rgba(255,255,255,0.5)"
        : "rgba(255,255,255,0.35)";
      const n = Math.floor(trackW / dotSpacing);
      for (let i = 0; i <= n; i++) {
        const dx = leftInset + i * dotSpacing;
        if (dx < totalProgressPx + headR + 2) continue;
        const isLast = i === n;
        const r = isLast
          ? dotR * 2.2 * (0.85 + 0.15 * Math.sin(phaseOffset * 2))
          : dotR;
        ctx.beginPath();
        ctx.arc(dx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = isLast ? (overlay ? "#fff" : waveColor) : dotColor;
        ctx.fill();
      }
      const mouthMax = 0.78;
      const mouthT = playing ? Math.sin(phaseOffset * 6) * 0.5 + 0.5 : 0.35;
      const mouth = 0.12 + mouthMax * mouthT;
      ctx.beginPath();
      ctx.moveTo(totalProgressPx, cy);
      ctx.arc(totalProgressPx, cy, headR, mouth, Math.PI * 2 - mouth);
      ctx.closePath();
      ctx.fillStyle = overlay ? "#fff" : waveColor;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(
        totalProgressPx - headR * 0.15,
        cy - headR * 0.55,
        headR * 0.13,
        0,
        Math.PI * 2,
      );
      ctx.fillStyle = overlay ? "#333" : this._shade(waveColor, 0.25);
      ctx.fill();
      return;
    }

    if (style === "snake") {
      const bodyEnd = totalProgressPx - headR * 0.7;
      this._drawSegmentTrail(ctx, leftInset, bodyEnd, cy);
      const dotSpacing = 11,
        dotR = 1.3;
      const n = Math.floor((W - rightInset - totalProgressPx) / dotSpacing);
      for (let j = 1; j <= n; j++) {
        const dx = totalProgressPx + headR + j * dotSpacing;
        if (dx > W - rightInset) break;
        const isLast = dx + dotSpacing > W - rightInset;
        ctx.beginPath();
        ctx.arc(dx, cy, isLast ? dotR * 2 : dotR, 0, Math.PI * 2);
        ctx.fillStyle = isLast
          ? this._shade(waveColor, 1.7)
          : overlay
            ? "rgba(255,255,255,0.4)"
            : "rgba(255,255,255,0.35)";
        ctx.fill();
      }
      ctx.beginPath();
      ctx.roundRect(
        totalProgressPx - headR,
        cy - headR * 0.85,
        headR * 1.9,
        headR * 1.7,
        headR * 0.6,
      );
      ctx.fillStyle = overlay ? "#fff" : waveColor;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(
        totalProgressPx + headR * 0.5,
        cy - headR * 0.35,
        headR * 0.16,
        0,
        Math.PI * 2,
      );
      ctx.arc(
        totalProgressPx + headR * 0.5,
        cy + headR * 0.15,
        headR * 0.16,
        0,
        Math.PI * 2,
      );
      ctx.fillStyle = overlay ? "#222" : this._shade(waveColor, 0.25);
      ctx.fill();
      if (playing && Math.sin(phaseOffset * 5) > 0.6) {
        ctx.beginPath();
        ctx.moveTo(totalProgressPx + headR * 1.9, cy);
        ctx.lineTo(totalProgressPx + headR * 2.6, cy - 1.6);
        ctx.moveTo(totalProgressPx + headR * 1.9, cy);
        ctx.lineTo(totalProgressPx + headR * 2.6, cy + 1.6);
        ctx.strokeStyle = this._shade(waveColor, 1.7);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      return;
    }

    if (style === "ant") {
      const bodyColor = overlay ? "#fff" : waveColor;
      const legColor = overlay
        ? "rgba(255,255,255,0.85)"
        : this._shade(waveColor, 0.55);
      const eyeColor = overlay ? "#333" : this._shade(waveColor, 0.25);
      const headCX = totalProgressPx,
        headCY = cy;
      const hR = headR * 0.55;
      const thoraxR = headR * 0.5;
      const thoraxX = headCX - headR * 1.15;
      const gasterRX = headR * 0.95,
        gasterRY = headR * 0.62;
      const gasterX = headCX - headR * 2.55;

      const trailEnd = gasterX - gasterRX * 0.7;
      if (trailEnd > leftInset)
        this._drawSegmentTrail(ctx, leftInset, trailEnd, cy);

      ctx.beginPath();
      ctx.ellipse(gasterX, cy, gasterRX, gasterRY, 0, 0, Math.PI * 2);
      ctx.fillStyle = bodyColor;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(gasterX + gasterRX * 0.6, cy);
      ctx.lineTo(thoraxX - thoraxR * 0.8, cy);
      ctx.strokeStyle = bodyColor;
      ctx.lineWidth = 1.4;
      ctx.stroke();

      const legLen = headR * 1.05;
      const legBaseX = [
        thoraxX + thoraxR * 0.5,
        thoraxX - thoraxR * 0.1,
        thoraxX - thoraxR * 0.8,
      ];
      const legBaseAngle = [0.55, 0.05, -0.55];
      const legGait = [1, -1, 1];
      const swing = playing ? Math.sin(phaseOffset * 6) : 0;
      for (let li = 0; li < 3; li++) {
        const hipX = legBaseX[li],
          hipY = cy + thoraxR * 0.35;
        const angle = legBaseAngle[li] + legGait[li] * 0.4 * swing;
        const kneeX = hipX + Math.sin(angle) * legLen * 0.55;
        const kneeY = hipY + Math.cos(angle) * legLen * 0.55;
        const footAngle = angle * 0.5;
        const footX = kneeX + Math.sin(footAngle) * legLen * 0.5;
        const footY = kneeY + Math.cos(footAngle) * legLen * 0.5;
        ctx.beginPath();
        ctx.moveTo(hipX, hipY);
        ctx.lineTo(kneeX, kneeY);
        ctx.lineTo(footX, footY);
        ctx.strokeStyle = legColor;
        ctx.lineWidth = 0.9;
        ctx.lineCap = "round";
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(thoraxX, cy, thoraxR, 0, Math.PI * 2);
      ctx.fillStyle = bodyColor;
      ctx.fill();

      const crumbX = W - rightInset - 3;
      if (crumbX > headCX + hR * 1.5) {
        ctx.beginPath();
        ctx.roundRect(crumbX - 2.5, cy - 2.5, 5, 5, 1);
        ctx.fillStyle = overlay
          ? "rgba(255,255,255,0.55)"
          : this._shade(waveColor, 1.6);
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(headCX, headCY, hR, 0, Math.PI * 2);
      ctx.fillStyle = bodyColor;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(headCX + hR * 0.5, headCY - hR * 0.6);
      ctx.quadraticCurveTo(
        headCX + hR * 1.6,
        headCY - hR * 1.5,
        headCX + hR * 2.1,
        headCY - hR * 1.1,
      );
      ctx.moveTo(headCX + hR * 0.5, headCY + hR * 0.1);
      ctx.quadraticCurveTo(
        headCX + hR * 1.6,
        headCY - hR * 0.7,
        headCX + hR * 2.1,
        headCY - hR * 0.2,
      );
      ctx.strokeStyle = bodyColor;
      ctx.lineWidth = 0.9;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(headCX + hR * 0.2, headCY - hR * 0.25, hR * 0.32, 0, Math.PI * 2);
      ctx.fillStyle = eyeColor;
      ctx.fill();
      return;
    }

    if (style === "firefly") {
      const glowR = headR * (0.75 + 0.25 * Math.sin(phaseOffset * 4));
      const dotSpacing = 8,
        dotR = 1.3;
      const headGap = headR * 2.2;
      const bodyEnd = totalProgressPx - headGap;
      const span = Math.max(1, bodyEnd - leftInset);
      for (let x = bodyEnd; x > leftInset; x -= dotSpacing) {
        const distT = (bodyEnd - x) / span;
        ctx.beginPath();
        ctx.arc(x, cy, dotR, 0, Math.PI * 2);
        ctx.globalAlpha = Math.max(0.08, 1 - distT) * (overlay ? 0.7 : 0.55);
        ctx.fillStyle = overlay ? "#fff" : waveColor;
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      const aheadStart = totalProgressPx + headGap;
      const rightEdge = W - rightInset;
      if (aheadStart < rightEdge) {
        for (let x = aheadStart; x < rightEdge; x += dotSpacing) {
          ctx.beginPath();
          ctx.arc(x, cy, dotR * 0.8, 0, Math.PI * 2);
          ctx.globalAlpha = overlay ? 0.28 : 0.22;
          ctx.fillStyle = overlay ? "#fff" : waveColor;
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      }
      ctx.save();
      ctx.shadowColor = overlay ? "#fff" : waveColor;
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.arc(totalProgressPx, cy, glowR, 0, Math.PI * 2);
      ctx.fillStyle = overlay ? "#fff" : waveColor;
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(
        totalProgressPx - glowR * 0.3,
        cy - glowR * 0.2,
        glowR * 0.18,
        0,
        Math.PI * 2,
      );
      ctx.arc(
        totalProgressPx + glowR * 0.3,
        cy - glowR * 0.2,
        glowR * 0.18,
        0,
        Math.PI * 2,
      );
      ctx.fillStyle = overlay ? "#333" : this._shade(waveColor, 0.25);
      ctx.fill();
      return;
    }
  }

  _drawThumb(ctx, x, cy, r) {
    ctx.beginPath();
    if (this.thumbStyle === "amoeba") {
      const w = this.thumbWidth,
        h = this.thumbHeight,
        rad = this.thumbRadius;
      ctx.roundRect(x - w / 2, cy - h / 2, w, h, rad);
    } else {
      const cr = this.overlay ? 3.5 : 4.5;
      ctx.arc(x, cy, cr, 0, Math.PI * 2);
    }
    ctx.fillStyle =
      this.overlay && this.themeMode !== "light" ? "#fff" : this.waveColor;
    ctx.fill();
  }

  _lerp(a, b, t) {
    return a + (b - a) * t;
  }
  _lerpInv(a, b, v) {
    return b === a ? 0 : (v - a) / (b - a);
  }
  _lerpInvSat(a, b, v) {
    return Math.max(0, Math.min(1, this._lerpInv(a, b, v)));
  }

  destroy() {
    if (this._useWorker && this.worker) {
      this.worker.postMessage({ type: "destroy" });
      this.worker.terminate();
      this.worker = null;
    }
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this._resizeObserver?.disconnect();
  }
}

let squigglyNP = null; // now-playing bar squiggly
let squigglyOV = null; // overlay bar squiggly

const LYRIC_PANEL_FOCUS_RATIO = 0.2;
const LYRIC_OVERLAY_FOCUS_RATIO = 0.25;

// ── Lyrics scroll-override state ──
// When the user manually scrolls synced lyrics, auto-scroll pauses.
// It resumes automatically on the NEXT active-line change.
let _lyricsUserScrolling = false;
let _lyricsUserScrollTimer = null;
let _ovLyricsUserScrolling = false;
let _ovLyricsUserScrollTimer = null;
const VIRTUAL_ROW_HEIGHT = 58;
// CHANGED v2.7: Was 6 — too small for fast trackpad/mouse scroll.
// 15 rows × 58px = 870px of overscan above + below viewport.
// This means rows are pre-rendered almost a full screen before they
// scroll into view, eliminating the "blank space then rows show" stutter.
const VIRTUAL_ROW_BUFFER_BASE = 10;
let VIRTUAL_ROW_BUFFER = VIRTUAL_ROW_BUFFER_BASE;
let searchDebounceTimer = null;
let scrollEndTimer = null;

// ─── Velocity-Gated Overscan State ────────────────────────────────
const VELOCITY_THRESHOLD = 800; // px/s — above this, double the buffer
let _scrollVelocity = 0;
let _lastScrollTop = 0;
let _lastScrollTime = 0;
let _velocityIdleTimer = null;

// ─── Bitmap Thumbnail Atlas ───────────────────────────────────────
// v1.1.4: Bumped from 96 → 128 for true retina quality on 4K displays.
// The canvas is THUMB_DPR * 42 CSS pixels (84px on DPR-2, 168px on DPR-4).
// A 128px source bitmap gives crisp 1:1 pixel mapping even on 4K retina,
// with enough headroom for the 200px album/artist cards (scaled down).
// v1.1.3: Was 96. v1.0.x: Was 40 (too low quality — user-reported blur).
const thumbnailAtlas = new Map(); // trackId → ImageBitmap (128×128)
const THUMBNAIL_SIZE = 128;
const THUMB_DPR = Math.min(window.devicePixelRatio || 1, 2);
let _atlasBuildQueue = [];
let _atlasBuilding = false;

// ─── ThumbHash: Instant Placeholder System ────────────────────────
// Stores tiny (~100 byte) hashes per track for instant blurred previews.
// Eliminates ALL black cards - every card shows color immediately.
const _thumbHashCache = new Map(); // trackId → data URL of decoded placeholder
const THUMBHASH_PLACEHOLDER_CSS =
  "position:absolute;inset:0;width:100%;height:100%;filter:blur(8px);transform:scale(1.1);opacity:0.6;transition:opacity 0.3s ease;z-index:0;image-rendering:auto;";

// ─── Revolutionary: Dominant Color Cache ─────────────────────────────
// Extracts the dominant color from each track's ThumbHash or cover art.
// Every card gets an instant colored background BEFORE any image loads.
// Zero-cost: colors come from already-decoded ThumbHash data.
const _dominantColorCache = new Map(); // trackId → '#rrggbb'

function _extractDominantColor(rgbaData, w, h) {
  // Average center pixels (most representative of album art)
  let r = 0,
    g = 0,
    b = 0,
    count = 0;
  const cx0 = Math.floor(w * 0.25),
    cx1 = Math.floor(w * 0.75);
  const cy0 = Math.floor(h * 0.25),
    cy1 = Math.floor(h * 0.75);
  for (let y = cy0; y < cy1; y++) {
    for (let x = cx0; x < cx1; x++) {
      const i = (y * w + x) * 4;
      r += rgbaData[i];
      g += rgbaData[i + 1];
      b += rgbaData[i + 2];
      count++;
    }
  }
  if (count === 0) return "#333333";
  r = Math.round(r / count);
  g = Math.round(g / count);
  b = Math.round(b / count);
  // Darken to fit dark theme
  const darken = 0.45;
  r = Math.round(r * darken);
  g = Math.round(g * darken);
  b = Math.round(b * darken);
  return `rgb(${r},${g},${b})`;
}

// Pre-computed fallback gradient colors per art-index (matches .art-0..art-7)
const _artGradientColors = [
  "rgb(90,24,80)", // art-0: purple-red
  "rgb(110,55,18)", // art-1: orange-red
  "rgb(12,70,55)", // art-2: teal-blue
  "rgb(55,24,48)", // art-3: purple-dark
  "rgb(95,50,12)", // art-4: amber-red
  "rgb(18,55,75)", // art-5: ocean
  "rgb(75,30,50)", // art-6: berry
  "rgb(40,60,30)", // art-7: forest
];

function _getDominantColorForTrack(track) {
  // In light mode, always use a neutral light placeholder instead of dark gradient
  // colors — the cover-img-container background is set inline and would otherwise
  // produce a black wait screen that clashes with the light UI.
  if (document.documentElement.getAttribute("data-theme") === "light") {
    return "#e9ebe6";
  }
  if (!track) return "#1a1a1a";
  if (_dominantColorCache.has(track.id))
    return _dominantColorCache.get(track.id);
  return _artGradientColors[track.id % 8] || "#1a1a1a";
}

// ─── Playlist Collage Disk Cache ──────────────────────────────────
// Persists playlist cover collage images across app restarts.
// When a playlist's track list changes, the collage is invalidated and regenerated.
// Uses content-hash (hash of sorted track IDs) for smart invalidation:
// if a new song is added or removed, the hash changes and the collage
// is regenerated on next load.
const _playlistCollageCache = new Map(); // playlistId → dataURL (session hot-cache)
const _playlistHashCache = new Map(); // playlistId → contentHash (session, avoids redundant IDB/disk lookups)
const COLLAGE_IDB_PREFIX = "collage::";
const COLLAGE_LAYOUT_VERSION = 4; // Bumped when collage layout changes (forces cache invalidation)

/** Compute a content hash for a playlist's track list (sorted for order-independence). */
function _computePlaylistContentHash(trackIds) {
  // Simple hash: sort IDs to be order-independent, then join and hash
  const sorted = [...trackIds].sort().join(",");
  let hash = 0;
  for (let i = 0; i < sorted.length; i++) {
    const chr = sorted.charCodeAt(i);
    hash = (hash << 5) - hash + chr;
    hash |= 0;
  }
  return String(hash);
}

async function _getCachedCollage(playlistId, tracks) {
  if (_playlistCollageCache.has(playlistId))
    return _playlistCollageCache.get(playlistId);
  const idbKey = COLLAGE_IDB_PREFIX + playlistId;
  const cached = await _idbGet(idbKey);
  // IDB cache stores {url, hash} — check if content hash still matches
  if (cached) {
    // Check layout version — if the collage was generated with an older layout,
    // force regeneration by invalidating the cache
    if (
      typeof cached === "object" &&
      cached.version !== COLLAGE_LAYOUT_VERSION
    ) {
      _idbSet(idbKey, null);
      // Don't return cached — force regeneration below
    } else {
      const trackIds = (tracks || []).map((t) => t.id);
      const currentHash = _computePlaylistContentHash(trackIds);
      if (typeof cached === "object" && cached.hash !== undefined) {
        if (cached.hash === currentHash) {
          _playlistCollageCache.set(playlistId, cached.url);
          return cached.url;
        }
        // Hash mismatch — playlist changed, invalidate IDB entry
        _idbSet(idbKey, null);
      } else if (typeof cached === "string") {
        // Old format (no hash) — use it but schedule a regeneration with hash
        _playlistCollageCache.set(playlistId, cached);
        return cached;
      }
    }
  }
  // Also try disk cache via IPC (with content hash for smart invalidation)
  try {
    const trackIds = (tracks || []).map((t) => t.id);
    const contentHash = _computePlaylistContentHash(trackIds);
    const res = await window.novaAPI.invoke("playlist:get-collage", {
      playlistId,
      contentHash,
    });
    if (res?.success && res.url) {
      _playlistCollageCache.set(playlistId, res.url);
      _idbSet(idbKey, { url: res.url, hash: contentHash });
      return res.url;
    }
  } catch (_) {}
  return null;
}

async function _saveCollageCache(playlistId, dataURL, tracks) {
  const trackIds = (tracks || []).map((t) => t.id);
  const contentHash = _computePlaylistContentHash(trackIds);
  _playlistCollageCache.set(playlistId, dataURL);
  _idbSet(COLLAGE_IDB_PREFIX + playlistId, {
    url: dataURL,
    hash: contentHash,
    version: COLLAGE_LAYOUT_VERSION,
  });
  // Also persist to disk for cross-session durability (IDB can be cleared by browser)
  try {
    await window.novaAPI.invoke("playlist:save-collage", {
      playlistId,
      dataURL,
      contentHash,
    });
  } catch (_) {}
}

function _invalidateCollageCache(playlistId) {
  _playlistCollageCache.delete(playlistId);
  _playlistHashCache.delete(playlistId); // Also clear session hash so next check triggers regeneration
  _idbSet(COLLAGE_IDB_PREFIX + playlistId, null);
  // Also delete disk cache
  try {
    window.novaAPI.invoke("playlist:invalidate-collage", playlistId);
  } catch (_) {}
}

async function _preloadPlaylistCovers() {
  try {
    const playlists = state.playlists || [];
    if (playlists.length === 0) return;

    const libById = new Map(state.tracks.map((t) => [t.id, t]));
    for (const playlist of playlists) {
      const tracks = (playlist.tracks || [])
        .map((id) => libById.get(id))
        .filter(Boolean);

      if (tracks.length >= 5) {
        // Warm the in-memory hash cache for this session
        const currentHash = _computePlaylistContentHash(
          tracks.map((t) => t.id),
        );
        _playlistHashCache.set(playlist.id, currentHash);

        // AVOID DB/FILE OPS DURING STARTUP:
        // We do NOT call _getCachedCollage here anymore. It will be called lazily
        // when the Playlists tab is opened.
        // We still preload the raw track cover arts into the browser cache so that
        // live-rendering (used for < 5 songs, or during cache miss) renders instantly.
        const artTracks = tracks.filter((t) => _resolveCoverArtSrcWithReuse(t));
        for (let i = 0; i < Math.min(4, artTracks.length); i++) {
          const src = _resolveCoverArtSrcWithReuse(artTracks[i]);
          if (src && !_coverArtPreloader.isLoaded(src)) {
            _coverArtPreloader.enqueue([src]);
          }
        }
      }
    }
  } catch (err) {
    console.error("Failed to preload playlist covers:", err);
  }
}

/**
 * Resolve any coverArt value to a displayable image src.
 * Handles file paths, data: URIs, nova-media:// URLs, and _hasCoverArt tracks.
 *
 * Priority chain:
 * 1. track.coverArt (file path, data: URI, or nova-media:// URL) → display URL
 * 2. track._hasCoverArt flag → nova-media://art/{trackId}
 * 3. track._thumb (48px thumbnail URL) → display URL
 * 4. Empty string (triggers art-placeholder in caller)
 */
function _resolveCoverArtSrc(track) {
  if (!track) return "";
  if (track.coverArt) {
    return _getCoverArtDisplayUrl(track.coverArt);
  }
  if (track._hasCoverArt) {
    return `nova-media://art/${encodeURIComponent(track.id)}${track._coverVer ? `?v=${track._coverVer}` : ""}`;
  }
  if (track._thumb) {
    // _thumb can be a nova-media:// protocol URL or a data: URI
    if (
      track._thumb.startsWith("nova-media://") ||
      track._thumb.startsWith("data:")
    ) {
      return track._thumb;
    }
    return _getCoverArtDisplayUrl(track._thumb);
  }
  return "";
}

// ─── Revolutionary: Aggressive Cover Art Preloader ────────────────────
// Uses requestIdleCallback to preload ALL cover art URLs in background.
// By the time the user scrolls, images are already in browser cache.
// Dual-layer defense: preloader fills cache + fallback chain prevents black cards.
const _coverArtPreloader = {
  _queue: [],
  _loaded: new Set(),
  _failed: new Set(),
  _active: false,

  enqueue(urls) {
    const newUrls = urls.filter(
      (u) =>
        u &&
        !this._loaded.has(u) &&
        !this._failed.has(u) &&
        !this._queue.includes(u),
    );
    if (newUrls.length === 0) return;
    this._queue.push(...newUrls);
    if (!this._active) this._start();
  },

  _start() {
    this._active = true;
    const processBatch = (deadline) => {
      while (this._queue.length > 0 && deadline.timeRemaining() > 3) {
        const url = this._queue.shift();
        this._preloadSingle(url);
      }
      if (this._queue.length > 0) {
        requestIdleCallback(processBatch, { timeout: 800 });
      } else {
        this._active = false;
      }
    };
    requestIdleCallback(processBatch, { timeout: 200 });
  },

  _preloadSingle(url) {
    if (this._loaded.has(url) || this._failed.has(url)) return;
    const img = new Image();
    img.onload = () => this._loaded.add(url);
    img.onerror = () => this._failed.add(url);
    img.src = url;
  },

  isLoaded(url) {
    return this._loaded.has(url);
  },
};

function preloadAllCoverArt() {
  const urls = [];
  for (const t of state.tracks) {
    // Preload tracks with file-path coverArt (protocol URL)
    if (t.coverArt && !t.coverArt.startsWith("data:")) {
      const displayUrl = _getCoverArtDisplayUrl(t.coverArt);
      if (!urls.includes(displayUrl)) urls.push(displayUrl);
    }
    // Preload tracks with _hasCoverArt flag (base64 stripped, served via nova-media://art/)
    if (!t.coverArt && t._hasCoverArt) {
      const artUrl = `nova-media://art/${encodeURIComponent(t.id)}`;
      if (!urls.includes(artUrl)) urls.push(artUrl);
    }
    // Also preload tracks with thumb URLs (from IDB or IPC)
    if (t._thumb && t._thumb.startsWith("nova-media://")) {
      if (!urls.includes(t._thumb)) urls.push(t._thumb);
    }
  }
  _coverArtPreloader.enqueue(urls);
}

const virtualList = {
  items: [],
  mode: "library",
  raf: 0,
  lastStart: -1,
  lastEnd: -1,
  scrollHandler: null,
  slotPool: [], // all created slot DOM elements
  poolSize: 0, // high-water mark of pool usage
  activeSlots: new Map(), // trackId → slot (currently visible)
  freeSlots: [], // slots not currently assigned to a track
  _lastActiveTrackId: null,
};

// ─── Predictive Prefetch on Hover ─────────────────────────────────
// Warms cover art + lyrics for a track when the pointer enters its row.
const _coverArtWarmCache = new Map(); // trackId → HTMLImageElement (pre-decoded)
let _hoverPrefetchTrackId = null;
let _hoverAudioPreloadId = null; // guard: don't double-preload same track
let _nextTrackPreloadId = null; // guard for 80%-progress next-track preload

// ── Hover audio warm-up (separate element — never touches AudioEngine.audio) ──
// Pumps the nova-media:// URL into a hidden <audio> element so the OS disk
// cache and Chromium's media buffer are warm before the user clicks.
// AudioEngine.audio is NOT touched, so the currently playing track is safe.
const _warmAudioEl = new Audio();
_warmAudioEl.preload = "auto";
_warmAudioEl.volume = 0;
function _warmAudio(track) {
  if (!track || !track.filePath) return;
  if (_hoverAudioPreloadId === track.id) return;
  // Only warm when AudioEngine is initialised (protocol handler is registered)
  if (!audioEngine._isInitialized) return;
  _hoverAudioPreloadId = track.id;
  const url = audioEngine._toMediaURL(track.filePath);
  if (_warmAudioEl.src === url) return; // already loaded
  _warmAudioEl.src = url;
  _warmAudioEl.load();
}

function warmCoverArt(track) {
  if (!track) return;
  if (!track.coverArt && !track._hasCoverArt) return;
  if (_coverArtWarmCache.has(track.id)) return;
  const img = new Image();
  img.src = track.coverArt
    ? _getCoverArtDisplayUrl(track.coverArt)
    : `nova-media://art/${encodeURIComponent(track.id)}`;
  img.decoding = "async";
  _coverArtWarmCache.set(track.id, img);
  // Evict oldest entries if cache grows too large
  if (_coverArtWarmCache.size > 200) {
    const firstKey = _coverArtWarmCache.keys().next().value;
    _coverArtWarmCache.delete(firstKey);
  }
}

function scrollToCurrentTrack() {
  if (!state.currentTrack) return;
  if (
    state.activeNavSection !== "library" &&
    state.activeNavSection !== "queue"
  )
    return;
  const idx = virtualList.items.findIndex(
    (t) => t.id === state.currentTrack.id,
  );
  if (idx < 0) return;
  const area = $("track-area");
  if (!area) return;
  const pitch = _measuredRowPitch();
  const targetScrollTop = idx * pitch;
  const areaHeight = area.clientHeight;
  const currentScroll = area.scrollTop;
  if (
    targetScrollTop < currentScroll ||
    targetScrollTop + pitch > currentScroll + areaHeight
  ) {
    area.scrollTo({
      top: Math.max(0, targetScrollTop - areaHeight / 2),
      behavior: "smooth",
    });
  }
}
// ─── Scroll-to-playing pill ────────────────────────────────────────
// Real row pitch (CSS changes row height per breakpoint), measured from rendered slots
function _measuredRowPitch() {
  const tops = [];
  for (const slot of virtualList.activeSlots.values()) {
    if (slot && slot.isConnected) tops.push(slot.offsetTop);
  }
  tops.sort((a, b) => a - b);
  let pitch = 0;
  for (let i = 1; i < tops.length; i++) {
    const d = tops[i] - tops[i - 1];
    if (d > 0 && (!pitch || d < pitch)) pitch = d;
  }
  if (pitch) return pitch;
  const first = virtualList.activeSlots.values().next().value;
  return (first && first.offsetHeight) || VIRTUAL_ROW_HEIGHT;
}

// In view = the playing row's rendered box overlaps the scroll area by >= half its height
function _isCurrentRowInView(area, idx) {
  const slot = virtualList.activeSlots.get(state.currentTrack.id);
  if (slot && slot.isConnected) {
    const r = slot.getBoundingClientRect();
    const a = area.getBoundingClientRect();
    const overlap = Math.min(r.bottom, a.bottom) - Math.max(r.top, a.top);
    return r.height > 0 && overlap >= r.height * 0.5;
  }
  // Row not rendered (virtualised away) → definitely out of view, unless pitch math says otherwise
  const pitch = _measuredRowPitch();
  const top = idx * pitch;
  return (
    top + pitch * 0.5 >= area.scrollTop &&
    top + pitch * 0.5 <= area.scrollTop + area.clientHeight
  );
}
let _pillRaf = 0;
const _pillIdxCache = { items: null, len: -1, id: null, idx: -1 };
function _updateScrollPill() {
  const pill = document.getElementById("scroll-to-track-pill");
  if (!pill) return;
  if (
    !state.currentTrack ||
    (state.activeNavSection !== "library" && state.activeNavSection !== "queue")
  ) {
    pill.classList.add("hidden");
    return;
  }
  const _c = _pillIdxCache;
  if (
    _c.items !== virtualList.items ||
    _c.len !== virtualList.items.length ||
    _c.id !== state.currentTrack.id
  ) {
    _c.items = virtualList.items;
    _c.len = virtualList.items.length;
    _c.id = state.currentTrack.id;
    _c.idx = virtualList.items.findIndex((t) => t.id === state.currentTrack.id);
  }
  const idx = _c.idx;
  if (idx < 0) {
    pill.classList.add("hidden");
    return;
  }
  const area = $("track-area");
  if (!area) {
    pill.classList.add("hidden");
    return;
  }
  const inView = _isCurrentRowInView(area, idx);
  if (inView) {
    pill.classList.add("hidden");
  } else if (
    pill._key === state.currentTrack.id + ":" + state.isPlaying &&
    !pill.classList.contains("hidden")
  ) {
    return; // already up to date — nothing to rewrite while scrolling
  } else {
    pill._key = state.currentTrack.id + ":" + state.isPlaying;
    // Update art
    const pillArt = document.getElementById("scroll-pill-art");
    const pillTitle = document.getElementById("scroll-pill-title");
    const pillArtist = document.getElementById("scroll-pill-artist");
    if (pillArt) {
      // Ensure pill-eq is always present
      let pillEq = pillArt.querySelector(".pill-eq");
      if (!pillEq) {
        pillEq = document.createElement("div");
        pillEq.className = "pill-eq";
        pillEq.innerHTML =
          "<span></span><span></span><span></span><span></span>";
        pillArt.appendChild(pillEq);
      }
      // Update art without destroying pill-eq
      let artEl = pillArt.querySelector("img, .art-placeholder");
      const hasArt =
        state.currentTrack.coverArt || state.currentTrack._hasCoverArt;
      if (hasArt) {
        if (!artEl || artEl.tagName !== "IMG") {
          artEl = document.createElement("img");
          artEl.alt = "";
          artEl.style.cssText =
            "width:100%;height:100%;object-fit:cover;display:block;position:absolute;inset:0;";
          pillArt.insertBefore(artEl, pillEq);
          pillArt
            .querySelectorAll(".art-placeholder")
            .forEach((e) => e.remove());
        }
        artEl.src = state.currentTrack.coverArt
          ? _getCoverArtDisplayUrl(state.currentTrack.coverArt)
          : `nova-media://art/${encodeURIComponent(state.currentTrack.id)}`;
      } else {
        if (!artEl || artEl.tagName === "IMG") {
          artEl = document.createElement("div");
          const artIdx = state.currentTrack.id % 8;
          artEl.className = `art-placeholder art-${artIdx}`;
          artEl.style.cssText =
            "width:100%;height:100%;font-size:14px;position:absolute;inset:0;";
          artEl.innerHTML = "&#127925;";
          pillArt.insertBefore(artEl, pillEq);
          pillArt.querySelectorAll("img").forEach((e) => e.remove());
        }
      }
      pillArt.classList.toggle("playing", state.isPlaying);
    }
    if (pillTitle)
      pillTitle.textContent = state.currentTrack.title || "Now Playing";
    if (pillArtist) pillArtist.textContent = state.currentTrack.artist || "";
    pill.classList.remove("hidden");
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const pill = document.getElementById("scroll-to-track-pill");
  if (pill) {
    pill.addEventListener("click", () => {
      scrollToCurrentTrack();
      setTimeout(_updateScrollPill, 400);
    });
  }
  const area = $("track-area");
  if (area) {
    area.addEventListener(
      "scroll",
      () => {
        if (_pillRaf) return;
        _pillRaf = requestAnimationFrame(() => {
          _pillRaf = 0;
          if (
            state.activeNavSection === "library" ||
            state.activeNavSection === "queue"
          )
            _updateScrollPill();
        });
      },
      { passive: true },
    );
  }
  // On resize: if panel is open and we cross the float breakpoint, re-apply correct mode
  window.addEventListener("resize", () => {
    const lyricsPanel = $("lyrics-panel");
    if (!lyricsPanel || lyricsPanel.classList.contains("closed")) return;
    if (_isLyricsFloatMode()) {
      lyricsPanel.classList.add("floating", "float-open");
      document.querySelector(".content")?.classList.remove("lyrics-open");
    } else {
      lyricsPanel.classList.remove("floating", "float-open");
      document.querySelector(".content")?.classList.add("lyrics-open");
    }
    // Re-apply nav mode so floating card shows/hides correctly on resize
    _applyNavMode(state.settings.navMode || "hover");

    // If the panel was previously dragged, it carries inline left/top px
    // values that don't track the viewport — reclamp so it can't end up
    // partially or fully off-screen after a resize.
    if (lyricsPanel.style.left || lyricsPanel.style.top) {
      const pw = lyricsPanel.offsetWidth,
        ph = lyricsPanel.offsetHeight;
      const curLeft = parseFloat(lyricsPanel.style.left) || 0;
      const curTop = parseFloat(lyricsPanel.style.top) || 0;
      const maxLeft = Math.max(0, window.innerWidth - pw);
      const maxTop = Math.max(0, window.innerHeight - ph);
      lyricsPanel.style.left = Math.min(Math.max(0, curLeft), maxLeft) + "px";
      lyricsPanel.style.top = Math.min(Math.max(0, curTop), maxTop) + "px";
    }
  });

  // Draggable floating lyrics panel — custom grip, lift effect, edge snapping
  (function _wireLyricsDrag() {
    const panel = $("lyrics-panel");
    const header = panel?.querySelector(".lyrics-header");
    if (!panel || !header) return;
    const grip = document.createElement("div");
    grip.className = "lyrics-grip";
    header.prepend(grip);
    const M = 12; // viewport margin
    const SNAP = 28; // edge snap distance
    let drag = null;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    header.addEventListener("pointerdown", (e) => {
      if (!panel.classList.contains("floating") || e.button > 0) return;
      if (e.target.closest(".lyrics-action-btn")) return;
      const r = panel.getBoundingClientRect();
      drag = {
        ox: e.clientX - r.left,
        oy: e.clientY - r.top,
        raf: 0,
        x: r.left,
        y: r.top,
      };
      panel.style.bottom = "auto";
      panel.style.right = "auto";
      panel.style.left = r.left + "px";
      panel.style.top = r.top + "px";
      panel.style.transition = "transform 0.18s ease, box-shadow 0.18s ease";
      panel.classList.add("dragging");
      document.body.classList.add("lyrics-dragging");
      header.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    header.addEventListener("pointermove", (e) => {
      if (!drag) return;
      drag.x = clamp(
        e.clientX - drag.ox,
        M,
        innerWidth - panel.offsetWidth - M,
      );
      drag.y = clamp(
        e.clientY - drag.oy,
        M,
        innerHeight - panel.offsetHeight - M,
      );
      if (!drag.raf)
        drag.raf = requestAnimationFrame(() => {
          if (!drag) return;
          drag.raf = 0;
          panel.style.left = drag.x + "px";
          panel.style.top = drag.y + "px";
        });
    });
    const end = () => {
      if (!drag) return;
      cancelAnimationFrame(drag.raf);
      let { x, y } = drag;
      const maxX = innerWidth - panel.offsetWidth - M;
      const maxY = innerHeight - panel.offsetHeight - M;
      if (x - M < SNAP) x = M;
      else if (maxX - x < SNAP) x = maxX;
      if (y - M < SNAP) y = M;
      else if (maxY - y < SNAP) y = maxY;
      drag = null;
      panel.classList.remove("dragging");
      document.body.classList.remove("lyrics-dragging");
      panel.style.transition =
        "left 0.28s cubic-bezier(0.2, 0.9, 0.3, 1.1), top 0.28s cubic-bezier(0.2, 0.9, 0.3, 1.1), transform 0.18s ease, box-shadow 0.18s ease";
      panel.style.left = x + "px";
      panel.style.top = y + "px";
      setTimeout(() => {
        if (!drag) panel.style.transition = "";
      }, 320);
    };
    header.addEventListener("pointerup", end);
    header.addEventListener("pointercancel", end);
  })();
});

const sectionCache = {
  tracksVersion: 0,
  albums: null,
  artists: null,
};

// ─── Scroll Position Memory ──────────────────────────────────────
// Saves scroll position before navigating to a detail view (album/artist/playlist)
// and restores it when the user clicks "Back". Without this, the grid starts
// from the top every time, which is jarring for users with large libraries.
//
// KEY TECHNIQUE (from web research / SPA best practices):
// The container is hidden with visibility:hidden BEFORE DOM changes,
// then scrollTop is set SYNCHRONOUSLY after content is written,
// then revealed after the next paint. This guarantees the user
// NEVER sees scrollTop=0 → jump to saved position.
const _sectionScrollPos = new Map(); // section → { scrollTop, anchorKey, anchorOffset }
let _scrollRestoreSection = null; // set before renderFn if we need to restore

/**
 * Prepare for a scroll-restore render: hides the scroll container
 * so the user won't see any flash during the transition.
 * Must be called BEFORE renderSectionSurface().
 */
function _beginScrollRestore(section) {
  _scrollRestoreSection = section;
  const area = $("track-area");
  if (area) area.style.visibility = "hidden";
}

/**
 * Finish scroll restoration: set scrollTop, then reveal after paint.
 * Must be called AFTER cards are in the DOM.
 */
function _finishScrollRestore() {
  const section = _scrollRestoreSection;
  _scrollRestoreSection = null;
  if (!section) return;

  const saved = _sectionScrollPos.get(section);
  const area = $("track-area");
  if (!area) return;

  const restored = _tryScrollToSaved(area, saved);

  // Reveal after the browser has committed the scroll position
  if (restored) {
    requestAnimationFrame(() => {
      area.style.visibility = "";
    });
  } else {
    // Content not tall enough yet (large library, chunked rendering).
    // Keep hidden and retry until we succeed or give up.
    _retryScrollRestore(area, saved, 30);
  }
}

/**
 * Attempt to set scrollTop from saved data (anchor-based or pixel-based).
 * Returns true if scroll was successfully set.
 */
function _tryScrollToSaved(area, saved) {
  if (!saved || saved.scrollTop <= 0) {
    area.scrollTop = 0;
    return true;
  }
  // Anchor-based restore (most reliable after DOM rebuilds)
  if (saved.anchorKey) {
    const cards = area.querySelectorAll("[data-card-key]");
    for (const card of cards) {
      if (card.dataset.cardKey === saved.anchorKey) {
        const cardRect = card.getBoundingClientRect();
        const areaRect = area.getBoundingClientRect();
        const offset = cardRect.top - areaRect.top;
        area.scrollTop = area.scrollTop + offset - (saved.anchorOffset || 0);
        return true;
      }
    }
  }
  // Pixel-based fallback
  if (area.scrollHeight >= saved.scrollTop) {
    area.scrollTop = saved.scrollTop;
    return true;
  }
  return false;
}

/**
 * Retry scroll restoration with exponential backoff.
 * Keeps the container hidden until the scroll is set correctly,
 * or gives up after ~1.5s to avoid leaving the page blank.
 */
function _retryScrollRestore(area, saved, delay) {
  setTimeout(() => {
    if (_tryScrollToSaved(area, saved)) {
      requestAnimationFrame(() => {
        area.style.visibility = "";
      });
    } else if (delay < 500) {
      _retryScrollRestore(area, saved, Math.min(delay * 1.5, 500));
    } else {
      // Give up — reveal anyway at whatever position we're at
      area.style.visibility = "";
    }
  }, delay);
}

/**
 * Save scroll position for a section before navigating away.
 * Captures both pixel offset and the nearest card key for robust restoration.
 * @param {string} section - "albums" | "artists" | "playlists"
 */
function _saveSectionScroll(section) {
  const area = $("track-area");
  if (!area) return;
  const scrollTop = area.scrollTop;

  // Find the card closest to the top of the viewport for anchor-based restore
  let anchorKey = null;
  let anchorOffset = 0;
  const areaRect = area.getBoundingClientRect();
  const cards = area.querySelectorAll("[data-card-key]");
  for (const card of cards) {
    const rect = card.getBoundingClientRect();
    if (rect.top >= areaRect.top - 10) {
      anchorKey = card.dataset.cardKey;
      anchorOffset = Math.round(rect.top - areaRect.top);
      break;
    }
  }

  _sectionScrollPos.set(section, { scrollTop, anchorKey, anchorOffset });
}

// ─── Offscreen Panel System ───────────────────────────────────────
// One permanent <div> per non-virtual section lives in #section-panels.
// Navigation = display toggle only — zero DOM work after first visit.
// Virtual sections (library, queue) still use #track-list as before.
const _PANEL_SECTIONS = [
  "discovery",
  "home",
  "albums",
  "artists",
  "playlists",
  "settings",
  "equalizer",
  "help",
];
const _panelDirty = {}; // section → true means needs re-render
_PANEL_SECTIONS.forEach((s) => {
  _panelDirty[s] = true;
});

let _activePanelTarget = null; // set before calling renderX so renderSectionSurface/getSectionSurface know which panel to write into

function _getPanel(section) {
  const host = document.getElementById("section-panels");
  if (!host) return null;
  let panel = host.querySelector(`[data-panel="${section}"]`);
  if (!panel) {
    panel = document.createElement("div");
    panel.dataset.panel = section;
    panel.style.display = "none";
    panel.style.width = "100%";
    panel.style.height = "100%";
    host.appendChild(panel);
  }
  return panel;
}

function _showPanel(section) {
  // Hide all panels
  const host = document.getElementById("section-panels");
  if (host) {
    host.querySelectorAll("[data-panel]").forEach((p) => {
      p.style.display = "none";
    });
  }
  // Also hide #track-list (used by virtual sections)
  const tl = $("track-list");
  if (tl) tl.style.display = "none";
  const headers = $("col-headers");
  if (headers) headers.style.display = "none";

  const area = $("track-area");
  if (area && virtualList.scrollHandler) {
    area.removeEventListener("scroll", virtualList.scrollHandler, {
      passive: true,
    });
    virtualList.scrollHandler = null;
  }
  if (area) area.onscroll = null;
  if (virtualList.raf) {
    cancelAnimationFrame(virtualList.raf);
    virtualList.raf = 0;
  }

  const panel = _getPanel(section);
  if (panel) panel.style.display = "";
  return panel;
}

function _showVirtual() {
  // Hide all section panels, show #track-list
  const host = document.getElementById("section-panels");
  if (host)
    host.querySelectorAll("[data-panel]").forEach((p) => {
      p.style.display = "none";
    });
  const tl = $("track-list");
  if (tl) tl.style.display = "";
}

function invalidateRendered(section) {
  if (section) {
    _panelDirty[section] = true;
  } else {
    _PANEL_SECTIONS.forEach((s) => {
      _panelDirty[s] = true;
    });
  }
}

function _showCached(section, renderFn) {
  const panel = _showPanel(section);
  if (_panelDirty[section] || section === "albums" || section === "artists") {
    _activePanelTarget = panel;
    renderFn();
    _activePanelTarget = null;
    _panelDirty[section] = false;
    // Capture subtitle for this panel
    if (panel) panel.dataset.subtitle = $("content-subtitle").textContent || "";
  } else {
    $("content-subtitle").textContent = panel
      ? panel.dataset.subtitle || ""
      : "";
  }
}
let smoothProgressRaf = 0;
let smoothProgressBaseTime = 0;
let smoothProgressBasePerf = 0;
let smoothProgressDuration = 0;
let isSeeking = false;

// Re-render an already-visible panel (e.g. after a settings change).
// Only re-renders if the panel is currently visible.
function _reRenderPanel(section, renderFn) {
  const panel = _getPanel(section);
  if (!panel) {
    renderFn();
    return;
  }
  _panelDirty[section] = true;
  const _area = $("track-area");
  const _prevScroll = _area ? _area.scrollTop : 0;
  _activePanelTarget = panel;
  renderFn();
  _activePanelTarget = null;
  _panelDirty[section] = false;
  if (_area && _prevScroll) {
    _area.scrollTop = _prevScroll;
    requestAnimationFrame(() => {
      _area.scrollTop = _prevScroll;
    });
  }
  if (panel) panel.dataset.subtitle = $("content-subtitle").textContent || "";
}
// 8×8 canvas sample — ~64 pixel reads, runs once per track, cached by trackId.
const _artColorCache = new Map(); // trackId → css color string
const _artColorCallbacks = new Map(); // trackId → [pending callbacks]

// node-vibrant: Android Palette API port — gives DarkVibrant (saturated + dark).
// nodeIntegration=true so we can require() and pass file paths directly.
// For data: URIs we decode to a Buffer first (node-vibrant accepts Buffer in Node mode).
const _Vibrant = (() => {
  try {
    return require("node-vibrant/node").Vibrant;
  } catch (e) {
    return null;
  }
})();

function _sampleArtColor(trackId, src, cb) {
  if (_artColorCache.has(trackId)) {
    cb(_artColorCache.get(trackId));
    return;
  }
  if (_artColorCallbacks.has(trackId)) {
    _artColorCallbacks.get(trackId).push(cb);
    return;
  }
  _artColorCallbacks.set(trackId, [cb]);
  const _resolve = (color) => {
    _artColorCache.set(trackId, color);
    if (_artColorCache.size > 300)
      _artColorCache.delete(_artColorCache.keys().next().value);
    (_artColorCallbacks.get(trackId) || []).forEach((fn) => fn(color));
    _artColorCallbacks.delete(trackId);
  };

  if (!_Vibrant) {
    _resolve("rgb(18,18,18)");
    return;
  }

  let source;
  try {
    if (src.startsWith("nova-media://")) {
      // Custom protocol URL — load via Image element, then extract via canvas
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.src = src;
      img.onload = () => {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          const dataURL = canvas.toDataURL("image/jpeg", 0.5);
          const commaIdx = dataURL.indexOf(",");
          const buffer = Buffer.from(dataURL.slice(commaIdx + 1), "base64");
          _Vibrant
            .from(buffer)
            .quality(1)
            .getPalette()
            .then((palette) => {
              const swatch =
                palette.DarkVibrant ||
                palette.DarkMuted ||
                palette.Vibrant ||
                palette.Muted;
              if (!swatch) {
                _resolve("rgb(18,18,18)");
                return;
              }
              let [r, g, b] = swatch.rgb;
              const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
              if (lum > 0.4) {
                const d = 0.3 / lum;
                r = Math.round(r * d);
                g = Math.round(g * d);
                b = Math.round(b * d);
              }
              _resolve(`rgb(${r},${g},${b})`);
            })
            .catch(() => _resolve("rgb(18,18,18)"));
        } catch (_) {
          _resolve("rgb(18,18,18)");
        }
      };
      img.onerror = () => _resolve("rgb(18,18,18)");
      return; // async path — _resolve called in callbacks above
    }
    if (src.startsWith("data:")) {
      // data: URI → strip header, decode base64 to Buffer
      const comma = src.indexOf(",");
      source = Buffer.from(src.slice(comma + 1), "base64");
    } else {
      // file:// or plain path → strip scheme, decode URI encoding
      source = decodeURIComponent(
        src.startsWith("file:///")
          ? src.slice(8)
          : src.replace(/^file:\/\//, ""),
      );
    }
  } catch (e) {
    _resolve("rgb(18,18,18)");
    return;
  }

  const isLight = document.documentElement.dataset.theme === "light";

  _Vibrant
    .from(source)
    .quality(1) // quality=1: no downsampling, most accurate
    .getPalette()
    .then((palette) => {
      if (isLight) {
        const swatch =
          palette.LightVibrant ||
          palette.LightMuted ||
          palette.Vibrant ||
          palette.Muted;
        if (!swatch) {
          _resolve("rgb(245,246,243)");
          return;
        }
        const [r, g, b] = swatch.rgb;
        _resolve(`rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`);
      } else {
        // Priority: DarkVibrant > DarkMuted > Vibrant darkened > fallback
        const swatch =
          palette.DarkVibrant ||
          palette.DarkMuted ||
          palette.Vibrant ||
          palette.Muted;
        if (!swatch) {
          _resolve("rgb(18,18,18)");
          return;
        }
        let [r, g, b] = swatch.rgb;
        // If we landed on Vibrant/Muted (not already dark), force luminance dark
        if (!palette.DarkVibrant && !palette.DarkMuted) {
          // Convert to HSL, clamp L to 0.15
          r /= 255;
          g /= 255;
          b /= 255;
          const max = Math.max(r, g, b),
            min = Math.min(r, g, b);
          const l = (max + min) / 2;
          const delta = max - min;
          const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));
          let h = 0;
          if (delta > 0) {
            if (max === r) h = ((g - b) / delta + 6) % 6;
            else if (max === g) h = (b - r) / delta + 2;
            else h = (r - g) / delta + 4;
            h *= 60;
          }
          _resolve(`hsl(${Math.round(h)},${Math.round(s * 100)}%,15%)`);
        } else {
          _resolve(`rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`);
        }
      }
    })
    .catch(() => _resolve(isLight ? "rgb(245,246,243)" : "rgb(18,18,18)"));
}

function _setNpBg(track) {
  const el = $("np-overlay-bg");
  if (!el) return;
  const isLight = document.documentElement.dataset.theme === "light";
  if (track.coverArt || track._hasCoverArt) {
    const artSrc = track.coverArt
      ? _getCoverArtDisplayUrl(track.coverArt)
      : `nova-media://art/${encodeURIComponent(track.id)}`;
    _sampleArtColor(track.id, artSrc, (color) => {
      el.style.background = color;
      if (state.dynamicAccentColor) {
        _sampleArtColorVibrant(track.id, artSrc, (accent) => {
          _applyAccentColor(accent);
        });
      }
    });
  } else {
    el.style.background = isLight ? "rgb(245,246,243)" : "rgb(18,18,18)";
    if (state.dynamicAccentColor) _applyAccentColor("#1ed760");
  }
}

const _artVibrantCache = new Map();
function _sampleArtColorVibrant(trackId, src, cb) {
  if (_artVibrantCache.has(trackId)) {
    cb(_artVibrantCache.get(trackId));
    return;
  }
  if (!_Vibrant) {
    cb("#1ed760");
    return;
  }
  let source;
  try {
    if (src.startsWith("nova-media://")) {
      // Custom protocol URL — load via Image element, then extract via canvas
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.src = src;
      img.onload = () => {
        try {
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          const dataURL = canvas.toDataURL("image/jpeg", 0.5);
          const commaIdx = dataURL.indexOf(",");
          const buffer = Buffer.from(dataURL.slice(commaIdx + 1), "base64");
          _Vibrant
            .from(buffer)
            .quality(1)
            .getPalette()
            .then((palette) => {
              const swatch =
                palette.Vibrant ||
                palette.LightVibrant ||
                palette.Muted ||
                palette.DarkVibrant;
              if (!swatch) {
                cb("#1ed760");
                return;
              }
              const [r, g, b] = swatch.rgb;
              const hex =
                "#" +
                [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");
              _artVibrantCache.set(trackId, hex);
              cb(hex);
            })
            .catch(() => cb("#1ed760"));
        } catch (_) {
          cb("#1ed760");
        }
      };
      img.onerror = () => cb("#1ed760");
      return;
    }
    if (src.startsWith("data:")) {
      const comma = src.indexOf(",");
      source = Buffer.from(src.slice(comma + 1), "base64");
    } else {
      source = decodeURIComponent(
        src.startsWith("file:///")
          ? src.slice(8)
          : src.replace(/^file:\/\//, ""),
      );
    }
  } catch {
    cb("#1ed760");
    return;
  }
  _Vibrant
    .from(source)
    .quality(1)
    .getPalette()
    .then((palette) => {
      const swatch =
        palette.Vibrant ||
        palette.LightVibrant ||
        palette.Muted ||
        palette.DarkVibrant;
      if (!swatch) {
        cb("#1ed760");
        return;
      }
      const [r, g, b] = swatch.rgb;
      const hex =
        "#" +
        [r, g, b]
          .map((v) => Math.round(v).toString(16).padStart(2, "0"))
          .join("");
      if (_artVibrantCache.size > 200)
        _artVibrantCache.delete(_artVibrantCache.keys().next().value);
      _artVibrantCache.set(trackId, hex);
      cb(hex);
    })
    .catch(() => cb("#1ed760"));
}

// ─── Helpers ──────────────────────────────────────────────────────
function $(id) {
  return document.getElementById(id);
}
function $$(sel) {
  return document.querySelectorAll(sel);
}

// Tooltip system: uses the original CSS [data-tooltip] pseudo-element system.
// (JS tooltip removed — it conflicted with the CSS ::before/::after tooltips,
//  causing duplicate tooltips on the same element.)
function formatTime(sec) {
  if (!sec || !isFinite(sec)) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}
function calcTotalDuration(tracks) {
  let s = 0;
  tracks.forEach((t) => {
    s += t.duration || 0;
  });
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h >= 1) return `${h}h ${m}m`;
  return `${m}m`;
}
function getArtIndex(track) {
  if (!track) return 0;
  let hash = 0;
  const str = (track.title || "") + (track.artist || "") + (track.album || "");
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  return Math.abs(hash) % 5;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Advanced parser that extracts artist and cleaned title from a track title
 * when the stored metadata artist is "Unknown Artist".
 *
 * Handles:
 *  1. Repeated artist block (e.g. "Joé DwèT Filé & Burna Boy Joé DwèT Filé & Burna Boy 4 Kampe II (Official)")
 *  2. Dash separator ("Artist - Song Title")
 *  3. Feature syntax ("Artist ft. Artist2 Song")
 *  4. Ampersand / Cross syntax ("Artist & Artist2 Song")
 */
function _parseUnknownArtistTitle(title) {
  if (!title || typeof title !== "string") return null;
  const raw = title.trim();
  if (!raw || raw.toLowerCase() === "unknown") return null;

  // Clean trailing noise like (Official Video), (Lyrics), [HD], etc.
  const cleanNoise = (s) =>
    s
      .replace(
        /\s*[\(\[\{]\s*(official|audio|video|lyrics|hd|4k|remaster|remix|mv|visualizer|clip|music video|full song|unreleased)[^\)\]\}]*[\)\]\}]/gi,
        "",
      )
      .replace(/\s+/g, " ")
      .trim();

  const working = cleanNoise(raw);

  // ── Case A: Repeated Prefix Detection ─────────────────────────────────
  // YouTube rips often repeat the artist block twice: "A & B A & B Song Title"
  const words = working.split(/\s+/);
  if (words.length >= 4) {
    const maxLen = Math.floor(words.length / 2);
    for (let len = 2; len <= maxLen; len++) {
      const group1 = words.slice(0, len).join(" ");
      const group2 = words.slice(len, len * 2).join(" ");
      if (group1.toLowerCase() === group2.toLowerCase() && group1.length >= 3) {
        const remaining = words
          .slice(len * 2)
          .join(" ")
          .trim();
        return {
          artist: group1,
          title: remaining || working,
        };
      }
    }
  }

  // ── Case B: "Artist - Title" (space-dash-space) ────────────────────────
  const dashMatch = working.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch) {
    const candidateArtist = cleanNoise(dashMatch[1]).trim();
    const candidateTitle = cleanNoise(dashMatch[2]).trim();
    if (candidateArtist && candidateTitle && candidateArtist.length <= 60) {
      return {
        artist: candidateArtist,
        title: candidateTitle,
      };
    }
  }

  // ── Case C: "Artist ft./feat. Artist2 Song" ───────────────────────────
  const ftMatch = working.match(
    /^(.+?)\s+(?:ft\.?|feat\.?|featuring)\s+(.+?)(?:\s+[-–—]|\s+|$)/i,
  );
  if (ftMatch) {
    const a1 = cleanNoise(ftMatch[1]);
    const a2 = cleanNoise(ftMatch[2]);
    if (a1 && a2 && a1.length <= 50 && a2.length <= 50) {
      const remaining = working.slice(ftMatch[0].length).trim();
      return {
        artist: `${a1}, ${a2}`,
        title: remaining || working,
      };
    }
  }

  // ── Case D: Ampersand in prefix ("Artist1 & Artist2 Song Title") ──────
  if (working.includes("&") || working.includes("×")) {
    const ampMatch = working.match(
      /^((?:[A-ZÀ-ÖØ-öø-ÿ\u00C0-\u024F][^\s]*(?:\s+[A-ZÀ-ÖØ-öø-ÿ\u00C0-\u024F][^\s]*)*)(?:\s*[&×]\s*(?:[A-ZÀ-ÖØ-öø-ÿ\u00C0-\u024F][^\s]*(?:\s+[A-ZÀ-ÖØ-öø-ÿ\u00C0-\u024F][^\s]*)*))+)\s/,
    );
    if (ampMatch && ampMatch[1]) {
      const candidateArtist = cleanNoise(ampMatch[1]);
      const remainingTitle = working.slice(ampMatch[0].length).trim();
      if (candidateArtist && remainingTitle && candidateArtist.length <= 60) {
        return {
          artist: candidateArtist,
          title: remainingTitle,
        };
      }
    }
  }

  return null;
}

function getArtistText(track) {
  const rawArtist = Array.isArray(track?.artist)
    ? track.artist.join(", ")
    : track?.artist || "";

  const isUnknown =
    !rawArtist ||
    rawArtist.trim().toLowerCase() === "unknown artist" ||
    rawArtist.trim() === "";

  if (!isUnknown) return rawArtist;

  const parsed = _parseUnknownArtistTitle(track?.title);
  return parsed?.artist || "Unknown Artist";
}

let _isResolvingUnknownArtists = false;

/**
 * Ultra-efficient, non-blocking background task that scans the library for
 * tracks with "Unknown Artist", resolves real artist & title via parser,
 * updates memory state and persists updates to SQLite / JSON manifest in small idle batches.
 */
async function _bgResolveUnknownArtists() {
  if (_isResolvingUnknownArtists) return;
  if (!state.tracks || state.tracks.length === 0) return;
  _isResolvingUnknownArtists = true;

  const unknownTracks = state.tracks.filter((t) => {
    const a = Array.isArray(t.artist) ? t.artist.join(", ") : t.artist || "";
    return !a || a.trim().toLowerCase() === "unknown artist";
  });

  if (unknownTracks.length === 0) {
    _isResolvingUnknownArtists = false;
    return;
  }

  console.log(
    `[UnknownArtistWorker] Scanning ${unknownTracks.length} tracks with Unknown Artist...`,
  );

  const updatesToPersist = [];
  let updatedCount = 0;
  let batchIndex = 0;

  function processBatch() {
    const batchSize = 15;
    const end = Math.min(batchIndex + batchSize, unknownTracks.length);

    for (let i = batchIndex; i < end; i++) {
      const track = unknownTracks[i];
      const parsed = _parseUnknownArtistTitle(track.title);
      if (parsed && parsed.artist) {
        track.artist = parsed.artist;
        if (parsed.title && parsed.title !== track.title) {
          track.title = parsed.title;
        }
        updatesToPersist.push({
          id: track.id,
          artist: track.artist,
          title: track.title,
        });
        updatedCount++;
      }
    }

    batchIndex = end;

    if (batchIndex < unknownTracks.length) {
      if ("requestIdleCallback" in window) {
        requestIdleCallback(() => processBatch());
      } else {
        setTimeout(processBatch, 40);
      }
    } else {
      _isResolvingUnknownArtists = false;
      if (updatedCount > 0) {
        console.log(
          `[UnknownArtistWorker] Resolved artist info for ${updatedCount} tracks! Persisting...`,
        );
        window.novaAPI
          .invoke("library:update-tracks", updatesToPersist)
          .catch(() => {});
        invalidateSectionCache();
        buildSearchIndex();
        if (state.activeNavSection === "home") {
          renderHome();
        } else if (
          state.activeNavSection === "library" ||
          virtualList.mode === "library"
        ) {
          renderTracks(state.filteredTracks, "library");
        }
      }
    }
  }

  setTimeout(processBatch, 200);
}

function normalizeSearchText(value) {
  return String(value || "")
    .toLowerCase()
    .trim();
}

// Strict exact-substring match only. Returns the priority tier hit (lower = higher priority),
// or null if no match. `fields` is an ordered array of already-normalised strings.
function exactMatchTier(fields, query) {
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] && fields[i].includes(query)) return i;
  }
  return null;
}

function buildSearchIndex() {
  state.searchIndex = state.tracks.map((track) => ({
    track,
    // Pre-normalise every field once
    title: normalizeSearchText(track.title),
    artist: normalizeSearchText(getArtistText(track)),
    album: normalizeSearchText(track.album),
    genre: normalizeSearchText(track.genre),
    year: normalizeSearchText(String(track.year || "")),
  }));
}

function invalidateSectionCache() {
  sectionCache.tracksVersion += 1;
  sectionCache.albums = null;
  sectionCache.artists = null;
  _PANEL_SECTIONS.forEach((s) => {
    _panelDirty[s] = true;
  });
}

// Helper: Parse LRC string into array of { time, text }
function parseLrcString(lrcText) {
  if (typeof lrcText !== "string") return null;
  const lines = lrcText.split("\n");
  const synced = [];
  const timeRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{2,3}))?\]/g;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const timeMatches = [...trimmed.matchAll(timeRegex)];
    if (timeMatches.length > 0) {
      const text = trimmed
        .replace(/\[\d{1,3}:\d{2}(?:[.:]\d{2,3})?\]/g, "")
        .trim();
      for (const match of timeMatches) {
        const minutes = parseInt(match[1], 10);
        const seconds = parseInt(match[2], 10);
        let ms = 0;
        if (match[3]) {
          const msStr = match[3];
          if (msStr.length === 2) ms = parseInt(msStr, 10) * 10;
          else if (msStr.length === 1) ms = parseInt(msStr, 10) * 100;
          else ms = parseInt(msStr, 10);
        }
        const time = minutes * 60 + seconds + ms / 1000;
        synced.push({ time, text });
      }
    }
  }

  if (synced.length === 0) return null;
  return synced.sort((a, b) => a.time - b.time);
}

// Helper: Center the active lyric line in container smoothly.
// State is stored per-container on the element to avoid shared-global conflicts
// between the sidebar lyrics panel and the overlay lyrics scroller.
function centerActiveLyric(container, activeEl) {
  if (!container || !activeEl) return;

  // SAFETY NET: never auto-scroll unsynced lyrics.  Unsynced lyrics are
  // strictly manual-scroll — the user is in full control of position at
  // all times.  _updateLyricsHighlight already returns early for unsynced
  // before reaching this function, but we double-check here in case any
  // future code path calls centerActiveLyric directly.
  if (container.classList.contains("unsynced-scroll")) return;

  // If the user is manually scrolling, don't override their position
  const isOverlay = container.id === "ov-lyrics-scroll";
  if (isOverlay && _ovLyricsUserScrolling) return;
  if (!isOverlay && _lyricsUserScrolling) return;

  if (container._lyricRaf) {
    cancelAnimationFrame(container._lyricRaf);
    container._lyricRaf = null;
  }

  container._lyricRaf = requestAnimationFrame(() => {
    container._lyricRaf = null;
    const containerHeight = container.clientHeight;
    const activeHeight = activeEl.offsetHeight;
    const activeTop = activeEl.offsetTop;
    if (activeTop === 0 && activeEl !== container.firstElementChild) return;
    const focusRatio = isOverlay
      ? LYRIC_OVERLAY_FOCUS_RATIO
      : LYRIC_PANEL_FOCUS_RATIO;
    const focusY = containerHeight * focusRatio;
    const target = Math.max(0, activeTop + activeHeight / 2 - focusY);
    container._lyricScrollTarget = target;
    if (!container._lyricScrolling) _lerpLyricScroll(container);
  });
}

function _lerpLyricScroll(container) {
  container._lyricScrolling = true;
  const SPEED = 0.13;
  const THRESHOLD = 0.5;
  function step() {
    // CRITICAL: check the cancel flag at every step.  Without this, once
    // the lerp starts it ignores setUserScrolling() (which sets
    // _lyricScrolling = false) and keeps overriding the user's manual
    // scroll position every animation frame.  This was the root cause
    // of "unsynced lyrics can't be scrolled after alternating with
    // synced" — a previous synced lerp kept running on the same
    // container after the unsynced re-render.
    if (!container._lyricScrolling) return;

    const diff = container._lyricScrollTarget - container.scrollTop;
    if (Math.abs(diff) < THRESHOLD) {
      container.scrollTop = container._lyricScrollTarget;
      container._lyricScrolling = false;
      container._lyricStepRaf = null;
      return;
    }
    container.scrollTop += diff * SPEED;
    // Store the inner RAF id too — setUserScrolling cancels _lyricRaf
    // (the outer one from centerActiveLyric), but the lerp runs its own
    // chain via requestAnimationFrame(step).  Without storing + cancelling
    // this id, cancelAnimationFrame(_lyricRaf) does nothing to stop the
    // lerp once it's already started.
    container._lyricStepRaf = requestAnimationFrame(step);
  }
  container._lyricStepRaf = requestAnimationFrame(step);
}

/**
 * Cancel any in-flight programmatic lyric scroll on a container.
 * Call this whenever the container's content is about to be replaced
 * (e.g. _renderLyrics, _buildOverlayLyrics) or when the user starts
 * scrolling manually.  Without this, a lerp started during a previous
 * synced-lyrics render keeps running on the same container after the
 * DOM is rebuilt for unsynced lyrics, fighting the user's manual scroll.
 */
function _cancelLyricLerp(container) {
  if (!container) return;
  container._lyricScrolling = false;
  if (container._lyricRaf) {
    cancelAnimationFrame(container._lyricRaf);
    container._lyricRaf = null;
  }
  if (container._lyricStepRaf) {
    cancelAnimationFrame(container._lyricStepRaf);
    container._lyricStepRaf = null;
  }
  container._lyricScrollTarget = 0;
}

// ─── Initialize ───────────────────────────────────────────────────
// PERFORMANCE OPTIMIZATION: Parallel startup — settings and library
// load are initiated simultaneously instead of sequentially. This
// cuts ~200-400ms from startup on typical libraries because:
//   1. settings:get-all IPC and library:get-all IPC run in parallel
//   2. UI wiring is deferred via requestIdleCallback so it doesn't
//      block the critical rendering path
//   3. SquigglyProgress init is deferred to after first paint
document.addEventListener("DOMContentLoaded", async () => {
  console.log("NovaTune initializing...");
  _updateSplashStatus("boot", "loading", "Initializing…");

  // v1.1.1 — Flush thumb stubs on app quit so the cache survives restart.
  // We use `beforeunload` (not `unload`) because the main process may
  // need a moment to write the JSON file, and `unload` is unreliable.
  // The flush itself is a single IPC call with the pending patch dict.
  window.addEventListener("beforeunload", () => {
    try {
      if (typeof TrackThumbHandler !== "undefined" && TrackThumbHandler.flush) {
        // Fire-and-forget — don't block the unload. The main process's
        // debounced save will pick up the patch.
        TrackThumbHandler.flush().catch(() => {});
      }
    } catch (_) {}
  });

  // ── Critical path: load data as fast as possible ──
  // Fire settings + library + playlists in parallel
  // NOTE: _loadLibrary resolves once the first page is fetched and rendered
  // (so state.tracks has the first 500 tracks immediately).
  // It then triggers the progressive loader to fetch the remaining pages in the background.
  const [settingsResult, libraryResult, playlistsResult] = await Promise.all([
    _loadSettings().then((r) => {
      _updateSplashStatus("settings", "done", "Settings loaded");
      return r;
    }),
    _loadLibrary(),
    _loadPlaylists().then((r) => {
      _updateSplashStatus("playlists", "done", "Playlists loaded");
      return r;
    }),
  ]);

  // Post-load: restore session state (depends on settings + library)
  // Since _loadLibrary returned instantly, the restored track might not be in state.tracks yet.
  // _loadRecentPlayed handles this by fetching the specific track if needed.
  const initTime = performance.now();
  _updateSplashStatus("queue", "loading", "Restoring last track…");
  // CHANGED v2.4: Track whether preload SUCCEEDED or just resolved.
  // The old code dismissed splash when preloadPromise resolved, but
  // preload() can resolve via .catch() when the audio engine times out
  // — meaning the splash dismissed but the audio wasn't ready.
  // Now we track success/failure and update the splash status accordingly.
  let _preloadSucceeded = false;
  const preloadPromise = _loadRecentPlayed()
    .then((r) => {
      _preloadSucceeded = true;
      _updateSplashStatus("queue", "done", "Last track ready");
      return r;
    })
    .catch((err) => {
      _updateSplashStatus("queue", "error", "Track load failed");
      return null;
    });
  if (!state.currentTrack) _setControlsVisible(false);

  // ── Deferred: UI wiring (non-critical, can wait) ──
  // Wire these during idle time so they don't delay first paint
  requestIdleCallback(
    () => {
      _wireSidebar();
      _wireNowPlaying();
      _wireOverlay();
      _wireSearch();
      _wireTabs();
      _wireSort();
      _wireAddFolder();
      _initSidebarTooltipPortal();
      _wireShufflePlay();
      _wireScanProgress();
      _wireVolume();
      _setupAudioEvents();
      _wireLyricsEditor();
      _wirePlaylistMenu();
      _wireAutoUpdater();

      // ── Task 3: Lyrics folder management ──
      // Migrate any sidecar .lrc files to lyricz/ subfolders, then
      // build the binary map for O(1) lyrics lookup on playback.
      // NOTE: The actual setting is "scanFolders", not "musicFolders".
      const _lyricFolders = state.settings && state.settings.scanFolders;
      if (_lyricFolders && _lyricFolders.length > 0) {
        window.novaAPI
          .invoke("lyrics:migrate-to-lyricz", _lyricFolders)
          .then((res) => {
            if (res && res.success) {
              console.log(
                `[lyrics] Migration done: ${res.moved} moved, ${res.skipped} skipped, ${res.fromSubdirs || 0} from subdirs`,
              );
            }
          })
          .catch(() => {});
        // Build the binary map AFTER migration completes so it includes
        // the newly-moved .lrc files in lyricz/ folders.
        // (also built lazily on first fast-lookup, but proactive build
        // means the first song plays with instant lyrics)
        window.novaAPI.invoke("lyrics:rebuild-map").catch(() => {});
      }
    },
    { timeout: 100 },
  );

  // ── Deferred: Squiggly progress canvases ──
  // These create OffscreenCanvas Workers which are expensive.
  // Defer to after first paint for faster time-to-interactive.
  requestAnimationFrame(() => {
    const npCanvas = $("squiggly-canvas");
    const ovCanvas = $("ov-squiggly-canvas");
    if (npCanvas)
      squigglyNP = new SquigglyProgress(npCanvas, {
        strokeWidth: 2,
        lineAmplitude: 3.5,
        waveLength: 22,
      });
    if (ovCanvas)
      squigglyOV = new SquigglyProgress(ovCanvas, {
        strokeWidth: 1.5,
        lineAmplitude: 2.8,
        waveLength: 20,
        overlay: true,
      });
  });

  // Note: audioEngine.init() is called inside playTrack() on demand.
  // We do NOT add a document-click lazy-init here because the splash screen
  // absorbs the first click before the user can interact with controls,
  // which would init the AudioContext without the source node connected.

  console.log("NovaTune ready!");

  // Dismiss splash screen only after the audio engine has finished buffering
  // the restored track (or after a hard cap on HDD). This ensures
  // the play button is functional the instant the user sees the main UI.
  //
  // CHANGED v2.4: The old code dismissed splash when preloadPromise
  // resolved — but preload() resolves via .catch() on timeout, so the
  // splash dismissed even when the audio engine hadn't actually loaded
  // the track (the log showed "[AudioEngine:loadTrack] TIMEOUT gen=1"
  // BEFORE the splash dismissed).
  //
  // Now we wait for one of:
  //   1. Audio engine readyState >= 1 (HAVE_METADATA) — track IS loaded
  //   2. 15-second hard cap (was 12s — bumped for HDD headroom)
  //   3. User clicks play (any track) — they've taken over, dismiss
  //
  // This ensures "when we tap a song it is ready to play" (user's words).
  const splash = document.getElementById("splash-screen");
  if (splash) {
    const MIN_SPLASH_MS = 600;
    const MAX_WAIT_MS = 15000; // hard cap (was 12s)
    const HARD_MAX_MS = 8000; // outer safety net, independent of the race below

    let _splashForceDismissed = false;
    const _forceDismissSplash = () => {
      if (_splashForceDismissed) return;
      _splashForceDismissed = true;
      console.warn("[splash] HARD_MAX_MS fired — force-dismissing splash.");
      splash.classList.add("hidden");
      setTimeout(() => {
        try {
          splash.remove();
        } catch (_) {}
      }, 600);
    };
    setTimeout(_forceDismissSplash, HARD_MAX_MS);

    // Build the "play-ready" promise: resolves when audio is ACTUALLY
    // ready (not just when preload promise resolves).
    const playReadyPromise = new Promise((resolve) => {
      // Wait for preload to finish (success OR failure)
      preloadPromise.then(() => {
        // If preload succeeded, check audio engine readyState.
        // If it's >= 1 (HAVE_METADATA), the track is loaded — resolve.
        // If it's 0 (nothing loaded), wait up to 5 more seconds for
        // the audio engine to catch up (it may still be loading).
        try {
          if (
            typeof audioEngine !== "undefined" &&
            audioEngine &&
            audioEngine.audio
          ) {
            if (audioEngine.audio.readyState >= 1) {
              _updateSplashStatus("audio", "done", "Ready to play");
              resolve();
              return;
            }
            // Wait for loadedmetadata event (with 5s timeout)
            const metaTimeout = setTimeout(() => {
              _updateSplashStatus("audio", "done", "Ready (metadata timeout)");
              resolve();
            }, 5000);
            const onMeta = () => {
              clearTimeout(metaTimeout);
              _updateSplashStatus("audio", "done", "Ready to play");
              resolve();
            };
            audioEngine.audio.addEventListener("loadedmetadata", onMeta, {
              once: true,
            });
            return;
          }
        } catch (_) {}
        // No audio engine — just resolve
        _updateSplashStatus("audio", "done", "Ready");
        resolve();
      });
    });

    // Also dismiss if the user clicks anywhere (they want to interact)
    const userInteractPromise = new Promise((resolve) => {
      const handler = () => {
        _updateSplashStatus("audio", "done", "User interaction");
        resolve();
      };
      document.addEventListener("click", handler, { once: true });
      document.addEventListener("keydown", handler, { once: true });
    });

    const capPromise = new Promise((r) => setTimeout(r, MAX_WAIT_MS));
    await Promise.race([playReadyPromise, userInteractPromise, capPromise]);

    const dismiss = () => {
      if (_splashForceDismissed) return;
      _splashForceDismissed = true;
      splash.classList.add("hidden");
      // Remove from DOM after fade-out transition completes
      setTimeout(() => splash.remove(), 600);
    };
    // If app loaded faster than the minimum animation time, wait for it.
    const elapsed = performance.now() - initTime;
    const remaining = Math.max(0, MIN_SPLASH_MS - elapsed);
    setTimeout(dismiss, remaining);
  }

  // Navigate to startup section selected by user in Settings (default: library)
  const targetStartSection = state.settings?.startSection || "library";
  if (targetStartSection !== "library") {
    $$(".nav-item").forEach((n) => {
      n.classList.toggle("active", n.dataset.section === targetStartSection);
    });
    state.activeNavSection = targetStartSection;
    _navigateTo(targetStartSection);
  }

  // ── Deferred background scan (30s after startup) ──────────────────
  // Background scan disabled per user request to minimize background tasks and lag
  setTimeout(() => {
    _updateSplashStatus("fingerprint", "skipped", "Auto-scan disabled");
  }, 100);

  // Play external file if passed on startup or from second instance
  async function playExternalFile(filePath) {
    if (!filePath) return;
    const isHttp =
      filePath.startsWith("http://") || filePath.startsWith("https://");
    let rawName = filePath.split(/[\\/]/).pop() || "Stream";
    if (isHttp) {
      try {
        const u = new URL(filePath);
        const p = u.searchParams.get("path") || u.pathname;
        rawName = decodeURIComponent(p.split("/").pop() || rawName);
      } catch (_) {}
    }
    const defaultTitle =
      rawName.substring(0, rawName.lastIndexOf(".")) || rawName;
    const track = {
      id: "external-" + Date.now(),
      filePath: filePath,
      title: defaultTitle,
      artist: isHttp ? "LANBeam Stream" : "External File",
      album: isHttp ? "Stream Vault" : "Downloads",
      duration: 0,
    };

    if (!isHttp) {
      try {
        const res = await window.novaAPI.invoke("file:get-metadata", filePath);
        if (res && res.success && res.metadata) {
          track.title = res.metadata.title || defaultTitle;
          track.artist = res.metadata.artist || "Unknown Artist";
          track.album = res.metadata.album || "Unknown Album";
          track.duration = res.metadata.duration || 0;
          if (res.metadata.coverArt) {
            track.coverArt = res.metadata.coverArt;
          }
        }
      } catch (err) {
        console.warn("Failed to read metadata for external file:", err.message);
      }
    }

    await playTrack(track);
  }

  // Register listeners for player events from main process (taskbar thumbnail buttons, file associations)
  window.novaAPI.on("player:play-file", (filePath) => {
    playExternalFile(filePath);
  });

  window.novaAPI.on("player:toggle-play-pause", () => {
    const playBtn =
      document.getElementById("play-btn") ||
      document.getElementById("ov-play-btn");
    if (playBtn) playBtn.click();
  });

  window.novaAPI.on("player:next", () => {
    playNext();
  });

  window.novaAPI.on("player:prev", () => {
    playPrevious();
  });

  // Sent by main process on 'show' (and potentially 'restore') to get the
  // authoritative playing state from the renderer and sync the taskbar
  // thumbnail toolbar icon immediately — fixes the race where the thumbar
  // shows the play icon even when a song is already playing on first show.
  window.novaAPI.on("player:request-thumbar-sync", () => {
    const isPlaying =
      state.isPlaying ||
      (audioEngine && audioEngine.audio && !audioEngine.audio.paused);
    _smtcStatus(isPlaying ? "playing" : "paused");
  });

  // Check for file opened on startup
  window.novaAPI
    .invoke("app:get-startup-file")
    .then((filePath) => {
      if (filePath) {
        playExternalFile(filePath);
      }
    })
    .catch((err) => console.warn("Failed to check for startup file:", err));
});

// ─── Keyboard Shortcuts (unified global handler) ─────────────────
//
// BUGFIX HISTORY:
//   The original code had three separate keydown listeners at lines 1931,
//   7858, and 7879, each handling a subset of shortcuts. Several documented
//   shortcuts (M for mute, Ctrl+F / "/" for search focus, F11 to close the
//   Now Playing overlay) were never wired in the live app — they only
//   existed in the unused renderer/ui/*.js scaffold files. The arrow-key
//   volume handler at line 7858 also required _seekBarActive to be set,
//   meaning arrows did nothing until the user had clicked the squiggly bar
//   at least once.
//
//   This handler consolidates every documented shortcut into one place,
//   runs them in a defined priority order, and respects editable fields.
//
// Priority order (highest first):
//   1. Media keys (always active, even in inputs)
//   2. F11 close Now Playing overlay (always active when overlay is open)
//   3. Ctrl+F / Cmd+F / "/" focus search (skipped in editable fields except plain "/" — actually skipped in editable too)
//   4. Editable-field guard — everything below is skipped while typing in INPUT/TEXTAREA/SELECT/contenteditable
//   5. Esc close overlay / dialog / clear search
//   6. Space play/pause
//   7. N / P next / previous
//   8. M mute toggle
//   9. Arrow Up / Down scroll library 200 px
//  10. Arrow Left / Right seek ±5 s (or Shift+Arrow = next/prev track)
//  11. If seek bar is active AND no Shift: Arrow Left/Right adjusts volume ±5%
//      (kept for parity with the Help docs that say "when seek bar focused")
//
document.addEventListener("keydown", (e) => {
  // ─── 1. Media keys (always active) ────────────────────────────
  if (e.code === "MediaPlayPause") {
    e.preventDefault();
    togglePlayPause();
    return;
  }
  if (e.code === "MediaNextTrack") {
    e.preventDefault();
    playNext();
    return;
  }
  if (e.code === "MediaPrevTrack") {
    e.preventDefault();
    playPrevious();
    return;
  }

  // ─── 2. F11 closes the Now Playing overlay (always active when open) ──
  if (e.key === "F11" && state.overlayOpen) {
    e.preventDefault();
    closeOverlay();
    return;
  }

  // ─── 3. Global modifier shortcuts (Ctrl / Cmd) ────────────────
  // Ctrl+F / Cmd+F → Focus search
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    if (state.overlayOpen) closeOverlay();
    if (window.innerWidth <= 640 && !state.sidebarOpen) toggleSidebar(true);
    const searchInput = $("search-input");
    if (searchInput) {
      searchInput.focus();
      searchInput.select();
    }
    return;
  }

  // Ctrl+P / Cmd+P → Add current track to playlist
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
    e.preventDefault();
    if (state.currentTrack) {
      const anchor = state.overlayOpen
        ? $("ov-add-btn") || $("ov-more-btn") || $("ov-title")
        : $("np-menu-btn") || $("np-title") || document.body;
      if (anchor) openPlaylistMenu(anchor, state.currentTrack);
    }
    return;
  }

  // Ctrl+L / Cmd+L → Light mode
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
    e.preventDefault();
    _applyThemeMode("light");
    saveSetting("theme", "light");
    $$(".theme-mode-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.theme === "light");
    });
    return;
  }

  // Ctrl+D / Cmd+D → Dark mode
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
    e.preventDefault();
    _applyThemeMode("dark");
    saveSetting("theme", "dark");
    $$(".theme-mode-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.theme === "dark");
    });
    return;
  }

  // Skipped while typing in any editable field — "/" in particular would
  // otherwise hijack quick-search inputs and the lyrics editor.
  const tag = e.target.tagName;
  const isEditable =
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    e.target.isContentEditable;

  if (!isEditable) {
    // "/" focuses search (Google / YouTube / Gmail convention).
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const searchInput = $("search-input");
      if (searchInput) {
        searchInput.focus();
        searchInput.select();
      }
      return;
    }
  }

  // ─── 4. Editable-field guard ──────────────────────────────────
  // Everything below this point is suppressed while the user is typing
  // in an input, textarea, select, or contenteditable element.
  if (isEditable) return;

  // ─── 5. Escape: close overlay / dialog / clear search ────────
  if (e.key === "Escape") {
    // Priority: overlay → dialog → search clear
    if (state.overlayOpen) {
      e.preventDefault();
      closeOverlay();
      return;
    }
    const openDialog = document.querySelector(".app-dialog");
    if (openDialog) return;

    const lyricsEditor = $("lyrics-editor");
    if (lyricsEditor && lyricsEditor.classList.contains("open")) return;

    // Otherwise: clear the search box if it has content
    const searchInput = $("search-input");
    if (searchInput && searchInput.value) {
      e.preventDefault();
      searchInput.value = "";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      searchInput.blur();
      return;
    }
    if (document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
    return;
  }

  // ─── 6. Space → play / pause ─────────────────────────────────
  if (e.code === "Space") {
    e.preventDefault();
    togglePlayPause();
    return;
  }

  // ─── 7. N → next, P → previous ───────────────────────────────
  if (e.code === "KeyN" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    playNext();
    return;
  }
  if (e.code === "KeyP" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    playPrevious();
    return;
  }

  // ─── 8. M → mute / unmute ────────────────────────────────────
  if (e.code === "KeyM" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    if (state.volume > 0) {
      state._prevVolume = state.volume;
      state.volume = 0;
    } else {
      state.volume = state._prevVolume || 0.5;
    }
    audioEngine.setVolume(state.volume);
    updateVolumeUi();
    _persistVolumeDebounced();
    return;
  }

  // ─── 9. T → open Tag Editor for currently playing track ──────
  if (e.code === "KeyT" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    if (state.currentTrack) _openTagEditor(state.currentTrack);
    return;
  }

  // ─── 10. L → Like / Favorite currently playing track ─────────
  if (e.code === "KeyL" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    toggleFavorite();
    return;
  }

  // ─── 11. S → Toggle Shuffle ──────────────────────────────────
  if (e.code === "KeyS" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    _toggleShuffle();
    return;
  }

  // ─── 12. 1 or R → Repeat One (toggle) ─────────────────────────
  if (
    (e.key === "1" || e.code === "KeyR") &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey
  ) {
    e.preventDefault();
    _setRepeatMode("one");
    return;
  }

  // ─── 13. 0 or O → Repeat All (toggle) ─────────────────────────
  if (
    (e.key === "0" || e.code === "KeyO") &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey
  ) {
    e.preventDefault();
    _setRepeatMode("all");
    return;
  }

  // ─── 14. ArrowUp / ArrowDown → Volume Up / Down ──────────────
  if (
    e.code === "ArrowUp" &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !e.shiftKey
  ) {
    e.preventDefault();
    state.volume = Math.max(0, Math.min(1, state.volume + 0.05));
    audioEngine.setVolume(state.volume);
    updateVolumeUi();
    _persistVolumeDebounced();
    return;
  }
  if (
    e.code === "ArrowDown" &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !e.shiftKey
  ) {
    e.preventDefault();
    state.volume = Math.max(0, Math.min(1, state.volume - 0.05));
    audioEngine.setVolume(state.volume);
    updateVolumeUi();
    _persistVolumeDebounced();
    return;
  }

  // ─── 15. PageUp / PageDown / Shift+ArrowUp/Down → Scroll library ─
  if (e.code === "PageUp" || (e.code === "ArrowUp" && e.shiftKey)) {
    e.preventDefault();
    const area = $("track-area");
    if (area) area.scrollTop -= 200;
    return;
  }
  if (e.code === "PageDown" || (e.code === "ArrowDown" && e.shiftKey)) {
    e.preventDefault();
    const area = $("track-area");
    if (area) area.scrollTop += 200;
    return;
  }

  // ─── 16. ArrowLeft / ArrowRight → Seek ±5s (Shift → Prev/Next) ──
  if (e.code === "ArrowRight" || e.code === "ArrowLeft") {
    e.preventDefault();
    const sign = e.code === "ArrowRight" ? 1 : -1;

    if (e.shiftKey) {
      // Shift+Arrow → next / previous track
      if (sign > 0) playNext();
      else playPrevious();
      return;
    }

    if (_seekBarActive) {
      // Seek bar focused → adjust volume ±5%
      state.volume = Math.max(0, Math.min(1, state.volume + sign * 0.05));
      audioEngine.setVolume(state.volume);
      updateVolumeUi();
      _persistVolumeDebounced();
      return;
    }

    // Plain Arrow → seek ±5 s
    const cur = audioEngine.getCurrentTime() || 0;
    const dur = audioEngine.getDuration();
    let target = cur + sign * 5;
    if (isFinite(dur) && dur > 0) {
      target = Math.max(0, Math.min(target, dur));
    } else {
      target = Math.max(0, target);
    }
    audioEngine.seek(target);
    return;
  }
});

/**
 * Toggle the floating nav card (compact popover menu), or fall back to
 * toggling the full sidebar if the floating card isn't available.
 *
 * CHANGED v2.9: The logo click used to call toggleSidebar() directly,
 * but the user wanted it to toggle the floating menu instead — that's
 * the compact, app-like popover. On wide screens (>950px) the sidebar
 * is always visible and there's no floating card, so we fall back to
 * toggleSidebar() there.
 */
function _toggleFloatingNavOrSidebar() {
  const card = document.getElementById("floating-nav-card");
  // If the floating card exists and we're on a narrow screen, toggle it
  if (card && window.innerWidth <= 950) {
    const isOpen = card.classList.contains("visible");
    const trigger = document.getElementById("float-nav-trigger");
    if (isOpen) {
      // Close
      card.classList.remove("visible");
      if (trigger) {
        trigger.classList.remove("nav-open");
        trigger.dataset.tooltip = "Menu";
      }
      card.addEventListener(
        "transitionend",
        () => {
          if (!card.classList.contains("visible")) card.style.display = "none";
        },
        { once: true },
      );
    } else {
      // Open
      card.style.display = "flex";
      requestAnimationFrame(() => card.classList.add("visible"));
      if (trigger) {
        trigger.classList.add("nav-open");
        trigger.dataset.tooltip = "Close";
      }
    }
    return;
  }
  // Fallback: toggle the full sidebar
  toggleSidebar();
}

// ─── Sidebar ──────────────────────────────────────────────────────
function _wireSidebar() {
  const overlay = $("sidebar-overlay");
  if (overlay) overlay.addEventListener("click", toggleSidebar);

  // CHANGED v2.9: Click the NovaTune logo/title in the titlebar to
  // toggle the FLOATING NAV CARD (not the big sidebar). The floating
  // menu is the compact popover — more app-like than sliding the full
  // sidebar open. Falls back to toggleSidebar() if the floating card
  // isn't available (e.g. on wide screens where sidebar is always visible).
  const titlebarLogo = document.querySelector(".titlebar-logo");
  if (titlebarLogo)
    titlebarLogo.addEventListener("click", _toggleFloatingNavOrSidebar);
  const titlebarName = document.querySelector(".titlebar-name");
  if (titlebarName)
    titlebarName.addEventListener("click", _toggleFloatingNavOrSidebar);

  const playlistImport = $("playlist-import-btn");
  if (playlistImport) {
    playlistImport.addEventListener("click", importPlaylistFromFile);
  }
  const lyricsToggle = $("lyrics-toggle-btn");
  if (lyricsToggle) {
    lyricsToggle.addEventListener("click", toggleLyricsPanel);
  }
  const lyricsClose = $("lyrics-close-btn");
  if (lyricsClose) {
    lyricsClose.addEventListener("click", closeLyricsPanel);
  }

  const lyricsEdit = $("lyrics-edit-btn");
  if (lyricsEdit) {
    lyricsEdit.addEventListener("click", () => openLyricsEditor());
  }

  // Task 7: Active Lyrics ±1s timing adjustment buttons
  // Task 7: clock icon toggles the ±1s sync controls (no longer always visible)
  const lyricsSyncToggle = $("lyrics-sync-toggle-btn");
  if (lyricsSyncToggle) {
    lyricsSyncToggle.addEventListener("click", () => {
      if (!_lyricsIsSynced) return; // no synced lyrics — nothing to adjust
      _lyricsSyncControlsOpen = !_lyricsSyncControlsOpen;
      _updateLyricsSyncControlsVisibility();
    });
  }

  const lyricsOffsetDec = $("lyrics-offset-dec");
  if (lyricsOffsetDec) {
    lyricsOffsetDec.addEventListener("click", () =>
      _applyLyricsOffsetDelta(-1),
    );
  }
  const lyricsOffsetInc = $("lyrics-offset-inc");
  if (lyricsOffsetInc) {
    lyricsOffsetInc.addEventListener("click", () => _applyLyricsOffsetDelta(1));
  }

  $$(".nav-item[data-section]").forEach((item) => {
    item.addEventListener("click", () => {
      $$(".nav-item").forEach((n) => {
        n.classList.remove("active");
      });
      item.classList.add("active");
      state.activeNavSection = item.dataset.section;
      _navigateTo(item.dataset.section);
      // Close sidebar on mobile
      if (window.innerWidth <= 640) toggleSidebar();
    });
  });

  // Listener for instant hot-reload of newly downloaded tracks from Music Downloader
  if (window.novaAPI?.on) {
    window.novaAPI.on("coverart:updated", _onCoverArtUpdated);
    window.novaAPI.on("library:track-added", async (newTrack) => {
      try {
        if (!newTrack || !newTrack.id) return;
        console.log(
          "[library:track-added] Ingesting downloaded track into renderer state:",
          newTrack.title,
        );
        // Avoid duplicate additions
        const existingIdx = state.tracks.findIndex(
          (t) => t.id === newTrack.id || t.filePath === newTrack.filePath,
        );
        if (existingIdx !== -1) {
          state.tracks[existingIdx] = newTrack;
        } else {
          state.tracks.unshift(newTrack);
        }
        state.filteredTracks = [...state.tracks];
        if (state.sortKey) _sortTracks();
        if (typeof invalidateSectionCache === "function")
          invalidateSectionCache();
        if (typeof buildSearchIndex === "function") buildSearchIndex();
        if (typeof _panelDirty !== "undefined") {
          _panelDirty["home"] = true;
          _panelDirty["albums"] = true;
          _panelDirty["artists"] = true;
        }
        if (typeof _updateSidebarFolderInfo === "function")
          _updateSidebarFolderInfo();
        console.log(
          `[library:track-added] Library updated! Total tracks: ${state.tracks.length}`,
        );
      } catch (err) {
        console.warn(
          "[library:track-added] Failed to update library state:",
          err,
        );
      }
    });
  }

  // Help "?" button in sidebar search bar
  const dlBtn = $("sidebar-download-btn");
  if (dlBtn) {
    dlBtn.addEventListener("click", () => {
      $$(".nav-item").forEach((n) => n.classList.remove("active"));
      state.activeNavSection = "discovery";
      _navigateTo("discovery");
      if (window.innerWidth <= 640) toggleSidebar();
    });
  }

  const helpBtn = $("sidebar-help-btn");
  if (helpBtn) {
    helpBtn.addEventListener("click", () => {
      $$(".nav-item").forEach((n) => n.classList.remove("active"));
      state.activeNavSection = "help";
      _navigateTo("help");
      if (window.innerWidth <= 640) toggleSidebar();
    });
  }
}

function toggleLyricsPanel() {
  if (!state.currentTrack) return;
  const lyricsPanel = $("lyrics-panel");
  if (!lyricsPanel) return;
  // Task 4: Cool click animation on the Lyrics pill. Re-triggering a CSS
  // animation requires forcing a reflow between removing and re-adding
  // the class (otherwise a rapid second click is a no-op because the
  // class never actually "changes"). We clean up via animationend so
  // repeated rapid clicks don't stack listeners or leave a stuck class.
  const lyricsToggleBtn = $("lyrics-toggle-btn");
  if (lyricsToggleBtn) {
    lyricsToggleBtn.classList.remove("lyrics-pill-pop");
    void lyricsToggleBtn.offsetWidth; // force reflow
    lyricsToggleBtn.classList.add("lyrics-pill-pop");
    lyricsToggleBtn.addEventListener(
      "animationend",
      () => lyricsToggleBtn.classList.remove("lyrics-pill-pop"),
      { once: true },
    );
  }
  if (lyricsPanel.classList.contains("closed")) {
    openLyricsPanel();
  } else {
    closeLyricsPanel();
  }
}

function _isLyricsFloatMode() {
  return window.innerWidth <= 1100;
}

function openLyricsPanel() {
  const lyricsPanel = $("lyrics-panel");
  const contentEl = document.querySelector(".content");
  const lyricsToggle = $("lyrics-toggle-btn");
  if (_isLyricsFloatMode()) {
    if (lyricsPanel) {
      lyricsPanel.classList.remove("closed");
      lyricsPanel.classList.add("floating", "float-open");
    }
  } else {
    if (lyricsPanel) {
      lyricsPanel.classList.remove("closed", "floating", "float-open");
    }
    if (contentEl) contentEl.classList.add("lyrics-open");
  }
  if (lyricsToggle) lyricsToggle.classList.add("active");
}

function closeLyricsPanel() {
  const lyricsPanel = $("lyrics-panel");
  const contentEl = document.querySelector(".content");
  const lyricsToggle = $("lyrics-toggle-btn");
  if (lyricsPanel) {
    lyricsPanel.classList.add("closed");
    lyricsPanel.classList.remove("floating", "float-open");
    // Reset any drag position
    lyricsPanel.style.top = "";
    lyricsPanel.style.left = "";
    lyricsPanel.style.bottom = "";
    lyricsPanel.style.right = "";
  }
  if (contentEl) contentEl.classList.remove("lyrics-open");
  if (lyricsToggle) lyricsToggle.classList.remove("active");
}

function toggleSidebar(forceState) {
  if (typeof forceState === "boolean") {
    state.sidebarOpen = forceState;
  } else {
    state.sidebarOpen = !state.sidebarOpen;
  }
  $("sidebar").classList.toggle("open", state.sidebarOpen);
  $("sidebar-overlay").classList.toggle("open", state.sidebarOpen);
}

function _updateToolbarVisibility(section) {
  const shuffleBtn = $("shuffle-play-btn");
  const sortGroup = document.querySelector(".sort-group");
  const lyricsToggle = $("lyrics-toggle-btn");
  const playlistImportBtn = $("playlist-import-btn");
  if (playlistImportBtn) {
    playlistImportBtn.style.display =
      section === "playlists" ? "inline-flex" : "none";
  }
  // Only show shuffle & play and sort-by in home and library sections
  const showShuffleAndSort = section === "home" || section === "library";
  if (shuffleBtn) shuffleBtn.style.display = showShuffleAndSort ? "" : "none";
  if (sortGroup) sortGroup.style.display = showShuffleAndSort ? "" : "none";
  const toolbarEl = document.querySelector(".toolbar");
  if (toolbarEl)
    toolbarEl.classList.toggle("toolbar-section-mode", !showShuffleAndSort);
  // Show section title in toolbar for other sections (albums, artists, playlists, queue)
  // when shuffle/sort are hidden
  let sectionLabel = document.getElementById("toolbar-section-label");
  if (!showShuffleAndSort) {
    if (!sectionLabel) {
      sectionLabel = document.createElement("span");
      sectionLabel.id = "toolbar-section-label";
      sectionLabel.style.cssText =
        "font-size:14px;font-weight:700;color:var(--text-primary);letter-spacing:-0.2px;";
      const toolbar = document.querySelector(".toolbar");
      if (toolbar) toolbar.insertBefore(sectionLabel, toolbar.firstChild);
    }
    const sectionNames = {
      discovery: "Youtube Music",
      albums: "Albums",
      artists: "Artists",
      playlists: "Playlists",
      queue: "Play Queue",
      settings: "Settings",
      equalizer: "Equalizer",
      help: "Help",
    };
    sectionLabel.textContent = sectionNames[section] || "";
    sectionLabel.style.display = sectionLabel.textContent ? "" : "none";
  } else if (sectionLabel) {
    sectionLabel.style.display = "none";
  }
}

function _navigateTo(section) {
  const _dlB = $("sidebar-download-btn"),
    _hlB = $("sidebar-help-btn");
  if (_dlB) _dlB.classList.toggle("active", section === "discovery");
  if (_hlB) _hlB.classList.toggle("active", section === "help");
  const title = $("content-title");
  const area = $("track-area");
  // Reset scroll immediately for snappy feel
  if (area) {
    area.scrollTop = 0;
    area.style.scrollBehavior = "auto";
  }
  // Hide scroll pill immediately if not a list section
  if (section !== "library" && section !== "queue") {
    const pill = document.getElementById("scroll-to-track-pill");
    if (pill) pill.classList.add("hidden");
  }
  _updateToolbarVisibility(section);
  switch (section) {
    case "home":
      title.textContent = "Home";
      _showCached("home", renderHome);
      break;
    case "discovery":
      title.textContent = "Music Downloader";
      _showCached("discovery", renderDiscovery);
      break;
    case "library":
      title.textContent = "Music";
      _showVirtual();
      renderTracks(state.filteredTracks, "library");
      requestAnimationFrame(_updateScrollPill);
      break;
    case "albums":
      title.textContent = "Albums";
      _panelDirty["albums"] = true;
      _showCached("albums", renderAlbums);
      // Trigger exhaustive cover art search for any blank album cards
      // CHANGED v2.5: Use debounced version to collapse rapid calls
      requestIdleCallback(() => _exhaustiveCoverArtAuditDebounced(), {
        timeout: 2000,
      });
      requestIdleCallback(() => _auditCardImages(), { timeout: 1000 });
      break;
    case "artists":
      title.textContent = "Artists";
      _panelDirty["artists"] = true;
      _showCached("artists", renderArtists);
      // Trigger exhaustive cover art search for any blank artist cards
      // CHANGED v2.5: Use debounced version to collapse rapid calls
      requestIdleCallback(() => _exhaustiveCoverArtAuditDebounced(), {
        timeout: 2000,
      });
      requestIdleCallback(() => _auditCardImages(), { timeout: 1000 });
      break;
    case "queue":
      _updateQueueHeaderTitle();
      _showVirtual();
      renderTracks(state.queue, "queue");
      break;
    case "playlists":
      title.textContent = "Playlists";
      _showCached("playlists", renderPlaylists);
      break;
    case "lyrics":
      title.textContent = "Lyrics";
      break;
    case "settings":
      title.textContent = "Settings";
      _showCached("settings", renderSettings);
      break;
    case "equalizer":
      title.textContent = "Equalizer";
      _showCached("equalizer", renderEqualizer);
      break;
    case "help":
      title.textContent = "Help";
      _showCached("help", renderHelp);
      break;
    default:
      title.textContent = "Music";
  }
}

// ─── Search ───────────────────────────────────────────────────────
function _wireSearch() {
  const input = $("search-input");
  input.addEventListener("input", (e) => {
    const q = normalizeSearchText(e.target.value.trim());
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      if (!q) {
        state.filteredTracks = [...state.tracks];
      } else {
        const section = state.activeNavSection; // library | albums | artists | playlists | home

        // Field priority order per section
        // Each entry: [field, ...] in descending match priority
        let fieldOrder;
        if (section === "albums") {
          fieldOrder = ["album", "title", "artist", "genre", "year"];
        } else if (section === "playlists") {
          // playlist name handled separately below; fallback to track fields
          fieldOrder = ["title", "album", "artist", "genre", "year"];
        } else if (section === "home") {
          fieldOrder = ["title", "artist", "album", "genre", "year"];
        } else if (section === "artists") {
          fieldOrder = ["artist", "title", "album", "genre", "year"];
        } else {
          // library / home / default: song name first
          fieldOrder = ["title", "album", "artist", "genre", "year"];
        }

        // For playlists section, first check if query matches a playlist name
        if (section === "playlists") {
          const matchedPlaylists = (state.playlists || []).filter((pl) =>
            normalizeSearchText(pl.name).includes(q),
          );
          if (matchedPlaylists.length > 0) {
            // Show all tracks belonging to matched playlists
            const trackIds = new Set(
              matchedPlaylists.flatMap((pl) => pl.trackIds || []),
            );
            state.filteredTracks = state.tracks.filter((t) =>
              trackIds.has(t.id),
            );
            _sortTracks();
            renderTracks(state.filteredTracks, "library");
            renderSearchSuggestions(q);
            return;
          }
          // No playlist name match — fall through to track-level search
        }

        const results = [];
        for (const entry of state.searchIndex || []) {
          const fields = fieldOrder.map((f) => entry[f] || "");
          const tier = exactMatchTier(fields, q);
          if (tier !== null) results.push({ track: entry.track, tier });
        }
        // Sort by tier (priority) then original track order
        results.sort((a, b) => a.tier - b.tier);
        state.filteredTracks = results.map((r) => r.track);
      }
      _sortTracks();
      if (
        state.activeNavSection === "albums" ||
        state.activeNavSection === "artists"
      ) {
        // SEARCH SCROLL-TO-TOP FIX
        // When the user types in search, we must ALWAYS land on the first
        // matching card.  Previously, if the user had visited the section,
        // clicked into a detail view, and come back (which saves scroll
        // position via _saveSectionScroll), the saved position would
        // STILL be present in _sectionScrollPos when the search re-rendered.
        // That triggered _beginScrollRestore → _finishScrollRestore inside
        // renderAlbums/renderArtists, snapping the view back to the OLD
        // scroll position — landing the user mid-list (or past the end of
        // the now-shorter search results), so the first match was off-screen.
        //
        // Fix: delete the saved scroll position BEFORE re-rendering so
        // hasSavedScroll returns false inside renderAlbums/renderArtists,
        // which lets renderSectionSurface reset scrollTop = 0 normally.
        // Then belt-and-suspenders: force scrollTop = 0 on the next frame
        // in case chunked rendering or async image loads shifted it.
        _sectionScrollPos.delete(state.activeNavSection);
        const renderFn =
          state.activeNavSection === "albums" ? renderAlbums : renderArtists;
        _reRenderPanel(state.activeNavSection, renderFn);
        requestAnimationFrame(() => {
          const area = $("track-area");
          if (area) area.scrollTop = 0;
        });
      } else {
        renderTracks(state.filteredTracks, "library");
      }
      renderSearchSuggestions(q);
    }, 90);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      input.value = "";
      input.dispatchEvent(new Event("input"));
      closeSearchSuggestions();
    }
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".sidebar-search")) closeSearchSuggestions();
  });
}

function closeSearchSuggestions() {
  document.querySelector(".search-suggestions")?.remove();
}

function renderSearchSuggestions(q) {
  closeSearchSuggestions();
  if (!q) return;
  const host = document.querySelector(".sidebar-search");
  if (!host) return;
  const suggestions = state.filteredTracks.slice(0, 6);
  if (!suggestions.length) return;
  const box = document.createElement("div");
  box.className = "search-suggestions";
  suggestions.forEach((track) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.innerHTML = `<span>${escapeHtml(track.title || "Unknown")}</span><small>${escapeHtml(getArtistText(track))} • ${escapeHtml(track.album || "Unknown Album")}</small>`;
    btn.addEventListener("click", () => {
      $("search-input").value = track.title || "";
      state.filteredTracks = [track];
      renderTracks(state.filteredTracks, "library");
      closeSearchSuggestions();
    });
    box.appendChild(btn);
  });
  host.appendChild(box);
}

// ─── Tabs ─────────────────────────────────────────────────────────
function _wireTabs() {
  $$(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      $$(".tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      state.currentTab = tab.dataset.tab;
      // Future: filter by albums/artists
    });
  });
}

// ─── Sort ─────────────────────────────────────────────────────────
function _wireSort() {
  const trigger = $("sort-trigger");
  const dropdown = $("sort-dropdown");
  const menu = $("sort-menu");
  const currentText = $("sort-current");

  if (!trigger) return;

  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdown.classList.toggle("open");
  });

  document.addEventListener("click", () => {
    dropdown.classList.remove("open");
  });

  const items = menu.querySelectorAll(".dropdown-item");
  // Sync UI dropdown label with restored state.sortKey
  if (state.sortKey) {
    const activeItem = Array.from(items).find(
      (i) => i.dataset.value === state.sortKey,
    );
    if (activeItem) {
      items.forEach((i) => i.classList.remove("active"));
      activeItem.classList.add("active");
      if (currentText) currentText.textContent = activeItem.textContent;
    }
  }

  items.forEach((item) => {
    item.addEventListener("click", () => {
      const val = item.dataset.value;
      if (val === state.sortKey) {
        // Same item clicked again — toggle sort direction
        state.sortAsc = !state.sortAsc;
      } else {
        // Different item — set new sort key with default direction
        items.forEach((i) => i.classList.remove("active"));
        item.classList.add("active");
        if (currentText) currentText.textContent = item.textContent;
        state.sortKey = val;
        if (val === "dateAdded") {
          state.sortAsc = false; // Newest first
        } else {
          state.sortAsc = true;
        }
      }

      saveSetting("sortKey", state.sortKey);
      saveSetting("sortAsc", state.sortAsc);
      _sortTracks();
      renderTracks(state.filteredTracks, "library");
    });
  });
}

function _sortTracks() {
  const key = state.sortKey;
  state.filteredTracks.sort((a, b) => {
    let va = a[key];
    let vb = b[key];
    if (va === undefined || va === null) va = "";
    if (vb === undefined || vb === null) vb = "";

    // Numeric comparison for duration, year, trackNumber, bitrate, fileSize
    if (
      key === "duration" ||
      key === "year" ||
      key === "trackNumber" ||
      key === "bitrate" ||
      key === "fileSize" ||
      key === "sampleRate" ||
      key === "dateAdded"
    ) {
      const na = Number(va) || 0;
      const nb = Number(vb) || 0;
      if (na < nb) return state.sortAsc ? -1 : 1;
      if (na > nb) return state.sortAsc ? 1 : -1;
      return 0;
    }

    if (typeof va === "string") va = va.toLowerCase();
    if (typeof vb === "string") vb = vb.toLowerCase();
    if (va < vb) return state.sortAsc ? -1 : 1;
    if (va > vb) return state.sortAsc ? 1 : -1;
    return 0;
  });
}

// ─── Add Folder ───────────────────────────────────────────────────
// Tooltips for anything inside #sidebar are rendered as real DOM nodes
// appended to <body> (not CSS ::before pseudo-elements) so they can
// visually overflow the sidebar's scrollable, overflow-clipped bounds
// instead of being cut off at its edge. One shared portal node is
// reused and repositioned on each hover.
let _sidebarTooltipEl = null;
function _initSidebarTooltipPortal() {
  // Global portal tooltip: every [data-tooltip] in the app renders as a
  // <body>-level node (max z-index, position:fixed) so no ancestor overflow
  // or stacking context can clip or cover it. Flips below when no room above.
  let current = null;
  let timer = null;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function show(target) {
    clearTimer();
    const text = target.getAttribute("data-tooltip");
    if (!text) return;
    current = target;
    if (!_sidebarTooltipEl) {
      _sidebarTooltipEl = document.createElement("div");
      _sidebarTooltipEl.className = "sidebar-tooltip-portal";
      document.body.appendChild(_sidebarTooltipEl);
    }
    _sidebarTooltipEl.textContent = text;
    const rect = target.getBoundingClientRect();
    _sidebarTooltipEl.style.left = "0px";
    _sidebarTooltipEl.style.top = "0px";
    _sidebarTooltipEl.classList.add("visible");
    const tw = _sidebarTooltipEl.offsetWidth;
    const th = _sidebarTooltipEl.offsetHeight;
    let left = rect.left + rect.width / 2 - tw / 2;
    left = Math.max(6, Math.min(left, window.innerWidth - tw - 6));
    let top = rect.top - th - 10;
    if (top < 6) top = rect.bottom + 10;
    top = Math.max(6, Math.min(top, window.innerHeight - th - 6));
    _sidebarTooltipEl.style.left = `${left}px`;
    _sidebarTooltipEl.style.top = `${top}px`;

    // Auto-dismiss after 3s on hover so it won't interfere
    timer = setTimeout(() => {
      if (_sidebarTooltipEl) _sidebarTooltipEl.classList.remove("visible");
    }, 3000);
  }

  function hide() {
    clearTimer();
    current = null;
    if (_sidebarTooltipEl) _sidebarTooltipEl.classList.remove("visible");
  }

  document.addEventListener(
    "mouseover",
    (e) => {
      // Swap native title="" for the portal tooltip before the OS one fires.
      const tEl = e.target.closest?.("[title]");
      if (tEl && !(tEl instanceof SVGElement)) {
        const t = tEl.getAttribute("title");
        if (
          t &&
          (!tEl.hasAttribute("data-tooltip") || tEl.dataset.tipFromTitle)
        ) {
          tEl.setAttribute("data-tooltip", t);
          tEl.dataset.tipFromTitle = "1";
        }
        tEl.removeAttribute("title");
      }
      const target = e.target.closest?.("[data-tooltip]");
      if (target) show(target);
      else if (current) hide();
    },
    true,
  );
  document.addEventListener(
    "mouseout",
    (e) => {
      if (current && !current.contains(e.relatedTarget)) hide();
    },
    true,
  );
  document.addEventListener("mousedown", hide, true);
  window.addEventListener("scroll", hide, true);
  window.addEventListener("blur", hide);
}

function _wireAddFolder() {
  $("add-folder-nav").addEventListener("click", async () => {
    console.log("[Add Folder] Opening folder dialog...");
    try {
      const result = await window.novaAPI.invoke("file:open-folder-dialog");
      if (!result.success || result.canceled) return;

      const folderPath = result.folderPath;
      console.log("[Add Folder] Scanning:", folderPath);

      // Navigate to library
      $$(".nav-item").forEach((n) => n.classList.remove("active"));
      const libItem = document.querySelector('[data-section="library"]');
      libItem.classList.add("active");
      state.activeNavSection = "library";
      $("content-title").textContent = "Music";

      // Show progress
      $("scan-progress").style.display = "flex";
      $("scan-progress-bar").style.width = "0%";
      $("scan-progress-text").textContent = `Scanning ${folderPath}...`;

      const scanResult = await window.novaAPI.invoke(
        "library:scan",
        folderPath,
      );
      $("scan-progress").style.display = "none";

      if (scanResult.success) {
        console.log(
          `[Add Folder] Done: ${scanResult.newTracks} new, ${scanResult.tracks.length} total`,
        );
        // Task 4: Use partial update for small changes, full reload for large
        if (scanResult.newTracks <= 15) {
          try {
            await window.novaAPI.invoke("library:rebuild-manifest");
          } catch (_) {}
          await _partialLibraryUpdate();
        } else {
          _bustIDBThumbCache();
          await _loadLibrary();
        }
        _updateSidebarFolderInfo();
      } else {
        console.error("[Add Folder] Scan failed:", scanResult.error);
      }
    } catch (err) {
      console.error("[Add Folder] Error:", err);
      $("scan-progress").style.display = "none";
    }
  });

  // Sidebar refresh button
  // CHANGED v1.0.12: Optimized refresh — if nothing changed (no new
  // songs), skip the expensive _loadLibrary() reload. The backend now
  // returns { nothingChanged: true } when all files were cached, and
  // we skip the library reload + IDB cache bust in that case.
  // This makes the refresh button instant when users just want to
  // check for new songs but none were added.
  $("sidebar-refresh-btn")?.addEventListener("click", async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget;
    const scanFolders = Array.isArray(state.settings.scanFolders)
      ? state.settings.scanFolders
      : [];
    if (scanFolders.length === 0) return;

    btn.classList.add("spinning");
    btn.dataset.tooltip = "Refreshing...";
    $("scan-progress").style.display = "flex";
    $("scan-progress-bar").style.width = "0%";
    $("scan-progress-text").textContent = "Checking for new songs...";

    let anyChanged = false;
    try {
      for (const folderPath of scanFolders) {
        const result = await window.novaAPI.invoke("library:scan", folderPath);
        // v1.0.12: If the backend says nothing changed, skip the reload
        if (result && result.nothingChanged) {
          console.log(`[Refresh] No changes in ${folderPath}`);
        } else {
          anyChanged = true;
        }
      }
    } catch (err) {
      console.error("[Refresh] Error scanning:", err);
      anyChanged = true; // err on the side of reloading
    } finally {
      btn.classList.remove("spinning");
      btn.dataset.tooltip = "Refresh";
      $("scan-progress").style.display = "none";
    }

    // v1.0.12: Only reload the library if something actually changed.
    // When nothingChanged, the library in memory is already correct —
    // reloading it would just thrash the DOM + virtual list for no reason.
    if (anyChanged) {
      // Rebuild the binary manifest so the decoder reads fresh data
      try {
        await window.novaAPI.invoke("library:rebuild-manifest");
      } catch (err) {
        console.warn("[Refresh] Manifest rebuild failed:", err.message);
      }
      // Null the in-memory decoder so any fallback inside _partialLibraryUpdate
      // that calls _loadLibrary() re-reads the new manifest from disk.
      manifestDecoder = null;
      await _partialLibraryUpdate();
      _updateSidebarFolderInfo();
      console.log("[Refresh] Library updated (changes detected)");
    } else {
      console.log("[Refresh] No changes — skipped library reload");
    }
  });

  // Task 2: Quick refresh — append-only, new songs + cover art only.
  // Skips mtime-checking every existing file; only reads metadata for
  // files that aren't in the library yet. Finishes in ~1s for the
  // common case of zero or a few new songs.
  $("sidebar-quick-refresh-btn")?.addEventListener("click", async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget;

    // Fetch the freshest scanFolders from settings or disk
    try {
      const liveSettings = await window.novaAPI.invoke("settings:get-all");
      if (liveSettings && Array.isArray(liveSettings.scanFolders)) {
        state.settings.scanFolders = liveSettings.scanFolders;
      }
    } catch (_) {}

    // Gather all known scan folders plus root directories of any existing library tracks
    const folderSet = new Set(
      Array.isArray(state.settings.scanFolders)
        ? state.settings.scanFolders.filter(Boolean)
        : [],
    );

    // If tracks are already loaded, ensure all root music folders they came from are covered
    if (Array.isArray(state.tracks)) {
      for (const t of state.tracks) {
        if (!t.filePath) continue;
        const norm = t.filePath.replace(/\\/g, "/");
        // Match against known scan folders; if track isn't within any existing scan folder, add its dir
        let covered = false;
        for (const f of folderSet) {
          const fnorm = f.replace(/\\/g, "/").replace(/\/+$/, "");
          if (norm.startsWith(fnorm + "/") || norm === fnorm) {
            covered = true;
            break;
          }
        }
        if (!covered) {
          const lastSlash = norm.lastIndexOf("/");
          if (lastSlash > 0) {
            const dir = norm.substring(0, lastSlash);
            folderSet.add(dir.replace(/\//g, "\\"));
          }
        }
      }
    }

    const scanFolders = Array.from(folderSet);
    if (scanFolders.length === 0) return;

    btn.classList.add("spinning");
    btn.dataset.tooltip = "Checking for new songs...";

    let totalNew = 0;
    const allNewTracks = [];
    const allRemovedIds = [];
    try {
      for (const folderPath of scanFolders) {
        const result = await window.novaAPI.invoke(
          "library:quick-scan",
          folderPath,
        );
        if (result && result.success) {
          totalNew += result.newTracks || 0;
          if (Array.isArray(result.removedIds)) {
            allRemovedIds.push(...result.removedIds);
          }
          if (Array.isArray(result.addedTracks)) {
            allNewTracks.push(...result.addedTracks);
          }
          console.log(
            `[QuickRefresh] ${folderPath}: +${result.newTracks} new in ${result.elapsedMs}ms`,
          );
        } else {
          console.warn("[QuickRefresh] Failed for", folderPath, result?.error);
        }
      }
    } catch (err) {
      console.error("[QuickRefresh] Error:", err);
    } finally {
      btn.classList.remove("spinning");
      btn.dataset.tooltip = "Quick refresh (new songs only)";
    }

    // Reconcile: drop ghost rows the UI holds (e.g. from a stale manifest)
    // that the backend library no longer has.
    try {
      const sync = await window.novaAPI.invoke(
        "library:partial-update",
        state.tracks.map((t) => t.id),
      );
      if (sync && sync.success && Array.isArray(sync.removedIds)) {
        for (const id of sync.removedIds) {
          if (!allRemovedIds.includes(id)) allRemovedIds.push(id);
        }
      }
    } catch (_) {}

    if (allRemovedIds.length > 0) {
      _purgeRemovedTracks(allRemovedIds);
      state.filteredTracks = [...state.tracks];
      invalidateSectionCache();
      buildSearchIndex();
      if (state.activeNavSection === "home") {
        renderHome();
      } else if (state.activeNavSection === "albums") {
        _reRenderPanel("albums", renderAlbums);
      } else if (state.activeNavSection === "artists") {
        _reRenderPanel("artists", renderArtists);
      } else if (state.activeNavSection === "playlists") {
        _reRenderPanel("playlists", renderPlaylists);
      } else {
        renderTracks(state.filteredTracks, "library");
      }
      _updateSidebarFolderInfo();
      console.log(`[QuickRefresh] Removed ${allRemovedIds.length} track(s)`);
    }

    if (totalNew > 0 && allNewTracks.length > 0) {
      // Directly inject the new tracks into the live library — no secondary
      // round-trip needed since quick-scan already returned the track objects.
      await _applyIDBThumbs(allNewTracks);
      state.tracks.push(..._dropKnownTracks(allNewTracks));
      state.filteredTracks = [...state.tracks];
      if (state.sortKey) _sortTracks(state.sortKey, state.sortAsc);
      invalidateSectionCache();
      buildSearchIndex();
      // Re-render whichever section is currently visible
      if (state.activeNavSection === "albums") {
        _reRenderPanel("albums", renderAlbums);
      } else if (state.activeNavSection === "artists") {
        _reRenderPanel("artists", renderArtists);
      } else if (state.activeNavSection === "playlists") {
        _reRenderPanel("playlists", renderPlaylists);
      } else {
        renderTracks(state.filteredTracks, "library");
      }
      for (const track of allNewTracks) _scheduleThumbnailAtlasBuild(track);
      _updateSidebarFolderInfo();
      console.log(`[QuickRefresh] Added ${totalNew} new track(s) directly`);
    } else if (totalNew > 0) {
      // Fallback: new tracks count was returned but no objects — do full reload
      await _partialLibraryUpdate();
      _updateSidebarFolderInfo();
      console.log(`[QuickRefresh] Added ${totalNew} new track(s) via fallback`);
    } else {
      console.log("[QuickRefresh] No new songs found");
    }
  });

  // Initialize folder info on load
  _updateSidebarFolderInfo();
}

/**
 * Update the sidebar folder info: show the last scanned folder name
 * and the refresh button. Only shows the last folder name (shortened).
 */
function _updateSidebarFolderInfo() {
  const infoEl = $("sidebar-folder-info");
  const nameEl = $("sidebar-folder-name");
  if (!infoEl || !nameEl) return;

  const scanFolders = Array.isArray(state.settings.scanFolders)
    ? state.settings.scanFolders
    : [];

  if (scanFolders.length === 0) {
    infoEl.style.display = "none";
    return;
  }

  // Show just the last folder name (e.g. "Music" from "C:/Users/Music")
  const lastFolder = scanFolders[scanFolders.length - 1];
  const shortName =
    lastFolder.split(/[/\\]/).filter(Boolean).pop() || lastFolder;

  nameEl.textContent = shortName;
  nameEl.title = scanFolders.join("\n");
  infoEl.style.display = "flex";
}

// ─── Scan Progress ───────────────────────────────────────────────
function _wireScanProgress() {
  if (window.novaAPI) {
    window.novaAPI.on("library:scan-progress", (data) => {
      if (state.bgScanActive) {
        // Run completely silently in background
        return;
      }
      console.log("[scan]", data.stage, data.message || "");
      const overlay = $("scan-progress");
      const bar = $("scan-progress-bar");
      const text = $("scan-progress-text");
      if (overlay) overlay.style.display = "flex";
      if (text) text.textContent = data.message || "Scanning...";
      if (bar && data.percent) bar.style.width = data.percent + "%";
      if (data.stage === "complete" || data.stage === "error") {
        setTimeout(() => {
          if (overlay) overlay.style.display = "none";
        }, 1500);
      }
    });
  }
}

// ─── Shuffle & Play ──────────────────────────────────────────────
function _wireShufflePlay() {
  $("shuffle-play-btn").addEventListener("click", () => {
    if (state.tracks.length === 0) return;
    state.shuffleEnabled = true;
    $("shuffle-btn").classList.add("active");
    const shuffled = [...state.tracks].sort(() => Math.random() - 0.5);
    state.queue = shuffled;
    state.queueIndex = 0;
    state.queueSource = null; // playing from library
    playTrack(state.queue[0]);
  });
}

// ─── Library Loading ─────────────────────────────────────────────
const _NO_COL_HEADER_SECTIONS = [
  "discovery",
  "home",
  "settings",
  "equalizer",
  "help",
];
function _colHeadersAllowed() {
  return !_NO_COL_HEADER_SECTIONS.includes(state.activeNavSection);
}
function _showSkeletonRows(count = 12) {
  const container = $("track-list");
  const headers = $("col-headers");
  if (!container) return;
  if (headers) headers.style.display = _colHeadersAllowed() ? "" : "none";
  container.className = "";
  container.innerHTML = "";
  for (let i = 0; i < count; i++) {
    const row = document.createElement("div");
    row.className = "track-skeleton-row";
    row.innerHTML = `
      <div class="skel-rect skel-thumb"></div>
      <div class="skel-rect skel-line" style="width:${55 + Math.random() * 35}%"></div>
      <div class="skel-rect skel-line" style="width:${40 + Math.random() * 30}%"></div>
      <div class="skel-rect skel-short"></div>
      <div class="skel-rect skel-line" style="width:${45 + Math.random() * 30}%"></div>
      <div class="skel-rect skel-short"></div>
      <div></div>
    `;
    container.appendChild(row);
  }
  $("content-subtitle").textContent = "";
}

// ─── Bitmap Thumbnail Atlas Builder ─────────────────────────────────
// Resizes cover art to exactly 40×40 via createImageBitmap and stores
// ImageBitmap in a Map<trackId>. drawImage from bitmap is ~5× faster
// than decoding a full-res src per row.
// Built incrementally in idle chunks so it doesn't block the UI.
async function buildThumbnailAtlas() {
  // CHANGED v2.5: Was building ALL 1127 track thumbnails → 48 seconds.
  // Now builds ONLY for visible tracks (virtual list viewport) + a
  // small buffer. The virtual list re-triggers atlas building on scroll
  // via _populateSlot → _ensureThumbInAtlas, so invisible tracks get
  // built lazily as the user scrolls.
  //
  // This cuts the initial atlas build from ~48s to ~1-2s (only ~50
  // visible tracks instead of 1127).
  const visibleTrackIds = new Set();
  if (typeof virtualList !== "undefined" && virtualList.activeSlots) {
    for (const [trackId, slot] of virtualList.activeSlots) {
      if (trackId) visibleTrackIds.add(trackId);
    }
  }

  // If the virtual list isn't active (e.g. albums/artists view), build
  // for the first 100 tracks as a reasonable default. This covers the
  // home page and album cards without building the full library.
  if (visibleTrackIds.size === 0) {
    const subset = state.tracks.slice(0, 100);
    for (const t of subset) {
      if (t._thumb || t.coverArt || t._hasCoverArt) {
        visibleTrackIds.add(t.id);
      }
    }
  }

  _atlasBuildQueue = state.tracks.filter(
    (t) =>
      visibleTrackIds.has(t.id) &&
      (t._thumb || t.coverArt || t._hasCoverArt) &&
      !thumbnailAtlas.has(t.id),
  );
  if (_atlasBuilding) return;
  _atlasBuilding = true;

  const BATCH_SIZE = 20; // thumbnails per idle tick
  while (_atlasBuildQueue.length > 0) {
    const batch = _atlasBuildQueue.splice(0, BATCH_SIZE);
    const promises = batch.map(async (track) => {
      try {
        const img = new Image();
        let thumbSrc = track._thumb || track.coverArt;
        // Handle _hasCoverArt tracks (base64 stripped, served via protocol)
        if (!thumbSrc && track._hasCoverArt) {
          thumbSrc = `nova-media://art/${encodeURIComponent(track.id)}`;
        }
        img.src =
          thumbSrc.startsWith("nova-media://") || thumbSrc.startsWith("data:")
            ? thumbSrc
            : _getCoverArtDisplayUrl(thumbSrc);
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
        });
        // Skip 1x1 transparent pixels (stale cache from protocol handler)
        // Revolutionary: Also bust the stale IDB entry so next launch doesn't hit it
        if (img.naturalWidth <= 1 || img.naturalHeight <= 1) {
          // This thumbnail is stale — the disk file was deleted or corrupted.
          // Remove from IDB so next launch re-generates it.
          _idbSet(`batch96::${track.id}`, null);
          delete track._thumb;
          return;
        }
        // Center-crop to square then resize — preserves aspect ratio (no pinching)
        const sw = img.naturalWidth;
        const sh = img.naturalHeight;
        const side = Math.min(sw, sh);
        const sx = Math.floor((sw - side) / 2);
        const sy = Math.floor((sh - side) / 2);
        const bitmap = await createImageBitmap(img, sx, sy, side, side, {
          resizeWidth: THUMBNAIL_SIZE,
          resizeHeight: THUMBNAIL_SIZE,
          resizeQuality: "medium",
        });
        thumbnailAtlas.set(track.id, bitmap);
      } catch (_) {
        // Skip failed thumbnails — fall back to <img> tag
      }
    });
    await Promise.all(promises);
    // Yield to the main thread between batches
    await new Promise((r) => requestIdleCallback(r, { timeout: 50 }));
  }

  _atlasBuilding = false;

  // Re-render visible rows now that bitmaps are available
  if (
    state.activeNavSection === "library" ||
    state.activeNavSection === "queue"
  ) {
    // Force all active slots to be repopulated so bitmap canvases are drawn
    for (const [trackId, slot] of virtualList.activeSlots) {
      slot._trackId = null; // mark dirty so _populateSlot runs
    }
    virtualList.lastStart = -1;
    virtualList.lastEnd = -1;
    renderVirtualRows();
  }
}

/**
 * Ensure a single track's thumbnail bitmap exists in the atlas.
 * Called from _populateSlot when a track scrolls into view but its
 * bitmap isn't built yet. Builds the bitmap ASYNCHRONOUSLY, then
 * re-draws the canvas on any visible slot for that track.
 *
 * CHANGED v2.7: This function was referenced in comments but never
 * actually existed — that was the root cause of the scroll stutter.
 * Tracks scrolled into view with no bitmap → fell back to <img loading="lazy">
 * → async image load → blank space → image popped in later.
 *
 * Now: _populateSlot renders a placeholder canvas immediately (sync),
 * then calls this function which builds the bitmap async and draws it
 * to the canvas when ready. The user sees a placeholder for ~10-30ms
 * instead of blank space, then the bitmap appears.
 *
 * @param {Object} track
 */
const _thumbBuildInFlight = new Set(); // trackIds currently being built

// Per-track thumbnail fetch deduplication map: trackId → Promise
const _thumbFetchInFlight = new Map();

function _scheduleThumbnailAtlasBuild(track) {
  try {
    const p = _ensureThumbInAtlas(track);
    if (p && p.catch) p.catch(() => {});
  } catch (_) {}
}

async function _ensureThumbInAtlas(track) {
  if (!track) return;
  if (thumbnailAtlas.has(track.id)) return; // already built
  if (_thumbBuildInFlight.has(track.id)) return; // already building

  // If the track has no art flags at all, try fetching it on-demand from
  // the main process (covers tracks whose WebP thumb is on disk but whose
  // _thumb field was never populated because the bg scan was disabled).
  if (!(track._thumb || track.coverArt || track._hasCoverArt)) {
    // Deduplicate: don't fire multiple IPC calls for the same track
    if (!_thumbFetchInFlight.has(track.id)) {
      const fetchP = (async () => {
        try {
          const res = await window.novaAPI.invoke("coverart:get-thumb", {
            trackId: track.id,
            size: 128,
          });
          if (res?.success && res.url) {
            track._thumb = res.url;
            TrackThumbHandler.resolveSync(track); // warm hot-cache + stub
            // Now that _thumb is set, kick off atlas build
            _ensureThumbInAtlas(track);
          }
        } catch (_) {
          // Main process has no thumb for this track — leave blank
        } finally {
          _thumbFetchInFlight.delete(track.id);
        }
      })();
      _thumbFetchInFlight.set(track.id, fetchP);
    }
    return; // nothing to draw yet — will re-enter when _thumb is set
  }

  _thumbBuildInFlight.add(track.id);

  try {
    const img = new Image();
    // v1.1.0 — Resolve via TrackThumbHandler so the URL is the track's OWN
    // per-track cover (not an album-shared URL). The handler also caches
    // the resolved URL permanently in IDB so future renders skip this work.
    let thumbSrc = TrackThumbHandler.resolveSync(track);
    if (!thumbSrc) {
      // Fallbacks (shouldn't normally be hit — _resolveCoverArtSrc covers
      // _hasCoverArt / coverArt / _thumb — but kept for safety).
      thumbSrc = track._thumb || track.coverArt;
      if (!thumbSrc && track._hasCoverArt) {
        thumbSrc = `nova-media://art/${encodeURIComponent(track.id)}`;
      }
    }
    if (!thumbSrc) return; // nothing to load
    img.src =
      thumbSrc.startsWith("nova-media://") || thumbSrc.startsWith("data:")
        ? thumbSrc
        : _getCoverArtDisplayUrl(thumbSrc);

    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
    });

    // Skip 1x1 transparent pixels (stale cache)
    if (img.naturalWidth <= 1 || img.naturalHeight <= 1) {
      _idbSet(`batch96::${track.id}`, null);
      delete track._thumb;
      // v1.1.0 — Also invalidate the per-track thumb cache so we re-resolve next time.
      TrackThumbHandler.invalidate(track.id);
      return;
    }

    // Center-crop to square then resize
    const sw = img.naturalWidth;
    const sh = img.naturalHeight;
    const side = Math.min(sw, sh);
    const sx = Math.floor((sw - side) / 2);
    const sy = Math.floor((sh - side) / 2);
    const bitmap = await createImageBitmap(img, sx, sy, side, side, {
      resizeWidth: THUMBNAIL_SIZE,
      resizeHeight: THUMBNAIL_SIZE,
      resizeQuality: "medium",
    });

    thumbnailAtlas.set(track.id, bitmap);

    // ── Re-draw canvas on any visible slot for this track ──
    // The slot may have been recycled for a different track by now,
    // so we check slot._trackId === track.id before drawing.
    const slot = virtualList.activeSlots.get(track.id);
    if (slot && slot._trackId === track.id) {
      const canvas = slot.querySelector(".track-thumb-canvas");
      if (canvas) {
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0, THUMB_DPR * 42, THUMB_DPR * 42);
        // v1.1.1 — Mark canvas as ready so the fallback <img> knows to fade out.
        canvas.dataset.bitmapReady = "true";
        // Hide the fallback <img> (if any) now that the bitmap is drawn.
        const fallbackImg = slot.querySelector(".track-thumb-fallback-img");
        if (fallbackImg) fallbackImg.style.opacity = "0";
      } else {
        // The slot was rendered with an <img> fallback (no canvas).
        // Re-populate it so the canvas is created and the bitmap drawn.
        const idx = parseInt(slot.dataset.idx, 10);
        if (!isNaN(idx) && virtualList.items[idx] === track) {
          _populateSlot(slot, track, idx);
        }
      }
    }
  } catch (_) {
    // Skip failed thumbnails — fall back to <img> tag (already rendered)
  } finally {
    _thumbBuildInFlight.delete(track.id);
  }
}

// ─── Exhaustive Cover Art Search ──────────────────────────────────
// Searches for sidecar thumbnails in the audio file's directory, then
// falls back to free online APIs (iTunes → Deezer) for missing covers.
// This runs after library load and progressively fills in missing art.

const COVER_ART_FILENAMES = [
  // Common sidecar cover art filenames (case-insensitive)
  "cover.jpg",
  "cover.jpeg",
  "cover.png",
  "cover.webp",
  "cover.gif",
  "folder.jpg",
  "folder.jpeg",
  "folder.png",
  "albumart.jpg",
  "albumart.jpeg",
  "albumart.png",
  "album.jpg",
  "album.jpeg",
  "album.png",
  "front.jpg",
  "front.jpeg",
  "front.png",
  "artwork.jpg",
  "artwork.jpeg",
  "artwork.png",
  "thumb.jpg",
  "thumb.jpeg",
  "thumb.png",
  ".folder.png",
  ".folder.jpg",
  // Windows Media Player style
  "albumart_{*}_large.jpg",
  "albumart_{*}_small.jpg",
  // Generic
  "art.jpg",
  "art.jpeg",
  "art.png",
  "thumbnail.jpg",
  "thumbnail.jpeg",
  "thumbnail.png",
];

const _coverArtSearchCache = new Map(); // trackId → string (data:URL or http URL) | null (searched, not found)
const _onlineArtQueue = []; // tracks needing online lookup
let _onlineArtRunning = false;

/**
 * Try to find a sidecar cover art file in the same directory as the track.
 * Called via IPC to the main process which has filesystem access.
 * Probes once whether the IPC handler exists; if not, skips silently.
 */
let _sidecarIpcAvailable = undefined; // undefined=not probed, true/false
async function _findSidecarCoverArt(track) {
  if (!track.filePath) return null;
  if (_coverArtSearchCache.has(track.id))
    return _coverArtSearchCache.get(track.id);

  // Probe once whether the IPC handler exists in the main process
  if (_sidecarIpcAvailable === undefined) {
    try {
      await window.novaAPI.invoke("coverart:find-sidecar", "__probe__");
      _sidecarIpcAvailable = true;
    } catch (e) {
      _sidecarIpcAvailable = false;
      console.info(
        "[CoverArt] sidecar IPC not available — skipping filesystem search. Online APIs will be used instead.",
      );
    }
  }

  if (_sidecarIpcAvailable) {
    try {
      const result = await window.novaAPI.invoke(
        "coverart:find-sidecar",
        track.filePath,
      );
      if (result && result.coverArt) {
        _coverArtSearchCache.set(track.id, result.coverArt);
        return result.coverArt;
      }
    } catch (_) {
      // Handler existed but this particular call failed — skip silently
    }
  }

  // Mark as searched-but-not-found so we don't retry
  _coverArtSearchCache.set(track.id, null);
  return null;
}

/**
const _albumArtCache = new Map(); // "artist::album" → url promise

async function _searchiTunesArt(track) {
  const artist = (Array.isArray(track.artist) ? track.artist[0] : track.artist) || "";
  const album = track.album && track.album !== "Unknown Album" ? track.album : "";
  const query = (album ? `${artist} ${album}` : `${artist} ${track.title || ""}`).trim();
  if (!query) return null;
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=album&limit=5&media=music`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data.results || !data.results.length) return null;
    const exact = data.results.find(r =>
      r.artworkUrl100 && album &&
      r.collectionName?.toLowerCase().includes(album.toLowerCase())
    );
    const hit = exact || data.results.find(r => r.artworkUrl100);
    if (hit) return hit.artworkUrl100.replace("100x100bb", "3000x3000bb").replace("100x100", "3000x3000");
  } catch (_) {}
  return null;
}

async function _searchDeezerArt(track) {
  const artist = (Array.isArray(track.artist) ? track.artist[0] : track.artist) || "";
  const album = track.album && track.album !== "Unknown Album" ? track.album : "";
  const query = (album ? `${artist} ${album}` : `${artist} ${track.title || ""}`).trim();
  if (!query || query.length < 3) return null;
  try {
    const url = `https://api.deezer.com/search/album?q=${encodeURIComponent(query)}&limit=3`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (data.data && data.data.length > 0)
      return data.data[0].cover_xl || data.data[0].cover_big || data.data[0].cover_medium || null;
  } catch (_) {}
  return null;
}

/**
 * v1.1.4 — Build a search-optimized track object for iTunes/Deezer queries.
 *
 * For YouTube rips parsed via _fallbackMetadata (underscored filenames like
 * don_toliver_high_unreleased__yaxBLgIoHuI_140.mp3), the track has:
 *   artist = "Unknown Artist"
 *   title  = "Don Toliver High (Unreleased)"
 *   album  = "Unknown Album"
 *
 * Searching iTunes with "Unknown Artist" returns no results. This function
 * splits the title into artist + title tokens so the search has a fighting
 * chance. Heuristic:
 *   - If artist is "Unknown Artist" AND the title has 2+ words, take the
 *     first 1-2 words as the artist and the rest as the title.
 *   - Strip parenthetical annotations like "(Unreleased)", "(Official)",
 *     "(Lyrics)" from the search title.
 *   - Keep the original track as fallback if parsing fails.
 *
 * @param {Object} track
 * @returns {Object} a track-like object with {artist, title, album} optimized for search
 */
function _buildSearchTrack(track) {
  if (!track) return track;
  const artist = (track.artist || "").trim();
  const title = (track.title || "").trim();
  // Only re-parse if artist is unknown/empty
  if (
    artist &&
    artist.toLowerCase() !== "unknown artist" &&
    artist.length > 1
  ) {
    return track;
  }
  // Need at least 2 words in the title to split
  const tokens = title.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return track;
  // Heuristic: take first 1-2 tokens as artist.
  // If the first token is a common single-word artist name pattern
  // (e.g. "Drake", "Beyonce"), take just 1. Otherwise take 2.
  // We can't know for sure, so default to 2 tokens for "First Last" names.
  let artistTokens, titleTokens;
  if (tokens.length >= 3) {
    artistTokens = tokens.slice(0, 2);
    titleTokens = tokens.slice(2);
  } else {
    // 2 tokens: assume "Artist Title" (one-word artist)
    artistTokens = tokens.slice(0, 1);
    titleTokens = tokens.slice(1);
  }
  const searchArtist = artistTokens.join(" ");
  // Strip parenthetical annotations from the search title
  let searchTitle = titleTokens
    .join(" ")
    .replace(/\s*\([^)]*\)\s*/g, "")
    .trim();
  if (!searchTitle) searchTitle = titleTokens.join(" ");
  return {
    ...track,
    artist: searchArtist,
    title: searchTitle,
    album: track.album === "Unknown Album" ? "" : track.album,
  };
}

/**
 * Progressive cover art resolver:
 * 1. If track already has coverArt → done
 * 2. Search filesystem for sidecar files (folder.jpg, cover.jpg, etc.)
 * 3. Search iTunes API
 * 4. Search Deezer API
 * Updates track.coverArt in-place and refreshes the visible row.
 */
async function _resolveCoverArt(track) {
  if (!track || !window.novaAPI) return;
  if (!track.coverArt && track._hasCoverArt) {
    track.coverArt = `nova-media://art/${encodeURIComponent(track.id)}${track._coverVer ? `?v=${track._coverVer}` : ""}`;
    _applyCoverArtToTrack(track);
    return;
  }
  if (track.coverArt) return;
  if (_coverArtSearchCache.get(track.id) === null) return;
  // Backend does strict local → album sibling → verified online (artist/title/duration matched)
  try {
    const res = await window.novaAPI.invoke("coverart:refill-track", {
      trackId: track.id,
      force: false,
      auto: true,
    });
    if (res?.success && res.coverArt) {
      track.coverArt = res.coverArt;
      track._hasCoverArt = true;
      _applyCoverArtToTrack(track);
      return;
    }
  } catch (_) {}
  _coverArtSearchCache.set(track.id, null);
}

/**
 * Robust per-track cover art refill.
 * Calls coverart:refill-track IPC (validates real image, searches filesystem + iTunes/Deezer).
 * force=true clears existing art first (from actions menu "Refill Cover Art").
 */
function _showCoverArtToast(msg, ms = 3200) {
  const existing = document.querySelector(".action-toast");
  if (existing) existing.remove();
  const toast = document.createElement("div");
  toast.className = "action-toast";
  toast.innerHTML = `<span class="action-toast-title" style="max-width:70vw">${escapeHtml(msg)}</span>`;
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add("visible"));
  setTimeout(() => {
    toast.classList.remove("visible");
    setTimeout(() => toast.remove(), 300);
  }, ms);
}

async function _refillTrackCoverArt(track, force = false, pick = false) {
  if (!track || !window.novaAPI) return;
  _showCoverArtToast(
    pick
      ? "Choose an image…"
      : `Searching cover art for "${track.title || "track"}"…`,
    30000,
  );
  const rows = document.querySelectorAll(`[data-track-id="${track.id}"]`);
  rows.forEach((r) => (r.style.opacity = "0.5"));
  try {
    const res = await window.novaAPI.invoke(
      pick ? "coverart:pick-file" : "coverart:refill-track",
      { trackId: track.id, force },
    );
    if (res?.cancelled) {
      _showCoverArtToast("Cancelled");
    } else if (!res?.success) {
      _showCoverArtToast(res?.error || "Cover art refill failed");
    } else if (res.coverArt && res.changed) {
      const m = res.matched
        ? ` (${res.matched.artist} – ${res.matched.title})`
        : "";
      _showCoverArtToast(
        res.source === "online"
          ? res.provider
            ? `Cover from ${res.provider === "youtube-music" ? "YouTube Music" : "YouTube"} ✓${m}`
            : `Cover found online ✓${m}`
          : "Cover art updated ✓",
      );
    } else if (res.coverArt) {
      _showCoverArtToast(
        res.note
          ? "No better match found — kept current art"
          : "Cover art verified ✓",
      );
    } else {
      _showCoverArtToast(
        res.cleared
          ? "Bad cover removed — no verified match found"
          : "No verified cover art found",
      );
    }
    if (res?.meta) {
      for (const t of [
        state.tracks.find((x) => x.id === track.id),
        state.currentTrack?.id === track.id ? state.currentTrack : null,
      ])
        if (t) Object.assign(t, res.meta, { _userEdited: true });
      _repaintTrackRow(track.id);
      _showCoverArtToast(`Filled ${Object.keys(res.meta).join(", ")} ✓`);
    }
  } catch (err) {
    console.error("[RefillArt]", err);
    _showCoverArtToast("Cover art refill error");
  } finally {
    rows.forEach((r) => (r.style.opacity = ""));
  }
}

// Backend pushes every cover change (refill, repair, manual pick, audit)
function _onCoverArtUpdated({ trackId, coverArt, version } = {}) {
  if (!trackId) return;
  thumbnailAtlas.delete(trackId);
  _idbSet(`batch96::${trackId}`, null);
  _trackThumbHot.delete(trackId);
  delete _trackThumbPatchPending[trackId];
  _idbSet(`trackThumb::${trackId}`, null);
  _coverArtSearchCache.delete(trackId);
  const t = (state.tracks || []).find((x) => x.id === trackId);
  if (!t) return;
  t._coverVer = version;
  _invalidatePlaylistCollagesForTrack(trackId);
  if (coverArt) {
    t.coverArt = coverArt;
    t._hasCoverArt = true;
    _applyCoverArtToTrack(t);
  } else {
    t.coverArt = null;
    t._hasCoverArt = false;
    _repaintTrackRow(trackId);
  }
}

// Rebuild one visible row in place (renderVirtualRows skips already-active slots)
function _repaintTrackRow(trackId) {
  const slot = virtualList.activeSlots.get(trackId);
  if (!slot) return;
  const i = parseInt(slot.dataset.idx, 10);
  const t = virtualList.items[i];
  if (t && t.id === trackId) {
    _populateSlot(slot, t, i);
    slot._trackId = trackId;
  }
}

/**
 * Batch refill all missing cover art in the library.
 * Called from Settings → "Refill Thumbnails" button.
 */
async function _refillAllCoverArt(btn) {
  if (!window.novaAPI) return;
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Scanning…";

  // Listen for per-track progress
  const progressHandler = (data) => {
    if (data && data.total > 0) {
      btn.textContent = `Filling… ${data.filled}/${data.total}`;
    }
  };
  window.novaAPI.on?.("coverart:refill-progress", progressHandler);

  try {
    const res = await window.novaAPI.invoke("coverart:refill-all", {
      force: false,
    });
    if (res?.success) {
      _showCoverArtToast(
        `Cover art done — ${res.filled} filled, ${res.repaired || 0} bad removed, ${res.skipped} unmatched${res.cancelled ? " (cancelled)" : ""}`,
      );
      // Re-resolve art for tracks that got filled
      if (res.filled > 0 && state.tracks) {
        for (const t of state.tracks) {
          if (!t.coverArt && !t._hasCoverArt) continue;
          _coverArtSearchCache.delete(t.id);
          _applyCoverArtToTrack(t);
        }
      }
    } else {
      _showCoverArtToast("Refill failed: " + (res?.error || "unknown error"));
    }
  } catch (err) {
    _showCoverArtToast("Refill error");
  } finally {
    window.novaAPI.off?.("coverart:refill-progress", progressHandler);
    btn.disabled = false;
    btn.textContent = origText;
  }
}

/** Invalidate collage caches for all playlists that contain the given track. */
function _invalidatePlaylistCollagesForTrack(trackId) {
  for (const playlist of state.playlists) {
    if (playlist.tracks && playlist.tracks.includes(trackId)) {
      _invalidateCollageCache(playlist.id);
    }
  }
}

/**
 * Get a displayable URL for a cover art path.
 * Uses protocol URLs for file paths (faster, natively cached by browser).
 * Returns data: URIs as-is.
 */
function _getCoverArtDisplayUrl(coverArtPath) {
  if (!coverArtPath) return "";
  if (coverArtPath.startsWith("data:")) return coverArtPath;
  // Already a protocol URL (nova-media://art/ or nova-media://cover/) — return as-is
  if (coverArtPath.startsWith("nova-media://")) return coverArtPath;
  // File path → protocol URL for native browser caching
  return `nova-media://cover/${encodeURIComponent(coverArtPath)}`;
}

/**
 * Apply a newly found coverArt to the track's visible row + now-playing UI.
 */
function _applyCoverArtToTrack(track) {
  // Rebuild thumbnail atlas entry
  if (track.coverArt) {
    const displayUrl = _getCoverArtDisplayUrl(track.coverArt);
    const img = new Image();
    img.src = displayUrl;
    img.onload = async () => {
      try {
        const sw2 = img.naturalWidth;
        const sh2 = img.naturalHeight;
        const side2 = Math.min(sw2, sh2);
        const sx2 = Math.floor((sw2 - side2) / 2);
        const sy2 = Math.floor((sh2 - side2) / 2);
        const bitmap = await createImageBitmap(img, sx2, sy2, side2, side2, {
          resizeWidth: THUMBNAIL_SIZE,
          resizeHeight: THUMBNAIL_SIZE,
          resizeQuality: "medium",
        });
        thumbnailAtlas.set(track.id, bitmap);
      } catch (_) {}
      _repaintTrackRow(track.id);
      // Also refresh now-playing UI if this is the active track
      if (state.currentTrack && state.currentTrack.id === track.id) {
        const artIdx = getArtIndex(track);
        $("np-art").innerHTML =
          `<img src="${displayUrl}" alt="Cover Art" style="width:100%;height:100%;object-fit:cover;display:block;border:none;outline:none;" />`;
        $("np-art")
          .querySelector("img")
          ?.addEventListener(
            "error",
            () => {
              $("np-art").innerHTML =
                `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
            },
            { once: true },
          );
        $("ov-art").innerHTML =
          `<img src="${displayUrl}" alt="Cover Art" style="width:100%;height:100%;object-fit:cover;display:block;border:none;outline:none;" />`;
        $("ov-art")
          .querySelector("img")
          ?.addEventListener(
            "error",
            () => {
              $("ov-art").innerHTML =
                `<div class="art-placeholder art-${artIdx}" style="font-size:56px">&#127925;</div>`;
            },
            { once: true },
          );
        $("ov-mini-art").innerHTML =
          `<img src="${displayUrl}" alt="Cover Art" style="width:100%;height:100%;object-fit:cover;display:block;border:none;outline:none;" />`;
        $("ov-mini-art")
          .querySelector("img")
          ?.addEventListener(
            "error",
            () => {
              $("ov-mini-art").innerHTML =
                `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
            },
            { once: true },
          );
        const floatArt = $("np-float-art");
        if (floatArt) {
          floatArt.innerHTML = `<img src="${displayUrl}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;border-radius:10px;border:none;outline:none;">`;
          floatArt.querySelector("img")?.addEventListener(
            "error",
            () => {
              floatArt.innerHTML = `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
            },
            { once: true },
          );
        }
        _setNpBg(track);
      }
    };
  }

  // Warm cache
  warmCoverArt(track);

  // Update album/artist group caches if cover was missing
  invalidateSectionCache();
}

/**
 * Batch-resolve missing cover art for all tracks in the library.
 * Runs incrementally with idle yields to avoid blocking the UI.
 */
async function resolveMissingCoverArt() {
  // Revolutionary: Only resolve for tracks that genuinely have NO art.
  // Since library:get-all now preserves file paths, tracks with coverArt don't need resolving.
  // Also skip tracks marked with _hasCoverArt (base64 art stripped but exists in SQLite).
  const tracksNeedingArt = state.tracks.filter(
    (t) => !t.coverArt && !t._hasCoverArt && !_coverArtSearchCache.has(t.id),
  );
  if (tracksNeedingArt.length === 0) return;

  console.log(
    `[CoverArt] Resolving ${tracksNeedingArt.length} missing thumbnails...`,
  );
  const BATCH_SIZE = 8;

  for (let i = 0; i < tracksNeedingArt.length; i += BATCH_SIZE) {
    const batch = tracksNeedingArt.slice(i, i + BATCH_SIZE);
    await Promise.allSettled(batch.map((t) => _resolveCoverArt(t)));
    // Yield to main thread between batches
    await new Promise((r) => requestIdleCallback(r, { timeout: 80 }));
  }

  console.log(
    `[CoverArt] Done. ${state.tracks.filter((t) => t.coverArt).length}/${state.tracks.length} tracks now have artwork.`,
  );
}

// ─── Exhaustive Cover Art Audit for Artists & Albums ─────────────
// After all other resolution methods (sidecar, iTunes, Deezer) have run,
// this audit checks every artist and album card. If any card still has
// no coverArt, it triggers a deep filesystem search using the new
// coverart:exhaustive-search IPC handler, which searches:
//   - ALL image files in the track's directory (not just common names)
//   - .novaart sidecar files
//   - Parent directories (up to 3 levels)
//   - Subdirectories (1 level deep)
// Goal: ALWAYS display cover art. Never show a blank card if there's
// an image file anywhere nearby in the filesystem.

const _exhaustiveSearchCache = new Map(); // "dir1::dir2" → coverArt path | null
let _exhaustiveSearchRunning = false;

/**
 * Exhaustive filesystem search for a single track.
 * Used in _resolveCoverArt() before going to online APIs.
 */
async function _exhaustiveSearchForTrack(track) {
  if (!track.filePath || !window.novaAPI) return null;
  const cacheKey = track.filePath;
  if (_exhaustiveSearchCache.has(cacheKey)) {
    return _exhaustiveSearchCache.get(cacheKey);
  }
  try {
    const result = await window.novaAPI.invoke("coverart:exhaustive-search", [
      track.filePath,
    ]);
    if (result && result.success && result.coverArt) {
      _exhaustiveSearchCache.set(cacheKey, result.coverArt);
      return result.coverArt;
    }
  } catch (_) {}
  _exhaustiveSearchCache.set(cacheKey, null);
  return null;
}

/**
 * Run exhaustive filesystem search for ALL artist/album groups missing cover art.
 * Called automatically after section rendering. Runs in idle batches.
 *
 * CHANGED v2.5: Added debounce wrapper. The audit was being called 4+
 * times in rapid succession (once per bg-queue + once per tab navigation
 * to albums/artists). The _exhaustiveSearchRunning flag prevented
 * concurrent execution, but each call still did the "collect groups
 * needing art" scan. Now all calls within 2 seconds collapse into one.
 */
let _exhaustiveAuditDebounceTimer = null;
let _exhaustiveAuditPending = false;

function _exhaustiveCoverArtAuditDebounced() {
  // If a call is already pending, don't schedule another
  if (_exhaustiveAuditPending) return;
  _exhaustiveAuditPending = true;
  if (_exhaustiveAuditDebounceTimer)
    clearTimeout(_exhaustiveAuditDebounceTimer);
  _exhaustiveAuditDebounceTimer = setTimeout(() => {
    _exhaustiveAuditPending = false;
    _exhaustiveAuditDebounceTimer = null;
    _exhaustiveCoverArtAudit().catch(() => {});
  }, 2000); // 2-second debounce window
}

async function _exhaustiveCoverArtAudit() {
  if (_exhaustiveSearchRunning) return;
  _exhaustiveSearchRunning = true;

  try {
    // Collect groups that need cover art
    const groupsNeedingArt = [];

    // Check album groups
    const albums = getAlbumGroups();
    for (const album of albums) {
      if (!album.coverArt) {
        groupsNeedingArt.push({ type: "album", group: album });
      }
    }

    // Check artist groups
    const artists = getArtistGroups();
    for (const artist of artists) {
      if (!artist.coverArt) {
        groupsNeedingArt.push({ type: "artist", group: artist });
      }
    }

    if (groupsNeedingArt.length === 0) {
      console.log(
        "[ExhaustiveAudit] All cards have cover art. No search needed.",
      );
      return;
    }

    console.log(
      `[ExhaustiveAudit] ${groupsNeedingArt.length} groups missing cover art — starting deep filesystem search...`,
    );

    const BATCH_SIZE = 4; // Keep small — filesystem I/O can be heavy
    let patchedCount = 0;

    for (let i = 0; i < groupsNeedingArt.length; i += BATCH_SIZE) {
      const batch = groupsNeedingArt.slice(i, i + BATCH_SIZE);
      await Promise.allSettled(
        batch.map(async ({ type, group }) => {
          try {
            const coverArtPath = await _exhaustiveSearchForGroup(group);
            if (coverArtPath) {
              group.coverArt = coverArtPath;
              // Find the track that provided this art and set the trackId
              const trackWithFile = group.tracks.find((t) => t.filePath);
              if (trackWithFile) {
                group._coverArtTrackId = trackWithFile.id;
              }
              // Also update all tracks in this group that have no coverArt
              for (const t of group.tracks) {
                if (!t.coverArt) {
                  t.coverArt = coverArtPath;
                }
              }
              // Immediately patch the live DOM card if it's on screen
              const didPatch = _patchLiveCard(group);
              if (didPatch) patchedCount++;
              console.log(
                `[ExhaustiveAudit] Found cover for ${type} "${group.album || group.artist}": ${coverArtPath.split(/[/\\]/).pop()}`,
              );
            }
          } catch (_) {}
        }),
      );
      // Yield to main thread between batches
      await new Promise((r) => requestIdleCallback(r, { timeout: 100 }));
    }

    // Refresh section caches so future navigations get the art immediately
    invalidateSectionCache();

    console.log(
      `[ExhaustiveAudit] Done. Patched ${patchedCount} live cards. Remaining blank: ${groupsNeedingArt.filter((g) => !g.group.coverArt).length}/${groupsNeedingArt.length}`,
    );
  } finally {
    _exhaustiveSearchRunning = false;
  }
}

/**
 * Exhaustive filesystem search for a single group (album or artist).
 * Tries all track filePaths in the group, plus deduplicates by directory.
 */
async function _exhaustiveSearchForGroup(group) {
  if (!window.novaAPI) return null;

  // Collect all unique filePaths from the group's tracks
  const filePaths = group.tracks.map((t) => t.filePath).filter(Boolean);

  if (filePaths.length === 0) return null;

  // Create a dedupe key from the unique directories
  const dirs = [
    ...new Set(filePaths.map((fp) => fp.split(/[/\\]/).slice(0, -1).join("/"))),
  ];
  const cacheKey = dirs.sort().join("::");

  if (_exhaustiveSearchCache.has(cacheKey)) {
    return _exhaustiveSearchCache.get(cacheKey);
  }

  try {
    const result = await window.novaAPI.invoke(
      "coverart:exhaustive-search",
      filePaths,
    );
    if (result && result.success && result.coverArt) {
      _exhaustiveSearchCache.set(cacheKey, result.coverArt);
      return result.coverArt;
    }
  } catch (_) {}

  _exhaustiveSearchCache.set(cacheKey, null);
  return null;
}

/**
 * Check all art-placeholder elements currently in the DOM and patch them
 * if their backing data group now has coverArt (found by exhaustive search).
 * Uses data-card-key for reliable matching (not fragile title text).
 */
function _auditCardImages() {
  const placeholders = document.querySelectorAll(".art-placeholder");
  if (placeholders.length === 0) return;

  for (const placeholder of placeholders) {
    const card = placeholder.closest(".album-card");
    if (!card) continue;

    const key = card.dataset.cardKey;
    if (!key) continue;

    // Find the matching group by key
    const group = _findGroupByKey(key);
    if (!group || !group.coverArt) continue;

    // This card has art in memory but still shows placeholder — patch it
    _patchLiveCard(group);
  }
}

/**
 * Find an album or artist group by its key.
 */
function _findGroupByKey(key) {
  const albums = getAlbumGroups();
  const album = albums.find((a) => a.key === key);
  if (album) return album;

  const artists = getArtistGroups();
  return artists.find((a) => a.key === key) || null;
}

/**
 * Patch a live DOM card with cover art for the given group.
 * Finds the card by data-card-key and replaces its art-placeholder
 * with the actual image. Returns true if a card was patched.
 */
function _patchLiveCard(group) {
  if (!group || !group.coverArt) return false;

  // Find the live card by key (reliable, not title-based matching)
  const card = document.querySelector(
    `.album-card[data-card-key="${CSS.escape(group.key)}"]`,
  );
  if (!card) return false;

  // Only patch if it still has an art-placeholder (no double-patching)
  const coverDiv = card.querySelector(".album-cover");
  if (!coverDiv) return false;

  const placeholder = coverDiv.querySelector(".art-placeholder");
  if (!placeholder) return false; // Already has an image

  // Remove the placeholder
  placeholder.remove();

  // Create image elements (same structure as _makeAlbumCard/_makeArtistCard)
  const container = document.createElement("div");
  container.className = "cover-img-container";
  container.style.backgroundColor = _getDominantColorForTrack(group.tracks[0]);

  const thumbHashData = _thumbHashCache.get(group.tracks[0]?.id);
  if (thumbHashData) {
    const ph = document.createElement("img");
    ph.className = "thumbhash-placeholder";
    ph.src = thumbHashData;
    ph.style.cssText = THUMBHASH_PLACEHOLDER_CSS;
    ph.alt = "";
    container.appendChild(ph);
  }

  const img = document.createElement("img");
  img.alt = "";
  const artTrackId = group._coverArtTrackId || group.tracks[0]?.id;
  container.appendChild(img);
  coverDiv.appendChild(container);
  _attachEagerThumb(img, group.coverArt, 200, artTrackId);

  // Fade in
  container.style.animation = "fadeIn 0.3s ease";
  return true;
}

/**
 * Progressively fetch cover art for each track via coverart:get,
 * batched during idle time so startup render is never blocked.
 */
async function _fetchLibraryCoverArtProgressive() {
  // Only fetch for tracks that genuinely have no art (no file path AND no _hasCoverArt flag)
  const tracksNeedingArt = state.tracks.filter(
    (t) => !t.coverArt && !t._hasCoverArt,
  );
  if (tracksNeedingArt.length === 0) return;
  const BATCH_SIZE = 8;
  for (let i = 0; i < tracksNeedingArt.length; i += BATCH_SIZE) {
    const batch = tracksNeedingArt.slice(i, i + BATCH_SIZE);
    await Promise.allSettled(
      batch.map(async (track) => {
        try {
          const res = await window.novaAPI.invoke("coverart:get", track.id);
          if (res && res.success && res.coverArt) {
            track.coverArt = res.coverArt;
            // Mirror into libraryById / state.tracks in-place
            const stateTrack = state.tracks.find((t) => t.id === track.id);
            if (stateTrack) stateTrack.coverArt = res.coverArt;
            _applyCoverArtToTrack(track);
          }
        } catch (_) {}
      }),
    );
    await new Promise((r) => requestIdleCallback(r, { timeout: 80 }));
  }
}

/**
 * Staggered background work queue (v2.4)
 * ─────────────────────────────────────
 * Replaces the old 4-second "burst" that fired 7 heavy tasks
 * simultaneously and saturated the HDD for minutes.
 *
 * Queue properties:
 *   1. Start delay: 10s (was 4s) — audio engine has finished loading
 *   2. One task at a time (was 7 at once)
 *   3. Audio-idle gate: before each task, check if audioEngine is
 *      actively loading/playing. If yes, wait 5s and re-check.
 *      This prevents background work from competing with playback.
 *   4. Gap between tasks: 3s (was 0s) — lets the OS flush I/O
 *   5. Cacheable tasks: skip if completed <7 days ago (IDB check)
 *
 * The queue is also PAUSED while the audio engine is actively seeking
 * or loading a new track (detected via audioEngine._isLoading).
 */
const _BG_START_DELAY_MS = 10000; // was 4000
const _BG_IDLE_GAP_MS = 3000; // gap between tasks
const _BG_AUDIO_WAIT_MS = 5000; // retry interval if audio is busy
const _BG_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

let _bgQueueRunning = false;

function _isAudioEngineBusy() {
  // Check if the audio engine is actively loading or seeking.
  // If so, we delay background work to avoid I/O competition.
  try {
    if (typeof audioEngine === "undefined" || !audioEngine) return false;
    if (audioEngine._isLoading) return true;
    // readyState 0 = no data, 1 = metadata, 2 = current frame, 3 = future, 4 = enough
    // If readyState < 2 AND paused, the engine is probably still loading
    if (
      audioEngine.audio &&
      audioEngine.audio.readyState < 2 &&
      !audioEngine.audio.paused
    ) {
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

async function _waitForAudioIdle(maxWaitMs = 30000) {
  const start = Date.now();
  while (_isAudioEngineBusy()) {
    if (Date.now() - start > maxWaitMs) {
      console.log("[bg-queue] Audio still busy after 30s — proceeding anyway");
      return;
    }
    await new Promise((r) => setTimeout(r, _BG_AUDIO_WAIT_MS));
  }
}

async function _idbGetCache(key) {
  try {
    return await _idbGet(key);
  } catch (_) {
    return null;
  }
}

async function _idbSetCache(key, value) {
  try {
    await _idbSet(key, value);
  } catch (_) {}
}

async function _shouldSkipCacheable(taskName) {
  const key = `bg-cache::${taskName}`;
  const cached = await _idbGetCache(key);
  if (cached && typeof cached === "object" && cached.timestamp) {
    const age = Date.now() - cached.timestamp;
    if (age < _BG_CACHE_TTL_MS) {
      console.log(
        `[bg-queue] Skipping "${taskName}" — cached ${Math.round(age / 1000 / 60)}min ago (< 7 days)`,
      );
      return true;
    }
  }
  return false;
}

async function _markCacheableDone(taskName) {
  const key = `bg-cache::${taskName}`;
  await _idbSetCache(key, { timestamp: Date.now() });
}

function _scheduleBackgroundWork() {
  if (_bgQueueRunning) return;
  _bgQueueRunning = true;

  // Non-blocking background worker to resolve tracks with Unknown Artist
  _bgResolveUnknownArtists();

  setTimeout(() => {
    _runBackgroundQueue().catch((err) => {
      console.warn("[bg-queue] Queue failed:", err.message);
    });
  }, _BG_START_DELAY_MS);
}

/**
 * v1.1.1 — Ensure every track in the library has a 48px WebP thumbnail
 * on disk (cached_covers/thumbs/<id>_48.webp). This runs ONCE per app
 * session as the FIRST bg-queue task. By the time it finishes:
 *
 *   - Every track with cover art has a WebP thumb on disk
 *   - The renderer's <img>/<canvas> can read those files directly
 *     (via nova-media://thumb/<id>/<size>) without triggering on-demand
 *     Sharp processing during scroll
 *   - The TrackThumbHandler hot cache is populated with the resolved
 *     nova-media://thumb/<id>/48 URL for each track (so future renders
 *     hit the hot cache instead of resolving the cover art path)
 *
 * This is the "fast stub" the user asked for: pre-generate everything
 * once so app entry is instant on subsequent launches.
 *
 * Bugfix B (some thumbnails don't show): tracks whose coverArt path is
 * stale (file deleted) are reported as `missing` and we clear their
 * stale _hasCoverArt flag + stub cache entry so they fall back to the
 * placeholder instead of showing a broken image.
 */
async function _ensureAllThumbsOnDisk() {
  const allTracks = state.tracks || [];
  if (allTracks.length === 0) return;

  // Only pre-generate for tracks that have any form of cover art
  const candidateIds = allTracks
    .filter((t) => t.coverArt || t._hasCoverArt)
    .map((t) => t.id);

  if (candidateIds.length === 0) {
    console.log("[ensure-thumbs] No tracks with cover art — skipping");
    return;
  }

  // v1.1.4 — Use 128px for true retina quality (was 96, originally 48).
  // 128px gives crisp rendering on 4K displays and enough headroom for
  // the 200px album/artist cards (scaled down, which always looks sharp).
  const THUMB_DISK_SIZE = 128;
  console.log(
    `[ensure-thumbs] Pre-generating ${THUMB_DISK_SIZE}px WebP thumbs for ${candidateIds.length} tracks...`,
  );
  const startTime = Date.now();

  try {
    // Send the entire list in ONE IPC call. The main process batches
    // internally (8 at a time) and yields to the audio thread.
    // Process in chunks of 200 to avoid a single massive IPC payload
    // (which could OOM on low-end machines).
    const CHUNK = 200;
    let totalGenerated = 0;
    let totalCached = 0;
    let totalMissing = 0;
    const allMissing = [];
    const trackById = new Map(allTracks.map((t) => [t.id, t]));

    for (let i = 0; i < candidateIds.length; i += CHUNK) {
      const chunkIds = candidateIds.slice(i, i + CHUNK);
      const result = await window.novaAPI.invoke("coverart:ensure-thumbs", {
        trackIds: chunkIds,
        size: THUMB_DISK_SIZE,
      });
      if (result?.success && result.thumbs) {
        for (const [trackId, url] of Object.entries(result.thumbs)) {
          if (url) {
            // Update the hot cache so future renders use the disk-cached URL
            _trackThumbHot.set(trackId, url);
            _trackThumbPatchPending[trackId] = url;
            // v1.1.4 — Also update track._thumb so _resolveCoverArtSrc
            // returns the disk-cached URL instead of the slower
            // nova-media://art/<id>. This is the key fix for the
            // "thumbnails don't show" bug — without this, the track
            // object still had _thumb pointing at an old 48px URL
            // (or no _thumb at all), so _resolveCoverArtSrc would
            // return the old URL or empty.
            const track = trackById.get(trackId);
            if (track) {
              track._thumb = url;
              // Also persist to IDB so the next launch picks it up
              _idbSet(`batch96::${trackId}`, { url, hash: track._thumbHash });
            }
            totalCached++;
          }
        }
        if (Array.isArray(result.missing)) {
          for (const missingId of result.missing) {
            allMissing.push(missingId);
            totalMissing++;
            // Clear stale cache entry so it doesn't keep returning a broken URL
            _trackThumbHot.delete(missingId);
            _trackThumbPatchPending[missingId] = null;
            // Also clear the in-memory track._hasCoverArt flag so the
            // placeholder renders instead of a broken image
            const track = trackById.get(missingId);
            if (track) {
              track._hasCoverArt = false;
              track.coverArt = null;
              delete track._thumb;
            }
          }
        }
        totalGenerated += Object.keys(result.thumbs || {}).length;
      }
      // Yield between chunks
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // Schedule a stub-file flush to persist the new URLs
    _scheduleThumbStubFlush();

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(
      `[ensure-thumbs] Done in ${elapsed}s — ${totalCached} cached, ${totalMissing} missing (stale paths cleared)`,
    );

    // v1.1.4 — If we found tracks with NO cover art at all (the "missing"
    // list), trigger resolveMissingCoverArt so they get a chance to fetch
    // online (iTunes/Deezer) or use a sibling cover. This is the fix for
    // "underscored named music files still don't show" — those files have
    // no embedded art, so ensure-thumbs reports them as missing, and now
    // we immediately kick off the online/sibling resolution.
    if (allMissing.length > 0) {
      console.log(
        `[ensure-thumbs] ${allMissing.length} tracks have no cover art — triggering resolveMissingCoverArt`,
      );
      // Clear the _coverArtSearchCache for these tracks so they get re-tried
      for (const id of allMissing) {
        _coverArtSearchCache.delete(id);
      }
      // Fire-and-forget — don't block the bg-queue
      try {
        resolveMissingCoverArt().catch((err) => {
          console.warn(
            "[ensure-thumbs] resolveMissingCoverArt failed:",
            err.message,
          );
        });
      } catch (_) {}
    }

    // If any thumbs were generated/cached, force a re-render of visible
    // rows so they pick up the new disk-cached URLs.
    if (
      totalCached > 0 &&
      (state.activeNavSection === "library" ||
        state.activeNavSection === "queue")
    ) {
      // Mark all active slots dirty so _populateSlot runs again with the
      // new (faster) thumb URL.
      for (const [trackId, slot] of virtualList.activeSlots) {
        slot._trackId = null;
      }
      virtualList.lastStart = -1;
      virtualList.lastEnd = -1;
      renderVirtualRows();
    }
  } catch (err) {
    console.warn("[ensure-thumbs] Failed:", err.message);
  }
}

async function _runBackgroundQueue() {
  // Task definitions:
  //   name:       unique identifier for caching
  //   fn:         async function to execute
  //   cacheable:  if true, skip if completed <7 days ago
  //   idleOnly:   if true, wait for audio engine to be idle before running
  // Background tasks removed entirely per user request.
  // The app will now rely solely on on-demand loading and the binary manifest
  // to ensure audio playback is never blocked or starved of I/O resources.
  const tasks = [];

  console.log(
    `[bg-queue] Starting staggered queue (${tasks.length} tasks, ${_BG_START_DELAY_MS}ms after load)`,
  );

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const taskStart = Date.now();

    // Wait for audio engine to be idle before starting any task
    if (task.idleOnly) {
      await _waitForAudioIdle();
    }

    // Check cache for cacheable tasks
    if (task.cacheable && (await _shouldSkipCacheable(task.name))) {
      continue; // skip — already done recently
    }

    // Run the task
    try {
      console.log(
        `[bg-queue] (${i + 1}/${tasks.length}) Running "${task.name}"...`,
      );
      await task.fn();
      const elapsed = Date.now() - taskStart;
      console.log(`[bg-queue] "${task.name}" done in ${elapsed}ms`);

      // Mark cacheable tasks as done
      if (task.cacheable) {
        await _markCacheableDone(task.name);
      }
    } catch (err) {
      console.warn(`[bg-queue] "${task.name}" failed:`, err.message);
    }

    // Gap between tasks — lets the OS flush pending I/O
    // and gives the audio engine a window to start loading
    // if the user clicked a track during the previous task.
    if (i < tasks.length - 1) {
      await new Promise((r) => setTimeout(r, _BG_IDLE_GAP_MS));
    }
  }

  console.log("[bg-queue] All tasks complete.");
  _bgQueueRunning = false;
}

/**
 * MANIFEST FAST PATH
 * ──────────────────
 * One IPC call → entire library available as a single ArrayBuffer.
 * Lazy decode means we only pay the JSON.parse-equivalent cost for
 * tracks the user actually looks at (current viewport + current track).
 *
 * Returns true if the manifest path handled the library load
 * (renderer should skip the SQLite paginated path).
 * Returns false if the manifest is unavailable/corrupt and the caller
 * should fall through to the SQLite path.
 */
async function _tryManifestPath() {
  if (manifestDecoder) {
    // Already loaded (e.g. reload after background scan) — just refresh UI
    return _renderFromManifest(manifestDecoder);
  }

  const decoder = new ManifestDecoder();
  const loaded = await decoder.load();
  if (!loaded) return false;

  manifestDecoder = decoder;
  _updateSplashStatus(
    "library",
    "loading",
    `Decoding ${decoder.trackCount} tracks from manifest…`,
  );

  return _renderFromManifest(decoder);
}

/**
 * Render the library from the manifest decoder. Eagerly loads ALL tracks
 * because the manifest decoder can produce them with zero IPC (just byte
 * slicing + UTF-8 decode on a hot V8 path).
 *
 * This eliminates the "Library loaded: 500 / All 1127 loaded" gap the
 * SQLite paginated path has — with the manifest, all tracks are available
 * the moment the ArrayBuffer arrives.
 */
async function _renderFromManifest(decoder) {
  const total = decoder.trackCount;
  if (total === 0) {
    state.tracks = [];
    state.filteredTracks = [];
    _updateSplashStatus("library", "done", "Library empty");
    return true;
  }

  // Sort order: match the old SQLite ORDER BY dateAdded DESC, title ASC.
  // The manifest has this pre-computed as 'sortDateAddedDesc'.
  decoder.setSortOrder("sortDateAddedDesc");

  // Eagerly decode ALL tracks. For 1127 tracks this is ~5-15ms on a
  // warm V8 (vs 500-1500ms for N×500 JSON.parse + IPC round-trips).
  // Done on the renderer thread so the main process stays responsive
  // for AudioEngine protocol requests during playback.
  const FIRST_PAGE_SIZE = 500;
  const firstPage = decoder.getTracksRange(0, FIRST_PAGE_SIZE);
  state.tracks = firstPage;

  _updateSplashStatus(
    "library",
    "loading",
    `First ${firstPage.length}/${total} tracks ready`,
  );

  // Apply IDB thumbs (same as SQLite path)
  await _applyIDBThumbs(state.tracks);

  // Build indices + render first page (same code as SQLite path)
  state.filteredTracks = [...state.tracks];
  buildSearchIndex();
  invalidateSectionCache();
  sectionCache.albums = getAlbumGroups();
  sectionCache.artists = getArtistGroups();
  _sortTracks();
  if (state.activeNavSection === "albums")
    _reRenderPanel("albums", renderAlbums);
  else if (state.activeNavSection === "artists")
    _reRenderPanel("artists", renderArtists);
  else renderTracks(state.filteredTracks, "library");
  $$(".nav-item[data-section]").forEach((item) => {
    item.classList.toggle(
      "active",
      item.dataset.section === state.activeNavSection,
    );
  });

  console.log(
    `[startup] Manifest path: first ${firstPage.length}/${total} tracks rendered.`,
  );

  // Load remaining tracks in the background — all local, no IPC.
  // Use the same _loadRemainingPagesFromManifest helper so the existing
  // _restoreFullQueue() hook fires once everything is in state.tracks.
  if (total > FIRST_PAGE_SIZE) {
    console.log(
      `[startup] Loading remaining ${total - firstPage.length} tracks from manifest…`,
    );
    _loadRemainingPagesFromManifest(decoder, 1, FIRST_PAGE_SIZE, total)
      .then(() => {
        _restoreFullQueue();
      })
      .catch((err) => {
        console.warn(
          "[startup] manifest progressive load failed, falling back to SQLite pagination:",
          err.message,
        );
        _loadRemainingPages(1, FIRST_PAGE_SIZE, total)
          .then(() => {
            _restoreFullQueue();
          })
          .catch((fallbackErr) => {
            console.warn(
              "[startup] SQLite pagination fallback also failed:",
              fallbackErr.message,
            );
          });
      });
  } else {
    // Small library — already fully loaded. Restore queue immediately.
    _restoreFullQueue();
  }

  // Decode ThumbHashes + schedule background work (same as SQLite path)
  const allHashes = {};
  for (const t of state.tracks) {
    if (t._thumbHash) allHashes[t.id] = t._thumbHash;
  }
  if (Object.keys(allHashes).length > 0) {
    try {
      const decodeResult = await window.novaAPI.invoke(
        "coverart:decode-thumbhashes",
        { hashes: allHashes },
      );
      if (decodeResult?.success && decodeResult.dataURLs) {
        for (const [trackId, dataURL] of Object.entries(
          decodeResult.dataURLs,
        )) {
          _thumbHashCache.set(trackId, dataURL);
        }
      }
      if (decodeResult?.success && decodeResult.rgbaData) {
        for (const [trackId, rgba] of Object.entries(decodeResult.rgbaData)) {
          const color = _extractDominantColor(
            new Uint8Array(rgba.data),
            rgba.width,
            rgba.height,
          );
          _dominantColorCache.set(trackId, color);
        }
      }
    } catch (_) {}
  }

  console.log(`Library loaded: ${state.tracks.length} tracks (manifest)`);
  _updateSplashStatus("library", "done", `${total} tracks ready (manifest)`);

  // Staggered background work (same as SQLite path — see _scheduleBackgroundWork)
  _scheduleBackgroundWork();

  return true;
}

/**
 * Load remaining tracks from the manifest decoder in chunks, yielding
 * to the event loop between chunks so the UI stays responsive.
 * Mirrors _loadRemainingPages() but reads from the in-memory decoder
 * instead of issuing IPC calls per page.
 */
async function _loadRemainingPagesFromManifest(
  decoder,
  startPage,
  pageSize,
  totalTracks,
) {
  const startIdx = startPage * pageSize;
  const remaining = totalTracks - startIdx;
  if (remaining <= 0) {
    console.log(`[progressive] All ${totalTracks} tracks loaded (manifest).`);
    return;
  }

  // Decode in chunks of pageSize, yielding between chunks.
  const CHUNK = pageSize;
  for (let off = 0; off < remaining; off += CHUNK) {
    const count = Math.min(CHUNK, remaining - off);
    const batch = decoder.getTracksRange(startIdx + off, count);
    await _applyIDBThumbs(batch);
    state.tracks.push(...batch);

    // Yield to the event loop so the UI stays responsive
    await new Promise((r) => requestIdleCallback(r, { timeout: 80 }));
  }

  // Rebuild indices now that all tracks are loaded
  state.filteredTracks = [...state.tracks];
  // v1.1.8 — CRITICAL FIX: Rebuild the search index after ALL tracks are loaded.
  // Previously buildSearchIndex() was only called after the first page (500 tracks),
  // so tracks loaded via progressive loading (the remaining 649) were NOT in the
  // search index. This is why searching for "high" didn't find "High (Unreleased)"
  // by Don Toliver — it was in the second page and never made it into the index.
  buildSearchIndex();
  invalidateSectionCache();
  sectionCache.albums = getAlbumGroups();
  sectionCache.artists = getArtistGroups();
  _sortTracks();
  if (state.activeNavSection === "albums")
    _reRenderPanel("albums", renderAlbums);
  else if (state.activeNavSection === "artists")
    _reRenderPanel("artists", renderArtists);
  else renderTracks(state.filteredTracks, "library");

  console.log(
    `[progressive] All ${state.tracks.length} tracks loaded (manifest).`,
  );
}

async function _loadLibrary() {
  // Show skeleton immediately so there's no blank state
  _showSkeletonRows(15);
  _updateSplashStatus("library", "loading", "Loading library…");

  // ─── MANIFEST FAST PATH ──────────────────────────────────────────
  // Try the binary manifest first. If it's available and valid, we
  // skip ALL paginated IPC round-trips and ALL JSON.parse calls on
  // the main process — the entire library is decoded lazily from a
  // single ArrayBuffer that we already hold in memory.
  //
  // If the manifest is missing/corrupt OR the feature flag is off,
  // `_tryManifestPath` returns false and we fall through to the
  // SQLite paginated path below.
  try {
    const ok = await _tryManifestPath();
    if (ok) return; // manifest path handles everything (first page + remaining)
  } catch (err) {
    console.warn(
      "[startup] manifest path failed, falling back to SQLite:",
      err.message,
    );
    manifestDecoder = null; // ensure clean fallback
  }

  try {
    // PERF FIX: Progressive library loading for large libraries.
    // Load the first page (500 tracks) immediately for fast first paint,
    // then load remaining pages in the background.
    // For small libraries (< 500 tracks), this is effectively the same as before.
    const FIRST_PAGE_SIZE = 500;

    // First, try the paginated endpoint for the first page
    let firstPageResult;
    try {
      firstPageResult = await window.novaAPI.invoke("library:get-page", {
        page: 0,
        pageSize: FIRST_PAGE_SIZE,
      });
    } catch (_) {
      // Fallback to get-all if get-page isn't available (older backend)
      firstPageResult = null;
    }

    if (firstPageResult && firstPageResult.success) {
      // Progressive loading path
      state.tracks = firstPageResult.tracks || [];
      const totalTracks = firstPageResult.total || state.tracks.length;
      const hasMore = firstPageResult.hasMore;

      console.log(
        `[startup] First page loaded: ${state.tracks.length}/${totalTracks} tracks. Rendering immediately.`,
      );

      // Apply IDB thumbs to first page
      await _applyIDBThumbs(state.tracks);

      // Render the first page immediately
      state.filteredTracks = [...state.tracks];
      buildSearchIndex();
      invalidateSectionCache();
      sectionCache.albums = getAlbumGroups();
      sectionCache.artists = getArtistGroups();
      _sortTracks();
      if (state.activeNavSection === "albums")
        _reRenderPanel("albums", renderAlbums);
      else if (state.activeNavSection === "artists")
        _reRenderPanel("artists", renderArtists);
      else renderTracks(state.filteredTracks, "library");
      $$(".nav-item[data-section]").forEach((item) => {
        item.classList.toggle(
          "active",
          item.dataset.section === state.activeNavSection,
        );
      });

      // Load remaining pages in the background.
      // NOT AWAITED: let the app UI become fully responsive and ready instantly.
      // _loadRecentPlayed will handle fetching the saved track if it's not on this page.
      if (hasMore) {
        console.log(
          `[startup] Loading remaining ${totalTracks - state.tracks.length} tracks...`,
        );
        _loadRemainingPages(1, FIRST_PAGE_SIZE, totalTracks).then(() => {
          // Once the full library is loaded, fully restore the queue
          // so that the Next/Previous buttons work for the whole saved list.
          _restoreFullQueue();
        });
      }
    } else {
      // Fallback: load all at once (original path)
      const result = await window.novaAPI.invoke("library:get-all");
      if (result.success) {
        state.tracks = result.tracks || [];
        await _applyIDBThumbs(state.tracks);
      }
    }

    // For the fallback path, finish setup
    if (!firstPageResult || !firstPageResult.success) {
      state.filteredTracks = [...state.tracks];
      buildSearchIndex();
      invalidateSectionCache();
      sectionCache.albums = getAlbumGroups();
      sectionCache.artists = getArtistGroups();
      _sortTracks();
      if (state.activeNavSection === "albums")
        _reRenderPanel("albums", renderAlbums);
      else if (state.activeNavSection === "artists")
        _reRenderPanel("artists", renderArtists);
      else renderTracks(state.filteredTracks, "library");
      $$(".nav-item[data-section]").forEach((item) => {
        item.classList.toggle(
          "active",
          item.dataset.section === state.activeNavSection,
        );
      });
    }

    // Common: Decode ThumbHashes and schedule background work
    const allHashes = {};
    for (const t of state.tracks) {
      if (t._thumbHash) allHashes[t.id] = t._thumbHash;
    }
    if (Object.keys(allHashes).length > 0) {
      try {
        const decodeResult = await window.novaAPI.invoke(
          "coverart:decode-thumbhashes",
          { hashes: allHashes },
        );
        if (decodeResult?.success && decodeResult.dataURLs) {
          for (const [trackId, dataURL] of Object.entries(
            decodeResult.dataURLs,
          )) {
            _thumbHashCache.set(trackId, dataURL);
          }
        }
        if (decodeResult?.success && decodeResult.rgbaData) {
          for (const [trackId, rgba] of Object.entries(decodeResult.rgbaData)) {
            const color = _extractDominantColor(
              new Uint8Array(rgba.data),
              rgba.width,
              rgba.height,
            );
            _dominantColorCache.set(trackId, color);
          }
        }
      } catch (_) {}
    }

    console.log(`Library loaded: ${state.tracks.length} tracks`);
    // ── Staggered background work queue (v2.4) ──────────────────────
    // REPLACED the old 4-second burst (which fired ALL 7 tasks
    // simultaneously and saturated the HDD for 5-10+ minutes) with a
    // staggered queue that:
    //   1. Waits 10s before starting (was 4s) — gives audio engine
    //      time to finish loading the saved track
    //   2. Runs ONE task at a time (was 7 at once)
    //   3. Checks if audio engine is idle before each task
    //   4. Waits 3s between tasks (was 0s)
    //   5. Skips cacheable tasks if they ran <7 days ago (IDB cache)
    //
    // This eliminates the "burst of stuff happens at bg on start"
    // hang the user reported.
    _scheduleBackgroundWork();
  } catch (err) {
    console.error("Library load failed:", err);
  }
}

/**
 * Apply IDB-cached thumbnails to a list of tracks.
 * Extracted from _loadLibrary to be reusable for progressive loading.
 * Task 4: Partial library update — avoids full reload for small changes
 */
function _purgeRemovedTracks(removedIds) {
  const rm = new Set(removedIds);
  state.tracks = state.tracks.filter((t) => !rm.has(t.id));
  state.filteredTracks = state.filteredTracks.filter((t) => !rm.has(t.id));
  const rpLen = state.recentlyPlayed.length;
  state.recentlyPlayed = state.recentlyPlayed.filter((t) => !rm.has(t.id));
  if (state.recentlyPlayed.length !== rpLen) {
    saveSetting(
      "recentlyPlayed",
      state.recentlyPlayed.map((t) => t.id),
    );
  }
  for (const id of rm) {
    TrackThumbHandler.invalidate(id);
    _idbSet(`batch96::${id}`, null);
  }
}

async function _partialLibraryUpdate() {
  try {
    const existingIds = state.tracks.map((t) => t.id);
    const result = await window.novaAPI.invoke(
      "library:partial-update",
      existingIds,
    );
    if (!result.success) {
      await _loadLibrary();
      return;
    }

    const { newTracks, removedIds, totalTracks } = result;

    if (newTracks.length === 0 && removedIds.length === 0) {
      console.log("[PartialUpdate] No changes — skipping DOM update");
      return;
    }

    console.log(
      `[PartialUpdate] +${newTracks.length} new, -${removedIds.length} removed`,
    );

    // Apply IDB thumbs to new tracks
    await _applyIDBThumbs(newTracks);

    // Remove deleted tracks
    if (removedIds.length > 0) _purgeRemovedTracks(removedIds);

    // Add new tracks
    if (newTracks.length > 0) {
      state.tracks.push(..._dropKnownTracks(newTracks));
    }

    // Update filtered tracks
    state.filteredTracks = [...state.tracks];
    if (state.sortKey) {
      _sortTracks(state.sortKey, state.sortAsc);
    }

    // Always rebuild sectionCache so Albums/Artists views see new content.
    // FIX: was missing sectionCache.albums/.artists rebuild — Albums/Artists
    // panel showed stale data until restart.
    invalidateSectionCache();
    sectionCache.albums = getAlbumGroups();
    sectionCache.artists = getArtistGroups();

    // FIX: null out the manifest decoder so any _loadLibrary() fallback
    // re-reads the freshly rebuilt manifest from disk rather than replaying
    // the stale in-memory decoder from app startup.
    manifestDecoder = null;

    // Re-render whichever section is currently visible.
    // FIX: use state.activeNavSection (not virtualList.mode) as the source
    // of truth — virtualList.mode can lag behind nav state.
    const sec = state.activeNavSection;
    if (sec === "home") {
      renderHome();
    } else if (sec === "library") {
      renderTracks(state.filteredTracks, "library");
    } else if (sec === "albums") {
      _reRenderPanel("albums", renderAlbums);
    } else if (sec === "artists") {
      _reRenderPanel("artists", renderArtists);
    } else if (sec === "playlists") {
      _reRenderPanel("playlists", renderPlaylists);
    } else {
      // Fallback: library view is always safe
      renderTracks(state.filteredTracks, "library");
    }

    // Rebuild search index with new tracks
    buildSearchIndex();

    // Schedule thumbnail atlas build for new tracks
    for (const track of newTracks) {
      _scheduleThumbnailAtlasBuild(track);
    }

    console.log(
      `[PartialUpdate] Library now has ${state.tracks.length} tracks (+${newTracks.length} new, -${removedIds.length} removed)`,
    );
  } catch (err) {
    console.error("[PartialUpdate] Failed, falling back to full reload:", err);
    // Null decoder so _loadLibrary reads fresh manifest from disk
    manifestDecoder = null;
    await _loadLibrary();
  }
}

/**
 * Apply IDB-cached thumbnails to a list of tracks.
 * Extracted from _loadLibrary to be reusable for progressive loading.
 */
async function _applyIDBThumbs(tracks) {
  const idbHits = {};
  const idbMisses = [];
  if (_idbReady && _idb) {
    try {
      // v1.1.1 OPTIMIZATION: Use IDB v2 getAll() (Chromium 48+, Electron 1.4+)
      // for a SINGLE bulk read instead of N individual store.get() calls.
      // With 1144 tracks the old code fired 1144 separate IDB read requests
      // in one transaction — on HDD that consistently tripped the 1000ms
      // safety timeout and returned partial results.
      //
      // getAll() reads the entire object store in one C++ call (no per-key
      // event-loop round-trips). We then filter to the keys we care about.
      // For 1144 tracks this is ~5-15ms vs ~1500ms+ previously.
      //
      // We only read the `batch96::*` keys via getAllKeys() + multi-get,
      // because the store ALSO holds per-art-path thumbnails, trackThumb::*,
      // bg-cache::*, etc. — reading everything wastes memory.
      const wantedKeys = new Set(tracks.map((t) => `batch96::${t.id}`));
      const results = await new Promise((resolve) => {
        const resultMap = {};
        if (wantedKeys.size === 0) {
          resolve(resultMap);
          return;
        }
        // Safety timeout — much more generous now (5s vs 1s) because bulk
        // reads should complete in <50ms on HDD. If we hit this, something
        // is genuinely wrong (IDB corruption) and we fall back to per-key.
        const safetyTimeout = setTimeout(() => {
          console.warn(
            "[_applyIDBThumbs] IDB bulk read exceeded 5s — falling back to per-key reads.",
          );
          resolve(resultMap);
        }, 5000);

        const tx = _idb.transaction(IDB_STORE, "readonly");
        const store = tx.objectStore(IDB_STORE);

        // Use getAllKeys() + getAll() if available (IDB v2), else cursor.
        // Both are MUCH faster than N individual .get() calls because they
        // batch the reads in C++ and fire ONE onsuccess.
        if (
          typeof store.getAllKeys === "function" &&
          typeof store.getAll === "function"
        ) {
          const keysReq = store.getAllKeys();
          const valsReq = store.getAll();
          let keysDone = false,
            valsDone = false;
          let allKeys = [],
            allVals = [];
          const tryFinish = () => {
            if (keysDone && valsDone) {
              clearTimeout(safetyTimeout);
              // Zip keys + values into a map, but only for the keys we want.
              for (let i = 0; i < allKeys.length; i++) {
                if (wantedKeys.has(allKeys[i])) {
                  resultMap[allKeys[i].replace("batch96::", "")] = allVals[i];
                }
              }
              resolve(resultMap);
            }
          };
          keysReq.onsuccess = () => {
            allKeys = keysReq.result || [];
            keysDone = true;
            tryFinish();
          };
          keysReq.onerror = () => {
            keysDone = true;
            tryFinish();
          };
          valsReq.onsuccess = () => {
            allVals = valsReq.result || [];
            valsDone = true;
            tryFinish();
          };
          valsReq.onerror = () => {
            valsDone = true;
            tryFinish();
          };
        } else {
          // Fallback: cursor (still 1 transaction, much faster than N .gets)
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (cursor) {
              if (wantedKeys.has(cursor.key)) {
                resultMap[cursor.key.replace("batch96::", "")] = cursor.value;
              }
              cursor.continue();
            } else {
              clearTimeout(safetyTimeout);
              resolve(resultMap);
            }
          };
          cursorReq.onerror = () => {
            clearTimeout(safetyTimeout);
            resolve(resultMap);
          };
        }
      });
      for (const t of tracks) {
        if (results[t.id]) {
          idbHits[t.id] = results[t.id];
        } else {
          idbMisses.push(t.id);
        }
      }
    } catch (_) {
      await Promise.all(
        tracks.map(async (t) => {
          const cached = await _idbGet(`batch96::${t.id}`);
          if (cached) {
            idbHits[t.id] = cached;
          } else {
            idbMisses.push(t.id);
          }
        }),
      );
    }
  } else {
    for (const t of tracks) idbMisses.push(t.id);
  }

  // Apply IDB hits
  for (const t of tracks) {
    const cached = idbHits[t.id];
    if (!cached) continue;
    if (typeof cached === "string") {
      t._thumb = cached;
    } else if (cached && cached.url) {
      t._thumb = cached.url;
      if (cached.hash) t._thumbHash = cached.hash;
    }
  }

  return idbMisses;
}

/**
 * Load remaining library pages in the background.
 * Called after the first page has been rendered for progressive loading.
 */
async function _loadRemainingPages(startPage, pageSize, totalTracks) {
  const totalPages = Math.ceil(totalTracks / pageSize);
  for (let page = startPage; page < totalPages; page++) {
    try {
      const result = await window.novaAPI.invoke("library:get-page", {
        page,
        pageSize,
      });
      if (result?.success && result.tracks?.length > 0) {
        await _applyIDBThumbs(result.tracks);
        state.tracks.push(..._dropKnownTracks(result.tracks));
      }
    } catch (err) {
      console.warn(`[progressive] Failed to load page ${page}:`, err.message);
    }
    // Yield to the event loop (not a fixed stall) so the UI stays responsive
    // without adding seconds of artificial delay across 20+ pages for large
    // (10k+) libraries.
    await new Promise((r) => setTimeout(r, 0));
  }

  // Re-render with the full library
  state.filteredTracks = [...state.tracks];
  buildSearchIndex();
  invalidateSectionCache();
  sectionCache.albums = getAlbumGroups();
  sectionCache.artists = getArtistGroups();
  _sortTracks();
  if (state.activeNavSection === "albums")
    _reRenderPanel("albums", renderAlbums);
  else if (state.activeNavSection === "artists")
    _reRenderPanel("artists", renderArtists);
  else renderTracks(state.filteredTracks, "library");

  console.log(`[progressive] All ${state.tracks.length} tracks loaded.`);

  // v1.1.0 — Pre-warm the per-track thumbnail cache from IDB so the first
  // render of album/artist/playlist views hits the hot cache instead of
  // doing per-track IDB reads on the main thread.
  // Fire-and-forget: no await — runs in the background without blocking UI.
  if (typeof TrackThumbHandler !== "undefined" && TrackThumbHandler.preWarm) {
    const trackIds = state.tracks.map((t) => t.id);
    TrackThumbHandler.preWarm(trackIds).catch(() => {});
  }
}

async function _loadSettings() {
  try {
    const result = await window.novaAPI.invoke("settings:get-all");
    if (!result.success) return;
    state.settings = result.settings || {};
    // v1.1.4 — One-time thumbnail migration: delete old 48px/96px WebP
    // files so the new 128px versions get generated fresh. Also clears
    // stale IDB batch48::/batch96:: entries. Gated by _thumbMigrationV114
    // in settings.json — runs ONCE, then never again.
    try {
      const migration = await window.novaAPI.invoke("coverart:migrate-v114");
      if (migration?.success && migration.migrated) {
        console.log(
          `[v1.1.4 migration] Deleted ${migration.deletedCount} old thumbnail files`,
        );
        // Clear the IDB thumb cache so stale 48px URLs don't get reused
        try {
          await _idbSet("bg-cache::missing-thumbnails", null);
          await _idbSet("bg-cache::thumbnail-atlas", null);
        } catch (_) {}
        // Clear the in-memory thumb caches
        if (typeof _thumbnailCache !== "undefined") _thumbnailCache.clear();
        // Clear the TrackThumbHandler hot cache so it re-resolves with 128px URLs
        if (
          typeof TrackThumbHandler !== "undefined" &&
          TrackThumbHandler.clear
        ) {
          TrackThumbHandler.clear();
        }
        // Clear the thumb-stubs.json file so old URLs don't get reloaded
        try {
          await window.novaAPI.invoke("thumb-stubs:save", {});
        } catch (_) {}
      }
    } catch (err) {
      console.warn("[v1.1.4 migration] Failed:", err.message);
    }
    // v1.1.1 — Load thumb stub file BEFORE library load so the hot cache
    // is populated by the time _applyIDBThumbs runs (which now does a
    // bulk getAllKeys() — fast even if it has to run, but skip-able if
    // every track is already in the stub cache).
    if (
      typeof TrackThumbHandler !== "undefined" &&
      TrackThumbHandler.loadFromStubFile
    ) {
      try {
        await TrackThumbHandler.loadFromStubFile();
      } catch (_) {}
    }
    // v1.2.0 — Load saved artist images BEFORE library render so the
    // first artist card render can use real artist photos if available.
    // v1.2.1 — Run the one-time validation migration FIRST to delete
    // any corrupt/placeholder images that were saved by v1.2.0.
    try {
      const validation = await window.novaAPI.invoke(
        "artist-image:validate-saved",
      );
      if (
        validation?.success &&
        validation.validated &&
        validation.deletedCount > 0
      ) {
        console.log(
          `[v1.2.1 migration] Deleted ${validation.deletedCount} invalid artist images`,
        );
      }
    } catch (_) {}
    try {
      await _loadArtistImages();
    } catch (_) {}
    state.equalizer = Array.isArray(state.settings.equalizer)
      ? state.settings.equalizer.slice(0, 10)
      : new Array(10).fill(0);
    while (state.equalizer.length < 10) state.equalizer.push(0);
    state.eqEnabled = state.settings.equalizerEnabled !== false;
    state.volumeBoost =
      typeof state.settings.volumeBoost === "number"
        ? Math.max(1.0, Math.min(2.0, state.settings.volumeBoost))
        : 1.0;
    state.repeatMode = state.settings.repeatMode || state.repeatMode;
    state.shuffleEnabled = !!state.settings.shuffle;
    // v1.1.0 — Volume persistence:
    //   "persist" (default) → restore last-saved volume
    //   "safe"               → revert to safeVolume on launch
    const volumePersistMode = state.settings.volumePersistMode || "persist";
    if (volumePersistMode === "safe") {
      const safeVol =
        typeof state.settings.safeVolume === "number"
          ? state.settings.safeVolume
          : 0.5;
      state.volume = Math.max(0, Math.min(1, safeVol));
      // Don't overwrite the saved volume — user may switch back to "persist" later.
    } else {
      state.volume =
        typeof state.settings.volume === "number" ? state.settings.volume : 0.5;
    }
    audioEngine.setVolume(state.volume);
    updateVolumeUi();
    _updateRepeatButton();
    const shuffleBtn = $("shuffle-btn");
    if (shuffleBtn) shuffleBtn.classList.toggle("active", state.shuffleEnabled);
    state.dynamicAccentColor = !!state.settings.dynamicAccentColor;
    if (!state.dynamicAccentColor && state.settings.accentColor)
      _applyAccentColor(state.settings.accentColor);
    if (state.settings.sortKey) state.sortKey = state.settings.sortKey;
    if (typeof state.settings.sortAsc === "boolean")
      state.sortAsc = state.settings.sortAsc;
    try {
      localStorage.setItem("novatune_settings", JSON.stringify(state.settings));
    } catch (_) {}
    state.customQueues = Array.isArray(state.settings.customQueues)
      ? state.settings.customQueues
      : [];
    state.showRemainingTime = !!state.settings.showRemainingTime;
    _applyVolumeBarMode(state.settings.volumeBarMode || "hover");
    _applyNavMode(state.settings.navMode || "hover");
    _applyFont(state.settings.font || "outfit");
    _applyThemeMode(state.settings.theme || "dark");
    _applyGlassMode(state.settings.fullGlass);
    _applyUiScale(state.settings.uiScale || "1");
    // Apply squiggly thumb style (circle = default, amoeba = rounded rect)
    _applySquigglyThumbStyle(state.settings.squigglyThumbStyle || "circle");
    if (
      state.settings.disableCustomQueue &&
      (state.activeNavSection === "home" || !state.activeNavSection)
    ) {
      renderHome();
    }
  } catch (err) {
    console.warn("Settings load failed:", err);
  }
}

async function saveSetting(key, value) {
  state.settings[key] = value;
  try {
    localStorage.setItem("novatune_settings", JSON.stringify(state.settings));
  } catch (_) {}
  try {
    await window.novaAPI.invoke("settings:set", key, value);
  } catch (err) {
    console.warn("Setting save failed:", key, err);
  }
}

function _updateQueueHeaderTitle() {
  const title = $("content-title");
  if (!title) return;
  if (state.queueSource && state.queueSource.name) {
    title.innerHTML = `Play Queue <span class="queue-source-badge">${escapeHtml(state.queueSource.name)}</span>`;
  } else {
    title.textContent = "Play Queue";
  }
}

// Persist just the current track's id — a few bytes, instant to write,
// and doesn't grow with queue size. On relaunch the queue is rebuilt fresh
// from the library's current sort order (see _restoreFullQueue), so next/
// prev naturally walk the library exactly as it's sorted right now.
function _persistQueue() {
  try {
    window.novaAPI.invoke("settings:set", "_queue", {
      id: state.currentTrack ? state.currentTrack.id : null,
      source: state.queueSource,
    });
  } catch (_) {}
}

function renderSectionSurface(html) {
  const headers = $("col-headers");
  const area = $("track-area");
  if (headers) headers.style.display = "none";
  if (area && virtualList.scrollHandler) {
    area.removeEventListener("scroll", virtualList.scrollHandler, {
      passive: true,
    });
    virtualList.scrollHandler = null;
  }
  if (area) area.onscroll = null;
  if (virtualList.raf) {
    cancelAnimationFrame(virtualList.raf);
    virtualList.raf = 0;
  }
  const target = _activePanelTarget || $("track-list");
  if (target) {
    target.className = "section-surface";
    target.innerHTML = html;
  }
  // Reset scroll to top ONLY when no scroll-restore is pending.
  // When _beginScrollRestore() was called, the container is already hidden
  // and _finishScrollRestore() will set the correct scrollTop + reveal.
  if (area && !_scrollRestoreSection) area.scrollTop = 0;
  $("content-subtitle").textContent = "";
}

function getSectionSurface() {
  return _activePanelTarget || $("track-list");
}

// ─── Custom Queue Builder ─────────────────────────────────────────────
const NATO_NAMES = [
  "ALPHA",
  "BRAVO",
  "CHARLIE",
  "DELTA",
  "ECHO",
  "FOXTROT",
  "GOLF",
  "HOTEL",
  "INDIA",
  "JULIET",
  "KILO",
  "LIMA",
  "MIKE",
  "NOVEMBER",
  "OSCAR",
  "PAPA",
  "QUEBEC",
  "ROMEO",
  "SIERRA",
  "TANGO",
  "UNIFORM",
  "VICTOR",
  "WHISKEY",
  "X-RAY",
  "YANKEE",
  "ZULU",
];

function _getNextNatoName() {
  const existingNames = new Set(
    (state.customQueues || []).map((q) => (q.name || "").toUpperCase().trim()),
  );
  for (const name of NATO_NAMES) {
    if (!existingNames.has(name)) return name;
  }
  let count = 2;
  while (true) {
    for (const name of NATO_NAMES) {
      const candidate = `${name} ${count}`;
      if (!existingNames.has(candidate)) return candidate;
    }
    count++;
  }
}

function _playCustomQueue(queueObj) {
  if (
    !queueObj ||
    !Array.isArray(queueObj.trackIds) ||
    queueObj.trackIds.length === 0
  )
    return;
  const trackMap = new Map(state.tracks.map((t) => [t.id, t]));
  const queueTracks = queueObj.trackIds
    .map((id) => trackMap.get(id))
    .filter(Boolean);
  if (queueTracks.length === 0) return;

  state.queue = queueTracks;
  state.queueIndex = 0;
  state.queueSource = { type: "custom_queue", name: queueObj.name };
  playTrack(state.queue[0]);
}

function _deleteCustomQueue(queueId) {
  if (!queueId) return;
  state.customQueues = (state.customQueues || []).filter(
    (q) => q.id !== queueId,
  );
  saveSetting("customQueues", state.customQueues);
  if (state.activeNavSection === "home") renderHome();
}

function _openCustomQueueModal(queueToEdit = null) {
  const existingOverlay = document.querySelector(".cqb-modal-overlay");
  if (existingOverlay) existingOverlay.remove();

  const overlay = document.createElement("div");
  overlay.className = "cqb-modal-overlay";

  const initialName = queueToEdit ? queueToEdit.name : _getNextNatoName();
  const selectedTrackIds = new Set(queueToEdit ? queueToEdit.trackIds : []);

  overlay.innerHTML = `
    <div class="cqb-modal-card">
      <div class="cqb-header">
        <div class="cqb-title-wrap">
          <div class="cqb-badge">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><line x1="14" y1="4" x2="21" y2="4"/><line x1="14" y1="9" x2="18" y2="9"/><line x1="14" y1="15" x2="21" y2="15"/><line x1="14" y1="20" x2="18" y2="20"/></svg>
            NATO CALLSIGN
          </div>
          <input type="text" id="cqb-name-input" class="cqb-name-input" value="${escapeHtml(initialName)}" placeholder="Queue Name (e.g. ALPHA)">
        </div>
        <button class="cqb-close-btn" id="cqb-close-btn" aria-label="Close">&times;</button>
      </div>

      <div class="cqb-subbar">
        <div class="cqb-search-wrap">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input type="text" id="cqb-search-input" class="cqb-search-input" placeholder="Search tracks to select...">
        </div>
        <div class="cqb-quick-actions">
          <button class="cqb-chip-btn" id="cqb-select-all">Select All</button>
          <button class="cqb-chip-btn" id="cqb-deselect-all">Clear Selection</button>
          <span class="cqb-counter" id="cqb-counter">0 selected</span>
        </div>
      </div>

      <div class="cqb-track-container" id="cqb-track-container"></div>

      <div class="cqb-footer">
        <div class="cqb-footer-info" id="cqb-footer-info">0 tracks selected</div>
        <div class="cqb-footer-btn-group">
          <button class="cqb-btn cqb-btn-secondary" id="cqb-btn-play-now">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4l12 8-12 8V4z"/></svg>
            Play Now
          </button>
          <button class="cqb-btn cqb-btn-primary" id="cqb-btn-save">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
            Save Queue
          </button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const container = overlay.querySelector("#cqb-track-container");
  const counterEl = overlay.querySelector("#cqb-counter");
  const footerInfoEl = overlay.querySelector("#cqb-footer-info");
  const searchInput = overlay.querySelector("#cqb-search-input");
  const nameInput = overlay.querySelector("#cqb-name-input");

  let filterQuery = "";

  function updateCounter() {
    const count = selectedTrackIds.size;
    counterEl.textContent = `${count} selected`;
    footerInfoEl.textContent = `${count} ${count === 1 ? "track" : "tracks"} selected`;
  }

  function renderTrackRows() {
    if (!container) return;
    container.innerHTML = "";

    const filtered = state.tracks.filter((t) => {
      if (!filterQuery) return true;
      const q = filterQuery.toLowerCase();
      const title = (t.title || "").toLowerCase();
      const artist = (getArtistText(t) || "").toLowerCase();
      const album = (t.album || "").toLowerCase();
      return title.includes(q) || artist.includes(q) || album.includes(q);
    });

    if (filtered.length === 0) {
      container.innerHTML = `<div class="cqb-empty">No matching songs found in library.</div>`;
      return;
    }

    filtered.forEach((track) => {
      const isSelected = selectedTrackIds.has(track.id);
      const row = document.createElement("div");
      row.className = "cqb-track-row" + (isSelected ? " selected" : "");
      row.dataset.trackId = track.id;

      const artSrc = track.coverArt
        ? _getCoverArtDisplayUrl(track.coverArt)
        : track._hasCoverArt
          ? `nova-media://art/${encodeURIComponent(track.id)}`
          : null;

      const thumbHtml = artSrc
        ? `<img src="${artSrc}" alt="" class="cqb-thumb-img">`
        : `<div class="art-placeholder art-${getArtIndex(track)}" style="width:36px;height:36px;font-size:12px;display:flex;align-items:center;justify-content:center;border-radius:4px;">🎵</div>`;

      row.innerHTML = `
        <div class="cqb-checkbox ${isSelected ? "checked" : ""}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
        </div>
        ${thumbHtml}
        <div class="cqb-track-meta">
          <div class="cqb-track-title">${escapeHtml(track.title || "Unknown Title")}</div>
          <div class="cqb-track-artist">${escapeHtml(getArtistText(track))}</div>
        </div>
        <div class="cqb-track-duration">${formatTime(track.duration || 0)}</div>
      `;

      row.addEventListener("click", () => {
        if (selectedTrackIds.has(track.id)) {
          selectedTrackIds.delete(track.id);
          row.classList.remove("selected");
          row.querySelector(".cqb-checkbox").classList.remove("checked");
        } else {
          selectedTrackIds.add(track.id);
          row.classList.add("selected");
          row.querySelector(".cqb-checkbox").classList.add("checked");
        }
        updateCounter();
      });

      container.appendChild(row);
    });
  }

  renderTrackRows();
  updateCounter();

  searchInput?.addEventListener("input", (e) => {
    filterQuery = e.target.value.trim();
    renderTrackRows();
  });

  overlay.querySelector("#cqb-select-all")?.addEventListener("click", () => {
    const visibleTracks = state.tracks.filter((t) => {
      if (!filterQuery) return true;
      const q = filterQuery.toLowerCase();
      return (
        (t.title || "").toLowerCase().includes(q) ||
        (getArtistText(t) || "").toLowerCase().includes(q)
      );
    });
    visibleTracks.forEach((t) => selectedTrackIds.add(t.id));
    renderTrackRows();
    updateCounter();
  });

  overlay.querySelector("#cqb-deselect-all")?.addEventListener("click", () => {
    selectedTrackIds.clear();
    renderTrackRows();
    updateCounter();
  });

  function closeSelf() {
    overlay.classList.add("closing");
    setTimeout(() => overlay.remove(), 200);
  }

  overlay.querySelector("#cqb-close-btn")?.addEventListener("click", closeSelf);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeSelf();
  });

  function saveCurrentQueue() {
    const name = nameInput.value.trim() || initialName;
    const queueObj = {
      id: queueToEdit ? queueToEdit.id : "cq-" + Date.now(),
      name: name,
      trackIds: Array.from(selectedTrackIds),
      updatedAt: Date.now(),
    };

    if (queueToEdit) {
      const idx = (state.customQueues || []).findIndex(
        (q) => q.id === queueToEdit.id,
      );
      if (idx >= 0) state.customQueues[idx] = queueObj;
      else state.customQueues.push(queueObj);
    } else {
      state.customQueues = state.customQueues || [];
      state.customQueues.push(queueObj);
    }

    saveSetting("customQueues", state.customQueues);
    if (state.activeNavSection === "home") renderHome();
    return queueObj;
  }

  overlay.querySelector("#cqb-btn-play-now")?.addEventListener("click", () => {
    if (selectedTrackIds.size === 0) return;
    const queueObj = saveCurrentQueue();
    _playCustomQueue(queueObj);
    closeSelf();
  });

  overlay.querySelector("#cqb-btn-save")?.addEventListener("click", () => {
    if (selectedTrackIds.size === 0) return;
    saveCurrentQueue();
    closeSelf();
  });
}

function renderHome() {
  // Recently Added: sort by dateAdded descending (most recent first)
  // Filter out tracks with missing title/artist to avoid "Unknown Song Unknown Artist"
  const validTracks = state.tracks.filter(
    (t) =>
      t.title &&
      t.title.trim() &&
      t.artist &&
      (typeof t.artist === "string" ? t.artist.trim() : t.artist.length > 0),
  );
  const recentlyAdded = [...validTracks]
    .sort((a, b) => {
      const da = a.dateAdded || 0;
      const db = b.dateAdded || 0;
      return db - da;
    })
    .slice(0, 6);
  const totalDuration = calcTotalDuration(state.tracks);
  renderSectionSurface(`
    <div class="home-hero">
      <img class="home-hero-bg" src="../assets/speaker-cone-bg.png" alt="">
      <div class="home-hero-content">
        <div class="section-kicker">NovaTune</div>
        <h2>Your music, ready fast.</h2>
        <p class="home-hero-stats"><span>${_getTotalTrackCount()} songs in library</span> &bull; <span>${state.playlists.length} ${state.playlists.length === 1 ? "playlist" : "playlists"}</span> &bull; <span style="white-space:nowrap;">${totalDuration}</span></p>
      </div>
      ${
        state.settings.disableCustomQueue
          ? `<button class="section-primary-btn" id="home-shuffle-btn" style="gap:8px;opacity:1;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3H21V8"/><path d="M4 20L21 3"/><path d="M21 16V21H16"/><path d="M15 15L21 21"/><path d="M4 4L9 9"/></svg>
            Shuffle Library
          </button>`
          : `<button class="section-primary-btn cqb-home-btn" id="home-custom-queue-btn">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><line x1="14" y1="4" x2="21" y2="4"/><line x1="14" y1="9" x2="18" y2="9"/><line x1="14" y1="15" x2="21" y2="15"/><line x1="14" y1="20" x2="18" y2="20"/></svg>
            Custom Queue
          </button>`
      }
    </div>

    ${
      !state.settings.disableCustomQueue
        ? `
    <div class="section-panel" style="margin-bottom: 16px;">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">
        <div class="section-panel-title" style="margin-bottom:2px; margin-left:5px;">Saved Custom Queues</div>
        <button class="cqb-chip-btn" id="home-create-queue-btn">+ New Custom Queue</button>
      </div>
      <div class="home-cq-grid" id="home-custom-queues-list"></div>
    </div>`
        : ""
    }

    <div class="section-grid">
      <div class="section-panel home-played-panel" style="margin-bottom: 50px!important;">
        <div class="section-panel-title">Recently Added</div>
        <div class="mini-track-list" id="home-recent-list"></div>
      </div>
      <div class="section-panel" style="margin-bottom: 50px!important;">
        <div class="section-panel-title">Recently Played</div>
        <div class="mini-track-list" id="home-played-list"></div>
      </div>
    </div>
  `);

  const recentList = $("home-recent-list");
  if (recentList) {
    recentList.style.fontFamily = "inherit";
    if (recentlyAdded.length === 0) {
      recentList.innerHTML =
        '<div class="section-muted">Add a folder to build your library.</div>';
    } else {
      recentlyAdded.forEach((track) => {
        const btn = createMiniTrackButton(track);
        btn.style.fontFamily = "inherit";
        recentList.appendChild(btn);
      });
    }
  }

  const playedList = $("home-played-list");
  if (playedList) {
    playedList.style.fontFamily = "inherit";
    if (state.recentlyPlayed.length === 0) {
      playedList.innerHTML =
        '<div class="section-muted">Nothing played yet.</div>';
    } else {
      state.recentlyPlayed
        .filter((t) => t.title && t.title.trim())
        .forEach((track) => {
          const btn = createMiniTrackButton(track);
          btn.style.fontFamily = "inherit";
          playedList.appendChild(btn);
        });
    }
  }

  const customQueuesList = $("home-custom-queues-list");
  if (customQueuesList) {
    if (!state.customQueues || state.customQueues.length === 0) {
      customQueuesList.innerHTML = `<div class="section-muted" style="padding:4px 10px;">No custom queues saved yet. Click "Custom Queue" to create your first custom queue!</div>`;
    } else {
      customQueuesList.innerHTML = "";
      state.customQueues.forEach((cq) => {
        const card = document.createElement("div");
        card.className = "home-cq-card";
        const trackCount = (cq.trackIds || []).length;
        card.innerHTML = `
          <div class="home-cq-badge">${escapeHtml(cq.name || "QUEUE")}</div>
          <div class="home-cq-meta">
            <div class="home-cq-name">${escapeHtml(cq.name || "Custom Queue")}</div>
            <div class="home-cq-sub">${trackCount} ${trackCount === 1 ? "song" : "songs"}</div>
          </div>
          <div class="home-cq-actions">
            <button class="home-cq-action-btn home-cq-play-btn" title="Play Queue"><svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4l12 8-12 8V4z"/></svg></button>
            <button class="home-cq-action-btn home-cq-edit-btn" title="Edit Queue"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg></button>
            <button class="home-cq-action-btn home-cq-delete-btn" title="Delete Queue"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
          </div>
        `;

        card
          .querySelector(".home-cq-play-btn")
          ?.addEventListener("click", (e) => {
            e.stopPropagation();
            _playCustomQueue(cq);
          });
        card
          .querySelector(".home-cq-edit-btn")
          ?.addEventListener("click", (e) => {
            e.stopPropagation();
            _openCustomQueueModal(cq);
          });
        card
          .querySelector(".home-cq-delete-btn")
          ?.addEventListener("click", (e) => {
            e.stopPropagation();
            _deleteCustomQueue(cq.id);
          });

        customQueuesList.appendChild(card);
      });
    }
  }

  $("home-custom-queue-btn")?.addEventListener("click", () =>
    _openCustomQueueModal(),
  );
  $("home-create-queue-btn")?.addEventListener("click", () =>
    _openCustomQueueModal(),
  );
  // Fallback: Shuffle & Play shown when user opts out of Custom Queue in Settings
  $("home-shuffle-btn")?.addEventListener("click", () => {
    if (!state.tracks || state.tracks.length === 0) return;
    const shuffled = [...state.tracks].sort(() => Math.random() - 0.5);
    state.queue = shuffled;
    state.queueIndex = 0;
    state.shuffleEnabled = true;
    playTrack(shuffled[0]);
  });
  $("home-library-btn")?.addEventListener("click", () =>
    navigateFromSurface("library"),
  );
  $("home-playlists-btn")?.addEventListener("click", () =>
    navigateFromSurface("playlists"),
  );
  $("home-eq-btn")?.addEventListener("click", () =>
    navigateFromSurface("equalizer"),
  );
}

function navigateFromSurface(section) {
  const item = document.querySelector(`.nav-item[data-section="${section}"]`);
  if (item) item.click();
}

function createMiniTrackButton(track) {
  const button = document.createElement("button");
  button.className = "mini-track-row";
  const miniArtSrc = track.coverArt
    ? _getCoverArtDisplayUrl(track.coverArt)
    : track._hasCoverArt
      ? `nova-media://art/${encodeURIComponent(track.id)}`
      : null;
  const art = miniArtSrc
    ? `<img src="${miniArtSrc}" alt="">`
    : `<div class="art-placeholder art-${getArtIndex(track)}">&#127925;</div>`;
  button.innerHTML = `
    <span class="mini-track-thumb">${art}</span>
    <span class="mini-track-copy">
      <span>${escapeHtml(track.title || "Untitled")}</span>
      <small>${escapeHtml(getArtistText(track))}</small>
    </span>
  `;
  button.addEventListener("click", () => {
    prefetchLyrics(track); // start lyrics race before audio init
    // BUGFIX: Previously this used `[track, ...remaining]` where
    // `remaining = state.tracks.filter(t => t.id !== track.id)`. That built
    // a queue that started at the clicked track then jumped back to song #1
    // of the entire library — ignoring the user's current sort / filter and
    // breaking the "Next" button's continuity.
    //
    // Now we build the queue from the user's current filtered+sorted view
    // (state.filteredTracks, falling back to state.tracks) and slice from
    // the clicked track's position, so "Next" advances through the visible
    // arrangement. Wrap-around (before-slice appended at the end) preserves
    // the "Repeat all" feel without forcing the user to enable it.
    const sourceList = state.filteredTracks.length
      ? state.filteredTracks
      : state.tracks;
    const clickedIdx = sourceList.findIndex((t) => t.id === track.id);
    if (clickedIdx >= 0) {
      const after = sourceList.slice(clickedIdx);
      const before = sourceList.slice(0, clickedIdx);
      state.queue = [...after, ...before];
    } else {
      // Track isn't in the current view (e.g. it's from "Recently Played"
      // but the library has been re-sorted). Fall back to a single-track
      // queue — the user can still click another song to rebuild it.
      state.queue = [track];
    }
    state.queueIndex = 0;
    state.queueSource = null; // playing from library / recently played
    playTrack(track);
  });
  return button;
}

function _applyAccentColor(hex) {
  document.documentElement.style.setProperty("--green", hex);
  document.documentElement.style.setProperty("--green-hover", hex);
  // Push new colour to SquigglyProgress instances (Worker or main-thread)
  if (squigglyNP) {
    squigglyNP.waveColor = hex;
    if (squigglyNP._useWorker && squigglyNP.worker)
      squigglyNP.worker.postMessage({ type: "setWaveColor", waveColor: hex });
  }
  if (squigglyOV) {
    squigglyOV.waveColor = hex;
    if (squigglyOV._useWorker && squigglyOV.worker)
      squigglyOV.worker.postMessage({ type: "setWaveColor", waveColor: hex });
  }
}

function _applyVolumeBarMode(mode) {
  const volGroup = document.querySelector(".vol-group");
  if (!volGroup) return;
  volGroup.classList.toggle("volume-always", mode === "always");
}

function _applyNavMode(mode) {
  let card = document.getElementById("floating-nav-card");
  if (!card) {
    // Card may not exist yet — create it so nav mode can be applied
    if (typeof _createFloatingNavCard === "function") {
      card = _createFloatingNavCard();
    }
  }
  if (!card) return;
  card.classList.toggle("nav-always", mode === "always");
  card.classList.toggle("nav-hover", mode === "hover");
  card.classList.toggle("nav-icon", mode === "icon");

  const trigger = document.getElementById("float-nav-trigger");

  if (mode === "always" && window.innerWidth <= 950) {
    // Show immediately only when the real sidebar is already hidden
    card.style.display = "flex";
    requestAnimationFrame(() => card.classList.add("visible"));
    if (trigger) {
      trigger.classList.add("hidden");
      trigger.classList.remove("nav-open");
    }
  } else if (mode === "hover") {
    // In hover mode: hide the card completely unless user hovers near the edge
    card.classList.remove("visible");
    card.style.display = "none";
    if (trigger) {
      trigger.classList.add("hidden");
      trigger.classList.remove("nav-open");
    }
  } else if (mode === "icon") {
    // Icon mode: hide the floating card itself — it pops open on trigger click
    card.classList.remove("visible");
    card.style.display = "none";
    // Show the trigger ONLY on narrow screens (≤950px) where the real sidebar
    // is hidden. On wide screens the sidebar is always visible — trigger must stay hidden.
    if (trigger) {
      trigger.classList.remove("nav-open");
      if (window.innerWidth <= 950) {
        trigger.classList.remove("hidden");
      } else {
        trigger.classList.add("hidden");
      }
      // Wire the toggle (idempotent — only wire once via flag)
      if (!trigger._navIconWired) {
        trigger._navIconWired = true;
        trigger.addEventListener("click", (e) => {
          e.stopPropagation();
          const isOpen = card.classList.contains("visible");
          if (isOpen) {
            card.classList.remove("visible");
            trigger.classList.remove("nav-open");
            trigger.dataset.tooltip = "Menu";
            card.addEventListener(
              "transitionend",
              () => {
                if (!card.classList.contains("visible"))
                  card.style.display = "none";
              },
              { once: true },
            );
          } else {
            card.style.display = "flex";
            requestAnimationFrame(() => {
              card.classList.add("visible");
              trigger.classList.add("nav-open");
              trigger.dataset.tooltip = "Close";
            });
          }
        });
        // Close the card when clicking outside of it or the trigger
        document.addEventListener("click", (e) => {
          if (
            card.classList.contains("nav-icon") &&
            card.classList.contains("visible") &&
            !e.target.closest("#floating-nav-card") &&
            !e.target.closest("#float-nav-trigger")
          ) {
            card.classList.remove("visible");
            trigger.classList.remove("nav-open");
            trigger.dataset.tooltip = "Menu";
            card.addEventListener(
              "transitionend",
              () => {
                if (!card.classList.contains("visible"))
                  card.style.display = "none";
              },
              { once: true },
            );
          }
        });
        // Resize: hide trigger when sidebar reappears (>950px), show when it collapses
        window.addEventListener("resize", () => {
          if (!card.classList.contains("nav-icon")) return;
          if (window.innerWidth > 950) {
            trigger.classList.add("hidden");
            if (card.classList.contains("visible")) {
              card.classList.remove("visible");
              trigger.classList.remove("nav-open");
              card.style.display = "none";
            }
          } else {
            trigger.classList.remove("hidden");
          }
        });
      }
    }
  }
  // If mode === "always" but screen is wide (>950px), do nothing —
  // the real sidebar is visible and the floating card should stay hidden.
}

function _applyFont(font) {
  const f = font === "figtree" ? "Figtree" : "Outfit";
  document.documentElement.style.setProperty(
    "--app-font",
    `"${f}", sans-serif`,
  );
  document.body.style.fontFamily = `var(--app-font)`;
}

function _applyGlassMode(on) {
  document.documentElement.dataset.glass = on === true ? "on" : "off";
}

function _applyThemeMode(theme) {
  const mode = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", mode);
  if (squigglyNP && typeof squigglyNP.setThemeMode === "function") {
    squigglyNP.setThemeMode(mode);
  }
  if (squigglyOV && typeof squigglyOV.setThemeMode === "function") {
    squigglyOV.setThemeMode(mode);
  }
}

function _applyUiScale(scale) {
  const n = parseFloat(scale);
  const s = !isNaN(n) && n >= 0.7 && n <= 2.0 ? n.toFixed(2) : "1.00";
  document.documentElement.style.setProperty("--ui-scale", s);
  document.documentElement.style.overflow = "hidden";
  document.body.style.zoom = s;
  document.body.style.overflow = "hidden";
}

/**
 * Apply the scrubber thumb style to both squiggly progress instances.
 * "circle"   = perfect filled circle (default)
 * "amoeba"   = rounded rectangle (pill-like)
 * "snake"    = segmented snake body eating dots along the track
 * "pacman"   = chomping Pac-Man eating pellets along the track
 * "ant"      = segmented ant with legs, antennae, and a crumb waiting at the end
 * "firefly"  = glowing pulsing head with a fading light-trail behind it
 */
function _applySquigglyThumbStyle(style) {
  const s = ["amoeba", "boring", "snake", "pacman", "ant", "firefly"].includes(
    style,
  )
    ? style
    : "circle";
  if (squigglyNP) squigglyNP.setThumbStyle(s);
  if (squigglyOV) squigglyOV.setThumbStyle(s);
}

function _setControlsVisible(visible) {
  const bar = $("now-playing");
  if (bar) bar.classList.toggle("hidden", !visible);
  const floatCard = $("np-float-card");
  if (floatCard) floatCard.classList.toggle("hidden", !visible);
}

/**
 * Update the now-playing title with marquee scroll when text overflows.
 * Duplicates the text so the scroll loops seamlessly.
 */
function _updateNpTitle(text) {
  const titleEl = $("np-title");
  const wrapEl = $("np-title-wrap");
  if (!titleEl || !wrapEl) return;

  // Reset: single text, no marquee, normal padding
  titleEl.textContent = text;
  titleEl.classList.remove("marquee");
  titleEl.style.paddingRight = "";

  // Force reflow so we can measure
  void titleEl.offsetWidth;

  // Check if text overflows the wrapper
  const wraps = titleEl.scrollWidth > wrapEl.clientWidth + 2;
  if (wraps && wrapEl.clientWidth > 30) {
    // Duplicate the text so the marquee loops seamlessly
    const gap = "\u00A0\u00A0\u00A0\u2022\u00A0\u00A0\u00A0"; // "  •  " — visual separator
    titleEl.textContent = text + gap + text + gap;
    titleEl.style.paddingRight = "24px";
    titleEl.classList.add("marquee");
  }
}

async function _loadRecentPlayed() {
  const ids = Array.isArray(state.settings.recentlyPlayed)
    ? state.settings.recentlyPlayed
    : [];
  const byId = new Map(state.tracks.map((track) => [track.id, track]));

  // BUGFIX (Task 5 — Recently Played not surviving restart for large
  // libraries): _loadLibrary only hydrates state.tracks with the FIRST
  // PAGE (500 tracks) at this point in startup; the rest load in the
  // background. A recently-played track that isn't in that first page
  // was silently `.filter(Boolean)`-ed out here, so on every restart the
  // Recently Played list would lose any entry outside the first page —
  // even though the ids themselves were correctly persisted to
  // settings.json. Fetch the missing ones individually via the same
  // library:get-by-id lookup already used to restore the last-played
  // queue track below, instead of dropping them.
  const resolved = await Promise.all(
    ids.map(async (id) => {
      const cached = byId.get(id);
      if (cached) return cached;
      try {
        const res = await window.novaAPI.invoke("library:get-by-id", id);
        if (res && res.success && res.track) return res.track;
      } catch (err) {
        console.warn("[RecentlyPlayed] Failed to resolve track", id, err);
      }
      return null;
    }),
  );
  state.recentlyPlayed = resolved.filter(Boolean);

  const saved = state.settings._queue;
  if (saved && saved.id) {
    state.queueSource = saved.source || null;
    const trackIdToPlay = saved.id;
    let trackToPlay = byId.get(trackIdToPlay);

    if (!trackToPlay) {
      // The track isn't in page 0. Fetch it instantly so we can preload!
      try {
        const res = await window.novaAPI.invoke(
          "library:get-by-id",
          trackIdToPlay,
        );
        if (res && res.success && res.track) {
          trackToPlay = res.track;
        }
      } catch (err) {
        console.warn("Failed to fetch restored track:", err);
      }
    }

    if (trackToPlay) {
      // Temporarily set the queue to just this track until full library loads
      state.queue = [trackToPlay];
      state.queueIndex = 0;
      state.currentTrack = trackToPlay;

      // Do NOT show controls yet — preload the track first so play is instant
      _updateNpTitle(trackToPlay.title || "Unknown");
      const npArtist = $("np-artist");
      if (npArtist) npArtist.textContent = getArtistText(trackToPlay);

      const artIdx = getArtIndex(trackToPlay);

      // Update np-art (bottom bar)
      const npArt = $("np-art");
      if (npArt) {
        const npArtSrc = _resolveCoverArtSrc(trackToPlay);
        npArt.innerHTML = npArtSrc
          ? `<img src="${npArtSrc}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;border:none;outline:none;">`
          : `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
        if (npArtSrc)
          npArt.querySelector("img")?.addEventListener(
            "error",
            () => {
              npArt.innerHTML = `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
            },
            { once: true },
          );
      }

      // BUGFIX: Also update the overlay (ov-title, ov-artist, ov-art, ov-mini-*)
      // Previously, when restoring a saved queue, only the bottom bar was updated.
      // The overlay showed stale/empty content, no dynamics, and no lyrics.
      const ovTitle = $("ov-title");
      if (ovTitle) ovTitle.textContent = trackToPlay.title || "Unknown";
      const ovArtist = $("ov-artist");
      if (ovArtist) ovArtist.textContent = getArtistText(trackToPlay);
      const ovMiniTitle = $("ov-mini-title");
      if (ovMiniTitle) ovMiniTitle.textContent = trackToPlay.title || "Unknown";
      const ovMiniArtist = $("ov-mini-artist");
      if (ovMiniArtist) ovMiniArtist.textContent = getArtistText(trackToPlay);

      const ovArtSrc = _resolveCoverArtSrc(trackToPlay);
      const ovArt = $("ov-art");
      const ovMiniArt = $("ov-mini-art");
      if (ovArt) {
        ovArt.innerHTML = ovArtSrc
          ? `<img src="${ovArtSrc}" alt="Cover Art" style="width:100%;height:100%;object-fit:cover;display:block;border:none;outline:none;" />`
          : `<div class="art-placeholder art-${artIdx}" style="font-size:56px">&#127925;</div>`;
        if (ovArtSrc)
          ovArt.querySelector("img")?.addEventListener(
            "error",
            () => {
              ovArt.innerHTML = `<div class="art-placeholder art-${artIdx}" style="font-size:56px">&#127925;</div>`;
            },
            { once: true },
          );
      }
      if (ovMiniArt) {
        ovMiniArt.innerHTML = ovArtSrc
          ? `<img src="${ovArtSrc}" alt="Cover Art" style="width:100%;height:100%;object-fit:cover;display:block;border:none;outline:none;" />`
          : `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
        if (ovArtSrc)
          ovMiniArt.querySelector("img")?.addEventListener(
            "error",
            () => {
              ovMiniArt.innerHTML = `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
            },
            { once: true },
          );
      }

      // BUGFIX: Update floating art card (small screens)
      const floatTitle = $("np-float-title");
      const floatArtist = $("np-float-artist");
      const floatArt = $("np-float-art");
      if (floatTitle) floatTitle.textContent = trackToPlay.title || "Unknown";
      if (floatArtist) floatArtist.textContent = getArtistText(trackToPlay);
      if (floatArt) {
        const floatSrc = _resolveCoverArtSrc(trackToPlay);
        floatArt.innerHTML = floatSrc
          ? `<img src="${floatSrc}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;border-radius:10px;border:none;outline:none;">`
          : `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
        if (floatSrc)
          floatArt.querySelector("img")?.addEventListener(
            "error",
            () => {
              floatArt.innerHTML = `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
            },
            { once: true },
          );
      }

      _setNpBg(trackToPlay);

      // BUGFIX: Fetch lyrics for the restored track so they appear in overlay
      lastActiveIdx = -1;
      _fetchLyrics(trackToPlay);

      // BUGFIX: Show lyrics toggle button
      const lyricsToggle = $("lyrics-toggle-btn");
      if (lyricsToggle) lyricsToggle.style.display = "inline-flex";

      // BUGFIX: Sync heart/favorite button state
      _syncHeartButton();

      // Update OS media session so taskbar/lockscreen shows the restored track
      // but marks playback as PAUSED — the track hasn't started yet.
      // Do NOT call _updateMediaSession(trackToPlay) here because that function sets
      // playbackState="playing", which confuses SMTC/Windows into thinking
      // music is actively playing before the user clicks anything.
      if ("mediaSession" in navigator) {
        const artSrc = _resolveCoverArtSrc(trackToPlay);
        navigator.mediaSession.metadata = new MediaMetadata({
          title: trackToPlay.title || "Unknown",
          artist:
            typeof trackToPlay.artist === "string"
              ? trackToPlay.artist
              : Array.isArray(trackToPlay.artist)
                ? trackToPlay.artist.join(", ")
                : "Unknown Artist",
          album: trackToPlay.album || "",
          artwork: [],
        });
        if (artSrc) {
          if (/^(https?|data|blob):/.test(artSrc)) {
            navigator.mediaSession.metadata.artwork = [{ src: artSrc }];
          } else {
            fetch(artSrc)
              .then((r) => r.blob())
              .then((blob) => {
                const url = URL.createObjectURL(blob);
                if (navigator.mediaSession.metadata)
                  navigator.mediaSession.metadata.artwork = [{ src: url }];
              })
              .catch(() => {});
          }
        }
        navigator.mediaSession.playbackState = "paused";
      }

      // BUGFIX: Highlight the active track in the virtual list
      updateActiveTrackRows(null, trackToPlay.id);

      // Silently preload into AudioEngine; show controls only once buffered.
      // Returns the promise so DOMContentLoaded can await it before dismissing
      // the splash screen (the user should see "ready" not "loading").
      // consecutiveFailures is reset to 0 here so that a preload error on
      // startup doesn't count against the playNext() skip budget.
      state.consecutiveFailures = 0;
      return audioEngine
        .preload(trackToPlay.filePath)
        .then(() => {
          _setControlsVisible(true);
          // preload() no longer calls init(), so _isInitialized stays false
          // until the user's first play click. togglePlayPause() will detect
          // readyState > 0 (buffered) + _isInitialized=false and call
          // playTrack() which initialises the AudioContext with a user gesture.
          state.isPlaying = false; // not playing yet, just buffered
          _updatePlayPauseIcon(false);
        })
        .catch(() => {
          // Preload failed/timed out — clear src so readyState=0 and
          // togglePlayPause re-delegates to playTrack on next play click.
          audioEngine.clearSrc();
          _setControlsVisible(true);
        });
    }
    console.log(`[queue] Restored track ID ${saved.id} for preload.`);
  }
  return Promise.resolve();
}

/**
 * Fully map the saved queue once the progressive background load completes.
 */
function _restoreFullQueue() {
  const saved = state.settings._queue;
  if (!saved || !saved.id) return;
  // Build the queue fresh from the library in its current sort order —
  // next/prev then walk the library exactly as it's sorted right now,
  // rather than replaying a stale snapshot from last session.
  const source =
    state.filteredTracks && state.filteredTracks.length
      ? state.filteredTracks
      : state.tracks;
  const idx = source.findIndex((t) => t.id === saved.id);
  if (idx === -1) return;
  state.queue = source.slice();
  state.queueIndex = idx;
  // Keep currentTrack pointing at the same object instance now in the queue.
  if (state.currentTrack && state.currentTrack.id === saved.id) {
    state.currentTrack = state.queue[idx];
  }
  console.log(
    `[queue] Restored queue from library sort (${state.queue.length} tracks), index ${idx}.`,
  );
}

function renderSettings() {
  const accentPresets = [
    { color: "#1ed760", label: "Spotify Green" },
    { color: "#00bfff", label: "Sky Blue" },
    { color: "#ff6b35", label: "Orange" },
    { color: "#f7c948", label: "Yellow" },
    { color: "#3de0c0", label: "Mint" },
    { color: "#e040fb", label: "Pink" },
    { color: "#ff4d6d", label: "Red" },
    { color: "#a8edea", label: "Ice" },
  ];
  const currentAccent = state.settings.accentColor || "#1ed760";

  const scanFolders = Array.isArray(state.settings.scanFolders)
    ? state.settings.scanFolders
    : [];
  let foldersListHtml = "";
  if (scanFolders.length > 0) {
    foldersListHtml = `
      <div class="settings-folders-list" style=" margin-top: 10px; display: flex; flex-direction: column; gap: 8px;">
        ${scanFolders
          .map(
            (folder, idx) => `
          <div class="settings-folder-item" style="display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px;">
            <span style="font-size: 13px; color: var(--text-secondary); text-overflow: ellipsis; overflow: hidden; white-space: nowrap; max-width: 70%;" title="${escapeHtml(folder)}">${escapeHtml(folder)}</span>
            <div style="display: flex; gap: 6px;">
              <button class="folder-refresh-btn" data-folder="${escapeHtml(folder)}" style="padding: 4px 8px; font-size: 11px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface-3); color: var(--text-primary); cursor: default; display: flex; align-items: center; gap: 4px; transition: background 0.15s; font-family: inherit;">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="width:11px;height:11px;"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg> Refresh
              </button>
              <button class="folder-remove-btn" data-folder="${escapeHtml(folder)}" style="padding: 4px 8px; font-size: 11px; border-radius: 6px; border: 1px solid rgba(255, 0, 0, 0.2); background: rgba(255, 0, 0, 0.05); color: #ff5c5c; cursor: default; transition: background 0.15s; font-family: inherit;">
                Remove
              </button>
            </div>
          </div>
        `,
          )
          .join("")}
      </div>
    `;
  }

  renderSectionSurface(`
    <div class="settings-layout">
      <!-- Row 1: Playback -->
      <div class="section-panel">
        <div class="section-panel-title">Playback</div>
        <label class="settings-row">
          <span>Shuffle by default</span>
          <input type="checkbox" id="setting-shuffle">
        </label>
        <label class="settings-row">
          <span>Show lyrics panel when available</span>
          <input type="checkbox" id="setting-lyrics">
        </label>
        <label class="settings-row">
          <span>Hardware acceleration</span>
          <input type="checkbox" id="setting-hardware">
        </label>
        <label style="margin-top: -10px" class="settings-row settings-row--divider">
          <span>Expanded sidebar <span style="font-size:10px;color:var(--text-muted);font-weight:400;">(Experimental — show full sidebar on smaller screens)</span></span>
          <input type="checkbox" id="setting-expanded-sidebar">
        </label>
        <label class="settings-row settings-row--divider">
          <span>Disable Custom Queue (NATO) <span style="font-size:10px;color:var(--text-muted);font-weight:400;">(Replaces Custom Queue button &amp; section on Home with Shuffle &amp; Play)</span></span>
          <input type="checkbox" id="setting-disable-custom-queue">
        </label>
        <label class="settings-row settings-row--divider">
          <span>Full glassmorphism</span>
          <input type="checkbox" id="setting-fullglass">
        </label>
        <div class="settings-row settings-row--wrap">
          <span>Volume bar</span>
          <div class="settings-btn-group">
            <button type="button" class="vol-mode-btn settings-toggle-btn${(state.settings.volumeBarMode || "hover") === "hover" ? " active" : ""}" data-mode="hover">On Hover</button>
            <button type="button" class="vol-mode-btn settings-toggle-btn${(state.settings.volumeBarMode || "hover") === "always" ? " active" : ""}" data-mode="always">Visible</button>
          </div>
        </div>
        <div class="settings-row settings-row--wrap">
          <span>Download format <span style="font-size:10px;color:var(--text-muted);font-weight:400;">(M4A = instant, original quality &bull; MP3 320k = universal)</span></span>
          <div class="settings-btn-group">
            <button type="button" class="dlfmt-btn settings-toggle-btn${state.settings.downloadFormat === "mp3" ? " active" : ""}" data-mode="mp3">MP3</button>
            <button type="button" class="dlfmt-btn settings-toggle-btn${state.settings.downloadFormat !== "mp3" ? " active" : ""}" data-mode="m4a">M4A</button>
          </div>
        </div>
        <div class="settings-row settings-row--wrap">
          <span>Side menu (compact view)</span>
          <div class="settings-btn-group">
            <button type="button" class="nav-mode-btn settings-toggle-btn${(state.settings.navMode || "hover") === "hover" ? " active" : ""}" data-mode="hover">On Hover</button>
            <button type="button" class="nav-mode-btn settings-toggle-btn${(state.settings.navMode || "hover") === "always" ? " active" : ""}" data-mode="always">Always Visible</button>
            <button type="button" class="nav-mode-btn settings-toggle-btn${(state.settings.navMode || "hover") === "icon" ? " active" : ""}" data-mode="icon" title="Show a menu icon button to open the nav panel">Icon</button>
          </div>
        </div>
        <div class="settings-row settings-row--wrap">
          <span>Volume on launch</span>
          <div class="settings-btn-group">
            <button type="button" class="volpersist-mode-btn settings-toggle-btn${(state.settings.volumePersistMode || "persist") === "persist" ? " active" : ""}" data-mode="persist" title="Restore the last volume you used on every launch">Save &amp; Restore</button>
            <button type="button" class="volpersist-mode-btn settings-toggle-btn${(state.settings.volumePersistMode || "persist") === "safe" ? " active" : ""}" data-mode="safe" title="Always revert to a safe volume on launch">Safe Volume</button>
          </div>
        </div>
        <div class="settings-row settings-row--wrap"${(state.settings.volumePersistMode || "persist") === "safe" ? "" : ' style="opacity:0.55;"'}>
          <span>Safe volume level</span>
          <div style="display:flex;align-items:center;gap:10px;flex:1;min-width:160px;max-width:280px;">
            <input type="range" id="setting-safe-volume" min="0" max="100" step="1" value="${Math.round((typeof state.settings.safeVolume === "number" ? state.settings.safeVolume : 0.5) * 100)}" style="flex:1;cursor:default;">
            <span id="setting-safe-volume-label" style="font-size:12px;color:var(--text-secondary);font-variant-numeric:tabular-nums;min-width:36px;text-align:right;">${Math.round((typeof state.settings.safeVolume === "number" ? state.settings.safeVolume : 0.5) * 100)}%</span>
          </div>
        </div>
        <div class="settings-row settings-row--wrap">
          <span>Volume Boost (up to 200%)</span>
          <div style="display:flex;align-items:center;gap:10px;flex:1;min-width:160px;max-width:280px;">
            <input type="range" id="setting-volume-boost" min="100" max="200" step="1" value="${Math.round((typeof state.volumeBoost === "number" ? state.volumeBoost : 1.0) * 100)}" style="flex:1;cursor:default;">
            <span id="setting-volume-boost-label" style="font-size:12px;color:var(--text-secondary);font-variant-numeric:tabular-nums;min-width:36px;text-align:right;">${Math.round((typeof state.volumeBoost === "number" ? state.volumeBoost : 1.0) * 100)}%</span>
          </div>
        </div>
      </div>

      <!-- Row 2: Accent Colour -->
      <div class="section-panel">
        <div class="section-panel-title">Accent Colour</div>
        <div class="settings-accent-body">
          <div id="accent-swatches" style="display:flex;flex-wrap:wrap;gap:8px;">
            ${accentPresets
              .map(
                (p) => `
              <button
                class="accent-swatch${p.color === currentAccent ? " active" : ""}"
                data-color="${p.color}"
                title="${p.label}"
                style="background:${p.color};width:28px;height:28px;border-radius:50%;border:2px solid ${p.color === currentAccent ? "#fff" : "transparent"};cursor:default;flex-shrink:0;transition:border-color 0.15s,transform 0.1s;"
              ></button>
            `,
              )
              .join("")}
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <label style="font-size:13px;color:var(--text-secondary);">Custom:</label>
            <input type="color" id="accent-custom" value="${currentAccent}"
              style="width:36px;height:28px;border:1px solid #333;border-radius:6px;background:var(--surface);cursor:default;padding:2px;flex-shrink:0;">
            <span id="accent-hex" style="font-size:12px;color:var(--text-muted);font-variant-numeric:tabular-nums;">${currentAccent}</span>
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <button type="button" id="accent-dynamic-btn" class="accent-dynamic-btn${state.dynamicAccentColor ? " active" : ""}"
              style="font-family:inherit;font-size:12px;padding:5px 14px;border-radius:6px;border:1px solid var(--border);cursor:default;transition:background 0.15s,color 0.15s,border-color 0.15s;display:flex;align-items:center;gap:6px;flex-shrink:0;">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:12px;height:12px;"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
              Dynamic (from album art)
            </button>
            <span style="font-size:11px;color:var(--text-muted);">${state.dynamicAccentColor ? "Changes with each song" : ""}</span>
          </div>
        </div>
      </div>

      <!-- Row 2b: Theme Mode & Scaling -->
      <div class="section-panel">
        <div class="section-panel-title">Startup &amp; Appearance</div>
        <div class="settings-row settings-row--wrap">
          <span>Startup section</span>
          <div class="nova-dropdown" id="setting-start-section" data-value="${state.settings.startSection || "library"}" style="position:relative;min-width:220px;">
            <button type="button" class="nova-dropdown__trigger" style="width:100%;display:flex;align-items:center;justify-content:space-between;gap:10px;background:var(--surface-2,var(--surface));color:var(--text-primary);border:1px solid var(--border);border-radius:8px;padding:7px 14px;font-size:13px;cursor:pointer;transition:border-color .15s;">
              <span class="nova-dropdown__label">${{ library: "Music Library (Default)", artists: "Artists", albums: "Albums", playlists: "Playlists", home: "Home", queue: "Play Queue", equalizer: "Equalizer" }[state.settings.startSection || "library"]}</span>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:.7;transition:transform .2s;"><polyline points="6 9 12 15 18 9"/></svg>
            </button>
            <ul class="nova-dropdown__menu" style="display:none;position:absolute;top:calc(100% + 6px);right:0;min-width:100%;background:var(--surface-2,var(--surface));border:1px solid var(--border);border-radius:8px;padding:6px;margin:0;list-style:none;z-index:999;box-shadow:0 8px 24px rgba(0,0,0,.4);flex-direction:column;gap:4px;">
              ${[
                ["library", "Music Library (Default)"],
                ["artists", "Artists"],
                ["albums", "Albums"],
                ["playlists", "Playlists"],
                ["home", "Home"],
                ["queue", "Play Queue"],
                ["equalizer", "Equalizer"],
              ]
                .map(
                  ([v, l]) =>
                    `<li data-value="${v}" style="padding:9px 12px;border-radius:6px;cursor:pointer;font-size:13px;display:flex;align-items:center;gap:8px;color:var(--text-primary);transition:background .15s, color .15s;${(state.settings.startSection || "library") === v ? "background:color-mix(in srgb, var(--green, #1ed760) 14%, transparent);color:var(--green, #1ed760);font-weight:600;" : ""}">${(state.settings.startSection || "library") === v ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' : ""}<span>${l}</span></li>`,
                )
                .join("")}
            </ul>
          </div>
        </div>
        <div class="settings-row settings-row--wrap">
          <span>Theme mode</span>
          <div class="settings-btn-group">
            <button type="button" class="theme-mode-btn settings-toggle-btn${(state.settings.theme || "dark") === "dark" ? " active" : ""}" data-theme="dark">Dark (Default)</button>
            <button type="button" class="theme-mode-btn settings-toggle-btn${(state.settings.theme || "dark") === "light" ? " active" : ""}" data-theme="light">Light</button>
          </div>
        </div>
        <div class="settings-row settings-row--wrap">
          <span>Interface scaling <span style="font-size:10px;color:var(--text-muted);font-weight:400;">(for high-DPI / 1440p displays)</span></span>
          <div style="display:flex;align-items:center;gap:12px;flex:1;min-width:180px;max-width:320px;">
            <input type="range" id="setting-ui-scale" min="100" max="200" step="1" value="${Math.round(parseFloat(state.settings.uiScale || "1") * 100)}" style="flex:1;cursor:default;">
            <span id="setting-ui-scale-label" style="font-size:13px;font-weight:600;color:var(--text-primary);font-variant-numeric:tabular-nums;min-width:42px;text-align:right;">${Math.round(parseFloat(state.settings.uiScale || "1") * 100)}%</span>
          </div>
        </div>
      </div>

      <!-- Row 3: Font -->
      <div class="section-panel">
        <div class="section-panel-title">Font</div>
        <div class="settings-row settings-row--wrap">
          <span>Interface font</span>
          <div class="settings-btn-group">
            <button type="button" class="font-pick-btn settings-toggle-btn${(state.settings.font || "outfit") === "outfit" ? " active" : ""}" data-font="outfit" style="font-family:'Outfit',sans-serif;">Outfit</button>
            <button type="button" class="font-pick-btn settings-toggle-btn${(state.settings.font || "outfit") === "figtree" ? " active" : ""}" data-font="figtree" style="font-family:'Figtree',sans-serif;">Figtree</button>
          </div>
        </div>
      </div>

      <!-- Row 3b: Scrubber Head -->
      <div class="section-panel">
        <div class="section-panel-title">Scrubber Head</div>
        <div class="settings-row settings-row--wrap">
          <span>Progress bar thumb style</span>
          <div class="settings-btn-group settings-btn-group--full">
            <button type="button" class="thumbstyle-btn settings-toggle-btn${(state.settings.squigglyThumbStyle || "circle") === "circle" ? " active" : ""}" data-style="circle">
              ● Squiggly
            </button>
            <button type="button" class="thumbstyle-btn settings-toggle-btn${(state.settings.squigglyThumbStyle || "circle") === "boring" ? " active" : ""}" data-style="boring">
              ━ Boring
            </button>
            <button type="button" class="thumbstyle-btn settings-toggle-btn${(state.settings.squigglyThumbStyle || "circle") === "amoeba" ? " active" : ""}" data-style="amoeba">
              🦠 Amoeba
            </button>
            <button type="button" class="thumbstyle-btn settings-toggle-btn${(state.settings.squigglyThumbStyle || "circle") === "snake" ? " active" : ""}" data-style="snake">
              🐍 Snake
            </button>
            <button type="button" class="thumbstyle-btn settings-toggle-btn${(state.settings.squigglyThumbStyle || "circle") === "pacman" ? " active" : ""}" data-style="pacman">
              ᗧ Pac-Man
            </button>
            <button type="button" class="thumbstyle-btn settings-toggle-btn${(state.settings.squigglyThumbStyle || "circle") === "ant" ? " active" : ""}" data-style="ant">
              🐜 Ant
            </button>
            <button type="button" class="thumbstyle-btn settings-toggle-btn${(state.settings.squigglyThumbStyle || "circle") === "firefly" ? " active" : ""}" data-style="firefly">
              ✨ Firefly
            </button>
          </div>
        </div>
      </div>

      <!-- v1.1.7 — Row 4: Card Sorting -->

      <div class="section-panel">
        <div class="section-panel-title">Card Sorting</div>
        <div style="font-size:12px;color:var(--text-secondary);margin-bottom:10px;">Sort albums, artists, and playlist cards by:</div>
        <div class="settings-row settings-row--wrap">
          <div class="settings-btn-group" style="flex-wrap:wrap;gap:4px;">
            <button type="button" class="cardsort-btn settings-toggle-btn${(state.settings.cardSortMode || "alphaAsc") === "alphaAsc" ? " active" : ""}" data-mode="alphaAsc">A → Z</button>
            <button type="button" class="cardsort-btn settings-toggle-btn${(state.settings.cardSortMode || "alphaAsc") === "alphaDesc" ? " active" : ""}" data-mode="alphaDesc">Z → A</button>
            <button type="button" class="cardsort-btn settings-toggle-btn${(state.settings.cardSortMode || "alphaAsc") === "songCountDesc" ? " active" : ""}" data-mode="songCountDesc">Most Songs</button>
            <button type="button" class="cardsort-btn settings-toggle-btn${(state.settings.cardSortMode || "alphaAsc") === "songCountAsc" ? " active" : ""}" data-mode="songCountAsc">Fewest Songs</button>
            <button type="button" class="cardsort-btn settings-toggle-btn${(state.settings.cardSortMode || "alphaAsc") === "dateAddedDesc" ? " active" : ""}" data-mode="dateAddedDesc">Newest</button>
            <button type="button" class="cardsort-btn settings-toggle-btn${(state.settings.cardSortMode || "alphaAsc") === "dateAddedAsc" ? " active" : ""}" data-mode="dateAddedAsc">Oldest</button>
          </div>
        </div>
      </div>

      <!-- Row 5: Library -->
      <div class="section-panel">
        <div class="section-panel-title">Library</div>
        <div style="display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap;">
          <button class="settings-row action" id="settings-add-folder" style="flex:1;min-width:100px;margin-bottom:0;">Add Folder</button>
          ${scanFolders.length > 0 ? `<button class="settings-row action" id="settings-refresh-all" style="flex:1;min-width:100px;margin-bottom:0;background:var(--surface);">Refresh</button>` : ""}
        </div>
        ${foldersListHtml}
        <button class="settings-row action" id="settings-open-library" style="margin-top:12px;">Back to Music Library</button>
      </div>

      <!-- Row 6: Cover Art -->
      <div class="section-panel">
        <div class="section-panel-title">Cover Art</div>
        <div style="font-size:12px;color:var(--text-secondary);margin-bottom:12px;">Auto-fills missing album art by searching your music files, then iTunes &amp; Deezer online. Only fills tracks with no valid cover art.</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="settings-row action" id="settings-refill-thumbs" style="flex:1;min-width:140px;margin-bottom:0;display:flex;align-items:center;gap:7px;justify-content:center;">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;flex-shrink:0;"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
            Refill Thumbnails
          </button>
          <button class="settings-row action" id="settings-refill-thumbs-force" style="flex:1;min-width:140px;margin-bottom:0;background:var(--surface);display:flex;align-items:center;gap:7px;justify-content:center;">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;flex-shrink:0;"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
            Re-search All Art
          </button>
        </div>
        <div id="refill-art-status" style="font-size:11px;color:var(--text-muted);margin-top:8px;min-height:16px;"></div>
      </div>
    </div>

    <div style="height:30px;"></div>
  `);

  const shuffle = $("setting-shuffle");
  const lyrics = $("setting-lyrics");
  const hardware = $("setting-hardware");
  const expandedSidebar = $("setting-expanded-sidebar");
  const disableCustomQueue = $("setting-disable-custom-queue");
  const startSectionDropdown = $("setting-start-section");
  const fullGlass = $("setting-fullglass");
  if (fullGlass) fullGlass.checked = state.settings.fullGlass === true;
  fullGlass?.addEventListener("change", async (e) => {
    _applyGlassMode(e.target.checked);
    await saveSetting("fullGlass", e.target.checked);
  });

  if (startSectionDropdown) {
    const trigger = startSectionDropdown.querySelector(
      ".nova-dropdown__trigger",
    );
    const menu = startSectionDropdown.querySelector(".nova-dropdown__menu");
    const label = startSectionDropdown.querySelector(".nova-dropdown__label");
    const chevron = trigger.querySelector("svg");
    const LABELS = {
      library: "Music Library (Default)",
      artists: "Artists",
      albums: "Albums",
      playlists: "Playlists",
      home: "Home",
      queue: "Play Queue",
      equalizer: "Equalizer",
    };

    const closeMenu = () => {
      menu.style.display = "none";
      chevron.style.transform = "";
      trigger.style.borderColor = "";
    };

    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = menu.style.display === "flex";
      if (open) {
        closeMenu();
      } else {
        menu.style.display = "flex";
        chevron.style.transform = "rotate(180deg)";
        trigger.style.borderColor = "var(--green, #1ed760)";
      }
    });

    menu.addEventListener("click", async (e) => {
      const li = e.target.closest("li[data-value]");
      if (!li) return;
      const val = li.dataset.value;
      closeMenu();
      // Update label
      label.textContent = LABELS[val];
      startSectionDropdown.dataset.value = val;
      // Highlight selected item
      menu.querySelectorAll("li").forEach((item) => {
        const sel = item.dataset.value === val;
        item.style.background = sel
          ? "color-mix(in srgb, var(--green, #1ed760) 14%, transparent)"
          : "";
        item.style.color = sel
          ? "var(--green, #1ed760)"
          : "var(--text-primary)";
        item.style.fontWeight = sel ? "600" : "";
        let svg = item.querySelector("svg");
        if (sel && !svg) {
          item.insertAdjacentHTML(
            "afterbegin",
            '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
          );
        } else if (!sel && svg) {
          svg.remove();
        }
      });
      // Save
      state.settings.startSection = val;
      await saveSetting("startSection", val);
    });

    // Hover highlight
    menu.addEventListener("mouseover", (e) => {
      const li = e.target.closest("li[data-value]");
      if (li && li.dataset.value !== startSectionDropdown.dataset.value)
        li.style.background = "var(--surface-3,rgba(255,255,255,.06))";
    });
    menu.addEventListener("mouseout", (e) => {
      const li = e.target.closest("li[data-value]");
      if (li && li.dataset.value !== startSectionDropdown.dataset.value)
        li.style.background = "";
    });

    document.addEventListener(
      "click",
      (e) => {
        if (!startSectionDropdown.contains(e.target)) closeMenu();
      },
      { capture: true },
    );
  }

  if (shuffle) shuffle.checked = !!state.shuffleEnabled;
  if (lyrics) lyrics.checked = !!state.settings.showLyrics;
  if (hardware)
    hardware.checked = state.settings.hardwareAcceleration !== false;
  if (expandedSidebar)
    expandedSidebar.checked = !!state.settings.expandedSidebar;
  if (disableCustomQueue)
    disableCustomQueue.checked = !!state.settings.disableCustomQueue;

  shuffle?.addEventListener("change", async (e) => {
    state.shuffleEnabled = e.target.checked;
    if (!state.settings) state.settings = {};
    state.settings.shuffle = e.target.checked;
    const sBtn = $("shuffle-btn");
    if (sBtn) sBtn.classList.toggle("active", state.shuffleEnabled);
    await saveSetting("shuffle", state.shuffleEnabled);
  });
  lyrics?.addEventListener("change", async (e) => {
    if (!state.settings) state.settings = {};
    state.settings.showLyrics = e.target.checked;
    await saveSetting("showLyrics", e.target.checked);
    if (e.target.checked && state.currentTrack) openLyricsPanel();
    if (!e.target.checked) closeLyricsPanel();
  });
  hardware?.addEventListener("change", (e) =>
    saveSetting("hardwareAcceleration", e.target.checked),
  );
  // Task 5: Expanded sidebar setting
  expandedSidebar?.addEventListener("change", async (e) => {
    await saveSetting("expandedSidebar", e.target.checked);
    if (e.target.checked) {
      document.body.classList.add("expanded-sidebar");
    } else {
      document.body.classList.remove("expanded-sidebar");
    }
  });
  // Custom Queue opt-out: swap home hero button between CQ and Shuffle Library
  disableCustomQueue?.addEventListener("change", async (e) => {
    state.settings.disableCustomQueue = e.target.checked;
    await saveSetting("disableCustomQueue", e.target.checked);
    // Home is an offscreen cached panel (_PANEL_SECTIONS) — calling
    // renderHome() directly here writes into the #track-list fallback
    // (since _activePanelTarget isn't pointed at the Home panel from this
    // handler), leaving the real cached Home panel untouched and stale, so
    // _showCached("home", ...) later skips re-rendering it. Mark it dirty
    // and re-render it in place instead, mirroring the pattern used after
    // playback updates Home's "Recently Played" list.
    _panelDirty["home"] = true;
    if (state.activeNavSection === "home") {
      _reRenderPanel("home", renderHome);
    }
  });

  document.querySelectorAll(".dlfmt-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      document.querySelectorAll(".dlfmt-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.mode === mode);
      });
      saveSetting("downloadFormat", mode);
      window.dispatchEvent(new CustomEvent("dlfmt-changed", { detail: mode }));
    });
  });

  document.querySelectorAll(".vol-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      document.querySelectorAll(".vol-mode-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.mode === mode);
      });
      _applyVolumeBarMode(mode);
      saveSetting("volumeBarMode", mode);
    });
  });

  // v1.1.0 — Volume persistence mode toggle (Save & Restore vs Safe Volume)
  document.querySelectorAll(".volpersist-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      document.querySelectorAll(".volpersist-mode-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.mode === mode);
      });
      saveSetting("volumePersistMode", mode);
      state.settings.volumePersistMode = mode;
      // Toggle the disabled appearance of the safe-volume slider row
      const safeVolumeRow = btn
        .closest(".section-panel")
        .querySelector('input[type="range"]#setting-safe-volume')
        ?.closest(".settings-row");
      if (safeVolumeRow) {
        safeVolumeRow.style.opacity = mode === "safe" ? "1" : "0.55";
      }
      // If user just switched to "safe" mode, apply the safe volume immediately
      // so they hear what launch will sound like.
      if (mode === "safe") {
        const safeVol =
          typeof state.settings.safeVolume === "number"
            ? state.settings.safeVolume
            : 0.5;
        state.volume = Math.max(0, Math.min(1, safeVol));
        audioEngine.setVolume(state.volume);
        updateVolumeUi();
      }
    });
  });

  const _updateRangePct = (input) => {
    if (!input) return;
    const min = parseFloat(input.min) || 0;
    const max = parseFloat(input.max) || 100;
    const val = parseFloat(input.value) || 0;
    const pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
    input.style.setProperty("--range-pct", pct + "%");
    input.style.setProperty("--range-frac", (pct / 100).toFixed(4));
  };

  // v1.1.0 — Safe volume slider
  const safeVolSlider = $("setting-safe-volume");
  const safeVolLabel = $("setting-safe-volume-label");
  if (safeVolSlider) {
    _updateRangePct(safeVolSlider);
    safeVolSlider.addEventListener("input", (e) => {
      _updateRangePct(e.target);
      const pct = parseInt(e.target.value, 10) || 0;
      const vol = pct / 100;
      if (safeVolLabel) safeVolLabel.textContent = pct + "%";
      state.settings.safeVolume = vol;
      saveSetting("safeVolume", vol);
      // If currently in "safe" mode, apply the change live so the user can preview.
      if ((state.settings.volumePersistMode || "persist") === "safe") {
        state.volume = vol;
        audioEngine.setVolume(state.volume);
        updateVolumeUi();
      }
    });
  }

  document.querySelectorAll(".nav-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      document.querySelectorAll(".nav-mode-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.mode === mode);
      });
      _applyNavMode(mode);
      saveSetting("navMode", mode);
    });
  });

  document.querySelectorAll(".theme-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const theme = btn.dataset.theme;
      document.querySelectorAll(".theme-mode-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.theme === theme);
      });
      state.settings.theme = theme;
      _applyThemeMode(theme);
      saveSetting("theme", theme);
    });
  });

  const uiScaleSlider = $("setting-ui-scale");
  const uiScaleLabel = $("setting-ui-scale-label");
  if (uiScaleSlider) {
    _updateRangePct(uiScaleSlider);
    uiScaleSlider.addEventListener("input", (e) => {
      _updateRangePct(e.target);
      const pct = parseInt(e.target.value, 10);
      const scale = (pct / 100).toFixed(2);
      if (uiScaleLabel) uiScaleLabel.textContent = pct + "%";
      state.settings.uiScale = scale;
      _applyUiScale(scale);
    });
    uiScaleSlider.addEventListener("change", (e) => {
      const pct = parseInt(e.target.value, 10);
      const scale = (pct / 100).toFixed(2);
      saveSetting("uiScale", scale);
    });
  }

  // Volume boost setting slider (synced with AudioEngine & Equalizer)
  const volBoostSlider = $("setting-volume-boost");
  const volBoostLabel = $("setting-volume-boost-label");
  if (volBoostSlider) {
    _updateRangePct(volBoostSlider);
    volBoostSlider.addEventListener("input", (e) => {
      _updateRangePct(e.target);
      const pct = Number(e.target.value);
      state.volumeBoost = pct / 100;
      if (volBoostLabel) volBoostLabel.textContent = `${pct}%`;
      audioEngine.setBoost(state.volumeBoost);
    });
    volBoostSlider.addEventListener("change", () => {
      saveSetting("volumeBoost", state.volumeBoost);
    });
  }

  document.querySelectorAll(".font-pick-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const font = btn.dataset.font;
      document.querySelectorAll(".font-pick-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.font === font);
      });
      _applyFont(font);
      saveSetting("font", font);
    });
  });

  // Scrubber head thumb style buttons
  document.querySelectorAll(".thumbstyle-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const style = btn.dataset.style;
      document.querySelectorAll(".thumbstyle-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.style === style);
      });
      state.settings.squigglyThumbStyle = style;
      _applySquigglyThumbStyle(style);
      saveSetting("squigglyThumbStyle", style);
    });
  });

  // v1.1.7 — Card sort mode buttons
  document.querySelectorAll(".cardsort-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.mode;
      document.querySelectorAll(".cardsort-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.mode === mode);
      });
      saveSetting("cardSortMode", mode);
      state.settings.cardSortMode = mode;
      // Invalidate section caches so albums/artists get re-sorted on next render
      invalidateSectionCache();
      // Re-render the active section if it's albums, artists, or playlists
      if (state.activeNavSection === "albums") {
        _reRenderPanel("albums", renderAlbums);
      } else if (state.activeNavSection === "artists") {
        _reRenderPanel("artists", renderArtists);
      } else if (state.activeNavSection === "playlists") {
        _reRenderPanel("playlists", renderPlaylists);
      }
    });
  });

  $("settings-add-folder")?.addEventListener("click", () =>
    $("add-folder-nav").click(),
  );
  $("settings-open-library")?.addEventListener("click", () =>
    navigateFromSurface("library"),
  );

  // ── Refill Thumbnails (missing art only) ──
  $("settings-refill-thumbs")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const statusEl = $("refill-art-status");
    if (statusEl) statusEl.textContent = "Searching for missing cover art…";
    await _refillAllCoverArt(btn);
    if (statusEl) statusEl.textContent = "Done!";
    setTimeout(() => {
      if (statusEl) statusEl.textContent = "";
    }, 4000);
  });

  // ── Re-search All Art (force: re-searches even existing art) ──
  $("settings-refill-thumbs-force")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const statusEl = $("refill-art-status");
    if (statusEl) statusEl.textContent = "Re-searching art for all tracks…";
    btn.disabled = true;
    btn.textContent = "Re-searching…";
    try {
      const res = await window.novaAPI.invoke("coverart:refill-all", {
        force: true,
      });
      if (res?.success) {
        _showCoverArtToast(`Re-search done — ${res.filled} art(s) updated`);
        if (statusEl)
          statusEl.textContent = `Done — ${res.filled} updated, ${res.skipped} skipped`;
        setTimeout(() => {
          if (statusEl) statusEl.textContent = "";
        }, 5000);
        if (res.filled > 0 && state.tracks) {
          for (const t of state.tracks) {
            _coverArtSearchCache.delete(t.id);
            _applyCoverArtToTrack(t);
          }
        }
      }
    } catch (_) {
      if (statusEl) statusEl.textContent = "Error during re-search";
    } finally {
      btn.disabled = false;
      btn.textContent = "Re-search All Art";
    }
  });

  // Refresh all folders
  $("settings-refresh-all")?.addEventListener("click", async () => {
    console.log("[Refresh All Folders]");
    const folders = Array.isArray(state.settings.scanFolders)
      ? state.settings.scanFolders
      : [];
    if (folders.length === 0) return;

    $("scan-progress").style.display = "flex";
    $("scan-progress-bar").style.width = "0%";
    $("scan-progress-text").textContent = "Refreshing library...";

    for (const folderPath of folders) {
      await window.novaAPI.invoke("library:scan", folderPath);
    }

    $("scan-progress").style.display = "none";
    _bustIDBThumbCache();
    // v1.0.15: Force manifest rebuild + clear decoder/atlas for new tracks
    try {
      await window.novaAPI.invoke("library:rebuild-manifest");
    } catch (_) {}
    manifestDecoder = null;
    thumbnailAtlas.clear();
    try {
      await _idbSet("bg-cache::missing-thumbnails", null);
      await _idbSet("bg-cache::thumbnail-atlas", null);
    } catch (_) {}
    await _loadLibrary();
    _reRenderPanel("settings", renderSettings);
  });

  // Individual folder refresh
  document.querySelectorAll(".folder-refresh-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const folderPath = btn.dataset.folder;
      console.log("[Refresh Folder]", folderPath);

      $("scan-progress").style.display = "flex";
      $("scan-progress-bar").style.width = "0%";
      $("scan-progress-text").textContent = `Scanning ${folderPath}...`;

      const scanResult = await window.novaAPI.invoke(
        "library:scan",
        folderPath,
      );
      $("scan-progress").style.display = "none";

      if (scanResult.success) {
        _bustIDBThumbCache();
        // v1.0.15: Force manifest rebuild + clear decoder/atlas for new tracks
        try {
          await window.novaAPI.invoke("library:rebuild-manifest");
        } catch (_) {}
        manifestDecoder = null;
        thumbnailAtlas.clear();
        try {
          await _idbSet("bg-cache::missing-thumbnails", null);
          await _idbSet("bg-cache::thumbnail-atlas", null);
        } catch (_) {}
        await _loadLibrary();
        _reRenderPanel("settings", renderSettings);
      }
    });
  });

  // Individual folder remove
  document.querySelectorAll(".folder-remove-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const folderPath = btn.dataset.folder;
      const ok = await showAppDialog({
        title: "Remove music folder",
        message: `Remove "${folderPath}" from library folders? Scanned tracks will remain in library until you clear it.`,
        confirmText: "Remove",
        cancelText: "Cancel",
        danger: true,
      });
      if (!ok) return;

      const newFolders = (state.settings.scanFolders || []).filter(
        (f) => f !== folderPath,
      );
      await saveSetting("scanFolders", newFolders);
      _reRenderPanel("settings", renderSettings);
    });
  });

  // ── Accent colour swatches ──
  const swatchContainer = $("accent-swatches");
  const customPicker = $("accent-custom");
  const hexLabel = $("accent-hex");

  function setAccent(hex, updatePicker = true) {
    if (state.dynamicAccentColor) {
      state.dynamicAccentColor = false;
      saveSetting("dynamicAccentColor", false);
    }
    _applyAccentColor(hex);
    if (hexLabel) hexLabel.textContent = hex;
    if (updatePicker && customPicker) customPicker.value = hex;
    swatchContainer?.querySelectorAll(".accent-swatch").forEach((sw) => {
      const match = sw.dataset.color === hex;
      sw.style.borderColor = match ? "#fff" : "transparent";
      sw.classList.toggle("active", match);
    });
    dynamicBtn?.classList.remove("active");
    saveSetting("accentColor", hex);
  }

  swatchContainer?.querySelectorAll(".accent-swatch").forEach((sw) => {
    sw.addEventListener("click", () => setAccent(sw.dataset.color));
  });

  customPicker?.addEventListener("input", (e) => {
    setAccent(e.target.value, false);
    if (hexLabel) hexLabel.textContent = e.target.value;
  });
  customPicker?.addEventListener("change", (e) => {
    setAccent(e.target.value);
  });

  const dynamicBtn = $("accent-dynamic-btn");
  dynamicBtn?.addEventListener("click", () => {
    state.dynamicAccentColor = !state.dynamicAccentColor;
    saveSetting("dynamicAccentColor", state.dynamicAccentColor);
    if (state.dynamicAccentColor && state.currentTrack) {
      _setNpBg(state.currentTrack);
    } else if (!state.dynamicAccentColor) {
      _applyAccentColor(state.settings.accentColor || "#1ed760");
    }
    _reRenderPanel("settings", renderSettings);
  });
}

function renderEqualizer() {
  const labels = EQEngine.getFrequencyLabels();
  const presets = EQEngine.getPresets();
  const presetGroups = [
    {
      label: "Neutral",
      presets: [{ key: "flat", label: "Flat" }],
    },
    {
      label: "Genre",
      presets: [
        { key: "rock", label: "Rock" },
        { key: "pop", label: "Pop" },
        { key: "hiphop", label: "Hip-Hop" },
        { key: "jazz", label: "Jazz" },
        { key: "classical", label: "Classical" },
        { key: "electronic", label: "Electronic" },
        { key: "rnb", label: "R&B" },
        { key: "country", label: "Country" },
        { key: "metal", label: "Metal" },
        { key: "latin", label: "Latin" },
        { key: "acoustic", label: "Acoustic" },
      ],
    },
    {
      label: "Use-case",
      presets: [
        { key: "bassBoost", label: "Bass Boost" },
        { key: "trebleBoost", label: "Treble Boost" },
        { key: "vocal", label: "Vocal" },
        { key: "loudness", label: "Loudness" },
        { key: "lateNight", label: "Late Night" },
        { key: "headphones", label: "Headphones" },
        { key: "speakers", label: "Speakers" },
      ],
    },
  ];

  renderSectionSurface(`
    <div class="eq-layout" >
      <div class="eq-header">
        <div>
          <div class="section-kicker">Equalizer</div>
          <h2>Shape the sound</h2>
        </div>
        <label class="eq-enable"><input type="checkbox" id="eq-enabled"> Enabled</label>
      </div>
      <div class="eq-presets-wrap">
        ${presetGroups
          .map(
            (group) => `
        <div class="eq-preset-group" style="margin-bottom: 10px!important;">
            <span class="eq-preset-group-label">${group.label}</span>
            <div class="eq-preset-pills">
              ${group.presets
                .map(
                  (p) => `
                <button class="eq-preset-pill" data-preset="${p.key}">${p.label}</button>
              `,
                )
                .join("")}
            </div>
          </div>
        `,
          )
          .join("")}
      </div>
      <div class="eq-bands" style="margin-top: 30px!important;margin-bottom: 30px!important;">
        ${labels
          .map(
            (label, idx) => `
          <label class="eq-band">
            <span class="eq-gain" id="eq-gain-${idx}">${state.equalizer[idx]} dB</span>
            <input type="range" min="-12" max="12" step="1" value="${state.equalizer[idx]}" data-band="${idx}">
            <span>${label}</span>
          </label>
        `,
          )
          .join("")}
      </div>
      <div class="eq-boost-wrap"  style="margin-top: 30px!important;">
        <div class="eq-boost-header" style="margin-top: 10px!important;">
          <span class="eq-preset-group-label">Volume Boost</span>
          <span class="eq-boost-value" id="eq-boost-value">${Math.round(state.volumeBoost * 100)}%</span>
        </div>
        <input type="range" id="eq-boost-slider" min="100" max="200" step="1" value="${Math.round(state.volumeBoost * 100)}">
        <div class="eq-boost-ticks">
          <span>100%</span><span>125%</span><span>150%</span><span>175%</span><span>200%</span>
        </div>
      </div>
      <div class="eq-actions">
        <button class="section-primary-btn" id="eq-reset-btn">Reset</button>
      </div>
    </div>

    <div style="height:30px;"></div>
  `);

  const enabled = $("eq-enabled");
  if (enabled) enabled.checked = state.eqEnabled;
  enabled?.addEventListener("change", async (e) => {
    state.eqEnabled = e.target.checked;
    ensureEQEngine();
    if (eqEngine) eqEngine.setEnabled(state.eqEnabled);
    await saveSetting("equalizerEnabled", state.eqEnabled);
  });

  document.querySelectorAll(".eq-band input").forEach((input) => {
    _updateEqBandPct(input);
    input.addEventListener("input", (e) => {
      const idx = Number(e.target.dataset.band);
      const value = Number(e.target.value);
      state.equalizer[idx] = value;
      const gain = $(`eq-gain-${idx}`);
      if (gain) gain.textContent = `${value} dB`;
      _updateEqBandPct(e.target);
      ensureEQEngine();
      if (eqEngine) eqEngine.setBandGain(idx, value);
    });
    input.addEventListener("change", () =>
      saveSetting("equalizer", state.equalizer),
    );
  });

  $("eq-reset-btn")?.addEventListener("click", () => {
    applyEQPreset(EQEngine.getPresets().flat);
    _setActiveEQPill("flat");
  });

  // Volume boost slider
  const boostSlider = $("eq-boost-slider");
  const boostValue = $("eq-boost-value");
  if (boostSlider) {
    const _updateBoostTrack = (pct) => {
      const fillPct = Math.max(0, Math.min(100, pct - 100));
      boostSlider.style.setProperty("--pct", fillPct);
      boostSlider.style.setProperty("--range-pct", fillPct + "%");
      boostSlider.style.setProperty("--range-frac", (fillPct / 100).toFixed(4));
    };
    _updateBoostTrack(Math.round(state.volumeBoost * 100));
    boostSlider.addEventListener("input", (e) => {
      const pct = Number(e.target.value);
      state.volumeBoost = pct / 100;
      if (boostValue) boostValue.textContent = `${pct}%`;
      _updateBoostTrack(pct);
      audioEngine.setBoost(state.volumeBoost);
    });
    boostSlider.addEventListener("change", () =>
      saveSetting("volumeBoost", state.volumeBoost),
    );
  }

  // Preset pills
  document.querySelectorAll(".eq-preset-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.preset;
      const preset = EQEngine.getPresets()[key];
      if (preset) {
        applyEQPreset(preset);
        _setActiveEQPill(key);
      }
    });
  });

  // Mark the pill that matches the current state on load
  _setActiveEQPill(_detectActivePreset());
}

function _updateEqBandPct(input) {
  if (!input) return;
  const min = parseFloat(input.min) || -12;
  const max = parseFloat(input.max) || 12;
  const val = parseFloat(input.value) || 0;
  const pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
  input.style.setProperty("--range-pct", pct + "%");
  input.style.setProperty("--range-frac", (pct / 100).toFixed(4));
}

function _setActiveEQPill(key) {
  document.querySelectorAll(".eq-preset-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.preset === key);
  });
}

function _detectActivePreset() {
  const presets = EQEngine.getPresets();
  const current = JSON.stringify(state.equalizer.slice(0, 10));
  for (const [key, values] of Object.entries(presets)) {
    if (JSON.stringify(values) === current) return key;
  }
  return null; // custom / no match
}

function ensureEQEngine() {
  if (
    eqEngine ||
    !audioEngine.audioContext ||
    !audioEngine.sourceNode ||
    !audioEngine.gainNode
  )
    return;
  try {
    eqEngine = new EQEngine(
      audioEngine.audioContext,
      audioEngine.sourceNode,
      audioEngine.gainNode,
    );
    eqEngine.setAllBands(state.equalizer);
    eqEngine.setEnabled(state.eqEnabled);
    audioEngine.setBoost(state.volumeBoost);
  } catch (err) {
    console.warn("EQ unavailable:", err.message);
  }
}

function applyEQPreset(values) {
  state.equalizer = values.slice(0, 10);
  ensureEQEngine();
  if (eqEngine) eqEngine.setAllBands(state.equalizer);
  document.querySelectorAll(".eq-band input").forEach((input) => {
    const idx = Number(input.dataset.band);
    input.value = state.equalizer[idx];
    const gain = $(`eq-gain-${idx}`);
    if (gain) gain.textContent = `${state.equalizer[idx]} dB`;
    _updateEqBandPct(input);
  });
  saveSetting("equalizer", state.equalizer);
}

async function _loadPlaylists() {
  try {
    // CHANGED v2.8: Merge duplicate playlists (same name, case-insensitive)
    // BEFORE loading. This handles the case where the user has multiple
    // "Favorites" playlists from re-installs or imports. The merge is
    // done on the backend (SQLite transaction) and is idempotent —
    // if there are no duplicates, it's a no-op.
    try {
      const mergeResult = await window.novaAPI.invoke(
        "playlist:merge-duplicates",
      );
      if (mergeResult.success && mergeResult.merged > 0) {
        console.log(
          `[playlists] Merged ${mergeResult.merged} duplicate playlists`,
        );
      }
    } catch (mergeErr) {
      console.warn("Playlist merge failed:", mergeErr);
    }

    const result = await window.novaAPI.invoke("playlist:get-all");
    if (!result.success) return;
    state.playlists = result.playlists || [];
    const favorites = state.playlists.find((p) => p.name === "Favorites");
    state.favoritesPlaylistId = favorites ? favorites.id : null;
    _panelDirty["playlists"] = true;
    if (state.activeNavSection === "playlists")
      _reRenderPanel("playlists", renderPlaylists);
    _syncHeartButton();
  } catch (err) {
    console.warn("Playlist load failed:", err);
  }
}

async function _getFavoritesPlaylist() {
  await _loadPlaylists();
  let playlist = state.playlists.find((p) => p.name === "Favorites");
  if (!playlist) {
    const created = await window.novaAPI.invoke("playlist:create", "Favorites");
    if (created.success) {
      playlist = created.playlist;
      state.playlists.push(playlist);
    }
  }
  state.favoritesPlaylistId = playlist ? playlist.id : null;
  return playlist;
}

function _isFavorite(track) {
  if (!track || !state.favoritesPlaylistId) return false;
  const fav = state.playlists.find((p) => p.id === state.favoritesPlaylistId);
  return !!fav?.tracks?.includes(track.id);
}

function _syncHeartButton() {
  const liked = _isFavorite(state.currentTrack);
  const heartBtn = $("heart-btn");
  const ovHeartBtn = $("ov-heart-btn");
  heartBtn?.classList.toggle("liked", liked);
  ovHeartBtn?.classList.toggle("liked", liked);
  const tip = liked ? "Liked" : "Like";
  if (heartBtn) heartBtn.dataset.tooltip = tip;
  if (ovHeartBtn) ovHeartBtn.dataset.tooltip = tip;
}

async function toggleFavorite() {
  if (!state.currentTrack) return;
  const playlist = await _getFavoritesPlaylist();
  if (!playlist) return;
  const isLiked = playlist.tracks?.includes(state.currentTrack.id);
  const channel = isLiked ? "playlist:remove-track" : "playlist:add-track";
  const result = await window.novaAPI.invoke(
    channel,
    playlist.id,
    state.currentTrack.id,
  );
  if (result.success) {
    const idx = state.playlists.findIndex((p) => p.id === playlist.id);
    if (idx >= 0) state.playlists[idx] = result.playlist;
    // Invalidate collage cache since track list changed
    _invalidateCollageCache(playlist.id);
    const nowLiked = !isLiked;
    const heartBtn = $("heart-btn");
    const ovHeartBtn = $("ov-heart-btn");
    heartBtn?.classList.toggle("liked", nowLiked);
    ovHeartBtn?.classList.toggle("liked", nowLiked);
    const tip = nowLiked ? "Liked" : "Like";
    if (heartBtn) heartBtn.dataset.tooltip = tip;
    if (ovHeartBtn) ovHeartBtn.dataset.tooltip = tip;
    if (state.activeNavSection === "playlists")
      _reRenderPanel("playlists", renderPlaylists);
  }
}

function renderPlaylists() {
  const container = _activePanelTarget || $("track-list");
  if (!container) return;
  state.activePlaylistId = null;

  // If returning from a detail view, hide container before DOM changes
  const hasSavedScroll =
    _sectionScrollPos.has("playlists") &&
    _sectionScrollPos.get("playlists").scrollTop > 0;
  if (hasSavedScroll) _beginScrollRestore("playlists");

  const _a = $("track-area");
  if (_a && virtualList.scrollHandler) {
    _a.removeEventListener("scroll", virtualList.scrollHandler, {
      passive: true,
    });
    virtualList.scrollHandler = null;
  }
  if (virtualList.raf) {
    cancelAnimationFrame(virtualList.raf);
    virtualList.raf = 0;
  }
  $("col-headers").style.display = "none";
  container.className = "playlist-section";
  container.innerHTML = `
    <div class="playlist-grid" id="playlist-grid-inner"></div>
  `;

  // v1.1.9 — Apply card sort setting to playlists too (was hardcoded to newest-first).
  // Favorites always stays pinned to the top regardless of sort mode.
  const playlists = [...state.playlists].sort((a, b) => {
    if (a.name === "Favorites") return -1;
    if (b.name === "Favorites") return 1;
    // Build comparable objects with {album/artist, tracks} shape for _cardSortComparator.
    // Playlists have `name` (not album/artist) and `tracks` is an array of IDs
    // (not track objects), so we adapt: use name as the sort key and tracks.length
    // for song count. For dateAdded, use createdAt/updatedAt.
    const mode = state.settings?.cardSortMode || "alphaAsc";
    const nameA = (a.name || "").toLowerCase();
    const nameB = (b.name || "").toLowerCase();
    const countA = (a.tracks || []).length;
    const countB = (b.tracks || []).length;
    switch (mode) {
      case "alphaDesc":
        return nameB.localeCompare(nameA) || countB - countA;
      case "songCountDesc":
        return countB - countA || nameA.localeCompare(nameB);
      case "songCountAsc":
        return countA - countB || nameA.localeCompare(nameB);
      case "dateAddedDesc":
        return (
          (b.updatedAt || b.createdAt || 0) -
            (a.updatedAt || a.createdAt || 0) || nameA.localeCompare(nameB)
        );
      case "dateAddedAsc":
        return (
          (a.createdAt || a.updatedAt || 0) -
            (b.createdAt || b.updatedAt || 0) || nameA.localeCompare(nameB)
        );
      case "alphaAsc":
      default:
        return nameA.localeCompare(nameB) || countB - countA;
    }
  });

  if (playlists.length === 0) {
    container.innerHTML = `
      <div class="playlist-empty-state">Like a song to create your Favorites playlist.</div>
    `;
    $("content-subtitle").textContent = "0 playlists";
    _finishScrollRestore();
    return;
  }

  const gridInner = $("playlist-grid-inner");
  const libraryById = new Map(state.tracks.map((track) => [track.id, track]));
  playlists.forEach((playlist) => {
    const tracks = (playlist.tracks || [])
      .map((id) => libraryById.get(id))
      .filter(Boolean);
    const card = document.createElement("div");
    card.className = "playlist-card";
    card.dataset.playlistId = playlist.id;
    // Build the cover collage using the new system that handles ALL art types
    const coverHTML = buildPlaylistCover(tracks, playlist.id);
    card.innerHTML = `
      <div class="playlist-cover playlist-cover-${Math.min(Math.max(tracks.length, 1), 4)}">
        ${coverHTML}
        <button class="playlist-cover-play-btn" data-playlist-id="${playlist.id}" aria-label="Play">
          <svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><path d="M6 4l12 8-12 8V4z"/></svg>
        </button>
        <button class="playlist-card-menu-btn" data-playlist-id="${playlist.id}" data-tooltip="More options" aria-label="More options">
          <svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
        </button>
      </div>
      <div class="playlist-card-title">${escapeHtml(playlist.name)}</div>
      <div class="playlist-card-meta">${tracks.length} song${tracks.length === 1 ? "" : "s"}</div>
    `;
    // Click card → open detail
    card.addEventListener("click", (e) => {
      if (e.target.closest(".playlist-card-menu-btn")) return;
      if (e.target.closest(".playlist-cover-play-btn")) return;
      _activePanelTarget = _getPanel("playlists");
      _saveSectionScroll("playlists");
      renderPlaylistDetail(playlist.id);
      _activePanelTarget = null;
    });
    // Center play button → play playlist, or toggle pause if already playing this one
    card
      .querySelector(".playlist-cover-play-btn")
      .addEventListener("click", (e) => {
        e.stopPropagation();
        if (state.playingPlaylistId === playlist.id && state.isPlaying) {
          togglePlayPause();
        } else {
          state.playingPlaylistId = playlist.id;
          playPlaylistTracks(tracks, false);
        }
      });
    // ⋯ menu → popover with export + delete
    card
      .querySelector(".playlist-card-menu-btn")
      .addEventListener("click", (e) => {
        e.stopPropagation();
        _openCardMenu(e.currentTarget, playlist);
      });
    gridInner.appendChild(card);
    // CRITICAL FIX: Must call _tryCachedCollage AFTER card is in the DOM,
    // because it uses document.querySelector to find the card by data-playlist-id
    _tryCachedCollage(playlist.id, tracks);

    // Bleed corners: sample the image nearest each empty corner and paint a
    // soft color glow so the #1a1a1a background never shows as a hard black gap.
    // top-right corner → color from the last (bottom-right) cell's art
    // bottom-left corner → color from the first (top-left) cell's art
    const artTracks = tracks.filter((t) => _resolveCoverArtSrc(t)).slice(0, 4);
    if (artTracks.length >= 2) {
      const coverEl = card.querySelector(".playlist-cover");
      if (coverEl) {
        const trTrack = artTracks[artTracks.length - 1]; // nearest top-right gap
        const blTrack = artTracks[0]; // nearest bottom-left gap
        _sampleArtColor(
          trTrack.id,
          _resolveCoverArtSrcWithReuse(trTrack),
          (c) => {
            coverEl.style.setProperty("--bleed-tr", c);
          },
        );
        _sampleArtColor(
          blTrack.id,
          _resolveCoverArtSrcWithReuse(blTrack),
          (c) => {
            coverEl.style.setProperty("--bleed-bl", c);
          },
        );
      }
    }
  });

  // Restore scroll AFTER all playlist cards are in the DOM — then reveal
  _finishScrollRestore();

  $("content-subtitle").textContent =
    `${playlists.length} playlist${playlists.length === 1 ? "" : "s"}`;

  // BUGFIX v3: Use event delegation for collage image load/error instead of
  // inline onload/onerror handlers (which are blocked by CSP). When a collage
  // image loads, fade it in. When it errors, show the background color instead.
  gridInner.addEventListener(
    "load",
    (e) => {
      if (e.target.tagName === "IMG" && e.target.dataset.collageImg === "1") {
        e.target.style.opacity = "1";
      }
    },
    true,
  ); // capture phase to catch loads before they bubble
  gridInner.addEventListener(
    "error",
    (e) => {
      if (e.target.tagName === "IMG" && e.target.dataset.collageImg === "1") {
        e.target.style.opacity = "0";
        if (e.target.parentNode) {
          e.target.parentNode.style.backgroundColor = "#1a1a1a";
        }
      }
    },
    true,
  );
}

function _closeCardMenus() {
  document
    .querySelectorAll(".playlist-card-popover")
    .forEach((el) => el.remove());
}

function _openCardMenu(anchor, playlist) {
  _closeCardMenus();
  const menu = document.createElement("div");
  menu.className = "playlist-card-popover";
  menu.innerHTML = `
    <button type="button" data-action="export">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>
      Export playlist
    </button>
    <button type="button" data-action="delete" class="danger">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
      Delete playlist
    </button>
  `;
  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  menu.style.left =
    Math.min(
      rect.right - menu.offsetWidth,
      window.innerWidth - menu.offsetWidth - 8,
    ) + "px";
  menu.style.top =
    Math.min(rect.bottom + 6, window.innerHeight - menu.offsetHeight - 8) +
    "px";
  menu.addEventListener("click", async (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    e.stopPropagation();
    _closeCardMenus();
    if (btn.dataset.action === "export") {
      exportPlaylistById(playlist.id);
    } else if (btn.dataset.action === "delete") {
      const ok = await showAppDialog({
        title: "Delete playlist",
        message: `Delete "${playlist.name}"? This cannot be undone.`,
        confirmText: "Delete",
        cancelText: "Keep",
        danger: true,
      });
      if (!ok) return;
      try {
        const result = await window.novaAPI.invoke(
          "playlist:delete",
          playlist.id,
        );
        if (result?.success || result?.error === undefined) {
          state.playlists = state.playlists.filter((p) => p.id !== playlist.id);
          if (state.favoritesPlaylistId === playlist.id)
            state.favoritesPlaylistId = null;
          _reRenderPanel("playlists", renderPlaylists);
        }
      } catch (err) {
        console.warn("playlist:delete failed:", err);
        state.playlists = state.playlists.filter((p) => p.id !== playlist.id);
        _reRenderPanel("playlists", renderPlaylists);
      }
    }
  });
  setTimeout(
    () => document.addEventListener("click", _closeCardMenus, { once: true }),
    0,
  );
}

async function importPlaylistFromFile() {
  try {
    const result = await window.novaAPI.invoke("playlist:import");
    if (result?.success) {
      await _loadPlaylists();
      if (state.activeNavSection === "playlists")
        _reRenderPanel("playlists", renderPlaylists);
      if (result.unmatchedCount > 0) {
        showAppDialog({
          title: "Playlist Imported",
          message: `${result.matchedCount} tracks added. ${result.unmatchedCount} tracks were not found in your library.`,
          confirmText: "OK",
          cancelText: null,
          details: result.unmatchedTracks,
        });
      }
    } else if (result && !result.canceled) {
      showAppDialog({
        title: "Import Failed",
        message: result.error || "Could not import playlist.",
        confirmText: "OK",
        cancelText: null,
        danger: false,
      });
    }
  } catch (err) {
    console.warn(
      "playlist:import not available — opening file dialog fallback",
    );
    // Fallback: open a file picker and parse JSON/m3u locally
    try {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,.m3u,.m3u8";
      input.style.display = "none";
      document.body.appendChild(input);
      input.addEventListener("change", async () => {
        const file = input.files?.[0];
        if (!file) return;
        const text = await file.text();
        let playlistName = file.name.replace(/\.[^.]+$/, "");
        let trackIds = [];
        const unmatchedFallback = [];

        if (file.name.endsWith(".json")) {
          try {
            const data = JSON.parse(text);
            playlistName = data.name || playlistName;
            trackIds = data.trackIds || data.tracks || [];
          } catch (_) {}
        } else {
          // m3u/m3u8: parse #EXTINF + path lines, resolve against library
          // Uses cross-platform basename so Android /storage/emulated/0/... paths
          // match local library files correctly.
          const crossBasename = (fp) => {
            const p = String(fp || "").replace(/\\/g, "/");
            const i = p.lastIndexOf("/");
            return i >= 0 ? p.substring(i + 1) : p;
          };
          const byPath = new Map(state.tracks.map((t) => [t.filePath, t.id]));
          const byName = new Map();
          const byNameNoExt = new Map();
          for (const t of state.tracks) {
            if (!t?.filePath) continue;
            const n = crossBasename(t.filePath).toLowerCase();
            if (!byName.has(n)) byName.set(n, t.id);
            const ne = n.replace(/\.[^.]+$/, "");
            if (!byNameNoExt.has(ne)) byNameNoExt.set(ne, t.id);
          }
          const rawLines = text.split(/\r?\n/);
          for (const raw of rawLines) {
            const l = raw.trim();
            if (!l || l.startsWith("#")) continue;
            const id =
              byPath.get(l) ||
              byName.get(crossBasename(l).toLowerCase()) ||
              byNameNoExt.get(
                crossBasename(l)
                  .toLowerCase()
                  .replace(/\.[^.]+$/, ""),
              );
            if (id) {
              if (!trackIds.includes(id)) trackIds.push(id);
            } else {
              unmatchedFallback.push(crossBasename(l) || l);
            }
          }
          // Extract playlist name from #PLAYLIST tag if present
          const playlistTag = text.match(/^#PLAYLIST:(.+)$/m);
          if (playlistTag) playlistName = playlistTag[1].trim();
        }

        if (trackIds.length > 0) {
          // Create the playlist and add tracks
          const created = await window.novaAPI.invoke(
            "playlist:create",
            playlistName,
          );
          if (created.success) {
            for (const tid of trackIds) {
              await window.novaAPI.invoke(
                "playlist:add-track",
                created.playlist.id,
                tid,
              );
            }
            await _loadPlaylists();
            if (state.activeNavSection === "playlists")
              _reRenderPanel("playlists", renderPlaylists);

            if (unmatchedFallback.length > 0) {
              showAppDialog({
                title: "Playlist Imported",
                message: `${trackIds.length} tracks added. ${unmatchedFallback.length} tracks were not found in your library.`,
                confirmText: "OK",
                cancelText: null,
                details: unmatchedFallback,
              });
            }
          }
        } else {
          showAppDialog({
            title: "Import Failed",
            message: "No songs from the playlist match your library.",
            confirmText: "OK",
            cancelText: null,
            details: unmatchedFallback.length > 0 ? unmatchedFallback : null,
          });
        }
        input.remove();
      });
      input.click();
    } catch (fallbackErr) {
      console.warn("Playlist import fallback failed:", fallbackErr);
    }
  }
}

async function exportPlaylistById(playlistId) {
  const playlist = state.playlists.find((p) => p.id === playlistId);
  if (!playlist) return;
  try {
    await window.novaAPI.invoke("playlist:export", playlist.id);
  } catch (err) {
    console.warn("playlist:export not available — saving file locally");
    // Fallback: build JSON and trigger download
    const libraryById = new Map(state.tracks.map((t) => [t.id, t]));
    const tracks = (playlist.tracks || [])
      .map((id) => libraryById.get(id))
      .filter(Boolean);
    const data = {
      name: playlist.name,
      trackIds: playlist.tracks || [],
      tracks: tracks.map((t) => ({
        title: t.title,
        artist: getArtistText(t),
        album: t.album,
        duration: t.duration,
        filePath: t.filePath,
      })),
      exportedAt: new Date().toISOString(),
      exportedBy: "NovaTune",
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${playlist.name.replace(/[^a-zA-Z0-9 ]/g, "_")}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }
}

async function addTrackToPlaylist(track, playlistId) {
  if (!track || !playlistId) return;
  const playlist = state.playlists.find((p) => p.id === playlistId);
  if (playlist?.tracks?.includes(track.id)) return;
  const result = await window.novaAPI.invoke(
    "playlist:add-track",
    playlistId,
    track.id,
  );
  if (result.success) {
    const idx = state.playlists.findIndex((p) => p.id === playlistId);
    if (idx >= 0) state.playlists[idx] = result.playlist;
    // Invalidate collage cache since track list changed
    _invalidateCollageCache(playlistId);
    if (state.activeNavSection === "playlists")
      _reRenderPanel("playlists", renderPlaylists);
  }
}

async function createPlaylistAndAdd(track) {
  const name = (
    (await showAppDialog({
      title: "New playlist",
      message: "Name this playlist.",
      input: true,
      confirmText: "Create",
      cancelText: "Cancel",
    })) || ""
  ).trim();
  if (!name) return;
  const created = await window.novaAPI.invoke("playlist:create", name);
  if (created.success) {
    await _loadPlaylists();
    await addTrackToPlaylist(track, created.playlist.id);
  }
}

function showAppDialog({
  title,
  message,
  input = false,
  confirmText = "OK",
  cancelText = "Cancel",
  danger = false,
  details = null,
}) {
  return new Promise((resolve) => {
    document.querySelector(".app-dialog")?.remove();
    const root = document.createElement("div");
    root.className = "app-dialog";

    let detailsHtml = "";
    if (Array.isArray(details) && details.length > 0) {
      detailsHtml = `
        <div class="app-dialog-details" style="max-height: 150px; overflow-y: auto; margin-top: 12px; padding: 8px 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border); border-radius: 6px; text-align: left; font-size: 12px; font-family: monospace; color: var(--text-secondary);">
          ${details.map((item) => `<div style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 2px 0;">• ${escapeHtml(item)}</div>`).join("")}
        </div>
      `;
    }

    root.innerHTML = `
      <div class="app-dialog-backdrop"></div>
      <div class="app-dialog-card">
        <div class="app-dialog-title">${escapeHtml(title || "NovaTune")}</div>
        ${message ? `<div class="app-dialog-message">${escapeHtml(message)}</div>` : ""}
        ${detailsHtml}
        ${input ? '<input class="app-dialog-input" type="text" maxlength="100" autocomplete="off" spellcheck="false">' : ""}
        <div class="app-dialog-actions">
          ${cancelText != null ? `<button type="button" class="app-dialog-btn secondary" data-action="cancel">${escapeHtml(cancelText)}</button>` : ""}
          <button type="button" class="app-dialog-btn primary${danger ? " danger" : ""}" data-action="confirm">${escapeHtml(confirmText)}</button>
        </div>
      </div>
    `;
    const cleanup = (value) => {
      root.remove();
      document.removeEventListener("keydown", onKey);
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === "Escape") cleanup(null);
      if (e.key === "Enter")
        cleanup(input ? root.querySelector(".app-dialog-input").value : true);
    };
    root
      .querySelector('[data-action="cancel"]')
      ?.addEventListener("click", () => cleanup(null));
    root
      .querySelector(".app-dialog-backdrop")
      .addEventListener("click", () => cleanup(null));
    root
      .querySelector('[data-action="confirm"]')
      .addEventListener("click", () =>
        cleanup(input ? root.querySelector(".app-dialog-input").value : true),
      );
    document.addEventListener("keydown", onKey);
    document.body.appendChild(root);
    root.querySelector(".app-dialog-input")?.focus();
  });
}

// Track which element opened the currently-visible playlist popover.
// Used by openPlaylistMenu to implement toggle behavior: if the user
// clicks the SAME opener button while its menu is already open, we
// close the menu instead of closing-then-reopening (which looked like
// nothing happened because the close+open was atomic from the user's
// POV).
let _playlistMenuOpener = null;

function closePlaylistMenus() {
  document.querySelectorAll(".playlist-popover").forEach((el) => el.remove());
  document.querySelectorAll(".playlist-sub-menu").forEach((el) => el.remove());
  _playlistMenuOpener = null;
}

/**
 * Open the Actions menu for a track (replaces the old "Add to playlist" popover).
 * Shows: Add to Playlist →, Add Next to Queue, Tag Editor, Delete Song.
 * "Add to Playlist" opens a sub-popup with playlist list.
 */
function openActionsMenu(anchor, track, opts = {}) {
  // TOGGLE BEHAVIOR: same anchor → close
  if (_playlistMenuOpener && _playlistMenuOpener === anchor) {
    closePlaylistMenus();
    return;
  }

  closePlaylistMenus();
  if (!track) return;
  _playlistMenuOpener = anchor;
  const isInQueue = virtualList.mode === "queue";

  const trackTitle = (track.title || "Unknown").trim();
  const menu = document.createElement("div");
  menu.className = "playlist-popover track-context-menu actions-menu";
  menu.innerHTML = `
    <div class="playlist-popover-title" style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <span>Actions</span>
      <span class="actions-header-track-title" title="${escapeHtml(trackTitle)}" style="font-weight:500;font-size:10.5px;text-transform:none;opacity:0.5;max-width:125px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;letter-spacing:normal;">${escapeHtml(trackTitle)}</span>
    </div>
    <button type="button" data-action="add-to-playlist" class="action-has-sub">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;flex-shrink:0;vertical-align:-2px;"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2z"/><circle cx="12" cy="12" r="3"/></svg>
      Add to Playlist
      <svg class="action-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:12px;height:12px;flex-shrink:0;margin-left:auto;"><polyline points="9 18 15 12 9 6"/></svg>
    </button>
    <button type="button" data-action="add-next">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;flex-shrink:0;vertical-align:-2px;"><polygon points="5 3 19 12 5 21 5 3"/><rect x="20" y="3" width="2" height="18"/></svg>
      Add Next to Queue
    </button>
    <button type="button" data-action="edit-info">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;flex-shrink:0;vertical-align:-2px;"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
      Tag Editor
    </button>
    <button type="button" data-action="share">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;flex-shrink:0;vertical-align:-2px;"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
      Share
    </button>
    <button type="button" data-action="properties">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;flex-shrink:0;vertical-align:-2px;"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
      Properties
    </button>
    <button type="button" data-action="refill-art">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;flex-shrink:0;vertical-align:-2px;"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
      Refill Cover Art
    </button>
    <button type="button" data-action="pick-art">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;flex-shrink:0;vertical-align:-2px;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      Choose Cover Art…
    </button>
    <div class="context-menu-divider"></div>
    ${
      opts.onRemove
        ? `<button type="button" class="context-menu-danger" data-action="remove-from-card">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;flex-shrink:0;vertical-align:-2px;"><line x1="5" y1="12" x2="19" y2="12"/></svg>
      ${escapeHtml(opts.removeLabel || "Remove")}
    </button>`
        : ""
    }
    <button type="button" class="context-menu-danger" data-action="delete">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;flex-shrink:0;vertical-align:-2px;"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
      ${isInQueue ? "Remove from Queue" : "Delete Song"}
    </button>
  `;

  document.body.appendChild(menu);

  // Position the menu near the anchor
  const rect = anchor.getBoundingClientRect();
  menu.style.visibility = "hidden";
  menu.style.left = Math.min(rect.left, window.innerWidth - 240) + "px";
  menu.style.top = "0px";
  requestAnimationFrame(() => {
    const mh = menu.offsetHeight;
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const top = spaceBelow >= mh ? rect.bottom + 6 : rect.top - mh - 6;
    menu.style.top = Math.max(8, top) + "px";
    menu.style.visibility = "";
  });

  // Track reference for sub-menu
  let _subMenuEl = null;

  menu.addEventListener("click", async (e) => {
    const btn = e.target.closest("button");
    if (!btn || btn.disabled) return;
    e.stopPropagation();

    // ── Add to Playlist → open sub-popup ──
    if (btn.dataset.action === "add-to-playlist") {
      // Close any existing sub-menu
      if (_subMenuEl) _subMenuEl.remove();

      const sub = document.createElement("div");
      sub.className = "playlist-popover playlist-sub-menu";
      sub.innerHTML = `
        <div class="playlist-popover-title">Add to Playlist</div>
        <button type="button" data-new="1">+ New Playlist</button>
        ${state.playlists
          .map((p) => {
            const exists = p.tracks?.includes(track.id);
            return `<button type="button" data-playlist-id="${escapeHtml(p.id)}" ${exists ? "disabled" : ""}>${escapeHtml(p.name)}<span>${exists ? "Added" : "Quickly Add"}</span></button>`;
          })
          .join("")}
      `;

      document.body.appendChild(sub);

      // Position sub-menu to the right of the actions menu
      const menuRect = menu.getBoundingClientRect();
      sub.style.visibility = "hidden";
      sub.style.left =
        Math.min(menuRect.right + 4, window.innerWidth - 230) + "px";
      sub.style.top = menu.style.top;
      requestAnimationFrame(() => {
        const sh = sub.offsetHeight;
        const maxTop = window.innerHeight - sh - 8;
        if (parseInt(sub.style.top) > maxTop) {
          sub.style.top = Math.max(8, maxTop) + "px";
        }
        sub.style.visibility = "";
      });

      // If not enough space on the right, show on the left
      requestAnimationFrame(() => {
        const subRect = sub.getBoundingClientRect();
        if (subRect.right > window.innerWidth - 8) {
          sub.style.left =
            Math.max(8, menuRect.left - subRect.width - 4) + "px";
        }
      });

      _subMenuEl = sub;

      sub.addEventListener("click", async (ev) => {
        const subBtn = ev.target.closest("button");
        if (!subBtn || subBtn.disabled) return;
        ev.stopPropagation();
        if (subBtn.dataset.new) await createPlaylistAndAdd(track);
        else await addTrackToPlaylist(track, subBtn.dataset.playlistId);
        closePlaylistMenus();
      });

      return;
    }

    // ── Add Next to Queue ──
    if (btn.dataset.action === "add-next") {
      closePlaylistMenus();
      _addNextToQueue(track);
      return;
    }

    // ── Tag Editor ──
    if (btn.dataset.action === "edit-info") {
      closePlaylistMenus();
      _openTagEditor(track);
      return;
    }

    // ── Share ──
    if (btn.dataset.action === "share") {
      closePlaylistMenus();
      _openShareCard(track);
      return;
    }

    // ── Properties ──
    if (btn.dataset.action === "properties") {
      closePlaylistMenus();
      _openTrackProperties(track);
      return;
    }

    if (btn.dataset.action === "pick-art") {
      closePlaylistMenus();
      _refillTrackCoverArt(track, false, true);
      return;
    }

    // ── Refill Cover Art ──
    if (btn.dataset.action === "refill-art") {
      closePlaylistMenus();
      _refillTrackCoverArt(track, true);
      return;
    }

    // ── Card-specific: remove from playlist/card ──
    if (btn.dataset.action === "remove-from-card") {
      closePlaylistMenus();
      await opts.onRemove?.();
      return;
    }

    // ── Delete Song / Remove from Queue ──
    if (btn.dataset.action === "delete") {
      closePlaylistMenus();
      if (virtualList.mode === "queue") {
        const qIdx = state.queue.findIndex((t) => t.id === track.id);
        if (qIdx >= 0) {
          state.queue.splice(qIdx, 1);
          if (state.queueIndex >= qIdx)
            state.queueIndex = Math.max(0, state.queueIndex - 1);
          renderTracks(state.queue, "queue");
        }
      } else {
        _confirmDeleteTrack(track);
      }
      return;
    }
  });
}

/**
 * Share card — copy file / open folder / share link to other apps.
 */
function _openShareCard(track) {
  if (!track) return;
  const artist = getArtistText(track);
  const text = `${track.title || "Unknown"} — ${artist}`;
  const enc = encodeURIComponent(text);
  const ico = (d) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const items = [
    [
      "lanbeam",
      "LANBeam",
      "Send file over LAN",
      ico(
        '<path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/>',
      ),
    ],
    [
      "copy-file",
      "Copy File",
      "Paste into any app",
      ico(
        '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
      ),
    ],
    [
      "folder",
      "Show in Folder",
      "Drag it into any app",
      ico(
        '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
      ),
    ],
    [
      "copy-text",
      "Copy Name",
      "Song title & artist",
      ico(
        '<path d="M4 7V4h16v3"/><line x1="9" y1="20" x2="15" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/>',
      ),
    ],
    [
      "whatsapp",
      "WhatsApp",
      "Copies file, then opens app",
      ico(
        '<path d="M21 11.5a8.4 8.4 0 0 1-12.4 7.4L3 21l2.1-5.5A8.4 8.4 0 1 1 21 11.5z"/>',
      ),
    ],
    [
      "telegram",
      "Telegram",
      "Copies file, then opens app",
      ico(
        '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
      ),
    ],
    [
      "email",
      "Email",
      "Copies file, then opens app",
      ico(
        '<path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/><polyline points="22,6 12,13 2,6"/>',
      ),
    ],
  ];
  const overlay = document.createElement("div");
  overlay.className = "tag-editor-overlay track-share-overlay";
  overlay.innerHTML = `
    <div class="tag-editor-card track-props-card track-share-card">
      <div class="tag-editor-scroll">
        <div class="track-props-head">
          <img src="${_resolveCoverArtSrc(track) || "../assets/default-cover.png"}" alt="">
          <div class="track-props-head-text">
            <div class="track-props-title">${escapeHtml(track.title || "Unknown")}</div>
            <div class="track-props-sub">${escapeHtml(artist)}</div>
          </div>
        </div>
        <div class="track-share-grid">
          ${items
            .map(
              ([id, l, d, i]) =>
                `<button type="button" class="track-share-item" data-share="${id}">${i}<span class="track-share-label">${l}</span><span class="track-share-desc">${d}</span></button>`,
            )
            .join("")}
        </div>
        <div class="tag-editor-actions">
          <button class="btn-cancel" id="share-close">Close</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("click", async (e) => {
    if (e.target === overlay) return close();
    const b = e.target.closest("[data-share]");
    if (!b) return;
    const act = b.dataset.share;
    const inv = (ch, ...a) => window.novaAPI.invoke(ch, ...a);
    if (act === "copy-file") {
      const res = await inv("share:copy-file", track.filePath);
      close();
      _showActionToast(
        track.title,
        res?.success && res.file
          ? "file copied"
          : res?.success
            ? "path copied"
            : "copy failed",
      );
    } else if (act === "folder") {
      close();
      inv("share:show-in-folder", track.filePath);
    } else if (act === "copy-text") {
      try {
        await navigator.clipboard.writeText(text);
      } catch (_) {}
      close();
      _showActionToast(track.title, "name copied");
    } else if (act === "lanbeam") {
      let exe = state.settings.lanbeamPath;
      // Verify stored path still actually exists
      if (exe) {
        const check = await inv("share:find-lanbeam");
        if (!check?.success || check.path !== exe) {
          exe = check?.success ? check.path : null;
          if (exe) {
            state.settings.lanbeamPath = exe;
            await saveSetting("lanbeamPath", exe);
          }
        }
      }
      if (!exe) {
        const f = await inv("share:find-lanbeam");
        if (f?.success) {
          exe = f.path;
          state.settings.lanbeamPath = exe;
          await saveSetting("lanbeamPath", exe);
        }
      }
      // If still not installed anywhere on the PC, auto-download & install from latest GitHub release!
      if (!exe) {
        _showActionToast(track.title, "downloading LANBeam from GitHub...");
        const installRes = await inv("share:install-lanbeam");
        if (installRes?.success && installRes.path) {
          exe = installRes.path;
          state.settings.lanbeamPath = exe;
          await saveSetting("lanbeamPath", exe);
          _showActionToast("LANBeam", "installed successfully!");
        } else {
          // Fallback: let user manually locate exe if download/install failed
          const pick = await inv("share:pick-app");
          if (pick?.success) {
            exe = pick.path;
            state.settings.lanbeamPath = exe;
            await saveSetting("lanbeamPath", exe);
          }
        }
      }
      let res = exe ? await inv("share:launch-app", exe, track.filePath) : null;
      close();
      _showActionToast(
        track.title,
        res?.success ? "queued in LANBeam" : "launch failed",
      );
    } else {
      const urls = {
        whatsapp: `https://wa.me/?text=${enc}`,
        telegram: `https://t.me/share/url?url=%20&text=${enc}`,
        email: `mailto:?subject=${enc}&body=${enc}`,
      };
      await inv("share:copy-file", track.filePath);
      close();
      inv("app:open-external", urls[act]);
      _showActionToast(track.title, "file copied — paste with Ctrl+V");
    }
  });
  overlay.querySelector("#share-close").addEventListener("click", close);
}

/**
 * Properties card — full metadata for a track.
 */
function _openTrackProperties(track) {
  if (!track) return;
  const fmtSize = (b) => {
    if (!b) return "—";
    const u = ["B", "KB", "MB", "GB"];
    let i = 0;
    let n = b;
    while (n >= 1024 && i < u.length - 1) {
      n /= 1024;
      i++;
    }
    return `${n.toFixed(i ? 2 : 0)} ${u[i]}`;
  };
  const fmtDate = (v) => {
    if (!v) return "—";
    const d = new Date(v);
    return isNaN(d) ? "—" : d.toLocaleString();
  };
  const chLabel = (c) =>
    !c ? "—" : c === 1 ? "Mono" : c === 2 ? "Stereo" : `${c} channels`;
  const dur = track.duration ? formatTime(track.duration) : "—";
  const rows = [
    ["Title", track.title],
    ["Artist", track.artist],
    ["Album", track.album],
    ["Album Artist", track.albumArtist],
    ["Genre", track.genre],
    ["Year", track.year || ""],
    ["Track #", track.trackNumber || ""],
    ["Disc #", track.discNumber || ""],
    ["Duration", dur],
    ["Format", track.format],
    ["Bitrate", track.bitrate ? `${track.bitrate} kbps` : ""],
    [
      "Sample Rate",
      track.sampleRate ? `${(track.sampleRate / 1000).toFixed(1)} kHz` : "",
    ],
    ["Channels", chLabel(track.channels)],
    ["File Size", fmtSize(track.fileSize)],
    ["Date Added", fmtDate(track.dateAdded)],
    ["Modified", fmtDate(track.dateModified)],
    [
      "File Name",
      track.fileName || (track.filePath || "").split(/[\\/]/).pop(),
    ],
    ["Location", track.filePath],
  ];
  const coverSrc = _resolveCoverArtSrc(track);
  const overlay = document.createElement("div");
  overlay.className = "tag-editor-overlay track-props-overlay";
  overlay.innerHTML = `
    <div class="tag-editor-card track-props-card">
      <div class="tag-editor-scroll">
        <div class="track-props-head">
          <img src="${coverSrc || "../assets/default-cover.png"}" alt="">
          <div class="track-props-head-text">
            <div class="track-props-title">${escapeHtml(track.title || "Unknown")}</div>
            <div class="track-props-sub">${escapeHtml(getArtistText(track))}</div>
          </div>
        </div>
        <div class="track-props-list">
          ${rows
            .map(
              ([k, v]) =>
                `<div class="track-props-row"><span class="track-props-key">${k}</span><span class="track-props-val" title="${escapeHtml(String(v || ""))}">${escapeHtml(String(v || "—"))}</span></div>`,
            )
            .join("")}
        </div>
        <div class="tag-editor-actions">
          <button class="btn-save" id="props-close">Close</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });
  overlay.querySelector("#props-close").addEventListener("click", close);
}

/**
 * Add a track to the queue immediately after the currently playing track.
 */
function _addNextToQueue(track) {
  if (!track) return;
  // Don't duplicate if already next in queue
  const insertIdx = state.queueIndex + 1;
  if (insertIdx < state.queue.length && state.queue[insertIdx].id === track.id)
    return;
  // Remove from queue if it exists elsewhere, then insert after current
  const existingIdx = state.queue.findIndex((t) => t.id === track.id);
  if (existingIdx >= 0) {
    state.queue.splice(existingIdx, 1);
    if (existingIdx < state.queueIndex) state.queueIndex--;
  }
  state.queue.splice(state.queueIndex + 1, 0, track);
  // Re-render queue if visible
  if (state.activeNavSection === "queue") {
    renderTracks(state.queue, "queue");
  }
  // Show brief toast confirmation
  _showActionToast(track.title, "added next");
}

/**
 * Show a brief non-intrusive toast for action confirmations.
 * @param {string} trackTitle - The song name (no quotes)
 * @param {string} action - Action description e.g. "added next"
 */
function _showActionToast(trackTitle, action) {
  // Remove any existing toast
  const existing = document.querySelector(".action-toast");
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.className = "action-toast";
  toast.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
    <span class="action-toast-title">${escapeHtml(trackTitle)}</span>
    <span class="action-toast-action">${escapeHtml(action)}</span>
  `;
  document.body.appendChild(toast);

  requestAnimationFrame(() => {
    toast.classList.add("visible");
  });

  setTimeout(() => {
    toast.classList.remove("visible");
    toast.addEventListener("transitionend", () => toast.remove(), {
      once: true,
    });
    // Fallback remove
    setTimeout(() => toast.remove(), 400);
  }, 2200);
}

/**
 * Delete confirmation dialog before permanently removing a song.
 */
function _confirmDeleteTrack(track) {
  if (!track) return;

  const overlay = document.createElement("div");
  overlay.className = "tag-editor-overlay delete-confirm-overlay";
  overlay.innerHTML = `
    <div class="tag-editor-card delete-confirm-card">
      <h3 style="color:#ff5c5c;">Delete Song</h3>
      <p style="color:var(--text-secondary);margin:12px 0 20px;line-height:1.5;">
        Are you sure you want to delete <strong style="color:var(--text-primary);">"${escapeHtml(track.title)}"</strong> by <strong style="color:var(--text-primary);">${escapeHtml(track.artist || "Unknown")}</strong>?<br>
        <span style="font-size:12px;opacity:0.7;">This will permanently remove the file from your disk.</span>
      </p>
      <div class="tag-editor-actions">
        <button class="btn-cancel" id="del-cancel">Cancel</button>
        <button class="btn-save" id="del-confirm" style="background:#ff5c5c;">Delete</button>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  overlay
    .querySelector("#del-cancel")
    .addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  overlay.querySelector("#del-confirm").addEventListener("click", async () => {
    overlay.remove();
    await _removeTrackFromLibrary(track);
  });
}

/**
 * Original playlist menu — used by the now-playing bar / overlay buttons.
 * Shows: playlist list + Delete Song / Remove from Queue.
 * (The full Actions menu with Tag Editor / Add Next is only for song-row 3-dots.)
 */
function openPlaylistMenu(anchor, track) {
  // TOGGLE BEHAVIOR: same anchor → close
  if (_playlistMenuOpener && _playlistMenuOpener === anchor) {
    closePlaylistMenus();
    return;
  }

  closePlaylistMenus();
  if (!track) return;
  _playlistMenuOpener = anchor;
  const isInQueue = virtualList.mode === "queue";

  const menu = document.createElement("div");
  menu.className = "playlist-popover track-context-menu";
  menu.innerHTML = `
    <div class="playlist-popover-title">Add to playlist</div>
    <button type="button" data-new="1">+ New Playlist</button>
    ${state.playlists
      .map((p) => {
        const exists = p.tracks?.includes(track.id);
        return `<button type="button" data-playlist-id="${escapeHtml(p.id)}" ${exists ? "disabled" : ""}>${escapeHtml(p.name)}<span>${exists ? "Added" : "Quickly Add"}</span></button>`;
      })
      .join("")}
    <div class="context-menu-divider"></div>
    <button type="button" class="context-menu-danger" data-action="delete">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;flex-shrink:0;vertical-align:-2px;"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
      ${isInQueue ? "Remove from Queue" : "Delete Song"}
    </button>
  `;
  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  menu.style.visibility = "hidden";
  menu.style.left = Math.min(rect.left, window.innerWidth - 220) + "px";
  menu.style.top = "0px";
  requestAnimationFrame(() => {
    const mh = menu.offsetHeight;
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const top = spaceBelow >= mh ? rect.bottom + 6 : rect.top - mh - 6;
    menu.style.top = Math.max(8, top) + "px";
    menu.style.visibility = "";
  });

  menu.addEventListener("click", async (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    e.stopPropagation();
    if (btn.disabled) return;

    if (btn.dataset.action === "delete") {
      closePlaylistMenus();
      if (virtualList.mode === "queue") {
        const qIdx = state.queue.findIndex((t) => t.id === track.id);
        if (qIdx >= 0) {
          state.queue.splice(qIdx, 1);
          if (state.queueIndex >= qIdx)
            state.queueIndex = Math.max(0, state.queueIndex - 1);
          renderTracks(state.queue, "queue");
        }
      } else {
        _removeTrackFromLibrary(track);
      }
      return;
    }

    if (btn.dataset.new) await createPlaylistAndAdd(track);
    else await addTrackToPlaylist(track, btn.dataset.playlistId);
    closePlaylistMenus();
  });
}

/**
 * Remove a track from the library (state + IPC persist).
 */
async function _removeTrackFromLibrary(track) {
  if (!track) return;
  state.tracks = state.tracks.filter((t) => t.id !== track.id);
  state.filteredTracks = state.filteredTracks.filter((t) => t.id !== track.id);
  state.queue = state.queue.filter((t) => t.id !== track.id);
  if (state.recentlyPlayed.some((t) => t.id === track.id)) {
    state.recentlyPlayed = state.recentlyPlayed.filter(
      (t) => t.id !== track.id,
    );
    saveSetting(
      "recentlyPlayed",
      state.recentlyPlayed.map((t) => t.id),
    );
  }
  _panelDirty["home"] = true;
  invalidateSectionCache();
  // v1.1.0 — Invalidate the per-track thumbnail cache so the deleted
  // track's URL doesn't linger in IDB forever (the user explicitly said
  // the binding should be permanent "until maybe user deletes the song").
  TrackThumbHandler.invalidate(track.id);
  // Persist removal via IPC
  try {
    await window.novaAPI.invoke("library:remove-track", track.id);
  } catch (_) {}
  // Re-render active section
  if (
    state.activeNavSection === "library" ||
    state.activeNavSection === "home"
  ) {
    renderTracks(state.filteredTracks, "library");
  } else if (state.activeNavSection === "queue") {
    renderTracks(state.queue, "queue");
  }
}

function _wirePlaylistMenu() {
  document.addEventListener("click", (e) => {
    // Don't close if click is inside the popover itself
    if (e.target.closest(".playlist-popover")) return;
    // Don't close if click is on an element that OPENS a menu
    // (otherwise the menu opens and gets immediately closed in the same event)
    if (e.target.closest(".track-menu")) return;
    if (e.target.closest("#np-menu-btn")) return;
    if (e.target.closest("#ov-add-btn")) return;
    if (e.target.closest("#ov-more-btn")) return;
    if (e.target.closest(".playlist-dots-btn")) return;
    if (e.target.closest(".playlist-action-icon")) return;
    if (
      !e.target.closest(".playlist-dots-btn") &&
      !e.target.closest(".playlist-remove-pill")
    ) {
      document
        .querySelectorAll(".playlist-remove-pill")
        .forEach((p) => p.remove());
    }
    closePlaylistMenus();
  });
  $("np-menu-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openPlaylistMenu(e.currentTarget, state.currentTrack);
  });
  $("np-tag-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (state.currentTrack) _openTagEditor(state.currentTrack);
  });
  $("ov-add-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openPlaylistMenu(e.currentTarget, state.currentTrack);
  });
  $("ov-tag-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (state.currentTrack) _openTagEditor(state.currentTrack);
  });
  // Overlay "More options" 3-dot button
  $("ov-more-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (state.currentTrack) {
      openPlaylistMenu(e.currentTarget, state.currentTrack);
    }
  });
}

/**
 * v1.1.7 — Card sort comparator for Albums / Artists / Playlists views.
 * Reads state.settings.cardSortMode and returns a comparator function.
 *
 * Sort modes:
 *   "alphaAsc"        — Alphabetical A→Z (default)
 *   "alphaDesc"       — Alphabetical Z→A
 *   "songCountDesc"   — Most songs first
 *   "songCountAsc"    — Fewest songs first
 *   "dateAddedDesc"   — Newest first (by newest track dateAdded)
 *   "dateAddedAsc"    — Oldest first
 *
 * @param {Object} a — group object with {album/artist, tracks, year}
 * @param {Object} b — group object with {album/artist, tracks, year}
 * @returns {number} sort order
 */
function _cardSortComparator(a, b) {
  const mode = state.settings?.cardSortMode || "alphaAsc";
  const nameA = (a.album || a.artist || "").toLowerCase();
  const nameB = (b.album || b.artist || "").toLowerCase();
  const countA = a.tracks ? a.tracks.length : 0;
  const countB = b.tracks ? b.tracks.length : 0;

  switch (mode) {
    case "alphaDesc":
      return nameB.localeCompare(nameA) || countB - countA;
    case "songCountDesc":
      return countB - countA || nameA.localeCompare(nameB);
    case "songCountAsc":
      return countA - countB || nameA.localeCompare(nameB);
    case "dateAddedDesc": {
      const dateA = Math.max(...(a.tracks || []).map((t) => t.dateAdded || 0));
      const dateB = Math.max(...(b.tracks || []).map((t) => t.dateAdded || 0));
      return dateB - dateA || nameA.localeCompare(nameB);
    }
    case "dateAddedAsc": {
      const dateA = Math.min(...(a.tracks || []).map((t) => t.dateAdded || 0));
      const dateB = Math.min(...(b.tracks || []).map((t) => t.dateAdded || 0));
      return dateA - dateB || nameA.localeCompare(nameB);
    }
    case "alphaAsc":
    default:
      return nameA.localeCompare(nameB) || countB - countA;
  }
}

function getAlbumGroups() {
  const q = ($("search-input") || {}).value?.trim();
  const source = q ? state.filteredTracks : state.tracks;
  if (!q && sectionCache.albums) return sectionCache.albums;
  const groups = new Map();
  for (const track of source) {
    const album = (track.album || "Unknown Album").trim() || "Unknown Album";
    // CHANGED v1.0.8: Group by albumArtist (not per-track artist).
    // The old code used getArtistText(track) which returns the per-track
    // artist — so albums with featured artists (e.g. "Eminem ft. Dr Dre"
    // on one track, "Eminem" on others) split into separate cards.
    // albumArtist is the album-level artist tag that stays consistent
    // across all tracks on the same album. Falls back to per-track
    // artist only if albumArtist is missing (some files don't have it).
    const albumArtist =
      (track.albumArtist && track.albumArtist.trim()) ||
      getArtistText(track) ||
      "Unknown Artist";
    const key = `${album.toLowerCase()}::${albumArtist.toLowerCase()}`;
    if (!groups.has(key))
      groups.set(key, {
        key,
        album,
        artist: albumArtist,
        tracks: [],
        coverArt: null,
        year: 0,
      });
    const group = groups.get(key);
    group.tracks.push(track);
    if (!group.year && track.year) group.year = track.year;
  }
  for (const group of groups.values()) {
    // v1.1.0 — Sort album tracks by disc number, then track number, then title.
    // This makes album detail view show songs in their original album order
    // (as the user requested: "album tracks are not in order, as they are on
    // the album"). Falls back to title for tracks with no track number tag
    // (e.g. YouTube rips via the new exhaustive scanner fallback).
    group.tracks.sort(
      (a, b) =>
        (a.discNumber || 1) - (b.discNumber || 1) ||
        (a.trackNumber || 9999) - (b.trackNumber || 9999) ||
        (a.title || "").localeCompare(b.title || "", undefined, {
          sensitivity: "base",
        }) ||
        (a.dateAdded || 0) - (b.dateAdded || 0),
    );
    for (const t of group.tracks) {
      if (t.coverArt) {
        group.coverArt = t.coverArt;
        group._coverArtTrackId = t.id;
        break;
      }
      if (t._hasCoverArt) {
        group.coverArt = `nova-media://art/${encodeURIComponent(t.id)}`;
        group._coverArtTrackId = t.id;
        break;
      }
    }
  }
  // v1.1.7 — Sort albums by user-selected cardSortMode setting.
  const albums = [...groups.values()].sort(_cardSortComparator);
  if (!q) sectionCache.albums = albums;
  return albums;
}

// ─── Persistent Thumbnail Cache (IndexedDB) ──────────────────────
// Key: `${artPath}::${size}` → dataURL string
// Falls back gracefully if IDB is unavailable (private browsing, etc.)
const _thumbnailCache = new Map(); // session hot-cache (avoids IDB round-trips for already-seen keys)

// ─── SingleFlight: Request Deduplication System [REVFIX v2] ──────────
// Revolutionary pattern from high-performance native apps (C++/C#):
// When multiple consumers request the same resource simultaneously
// (e.g., 50 tracks from the same album all needing the same thumbnail),
// only ONE actual request/IPC call is made. All consumers share the
// same Promise. This eliminates redundant:
//   - IPC calls to main process
//   - Sharp thumbnail generation in main process
//   - IndexedDB reads for the same key
//   - Protocol URL fetches for the same image
// Result: the app feels as fast as a native C++ app because there is
// ZERO redundant work — every unique resource is computed exactly once.
const _inflightRequests = new Map(); // key → Promise (cleared on resolve/reject)

function _dedupe(key, fn) {
  if (_inflightRequests.has(key)) return _inflightRequests.get(key);
  const promise = fn().finally(() => _inflightRequests.delete(key));
  _inflightRequests.set(key, promise);
  return promise;
}

// ─── Album Art Fingerprint Cache [REVFIX v2] ───────────────────────
// Tracks from the same album share the same cover art. Instead of
// resolving each track's cover art independently (which involves string
// checks, protocol URL construction, etc.), we fingerprint by album+artist
// and reuse the resolved URL. This means:
//   - 50 tracks from "Dark Side of the Moon" → 1 _resolveCoverArtSrc call
//   - Collage generation reuses already-resolved URLs
//   - Track row creation is nearly instant for duplicate albums
//
// v1.1.0 BUGFIX (Bug #1 — wrong song thumbnails):
//   The previous implementation would return an album-shared URL for ANY
//   track in the album, even if that track had its OWN per-track cover
//   art (track._hasCoverArt or track.coverArt). This caused song rows to
//   show the album's representative thumbnail instead of each track's
//   actual cover — e.g. "FWU" by Don Toliver would show the same red
//   thumbnail as every other track in the album instead of its own blue
//   cover. The player controls cover art (which uses _resolveCoverArtSrc
//   directly, bypassing the cache) showed the correct per-track art —
//   that's why "the right one is the one in the controls cover art".
//
//   Now: the album cache is only consulted for tracks that have NO
//   per-track cover of their own. Tracks with _hasCoverArt or coverArt
//   always get their own URL. The album cache is still populated
//   (so tracks with no own cover still benefit from reuse), but it's no
//   longer authoritative for tracks that should display their own art.
const _albumArtCache = new Map(); // `${album}::${artist}` → resolvedSrc

// ─── v1.2.0 — Artist Image Cache ────────────────────────────────────
// Map<artistName(lowercase), localPath> — loaded from main process at
// startup via artist-image:load-all IPC. Populated by the bg-queue task
// _fetchMissingArtistImages which calls artist-image:fetch for each
// artist missing a real photo.
const _artistImageMap = new Map(); // lowercase artist name → localPath
const _artistImageVersions = new Map(); // lowercase artist name → timestamp (for cache busting)
let _artistImagesLoaded = false;

/**
 * Load all saved artist images from the main process at startup.
 * Called once during _loadSettings (before library render) so the
 * first artist card render can use real artist photos if available.
 */
async function _loadArtistImages() {
  if (_artistImagesLoaded) return;
  _artistImagesLoaded = true;
  try {
    const result = await window.novaAPI.invoke("artist-image:load-all");
    if (result?.success && result.images) {
      for (const [name, localPath] of Object.entries(result.images)) {
        if (localPath) _artistImageMap.set(name.toLowerCase(), localPath);
      }
      console.log(
        `[artist-images] Loaded ${_artistImageMap.size} saved artist images from disk`,
      );
    }
  } catch (err) {
    console.warn("[artist-images] Failed to load:", err.message);
  }
}

/**
 * Get the artist image URL for display, or null if none saved.
 * Returns a nova-media://cover/ protocol URL so the main process serves it.
 * @param {string} artistName
 * @returns {string|null}
 */
function _getArtistImageUrl(artistName) {
  if (!artistName) return null;
  const localPath = _artistImageMap.get(artistName.toLowerCase());
  if (!localPath) return null;

  let url = _getCoverArtDisplayUrl(localPath);
  const version = _artistImageVersions.get(artistName.toLowerCase());
  if (version) {
    url += (url.includes("?") ? "&" : "?") + `v=${version}`;
  }
  return url;
}

/**
 * v1.2.0 — Fetch missing artist images in the background.
 * Runs as a bg-queue task. For each artist in the library that doesn't
 * have a saved image, calls artist-image:fetch (which searches iTunes +
 * Deezer on the main process side, downloads, and saves).
 * Respects the user's "no online art" preference by checking
 * _coverArtSearchCache — if we've already tried and failed for an
 * artist's tracks, we skip the artist.
 */
function extractArtistsFromTrack(track) {
  const artists = new Set();

  /**
   * Returns true if the candidate string looks like a real artist name
   * rather than a file-name artifact, numbered track prefix, or label tag.
   */
  function _looksLikeArtist(name) {
    if (!name || name.length < 2) return false;
    const n = name.trim();
    // Reject anything starting with ( or [ — these are always file/label artifacts
    // e.g. "(Lyrics", "(Lyrics)", "(Lyrics)(128k)", "[128k]"
    if (/^[\(\[]/.test(n)) return false;
    // Reject if starts with a number followed by a dot/dash/space (track prefix): "01. Jazzworx", "12. JAZZWRLD"
    if (/^\d{1,3}[\.\-\s]/.test(n)) return false;
    // Reject if it starts with a non-letter/non-dollar/non-digit symbol: "+ Right"
    if (/^[+\-=_*\/\\|@#%^~`<>]/.test(n)) return false;
    // Reject pure number strings
    if (/^\d+$/.test(n)) return false;
    // Reject very long strings (>60 chars) — likely a song title, not an artist
    if (n.length > 60) return false;
    // Reject if it contains only a year and nothing else
    if (/^\s*(19|20)\d{2}\s*$/.test(n)) return false;
    return true;
  }

  const splitAndAdd = (text) => {
    if (!text || text === "Unknown Artist") return;
    const parts = text
      .split(/,\s*|;\s*|feat\.?\s*|ft\.?\s*|featuring\s*|&\s*|\band\b/i)
      .map((a) =>
        a
          .trim()
          .replace(/^[()[\]{}.,;:"\-_]+|[()[\]{}.,;:"\-_]+$/g, "")
          .trim(),
      )
      .filter(Boolean);
    for (const p of parts) {
      if (p.toLowerCase() !== "unknown artist" && _looksLikeArtist(p)) {
        artists.add(p);
      }
    }
  };

  // 1. Artist field (primary — always include)
  splitAndAdd(getArtistText(track));

  // 2. Album artist
  if (track.albumArtist) {
    splitAndAdd(track.albumArtist);
  }

  // 3. Track title — only extract featured artists in parentheses/brackets
  if (track.title) {
    const titleFeatRegex =
      /[\(\[](?:feat\.?|ft\.?|with|featuring)\s+([^\]\)]+)[\)\]]/gi;
    let match;
    while ((match = titleFeatRegex.exec(track.title)) !== null) {
      splitAndAdd(match[1]);
    }
    const trailingFeatRegex = /\b(?:feat\.?|ft\.?|with|featuring)\s+(.+)$/i;
    const trailingMatch = track.title.match(trailingFeatRegex);
    if (trailingMatch) {
      splitAndAdd(trailingMatch[1]);
    }
  }

  // 4. Album name — only extract featured artists in parentheses/brackets
  if (track.album) {
    const albumFeatRegex =
      /[\(\[](?:feat\.?|ft\.?|with|featuring)\s+([^\]\)]+)[\)\]]/gi;
    let match;
    while ((match = albumFeatRegex.exec(track.album)) !== null) {
      splitAndAdd(match[1]);
    }
    const trailingFeatRegex = /\b(?:feat\.?|ft\.?|with|featuring)\s+(.+)$/i;
    const trailingMatch = track.album.match(trailingFeatRegex);
    if (trailingMatch) {
      splitAndAdd(trailingMatch[1]);
    }
  }

  return Array.from(artists);
}

async function _fetchMissingArtistImages() {
  if (!_artistImagesLoaded) await _loadArtistImages();
  // Get unique artist names from the library
  const artistNames = new Set();
  for (const track of state.tracks) {
    const individual = extractArtistsFromTrack(track);
    for (const a of individual) {
      if (a && a !== "Unknown Artist") artistNames.add(a);
    }
  }
  // Filter to artists missing images
  const missing = [...artistNames].filter(
    (name) => !_artistImageMap.has(name.toLowerCase()),
  );
  if (missing.length === 0) {
    console.log("[artist-images] All artists have images — skipping fetch");
    return;
  }
  console.log(
    `[artist-images] Fetching images for ${missing.length} artists (iTunes + Deezer)...`,
  );
  let fetched = 0;
  let failed = 0;
  const BATCH = 4; // 4 concurrent fetches to avoid rate limiting
  for (let i = 0; i < missing.length; i += BATCH) {
    const batch = missing.slice(i, i + BATCH);
    await Promise.allSettled(
      batch.map(async (name) => {
        try {
          const result = await window.novaAPI.invoke("artist-image:fetch", {
            artistName: name,
          });
          if (result?.success && result.localPath) {
            _artistImageMap.set(name.toLowerCase(), result.localPath);
            fetched++;
          } else {
            failed++;
          }
        } catch (_) {
          failed++;
        }
      }),
    );
    // Yield between batches
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  console.log(
    `[artist-images] Done: ${fetched} fetched, ${failed} not found (of ${missing.length} missing)`,
  );
  // If we fetched any new images, invalidate the artists section cache
  // so cards re-render with the new images on next view.
  if (fetched > 0) {
    invalidateSectionCache();
    // Re-render the active section if it's artists
    if (state.activeNavSection === "artists") {
      _reRenderPanel("artists", renderArtists);
    }
  }
}

function _resolveCoverArtSrcWithReuse(track) {
  if (!track) return null;
  // v1.1.0 — If the track has its own per-track cover, NEVER substitute
  // an album-shared URL. This is the fix for Bug #1.
  // Per-track cover indicators:
  //   - track.coverArt: file path / data URI / nova-media:// URL
  //   - track._hasCoverArt: true when base64 was stripped & stored in DB
  // Either way, _resolveCoverArtSrc will return the track's OWN URL.
  if (track.coverArt || track._hasCoverArt) {
    return _resolveCoverArtSrc(track);
  }
  // Track has no own cover → consult album cache (existing optimization).
  const albumKey = `${track.album || ""}::${track.artist || ""}`;
  if (albumKey !== "::" && _albumArtCache.has(albumKey)) {
    return _albumArtCache.get(albumKey);
  }
  // Resolve normally (will likely return null for tracks with no cover)
  const src = _resolveCoverArtSrc(track);
  if (src && albumKey !== "::") {
    _albumArtCache.set(albumKey, src);
    // Evict oldest entries if cache grows too large (LRU-lite)
    if (_albumArtCache.size > 500) {
      const firstKey = _albumArtCache.keys().next().value;
      _albumArtCache.delete(firstKey);
    }
  }
  return src;
}

let _idbReady = false;
let _idb = null;
const IDB_NAME = "NovaTuneThumbCache";
const IDB_STORE = "thumbs";
const IDB_VERSION = 1;

(function _openIDB() {
  try {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE); // key-value: key → dataURL
      }
    };
    req.onsuccess = (e) => {
      _idb = e.target.result;
      _idbReady = true;
    };
    req.onerror = () => {
      /* silently degrade */
    };
  } catch (_) {
    /* IDB unavailable */
  }
})();

function _idbGet(key) {
  return new Promise((resolve) => {
    if (!_idbReady || !_idb) return resolve(null);
    try {
      const tx = _idb.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}

function _idbSet(key, value) {
  if (!_idbReady || !_idb) return;
  try {
    const tx = _idb.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(value, key);
  } catch (_) {}
}

// ─── TrackThumbHandler [v1.1.0 — Bug #1 Fix; v1.1.1 — Stub file cache] ────
// Permanent per-track thumbnail cache that guarantees song rows in
// library / album / artist / playlist views always display each track's
// OWN accurate thumbnail.
//
// v1.1.1 STORAGE LAYERS (in priority order):
//   1. Hot layer (in-memory Map<trackId, resolvedSrc>) — ~0ms lookup
//   2. Stub file (userData/thumb-stubs.json) — ~1ms fs.readFileSync
//      at app start (single bulk read; replaces 1144 IDB .gets)
//   3. IDB (`trackThumb::${trackId}`) — backup/legacy; rarely queried
//      because stub file is faster
//
// v1.1.1 SAVE STRATEGY:
//   - When resolveSync/resolveAsync resolves a NEW URL, we don't write
//     immediately. Instead we batch into a pending patch object and
//     flush every 2 seconds via `thumb-stubs:patch` IPC (debounced).
//   - This means a 1144-track library rescan produces ONE stub file
//     write, not 1144 separate IDB writes.
//
// v1.1.1 LOAD STRATEGY (at app start):
//   - loadFromStubFile() is called ONCE during _loadSettings.
//   - It performs a single synchronous IPC call to `thumb-stubs:load`,
//     which does fs.readFileSync on the main process side (~1ms).
//   - The returned {trackId: url} object is loaded into _trackThumbHot
//     so ALL subsequent resolveSync calls hit the hot cache.
//
// Speed optimizations:
//   1. If the track's bitmap is already in `thumbnailAtlas` (canvas-ready),
//      return immediately without any further lookup.
//   2. If `track._hasCoverArt` or `track.coverArt` is set, the URL is
//      derivable in O(1) — no IDB read needed. Cache it for next time
//      but don't block on IDB.
//   3. Hot cache hit → return in <1µs.
//   4. Stub file pre-warm at startup → all 1144 tracks in <5ms total.
//
// Efficiency:
//   - `resolveSync(track)` short-circuits for tracks that already have the
//     correct thumbnail (in atlas OR have _hasCoverArt/coverArt set).
//   - No IPC calls for tracks with cached URLs.
//   - No IDB writes when the resolved URL matches the cached value.
//
// Invalidation:
//   - `invalidate(trackId)` removes the entry from hot + stub file and
//     also clears the bitmap in `thumbnailAtlas`. Called when a track is
//     deleted from the library or when its cover art is re-fetched.
const _trackThumbHot = new Map(); // trackId → resolvedSrc (in-memory hot cache)
const _trackThumbResolving = new Map(); // trackId → Promise (in-flight dedupe)
const _trackThumbPatchPending = {}; // { trackId: src | null } — batched for next flush
let _thumbStubFlushTimer = null;
let _trackThumbStubFileLoaded = false;

function _scheduleThumbStubFlush() {
  if (_thumbStubFlushTimer) return;
  _thumbStubFlushTimer = setTimeout(() => {
    _thumbStubFlushTimer = null;
    const patch = {};
    for (const k of Object.keys(_trackThumbPatchPending)) {
      patch[k] = _trackThumbPatchPending[k];
      delete _trackThumbPatchPending[k];
    }
    if (Object.keys(patch).length === 0) return;
    try {
      window.novaAPI.invoke("thumb-stubs:patch", patch).catch(() => {});
    } catch (_) {}
  }, 2000);
}

const TrackThumbHandler = {
  /**
   * Compute the track's own thumbnail URL synchronously (no IPC, no IDB).
   * Used by row renderers that need the URL NOW (cannot await).
   * @param {Object} track
   * @returns {string|null} resolved URL or null if no art available
   */
  resolveSync(track) {
    if (!track) return null;
    // 1. Hot cache hit (fastest)
    const cached = _trackThumbHot.get(track.id);
    if (cached !== undefined) return cached;
    // 2. Track has its own per-track cover — URL is O(1) derivable
    //    This is the per-track guarantee: NEVER substitute album-shared URL.
    const src = _resolveCoverArtSrc(track);
    if (src) {
      _trackThumbHot.set(track.id, src);
      // v1.1.1 — Batch into patch (debounced 2s) instead of N IDB writes
      _trackThumbPatchPending[track.id] = src;
      _scheduleThumbStubFlush();
      // Also persist to IDB as backup (fire-and-forget)
      _idbSet(`trackThumb::${track.id}`, src);
    }
    return src;
  },

  /**
   * Async resolver — checks IDB cold cache for tracks the hot cache doesn't
   * have. Used when the row is being built and we can afford one async hop
   * (e.g., the first time a track scrolls into view after cold start).
   * @param {Object} track
   * @returns {Promise<string|null>}
   */
  async resolveAsync(track) {
    if (!track) return null;
    // Hot cache hit
    const cached = _trackThumbHot.get(track.id);
    if (cached !== undefined) return cached;
    // Track has its own per-track cover — URL is O(1) derivable, skip IDB
    if (track.coverArt || track._hasCoverArt) {
      const src = _resolveCoverArtSrc(track);
      if (src) {
        _trackThumbHot.set(track.id, src);
        _trackThumbPatchPending[track.id] = src;
        _scheduleThumbStubFlush();
        _idbSet(`trackThumb::${track.id}`, src);
      }
      return src;
    }
    // In-flight dedupe: if another caller is already resolving this track,
    // share its Promise
    if (_trackThumbResolving.has(track.id)) {
      return _trackThumbResolving.get(track.id);
    }
    const p = (async () => {
      try {
        // IDB cold cache check (only used when stub file didn't have it)
        const persisted = await _idbGet(`trackThumb::${track.id}`);
        if (persisted) {
          _trackThumbHot.set(track.id, persisted);
          _trackThumbPatchPending[track.id] = persisted;
          _scheduleThumbStubFlush();
          return persisted;
        }
        // Resolve fresh via _resolveCoverArtSrc (per-track, NOT album-shared)
        const src = _resolveCoverArtSrc(track);
        if (src) {
          _trackThumbHot.set(track.id, src);
          _trackThumbPatchPending[track.id] = src;
          _scheduleThumbStubFlush();
          _idbSet(`trackThumb::${track.id}`, src);
        }
        return src;
      } finally {
        _trackThumbResolving.delete(track.id);
      }
    })();
    _trackThumbResolving.set(track.id, p);
    return p;
  },

  /**
   * Invalidate the cached thumbnail for a track. Call this when:
   *   - The track is deleted from the library
   *   - The track's cover art has been re-fetched (e.g., via exhaustive search)
   * @param {string} trackId
   */
  invalidate(trackId) {
    if (!trackId) return;
    _trackThumbHot.delete(trackId);
    thumbnailAtlas.delete(trackId);
    // v1.1.1 — Also remove from stub file (batched)
    _trackThumbPatchPending[trackId] = null;
    _scheduleThumbStubFlush();
    _idbSet(`trackThumb::${trackId}`, null);
  },

  /**
   * Clear the entire cache. Used when the library is rebuilt/refreshed.
   */
  clear() {
    _trackThumbHot.clear();
    _trackThumbResolving.clear();
    // Note: we DON'T clear _trackThumbPatchPending here — a flush is still
    // useful so the stub file stays in sync after a library rebuild.
  },

  /**
   * Pre-warm the hot cache from IDB for a list of trackIds.
   * Called once on library load so subsequent row renders are sync.
   * v1.1.1: This is now a no-op if loadFromStubFile() has already been
   * called (which it always is, in _loadSettings) — the stub file is the
   * authoritative source. Kept as a fallback for tracks not in the stub.
   * @param {string[]} trackIds
   */
  async preWarm(trackIds) {
    if (!trackIds || trackIds.length === 0) return;
    // v1.1.1: If stub file already loaded, only pre-warm tracks NOT in it.
    const remaining = _trackThumbStubFileLoaded
      ? trackIds.filter((id) => !_trackThumbHot.has(id))
      : trackIds;
    if (remaining.length === 0) return;
    // Batch read in chunks to avoid blocking IDB transaction
    const CHUNK = 50;
    for (let i = 0; i < remaining.length; i += CHUNK) {
      const chunk = remaining.slice(i, i + CHUNK);
      await Promise.all(
        chunk.map(async (id) => {
          if (_trackThumbHot.has(id)) return;
          try {
            const persisted = await _idbGet(`trackThumb::${id}`);
            if (persisted) _trackThumbHot.set(id, persisted);
          } catch (_) {}
        }),
      );
    }
  },

  /**
   * v1.1.1 — Load the stub file in ONE IPC call and populate _trackThumbHot.
   * Called once at app start (in _loadSettings) so all 1144 tracks are in
   * the hot cache before the library even renders.
   *
   * This replaces the old flow:
   *   library load → _applyIDBThumbs (1144 IDB .gets, 1500ms+ on HDD) → render
   * With:
   *   library load → loadFromStubFile (1 IPC, ~5ms) → render
   *
   * @returns {Promise<number>} number of entries loaded
   */
  async loadFromStubFile() {
    if (_trackThumbStubFileLoaded) return _trackThumbHot.size;
    _trackThumbStubFileLoaded = true;
    try {
      const result = await window.novaAPI.invoke("thumb-stubs:load");
      if (result?.success && result.stubs && typeof result.stubs === "object") {
        let count = 0;
        for (const [trackId, src] of Object.entries(result.stubs)) {
          if (typeof src === "string" && src) {
            _trackThumbHot.set(trackId, src);
            count++;
          }
        }
        console.log(
          `[TrackThumbHandler] Loaded ${count} stub entries from disk`,
        );
        return count;
      }
    } catch (err) {
      console.warn(
        "[TrackThumbHandler] Failed to load stub file:",
        err.message,
      );
    }
    return 0;
  },

  /**
   * v1.1.1 — Force-flush any pending patches to the stub file. Call this
   * before app quit so no entries are lost.
   */
  async flush() {
    if (_thumbStubFlushTimer) {
      clearTimeout(_thumbStubFlushTimer);
      _thumbStubFlushTimer = null;
    }
    const patch = {};
    for (const k of Object.keys(_trackThumbPatchPending)) {
      patch[k] = _trackThumbPatchPending[k];
      delete _trackThumbPatchPending[k];
    }
    if (Object.keys(patch).length === 0) return;
    try {
      await window.novaAPI.invoke("thumb-stubs:patch", patch);
    } catch (_) {}
  },
};

/** Returns a cached dataURL from hot-cache → IDB → IPC, in that order.
 *  REVFIX v2: Uses SingleFlight deduplication — if the same thumbnail is
 *  already being fetched (e.g., 50 tracks from the same album), all consumers
 *  share the same Promise instead of making 50 separate IPC calls.
 */
async function _getThumb(artPath, size) {
  const cacheKey = `${artPath}::${size}`;
  if (_thumbnailCache.has(cacheKey)) return _thumbnailCache.get(cacheKey);

  // REVFIX v2: SingleFlight — deduplicate concurrent requests for the same thumbnail
  return _dedupe(`thumb::${cacheKey}`, async () => {
    // Double-check cache after dedupe resolves (another caller may have filled it)
    if (_thumbnailCache.has(cacheKey)) return _thumbnailCache.get(cacheKey);

    const persisted = await _idbGet(cacheKey);
    if (persisted) {
      _thumbnailCache.set(cacheKey, persisted);
      return persisted;
    }
    try {
      const res = await window.novaAPI.invoke("coverart:thumbnail", {
        path: artPath,
        size,
      });
      if (res && res.success) {
        const result = res.url || res.dataURL;
        if (result) {
          _thumbnailCache.set(cacheKey, result);
          _idbSet(cacheKey, result);
          return result;
        }
      }
    } catch (_) {}
    return null;
  });
}

/** Generate missing thumbnails in the background without blocking the UI.
 *  Called 4s after startup. Generates thumbnails in batches, yielding to the
 *  event loop between each batch so the UI stays responsive. Thumbnails are
 *  written to IDB and the virtual list rows are updated as they become available.
 */
async function _generateMissingThumbnails(missIds) {
  // If no specific IDs provided, find all tracks missing thumbs
  const idbMisses =
    missIds || state.tracks.filter((t) => !t._thumb).map((t) => t.id);
  if (idbMisses.length === 0) return;
  console.log(
    `[thumbs] Starting background thumbnail generation for ${idbMisses.length} tracks...`,
  );
  try {
    // Process in chunks of 50 to avoid a single massive IPC call
    const CHUNK = 50;
    for (let i = 0; i < idbMisses.length; i += CHUNK) {
      const chunkIds = idbMisses.slice(i, i + CHUNK);
      // v1.1.4 — 128px for retina quality (was 96, originally 48)
      const thumbResult = await window.novaAPI.invoke(
        "coverart:get-all-thumbs",
        { size: 128 },
      );
      if (thumbResult?.success && thumbResult.thumbs) {
        const thumbs = thumbResult.thumbs;
        const thumbHashes = thumbResult.thumbHashes || {};
        let updatedCount = 0;
        for (const t of state.tracks) {
          if (thumbs[t.id] && !t._thumb) {
            t._thumb = thumbs[t.id];
            const thumbData = { url: thumbs[t.id] };
            if (thumbHashes[t.id]) thumbData.hash = thumbHashes[t.id];
            _idbSet(`batch96::${t.id}`, thumbData);
            updatedCount++;
          }
          if (thumbHashes[t.id]) {
            t._thumbHash = thumbHashes[t.id];
          }
        }
        // Decode any new ThumbHashes
        const newHashes = {};
        for (const t of state.tracks) {
          if (t._thumbHash && !_thumbHashCache.has(t.id)) {
            newHashes[t.id] = t._thumbHash;
          }
        }
        if (Object.keys(newHashes).length > 0) {
          try {
            const decodeResult = await window.novaAPI.invoke(
              "coverart:decode-thumbhashes",
              { hashes: newHashes },
            );
            if (decodeResult?.success && decodeResult.dataURLs) {
              for (const [trackId, dataURL] of Object.entries(
                decodeResult.dataURLs,
              )) {
                _thumbHashCache.set(trackId, dataURL);
              }
            }
          } catch (_) {}
        }
        if (updatedCount > 0) {
          console.log(
            `[thumbs] Batch ${Math.floor(i / CHUNK) + 1}: ${updatedCount} thumbnails generated`,
          );
        }
      }
      // Yield to event loop between chunks
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    console.log(`[thumbs] Background thumbnail generation complete.`);
  } catch (err) {
    console.warn(
      "[thumbs] Background thumbnail generation failed:",
      err.message,
    );
  }
}

/**
 * Clear all thumbnail caches (IDB + in-memory) — called after a library rescan.
 * CHANGED v1.0.16: Now clears EVERYTHING, not just batch96:: entries.
 * The old code left protocol-URL cache entries (keyed by artPath) and
 * thumbHash/dominantColor caches stale — causing new tracks to show
 * WRONG thumbnails from old tracks after a restart.
 */
function _bustIDBThumbCache() {
  // Clear all in-memory caches
  _thumbnailCache.clear();
  _thumbHashCache.clear();
  _dominantColorCache.clear();
  _artColorCache.clear();
  // Clear in-memory display thumbs so they get re-fetched
  for (const t of state.tracks) delete t._thumb;
  // Clear the bitmap atlas (in-memory ImageBitmap cache)
  thumbnailAtlas.clear();
  if (!_idbReady || !_idb) return;
  try {
    // Clear the ENTIRE IDB store — not just batch96:: entries.
    const tx = _idb.transaction(IDB_STORE, "readwrite");
    const store = tx.objectStore(IDB_STORE);
    store.clear();
  } catch (_) {}
  // v1.0.16: Also tell the backend to clear its protocol cache.
  // The main process caches cover art responses by trackId — if this
  // isn't cleared, nova-media://art/{trackId} returns stale art for
  // new tracks that happen to reuse an old trackId (same file path).
  try {
    window.novaAPI.invoke("coverart:clear-cache");
  } catch (_) {}
}

/**
 * Attach a lazy-loading thumbnail to an <img> element.
 * Uses IntersectionObserver; resolves from IDB before hitting IPC.
 */
function _attachLazyThumb(img, artPath, size) {
  img.dataset.artPath = artPath;
  img.dataset.artSize = String(size);
  const cacheKey = `${artPath}::${size}`;
  if (_thumbnailCache.has(cacheKey)) {
    img.src = _thumbnailCache.get(cacheKey);
    return;
  }
  // Check IDB synchronously would block — do it async then fall through to observer
  _idbGet(cacheKey).then((persisted) => {
    if (persisted) {
      _thumbnailCache.set(cacheKey, persisted);
      if (!img.src) img.src = persisted;
    }
  });
  _getCardThumbnailObserver().observe(img);
}

// Shared IntersectionObserver for lazy-loading grid card thumbnails
let _cardThumbnailObserver = null;
function _getCardThumbnailObserver() {
  if (!_cardThumbnailObserver) {
    _cardThumbnailObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const img = entry.target;
          const artPath = img.dataset.artPath;
          const size = parseInt(img.dataset.artSize || "200", 10);
          if (!artPath) {
            _cardThumbnailObserver.unobserve(img);
            continue;
          }
          _cardThumbnailObserver.unobserve(img);
          const cacheKey = `${artPath}::${size}`;
          if (_thumbnailCache.has(cacheKey)) {
            img.src = _thumbnailCache.get(cacheKey);
          } else {
            _getThumb(artPath, size).then((dataURL) => {
              if (dataURL && !img.src) img.src = dataURL;
            });
          }
        }
      },
      { rootMargin: "200px" },
    );
  }
  return _cardThumbnailObserver;
}

/**
 * Eager-load a thumbnail for grid cards. Unlike lazy loading,
 * this starts loading immediately without waiting for IntersectionObserver.
 * Uses protocol URLs when available for native browser caching.
 * Fades in the image on load with a smooth transition.
 *
 * BUGFIX v3: Removed _dedupe from protocol URL loading. _dedupe was causing
 * blank cards when multiple img elements shared the same thumbUrl — the 2nd+
 * img elements never got their .src set because _dedupe skipped calling fn().
 * The browser's native HTTP cache handles duplicate requests efficiently anyway,
 * so deduplication here was net-negative.
 *
 * BUGFIX v3: Added guaranteed 2-second fallback timeout. If no image has loaded
 * within 2 seconds (e.g., sharp is slow, protocol handler errors), the
 * art-placeholder is shown so no card stays permanently blank.
 */
function _attachEagerThumb(img, artPath, size, trackId) {
  img.dataset.artPath = artPath;
  img.dataset.artSize = String(size);
  img.style.opacity = "0";
  img.style.transition = "opacity 0.25s ease";

  // Set dominant color background on container for instant visual feedback
  const container = img.closest(".cover-img-container");
  if (container) {
    const track = state.tracks.find((t) => t.id === trackId);
    container.style.backgroundColor = _getDominantColorForTrack(track);
  }

  // Guaranteed fallback: if no image loads within 8 seconds, show art-placeholder.
  // 8s is generous — covers cold library thumb generation. If the image later loads,
  // we still show it (override the placeholder). See _revealImg helper below.
  let _fallbackFired = false;
  const _fallbackTimer = setTimeout(() => {
    _fallbackFired = true;
    _showFinalFallback(img);
  }, 8000);

  // Helper: reveal the image even if the fallback placeholder already fired.
  const _revealImg = () => {
    clearTimeout(_fallbackTimer);
    _fallbackFired = false; // allow reveal
    img.style.opacity = "1";
    _fadePlaceholder(img);

    // Hide any art-placeholder that _showFinalFallback may have injected
    const container = img.closest(".cover-img-container");
    if (container) {
      container.querySelectorAll(".art-placeholder").forEach((p) => p.remove());
    }
  };

  const _cancelFallback = () => {
    if (_fallbackTimer) clearTimeout(_fallbackTimer);
  };

  // Try protocol URL first (fastest - native browser caching)
  const thumbUrl = _getProtocolThumbUrl(artPath, size, trackId);
  if (thumbUrl) {
    // Check hot protocol cache — if another card already loaded this
    // exact URL, we can set src immediately without any async work.
    if (_coverArtPreloader.isLoaded(thumbUrl)) {
      _cancelFallback();
      img.src = thumbUrl;
      img.style.opacity = "1";
      _fadePlaceholder(img);
      return;
    }

    // Load directly — NO _dedupe. The browser's native cache handles
    // duplicate protocol URL requests efficiently (instant on 2nd+ load).
    img.onload = () => {
      _revealImg();
    };
    img.onerror = () => {
      if (_fallbackFired) return;
      // Tier 1.5: If this was a thumb URL that failed, try the direct art URL.
      // Thumbnails require on-demand sharp generation (slow); art URLs just do
      // a DB lookup + base64 decode (fast). This avoids the 300ms retry delay
      // and gets art on screen much faster for cards with embedded cover art.
      if (thumbUrl.includes("nova-media://thumb/")) {
        const artUrl = thumbUrl.replace(
          /nova-media:\/\/thumb\/([^/]+)\/\d+/,
          "nova-media://art/$1",
        );
        if (artUrl !== thumbUrl) {
          img.onload = () => {
            _revealImg();
          };
          img.onerror = () => {
            if (_fallbackFired) return;
            // Tier 2: Retry original thumb URL with cache-bust
            setTimeout(() => {
              if (_fallbackFired) return;
              const retryUrl = thumbUrl.includes("?")
                ? `${thumbUrl}&retry=1`
                : `${thumbUrl}?retry=1&t=${Date.now()}`;
              img.onload = () => {
                _revealImg();
              };
              img.onerror = () => {
                if (_fallbackFired) return;
                _cancelFallback();
                // Tier 3: IPC thumbnail fallback
                _loadThumbFallback(img, artPath, size);
              };
              img.src = retryUrl;
            }, 300);
          };
          img.src = artUrl;
          return;
        }
      }
      // Not a thumb URL or regex didn't match — retry with cache-bust
      setTimeout(() => {
        if (_fallbackFired) return;
        const retryUrl = thumbUrl.includes("?")
          ? `${thumbUrl}&retry=1`
          : `${thumbUrl}?retry=1&t=${Date.now()}`;
        img.onload = () => {
          _revealImg();
        };
        img.onerror = () => {
          if (_fallbackFired) return;
          _cancelFallback();
          // Tier 3: IPC thumbnail fallback
          _loadThumbFallback(img, artPath, size);
        };
        img.src = retryUrl;
      }, 300);
    };
    img.src = thumbUrl;
    return;
  }

  // No protocol URL available - go straight to IPC fallback
  _cancelFallback();
  _loadThumbFallback(img, artPath, size);
}

/** Fade out the ThumbHash placeholder when the real image loads. */
function _fadePlaceholder(img) {
  const container = img.closest(".cover-img-container");
  if (container) {
    const ph = container.querySelector(".thumbhash-placeholder");
    if (ph) ph.classList.add("loaded");
  }
}

/**
 * Get a protocol URL for a thumbnail if available.
 */
function _getProtocolThumbUrl(artPath, size, trackId) {
  // Already a protocol URL — check if we should use sized thumbnails instead
  if (artPath && artPath.startsWith("nova-media://")) {
    // REVFIX v1: Previously returned nova-media://art/ URLs as-is, ignoring the
    // size parameter. This loaded full-res images (potentially multi-MB) for
    // thumbnails. Now uses nova-media://thumb/{trackId}/{size} when available,
    // which serves pre-generated WebP thumbnails. Falls back to full-res if
    // the thumbnail doesn't exist yet (protocol returns 404 → fallback chain).
    // For card-sized thumbnails (≤200px), go direct to nova-media://art/ — it's a
    // simple DB lookup (~10ms). nova-media://thumb/ requires on-demand Sharp WebP
    // generation which can take 3-10s cold, causing the fallback timer to fire first.
    // Only use thumb protocol for large display images (detail views, overlays).
    if (
      artPath.startsWith("nova-media://art/") &&
      trackId &&
      size &&
      size > 200
    ) {
      return `nova-media://thumb/${encodeURIComponent(trackId)}/${size}`;
    }
    return artPath;
  }
  // File path → protocol URL for cover art
  if (artPath && !artPath.startsWith("data:")) {
    return `nova-media://cover/${encodeURIComponent(artPath)}`;
  }
  // For data: URIs, use nova-media://art/ route by track ID if available
  if (trackId) {
    if (size) {
      return `nova-media://thumb/${encodeURIComponent(trackId)}/${size}`;
    }
    return `nova-media://art/${encodeURIComponent(trackId)}`;
  }
  return null;
}

/**
 * Fallback: load thumbnail via IPC (for data: URI sources or protocol failures).
 */
function _loadThumbFallback(img, artPath, size) {
  _getThumb(artPath, size)
    .then((dataURL) => {
      if (dataURL) {
        img.onload = () => {
          img.style.opacity = "1";
          _fadePlaceholder(img);
        };
        img.onerror = () => {
          // IPC thumbnail also failed - show the art placeholder
          _showFinalFallback(img);
        };
        img.src = dataURL;
      } else {
        // No thumbnail available - show the art placeholder as last resort
        _showFinalFallback(img);
      }
    })
    .catch(() => {
      _showFinalFallback(img);
    });
}

/**
 * Final fallback when ALL image loading attempts fail.
 * Replaces the <img> with a colored art-placeholder.
 * GUARANTEES: no black card, no broken image icon.
 * BUGFIX v3: Also handles case where container is the .album-cover itself
 * (when no .cover-img-container was created because artist.coverArt was falsy).
 */
function _showFinalFallback(img) {
  const container = img.closest(".cover-img-container");
  if (!container) {
    // BUGFIX v3: If there's no .cover-img-container, try the parent .album-cover
    const albumCover = img.closest(".album-cover");
    if (albumCover) {
      img.style.display = "none";
      if (!albumCover.querySelector(".art-placeholder")) {
        const artIdx =
          Math.abs((img.dataset.artPath || "").hashCode?.() || 0) % 8;
        const placeholder = document.createElement("div");
        placeholder.className = `art-placeholder art-${artIdx}`;
        placeholder.innerHTML = img.closest("[data-card-type='artist']")
          ? _ARTIST_ICON_SVG
          : "&#127925;";
        placeholder.style.cssText =
          "width:100%;height:100%;display:flex;align-items:center;justify-content:center;";
        albumCover.appendChild(placeholder);
      }
      return;
    }
    // Last resort: just hide the broken image
    img.style.opacity = "1";
    img.style.display = "none";
    return;
  }
  // Hide the broken image
  img.style.display = "none";
  // Fade out ThumbHash placeholder if present
  const ph = container.querySelector(".thumbhash-placeholder");
  if (ph) ph.classList.add("loaded");
  // Check if art-placeholder already exists
  if (container.querySelector(".art-placeholder")) return;
  // Create colored placeholder as absolute last resort
  const artIdx = Math.abs((img.dataset.artPath || "").hashCode?.() || 0) % 8;
  const placeholder = document.createElement("div");
  placeholder.className = `art-placeholder art-${artIdx}`;
  placeholder.innerHTML = img.closest("[data-card-type='artist']")
    ? _ARTIST_ICON_SVG
    : "&#127925;";
  placeholder.style.cssText = "position:absolute;inset:0;z-index:2;";
  container.appendChild(placeholder);
}

// Simple string hash for deterministic art-index assignment
String.prototype.hashCode =
  String.prototype.hashCode ||
  function () {
    let hash = 0;
    for (let i = 0; i < this.length; i++) {
      const chr = this.charCodeAt(i);
      hash = (hash << 5) - hash + chr;
      hash |= 0;
    }
    return hash;
  };

function _makeAlbumCard(album) {
  const card = document.createElement("div");
  card.className = "album-card";
  card.dataset.cardKey = album.key;
  const coverDiv = document.createElement("div");
  coverDiv.className = "album-cover";

  if (album.coverArt) {
    // Create container for layered loading: Dominant color → ThumbHash blur → real image → fallback
    const container = document.createElement("div");
    container.className = "cover-img-container";
    // Set dominant color as instant background (zero-cost, already computed)
    container.style.backgroundColor = _getDominantColorForTrack(
      album.tracks[0],
    );

    // ThumbHash placeholder (instant, ~0.1ms decode)
    const thumbHashData = _thumbHashCache.get(album.tracks[0]?.id);
    if (thumbHashData) {
      const placeholder = document.createElement("img");
      placeholder.className = "thumbhash-placeholder";
      placeholder.src = thumbHashData;
      placeholder.style.cssText = THUMBHASH_PLACEHOLDER_CSS;
      placeholder.alt = "";
      container.appendChild(placeholder);
    }

    const img = document.createElement("img");
    img.alt = "";
    // BUGFIX: Use _coverArtTrackId (the track that provided the cover art) instead of
    // album.tracks[0]?.id (which might be a DIFFERENT track with NO cover art).
    const artTrackId = album._coverArtTrackId || album.tracks[0]?.id;
    // CRITICAL FIX: Append img to container BEFORE _attachEagerThumb
    // so img.closest('.cover-img-container') works inside the handler
    container.appendChild(img);
    coverDiv.appendChild(container);
    // Now trigger image loading — container is in the DOM tree so .closest() works
    _attachEagerThumb(img, album.coverArt, 200, artTrackId);
  } else {
    coverDiv.innerHTML = `<div class="art-placeholder art-${getArtIndex(album.tracks[0])}">&#127925;</div>`;
  }
  card.appendChild(coverDiv);
  const titleDiv = document.createElement("div");
  titleDiv.className = "album-title";
  titleDiv.textContent = album.album;
  const metaDiv = document.createElement("div");
  metaDiv.className = "album-meta";
  metaDiv.textContent = `${album.artist} • ${album.tracks.length} song${album.tracks.length === 1 ? "" : "s"}`;
  card.appendChild(titleDiv);
  card.appendChild(metaDiv);
  card.addEventListener("click", () => {
    _activePanelTarget = _getPanel("albums");
    _saveSectionScroll("albums");
    renderAlbumDetail(album.key);
    _activePanelTarget = null;
  });
  return card;
}

function _dupNormTitle(v) {
  return String(v || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[(\[]([^)\]]*)[)\]]/g, (m, inner) =>
      /^\s*(feat|ft|featuring|with|prod|official|lyrics?|audio|video|visuali[sz]er|hd|hq|4k|explicit|clean|remaster(ed)?)\b/.test(
        inner,
      )
        ? " "
        : " " + inner + " ",
    )
    .replace(/\b(feat|ft|featuring)\b.*$/, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function _dupArtistSet(v) {
  const raw = Array.isArray(v) ? v.join(",") : String(v || "");
  return raw
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/,|&|;|\/|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bx\b|\band\b/)
    .map((a) => a.replace(/[^\p{L}\p{N}]+/gu, " ").trim())
    .filter(Boolean);
}

let _dupIndex = null;
let _dupIndexKey = "";
function _getDupIndex() {
  const key = state.tracks.length + ":" + sectionCache.tracksVersion;
  if (_dupIndex && _dupIndexKey === key) return _dupIndex;
  const m = new Map();
  for (const t of state.tracks) {
    const k = _dupNormTitle(t.title);
    if (!k) continue;
    let arr = m.get(k);
    if (!arr) m.set(k, (arr = []));
    arr.push({ track: t, artists: _dupArtistSet(t.artist) });
  }
  _dupIndex = m;
  _dupIndexKey = key;
  return m;
}

function _findLibraryDuplicate(info) {
  const title = _dupNormTitle(info && info.trackName);
  if (!title) return null;
  const idx = _getDupIndex();
  const artists = _dupArtistSet(info.artistName);
  const resDur = info.durationMs ? info.durationMs / 1000 : 0;
  let best = null;
  let bestDiff = Infinity;

  const consider = (entries, needDur) => {
    for (const { track, artists: libArtists } of entries) {
      if (!artists.length || !libArtists.length) continue;
      if (!artists.some((x) => libArtists.includes(x))) continue;
      const libDur = Number(track.duration) || 0;
      let diff = 0;
      if (resDur && libDur) {
        diff = Math.abs(resDur - libDur);
        if (diff > 6) continue;
      } else if (needDur) {
        continue;
      }
      if (diff < bestDiff) {
        best = track;
        bestDiff = diff;
      }
    }
  };

  const exact = idx.get(title);
  if (exact) consider(exact, false);
  if (best) return best;

  // Messy library titles (e.g. "Artist - Song (Official Video)"): accept the
  // result title as a whole-word part of the library title, but only with a
  // matching artist AND a matching duration.
  if (title.length >= 4 && resDur) {
    const needle = " " + title + " ";
    for (const [key, entries] of idx) {
      if ((" " + key + " ").includes(needle)) consider(entries, true);
    }
  }
  return best;
}

async function _checkDiscoveryDuplicate(info) {
  const dup = _findLibraryDuplicate(info);
  if (!dup) return false;
  const artist = Array.isArray(dup.artist) ? dup.artist.join(", ") : dup.artist;
  await showAppDialog({
    title: "Already in your library",
    message: `"${dup.title}"${artist ? " by " + artist : ""} is already in your library, so it wasn't downloaded again.`,
    confirmText: "Got it",
    cancelText: null,
  });
  return true;
}

function renderDiscovery() {
  renderSectionSurface(`
    <div id="discovery-root-container" style="height: 100%; width: 100%;"></div>
  `);
  const root = document.getElementById("discovery-root-container");
  if (root) {
    const view = new DiscoveryView(
      root,
      window.novaAPI,
      (trackToPlay) => {
        if (typeof playTrack === "function" && trackToPlay) {
          playTrack(trackToPlay);
        }
      },
      _checkDiscoveryDuplicate,
      {
        findLibraryTrack: _findLibraryDuplicate,
        getPlayback: () => ({
          trackId: state.currentTrack && state.currentTrack.id,
          filePath: state.currentTrack && state.currentTrack.filePath,
          isPlaying: !!state.isPlaying,
        }),
        togglePlay: () => togglePlayPause(),
      },
    );
    view.render();
  }
}

function renderHelp() {
  renderSectionSurface(`
    <div class="help-layout">
      <div class="help-hero">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--green)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"/>
          <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/>
          <line x1="12" y1="17" x2="12.01" y2="17"/>
        </svg>
        <h2 style="margin:0;font-size:22px;font-weight:700;">NovaTune Help Center</h2>
        <p style="color:var(--text-secondary);margin:4px 0 0;">Everything you need to know about your music player</p>
      </div>

      <div class="help-contact-banner">
        <div class="help-contact-icon">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z"/><path d="M12 2C6.477 2 2 6.477 2 12c0 1.89.525 3.66 1.438 5.168L2 22l4.832-1.438A9.955 9.955 0 0012 22c5.523 0 10-4.477 10-10S17.523 2 12 2z"/></svg>
        </div>
        <div class="help-contact-text">
          <strong>Need direct help?</strong> Chat with me on WhatsApp
        </div>
        <a href="https://wa.me/254741091123" target="_blank" class="help-contact-btn" id="help-whatsapp-btn">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z"/><path d="M12 2C6.477 2 2 6.477 2 12c0 1.89.525 3.66 1.438 5.168L2 22l4.832-1.438A9.955 9.955 0 0012 22c5.523 0 10-4.477 10-10S17.523 2 12 2z"/></svg>
          Chat Now
        </a>
      </div>

      <div class="help-sections">
        <div class="section-panel" id="help-updates-section">
          <div class="section-panel-title">What's New in v2.0.3</div>

          <div class="help-item">
            <div class="help-item-title">🎛️ Song Actions Everywhere</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>Full Actions Menu in Playlists:</strong> Song rows in playlist cards now open the same Actions menu as the Music Library (button or right-click), with a dedicated <strong>Remove from Playlist</strong> option kept right inside it.</li>
              </ul>
            </div>
          </div>

          <div class="help-item">
            <div class="help-item-title">💿 Interactive Vinyl &amp; Tonearm</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>Realistic Tonearm:</strong> The no-lyrics vinyl now has a detailed tonearm that rests beside the record when paused and swings onto it when playing, subtly tinted with your accent color.</li>
                <li><strong>Click to Play / Pause:</strong> Click the vinyl to pause or resume the current song.</li>
              </ul>
            </div>
          </div>

          <div class="help-item">
            <div class="help-item-title">⌨️ Refresh Shortcuts</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>Ctrl+R:</strong> Quick Refresh &mdash; picks up new songs only.</li>
                <li><strong>Ctrl+F5:</strong> Full Refresh &mdash; rescans your whole library.</li>
              </ul>
            </div>
          </div>

          <div class="help-item">
            <div class="help-item-title">🛠️ Bug Fixes &amp; Improvements</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>Tooltips Always on Top:</strong> Tooltips now render above every card and panel, and are never clipped by overflow.</li>
                <li><strong>Boring Progress Style:</strong> The Boring style now shows a true straight progress bar instead of falling back to the squiggle.</li>
              </ul>
            </div>
          </div>
        </div>

        <div class="section-panel" id="help-updates-section-prev-1111">
          <div class="section-panel-title">Previously in v1.1.11</div>

          <div class="help-item">
            <div class="help-item-title">📥 Fast Music Downloader Engine</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>Pure yt-dlp Audio Downloader:</strong> High-speed 320kbps MP3 audio download engine directly integrated into the Music Downloader tab.</li>
                <li><strong>One-Click Download Cancel:</strong> Added instant abort/cancel control with stylish circular button during active downloads, cleaning up partial files immediately.</li>
                <li><strong>Auto-Tagger & Library Hot-Reload:</strong> Downloaded tracks are automatically enriched with ID3 tags, album art, and hot-loaded right into your Music Library without restarting.</li>
              </ul>
            </div>
          </div>

          <div class="help-item">
            <div class="help-item-title">⚡ Fast LANBeam Share Hand-off</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>Priority Local Sharing:</strong> LANBeam is now the top action in the Song Right-Click &rarr; Share menu for seamless zero-cloud local transfers to phones and PCs.</li>
                <li><strong>Auto-Install from GitHub:</strong> If LANBeam is not already installed on your PC, NovaTune automatically downloads and installs the latest release silently in seconds.</li>
                <li><strong>Direct Queue & Focus:</strong> Launches or focuses your running LANBeam instance and appends tracks straight into the pending transfer queue.</li>
              </ul>
            </div>
          </div>

          <div class="help-item">
            <div class="help-item-title">🛠️ Bug Fixes & Improvements</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>More Context Commands & Properties:</strong> Enhanced right-click track menu actions, song details inspection, and file properties handling.</li>
                <li><strong>Stability & Library Enhancements:</strong> Addressed track duplicate detection, improved search source fallbacks, and polished UI animations across dark themes.</li>
              </ul>
            </div>
          </div>
        </div>

        <div class="section-panel" id="help-updates-section-prev">
          <div class="section-panel-title">Previously in v1.1.7</div>
          <div class="section-panel-title">Previously in v1.1.6</div>

          <div class="help-item">
            <div class="help-item-title">⌨️ Expanded Keyboard Shortcuts</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>New Power Shortcuts:</strong> Control your player instantly from anywhere: <strong>Ctrl+P</strong> to add the current track to a playlist, <strong>T</strong> to open the Tag Editor, <strong>Ctrl+L</strong> for Light Mode, <strong>Ctrl+D</strong> for Dark Mode, <strong>L</strong> to Like/Favorite, <strong>S</strong> to toggle Shuffle, <strong>1</strong> or <strong>R</strong> for Repeat One, <strong>0</strong> or <strong>O</strong> for Repeat All, and <strong>&uarr;</strong>/<strong>&darr;</strong> for Volume Up/Down (&plusmn;5%).</li>
                <li><strong>Input-Field Protection:</strong> All single-key shortcuts are automatically guarded so they never interfere while typing in search boxes, the lyrics editor, or tag fields.</li>
              </ul>
            </div>
          </div>

          <div class="help-item">
            <div class="help-item-title">⏱️ Remaining Time Countdown</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>Duration Toggle:</strong> Click or tap the right-hand duration display in the bottom now-playing bar or fullscreen overlay to toggle between total track duration (e.g. <code>3:45</code>) and remaining time countdown (e.g. <code>-1:02</code>).</li>
                <li><strong>Auto-Persisted:</strong> Your preferred time display mode is saved and remembered across all tracks and app restarts.</li>
              </ul>
            </div>
          </div>

          <div class="help-item">
            <div class="help-item-title">🎨 Light Mode for Edit Lyrics &amp; High-Contrast Buttons</div>
            <div class="help-item-body" style="padding-left: 15px;">
              <ul style="padding-left: 10px;">
                <li><strong>Light Mode Edit Lyrics:</strong> The Edit Lyrics dialog now perfectly adheres to Light Mode with clean card backgrounds, high-contrast search results, badges, and smooth inputs.</li>
                <li><strong>Crisp Button Typography:</strong> All Help and Updates action buttons now feature high-contrast dark text on green in Dark Mode.</li>
              </ul>
            </div>
          </div>
        </div>


        <div class="section-panel">
          <div class="section-panel-title">Getting Started</div>
          <div class="help-item">
            <div class="help-item-title">Adding Music to Your Library</div>
            <div class="help-item-body">Click the <strong>"Add Folder"</strong> button in the sidebar or navigate to Settings and add one or more folders containing your music files. NovaTune scans recursively and supports MP3, FLAC, WAV, OGG, M4A, AAC, and WMA formats. All subfolders are included automatically, so you can point it at your entire music directory. You can add multiple folders and refresh them individually or all at once from Settings.</div>
          </div>
          <div class="help-item">
            <div class="help-item-title">Playing Music</div>
            <div class="help-item-body">Click any song in your library to start playback immediately. The play queue is automatically built from the remaining tracks in your library. You can also click the <strong>Play</strong> or <strong>Shuffle</strong> buttons on album and artist cards to play all songs from that specific album or artist. When you select a song from an artist card, the remaining songs from that artist are queued up next, so the music continues seamlessly within that artist's catalog.</div>
          </div>
          <div class="help-item">
            <div class="help-item-title">Navigation</div>
            <div class="help-item-body">Use the sidebar on the left to switch between Home, Library, Albums, Artists, Playlists, Queue, Settings, Equalizer, and Help. On smaller screens (tablets), swipe from the left edge or hover near the left side to reveal the compact icon navigation — a small trigger icon is pinned to the left edge for quick access. You can configure whether this menu appears on hover or stays always visible in Settings under "Side menu".</div>
          </div>
        </div>

        
        <div class="section-panel">
          <div class="section-panel-title">Playback Controls</div>
          <div class="help-item">
            <div class="help-item-title">Shuffle and Repeat</div>
            <div class="help-item-body">Toggle <strong>Shuffle</strong> to randomize the play order of your queue. Click the <strong>Repeat</strong> button once to repeat all tracks in the queue, or click it again to repeat only the current track (the icon changes to show a "1"). Click a third time to turn repeat off. These controls are available in the bottom now-playing bar and in the full-screen overlay.</div>
          </div>
          <div class="help-item">
            <div class="help-item-title">Seek and Volume</div>
            <div class="help-item-body">Click anywhere on the squiggly progress bar to seek to that position. Hover over the volume icon to reveal the volume slider, or set it to always visible in Settings. Use keyboard shortcuts: <strong>Space</strong> to play/pause, <strong>N</strong>/<strong>P</strong> for next/previous, <strong>&uarr;</strong>/<strong>&darr;</strong> for volume up/down, and <strong>&larr;</strong>/<strong>&rarr;</strong> to seek.</div>
          </div>
          <div class="help-item">
            <div class="help-item-title">Crossfade and Gapless Playback</div>
            <div class="help-item-body">NovaTune supports smooth crossfading between tracks for seamless transitions. Audio is processed through a professional Web Audio API pipeline with a compressor and 10-band equalizer for high-quality output. Gapless playback ensures no silence between consecutive tracks from the same album.</div>
          </div>
        </div>

        <div class="section-panel">
          <div class="section-panel-title">Lyrics</div>
          <div class="help-item">
            <div class="help-item-title">Viewing Lyrics</div>
            <div class="help-item-body">Click the lyrics toggle button in the toolbar to open the lyrics panel. Lyrics are fetched automatically from multiple sources in priority order: your local database, .lrc files next to the audio file, embedded lyrics in the file tags, and the LRCLIB online database. Synced lyrics (time-stamped) will auto-scroll and highlight the current line in real time, while unsynced lyrics display the full text for you to scroll manually.</div>
          </div>
          <div class="help-item">
            <div class="help-item-title">Editing and Adding Lyrics</div>
            <div class="help-item-body">Click the edit button on the lyrics panel to open the lyrics editor. You can search LRCLIB for synced or plain lyrics by track title and artist, import a .lrc file from disk, or paste lyrics manually. Save your changes to associate them with the track permanently. Use the <strong>Clear Lyrics</strong> button to remove saved lyrics for a track.</div>
          </div>
          <div class="help-item">
            <div class="help-item-title">Manual Scrolling</div>
            <div class="help-item-body">For synced lyrics, auto-scroll follows along with the music. If you scroll manually, auto-scroll pauses temporarily and resumes on the next lyric line change. For unsynced lyrics, you have full manual control over scrolling at all times — the app never restricts your scroll position when lyrics are not time-synced.</div>
          </div>
        </div>

        <div class="section-panel">
          <div class="section-panel-title">Playlists</div>
          <div class="help-item">
            <div class="help-item-title">Creating and Managing Playlists</div>
            <div class="help-item-body">Right-click the "Playlists" section header in the sidebar to create a new playlist. Right-click any playlist to rename or delete it. Drag and drop songs onto a playlist in the sidebar, or right-click a song and use "Add to Playlist" from the context menu. Playlists can also be imported and exported in M3U, PLS, XSPF, and JSON formats.</div>
          </div>
          <div class="help-item">
            <div class="help-item-title">Favorites</div>
            <div class="help-item-body">Click the heart icon on any song to add it to your Favorites playlist. This playlist is automatically created the first time you favorite a song. Click the heart again to unfavorite. The heart icon appears in the now-playing bar and in the full-screen overlay.</div>
          </div>
        </div>

        <div class="section-panel">
          <div class="section-panel-title">Equalizer</div>
          <div class="help-item">
            <div class="help-item-title">Using the Equalizer</div>
            <div class="help-item-body">Navigate to the Equalizer section to adjust the 10-band parametric EQ. Choose from 20 built-in presets (Bass Boost, Acoustic, Electronic, Vocal, etc.) or drag the sliders to create your own custom sound profile. The EQ applies in real time to all audio playback. You can toggle the EQ on/off with the master switch, and adjust the volume boost up to 2x for quieter tracks.</div>
          </div>
        </div>

        <div class="section-panel">
          <div class="section-panel-title">Settings</div>
          <div class="help-item">
            <div class="help-item-title">Accent Color and Themes</div>
            <div class="help-item-body">Personalize NovaTune with preset accent colors or choose any custom color. Enable <strong>Dynamic Accent</strong> to have the accent color automatically change based on the album art of the currently playing track. The entire UI adapts instantly, including the squiggly progress bar, buttons, and highlights.</div>
          </div>

          <div class="help-item">
            <div class="help-item-title">Side Menu Mode</div>
            <div class="help-item-body">On compact screens, choose between <strong>"On Hover"</strong> (swipe from the left edge to reveal the navigation) or <strong>"Always Visible"</strong> (the icon strip stays on screen at all times). This setting only affects the view when the full sidebar is hidden due to screen width.</div>
          </div>

          <div class="help-item">
            <div class="help-item-title">Volume Bar Mode</div>
            <div class="help-item-body">Choose whether the volume slider appears only when you hover over the volume icon, or stays always visible for quick adjustments.</div>
          </div>
          <div class="help-item">
            <div class="help-item-title">Over-the-Air Updates</div>
            <div class="help-item-body">NovaTune can check for updates automatically. When a new version is available, you will be notified with a download prompt. You can also manually check for updates from the Help section. This ensures you always have the latest features and bug fixes without needing to manually download and install updates.</div>
          </div>
        </div>

        <div class="section-panel">
          <div class="section-panel-title">Keyboard Shortcuts</div>
          <div class="help-shortcuts">
            <div class="help-shortcut"><kbd>Space</kbd><span>Play / Pause</span></div>
            <div class="help-shortcut"><kbd>N</kbd><span>Next Track</span></div>
            <div class="help-shortcut"><kbd>P</kbd><span>Previous Track</span></div>
            <div class="help-shortcut"><kbd>&uarr;</kbd> / <kbd>&darr;</kbd><span>Volume Up / Down</span></div>
            <div class="help-shortcut"><kbd>&larr;</kbd> / <kbd>&rarr;</kbd><span>Seek &plusmn;5s (Shift: Track)</span></div>
            <div class="help-shortcut"><kbd>M</kbd><span>Mute / Unmute</span></div>
            <div class="help-shortcut"><kbd>S</kbd><span>Toggle Shuffle</span></div>
            <div class="help-shortcut"><kbd>1</kbd> / <kbd>R</kbd><span>Repeat One</span></div>
            <div class="help-shortcut"><kbd>0</kbd> / <kbd>O</kbd><span>Repeat All</span></div>
            <div class="help-shortcut"><kbd>L</kbd><span>Like / Favorite Track</span></div>
            <div class="help-shortcut"><kbd>T</kbd><span>Open Tag Editor</span></div>
            <div class="help-shortcut"><kbd>Ctrl+P</kbd><span>Add to Playlist</span></div>
            <div class="help-shortcut"><kbd>Ctrl+L</kbd><span>Switch to Light Mode</span></div>
            <div class="help-shortcut"><kbd>Ctrl+D</kbd><span>Switch to Dark Mode</span></div>
            <div class="help-shortcut"><kbd>Ctrl+F</kbd> / <kbd>/</kbd><span>Focus Search</span></div>
            <div class="help-shortcut"><kbd>Ctrl+R</kbd><span>Quick Refresh (New Songs)</span></div>
            <div class="help-shortcut"><kbd>Ctrl+F5</kbd><span>Full Refresh</span></div>
            <div class="help-shortcut"><kbd>Esc</kbd><span>Close Overlay / Dialog</span></div>
            <div class="help-shortcut"><kbd>F11</kbd><span>Close Overlay</span></div>
          </div>
        </div>

        <div class="section-panel">
          <div class="section-panel-title">Supported Formats</div>
          <div class="help-item" style="gap:6px;">
            <div class="help-item-body">NovaTune supports the following audio formats: <strong>MP3</strong> (.mp3), <strong>FLAC</strong> (.flac), <strong>WAV</strong> (.wav), <strong>OGG Vorbis</strong> (.ogg), <strong>M4A/AAC</strong> (.m4a, .aac), and <strong>WMA</strong> (.wma). Cover art is automatically extracted from file tags and displayed. If no embedded art is found, NovaTune searches for cover images (cover.jpg, folder.jpg, etc.) in the same directory.</div>

            
        </div>

        <div class="section-panel">
          <div class="section-panel-title">Music Download</div>

          
            <div class="help-item-body" style="padding-top:6px!important;">
            Click the button below to download HQ Music from Spotify, Apple Music, Deezer, YT Music etc.</div>

            <a href="https://t.me/MusicsHuntersbot" target="_blank" class="help-contact-btn" style="text-decoration:none; margin-top:10px!important;">
              
              Download HQ Music
            </a>
          </div>

          

        
        </div>

        <div class="section-panel">
          <div class="section-panel-title">Contact and Support</div>
          <div class="help-item">
            <div class="help-item-title">Get in Touch</div>
            <div class="help-item-body">If you have questions, feedback, feature requests, or run into any issues, the fastest way to reach us is via WhatsApp. Tap the button below to start a conversation directly. We typically respond within a few hours during business hours (East Africa Time). For bug reports, please include your NovaTune version and steps to reproduce the issue.</div>
          </div>
          <div style="display:flex;gap:10px;margin-top:12px;">
            <a href="https://wa.me/254741091123" target="_blank" class="help-contact-btn" style="text-decoration:none;">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z"/><path d="M12 2C6.477 2 2 6.477 2 12c0 1.89.525 3.66 1.438 5.168L2 22l4.832-1.438A9.955 9.955 0 0012 22c5.523 0 10-4.477 10-10S17.523 2 12 2z"/></svg>
              WhatsApp Support
            </a>
            <button class="help-contact-btn" id="help-check-update-btn" style="cursor:default;">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
              Check for Updates
            </button>
          </div>
        </div>
      </div>

      <div class="help-footer" style="text-align:center;padding:24px 0 12px;color:var(--text-muted);font-size:12px;">
        NovaTune v2.0.3 &bull; Made by SIR ALEX for music lovers
      </div>
    </div>
  `);

  // Wire update check button
  const updateBtn = document.getElementById("help-check-update-btn");
  if (updateBtn) {
    updateBtn.addEventListener("click", async () => {
      updateBtn.disabled = true;
      updateBtn.innerHTML =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="animation:spin 1s linear infinite;"><polyline points="23 4 23 10 17 10"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10"/></svg> Checking...';
      try {
        const result = await window.novaAPI.invoke("app:check-update");
        if (!result.success) {
          await showAppDialog({
            title: "Update Check Failed",
            message: `Could not check for updates: ${result.error}`,
            confirmText: "OK",
            cancelText: null,
          });
        } else if (result.hasUpdate) {
          const ok = await showAppDialog({
            title: "Update Available!",
            message: `NovaTune v${result.latestVersion} is available (you have v${result.currentVersion}). Download and install now?`,
            confirmText: "Download & Install",
            cancelText: "Later",
          });
          if (ok) {
            updateBtn.innerHTML =
              '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="animation:spin 1s linear infinite;"><polyline points="23 4 23 10 17 10"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10"/></svg> Downloading...';
            const dlResult = await window.novaAPI.invoke("app:download-update");
            if (dlResult.success) {
              const install = await showAppDialog({
                title: "Update Ready!",
                message: `NovaTune v${result.latestVersion} has been downloaded. Install now?`,
                confirmText: "Install",
                cancelText: "Later",
              });
              if (install) {
                await window.novaAPI.invoke("app:install-update");
              }
            } else {
              await showAppDialog({
                title: "Download Failed",
                message: `Could not download update: ${dlResult.error}`,
                confirmText: "OK",
                cancelText: null,
              });
            }
          }
        } else {
          await showAppDialog({
            title: "You're Up to Date",
            message: `NovaTune v${result.currentVersion} is the latest version.`,
            confirmText: "OK",
            cancelText: null,
          });
        }
      } catch (err) {
        await showAppDialog({
          title: "Update Check Failed",
          message: `Error: ${err.message}`,
          confirmText: "OK",
          cancelText: null,
        });
      }
      updateBtn.disabled = false;
      updateBtn.innerHTML =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg> Check for Updates';
    });
  }
}

function renderAlbums() {
  // If returning from a detail view, hide container before DOM changes
  // so the user never sees scrollTop=0 flash before restore.
  const hasSavedScroll =
    _sectionScrollPos.has("albums") &&
    _sectionScrollPos.get("albums").scrollTop > 0;
  if (hasSavedScroll) _beginScrollRestore("albums");

  renderSectionSurface('<div class="album-grid"></div>');
  const container = getSectionSurface().querySelector(".album-grid");
  const albums = getAlbumGroups();
  if (albums.length === 0) {
    container.innerHTML =
      '<div class="playlist-empty-state">No albums in your library yet.</div>';
    $("content-subtitle").textContent = "0 albums";
    if (hasSavedScroll) _finishScrollRestore();
    return;
  }
  $("content-subtitle").textContent =
    `${albums.length} album${albums.length === 1 ? "" : "s"}`;
  const FIRST_BATCH = 24;
  const CHUNK = 32;
  // Paint first batch synchronously for instant response
  const frag = document.createDocumentFragment();
  const first = albums.slice(0, FIRST_BATCH);
  first.forEach((album) => frag.appendChild(_makeAlbumCard(album)));
  container.appendChild(frag);
  // Restore scroll AFTER first batch is in the DOM — then reveal
  _finishScrollRestore();
  if (albums.length <= FIRST_BATCH) {
    // Small library — audit immediately for any blank cards
    requestIdleCallback(() => _auditCardImages(), { timeout: 1000 });
    return;
  }
  // Render the rest in idle chunks
  let idx = FIRST_BATCH;
  function renderChunk(deadline) {
    // Bail if the user navigated away
    if (!container.isConnected) return;
    const chunkFrag = document.createDocumentFragment();
    while (
      idx < albums.length &&
      (deadline.timeRemaining() > 2 || deadline.didTimeout)
    ) {
      const end = Math.min(idx + CHUNK, albums.length);
      for (; idx < end; idx++)
        chunkFrag.appendChild(_makeAlbumCard(albums[idx]));
    }
    container.appendChild(chunkFrag);
    if (idx < albums.length) {
      requestIdleCallback(renderChunk, { timeout: 500 });
    } else {
      // All chunks rendered — audit for any blank cards
      requestIdleCallback(() => _auditCardImages(), { timeout: 1000 });
    }
  }
  requestIdleCallback(renderChunk, { timeout: 500 });
}

function renderAlbumDetail(albumKey) {
  const album = getAlbumGroups().find((item) => item.key === albumKey);
  if (!album) return;
  // REVFIX v1: Wrap album detail image in .cover-img-container so ThumbHash,
  // dominant color background, and _showFinalFallback all work correctly.
  // Previously the bare <img> was inside .album-detail-cover without a container,
  // so img.closest('.cover-img-container') returned null and fallbacks broke.
  const coverHtml = album.coverArt
    ? `<div class="cover-img-container" style="background-color:${_getDominantColorForTrack(album.tracks[0])}"><img id="album-detail-cover-img" alt=""></div>`
    : `<div class="art-placeholder art-${getArtIndex(album.tracks[0])}">&#127925;</div>`;
  renderSectionSurface(`
    <div class="playlist-detail-header">
      <button class="playlist-back-btn" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;vertical-align:-2px;"><polyline points="15 18 9 12 15 6"/></svg> Back</button>
      <div class="album-detail-cover">${coverHtml}</div>
      <div class="playlist-detail-copy">
        <div class="playlist-detail-title">${escapeHtml(album.album)}</div>
        <div class="playlist-detail-meta">${escapeHtml(album.artist)} • ${album.tracks.length} song${album.tracks.length === 1 ? "" : "s"}${album.year ? ` • ${album.year}` : ""}</div>
      </div>
      <div class="playlist-detail-actions">
        <button class="playlist-action-btn" type="button" data-action="export"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;vertical-align:-2px;"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg> Share</button>
        <button class="playlist-action-btn" type="button" data-action="sequential"><svg viewBox="0 0 24 24" fill="currentColor" style="width:13px;height:13px;vertical-align:-2px;"><path d="M6 4l12 8-12 8V4z"/></svg> Play</button>
        <button class="playlist-action-btn" type="button" data-action="shuffle"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;vertical-align:-2px;"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="4" y1="4" x2="21" y2="21"/></svg> Shuffle</button>
      </div>
    </div>
    <div class="playlist-detail-list"></div>
  `);
  // Detail views should start from the top
  const _area = $("track-area");
  if (_area) _area.scrollTop = 0;
  if (album.coverArt) {
    const coverImg = document.getElementById("album-detail-cover-img");
    if (coverImg)
      _attachEagerThumb(
        coverImg,
        album.coverArt,
        400,
        album._coverArtTrackId || album.tracks[0]?.id,
      );
  }
  const surface = getSectionSurface();
  surface
    .querySelector(".playlist-back-btn")
    .addEventListener("click", () => _reRenderPanel("albums", renderAlbums));
  const albumSource = { type: "album", name: album.album };
  surface
    .querySelector('[data-action="sequential"]')
    .addEventListener("click", () =>
      playPlaylistTracks(album.tracks, false, albumSource),
    );
  surface
    .querySelector('[data-action="shuffle"]')
    .addEventListener("click", () =>
      playPlaylistTracks(album.tracks, true, albumSource),
    );
  const list = surface.querySelector(".playlist-detail-list");
  $("content-subtitle").textContent =
    `${album.tracks.length} song${album.tracks.length === 1 ? "" : "s"}`;
  const CHUNK = 40;
  const frag = document.createDocumentFragment();
  album.tracks
    .slice(0, CHUNK)
    .forEach((track) =>
      frag.appendChild(_createTrackRow(track, album.tracks, albumSource)),
    );
  list.appendChild(frag);
  _applyPlayingStateToDetailRows(list);
  if (album.tracks.length > CHUNK) {
    let idx = CHUNK;
    function renderChunk(deadline) {
      if (!list.isConnected) return;
      const cf = document.createDocumentFragment();
      while (
        idx < album.tracks.length &&
        (deadline.timeRemaining() > 2 || deadline.didTimeout)
      ) {
        const end = Math.min(idx + CHUNK, album.tracks.length);
        for (; idx < end; idx++)
          cf.appendChild(
            _createTrackRow(album.tracks[idx], album.tracks, albumSource),
          );
      }
      list.appendChild(cf);
      _applyPlayingStateToDetailRows(list);
      if (idx < album.tracks.length)
        requestIdleCallback(renderChunk, { timeout: 300 });
    }
    requestIdleCallback(renderChunk, { timeout: 300 });
  }
}

function getArtistGroups() {
  const q2 = ($("search-input") || {}).value?.trim();
  const source = q2 ? state.filteredTracks : state.tracks;
  if (!q2 && sectionCache.artists) return sectionCache.artists;
  const groups = new Map();
  for (const track of source) {
    const individualArtists = extractArtistsFromTrack(track);
    for (const singleArtist of individualArtists) {
      const key = singleArtist.toLowerCase();
      if (!groups.has(key))
        groups.set(key, {
          key,
          artist: singleArtist,
          tracks: [],
          coverArt: null,
        });
      const group = groups.get(key);
      // Avoid adding duplicate tracks (a track may match multiple parsed names)
      if (!group.tracks.some((t) => t.id === track.id)) {
        group.tracks.push(track);
      }
      if (!group.coverArt && track.coverArt) {
        group.coverArt = track.coverArt;
        group._coverArtTrackId = track.id; // Track which track provided the coverArt
      }
      // Revolutionary: Also check _hasCoverArt for stripped base64 cover art
      if (!group.coverArt && track._hasCoverArt) {
        group.coverArt = `nova-media://art/${encodeURIComponent(track.id)}`;
        group._coverArtTrackId = track.id;
      }
    }
  }

  // Second pass: if a search query is active, also check track titles for artist names.
  // This catches cases like "Don Toliver" appearing in the song title but not the artist field.
  if (q2) {
    const qLower = q2.toLowerCase();
    for (const track of source) {
      const titleLower = (track.title || "").toLowerCase();
      // For each existing artist group, check if the artist name appears in the track title
      // AND the track isn't already in that group
      for (const [key, group] of groups) {
        if (
          titleLower.includes(key) &&
          !group.tracks.some((t) => t.id === track.id)
        ) {
          group.tracks.push(track);
          if (!group.coverArt && track.coverArt) {
            group.coverArt = track.coverArt;
            group._coverArtTrackId = track.id;
          }
          if (!group.coverArt && track._hasCoverArt) {
            group.coverArt = `nova-media://art/${encodeURIComponent(track.id)}`;
            group._coverArtTrackId = track.id;
          }
        }
      }
      // Also check if the query itself appears in the title and create/merge a group
      // e.g., searching "cash cobain" where it's in the title but no artist group exists yet
      const artistTextLower = (getArtistText(track) || "").toLowerCase();
      if (titleLower.includes(qLower) && !artistTextLower.includes(qLower)) {
        // The search term is in the title but not the artist field
        // Check if any existing group key is contained in the title
        let foundGroup = false;
        for (const [key, group] of groups) {
          if (
            titleLower.includes(key) &&
            !group.tracks.some((t) => t.id === track.id)
          ) {
            group.tracks.push(track);
            if (!group.coverArt && track.coverArt) {
              group.coverArt = track.coverArt;
              group._coverArtTrackId = track.id;
            }
            if (!group.coverArt && track._hasCoverArt) {
              group.coverArt = `nova-media://art/${encodeURIComponent(track.id)}`;
              group._coverArtTrackId = track.id;
            }
            foundGroup = true;
          }
        }
      }
    }
  }

  for (const group of groups.values()) {
    if (!group.coverArt) {
      for (const t of group.tracks) {
        if (t.coverArt) {
          group.coverArt = t.coverArt;
          group._coverArtTrackId = t.id;
          break;
        }
        if (t._hasCoverArt) {
          group.coverArt = `nova-media://art/${encodeURIComponent(t.id)}`;
          group._coverArtTrackId = t.id;
          break;
        }
      }
    }
    // v1.1.0 — Sort artist tracks by album, then disc/track number, then title.
    // This makes artist detail view group tracks by album (in album order)
    // rather than in arbitrary library-scan order. The user reported
    // "album tracks are not in order, as they are on the album" — this
    // ensures both album AND artist views respect disc/track numbers.
    group.tracks.sort((a, b) => {
      const albumA = (a.album || "Unknown Album").toLowerCase();
      const albumB = (b.album || "Unknown Album").toLowerCase();
      if (albumA !== albumB) return albumA.localeCompare(albumB);
      // Within the same album, sort by disc then track then title
      return (
        (a.discNumber || 1) - (b.discNumber || 1) ||
        (a.trackNumber || 9999) - (b.trackNumber || 9999) ||
        (a.title || "").localeCompare(b.title || "", undefined, {
          sensitivity: "base",
        }) ||
        (a.dateAdded || 0) - (b.dateAdded || 0)
      );
    });
  }

  // When searching, sort artists so that the best-matching artist comes first
  let artists;
  if (q2) {
    const qLower = q2.toLowerCase();
    artists = [...groups.values()].sort((a, b) => {
      const aExact =
        a.key === qLower
          ? 0
          : a.key.startsWith(qLower)
            ? 1
            : a.key.includes(qLower)
              ? 2
              : 3;
      const bExact =
        b.key === qLower
          ? 0
          : b.key.startsWith(qLower)
            ? 1
            : b.key.includes(qLower)
              ? 2
              : 3;
      if (aExact !== bExact) return aExact - bExact;
      return a.artist.localeCompare(b.artist);
    });
  } else {
    // v1.1.7 — Sort artists by user-selected cardSortMode setting.
    artists = [...groups.values()].sort(_cardSortComparator);
  }
  if (!q2) sectionCache.artists = artists;
  return artists;
}

// ─── Artist Image Editor ─────────────────────────────────────────────────────
// Opens a small modal on the artist card so the user can upload a local file
// (any image type — Sharp will decode it on the main-process side) or paste
// an image URL.  After saving, the card's img is refreshed in-place so there's
// no full re-render flicker.

let _artistEditModal = null; // singleton modal element
let _artistEditCleanup = null; // function to unbind listeners

function _openArtistImageEditor(artistName) {
  // ── Build modal once, reuse on subsequent opens ──────────────────────────
  if (!_artistEditModal) {
    const modal = document.createElement("div");
    modal.id = "artist-img-edit-modal";
    modal.className = "artist-img-edit-modal";
    modal.innerHTML = `
      <div class="aie-backdrop"></div>
      <div class="aie-dialog">
        <div class="aie-header">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="aie-header-icon"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
          
          <span class="aie-artist-name" id="aie-artist-name" data-tooltip="Change Artist Name"></span>
          <button class="aie-close" id="aie-close" title="Close">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        <div class="aie-tabs">
          <button class="aie-tab active" data-aie-tab="file">Local File</button>
          <button class="aie-tab" data-aie-tab="url">Image URL</button>
        </div>
        <div class="aie-panel active" id="aie-panel-file">
          <label class="aie-drop-zone" id="aie-drop-zone">
            <div class="aie-drop-icon">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 16 12 12 8 16"/><line x1="12" y1="12" x2="12" y2="21"/><path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3"/></svg>
            </div>
            <span class="aie-drop-text">Drop an image here</span>
            <div class="aie-btn-secondary" style="margin-top: 8px; font-size: 12px; padding: 6px 12px; pointer-events: none;">Browse Files</div>
            <span class="aie-drop-sub" style="margin-top: 8px;">Supports JPG, PNG, WebP, GIF, BMP, TIFF, AVIF…</span>
            <input type="file" id="aie-file-input" accept="image/*" style="opacity: 0; position: absolute; z-index: -1; width: 1px; height: 1px;">
          </label>
          <div class="aie-preview-row" id="aie-preview-row" style="display:none;">
            <div class="aie-preview-wrap">
              <img class="aie-preview-img" id="aie-preview-img" alt="Preview">
              <span class="aie-preview-badge">Preview — will be cropped to square</span>
            </div>
            <button class="aie-clear-btn" id="aie-clear-btn" title="Remove selected file">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px;"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>
        </div>
        <div class="aie-panel" id="aie-panel-url">
          <div class="aie-url-row">
            <input type="text" class="aie-url-input" id="aie-url-input" placeholder="https://example.com/artist.jpg" spellcheck="false">
            <button class="aie-url-preview-btn" id="aie-url-preview-btn">Preview</button>
          </div>
          <div class="aie-preview-row" id="aie-url-preview-row" style="display:none;">
            <div class="aie-preview-wrap">
              <img class="aie-preview-img" id="aie-url-preview-img" alt="Preview">
              <span class="aie-preview-badge">Preview — will be cropped to square</span>
            </div>
          </div>
          <div class="aie-url-error" id="aie-url-error" style="display:none;"></div>
        </div>
        <div class="aie-footer">
          <span class="aie-status" id="aie-status"></span>
          <button class="aie-btn-secondary" id="aie-cancel-btn">Cancel</button>
          <button class="aie-btn-primary" id="aie-save-btn">Save Image</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    _artistEditModal = modal;
  }

  const modal = _artistEditModal;
  const backdrop = modal.querySelector(".aie-backdrop");
  const nameEl = modal.querySelector("#aie-artist-name");
  const closeBtn = modal.querySelector("#aie-close");
  const cancelBtn = modal.querySelector("#aie-cancel-btn");
  const saveBtn = modal.querySelector("#aie-save-btn");
  const statusEl = modal.querySelector("#aie-status");
  const tabs = modal.querySelectorAll(".aie-tab");
  const panels = modal.querySelectorAll(".aie-panel");

  // File panel
  const dropZone = modal.querySelector("#aie-drop-zone");
  const fileInput = modal.querySelector("#aie-file-input");
  const previewRow = modal.querySelector("#aie-preview-row");
  const previewImg = modal.querySelector("#aie-preview-img");
  const clearBtn = modal.querySelector("#aie-clear-btn");

  // URL panel
  const urlInput = modal.querySelector("#aie-url-input");
  const urlPreviewBtn = modal.querySelector("#aie-url-preview-btn");
  const urlPreviewRow = modal.querySelector("#aie-url-preview-row");
  const urlPreviewImg = modal.querySelector("#aie-url-preview-img");
  const urlError = modal.querySelector("#aie-url-error");

  // ── Reset state ───────────────────────────────────────────────────────────
  nameEl.textContent = artistName;
  statusEl.textContent = "";
  statusEl.className = "aie-status";
  saveBtn.disabled = false;
  fileInput.value = "";
  previewRow.style.display = "none";
  previewImg.src = "";
  urlInput.value = "";
  urlPreviewRow.style.display = "none";
  urlPreviewImg.src = "";
  urlError.style.display = "none";
  urlError.textContent = "";

  // Reset to file tab
  tabs.forEach((t) =>
    t.classList.toggle("active", t.dataset.aieTab === "file"),
  );
  panels.forEach((p) =>
    p.classList.toggle("active", p.id === "aie-panel-file"),
  );

  let _selectedFilePath = null; // will be populated via IPC after file pick

  // ── Tab switching ─────────────────────────────────────────────────────────
  const switchTab = (name) => {
    tabs.forEach((t) =>
      t.classList.toggle("active", t.dataset.aieTab === name),
    );
    panels.forEach((p) =>
      p.classList.toggle(
        "active",
        (name === "file" ? "aie-panel-file" : "aie-panel-url") === p.id,
      ),
    );
    statusEl.textContent = "";
  };

  // ── File picking ──────────────────────────────────────────────────────────
  const handleFileChange = async () => {
    const file = fileInput.files[0];
    if (!file) return;
    // Show local preview via blob URL (any image format the browser can decode,
    // plus formats only Sharp can handle will still be sent to main process)
    const blobUrl = URL.createObjectURL(file);
    previewImg.src = blobUrl;
    previewRow.style.display = "flex";
    statusEl.textContent = "";

    // Get the real filesystem path via Electron's File.path property
    _selectedFilePath = file.path || null;
  };

  // Drag-and-drop onto the drop zone
  const handleDrop = (e) => {
    e.preventDefault();
    dropZone.classList.remove("aie-drop-over");
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    fileInput.files = e.dataTransfer.files; // assign to input so handleFileChange sees it
    const blobUrl = URL.createObjectURL(file);
    previewImg.src = blobUrl;
    previewRow.style.display = "flex";
    _selectedFilePath = file.path || null;
    statusEl.textContent = "";
  };

  // ── URL preview ───────────────────────────────────────────────────────────
  const doUrlPreview = () => {
    const url = urlInput.value.trim();
    if (!url) return;
    urlError.style.display = "none";
    urlPreviewImg.src = "";
    urlPreviewRow.style.display = "none";
    urlPreviewImg.onload = () => {
      urlPreviewRow.style.display = "flex";
    };
    urlPreviewImg.onerror = () => {
      urlPreviewRow.style.display = "none";
      urlError.textContent =
        "Could not load image from that URL (note: preview loads in renderer — saving always goes via the main process so CORS won't block it).";
      urlError.style.display = "block";
    };
    urlPreviewImg.src = url;
    statusEl.textContent = "";
  };

  // ── Save ──────────────────────────────────────────────────────────────────
  const doSave = async () => {
    const activeTab = [...tabs].find((t) => t.classList.contains("active"))
      ?.dataset.aieTab;
    statusEl.className = "aie-status";
    statusEl.textContent = "Saving…";
    saveBtn.disabled = true;

    let payload;
    if (activeTab === "file") {
      if (!_selectedFilePath) {
        statusEl.textContent = "⚠ No file selected.";
        statusEl.classList.add("aie-status-error");
        saveBtn.disabled = false;
        return;
      }
      payload = { artistName, localFilePath: _selectedFilePath };
    } else {
      const url = urlInput.value.trim();
      if (!url) {
        statusEl.textContent = "⚠ No URL entered.";
        statusEl.classList.add("aie-status-error");
        saveBtn.disabled = false;
        return;
      }
      payload = { artistName, url };
    }

    try {
      const result = await window.novaAPI.invoke(
        "artist-image:save-custom",
        payload,
      );
      if (result?.success && result.localPath) {
        // Update in-renderer cache immediately (covers real artist image + offline/album-art fallback cases)
        _artistImageMap.set(artistName.toLowerCase(), result.localPath);
        _artistImageVersions.set(artistName.toLowerCase(), Date.now());

        statusEl.textContent = "✓ Image saved!";
        statusEl.classList.add("aie-status-ok");
        saveBtn.disabled = false;
        // Close + full re-render: handles all cases cleanly —
        // real artist image, album cover fallback, emoji placeholder
        setTimeout(() => {
          closeModal();
          sectionCache.artists = null;
          if (document.querySelector(".album-grid")) {
            renderArtists();
          }
        }, 700);
      } else {
        statusEl.textContent = "⚠ " + (result?.error || "Unknown error");
        statusEl.classList.add("aie-status-error");
        saveBtn.disabled = false;
      }
    } catch (err) {
      statusEl.textContent = "⚠ " + err.message;
      statusEl.classList.add("aie-status-error");
      saveBtn.disabled = false;
    }
  };

  // ── Open / close helpers ──────────────────────────────────────────────────
  const closeModal = () => {
    modal.classList.remove("aie-open");
    // Cleanup all listeners bound per-open
    if (_artistEditCleanup) {
      _artistEditCleanup();
      _artistEditCleanup = null;
    }
    // Release preview blob URLs to avoid memory leak
    if (previewImg.src?.startsWith("blob:"))
      URL.revokeObjectURL(previewImg.src);
    previewImg.src = "";
    urlPreviewImg.src = "";
  };

  // Bind listeners fresh each open so they always close over the correct artistName
  if (_artistEditCleanup) _artistEditCleanup();
  const tabHandlers = [...tabs].map((t) => {
    const h = () => switchTab(t.dataset.aieTab);
    t.addEventListener("click", h);
    return { el: t, h };
  });
  fileInput.addEventListener("change", handleFileChange);
  clearBtn.addEventListener("click", () => {
    fileInput.value = "";
    previewRow.style.display = "none";
    if (previewImg.src?.startsWith("blob:"))
      URL.revokeObjectURL(previewImg.src);
    previewImg.src = "";
    _selectedFilePath = null;
  });
  dropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropZone.classList.add("aie-drop-over");
  });
  dropZone.addEventListener("dragleave", () =>
    dropZone.classList.remove("aie-drop-over"),
  );
  dropZone.addEventListener("drop", handleDrop);
  urlPreviewBtn.addEventListener("click", doUrlPreview);
  const handleUrlEnter = (e) => {
    if (e.key === "Enter") doUrlPreview();
  };
  urlInput.addEventListener("keydown", handleUrlEnter);
  saveBtn.addEventListener("click", doSave);
  cancelBtn.addEventListener("click", closeModal);
  closeBtn.addEventListener("click", closeModal);
  backdrop.addEventListener("click", closeModal);
  const escHandler = (e) => {
    if (e.key === "Escape") closeModal();
  };
  document.addEventListener("keydown", escHandler);

  _artistEditCleanup = () => {
    tabHandlers.forEach(({ el, h }) => el.removeEventListener("click", h));
    fileInput.removeEventListener("change", handleFileChange);
    dropZone.removeEventListener("dragover", () => {});
    dropZone.removeEventListener("dragleave", () => {});
    dropZone.removeEventListener("drop", handleDrop);
    urlPreviewBtn.removeEventListener("click", doUrlPreview);
    urlInput.removeEventListener("keydown", handleUrlEnter);
    saveBtn.removeEventListener("click", doSave);
    cancelBtn.removeEventListener("click", closeModal);
    closeBtn.removeEventListener("click", closeModal);
    backdrop.removeEventListener("click", closeModal);
    document.removeEventListener("keydown", escHandler);
  };

  // Open!
  modal.classList.add("aie-open");
}

const _ARTIST_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="currentColor" style="width:45%;height:45%;color:rgba(0,0,0,0.35)"><circle cx="12" cy="8" r="4.5"/><path d="M3.5 21c0-4.7 3.8-7.5 8.5-7.5s8.5 2.8 8.5 7.5z"/></svg>';

function _makeArtistCard(artist) {
  const card = document.createElement("div");
  card.className = "album-card";
  card.dataset.cardType = "artist";
  card.dataset.cardKey = artist.key;
  const coverDiv = document.createElement("div");
  coverDiv.className = "album-cover";

  // v1.2.0 — Check for a real artist image first (fetched from iTunes/Deezer).
  // If we have one, use it instead of the album cover art. This gives the
  // Artists section real artist photos instead of album art thumbnails.
  const artistImageUrl = _getArtistImageUrl(artist.artist);
  const effectiveCoverArt = artistImageUrl || artist.coverArt;

  if (effectiveCoverArt) {
    const container = document.createElement("div");
    container.className = "cover-img-container";
    // Set dominant color as instant background (zero-cost, already computed)
    container.style.backgroundColor = _getDominantColorForTrack(
      artist.tracks[0],
    );

    const thumbHashData = _thumbHashCache.get(artist.tracks[0]?.id);
    if (thumbHashData) {
      const placeholder = document.createElement("img");
      placeholder.className = "thumbhash-placeholder";
      placeholder.src = thumbHashData;
      placeholder.style.cssText = THUMBHASH_PLACEHOLDER_CSS;
      placeholder.alt = "";
      container.appendChild(placeholder);
    }

    const img = document.createElement("img");
    img.alt = "";
    // BUGFIX: Use _coverArtTrackId (the track that provided the cover art) instead of
    // artist.tracks[0]?.id (which might be a DIFFERENT track with NO cover art).
    // When coverArt = "nova-media://art/trackId3" but trackId = tracks[0].id,
    // _getProtocolThumbUrl generates "nova-media://thumb/WRONG_ID/200" → 404 → blank card.
    // v1.2.0: When using artistImageUrl (not track cover art), artTrackId is
    // not applicable — pass null so _attachEagerThumb doesn't try the thumb
    // protocol path for a non-track image.
    const artTrackId = artistImageUrl
      ? null
      : artist._coverArtTrackId || artist.tracks[0]?.id;
    // CRITICAL FIX: Append img to container BEFORE _attachEagerThumb
    container.appendChild(img);
    coverDiv.appendChild(container);
    _attachEagerThumb(img, effectiveCoverArt, 200, artTrackId);
  } else {
    coverDiv.innerHTML = `<div class="art-placeholder art-${getArtIndex(artist.tracks[0])}">${_ARTIST_ICON_SVG}</div>`;
  }

  card.appendChild(coverDiv);

  // ── Title row: artist name + inline pencil edit button ─────────────────────
  const titleRow = document.createElement("div");
  titleRow.className = "artist-title-row";

  const titleDiv = document.createElement("div");
  titleDiv.className = "album-title";
  titleDiv.textContent = artist.artist;

  // Pencil button — sits inline in the title row, visible on card hover
  const editBtn = document.createElement("button");
  editBtn.className = "artist-edit-img-btn";
  editBtn.setAttribute("data-tooltip", "Change artist image");
  editBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`;
  editBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    _openArtistImageEditor(artist.artist);
  });

  titleRow.appendChild(titleDiv);
  titleRow.appendChild(editBtn);
  card.appendChild(titleRow);

  const metaDiv = document.createElement("div");
  metaDiv.className = "album-meta";
  metaDiv.textContent = `${artist.tracks.length} song${artist.tracks.length === 1 ? "" : "s"}`;
  card.appendChild(metaDiv);
  card.addEventListener("click", () => {
    _activePanelTarget = _getPanel("artists");
    _saveSectionScroll("artists");
    renderArtistDetail(artist.key);
    _activePanelTarget = null;
  });
  return card;
}

function renderArtists() {
  // If returning from a detail view, hide container before DOM changes
  // so the user never sees scrollTop=0 flash before restore.
  const hasSavedScroll =
    _sectionScrollPos.has("artists") &&
    _sectionScrollPos.get("artists").scrollTop > 0;
  if (hasSavedScroll) _beginScrollRestore("artists");

  renderSectionSurface('<div class="album-grid"></div>');
  const container = getSectionSurface().querySelector(".album-grid");
  const artists = getArtistGroups();
  if (artists.length === 0) {
    container.innerHTML =
      '<div class="playlist-empty-state">No artists in your library yet.</div>';
    $("content-subtitle").textContent = "0 artists";
    if (hasSavedScroll) _finishScrollRestore();
    return;
  }
  $("content-subtitle").textContent =
    `${artists.length} artist${artists.length === 1 ? "" : "s"}`;
  const FIRST_BATCH = 24;
  const CHUNK = 32;
  const frag = document.createDocumentFragment();
  const first = artists.slice(0, FIRST_BATCH);
  first.forEach((artist) => frag.appendChild(_makeArtistCard(artist)));
  container.appendChild(frag);
  // Restore scroll AFTER first batch is in the DOM — then reveal
  _finishScrollRestore();
  if (artists.length <= FIRST_BATCH) {
    // Small library — audit immediately for any blank cards
    requestIdleCallback(() => _auditCardImages(), { timeout: 1000 });
    return;
  }
  let idx = FIRST_BATCH;
  function renderChunk(deadline) {
    if (!container.isConnected) return;
    const chunkFrag = document.createDocumentFragment();
    while (
      idx < artists.length &&
      (deadline.timeRemaining() > 2 || deadline.didTimeout)
    ) {
      const end = Math.min(idx + CHUNK, artists.length);
      for (; idx < end; idx++)
        chunkFrag.appendChild(_makeArtistCard(artists[idx]));
    }
    container.appendChild(chunkFrag);
    if (idx < artists.length) {
      requestIdleCallback(renderChunk, { timeout: 500 });
    } else {
      // All chunks rendered — audit for any blank cards
      requestIdleCallback(() => _auditCardImages(), { timeout: 1000 });
    }
  }
  requestIdleCallback(renderChunk, { timeout: 500 });
}

function renderArtistDetail(artistKey) {
  const artist = getArtistGroups().find((item) => item.key === artistKey);
  if (!artist) return;
  // v1.2.0 — Use real artist image if available (fetched from iTunes/Deezer).
  const artistImageUrl = _getArtistImageUrl(artist.artist);
  const effectiveCoverArt = artistImageUrl || artist.coverArt;
  // REVFIX v1: Wrap artist detail image in .cover-img-container (same fix as album detail)
  const coverHtml = effectiveCoverArt
    ? `<div class="cover-img-container" style="background-color:${_getDominantColorForTrack(artist.tracks[0])}"><img id="artist-detail-cover-img" alt=""></div>`
    : `<div class="art-placeholder art-${getArtIndex(artist.tracks[0])}">${_ARTIST_ICON_SVG}</div>`;
  renderSectionSurface(`
    <div class="playlist-detail-header">
      <button class="playlist-back-btn" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;vertical-align:-2px;"><polyline points="15 18 9 12 15 6"/></svg> Back</button>
      <div class="album-detail-cover">${coverHtml}</div>
      <div class="playlist-detail-copy">
        <div class="playlist-detail-title">${escapeHtml(artist.artist)}</div>
        <div class="playlist-detail-meta">${artist.tracks.length} song${artist.tracks.length === 1 ? "" : "s"}</div>
      </div>
      <div class="playlist-detail-actions">
        <button class="playlist-action-btn" type="button" data-action="sequential"><svg viewBox="0 0 24 24" fill="currentColor" style="width:13px;height:13px;vertical-align:-2px;"><path d="M6 4l12 8-12 8V4z"/></svg> Play</button>
        <button class="playlist-action-btn" type="button" data-action="shuffle"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;vertical-align:-2px;"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="4" y1="4" x2="21" y2="21"/></svg> Shuffle</button>
      </div>
    </div>
    <div class="playlist-detail-list"></div>
  `);
  // Detail views should start from the top
  const _area2 = $("track-area");
  if (_area2) _area2.scrollTop = 0;
  if (effectiveCoverArt) {
    const coverImg = document.getElementById("artist-detail-cover-img");
    if (coverImg) {
      // v1.2.0: When using artistImageUrl, artTrackId is null (not a track image)
      const artTrackId = artistImageUrl
        ? null
        : artist._coverArtTrackId || artist.tracks[0]?.id;
      _attachEagerThumb(coverImg, effectiveCoverArt, 400, artTrackId);
    }
  }
  const surface = getSectionSurface();
  surface
    .querySelector(".playlist-back-btn")
    .addEventListener("click", () => _reRenderPanel("artists", renderArtists));
  const artistSource = { type: "artist", name: artist.artist };
  surface
    .querySelector('[data-action="sequential"]')
    .addEventListener("click", () =>
      playPlaylistTracks(artist.tracks, false, artistSource),
    );
  surface
    .querySelector('[data-action="shuffle"]')
    .addEventListener("click", () =>
      playPlaylistTracks(artist.tracks, true, artistSource),
    );
  const list = surface.querySelector(".playlist-detail-list");
  $("content-subtitle").textContent =
    `${artist.tracks.length} song${artist.tracks.length === 1 ? "" : "s"}`;
  const CHUNK = 40;
  const frag = document.createDocumentFragment();
  artist.tracks
    .slice(0, CHUNK)
    .forEach((track) =>
      frag.appendChild(_createTrackRow(track, artist.tracks, artistSource)),
    );
  list.appendChild(frag);
  _applyPlayingStateToDetailRows(list);
  if (artist.tracks.length > CHUNK) {
    let idx = CHUNK;
    function renderChunk(deadline) {
      if (!list.isConnected) return;
      const cf = document.createDocumentFragment();
      while (
        idx < artist.tracks.length &&
        (deadline.timeRemaining() > 2 || deadline.didTimeout)
      ) {
        const end = Math.min(idx + CHUNK, artist.tracks.length);
        for (; idx < end; idx++)
          cf.appendChild(
            _createTrackRow(artist.tracks[idx], artist.tracks, artistSource),
          );
      }
      list.appendChild(cf);
      _applyPlayingStateToDetailRows(list);
      if (idx < artist.tracks.length)
        requestIdleCallback(renderChunk, { timeout: 300 });
    }
    requestIdleCallback(renderChunk, { timeout: 300 });
  }
}

/**
 * Build playlist cover collage HTML.
 * Uses _resolveCoverArtSrcWithReuse() [REVFIX v2] to handle ALL cover art types
 * AND reuse resolved URLs for tracks from the same album:
 *   - file paths → nova-media://cover/ protocol URLs
 *   - data: URIs → served directly
 *   - nova-media://art/ URLs → served via protocol handler
 *   - _hasCoverArt flag → nova-media://art/ URL
 *   - Same album tracks reuse the same resolved URL (no redundant resolution)
 * Also supports cached collage images from disk for instant display.
 */
function buildPlaylistCover(tracks, playlistId) {
  // REVFIX v2: Use _resolveCoverArtSrcWithReuse for album-level URL reuse
  // This is much faster when many tracks share the same album art
  const cells = tracks
    .slice(0, 4)
    .map((track) => ({
      track,
      src: _resolveCoverArtSrcWithReuse(track),
    }))
    .filter((c) => c.src);

  if (cells.length === 0)
    return '<div class="playlist-cover-cell art-0" style="font-size:32px;display:flex;align-items:center;justify-content:center;width:100%;height:100%;background:#1a1a1a;border:none;outline:none;">&#127925;</div>';

  if (cells.length === 1) {
    const trackId = cells[0].track.id;
    const src = cells[0].src;
    // Set background color from dominant color cache for instant visual feedback
    const bgColor = _getDominantColorForTrack(cells[0].track);
    const soloCell = `<div class="playlist-cover-cell playlist-cover-solo" data-lazy-id="${trackId}" style="background-color:${bgColor};border:none;outline:none;">
      <img src="${src}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;border:none;outline:none;"
        data-collage-img="1">
    </div>`;
    const soloDisc = `<div class="playlist-vinyl-disc" style="background-color:${bgColor};">
      <img src="${src}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;border:none;outline:none;" data-collage-img="1">
    </div>`;
    return soloCell + soloDisc;
  }

  // Vinyl disc layout: desaturated 2×2 grid bg + circular disc center (4-image case).
  // For 2–3 images we keep the simpler side-by-side / left+right-stack grid.
  if (cells.length >= 4) {
    const bgCells = cells
      .map((cell, i) => {
        const bgColor = _getDominantColorForTrack(cell.track);
        return `<div class="playlist-cover-cell playlist-cover-tilt" style="background-color:${bgColor};border:none;outline:none;" data-lazy-idx="${cell.track.id}${i}">
      <img src="${cell.src}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;border:none;outline:none;" data-collage-img="1">
    </div>`;
      })
      .join("");
    // Disc uses the first track's art (dominant / most representative)
    const discSrc = cells[0].src;
    const discBg = _getDominantColorForTrack(cells[0].track);
    const disc = `<div class="playlist-vinyl-disc" style="background-color:${discBg};">
      <img src="${discSrc}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;border:none;outline:none;" data-collage-img="1">
    </div>`;
    return bgCells + disc;
  }

  // 2–3 images: simple grid (side by side / left-half + right-stack)
  const gridCells = cells
    .map((cell, i) => {
      const bgColor = _getDominantColorForTrack(cell.track);
      return `<div class="playlist-cover-cell playlist-cover-tilt" style="background-color:${bgColor};border:none;outline:none;" data-lazy-idx="${cell.track.id}${i}">
      <img src="${cell.src}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;border:none;outline:none;" data-collage-img="1">
    </div>`;
    })
    .join("");
  const gridDiscSrc = cells[0].src;
  const gridDiscBg = _getDominantColorForTrack(cells[0].track);
  const gridDisc = `<div class="playlist-vinyl-disc" style="background-color:${gridDiscBg};">
      <img src="${gridDiscSrc}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;border:none;outline:none;" data-collage-img="1">
    </div>`;
  return gridCells + gridDisc;
}

/**
 * Try to load a cached collage for a playlist.
 * Returns the cached src URL or null if not cached.
 * Also triggers async cache population for next time.
 * Uses content-hash based smart invalidation: if the playlist's track
 * list changed since the collage was cached, it's regenerated.
 */
async function _tryCachedCollage(playlistId, tracks) {
  if (!playlistId) return null;
  // User request: Playlists with fewer than 5 songs use live DOM rendering
  // and are NEVER cached to disk. This ensures they refresh instantly.
  if (!tracks || tracks.length < 5) return null;

  const cached = await _getCachedCollage(playlistId, tracks);
  if (cached) {
    // Replace the live-rendered cover with the cached collage image
    const coverEl =
      document.querySelector(
        `.playlist-card[data-playlist-id="${playlistId}"] .playlist-cover`,
      ) || document.querySelector(`.playlist-cover`);
    if (coverEl) {
      // Find the existing cover cells and replace with single cached image
      const existingImg = coverEl.querySelector("img[data-collage-cached]");
      if (!existingImg) {
        const img = document.createElement("img");
        img.dataset.collageCached = "1";
        img.src = cached;
        img.alt = "";
        img.style.cssText =
          "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;border:none;outline:none;z-index:1;";
        img.onload = () => {
          img.style.opacity = "1";
        };
        img.onerror = () => {
          img.style.display = "none";
        };
        coverEl.appendChild(img);
      }
    }
    return cached;
  }
  // No cache yet — generate and cache the collage asynchronously
  _generateAndCacheCollage(playlistId, tracks);
  return null;
}

/**
 * Generate a collage image from playlist tracks and save it to cache.
 * Uses an offscreen canvas to render the collage, then saves as data URL.
 *
 * CRITICAL FIX: nova-media:// protocol now includes CORS headers
 * (Access-Control-Allow-Origin: *) so canvas.toDataURL() works.
 * Previously, the canvas was tainted and collage generation silently failed.
 */
async function _generateAndCacheCollage(playlistId, tracks) {
  // Do not generate or cache static collages for playlists with < 5 songs
  if (!playlistId || !tracks || tracks.length < 5) return;

  // REVFIX v2: Upped collage resolution to 800 for crisp retina display.
  // Also uses PARALLEL image loading (4x faster than v1's sequential loop).
  const size = 800;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  // Fill with dark background
  ctx.fillStyle = "#1a1a1a";
  ctx.fillRect(0, 0, size, size);

  const artTracks = tracks.filter((t) => _resolveCoverArtSrcWithReuse(t));
  if (artTracks.length === 0) return;

  const cells = artTracks.slice(0, 4);

  try {
    if (cells.length === 1) {
      // Single image fills entire canvas (HQ, center-cropped)
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.src = _resolveCoverArtSrcWithReuse(cells[0]);
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
      });
      if (img.naturalWidth <= 1 || img.naturalHeight <= 1) return;
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      const sx = Math.floor((img.naturalWidth - side) / 2);
      const sy = Math.floor((img.naturalHeight - side) / 2);
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
    } else {
      // Vinyl disc layout for 4 images; simple grid for 2–3.
      const half = size / 2;

      if (cells.length >= 4) {
        // ── Background: 2×2 desaturated grid ──
        const bgRects = [
          [0, 0, half, half],
          [half, 0, half, half],
          [0, half, half, half],
          [half, half, half, half],
        ];

        const loadPromises = cells.map(
          (cell, i) =>
            new Promise((resolve) => {
              const img = new Image();
              img.crossOrigin = "anonymous";
              img.src = _resolveCoverArtSrcWithReuse(cell);
              img.onload = () => resolve({ img, index: i, cell });
              img.onerror = () => resolve({ img: null, index: i, cell });
            }),
        );

        const loaded = await Promise.all(loadPromises);

        // Draw desaturated bg tiles
        for (const { img, index, cell } of loaded) {
          const [dx, dy, dw, dh] = bgRects[index];
          if (img && img.naturalWidth > 1 && img.naturalHeight > 1) {
            const srcAspect = img.naturalWidth / img.naturalHeight;
            let sx, sy, sw, sh;
            if (srcAspect > 1) {
              sh = img.naturalHeight;
              sw = sh;
              sx = (img.naturalWidth - sw) / 2;
              sy = 0;
            } else {
              sw = img.naturalWidth;
              sh = sw;
              sx = 0;
              sy = (img.naturalHeight - sh) / 2;
            }
            ctx.save();
            ctx.filter = "brightness(42%) saturate(55%)";
            ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
            ctx.restore();
          } else {
            ctx.fillStyle = _getDominantColorForTrack(cell);
            ctx.fillRect(dx, dy, dw, dh);
          }
        }

        // ── Vinyl disc: circular clip of first image ──
        const discR = size * 0.29; // 58% diameter → 29% radius
        const cx = size / 2;
        const cy = size / 2;
        const discImg = loaded[0]?.img;

        // Outer ring shadow (dark border)
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, discR + 4, 0, Math.PI * 2);
        ctx.fillStyle = "#0a0a0a";
        ctx.fill();
        ctx.restore();

        // Subtle ring highlight
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, discR + 2, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255,255,255,0.07)";
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.restore();

        // Clip circle and draw disc image
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, discR, 0, Math.PI * 2);
        ctx.clip();
        if (discImg && discImg.naturalWidth > 1) {
          const side = Math.min(discImg.naturalWidth, discImg.naturalHeight);
          const sx = (discImg.naturalWidth - side) / 2;
          const sy = (discImg.naturalHeight - side) / 2;
          ctx.drawImage(
            discImg,
            sx,
            sy,
            side,
            side,
            cx - discR,
            cy - discR,
            discR * 2,
            discR * 2,
          );
        } else {
          ctx.fillStyle = _getDominantColorForTrack(cells[0]);
          ctx.fill();
        }
        ctx.restore();

        // Centre spindle hole
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, discR * 0.065, 0, Math.PI * 2);
        ctx.fillStyle = "#0a0a0a";
        ctx.fill();
        ctx.strokeStyle = "rgba(255,255,255,0.1)";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
      } else {
        // 2–3 images: simple side-by-side / left+right-stack
        const rects =
          cells.length === 3
            ? [
                [0, 0, half, size],
                [half, 0, half, half],
                [half, half, half, half],
              ]
            : [
                [0, 0, half, size],
                [half, 0, half, size],
              ];

        const loadPromises = cells.map(
          (cell, i) =>
            new Promise((resolve) => {
              const img = new Image();
              img.crossOrigin = "anonymous";
              img.src = _resolveCoverArtSrcWithReuse(cell);
              img.onload = () => resolve({ img, index: i, cell });
              img.onerror = () => resolve({ img: null, index: i, cell });
            }),
        );

        const loaded = await Promise.all(loadPromises);
        let drewAny = false;
        for (const { img, index, cell } of loaded) {
          const [dx, dy, dw, dh] = rects[index];
          if (img && img.naturalWidth > 1 && img.naturalHeight > 1) {
            const srcAspect = img.naturalWidth / img.naturalHeight;
            const dstAspect = dw / dh;
            let sx, sy, sw, sh;
            if (srcAspect > dstAspect) {
              sh = img.naturalHeight;
              sw = sh * dstAspect;
              sx = (img.naturalWidth - sw) / 2;
              sy = 0;
            } else {
              sw = img.naturalWidth;
              sh = sw / dstAspect;
              sx = 0;
              sy = (img.naturalHeight - sh) / 2;
            }
            ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
          } else {
            ctx.fillStyle = _getDominantColorForTrack(cell);
            ctx.fillRect(dx, dy, dw, dh);
          }
          drewAny = true;
        }
        if (!drewAny) return;
      }
    }

    // Save as high-quality WebP (quality 0.95 for retina-grade output)
    const dataURL = canvas.toDataURL("image/webp", 0.95);
    await _saveCollageCache(playlistId, dataURL, tracks);
  } catch (_) {
    // Collage generation failed — live rendering still works
  }
}

function _createTrackRow(track, contextQueue, sourceContext) {
  const row = document.createElement("div");
  row.className = "playlist-song-row";
  // CHANGED v1.0.9: Add data-track-id so updateActiveTrackRows() can
  // find this row and add the EQ animation when the track is playing.
  row.dataset.trackId = track.id;
  const thumbDiv = document.createElement("div");
  thumbDiv.className = "playlist-song-thumb";
  // v1.1.0 — Use TrackThumbHandler so the row ALWAYS shows this track's
  // OWN accurate thumbnail (never an album-shared URL). The handler caches
  // the resolved URL permanently in IDB so subsequent renders are O(1).
  // This fixes Bug #1: song rows showing duplicate wrong thumbnails that
  // matched the artist card instead of each track's actual cover.
  const artSrc = TrackThumbHandler.resolveSync(track);
  if (artSrc) {
    const img = document.createElement("img");
    img.alt = "";
    // Set dominant color background for instant feedback
    thumbDiv.style.backgroundColor = _getDominantColorForTrack(track);
    img.src = artSrc;
    img.style.cssText =
      "width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;border:none;outline:none;";
    img.onload = () => {
      img.style.opacity = "1";
    };
    img.onerror = () => {
      // REVFIX v1: _resolveCoverArtSrc already handles _hasCoverArt, so if it
      // returned a URL and that URL failed, retrying with the same URL is pointless.
      // Instead, try the IPC thumbnail fallback as a last resort.
      _loadThumbFallback(img, track.coverArt || "", 48);
    };
    thumbDiv.appendChild(img);
  } else if (track._hasCoverArt) {
    const img = document.createElement("img");
    img.alt = "";
    thumbDiv.style.backgroundColor = _getDominantColorForTrack(track);
    img.src = `nova-media://art/${encodeURIComponent(track.id)}`;
    img.style.cssText =
      "width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;border:none;outline:none;";
    img.onload = () => {
      img.style.opacity = "1";
    };
    img.onerror = () => {
      img.style.opacity = "0";
    };
    thumbDiv.appendChild(img);
  } else {
    thumbDiv.innerHTML = `<div class="art-placeholder art-${getArtIndex(track)}">&#127925;</div>`;
  }
  row.appendChild(thumbDiv);
  // CRITICAL FIX: Use DOM manipulation instead of innerHTML +=
  // innerHTML += destroys ALL existing DOM elements and event handlers,
  // which means img.onload never fires and thumbnails stay at opacity:0 (invisible)
  const infoDiv = document.createElement("div");
  infoDiv.className = "playlist-song-info";
  infoDiv.innerHTML = `
      <div class="playlist-song-title">${escapeHtml(track.title || "Unknown")}</div>
      <div class="playlist-song-artist">${escapeHtml(getArtistText(track))}</div>
    `;
  row.appendChild(infoDiv);
  const durDiv = document.createElement("div");
  durDiv.className = "playlist-song-duration";
  durDiv.textContent = formatTime(track.duration);
  row.appendChild(durDiv);
  const actionBtn = document.createElement("button");
  actionBtn.className = "playlist-action-icon";
  actionBtn.type = "button";
  actionBtn.setAttribute("aria-label", "Add to playlist");
  actionBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2z"/>
        <circle cx="12" cy="12" r="3"/>
      </svg>`;
  row.appendChild(actionBtn);
  row.addEventListener("click", () => {
    prefetchLyrics(track); // start lyrics race before audio init
    // If contextQueue is provided (e.g. artist/album detail), use it for the queue
    // so that songs from the same artist/album play sequentially
    if (contextQueue && contextQueue.length > 0) {
      const idx = contextQueue.findIndex((t) => t.id === track.id);
      const before = idx >= 0 ? contextQueue.slice(0, idx) : [];
      const after = idx >= 0 ? contextQueue.slice(idx + 1) : contextQueue;
      const rest = [...after, ...before];
      state.queue = [
        track,
        ...(state.shuffleEnabled ? _fastShuffle(rest) : rest),
      ];
      state.queueSource = sourceContext || null;
    } else {
      // Default: queue starts with clicked track, then continues through the
      // rest of the list in its current sort order (wrap-around).
      //
      // BUGFIX: Previously this was `[track, ...remaining]` where
      // `remaining = allTracks.filter(t => t.id !== track.id)`, which
      // always resumed from song #1 of the list. Now we slice from the
      // clicked track's position so the "Next" button advances in the
      // user's visible arrangement — same behaviour as the playlist view.
      const allTracks = state.filteredTracks.length
        ? state.filteredTracks
        : state.tracks;
      const clickedIdx = allTracks.findIndex((t) => t.id === track.id);
      if (clickedIdx >= 0) {
        const after = allTracks.slice(clickedIdx);
        const before = allTracks.slice(0, clickedIdx);
        state.queue = [...after, ...before];
      } else {
        state.queue = [track];
      }
    }
    state.queueIndex = 0;
    // Show a loading spinner on the row immediately so user knows the click registered
    const clickedRow =
      document.querySelector(
        `.playlist-song-row[data-track-id="${CSS.escape(track.id)}"]`,
      ) ||
      document.querySelector(
        `.track-row[data-track-id="${CSS.escape(track.id)}"]`,
      );
    if (clickedRow) {
      clickedRow.classList.add("track-loading");
    }
    playTrack(track).finally(() => {
      // Remove loading state from all rows once audio is ready
      document
        .querySelectorAll(".track-loading")
        .forEach((r) => r.classList.remove("track-loading"));
    });
  });
  actionBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openActionsMenu(e.currentTarget, track);
  });
  return row;
}

function renderPlaylistDetail(playlistId) {
  const playlist = state.playlists.find((p) => p.id === playlistId);
  if (!playlist) return;
  state.activePlaylistId = playlistId;

  const container = _activePanelTarget || $("track-list");
  const libraryById = new Map(state.tracks.map((track) => [track.id, track]));
  const tracks = (playlist.tracks || [])
    .map((id) => libraryById.get(id))
    .filter(Boolean);
  {
    const _a = $("track-area");
    if (_a && virtualList.scrollHandler) {
      _a.removeEventListener("scroll", virtualList.scrollHandler, {
        passive: true,
      });
      virtualList.scrollHandler = null;
    }
    if (virtualList.raf) {
      cancelAnimationFrame(virtualList.raf);
      virtualList.raf = 0;
    }
  }
  $("col-headers").style.display = "none";
  container.className = "";
  container.innerHTML = `
    <div class="playlist-detail-header">
      <button class="playlist-back-btn" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;vertical-align:-2px;"><polyline points="15 18 9 12 15 6"/></svg> Back</button>
      <div class="playlist-detail-copy">
        <div class="playlist-detail-title">${escapeHtml(playlist.name)}</div>
        <div class="playlist-detail-meta">${tracks.length} song${tracks.length === 1 ? "" : "s"}</div>
      </div>
      <div class="playlist-detail-actions">
        <button class="playlist-action-btn" type="button" data-action="export"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;vertical-align:-2px;"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg> Share</button>
        <button class="playlist-action-btn" type="button" data-action="sequential"><svg viewBox="0 0 24 24" fill="currentColor" style="width:13px;height:13px;vertical-align:-2px;"><path d="M6 4l12 8-12 8V4z"/></svg> Play</button>
        <button class="playlist-action-btn" type="button" data-action="shuffle"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;vertical-align:-2px;"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="4" y1="4" x2="21" y2="21"/></svg> Shuffle</button>
      </div>
    </div>
    <div class="playlist-detail-list"></div>
  `;

  // Detail views should start from the top
  const _aScroll = $("track-area");
  if (_aScroll) _aScroll.scrollTop = 0;

  container
    .querySelector(".playlist-back-btn")
    .addEventListener("click", () =>
      _reRenderPanel("playlists", renderPlaylists),
    );
  container
    .querySelector('[data-action="sequential"]')
    .addEventListener("click", () =>
      playPlaylistTracks(tracks, false, {
        type: "playlist",
        name: playlist.name,
      }),
    );
  container
    .querySelector('[data-action="shuffle"]')
    .addEventListener("click", () =>
      playPlaylistTracks(tracks, true, {
        type: "playlist",
        name: playlist.name,
      }),
    );
  container
    .querySelector('[data-action="export"]')
    ?.addEventListener("click", () => exportPlaylistById(playlistId));

  const list = container.querySelector(".playlist-detail-list");
  if (tracks.length === 0) {
    list.innerHTML =
      '<div class="playlist-empty-state">No songs in this playlist yet.</div>';
  }

  tracks.forEach((track, idx) => {
    const row = document.createElement("div");
    row.className = "playlist-song-row";
    row.dataset.trackId = track.id;
    const thumbDiv = document.createElement("div");
    thumbDiv.className = "playlist-song-thumb";
    // v1.1.0 — Use TrackThumbHandler for per-track accuracy + permanent cache.
    // Fixes Bug #1: song rows in playlist view also showed album-shared
    // thumbnails (via _resolveCoverArtSrcWithReuse in collage paths).
    const artSrc = TrackThumbHandler.resolveSync(track);
    if (artSrc) {
      const img = document.createElement("img");
      img.alt = "";
      thumbDiv.style.backgroundColor = _getDominantColorForTrack(track);
      img.src = artSrc;
      img.style.cssText =
        "width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;";
      img.onload = () => {
        img.style.opacity = "1";
      };
      img.onerror = () => {
        img.style.display = "none";
      };
      thumbDiv.appendChild(img);
    } else if (track._hasCoverArt) {
      const img = document.createElement("img");
      img.alt = "";
      thumbDiv.style.backgroundColor = _getDominantColorForTrack(track);
      img.src = `nova-media://art/${encodeURIComponent(track.id)}`;
      img.style.cssText =
        "width:100%;height:100%;object-fit:cover;display:block;opacity:0;transition:opacity 0.3s ease;";
      img.onload = () => {
        img.style.opacity = "1";
      };
      img.onerror = () => {
        img.style.display = "none";
      };
      thumbDiv.appendChild(img);
    } else {
      thumbDiv.innerHTML = `<div class="art-placeholder art-${getArtIndex(track)}">&#127925;</div>`;
    }
    row.appendChild(thumbDiv);
    // CRITICAL FIX: Use DOM manipulation instead of innerHTML +=
    // innerHTML += destroys ALL existing DOM elements and event handlers
    const infoDiv2 = document.createElement("div");
    infoDiv2.className = "playlist-song-info";
    infoDiv2.innerHTML = `
        <div class="playlist-song-title">${escapeHtml(track.title || "Unknown")}</div>
        <div class="playlist-song-artist">${escapeHtml(getArtistText(track))}</div>
      `;
    row.appendChild(infoDiv2);
    const durDiv2 = document.createElement("div");
    durDiv2.className = "playlist-song-duration";
    durDiv2.textContent = formatTime(track.duration);
    row.appendChild(durDiv2);
    const dotsBtn = document.createElement("button");
    dotsBtn.className = "playlist-dots-btn";
    dotsBtn.type = "button";
    dotsBtn.setAttribute("aria-label", "More options");
    dotsBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>`;
    row.appendChild(dotsBtn);
    row.addEventListener("click", () => {
      prefetchLyrics(track); // start lyrics race before audio init
      state.queueSource = { type: "playlist", name: playlist.name };
      // BUGFIX: Previously the queue was built as `[track, ...remaining]`
      // where `remaining = tracks.filter(t => t.id !== track.id)`. This put
      // the clicked song first but then resumed from song #1 of the
      // playlist — so clicking song #5 would play #5, then #1, #2, #3, #4,
      // #6, #7... instead of #5, #6, #7, #8, #9, #10, #1, #2, #3, #4.
      //
      // The fix mirrors what the "Repeat all" toggle does (see _wireNowPlaying):
      // slice from the clicked track's index to the end, then append the
      // tracks that came before it (wrap-around). This way the "Next" button
      // always advances through the playlist in its original arrangement.
      const clickedIdx = tracks.findIndex((t) => t.id === track.id);
      if (clickedIdx >= 0) {
        const rest = [
          ...tracks.slice(clickedIdx + 1),
          ...tracks.slice(0, clickedIdx),
        ];
        state.queue = [
          track,
          ...(state.shuffleEnabled ? _fastShuffle(rest) : rest),
        ];
      } else {
        // Fallback (shouldn't happen) — old behaviour
        state.queue = [track, ...tracks.filter((t) => t.id !== track.id)];
      }
      state.queueIndex = 0;
      playTrack(track);
    });
    row._menuOpts = {
      removeLabel: "Remove from Playlist",
      onRemove: async () => {
        const result = await window.novaAPI.invoke(
          "playlist:remove-track",
          playlist.id,
          track.id,
        );
        if (result.success) {
          const playlistIdx = state.playlists.findIndex(
            (p) => p.id === playlist.id,
          );
          if (playlistIdx >= 0) state.playlists[playlistIdx] = result.playlist;
          _invalidateCollageCache(playlist.id);
          _syncHeartButton();
          _activePanelTarget = _getPanel("playlists");
          renderPlaylistDetail(playlist.id);
          _activePanelTarget = null;
        }
      },
    };
    dotsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openActionsMenu(dotsBtn, track, row._menuOpts);
    });
    list.appendChild(row);
  });
  _applyPlayingStateToDetailRows(list);
}

function playPlaylistTracks(tracks, shuffle, sourceContext) {
  if (!tracks.length) return;
  state.shuffleEnabled = shuffle;
  state.queue = shuffle
    ? [...tracks].sort(() => Math.random() - 0.5)
    : [...tracks];
  state.queueIndex = 0;
  state.queueSource = sourceContext || null;
  $("shuffle-btn").classList.toggle("active", shuffle);
  state._playingFromPlaylistCard = true;
  playTrack(state.queue[0]);
}

// ─── Track Rendering ─────────────────────────────────────────────
// Utility: Determine art placeholder index based on track title hash
function getArtIndex(track) {
  if (!track || !track.title) return 0;
  const str = track.title;
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0; // Convert to 32bit integer
  }
  return Math.abs(hash) % 5; // match CSS art‑gradient classes (0‑4)
}

// Slots are keyed by track id — a duplicate id in the list leaves an empty
// gap at its first index. Returns the same array when already unique.
function _uniqueById(list) {
  const seen = new Set();
  let dup = false;
  for (let i = 0; i < list.length; i++) {
    const id = list[i] && list[i].id;
    if (seen.has(id)) {
      dup = true;
      break;
    }
    seen.add(id);
  }
  if (!dup) return list;
  seen.clear();
  return list.filter((t) => {
    if (!t || seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  });
}

// Drop incoming tracks already in state.tracks (and dupes within the batch).
function _dropKnownTracks(incoming) {
  const known = new Set(state.tracks.map((t) => t.id));
  return incoming.filter((t) => {
    if (!t || known.has(t.id)) return false;
    known.add(t.id);
    return true;
  });
}

function renderTracks(list, mode = "library") {
  const container = $("track-list");
  const headers = $("col-headers");
  if (headers) headers.style.display = _colHeadersAllowed() ? "" : "none";
  container.className = "virtual-track-list";
  container.innerHTML = "";
  virtualList.items = _uniqueById(Array.isArray(list) ? list : []);
  virtualList.mode = mode;
  virtualList._sig = _listSig(list);
  if (virtualList.raf) {
    cancelAnimationFrame(virtualList.raf);
    virtualList.raf = 0;
  }

  // ── Reset slot recycling state for new view ──
  // Old slots are destroyed by innerHTML reset below, so clear all references.
  virtualList.activeSlots.clear();
  virtualList.freeSlots.length = 0;
  virtualList.slotPool.length = 0;
  virtualList.poolSize = 0;
  virtualList.lastStart = -1;
  virtualList.lastEnd = -1;
  virtualList._lastActiveTrackId = null;

  if (virtualList.items.length === 0) {
    container.className = "";
    container.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:center;height:100%;padding:40px 12px;text-align:center;color:var(--text-muted);font-size:14px;">No tracks yet. Click "Add folder" in the sidebar to scan for music.</div>';
    $("content-subtitle").textContent = "0 tracks";
    return;
  }

  // Queue mode: add extra bottom padding so the last song isn't clamped
  const queuePadding = mode === "queue" ? 80 : 0;
  const totalHeight =
    virtualList.items.length * VIRTUAL_ROW_HEIGHT + queuePadding;
  container.innerHTML = `
    <div class="virtual-track-spacer" style="height:${totalHeight}px;">
      <div class="virtual-track-window" id="virtual-track-window" style="height:${totalHeight}px;"></div>
    </div>
  `;
  virtualList.lastStart = -1;
  virtualList.lastEnd = -1;

  // Pre-allocate DOM slot pool to avoid GC during scroll
  _ensureSlotPool();

  // Wire event delegation — ONE click/dragstart/dragover/drop listener
  // on the window element, never per-row listeners (no accumulation).
  _wireVirtualDelegation();

  const area = $("track-area");
  // Remove old listener if any
  if (virtualList.scrollHandler) {
    area.removeEventListener("scroll", virtualList.scrollHandler, {
      passive: true,
    });
  }
  area.onscroll = null;
  virtualList.scrollHandler = scheduleVirtualRender;
  area.addEventListener("scroll", virtualList.scrollHandler, { passive: true });
  if (area.scrollTop) area.scrollTop = 0;
  renderVirtualRows();

  $("content-subtitle").textContent =
    `${virtualList.items.length} track${virtualList.items.length !== 1 ? "s" : ""} \u2022 ${calcTotalDuration(virtualList.items)}`;
}

// ── Live list sync ─────────────────────────────────────────────────────────
// Queue / library views are a function of state: when the source list changes
// (queue edits, downloads, scans) the visible rows update in place — scroll kept.
function _listSig(list) {
  if (!Array.isArray(list)) return "";
  let h = list.length;
  for (let i = 0; i < list.length; i++) {
    const id = list[i] && list[i].id;
    if (id)
      h =
        (Math.imul(h, 31) +
          id.length +
          id.charCodeAt(0) +
          id.charCodeAt(id.length >> 1) +
          id.charCodeAt(id.length - 1)) |
        0;
  }
  return `${h}:${list.length}`;
}

function _refreshListInPlace(list, mode) {
  const win = $("virtual-track-window");
  const spacer = win && win.parentElement;
  if (!win || !spacer || !list.length || !virtualList.items.length)
    return renderTracks(list, mode); // empty ↔ filled transitions
  const prev = new Set(virtualList.items.map((t) => t.id));
  virtualList.items = _uniqueById(list);
  virtualList._sig = _listSig(list);
  const h =
    virtualList.items.length * VIRTUAL_ROW_HEIGHT + (mode === "queue" ? 80 : 0);
  spacer.style.height = h + "px";
  win.style.height = h + "px";
  virtualList.lastStart = -1;
  virtualList.lastEnd = -1;
  renderVirtualRows();
  for (const [id, slot] of virtualList.activeSlots) {
    if (mode === "queue") {
      const b = slot.querySelector(".queue-num-badge");
      if (b) b.textContent = parseInt(slot.dataset.idx, 10) + 1;
    }
    if (!prev.has(id)) {
      slot.classList.add("row-enter");
      slot.addEventListener(
        "animationend",
        () => slot.classList.remove("row-enter"),
        { once: true },
      );
    }
  }
  $("content-subtitle").textContent =
    `${virtualList.items.length} track${virtualList.items.length !== 1 ? "s" : ""} \u2022 ${calcTotalDuration(virtualList.items)}`;
}

setInterval(() => {
  if (document.hidden) return;
  const sec = state.activeNavSection;
  const list =
    sec === "queue"
      ? state.queue
      : sec === "library"
        ? state.filteredTracks
        : null;
  if (!list || virtualList.mode !== sec || _queueDragSrcIdx >= 0) return;
  if (_listSig(list) !== virtualList._sig) _refreshListInPlace(list, sec);
}, 400);

// Pre-allocate a fixed pool of row <div> elements.
// Each slot uses position:absolute + transform:translateY so it can be
// recycled independently. translateY triggers only compositing (no layout).
function _ensureSlotPool() {
  const area = $("track-area");
  const visibleCount = area
    ? Math.ceil((area.clientHeight || 800) / VIRTUAL_ROW_HEIGHT) +
      VIRTUAL_ROW_BUFFER * 2
    : 30;
  // CHANGED v2.7: Was `visibleCount + 16` — too tight for the new
  // 15-row buffer (visibleCount already includes buffer*2, but we
  // want headroom for the velocity-gated 3x expansion without
  // allocating new DOM mid-scroll). 32 extra = ~1.5 screens of slack.
  const needed = Math.max(60, visibleCount + 32);
  const pool = virtualList.slotPool;
  const freeSlots = virtualList.freeSlots;
  while (pool.length < needed) {
    const row = document.createElement("div");
    row.className = "track-row";
    row.style.position = "absolute";
    row.style.left = "0";
    row.style.right = "0";
    row.style.height = VIRTUAL_ROW_HEIGHT + "px";
    row.style.transform = "translateY(0)";
    row.style.display = "none";
    row._trackId = null;
    pool.push(row);
    freeSlots.push(row);
  }
  virtualList.poolSize = Math.max(virtualList.poolSize, needed);
}

let _scrollEndTimer = 0;
function scheduleVirtualRender() {
  // ── Velocity-gated overscan ──
  const now = performance.now();
  const area = $("track-area");
  if (area) {
    const currentScrollTop = area.scrollTop;
    const dt = (now - _lastScrollTime) / 1000;
    if (dt > 0 && _lastScrollTime > 0) {
      const delta = Math.abs(currentScrollTop - _lastScrollTop);
      _scrollVelocity = delta / dt;
      if (_scrollVelocity > VELOCITY_THRESHOLD) {
        // CHANGED v2.7: Was 2x — bumped to 3x for fast scroll on HDD.
        // 15 × 3 = 45 rows of overscan = ~2600px above + below.
        // This is a lot of DOM but each row is just a <div> with innerHTML —
        // the bitmap canvas is only drawn if the bitmap exists.
        VIRTUAL_ROW_BUFFER = VIRTUAL_ROW_BUFFER_BASE * 2;
      }
    }
    _lastScrollTop = currentScrollTop;
    _lastScrollTime = now;
  }

  if (area && !area.classList.contains("is-scrolling")) {
    const _w = $("virtual-track-window");
    if (!_w || !_w.classList.contains("drag-selecting"))
      area.classList.add("is-scrolling");
  }
  clearTimeout(_scrollEndTimer);
  _scrollEndTimer = setTimeout(() => {
    const a = $("track-area");
    if (a) a.classList.remove("is-scrolling");
  }, 120);

  clearTimeout(_velocityIdleTimer);
  _velocityIdleTimer = setTimeout(() => {
    if (VIRTUAL_ROW_BUFFER !== VIRTUAL_ROW_BUFFER_BASE) {
      VIRTUAL_ROW_BUFFER = VIRTUAL_ROW_BUFFER_BASE;
      _ensureSlotPool();
      renderVirtualRows();
    }
    _scrollVelocity = 0;
    // Fill in thumbnails that were deferred during the fast scroll.
    for (const [trackId, slot] of virtualList.activeSlots) {
      if (!slot._thumbDeferred) continue;
      const i = parseInt(slot.dataset.idx, 10);
      const t = virtualList.items[i];
      if (t && t.id === trackId) _populateSlot(slot, t, i);
    }
  }, 150);

  if (virtualList.raf) return;
  virtualList.raf = requestAnimationFrame(() => {
    virtualList.raf = 0;
    if (VIRTUAL_ROW_BUFFER !== VIRTUAL_ROW_BUFFER_BASE) _ensureSlotPool();
    renderVirtualRows();
  });
}

function renderVirtualRows() {
  const area = $("track-area");
  const windowEl = $("virtual-track-window");
  if (!area || !windowEl || virtualList.items.length === 0) return;

  const scrollTop = area.scrollTop;
  const start = Math.max(
    0,
    Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_ROW_BUFFER,
  );
  const visibleCount =
    Math.ceil(area.clientHeight / VIRTUAL_ROW_HEIGHT) + VIRTUAL_ROW_BUFFER * 2;
  const end = Math.min(virtualList.items.length, start + visibleCount);

  if (start === virtualList.lastStart && end === virtualList.lastEnd) return;
  virtualList.lastStart = start;
  virtualList.lastEnd = end;

  // ── Handle active track change ──
  const activeTrackId = state.currentTrack ? state.currentTrack.id : null;
  const activeChanged = virtualList._lastActiveTrackId !== activeTrackId;
  if (activeChanged) virtualList._lastActiveTrackId = activeTrackId;

  const activeSlots = virtualList.activeSlots; // trackId → slot
  const freeSlots = virtualList.freeSlots;
  const newVisibleIds = new Set();

  // Collect IDs of tracks that should be visible
  for (let i = start; i < end; i++) {
    const track = virtualList.items[i];
    if (track) newVisibleIds.add(track.id);
  }

  // ── Release slots for tracks leaving the viewport ──
  for (const [trackId, slot] of activeSlots) {
    if (!newVisibleIds.has(trackId)) {
      slot.style.display = "none";
      slot._trackId = null;
      activeSlots.delete(trackId);
      freeSlots.push(slot);
    }
  }

  // ── Ensure enough free slots for new rows ──
  const neededNew = end - start - activeSlots.size;
  if (neededNew > freeSlots.length) {
    const deficit = neededNew - freeSlots.length;
    for (let n = 0; n < deficit; n++) {
      const row = document.createElement("div");
      row.className = "track-row";
      row.style.position = "absolute";
      row.style.left = "0";
      row.style.right = "0";
      row.style.height = VIRTUAL_ROW_HEIGHT + "px";
      row.style.transform = "translateY(0)";
      row.style.display = "none";
      row._trackId = null;
      virtualList.slotPool.push(row);
      freeSlots.push(row);
    }
  }

  // ── Assign slots to newly visible tracks (slot recycling) ──
  // Only 1-2 rows typically enter the viewport per scroll frame,
  // so only 1-2 innerHTML writes instead of 20+.
  for (let i = start; i < end; i++) {
    const track = virtualList.items[i];
    if (!track) continue;
    const trackId = track.id;

    if (activeSlots.has(trackId)) {
      // Slot already exists for this track.
      // ALWAYS keep its transform position and dataset index synced to its current index i!
      // When songs are prepended or re-sorted, existing active slots shift their index.
      // If translateY isn't updated, rows remain stuck at their old offset, creating huge uneven gaps.
      const slot = activeSlots.get(trackId);
      const targetTransform = _rowY(i);
      if (slot.style.transform !== targetTransform) {
        slot.style.transform = targetTransform;
      }
      slot.dataset.idx = i;
      if (virtualList.mode === "queue") slot.dataset.queueIdx = i;

      // If active state changed, repopulate only this row.
      if (activeChanged) {
        const isActive = activeTrackId === trackId;
        const wasActive = slot.classList.contains("active");
        if (isActive !== wasActive) {
          _populateSlot(slot, track, i);
          slot._trackId = trackId;
        }
      }
      continue;
    }

    // Need a new slot — take from free pool
    let slot = freeSlots.pop();
    if (!slot) {
      // Should not happen after neededNew block above, but guard anyway
      slot = document.createElement("div");
      slot.className = "track-row";
      slot.style.position = "absolute";
      slot.style.left = "0";
      slot.style.right = "0";
      slot.style.height = VIRTUAL_ROW_HEIGHT + "px";
      slot._trackId = null;
      virtualList.slotPool.push(slot);
    }

    _populateSlot(slot, track, i);
    slot._trackId = trackId;
    if (_qd && _qd.live) {
      slot.style.transition = "none";
      requestAnimationFrame(() =>
        requestAnimationFrame(() => (slot.style.transition = "")),
      );
    }
    slot.style.transform = _rowY(i);
    if (_qd && _qd.live && i === _qd.src) slot.classList.add("qd-src");
    slot.style.display = "";

    // Append to windowEl if not already a child
    if (slot.parentElement !== windowEl) {
      windowEl.appendChild(slot);
    }

    activeSlots.set(trackId, slot);
  }

  // Each slot positioned via transform:translateY — compositing-only, no layout.
}

// Populate a pre-allocated slot element in-place with track data.
// Pure innerHTML write — NO addEventListener calls.
// All events are handled via delegation from the virtual-track-window.
// Uses Bitmap Thumbnail Atlas: drawImage from ImageBitmap is ~5× faster
// than decoding a full-res src per row.
// Clear library selection whenever the view mode changes (e.g. switching to queue)
let _lastVirtualListMode = null;
function _checkClearSelectionOnModeChange() {
  if (virtualList.mode !== _lastVirtualListMode) {
    _lastVirtualListMode = virtualList.mode;
    if (_libSelection.size > 0) _libSelectionClear();
  }
}

function _populateSlot(row, track, idx) {
  const isActive = state.currentTrack && state.currentTrack.id === track.id;
  const artIdx = getArtIndex(track);
  const isQueue = virtualList.mode === "queue";

  // CHANGED v1.0.11: Add 'is-playing' class when the track is active AND
  // actually playing. This gates the eq-bar CSS animation (set in v1.0.9).
  // Without this, the eq-icon HTML is inserted but the bars stay frozen
  // because .track-row.is-playing .eq-bar { animation-play-state: running }
  // never applies. Also need this for recycled rows — when a row scrolls
  // out and back in, _populateSlot rebuilds it, so the is-playing class
  // must be re-added here, not just in _updatePlayPauseIcon.
  const isPlaying = isActive && state.isPlaying;
  const isLibSelected = !isQueue && _libSelection.has(track.id);
  row.className =
    "track-row" +
    (isActive ? " active" : "") +
    (isPlaying ? " is-playing" : "") +
    (isQueue ? " queue-row" : "") +
    (isLibSelected ? " lib-selected" : "");
  row.dataset.trackId = track.id;
  row.dataset.idx = idx;
  if (isQueue) row.dataset.queueIdx = idx;
  else delete row.dataset.queueIdx;

  // Drag attribute for queue rows (delegated drag handlers read dataset)
  row.draggable = false; // queue reorder uses the custom pointer drag

  const thumbInner = isQueue
    ? `<div class="queue-num-badge">${idx + 1}</div>`
    : "";

  // ── Bitmap thumbnail atlas: use canvas + drawImage from ImageBitmap ──
  // If the track has a pre-built thumbnail in the atlas, render a <canvas>
  // and draw the 40×40 bitmap directly — ~5× faster than full-res <img>.
  // Fall back to <img> tag if the atlas entry isn't ready yet.
  //
  // v1.1.1 BUGFIX (Bug A — new songs show blank thumbnails on HDD):
  //   For tracks WITHOUT a pre-built bitmap, we used to render only a
  //   blank <canvas> + fire-and-forget `_ensureThumbInAtlas`. On HDD the
  //   bitmap build can take 10-30+ seconds (especially for new songs
  //   whose on-disk thumb hasn't been generated yet → protocol handler
  //   has to fetch + Sharp-process on demand). During that window the
  //   row showed a blank gray square.
  //   Fix: render a hidden <img> ALONGSIDE the canvas. The <img> loads
  //   the same URL but uses the browser's native image cache + decoder,
  //   which is faster than our canvas pipeline for first paint. When
  //   the <img> loads, fade it in. When the bitmap is ready, the canvas
  //   takes over (and the <img> is hidden). This guarantees the user
  //   sees SOMETHING within ~50ms of the row scrolling into view.
  let artHtml;
  const bitmap = thumbnailAtlas.get(track.id);
  const _deferThumb = !bitmap && _scrollVelocity > VELOCITY_THRESHOLD;
  row._thumbDeferred = _deferThumb;
  if (_deferThumb) {
    // Fast scroll: skip image loads / bitmap builds; filled in when idle.
    artHtml = `<div class="art-placeholder art-${artIdx}">${isActive ? "" : "🎵"}</div>`;
  } else if (bitmap) {
    // Canvas size matches CSS size (42×42 track-thumb) × DPR for crispness.
    // The bitmap is already THUMBNAIL_SIZE×THUMBNAIL_SIZE pixels.
    const canvasW = THUMB_DPR * 42;
    const canvasH = THUMB_DPR * 42;
    artHtml =
      `<canvas class="track-thumb-canvas" width="${canvasW}" height="${canvasH}" ` +
      `style="width:42px;height:42px;border-radius:4px;display:block;" ` +
      `data-bitmap-id="${track.id}"></canvas>` +
      `<div class="art-placeholder art-${artIdx}" style="display:none">${isActive ? "" : "🎵"}</div>`;
  } else if (track._thumb || track.coverArt || track._hasCoverArt) {
    // v1.1.1 — Resolve via TrackThumbHandler (per-track, never album-shared)
    // and render BOTH a canvas (for future bitmap draw) AND a hidden <img>
    // that fades in immediately on load. This eliminates the blank-square
    // window for new songs whose bitmap hasn't been built yet.
    const fallbackSrc = TrackThumbHandler.resolveSync(track);
    const canvasW = THUMB_DPR * 42;
    const canvasH = THUMB_DPR * 42;
    const imgHtml = fallbackSrc
      ? `<img class="track-thumb-fallback-img" alt="" ` +
        `src="${fallbackSrc}" ` +
        `style="position:absolute;inset:0;width:42px;height:42px;object-fit:cover;border-radius:4px;` +
        `opacity:0;transition:opacity 0.25s ease;" ` +
        `data-track-id="${track.id}">`
      : "";
    artHtml =
      `<canvas class="track-thumb-canvas" width="${canvasW}" height="${canvasH}" ` +
      `style="width:42px;height:42px;border-radius:4px;display:block;background:rgba(255,255,255,0.04);" ` +
      `data-bitmap-id="${track.id}"></canvas>` +
      imgHtml +
      `<div class="art-placeholder art-${artIdx}" style="display:none">${isActive ? "" : "🎵"}</div>`;
    // Fire-and-forget: build the bitmap async and draw it to this canvas
    _ensureThumbInAtlas(track);
    // v1.1.1 — Wire up the fallback <img> fade-in. When the <img> loads,
    // fade it in so the user sees SOMETHING while the bitmap builds.
    // When the bitmap is later drawn to the canvas (in _ensureThumbInAtlas),
    // the <img> will be hidden by the canvas drawing over it.
    if (fallbackSrc) {
      // Use requestAnimationFrame so the <img> is in the DOM before we
      // attach the onload handler (otherwise the load event can fire
      // before we register the listener on slow connections).
      requestAnimationFrame(() => {
        const img = row.querySelector(".track-thumb-fallback-img");
        if (!img) return;
        // If already cached by the browser, onload fires immediately
        if (img.complete && img.naturalWidth > 1) {
          img.style.opacity = "1";
          return;
        }
        img.addEventListener(
          "load",
          () => {
            // Only fade in if the bitmap hasn't been drawn yet. The bitmap
            // draw sets `data-bitmap-ready="true"` on the canvas.
            const canvas = row.querySelector(".track-thumb-canvas");
            if (canvas && canvas.dataset.bitmapReady === "true") {
              // Bitmap already drawn — hide the <img>
              img.style.opacity = "0";
            } else {
              img.style.opacity = "1";
            }
          },
          { once: true },
        );
        img.addEventListener(
          "error",
          () => {
            img.style.display = "none";
            const placeholder = row.querySelector(".art-placeholder");
            if (placeholder) placeholder.style.display = "";
            const canvas = row.querySelector(".track-thumb-canvas");
            if (canvas) canvas.style.display = "none";
          },
          { once: true },
        );
      });
    }
  } else {
    artHtml = `<div class="art-placeholder art-${artIdx}">${isActive ? "" : "🎵"}</div>`;
    _ensureThumbInAtlas(track);
  }

  const eqHtml = isActive
    ? '<div class="eq-icon"><div class="eq-bar"></div><div class="eq-bar"></div><div class="eq-bar"></div></div>'
    : "";

  const menuSvg =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></svg>';
  const menuClass = isQueue ? "track-menu queue-drag-handle" : "track-menu";

  const rawTitle = track.title || "Unknown";
  // Strip leading "14. " / "01 " / "02." style track number prefixes in library view
  // (album detail view intentionally keeps them for sequentiality)
  const displayTitle =
    virtualList.mode === "library" || virtualList.mode === "queue"
      ? rawTitle
          .replace(/^(?:\d{1,3}[._-]\s*|\d{1,3}\s+-\s+|0\d\s+)/, "")
          .trim() || rawTitle
      : rawTitle;
  if (!row._isInitialized) {
    row.innerHTML =
      `<div class="track-thumb"></div>` +
      `<div class="track-info"><div class="track-name"></div></div>` +
      `<div class="track-cell hide-md-artist js-artist"></div>` +
      `<div class="track-cell muted hide-sm js-year"></div>` +
      `<div class="track-cell hide-md js-album"></div>` +
      `<div class="track-cell js-duration" style="padding-left:20px"></div>` +
      `<div class="track-menu"></div>`;
    row._thumbNode = row.querySelector(".track-thumb");
    row._nameNode = row.querySelector(".track-name");
    row._artistNode = row.querySelector(".js-artist");
    row._yearNode = row.querySelector(".js-year");
    row._albumNode = row.querySelector(".js-album");
    row._durationNode = row.querySelector(".js-duration");
    row._menuNode = row.querySelector(".track-menu");
    row._isInitialized = true;
  }

  const _set = (node, v) => {
    if (node.textContent !== v) node.textContent = v;
  };
  _set(row._nameNode, displayTitle);
  _set(row._artistNode, getArtistText(track));
  _set(row._yearNode, String(track.year || ""));
  _set(row._albumNode, track.album || "Unknown Album");
  _set(row._durationNode, formatTime(track.duration));
  // Fast path: same thumb layout → keep the canvas, just redraw the bitmap.
  let _fastDrawn = false;
  if (
    bitmap &&
    !isQueue &&
    row._thumbMode === "bitmap" &&
    row._thumbActive === isActive &&
    row._thumbCanvas &&
    row._thumbCanvas.isConnected
  ) {
    const cv = row._thumbCanvas;
    cv.dataset.bitmapId = track.id;
    const cx = cv.getContext("2d");
    cx.clearRect(0, 0, cv.width, cv.height);
    cx.drawImage(bitmap, 0, 0, THUMB_DPR * 42, THUMB_DPR * 42);
    _fastDrawn = true;
  } else {
    row._thumbNode.innerHTML = `${thumbInner}${artHtml}${eqHtml}`;
    row._thumbMode = bitmap && !_deferThumb ? "bitmap" : "other";
    row._thumbActive = isActive;
    row._thumbCanvas = null;
  }
  if (row._menuClass !== menuClass) {
    row._menuNode.className = menuClass;
    row._menuNode.innerHTML = menuSvg;
    row._menuClass = menuClass;
  }

  // ── Draw bitmap to canvas if atlas entry exists ──
  if (bitmap && !_fastDrawn) {
    const canvas = row.querySelector(".track-thumb-canvas");
    if (canvas) {
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0, THUMB_DPR * 42, THUMB_DPR * 42);
      row._thumbCanvas = canvas;
    }
  }

  // No addEventListener here — all events are delegated.
}

// ─── Inject multi-select CSS (once) ──────────────────────────────────
(function _injectMultiSelectCSS() {
  if (document.getElementById("nova-multiselect-css")) return;
  const style = document.createElement("style");
  style.id = "nova-multiselect-css";
  style.textContent = `
    /* ── Selected row highlight (no checkbox — pure drag-lasso selection) ── */
    .track-row.lib-selected {
      background: rgba(var(--green-rgb, 29,185,84), 0.12) !important;
      border-left: 3px solid var(--green, #1db954);
    }
    .track-row.lib-selected:hover {
      background: rgba(var(--green-rgb, 29,185,84), 0.18) !important;
    }
    /* Prevent text selection cursor while drag-selecting */
    #virtual-track-window.drag-selecting,
    #virtual-track-window.drag-selecting * {
      user-select: none !important;
      -webkit-user-select: none !important;
    }

    /* ── Selection action bar ── */
    .lib-selection-bar {
      position: fixed;
      bottom: 90px;
      left: 50%;
      transform: translateX(-50%);
      display: flex;
      align-items: center;
      gap: 8px;
      background: var(--surface-2, #282828);
      border: 1px solid rgba(255,255,255,0.12);
      border-radius: 32px;
      padding: 8px 12px 8px 16px;
      box-shadow: 0 8px 32px rgba(0,0,0,0.6);
      z-index: 9000;
      white-space: nowrap;
      animation: lib-bar-in 0.2s ease;
    }
    @keyframes lib-bar-in {
      from { opacity: 0; transform: translateX(-50%) translateY(12px); }
      to   { opacity: 1; transform: translateX(-50%) translateY(0); }
    }
    .lib-sel-count {
      font-size: 13px;
      font-weight: 600;
      color: var(--text-primary, #fff);
      margin-right: 4px;
    }
    .lib-sel-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .lib-sel-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      border: none;
      border-radius: 20px;
      padding: 6px 14px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.15s;
      background: rgba(255,255,255,0.08);
      color: var(--text-primary, #fff);
    }
    .lib-sel-btn svg { width: 14px; height: 14px; flex-shrink: 0; }
    .lib-sel-btn:hover { background: rgba(255,255,255,0.14); }
    .lib-sel-share {
      background: var(--green, #1db954);
      color: #000;
      font-weight: 600;
    }
    .lib-sel-share:hover { background: #1ed760; }
    .lib-sel-delete { color: #ff5c5c; }
    .lib-sel-delete:hover { background: rgba(255,92,92,0.15); }
    .lib-sel-clear {
      padding: 6px;
      border-radius: 50%;
      background: rgba(255,255,255,0.06);
    }
    .lib-sel-clear:hover { background: rgba(255,255,255,0.14); }
  `;
  document.head.appendChild(style);
})();

// ─── Virtual List Event Delegation ──────────────────────────────────
// ONE listener per event type on the virtual-track-window container.
// Reads dataset.trackId from the clicked row, looks up the track from
// virtualList.items — zero per-row listener accumulation.
let _delegationWired = false;

// ─── Library Multi-Select — drag-to-select (File Explorer list-view style) ──
// No checkboxes. User clicks+drags across rows to highlight them.
// Right-click = single-track actions menu (existing). Plain click = play.
const _libSelection = new Set(); // Set of selected trackIds

function _libSelectionClear() {
  _libSelection.clear();
  _updateSelectionBar();
  _refreshSelectionClasses();
}

function _libSelectionSelectAll() {
  (virtualList.items || []).forEach((t) => _libSelection.add(t.id));
  _updateSelectionBar();
  _refreshSelectionClasses();
}

// Apply/remove .lib-selected class to all visible rows in the virtual window
function _refreshSelectionClasses() {
  const win = document.getElementById("virtual-track-window");
  if (!win) return;
  win.querySelectorAll(".track-row[data-track-id]").forEach((row) => {
    if (_libSelection.has(row.dataset.trackId)) {
      row.classList.add("lib-selected");
    } else {
      row.classList.remove("lib-selected");
    }
  });
}

// Show/hide the floating selection action bar
function _updateSelectionBar() {
  const count = _libSelection.size;
  let bar = document.getElementById("lib-selection-bar");
  if (count === 0) {
    if (bar) bar.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "lib-selection-bar";
    bar.className = "lib-selection-bar";
    bar.innerHTML = `
      <span class="lib-sel-count"></span>
      <div class="lib-sel-actions">
        <button class="lib-sel-btn lib-sel-share" title="Share via LANBeam">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>
          Share via LANBeam
        </button>
        <button class="lib-sel-btn lib-sel-delete" title="Delete selected">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          Delete
        </button>
        <button class="lib-sel-btn lib-sel-clear" title="Clear selection">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
    `;
    bar.querySelector(".lib-sel-share").addEventListener("click", (e) => {
      e.stopPropagation();
      _batchShareLanbeam([..._libSelection]);
    });
    bar.querySelector(".lib-sel-delete").addEventListener("click", (e) => {
      e.stopPropagation();
      _batchDeleteTracks([..._libSelection]);
    });
    bar.querySelector(".lib-sel-clear").addEventListener("click", (e) => {
      e.stopPropagation();
      _libSelectionClear();
    });
    const panel =
      document.getElementById("library-panel") ||
      document.getElementById("content-area") ||
      document.getElementById("main-content") ||
      document.body;
    panel.appendChild(bar);
  }
  bar.querySelector(".lib-sel-count").textContent =
    count === 1 ? "1 track selected" : `${count} tracks selected`;
}

// ─── Batch LANBeam share: resolve exe once, then send files one by one ───
async function _batchShareLanbeam(trackIds) {
  if (!trackIds || trackIds.length === 0) return;
  const inv = (ch, ...a) => window.novaAPI.invoke(ch, ...a);
  let exe = state.settings.lanbeamPath;
  if (exe) {
    const check = await inv("share:find-lanbeam");
    if (!check?.success || check.path !== exe) {
      exe = check?.success ? check.path : null;
      if (exe) {
        state.settings.lanbeamPath = exe;
        await saveSetting("lanbeamPath", exe);
      }
    }
  }
  if (!exe) {
    const f = await inv("share:find-lanbeam");
    if (f?.success) {
      exe = f.path;
      state.settings.lanbeamPath = exe;
      await saveSetting("lanbeamPath", exe);
    }
  }
  if (!exe) {
    _showActionToast("LANBeam", "downloading from GitHub…");
    const installRes = await inv("share:install-lanbeam");
    if (installRes?.success && installRes.path) {
      exe = installRes.path;
      state.settings.lanbeamPath = exe;
      await saveSetting("lanbeamPath", exe);
      _showActionToast("LANBeam", "installed successfully!");
    } else {
      const pick = await inv("share:pick-app");
      if (pick?.success) {
        exe = pick.path;
        state.settings.lanbeamPath = exe;
        await saveSetting("lanbeamPath", exe);
      }
    }
  }
  if (!exe) {
    _showActionToast("LANBeam", "could not find LANBeam");
    return;
  }

  const tracks = trackIds
    .map((id) => (state.tracks || []).find((t) => t.id === id))
    .filter(Boolean)
    .filter((t) => t.filePath);

  if (tracks.length === 0) {
    _showActionToast("LANBeam", "no local files found");
    return;
  }

  _libSelectionClear();

  let sent = 0;
  for (const track of tracks) {
    _showActionToast(
      `Sending ${sent + 1}/${tracks.length}`,
      track.title || track.filePath.split(/[\\/]/).pop(),
    );
    const res = await inv("share:launch-app", exe, track.filePath);
    if (res?.success) sent++;
    await new Promise((r) => setTimeout(r, 350));
  }
  _showActionToast("LANBeam", `${sent}/${tracks.length} files queued`);
}

// ─── Batch delete with a single confirmation dialog ───────────────────
async function _batchDeleteTracks(trackIds) {
  if (!trackIds || trackIds.length === 0) return;
  const count = trackIds.length;
  const overlay = document.createElement("div");
  overlay.className = "tag-editor-overlay delete-confirm-overlay";
  overlay.innerHTML = `
    <div class="tag-editor-card delete-confirm-card">
      <h3 style="color:#ff5c5c;">Delete ${count} Song${count !== 1 ? "s" : ""}</h3>
      <p style="color:var(--text-secondary);margin:12px 0 20px;line-height:1.5;">
        Permanently delete <strong style="color:var(--text-primary);">${count} track${count !== 1 ? "s" : ""}</strong> from your library?<br>
        <span style="font-size:12px;opacity:0.7;">Files will be permanently removed from disk. This cannot be undone.</span>
      </p>
      <div class="tag-editor-actions">
        <button class="btn-cancel" id="bdel-cancel">Cancel</button>
        <button class="btn-save" id="bdel-confirm" style="background:#ff5c5c;">Delete ${count} Track${count !== 1 ? "s" : ""}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay
    .querySelector("#bdel-cancel")
    .addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  overlay.querySelector("#bdel-confirm").addEventListener("click", async () => {
    overlay.remove();
    _libSelectionClear();
    const toDelete = trackIds
      .map((id) => (state.tracks || []).find((t) => t.id === id))
      .filter(Boolean);
    for (const track of toDelete) {
      await _removeTrackFromLibrary(track);
    }
  });
}

function _wireVirtualDelegation() {
  if (_delegationWired) return; // wire once, never again
  _delegationWired = true;

  // ── Predictive prefetch on hover ──
  // On pointerenter (via delegated mouseover), prefetch lyrics + warm cover art.
  // By click time everything is already in memory.
  // Suppressed during active scroll to prevent main-thread jitter.
  document.addEventListener("mouseover", (e) => {
    const row = e.target.closest(".track-row[data-track-id]");
    if (!row) return;
    const windowEl = row.closest("#virtual-track-window");
    if (!windowEl) return;
    const trackId = row.dataset.trackId;
    if (_hoverPrefetchTrackId === trackId) return; // already prefetched this row
    _hoverPrefetchTrackId = trackId;
    // Skip prefetch during active scroll — defer until idle
    if (_scrollVelocity > 100) {
      requestIdleCallback(
        () => {
          const idx = parseInt(row.dataset.idx, 10);
          const track = virtualList.items[idx];
          if (track && track.id === trackId) {
            prefetchLyrics(track);
            warmCoverArt(track);
            _warmAudio(track);
          }
        },
        { timeout: 500 },
      );
      return;
    }
    const idx = parseInt(row.dataset.idx, 10);
    const track = virtualList.items[idx];
    if (!track || track.id !== trackId) return;
    // Fire lyrics prefetch + warm cover art src
    prefetchLyrics(track);
    warmCoverArt(track);
    _warmAudio(track);
  });

  // We attach to document so we don't have to re-wire when the window
  // element is recreated on each renderTracks() call.
  document.addEventListener("click", (e) => {
    const row = e.target.closest(".track-row[data-track-id]");
    if (!row) return;
    const windowEl = row.closest("#virtual-track-window");
    if (!windowEl) return;

    const trackId = row.dataset.trackId;
    const idx = parseInt(row.dataset.idx, 10);
    const track = virtualList.items[idx];
    if (!track || track.id !== trackId) return;

    // If click was on the menu button, open actions menu
    if (e.target.closest(".track-menu")) {
      e.stopPropagation();
      const menuEl = e.target.closest(".track-menu");
      openActionsMenu(menuEl, track);
      return;
    }

    // If a drag-select just finished, eat this click — don't play
    if (_dragJustFinished) {
      _dragJustFinished = false;
      return;
    }

    // Plain click — clear any selection and play the track
    if (_libSelection.size > 0) _libSelectionClear();

    prefetchLyrics(track);
    if (virtualList.mode === "queue") {
      state.queue = [...state.queue];
      state.queueIndex = idx;
    } else {
      const sorted = virtualList.items;
      state.queue = sorted;
      state.queueIndex = idx;
      state.queueSource = null;
    }
    playTrack(track);
  });

  // ── Drag-to-select (lasso) ────────────────────────────────────────────
  // mousedown on a row starts tracking; mousemove with button held extends
  // the selection range; mouseup finalises it.
  let _dragSel = { active: false, startIdx: -1 };
  let _dragJustFinished = false;

  document.addEventListener("mousedown", (e) => {
    if (virtualList.mode === "queue") return;
    if (e.button !== 0) return; // left button only
    const row = e.target.closest(".track-row[data-track-id]");
    if (!row) return;
    if (e.target.closest(".track-menu")) return;
    const windowEl = row.closest("#virtual-track-window");
    if (!windowEl) return;
    _dragSel.active = false;
    _dragSel.startIdx = parseInt(row.dataset.idx, 10);
    _dragSel._win = windowEl;
  });

  document.addEventListener("mousemove", (e) => {
    if (_dragSel.startIdx < 0) return;
    if (!(e.buttons & 1)) {
      _dragSel.startIdx = -1;
      return;
    } // button released
    const row = e.target.closest(".track-row[data-track-id]");
    if (!row) return;
    const windowEl = row.closest("#virtual-track-window");
    if (!windowEl) return;
    const curIdx = parseInt(row.dataset.idx, 10);
    if (curIdx === _dragSel.startIdx && !_dragSel.active) return; // haven't moved yet
    if (!_dragSel.active && _dragSel._win) {
      _dragSel._win.classList.add("drag-selecting");
    }
    _dragSel.active = true;
    // Rebuild selection as the range from startIdx → curIdx
    _libSelection.clear();
    const lo = Math.min(_dragSel.startIdx, curIdx);
    const hi = Math.max(_dragSel.startIdx, curIdx);
    for (let i = lo; i <= hi; i++) {
      const t = virtualList.items[i];
      if (t) _libSelection.add(t.id);
    }
    _updateSelectionBar();
    _refreshSelectionClasses();
  });

  document.addEventListener("mouseup", (e) => {
    if (_dragSel.active) {
      _dragJustFinished = true;
      setTimeout(() => {
        _dragJustFinished = false;
      }, 0);
      if (_dragSel._win) _dragSel._win.classList.remove("drag-selecting");
    }
    _dragSel.active = false;
    _dragSel.startIdx = -1;
    _dragSel._win = null;
  });

  // Right-click on a song row → same Actions menu as the 3-dots button
  document.addEventListener("contextmenu", (e) => {
    if (e.target.closest(".playlist-popover")) return;
    const row = e.target.closest(
      ".track-row[data-track-id], .playlist-song-row[data-track-id]",
    );
    if (!row) {
      closePlaylistMenus();
      return;
    }
    let track = null;
    if (row.classList.contains("track-row")) {
      const idx = parseInt(row.dataset.idx, 10);
      track = virtualList.items[idx];
      if (!track || track.id !== row.dataset.trackId) track = null;
    }
    if (!track) {
      track = (state.tracks || []).find((t) => t.id === row.dataset.trackId);
    }
    if (!track) return;
    e.preventDefault();
    const x = e.clientX;
    const y = e.clientY;
    openActionsMenu(
      {
        getBoundingClientRect: () => ({
          left: x,
          right: x,
          top: y,
          bottom: y,
          width: 0,
          height: 0,
        }),
      },
      track,
      row._menuOpts || {},
    );
  });

  // ── Library multi-select keyboard shortcuts ──
  document.addEventListener("keydown", (e) => {
    // Only active when library is visible and selection exists (or Ctrl+A)
    if (virtualList.mode === "queue") return;
    if (e.key === "Escape" && _libSelection.size > 0) {
      e.preventDefault();
      _libSelectionClear();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      // Only intercept Ctrl+A when library panel is visible
      const libPanel =
        document.getElementById("library-panel") ||
        document.querySelector(".library-panel") ||
        document.getElementById("virtual-track-window");
      if (!libPanel) return;
      if (!libPanel.offsetParent && libPanel.id !== "virtual-track-window")
        return;
      const win = document.getElementById("virtual-track-window");
      if (!win) return;
      e.preventDefault();
      _libSelectionSelectAll();
      return;
    }
    if (e.key === "Delete" && _libSelection.size > 0) {
      e.preventDefault();
      _batchDeleteTracks([..._libSelection]);
    }
  });

  // ── Queue drag-to-reorder: custom pointer drag (ghost row + live gap) ──
  document.addEventListener("dragstart", (e) => {
    if (e.target.closest && e.target.closest(".queue-row")) e.preventDefault(); // no native drag
  });
  document.addEventListener(
    "click",
    (e) => {
      if (_qdSuppressClick) {
        e.stopPropagation();
        e.preventDefault();
      }
    },
    true,
  );
  document.addEventListener("pointerdown", (e) => {
    if (
      virtualList.mode !== "queue" ||
      e.button !== 0 ||
      e.pointerType === "touch"
    )
      return;
    const row = e.target.closest(".queue-row[data-track-id]");
    if (!row || !row.closest("#virtual-track-window")) return;
    const idx = parseInt(row.dataset.idx, 10);
    if (isNaN(idx)) return;
    _qd = {
      src: idx,
      to: idx,
      row,
      sx: e.clientX,
      sy: e.clientY,
      cy: e.clientY,
      live: false,
      ghost: null,
      oy: 0,
      raf: 0,
    };
    window.addEventListener("pointermove", _qdMove);
    window.addEventListener("pointerup", _qdEnd);
    window.addEventListener("pointercancel", _qdCancel);
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && _qd && _qd.live) _qdCancel();
  });
}

// ─── Queue drag: custom pointer-driven reorder ──────────────────
var _qd = null;
let _qdSuppressClick = false;

// Row Y with the live "gap" applied while dragging
function _rowY(i) {
  let k = i;
  if (_qd && _qd.live) {
    const { src, to } = _qd;
    if (i === src) k = to;
    else if (src < to && i > src && i <= to) k = i - 1;
    else if (src > to && i >= to && i < src) k = i + 1;
  }
  return `translateY(${Math.round(k * VIRTUAL_ROW_HEIGHT)}px)`;
}

function _qdApplyShift() {
  for (const slot of virtualList.activeSlots.values()) {
    const i = parseInt(slot.dataset.idx, 10);
    slot.style.transform = _rowY(i);
    slot.classList.toggle("qd-src", !!(_qd && _qd.live && i === _qd.src));
  }
}

function _qdBegin() {
  const q = _qd;
  const r = q.row.getBoundingClientRect();
  q.oy = q.sy - r.top;
  const g = q.row.cloneNode(true);
  const a = q.row.querySelectorAll("canvas");
  g.querySelectorAll("canvas").forEach((c, i) => {
    try {
      c.getContext("2d").drawImage(a[i], 0, 0);
    } catch (_) {}
  });
  g.removeAttribute("data-track-id");
  g.classList.remove("qd-src");
  g.classList.add("qd-ghost");
  g.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;margin:0;transform:none;z-index:100300;pointer-events:none;`;
  document.body.appendChild(g);
  requestAnimationFrame(() => g.classList.add("qd-lift"));
  q.ghost = g;
  q.live = true;
  _queueDragSrcIdx = q.src;
  document.body.classList.add("qd-dragging");
  $("virtual-track-window")?.classList.add("qd-active");
  _qdApplyShift();
  const area = $("track-area");
  const loop = () => {
    if (!_qd || !_qd.live || _qd.ending) return;
    const ar = area.getBoundingClientRect();
    const edge = 56;
    let v = 0;
    if (_qd.cy < ar.top + edge)
      v = -Math.min(18, Math.ceil((ar.top + edge - _qd.cy) / 4));
    else if (_qd.cy > ar.bottom - edge)
      v = Math.min(18, Math.ceil((_qd.cy - (ar.bottom - edge)) / 4));
    if (v) {
      area.scrollTop += v;
      _qdUpdate();
    }
    _qd.raf = requestAnimationFrame(loop);
  };
  q.raf = requestAnimationFrame(loop);
}

function _qdUpdate() {
  const q = _qd;
  const area = $("track-area");
  const win = $("virtual-track-window");
  if (!q || !q.ghost || !area || !win) return;
  const H = VIRTUAL_ROW_HEIGHT;
  const ar = area.getBoundingClientRect();
  const top = Math.max(
    ar.top - H / 2,
    Math.min(ar.bottom - H / 2, q.cy - q.oy),
  );
  q.ghost.style.top = top + "px";
  const n = virtualList.items.length;
  const to = Math.max(
    0,
    Math.min(
      n - 1,
      Math.floor((top + H / 2 - win.getBoundingClientRect().top) / H),
    ),
  );
  if (to !== q.to) {
    q.to = to;
    _qdApplyShift();
  }
}

function _qdMove(e) {
  if (!_qd || _qd.ending) return;
  _qd.cy = e.clientY;
  if (!_qd.live) {
    if (Math.abs(e.clientX - _qd.sx) < 5 && Math.abs(e.clientY - _qd.sy) < 5)
      return;
    _qdBegin();
  }
  _qdUpdate();
}

function _qdTeardown() {
  window.removeEventListener("pointermove", _qdMove);
  window.removeEventListener("pointerup", _qdEnd);
  window.removeEventListener("pointercancel", _qdCancel);
  document.body.classList.remove("qd-dragging");
  $("virtual-track-window")?.classList.remove("qd-active");
  _queueDragSrcIdx = -1;
}

function _qdEnd() {
  const q = _qd;
  if (!q || q.ending) return;
  if (!q.live) {
    _qd = null;
    _qdTeardown();
    return;
  }
  q.ending = true;
  cancelAnimationFrame(q.raf);
  _qdSuppressClick = true;
  setTimeout(() => (_qdSuppressClick = false), 0);
  const win = $("virtual-track-window");
  const H = VIRTUAL_ROW_HEIGHT;
  q.ghost.style.transition =
    "top 0.16s cubic-bezier(0.2, 0.8, 0.2, 1), transform 0.16s ease, box-shadow 0.16s ease, border-radius 0.16s ease, background-color 0.16s ease, backdrop-filter 0.16s ease";
  q.ghost.classList.remove("qd-lift");
  q.ghost.classList.add("qd-drop");
  if (win)
    q.ghost.style.top = win.getBoundingClientRect().top + q.to * H + "px";
  setTimeout(() => {
    q.ghost.remove();
    const { src, to } = q;
    const reorder = src !== to;
    if (reorder) {
      const [moved] = state.queue.splice(src, 1);
      state.queue.splice(to, 0, moved);
      _persistQueue();
      if (state.currentTrack)
        state.queueIndex = state.queue.findIndex(
          (t) => t.id === state.currentTrack.id,
        );
    }
    _qd = null;
    _qdTeardown();
    _qdApplyShift();
    if (reorder) _refreshListInPlace(state.queue, "queue");
  }, 170);
}

function _qdCancel() {
  const q = _qd;
  if (!q) return;
  cancelAnimationFrame(q.raf);
  if (q.ghost) q.ghost.remove();
  _qd = null;
  _qdTeardown();
  _qdApplyShift();
}

// ─── Queue Drag-to-Reorder (state shared with delegation) ────────
let _queueDragSrcIdx = -1;
let _queueDragOverIdx = -1;

function updateActiveTrackRows(previousId, nextId) {
  // CHANGED v1.0.9: Query BOTH .track-row (virtual list in Library/Queue)
  // AND .playlist-song-row (album/artist/playlist detail views). The old
  // code only queried .track-row, so the EQ animation never appeared on
  // tracks played from album/artist/playlist cards.
  const rowSelector = (id) =>
    `.track-row[data-track-id="${CSS.escape(id)}"], .playlist-song-row[data-track-id="${CSS.escape(id)}"]`;

  if (previousId) {
    document.querySelectorAll(rowSelector(previousId)).forEach((row) => {
      row.classList.remove("active");
      row.classList.remove("is-playing"); // v1.0.9: gate the CSS animation
      const overlay = row.querySelector(".eq-icon");
      if (overlay) overlay.remove();
      const placeholder = row.querySelector(".art-placeholder");
      if (placeholder && !placeholder.textContent.trim())
        placeholder.innerHTML = "&#127925;";
    });
  }
  if (nextId) {
    document.querySelectorAll(rowSelector(nextId)).forEach((row) => {
      row.classList.add("active");
      row.classList.add("is-playing"); // v1.0.9: gate the CSS animation
      // v1.0.9: Handle both .track-thumb (virtual list) and
      // .playlist-song-thumb (detail views) as the thumb container
      const thumb =
        row.querySelector(".track-thumb") ||
        row.querySelector(".playlist-song-thumb");
      const placeholder = row.querySelector(".art-placeholder");
      if (placeholder) placeholder.textContent = "";
      if (thumb && !thumb.querySelector(".eq-icon")) {
        thumb.insertAdjacentHTML(
          "beforeend",
          '<div class="eq-icon"><div class="eq-bar"></div><div class="eq-bar"></div><div class="eq-bar"></div></div>',
        );
      }
    });
  }
}

// Restore playing animation on freshly-rendered detail rows.
// Called after every detail view render so back-navigation keeps the state.
function _applyPlayingStateToDetailRows(container) {
  if (!state.currentTrack) return;
  const id = state.currentTrack.id;
  const isPlaying = state.isPlaying;
  container
    .querySelectorAll(`.playlist-song-row[data-track-id="${CSS.escape(id)}"]`)
    .forEach((row) => {
      row.classList.add("active");
      row.classList.toggle("is-playing", isPlaying);
      const thumb = row.querySelector(".playlist-song-thumb");
      if (thumb && !thumb.querySelector(".eq-icon")) {
        const placeholder = thumb.querySelector(".art-placeholder");
        if (placeholder) placeholder.textContent = "";
        thumb.insertAdjacentHTML(
          "beforeend",
          '<div class="eq-icon"><div class="eq-bar"></div><div class="eq-bar"></div><div class="eq-bar"></div></div>',
        );
      }
    });
}

// ─── Playback ─────────────────────────────────────────────────────
async function playTrack(track) {
  if (!track) return;
  const previousTrackId = state.currentTrack?.id || null;
  if (state.currentTrack !== track) {
    clearTimeout(_retryTimer);
    _retryCount = 0;
  }
  state.currentTrack = track;
  if (!state._playingFromPlaylistCard) {
    state.playingPlaylistId = null;
  }
  state._playingFromPlaylistCard = false;
  // NOTE: _persistQueue() and saveSetting("recentlyPlayed") intentionally
  // deferred below the loadTrack() call — both trigger IPC → writeFileSync on
  // the main process, which blocks the libuv thread pool shared with
  // fs.createReadStream inside serveAudioFile. Running them before load
  // caused HDD seek contention that added 2-5s to tap-to-play latency.
  console.log("[play]", track.title, "-", track.artist);

  // Track recently played in memory immediately (no IPC yet)
  state.recentlyPlayed = [
    track,
    ...state.recentlyPlayed.filter((t) => t.id !== track.id),
  ].slice(0, 6);
  // CHANGED v1.0.9: Invalidate the Home panel cache so the "Recently
  // Played" section updates when the user navigates back to Home.
  // Without this, _showCached("home", ...) returns the stale cached
  // panel and the newly played track doesn't appear in the list.
  _panelDirty["home"] = true;
  // If the user is currently viewing Home, re-render it immediately
  // so they see the update without having to navigate away and back.
  if (state.activeNavSection === "home") {
    _reRenderPanel("home", renderHome);
  }
  _setControlsVisible(true);
  if (state.activeNavSection === "library")
    requestAnimationFrame(_updateScrollPill);

  lastActiveIdx = -1; // Reset active lyric index for new track

  // Update now playing bar
  const artIdx = getArtIndex(track);
  _updateNpTitle(track.title || "Unknown");
  $("np-artist").textContent = getArtistText(track);

  // REVFIX v1: Check BOTH track.coverArt AND track._hasCoverArt.
  // library:get-all strips base64 data: URIs and sets _hasCoverArt=true,
  // so tracks with embedded cover art had coverArt=undefined here,
  // showing the placeholder instead of the actual art via nova-media://art/.
  const _npArtSrc = _resolveCoverArtSrc(track);
  if (_npArtSrc) {
    $("np-art").innerHTML =
      `<img src="${_npArtSrc}" alt="Cover Art" style="width:100%; height:100%; object-fit:cover; display:block; border:none; outline:none;" />`;
    $("np-art")
      .querySelector("img")
      ?.addEventListener(
        "error",
        () => {
          $("np-art").innerHTML =
            `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
        },
        { once: true },
      );
  } else {
    $("np-art").innerHTML =
      `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
  }

  // Update overlay
  $("ov-title").textContent = track.title || "Unknown";
  $("ov-artist").textContent = getArtistText(track);
  $("ov-mini-title").textContent = track.title || "Unknown";
  $("ov-mini-artist").textContent = getArtistText(track);

  // REVFIX v1: Same fix — use _resolveCoverArtSrc which handles _hasCoverArt
  const _ovArtSrc = _resolveCoverArtSrc(track);
  if (_ovArtSrc) {
    $("ov-art").innerHTML =
      `<img src="${_ovArtSrc}" alt="Cover Art" style="width:100%; height:100%; object-fit:cover; display:block; border:none; outline:none;" />`;
    $("ov-art")
      .querySelector("img")
      ?.addEventListener(
        "error",
        () => {
          $("ov-art").innerHTML =
            `<div class="art-placeholder art-${artIdx}" style="font-size:56px">&#127925;</div>`;
        },
        { once: true },
      );
    $("ov-mini-art").innerHTML =
      `<img src="${_ovArtSrc}" alt="Cover Art" style="width:100%; height:100%; object-fit:cover; display:block; border:none; outline:none;" />`;
    $("ov-mini-art")
      .querySelector("img")
      ?.addEventListener(
        "error",
        () => {
          $("ov-mini-art").innerHTML =
            `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
        },
        { once: true },
      );
  } else {
    $("ov-art").innerHTML =
      `<div class="art-placeholder art-${artIdx}" style="font-size:56px">&#127925;</div>`;
    $("ov-mini-art").innerHTML =
      `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
  }
  // Defer canvas pixel-extraction + Vibrant palette (can take 50-200ms on main
  // thread) behind idle callback so it does not block the loadTrack microtask queue.
  requestIdleCallback(() => _setNpBg(track), { timeout: 500 });

  // Sync floating art card (small screens)
  const floatTitle = $("np-float-title");
  const floatArtist = $("np-float-artist");
  const floatArt = $("np-float-art");
  if (floatTitle) floatTitle.textContent = track.title || "Unknown";
  if (floatArtist) floatArtist.textContent = getArtistText(track);
  if (floatArt) {
    // REVFIX v1: Same fix — use _resolveCoverArtSrc
    const _floatSrc = _resolveCoverArtSrc(track);
    if (_floatSrc) {
      floatArt.innerHTML = `<img src="${_floatSrc}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;border-radius:10px;border:none;outline:none;">`;
      floatArt.querySelector("img")?.addEventListener(
        "error",
        () => {
          floatArt.innerHTML = `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
        },
        { once: true },
      );
    } else {
      floatArt.innerHTML = `<div class="art-placeholder art-${artIdx}">&#127925;</div>`;
    }
  }
  const lyricsToggle = $("lyrics-toggle-btn");
  if (lyricsToggle) lyricsToggle.style.display = "inline-flex";

  updateActiveTrackRows(previousTrackId, track.id);
  _syncHeartButton();
  _fetchLyrics(track);

  // Lazy-init audio
  if (!audioEngine._isInitialized) {
    try {
      await audioEngine.init();
    } catch (e) {
      console.warn("Audio init failed:", e.message);
    }
  }

  try {
    // Load first, then play. DO NOT run these in parallel — calling play()
    // while audio.load() is still in-flight causes Chromium to throw
    // AbortError: "play() interrupted by load()". loadTrack now resolves on
    // loadedmetadata (headers read, ~50-200ms) instead of canplay
    // (full buffer, 500ms-5s on HDD), so this sequence is still very fast.
    await audioEngine.loadTrack(track.filePath);
    await audioEngine.play();
    ensureEQEngine();
    state.isPlaying = true;
    _updatePlayPauseIcon(true);
    _updateMediaSession(track);
    // Reset consecutive failures on successful play
    state.consecutiveFailures = 0;
    _retryCount = 0;
    clearTimeout(_retryTimer);
    // Deferred IPC writes — now that audio is playing, disk IO can't block playback start.
    _persistQueue();
    saveSetting(
      "recentlyPlayed",
      state.recentlyPlayed.map((t) => t.id),
    );
    // BUGFIX (stored-config / fast-path): After loadTrack resolves (especially via
    // the fast-path for a preloaded file), the UI may still show 0:00 / 0:00 because
    // no timeupdate event has fired yet. Immediately push the current time and
    // duration to the UI so the progress bar and timestamps are correct from frame 1.
    {
      const _cur = audioEngine.getCurrentTime();
      const _dur = audioEngine.getDurationOrZero();
      if (_dur > 0) {
        updateProgressText(_cur, _dur);
        const _pct = _cur / _dur;
        if (squigglyNP) squigglyNP.setProgress(_pct);
        if (squigglyOV) squigglyOV.setProgress(_pct);
        startSmoothProgress(_cur, _dur);
      }
    }
  } catch (err) {
    // A newer track was clicked before this one finished loading — silently exit.
    if (err && err.superseded) return;

    console.error("Playback failed:", err);

    // Broken file (decode / unsupported) → skip; transient (timeout/network) → retry
    if (err && (err.mediaCode === 3 || err.mediaCode === 4)) {
      _skipBroken();
    } else {
      _retryTrack(track);
    }
  }
}
function _skipBroken() {
  _retryCount = 0;
  state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
  if (state.consecutiveFailures >= state.queue.length) {
    state.consecutiveFailures = 0;
    showAppDialog({
      title: "Playback Error",
      message: "None of the tracks in the play queue could be played.",
      confirmText: "OK",
      cancelText: null,
    });
    return;
  }
  playNext();
}
let _retryTimer = 0;
let _retryCount = 0;
function _retryTrack(track) {
  clearTimeout(_retryTimer);
  _retryCount++;
  const delay = Math.min(500 * _retryCount, 5000);
  _retryTimer = setTimeout(() => {
    if (state.currentTrack === track) playTrack(track);
  }, delay);
}

function _smtcStatus(status) {
  if (!("mediaSession" in navigator)) return;
  navigator.mediaSession.playbackState =
    status === "playing" ? "playing" : "paused";

  if (window.novaAPI && typeof window.novaAPI.invoke === "function") {
    window.novaAPI.invoke("smtc:update-status", status).catch((err) => {
      console.warn("Failed to send smtc:update-status:", err.message);
    });
  }
}

function _updateMediaSession(track) {
  if (!("mediaSession" in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.title || "Unknown",
    artist:
      typeof track.artist === "string"
        ? track.artist
        : Array.isArray(track.artist)
          ? track.artist.join(", ")
          : "Unknown Artist",
    album: track.album || "",
    artwork: [],
  });
  // REVFIX v1: Use _resolveCoverArtSrc to handle _hasCoverArt tracks too.
  // Previously, tracks with embedded cover art (base64 stripped, _hasCoverArt=true)
  // had no coverArt set, so Media Session never got artwork.
  const _mediaArtSrc = _resolveCoverArtSrc(track);
  if (_mediaArtSrc) {
    if (/^(https?|data|blob):/.test(_mediaArtSrc)) {
      navigator.mediaSession.metadata.artwork = [{ src: _mediaArtSrc }];
    } else {
      fetch(_mediaArtSrc)
        .then((r) => r.blob())
        .then((blob) => {
          const url = URL.createObjectURL(blob);
          if (navigator.mediaSession.metadata)
            navigator.mediaSession.metadata.artwork = [{ src: url }];
        })
        .catch(() => {});
    }
  }
  navigator.mediaSession.playbackState = "playing";
  navigator.mediaSession.setActionHandler("play", () => togglePlayPause(true));
  navigator.mediaSession.setActionHandler("pause", () =>
    togglePlayPause(false),
  );
  navigator.mediaSession.setActionHandler("nexttrack", () => playNext());
  navigator.mediaSession.setActionHandler("previoustrack", () =>
    playPrevious(),
  );
  navigator.mediaSession.setActionHandler("stop", () => togglePlayPause(false));
}

function togglePlayPause(forceState) {
  // If the engine isn't initialized yet, always delegate to playTrack so it
  // inits AudioContext within the same user-gesture call stack (required by
  // Chromium's autoplay policy), connects the source node, loads and plays.
  // Also delegate if audio failed to load (readyState=0 after timeout).
  if (
    state.currentTrack &&
    forceState !== false &&
    (!audioEngine._isInitialized || audioEngine.audio.readyState === 0)
  ) {
    playTrack(state.currentTrack);
    return;
  }

  if (forceState === true) {
    audioEngine.play().then(() => {
      state.isPlaying = true;
      _updatePlayPauseIcon(true);
      if (squigglyNP) squigglyNP.setPlaying(true);
      if (squigglyOV) squigglyOV.setPlaying(true);
      _smtcStatus("playing");
    });
  } else if (forceState === false) {
    audioEngine.pause();
    state.isPlaying = false;
    _updatePlayPauseIcon(false);
    if (squigglyNP) squigglyNP.setPlaying(false);
    if (squigglyOV) squigglyOV.setPlaying(false);
    _smtcStatus("paused");
  } else {
    if (state.isPlaying) {
      audioEngine.pause();
      state.isPlaying = false;
      _updatePlayPauseIcon(false);
      if (squigglyNP) squigglyNP.setPlaying(false);
      if (squigglyOV) squigglyOV.setPlaying(false);
      _smtcStatus("paused");
    } else {
      audioEngine.play().then(() => {
        state.isPlaying = true;
        _updatePlayPauseIcon(true);
        if (squigglyNP) squigglyNP.setPlaying(true);
        if (squigglyOV) squigglyOV.setPlaying(true);
        _smtcStatus("playing");
      });
    }
  }
}

// Click the no-lyrics vinyl to pause/resume (delegated: markup is re-rendered).
document.addEventListener("click", (e) => {
  const vinyl = e.target.closest(".lyrics-nolyrics-vinyl");
  if (!vinyl) return;
  if (!state.currentTrack) return;
  const ov = vinyl.closest(".np-overlay");
  if (ov && !ov.classList.contains("open")) return;
  const lp = vinyl.closest(".lyrics-panel");
  if (
    lp &&
    (lp.classList.contains("closed") ||
      (lp.classList.contains("floating") &&
        !lp.classList.contains("float-open")))
  )
    return;
  togglePlayPause();
});

function _fastShuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    const temp = arr[i];
    arr[i] = arr[j];
    arr[j] = temp;
  }
  return arr;
}

function _getSortedLibraryTracks() {
  if (state.filteredTracks && state.filteredTracks.length > 0) {
    return state.filteredTracks;
  }
  if (!state.tracks || state.tracks.length === 0) return [];
  const tracks = state.tracks.slice();
  const key = state.sortKey || "dateAdded";
  const asc = state.sortAsc !== undefined ? state.sortAsc : false;
  tracks.sort((a, b) => {
    let va = a[key];
    let vb = b[key];
    if (va === undefined || va === null) va = "";
    if (vb === undefined || vb === null) vb = "";
    if (typeof va === "string") va = va.toLowerCase();
    if (typeof vb === "string") vb = vb.toLowerCase();
    if (va < vb) return asc ? -1 : 1;
    if (va > vb) return asc ? 1 : -1;
    return 0;
  });
  return tracks;
}

async function playNext() {
  // If queue is empty, populate from library and play
  if (!state.queue || state.queue.length === 0) {
    const libTracks = _getSortedLibraryTracks();
    if (libTracks.length > 0) {
      state.queue = state.shuffleEnabled
        ? _fastShuffle(libTracks.slice())
        : libTracks.slice();
      state.queueIndex = 0;
      await playTrack(state.queue[0]);
    }
    return;
  }

  state.queueIndex++;

  // When loop ends or queue was 1 song:
  if (state.queueIndex >= state.queue.length) {
    const libTracks = _getSortedLibraryTracks();

    if (state.shuffleEnabled && state.queueSource) {
      // Playing from a card: reshuffle that card's tracks, stay inside it
      state.queue = _fastShuffle(state.queue.slice());
      state.queueIndex = 0;
    } else if (state.shuffleEnabled) {
      // Shuffle is ON: Recreate a fresh randomized queue from the library in O(N) time
      if (libTracks.length > 0) {
        const curId = state.currentTrack ? state.currentTrack.id : null;
        const pool = [];
        for (let i = 0; i < libTracks.length; i++) {
          if (libTracks[i].id !== curId) pool.push(libTracks[i]);
        }
        state.queue =
          pool.length > 0
            ? _fastShuffle(pool)
            : _fastShuffle(libTracks.slice());
        state.queueIndex = 0;
        state.queueSource = null;
      } else {
        state.queueIndex = 0;
      }
    } else if (state.repeatMode === "all") {
      // Repeat All is ON:
      if (state.queue.length > 1 || state.queueSource) {
        // Multi-song queue: loop back to beginning
        state.queueIndex = 0;
      } else {
        // Single-song queue: look up next song in library using active user sort logic
        if (libTracks.length > 1 && state.currentTrack) {
          const curIdx = libTracks.findIndex(
            (t) => t.id === state.currentTrack.id,
          );
          const nextIdx = curIdx >= 0 ? (curIdx + 1) % libTracks.length : 0;
          const after = libTracks.slice(nextIdx);
          const before = libTracks.slice(0, nextIdx);
          state.queue = [...after, ...before];
          state.queueIndex = 0;
          state.queueSource = null;
        } else {
          state.queueIndex = 0;
        }
      }
    } else {
      // Repeat is OFF & Shuffle is OFF:
      if (
        state.queue.length === 1 &&
        !state.queueSource &&
        state.currentTrack &&
        libTracks.length > 1
      ) {
        // Queue was 1 song: continue with user's library sort order
        const curIdx = libTracks.findIndex(
          (t) => t.id === state.currentTrack.id,
        );
        if (curIdx >= 0 && curIdx + 1 < libTracks.length) {
          const after = libTracks.slice(curIdx + 1);
          const before = libTracks.slice(0, curIdx + 1);
          state.queue = [...after, ...before];
          state.queueIndex = 0;
          state.queueSource = null;
        } else {
          state.queueIndex = 0;
        }
      } else if (state.queue && state.queue.length > 0) {
        // Queue finished: loop/restart the queue from the current section rather than falling silent
        state.queueIndex = 0;
      } else {
        state.queueIndex = 0;
      }
    }
  }

  if (state.queue && state.queue[state.queueIndex]) {
    await playTrack(state.queue[state.queueIndex]);
  }
}

async function playPrevious() {
  if (!state.queue || state.queue.length === 0) return;
  if (audioEngine.getCurrentTime() > 3) {
    audioEngine.seek(0);
    return;
  }
  state.queueIndex--;
  if (state.queueIndex < 0) {
    if (state.repeatMode === "all") {
      if (state.queue.length > 1) {
        state.queueIndex = state.queue.length - 1;
      } else {
        const libTracks = _getSortedLibraryTracks();
        if (libTracks.length > 1 && state.currentTrack) {
          const curIdx = libTracks.findIndex(
            (t) => t.id === state.currentTrack.id,
          );
          const prevIdx = curIdx > 0 ? curIdx - 1 : libTracks.length - 1;
          const after = libTracks.slice(prevIdx);
          const before = libTracks.slice(0, prevIdx);
          state.queue = [...after, ...before];
          state.queueIndex = 0;
          state.queueSource = null;
        } else {
          state.queueIndex = 0;
        }
      }
    } else {
      state.queueIndex = 0;
    }
  }
  if (state.queue && state.queue[state.queueIndex]) {
    await playTrack(state.queue[state.queueIndex]);
  }
}

function _handleTrackEnd() {
  if (state.repeatMode === "one") {
    state.queueIndex = Math.max(0, state.queueIndex);
    audioEngine.seek(0);
    audioEngine.play().then(() => {
      state.isPlaying = true;
      _updatePlayPauseIcon(true);
    });
  } else {
    playNext();
  }
}

function _updateRepeatButton() {
  const repeatIconSVG =
    '<path fill-rule="evenodd" clip-rule="evenodd" d="M8.46967 2.46967C8.76256 2.17678 9.23744 2.17678 9.53033 2.46967L11.5303 4.46967C11.7448 4.68417 11.809 5.00676 11.6929 5.28701C11.5768 5.56727 11.3033 5.75 11 5.75H9C5.54822 5.75 2.75 8.54822 2.75 12C2.75 15.4517 5.54846 18.25 9.00028 18.25H9.5C9.91421 18.25 10.25 18.5858 10.25 19C10.25 19.4142 9.91421 19.75 9.5 19.75H9.00028C4.72011 19.75 1.25 16.2802 1.25 12C1.25 7.71979 4.71979 4.25 9 4.25H9.18934L8.46967 3.53033C8.17678 3.23744 8.17678 2.76256 8.46967 2.46967ZM13.75 5C13.75 4.58579 14.0858 4.25 14.5 4.25H15C19.2802 4.25 22.75 7.71979 22.75 12C22.75 16.2802 19.2802 19.75 15 19.75H14.8107L15.5303 20.4697C15.8232 20.7626 15.8232 21.2374 15.5303 21.5303C15.2374 21.8232 14.7626 21.8232 14.4697 21.5303L12.4697 19.5303C12.2552 19.3158 12.191 18.9932 12.3071 18.713C12.4232 18.4327 12.6967 18.25 13 18.25H15C18.4518 18.25 21.25 15.4518 21.25 12C21.25 8.54822 18.4518 5.75 15 5.75H14.5C14.0858 5.75 13.75 5.41421 13.75 5Z" fill="currentColor" />';
  const repeatOneIconSVG =
    '<path d="M9.5 19.75C9.91421 19.75 10.25 19.4142 10.25 19C10.25 18.5858 9.91421 18.25 9.5 18.25V19.75ZM11 5V5.75C11.3033 5.75 11.5768 5.56727 11.6929 5.28701C11.809 5.00676 11.7448 4.68417 11.5303 4.46967L11 5ZM9.53033 2.46967C9.23744 2.17678 8.76256 2.17678 8.46967 2.46967C8.17678 2.76256 8.17678 3.23744 8.46967 3.53033L9.53033 2.46967ZM9.5 18.25H9.00028V19.75H9.5V18.25ZM9 5.75H11V4.25H9V5.75ZM11.5303 4.46967L9.53033 2.46967L8.46967 3.53033L10.4697 5.53033L11.5303 4.46967ZM1.25 12C1.25 16.2802 4.72011 19.75 9.00028 19.75V18.25C5.54846 18.25 2.75 15.4517 2.75 12H1.25ZM2.75 12C2.75 8.54822 5.54822 5.75 9 5.75V4.25C4.71979 4.25 1.25 7.71979 1.25 12H2.75Z" fill="currentColor" />' +
    '<path d="M13 19V18.25C12.6967 18.25 12.4232 18.4327 12.3071 18.713C12.191 18.9932 12.2552 19.3158 12.4697 19.5303L13 19ZM14.4697 21.5303C14.7626 21.8232 15.2374 21.8232 15.5303 21.5303C15.8232 21.2374 15.8232 20.7626 15.5303 20.4697L14.4697 21.5303ZM14.5 4.25C14.0858 4.25 13.75 4.58579 13.75 5C13.75 5.41421 14.0858 5.75 14.5 5.75V4.25ZM15 18.25H13V19.75H15V18.25ZM12.4697 19.5303L14.4697 21.5303L15.5303 20.4697L13.5303 18.4697L12.4697 19.5303ZM14.5 5.75H15V4.25H14.5V5.75ZM21.25 12C21.25 15.4518 18.4518 18.25 15 18.25V19.75C19.2802 19.75 22.75 16.2802 22.75 12H21.25ZM22.75 12C22.75 7.71979 19.2802 4.25 15 4.25V5.75C18.4518 5.75 21.25 8.54822 21.25 12H22.75Z" fill="currentColor" />' +
    '<path d="M10.5 11.5L12 10V14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>';

  const isOne = state.repeatMode === "one";
  const svgContent = isOne ? repeatOneIconSVG : repeatIconSVG;

  const repeatTooltip =
    state.repeatMode === "one"
      ? "Repeat one"
      : state.repeatMode === "all"
        ? "Repeat all"
        : "Repeat";

  const btn = $("repeat-btn");
  if (!btn) return;
  btn.classList.toggle("active", state.repeatMode !== "off");
  btn.classList.toggle("repeat-one", isOne);
  btn.style.color = state.repeatMode === "off" ? "" : "var(--green)";
  btn.setAttribute("data-tooltip", repeatTooltip);
  const btnSvg = btn.querySelector("svg");
  if (btnSvg) btnSvg.innerHTML = svgContent;

  const ovBtn = $("ov-repeat-btn");
  if (ovBtn) {
    ovBtn.classList.toggle("active", state.repeatMode !== "off");
    ovBtn.classList.toggle("repeat-one", isOne);
    ovBtn.style.color = state.repeatMode === "off" ? "" : "var(--green)";
    ovBtn.setAttribute("data-tooltip", repeatTooltip);
    const ovSvg = ovBtn.querySelector("svg");
    if (ovSvg) ovSvg.innerHTML = svgContent;
  }
}

function _toggleShuffle() {
  state.shuffleEnabled = !state.shuffleEnabled;
  $("shuffle-btn")?.classList.toggle("active", state.shuffleEnabled);
  $("ov-shuffle-btn")?.classList.toggle("active", state.shuffleEnabled);
  if (state.shuffleEnabled && state.queue.length > 1) {
    const currentTrack = state.queue[state.queueIndex];
    const beforeCurrent = state.queue.slice(0, state.queueIndex);
    const afterCurrent = state.queue.slice(state.queueIndex + 1);
    const rest = [...beforeCurrent, ...afterCurrent].sort(
      () => Math.random() - 0.5,
    );
    state.queue = [currentTrack, ...rest];
    state.queueIndex = 0;
  }
  saveSetting("shuffle", state.shuffleEnabled);
}

function _cycleRepeatMode() {
  const modes = ["off", "all", "one"];
  const idx = (modes.indexOf(state.repeatMode) + 1) % modes.length;
  _applyRepeatMode(modes[idx]);
}

function _setRepeatMode(mode) {
  _applyRepeatMode(state.repeatMode === mode ? "off" : mode);
}

function _applyRepeatMode(mode) {
  state.repeatMode = mode;
  if (state.repeatMode === "all" && state.currentTrack) {
    const sorted = state.filteredTracks.length
      ? state.filteredTracks
      : state.tracks;
    const currentIdx = sorted.findIndex((t) => t.id === state.currentTrack.id);
    if (currentIdx >= 0) {
      const after = sorted.slice(currentIdx);
      const before = sorted.slice(0, currentIdx);
      state.queue = [...after, ...before];
      state.queueIndex = 0;
    }
  }
  _updateRepeatButton();
  saveSetting("repeatMode", state.repeatMode);
}

function _updatePlayPauseIcon(playing) {
  document.body.classList.toggle("is-playing", playing);
  const pauseIcon =
    '<rect x="6.5" y="4" width="3" height="16" rx="1.5" ry="1.5"/><rect x="14.5" y="4" width="3" height="16" rx="1.5" ry="1.5"/>';
  const playIcon =
    '<path d="M6 4l12 8-12 8V4z" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
  const icon = playing ? pauseIcon : playIcon;
  $("play-icon").innerHTML = icon;
  $("ov-play-icon").innerHTML = icon;
  // Sync playlist card play buttons
  const cardPlayBtns = document.querySelectorAll(".playlist-cover-play-btn");
  cardPlayBtns.forEach((btn) => {
    const svg = btn.querySelector("svg");
    if (!svg) return;
    const isActive = btn.dataset.playlistId === state.playingPlaylistId;
    svg.innerHTML = isActive && playing ? pauseIcon : playIcon;
  });
  // Pause/resume EQ bars
  // v1.0.9: The CSS now gates the animation behind .is-playing on the
  // row, so we don't need to set animationPlayState manually. But we
  // keep this for backward compat with any rows that don't have the
  // is-playing class yet (e.g. during the brief window between
  // updateActiveTrackRows and _updatePlayPauseIcon).
  $$(".eq-bar").forEach((b) => {
    b.style.animationPlayState =
      playing && b.closest(".discovery-track-row")
        ? ""
        : playing
          ? "running"
          : "paused";
  });
  // v1.0.9: Toggle is-playing on all active rows so the CSS animation
  // gate works. This covers both .track-row and .playlist-song-row.
  document
    .querySelectorAll(".track-row.active, .playlist-song-row.active")
    .forEach((row) => {
      row.classList.toggle("is-playing", playing);
    });
  // Pause/resume EQ icon overlay (dim when paused)
  $$(".eq-icon").forEach((eq) => {
    eq.style.opacity = eq.closest(".discovery-track-row")
      ? ""
      : playing
        ? "1"
        : "0.5";
  });
  // Pause indicator on now-playing cover art
  const npArt = $("np-art");
  if (npArt) npArt.classList.toggle("paused", !playing);
  const ovArt = $("ov-art");
  if (ovArt) ovArt.classList.toggle("paused", !playing);
  // Sync scroll pill EQ animation
  const pillArt = document.getElementById("scroll-pill-art");
  if (pillArt) pillArt.classList.toggle("playing", playing);
}

// ─── Now Playing Bar ─────────────────────────────────────────────
function _wireNowPlaying() {
  // Float card: tap to open overlay, tap art area to play/pause
  $("np-float-card")?.addEventListener("click", (e) => {
    if (e.target.closest("#np-float-art")) {
      togglePlayPause();
    } else {
      openOverlay();
    }
  });

  $("play-btn").addEventListener("click", () => togglePlayPause());
  $("prev-btn").addEventListener("click", () => playPrevious());
  $("next-btn").addEventListener("click", () => playNext());

  // Shuffle toggle
  $("shuffle-btn").addEventListener("click", () => _toggleShuffle());

  // Repeat toggle: off → all → one → off
  $("repeat-btn").addEventListener("click", () => _cycleRepeatMode());

  // Heart/Like
  $("heart-btn").addEventListener("click", toggleFavorite);

  // Progress bar seeking
  const npCanvas = $("squiggly-canvas");
  wireSeekCanvas(npCanvas, squigglyNP);

  // Duration toggle: total time ↔ remaining time
  $("np-time-total")?.addEventListener("click", toggleRemainingTime);

  // np-left click → open overlay
  $("np-left").addEventListener("click", openOverlay);
}

function seekFromPointer(canvas, e, squiggly) {
  // BUGFIX: The previous version read `audioEngine.getDuration()` and bailed
  // (return null) if it was falsy — but `0` is falsy, and so is `NaN` (after
  // the original `|| 0` coercion in getDuration). This meant that for any
  // track whose duration wasn't yet known (metadata not loaded) or whose
  // `nova-media://` byte-range response arrived without Content-Length,
  // every click on the squiggly bar silently did nothing.
  //
  // Now we read the raw duration. If it's a positive finite number, we
  // compute `pct * duration` as the seek target. If it's NaN or Infinity
  // (rare but possible), we still proceed — the new AudioEngine.seek()
  // handles those cases gracefully and clamps to a safe upper bound.
  const duration = audioEngine.getDuration();
  const hasFiniteDuration = isFinite(duration) && duration > 0;
  if (!canvas) return null;

  const rect = canvas.getBoundingClientRect();
  if (!rect || rect.width <= 0) return null;

  const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));

  // Compute nextTime only if we have a finite duration. If not, we still
  // update the visual progress so the user gets feedback, and we send a
  // relative seek (pct of the unknown total) which AudioEngine.seek()
  // will reject safely if needed.
  const nextTime = hasFiniteDuration ? pct * duration : 0;

  if (squiggly) squiggly.setProgress(pct);
  if (canvas.id === "squiggly-canvas" && squigglyOV)
    squigglyOV.setProgress(pct);
  if (canvas.id === "ov-squiggly-canvas" && squigglyNP)
    squigglyNP.setProgress(pct);
  updateProgressText(nextTime, hasFiniteDuration ? duration : 0);
  return { pct, nextTime, hasFiniteDuration };
}

function wireSeekCanvas(canvas, squiggly) {
  if (!canvas) return;
  // Hover tooltip: time at cursor
  let _tip = document.getElementById("seek-hover-tip");
  if (!_tip) {
    _tip = document.createElement("div");
    _tip.id = "seek-hover-tip";
    _tip.className = "seek-hover-tip";
    document.body.appendChild(_tip);
  }
  canvas.addEventListener("pointermove", (e) => {
    const d = audioEngine.getDuration();
    const rc = canvas.getBoundingClientRect();
    if (!(isFinite(d) && d > 0) || rc.width <= 0) return;
    const pct = Math.max(0, Math.min(1, (e.clientX - rc.left) / rc.width));
    _tip.textContent = formatTime(pct * d);
    _tip.style.left =
      Math.max(28, Math.min(window.innerWidth - 28, e.clientX)) + "px";
    _tip.style.top = rc.top - 6 + "px";
    _tip.classList.add("show");
  });
  canvas.addEventListener("pointerleave", () => _tip.classList.remove("show"));
  let pendingSeekTime = null;
  let pendingSeekPct = null;
  let pendingHasFiniteDuration = false;
  let seekCommitted = false;

  // BUGFIX (v3): The v2 patch added a `click` safety-net handler and a
  // document-level `pointerup` safety net. Both of these caused the seek
  // to fire TWICE in some cases — once on pointerup and again on click —
  // and the second seek used a stale `pendingSeekTime` that was sometimes
  // 0 (if the click position differed slightly from the pointerup position
  // due to sub-pixel rounding). This was a contributing factor to
  // "drag to seek → song restarts".
  //
  // We now use a single, clean pointer-events flow with NO click handler
  // and NO document-level safety net. Pointer capture ensures we get the
  // pointerup event even if the user releases outside the canvas.
  //
  // Additionally, `isSeeking` is kept `true` for a brief grace period
  // AFTER the seek is committed, so that timeupdate events firing with
  // the old currentTime (before the seek completes) don't reset the
  // squiggly visually. This was the OTHER contributing factor to the
  // "song restarts" visual bug.

  let seekGraceTimer = null;

  const beginSeekGrace = () => {
    // Keep isSeeking true for 800ms after committing the seek, so that
    // timeupdate events with the OLD currentTime don't visually reset
    // the squiggly. The audio element fires `seeked` when the seek
    // actually completes — we clear the grace period early on that event.
    clearTimeout(seekGraceTimer);
    isSeeking = true;
    seekGraceTimer = setTimeout(() => {
      isSeeking = false;
    }, 800);
  };

  const commitSeek = () => {
    if (seekCommitted) return;
    seekCommitted = true;
    let seekTarget = null;
    if (pendingSeekTime !== null && pendingHasFiniteDuration) {
      seekTarget = pendingSeekTime;
    } else if (pendingSeekPct !== null) {
      // Duration was unknown at drag time — recompute now in case
      // metadata has loaded since.
      const dur = audioEngine.getDuration();
      if (isFinite(dur) && dur > 0) {
        seekTarget = pendingSeekPct * dur;
      }
    }
    pendingSeekTime = null;
    pendingSeekPct = null;
    if (seekTarget !== null && seekTarget >= 0) {
      audioEngine.seek(seekTarget);
      // Begin the grace period so timeupdate events don't visually
      // reset the squiggly while the seek is in flight.
      beginSeekGrace();
    }
  };

  canvas.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    // Clear any pending grace timer from a previous seek
    clearTimeout(seekGraceTimer);
    isSeeking = true;
    _seekBarActive = canvas;
    seekCommitted = false;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch (_) {
      // setPointerCapture can throw on some platforms — non-fatal.
    }
    const result = seekFromPointer(canvas, e, squiggly);
    if (result) {
      pendingSeekTime = result.nextTime;
      pendingSeekPct = result.pct;
      pendingHasFiniteDuration = result.hasFiniteDuration;
    }
  });

  canvas.addEventListener("pointermove", (e) => {
    if (!isSeeking || seekCommitted) return;
    const result = seekFromPointer(canvas, e, squiggly);
    if (result) {
      pendingSeekTime = result.nextTime;
      pendingSeekPct = result.pct;
      pendingHasFiniteDuration = result.hasFiniteDuration;
    }
  });

  canvas.addEventListener("pointerup", (e) => {
    if (!seekCommitted) {
      commitSeek();
    }
    // NOTE: isSeeking is NOT set to false here — the grace period
    // handles that. This prevents timeupdate events from resetting
    // the squiggly while the seek is still in flight.
    if (canvas.hasPointerCapture && canvas.hasPointerCapture(e.pointerId)) {
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch (_) {
        // ignore
      }
    }
  });

  canvas.addEventListener("pointercancel", () => {
    // Pointer was cancelled — commit whatever seek was in flight so the
    // user's intent isn't lost, then start the grace period.
    if (!seekCommitted) {
      commitSeek();
    }
  });

  // Listen for the audio element's `seeked` event to clear the grace
  // period early. This fires when the seek actually completes, so we
  // can safely re-enable timeupdate-driven visual updates.
  audioEngine.on("seeked", () => {
    clearTimeout(seekGraceTimer);
    isSeeking = false;
  });
}

// Tracks which seek bar (if any) was last interacted with, so ArrowLeft/Right
// can adjust volume (per the Help docs). This flag is set by wireSeekCanvas
// on pointerdown and consumed by the unified keydown handler at the top of
// this file. It is intentionally kept here, separate from the keydown logic,
// because the seek canvas wiring lives further down.
let _seekBarActive = null;

// ─── Overlay ──────────────────────────────────────────────────────
function _wireOverlay() {
  $("np-overlay-close").addEventListener("click", closeOverlay);
  // NOTE: Escape and F11 to close the overlay are now handled by the
  // unified global keydown listener at the top of this file. We no longer
  // register a duplicate Escape listener here — it caused double-fire
  // when both the global handler and this one called closeOverlay().

  $("ov-play-btn").addEventListener("click", () => togglePlayPause());
  $("ov-prev-btn").addEventListener("click", () => playPrevious());
  $("ov-next-btn").addEventListener("click", () => playNext());

  // Shuffle toggle
  $("ov-shuffle-btn").addEventListener("click", () => _toggleShuffle());

  // Repeat toggle: off → all → one → off
  $("ov-repeat-btn").addEventListener("click", () => _cycleRepeatMode());

  $("ov-heart-btn").addEventListener("click", toggleFavorite);

  // Overlay progress seeking
  const ovCanvas = $("ov-squiggly-canvas");
  wireSeekCanvas(ovCanvas, squigglyOV);

  // Lyrics expand button → open overlay
  $("lyrics-expand-btn")?.addEventListener("click", openOverlay);

  // Overlay pencil → open lyrics editor
  $("ov-lyrics-edit-btn")?.addEventListener("click", () => openLyricsEditor());

  // Duration toggle: total time ↔ remaining time
  $("ov-time-total")?.addEventListener("click", toggleRemainingTime);
}

function openOverlay() {
  state.overlayOpen = true;
  $("np-overlay").classList.add("open");
  document.body.classList.add("overlay-visible");
  document.body.style.overflow = "hidden";
  window.novaAPI.invoke("window:set-overlay-chrome", true);
  _buildOverlayLyrics();
}

function closeOverlay() {
  state.overlayOpen = false;
  $("np-overlay").classList.remove("open");
  document.body.classList.remove("overlay-visible");
  document.body.style.overflow = "";
  window.novaAPI.invoke("window:set-overlay-chrome", false);
}

// ─── Auto-Updater Notifications ───────────────────────────────────
// Listens for autoUpdater events forwarded from the main process
// and shows non-intrusive toast notifications or dialogs.
let _updateDownloaded = false;

// ── Silent background update check ────────────────────────────────
// Runs once, 45 seconds after startup. Non-intrusive: only shows a
// toast if a newer version exists AND either this version was never
// shown before OR it's been more than 24 h since the last check.
// The user is never nagged about a version they've already seen today.
async function _silentUpdateCheck() {
  if (!window.novaAPI) return;
  try {
    const IDB_KEY_LAST_CHECKED = "update::last-checked";
    const IDB_KEY_LAST_NOTIFIED = "update::last-notified-version";
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;

    // Don't re-check within the same 24-hour window
    const lastChecked = await _idbGet(IDB_KEY_LAST_CHECKED);
    if (lastChecked && Date.now() - lastChecked < ONE_DAY_MS) return;

    const result = await window.novaAPI.invoke("app:check-update");
    _idbSet(IDB_KEY_LAST_CHECKED, Date.now());

    if (!result || !result.success || !result.hasUpdate) return;

    // Don't re-show a toast for a version the user already saw
    const lastNotified = await _idbGet(IDB_KEY_LAST_NOTIFIED);
    if (lastNotified === result.latestVersion) return;

    // Save that we've notified about this version
    _idbSet(IDB_KEY_LAST_NOTIFIED, result.latestVersion);

    _showUpdateToast(
      `NovaTune ${result.latestVersion} is available`,
      `You're on ${result.currentVersion} — click to update`,
      () => {
        const navItems = document.querySelectorAll(".nav-item");
        if (navItems) navItems.forEach((n) => n.classList.remove("active"));
        state.activeNavSection = "help";
        if (typeof _navigateTo === "function") _navigateTo("help");
        setTimeout(() => {
          const area = document.getElementById("track-area");
          if (area) area.scrollTop = area.scrollHeight;
        }, 150);
      },
    );
  } catch (_) {
    // Fail silently — background check should never surface errors
  }
}

function _wireAutoUpdater() {
  if (!window.novaAPI) return;

  // Fire the silent check 45 s after startup — late enough that the app
  // is fully loaded and the user has settled in, early enough to be useful.
  setTimeout(_silentUpdateCheck, 45_000);

  // When autoUpdater finds an update on launch, downloading starts automatically
  window.novaAPI.on("update:available", async (info) => {
    _showUpdateToast(
      `A new version is now available`,
      `Version ${info.version} is ready to download`,
      () => {
        // Navigate to help section
        const navItems = document.querySelectorAll(".nav-item");
        if (navItems) navItems.forEach((n) => n.classList.remove("active"));
        state.activeNavSection = "help";
        if (typeof _navigateTo === "function") _navigateTo("help");

        // Scroll to bottom
        setTimeout(() => {
          const area = document.getElementById("track-area");
          if (area) area.scrollTop = area.scrollHeight;
        }, 150);
      },
    );
  });

  // When download completes, prompt to restart
  window.novaAPI.on("update:downloaded", async () => {
    _updateDownloaded = true;
    const ok = await showAppDialog({
      title: "Update Ready!",
      message:
        "A new version of NovaTune has been downloaded. Restart now to install?",
      confirmText: "Restart & Install",
      cancelText: "Later",
    });
    if (ok) {
      await window.novaAPI.invoke("app:install-update");
    }
  });

  // Show download progress on the check-update button if visible
  window.novaAPI.on("update:download-progress", (progress) => {
    const updateBtn = document.getElementById("help-check-update-btn");
    if (updateBtn && !updateBtn.disabled) return; // only show if user initiated
    if (updateBtn) {
      updateBtn.innerHTML = `<span style="font-size:11px;">${Math.round(progress.percent)}%</span>`;
    }
  });

  window.novaAPI.on("update:error", (info) => {
    console.warn("[autoUpdater] Error:", info.message);
  });
}

/**
 * Show a non-blocking update toast at the bottom of the screen.
 * Returns the toast element so callers can dismiss it.
 */
function _showUpdateToast(title, subtitle, onClick) {
  const existing = document.getElementById("update-toast");
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.id = "update-toast";
  toast.style.cssText = `
    position:fixed; top:20px; left:50%; transform:translateX(-50%);
    background:var(--surface); border:1px solid var(--green);
    border-radius:12px; padding:12px 20px; display:flex; align-items:center; gap:12px;
    z-index:10000; cursor:pointer; box-shadow:0 8px 24px rgba(0,0,0,0.4);
    animation:slideDown 0.3s ease;
  `;
  toast.innerHTML = `
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--green)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>
    </svg>
    <div>
      <div style="font-weight:600;font-size:13px;color:var(--text-primary);">${title}</div>
      <div style="font-size:11px;color:var(--text-secondary);margin-top:2px;">${subtitle}</div>
    </div>
  `;
  if (onClick) toast.addEventListener("click", onClick);
  document.body.appendChild(toast);

  // Auto-dismiss after 15 seconds
  setTimeout(() => {
    if (toast.isConnected) {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 0.3s";
      setTimeout(() => toast.remove(), 300);
    }
  }, 15000);

  return toast;
}

// ─── Volume ───────────────────────────────────────────────────────
// v1.1.0 — Debounced volume persistence. Saves the user's volume choice
// to settings.json (via IPC) when volumePersistMode === "persist".
// Debounced 400ms so dragging the slider doesn't thrash IPC writes.
let _volumeSaveTimer = null;
function _persistVolumeDebounced() {
  // Only persist if mode is "persist" — in "safe" mode the saved volume
  // is intentionally NOT updated so the safe value remains canonical.
  const mode = state.settings.volumePersistMode || "persist";
  if (mode !== "persist") return;
  clearTimeout(_volumeSaveTimer);
  _volumeSaveTimer = setTimeout(() => {
    try {
      saveSetting("volume", state.volume);
    } catch (_) {}
  }, 400);
}

function _wireVolume() {
  const volBar = $("vol-bar");
  if (!volBar) return;
  const volGroup = volBar?.closest(".vol-group");
  let volumeCloseTimer = null;
  const keepVolumeOpen = () => {
    if (!volGroup) return;
    clearTimeout(volumeCloseTimer);
    volGroup.classList.add("volume-open");
  };
  const releaseVolumeOpen = (delay = 600) => {
    if (!volGroup) return;
    clearTimeout(volumeCloseTimer);
    volumeCloseTimer = setTimeout(() => {
      volGroup.classList.remove("volume-open");
    }, delay);
  };
  const applyVolume = (value) => {
    state.volume = Math.max(0, Math.min(1, value));
    audioEngine.setVolume(state.volume);
    updateVolumeUi();
    // v1.1.0 — Persist volume to settings (debounced, respects volumePersistMode).
    _persistVolumeDebounced();
  };
  const volumeFromEvent = (e) => {
    const rect = volBar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    applyVolume(pct);
  };

  let _volDragging = false;

  volGroup?.addEventListener("mouseenter", keepVolumeOpen);
  volGroup?.addEventListener("mouseleave", () => {
    if (!_volDragging) releaseVolumeOpen(900);
  });
  volBar.addEventListener("click", volumeFromEvent);
  volBar.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    _volDragging = true;
    keepVolumeOpen();
    volBar.setPointerCapture(e.pointerId);
    volumeFromEvent(e);
  });
  volBar.addEventListener("pointermove", (e) => {
    if (e.buttons === 1) volumeFromEvent(e);
  });
  volBar.addEventListener("pointerup", () => {
    _volDragging = false;
    releaseVolumeOpen(900);
  });
  volBar.addEventListener("pointercancel", () => {
    _volDragging = false;
    releaseVolumeOpen(300);
  });
  $("vol-btn").addEventListener("wheel", (e) => {
    e.preventDefault();
    applyVolume(state.volume + (e.deltaY < 0 ? 0.05 : -0.05));
  });
  volBar.addEventListener("wheel", (e) => {
    e.preventDefault();
    applyVolume(state.volume + (e.deltaY < 0 ? 0.05 : -0.05));
  });

  $("vol-btn").addEventListener("click", () => {
    if (state.volume > 0) {
      state._prevVolume = state.volume;
      state.volume = 0;
    } else {
      state.volume = state._prevVolume || 0.5;
    }
    applyVolume(state.volume);
  });

  // Overlay volume button handlers
  const ovVolBtn = $("ov-vol-btn");
  if (ovVolBtn) {
    ovVolBtn.addEventListener("wheel", (e) => {
      e.preventDefault();
      applyVolume(state.volume + (e.deltaY < 0 ? 0.05 : -0.05));
    });
    ovVolBtn.addEventListener("click", () => {
      if (state.volume > 0) {
        state._prevVolume = state.volume;
        state.volume = 0;
      } else {
        state.volume = state._prevVolume || 0.5;
      }
      applyVolume(state.volume);
    });
  }

  // Overlay vol-bar drag support
  const ovVolBar = $("ov-vol-bar");
  if (ovVolBar) {
    const ovVolumeFromEvent = (e) => {
      const rect = ovVolBar.getBoundingClientRect();
      const pct = Math.max(
        0,
        Math.min(1, (e.clientX - rect.left) / rect.width),
      );
      applyVolume(pct);
    };
    let _ovVolDragging = false;
    ovVolBar.addEventListener("click", ovVolumeFromEvent);
    ovVolBar.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      _ovVolDragging = true;
      ovVolBar.setPointerCapture(e.pointerId);
      ovVolumeFromEvent(e);
    });
    ovVolBar.addEventListener("pointermove", (e) => {
      if (e.buttons === 1) ovVolumeFromEvent(e);
    });
    ovVolBar.addEventListener("pointerup", () => {
      _ovVolDragging = false;
    });
    ovVolBar.addEventListener("pointercancel", () => {
      _ovVolDragging = false;
    });
    ovVolBar.addEventListener("wheel", (e) => {
      e.preventDefault();
      applyVolume(state.volume + (e.deltaY < 0 ? 0.05 : -0.05));
    });
  }
}

function updateVolumeUi() {
  const volFill = $("vol-fill");
  const volBar = $("vol-bar");
  if (volFill) volFill.style.width = state.volume * 100 + "%";
  if (volBar) volBar.style.setProperty("--vol-pct", state.volume * 100 + "%");

  // Update overlay vol-fill
  const ovVolFill = $("ov-vol-fill");
  if (ovVolFill) ovVolFill.style.width = state.volume * 100 + "%";

  // Update main volume button
  const volBtn = $("vol-btn");
  if (volBtn) {
    const muted = state.volume === 0;
    volBtn.setAttribute("data-tooltip", muted ? "Muted" : "Mute");
    volBtn.setAttribute("aria-label", muted ? "Muted" : "Mute");
    volBtn.innerHTML = muted
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <line x1="23" y1="9" x2="17" y2="15" />
          <line x1="17" y1="9" x2="23" y2="15" />
        </svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
        </svg>`;
  }

  // Update overlay volume button
  const ovVolBtn = $("ov-vol-btn");
  if (ovVolBtn) {
    const muted = state.volume === 0;
    ovVolBtn.setAttribute("data-tooltip", muted ? "Muted" : "Volume");
    ovVolBtn.setAttribute("aria-label", muted ? "Muted" : "Volume");
    ovVolBtn.innerHTML = muted
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <line x1="23" y1="9" x2="17" y2="15" />
          <line x1="17" y1="9" x2="23" y2="15" />
        </svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
        </svg>`;
  }
}

let _lastProgressCur = 0;
let _lastProgressDur = 0;

function updateProgressText(cur, dur) {
  if (typeof cur === "number" && isFinite(cur)) _lastProgressCur = cur;
  if (typeof dur === "number" && isFinite(dur)) _lastProgressDur = dur;

  const validCur = isFinite(_lastProgressCur)
    ? Math.max(0, _lastProgressCur)
    : 0;
  const validDur =
    isFinite(_lastProgressDur) && _lastProgressDur > 0 ? _lastProgressDur : 0;

  const curFormatted = formatTime(validCur);
  const totalFormatted = state.showRemainingTime
    ? `-${formatTime(Math.max(0, validDur - validCur))}`
    : formatTime(validDur);

  const npCur = $("np-time-current");
  const npTotal = $("np-time-total");
  if (npCur) npCur.textContent = curFormatted;
  if (npTotal) {
    npTotal.textContent = totalFormatted;
    npTotal.title = state.showRemainingTime
      ? "Remaining time (click to show total)"
      : "Total duration (click to show remaining)";
  }

  const ovCur = $("ov-time-current");
  const ovTotal = $("ov-time-total");
  if (ovCur) ovCur.textContent = curFormatted;
  if (ovTotal) {
    ovTotal.textContent = totalFormatted;
    ovTotal.title = state.showRemainingTime
      ? "Remaining time (click to show total)"
      : "Total duration (click to show remaining)";
  }
}

function toggleRemainingTime() {
  state.showRemainingTime = !state.showRemainingTime;
  saveSetting("showRemainingTime", state.showRemainingTime);
  updateProgressText(_lastProgressCur, _lastProgressDur);
}

function startSmoothProgress(cur, dur) {
  // BUGFIX (v3): Use isFinite checks instead of `|| 0` coercion so that
  // NaN duration (common during seeks and nova-media:// byte-range loads)
  // doesn't collapse to 0 and reset the smooth-progress baseline.
  smoothProgressBaseTime = isFinite(cur) ? cur : 0;
  smoothProgressBasePerf = performance.now();
  smoothProgressDuration = isFinite(dur) && dur > 0 ? dur : 0;
  if (!smoothProgressRaf)
    smoothProgressRaf = requestAnimationFrame(tickSmoothProgress);
}

function tickSmoothProgress(now) {
  smoothProgressRaf = 0;
  if (!state.isPlaying || !smoothProgressDuration || isSeeking) return;
  const cur = Math.min(
    smoothProgressDuration,
    smoothProgressBaseTime + (now - smoothProgressBasePerf) / 1000,
  );
  const pct = smoothProgressDuration > 0 ? cur / smoothProgressDuration : 0;
  if (squigglyNP) squigglyNP.setProgress(pct);
  if (squigglyOV) squigglyOV.setProgress(pct);
  updateProgressText(cur, smoothProgressDuration);
  smoothProgressRaf = requestAnimationFrame(tickSmoothProgress);
}

// ─── Audio Events ─────────────────────────────────────────────────
function _setupAudioEvents() {
  audioEngine.on("timeupdate", (data) => {
    // BUGFIX (v3): `data.duration || 0` collapses NaN → 0, which made
    // `pct = 0` and visually reset the squiggly to the start whenever
    // the audio element's duration was briefly NaN (common during the
    // first few hundred ms of a nova-media:// byte-range response, or
    // during a seek while the browser re-reads metadata). Use isFinite
    // checks instead so NaN duration doesn't produce a zero percentage.
    const cur = isFinite(data.currentTime) ? data.currentTime : 0;
    const dur =
      isFinite(data.duration) && data.duration > 0 ? data.duration : 0;
    const pct = dur > 0 ? cur / dur : 0;

    if (!isSeeking) {
      if (squigglyNP) squigglyNP.setProgress(pct);
      if (squigglyOV) squigglyOV.setProgress(pct);
      updateProgressText(cur, dur);
      startSmoothProgress(cur, dur);
    }

    // Update lyrics
    _updateLyricsHighlight(cur);

    // ── 80% predictive next-track preload ──────────────────────────────────
    // When current track is 80% done, speculatively preload the next track in
    // the queue into the <audio> element. This eliminates HDD seek time on
    // track transition — by the time the track ends, readyState is already >= 3.
    if (dur > 0 && pct >= 0.8 && !state.isPlaying === false) {
      const nextIdx = state.queueIndex + 1;
      if (nextIdx < state.queue.length) {
        const nextTrack = state.queue[nextIdx];
        if (
          nextTrack &&
          nextTrack.id !== _nextTrackPreloadId &&
          audioEngine._isInitialized
        ) {
          _nextTrackPreloadId = nextTrack.id;
          // Use a secondary hidden audio element so we don't clobber the active one
          if (!window._nextTrackAudio) {
            window._nextTrackAudio = new Audio();
            window._nextTrackAudio.preload = "auto";
          }
          // Only preload if AudioEngine is not currently loading something
          if (!audioEngine._isLoading) {
            const nextURL = audioEngine._toMediaURL(nextTrack.filePath);
            if (window._nextTrackAudio.src !== nextURL) {
              window._nextTrackAudio.src = nextURL;
              window._nextTrackAudio.load();
            }
          }
        }
      }
    }
  });

  // When a seek completes, immediately sync the squiggly to the new
  // position so there's no visual gap between the grace period ending
  // and the next timeupdate event.
  audioEngine.on("seeked", (data) => {
    const cur = isFinite(data.currentTime) ? data.currentTime : 0;
    const dur =
      isFinite(data.duration) && data.duration > 0 ? data.duration : 0;
    const pct = dur > 0 ? cur / dur : 0;
    if (squigglyNP) squigglyNP.setProgress(pct);
    if (squigglyOV) squigglyOV.setProgress(pct);
    updateProgressText(cur, dur);
    // Restart the smooth-progress baseline from the seeked position so
    // the animation continues smoothly from the new currentTime.
    startSmoothProgress(cur, dur);
  });

  audioEngine.on("ended", () => {
    _smtcStatus("paused");
    _handleTrackEnd();
  });
  audioEngine.on("play", () => {
    state.isPlaying = true;
    _updatePlayPauseIcon(true);
    if (squigglyNP) squigglyNP.setPlaying(true);
    if (squigglyOV) squigglyOV.setPlaying(true);
    _smtcStatus("playing");
  });
  audioEngine.on("pause", () => {
    state.isPlaying = false;
    if (smoothProgressRaf) {
      cancelAnimationFrame(smoothProgressRaf);
      smoothProgressRaf = 0;
    }
    _updatePlayPauseIcon(false);
    if (squigglyNP) squigglyNP.setPlaying(false);
    if (squigglyOV) squigglyOV.setPlaying(false);
    _smtcStatus("paused");
  });
  audioEngine.on("error", (data) => {
    console.error("Playback error:", data.error, "(code", data.code + ")");

    // BUGFIX (v4): NEVER call playNext() during or immediately after a seek.
    // The AudioEngine now suppresses MEDIA_ERR_ABORTED (code 1) and all
    // errors during _isSeeking, but as a third layer of defense we also
    // check the renderer-side isSeeking flag. If a seek-triggered error
    // somehow slips through, we must NOT reload the track — that's what
    // was causing "drag to seek → song restarts".
    if (isSeeking) {
      console.warn("[error] Suppressed during active seek — ignoring.");
      return;
    }

    // Only handle mid-playback errors here (e.g. network drop during play).
    // Load-phase errors are already caught by playTrack()'s own try/catch
    // which increments consecutiveFailures and calls playNext() — the
    // _isLoading gate in AudioEngine prevents _emit("error") during load,
    // so this handler will never double-fire for load failures.
    if (data.code === 3 || data.code === 4) _skipBroken();
    else if (state.currentTrack) _retryTrack(state.currentTrack);
  });
}

// ─── Lyrics Editor ────────────────────────────────────────────────
let _leActiveTab = "search";
let _lePendingLyrics = null; // { plain, synced } ready to save

function openLyricsEditor() {
  const modal = $("lyrics-editor-modal");
  if (!modal) return;
  const track = state.currentTrack;
  const nameEl = $("le-track-name");
  if (nameEl) {
    const dur = track ? formatTime(track.duration) : "";
    nameEl.textContent = track
      ? `${track.title || "Unknown"} — ${getArtistText(track)}${dur ? ` · ${dur}` : ""}`
      : "No track playing";
  }
  // Pre-fill search fields with current track
  if (track) {
    const titleInput = $("le-search-title");
    const artistInput = $("le-search-artist");
    if (titleInput) titleInput.value = track.title || "";
    if (artistInput)
      artistInput.value = Array.isArray(track.artist)
        ? track.artist[0]
        : track.artist || "";
  }
  // Reset status
  _setSaveStatus("");
  _lePendingLyrics = null;
  _leShowTab("search");
  modal.classList.add("open");
}

function closeLyricsEditor() {
  const modal = $("lyrics-editor-modal");
  if (modal) modal.classList.remove("open");
  _lePendingLyrics = null;
}

function _leShowTab(tab) {
  _leActiveTab = tab;
  $$(".le-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.leTab === tab);
  });
  $$(".le-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `le-panel-${tab}`);
  });
}

function _setSaveStatus(msg, type) {
  const el = $("le-save-status");
  if (!el) return;
  el.textContent = msg;
  el.className = "le-save-status" + (type ? ` le-status-${type}` : "");
}

function _wireLyricsEditor() {
  const modal = $("lyrics-editor-modal");
  if (!modal) return;

  // Close
  $("lyrics-editor-close")?.addEventListener("click", closeLyricsEditor);
  $("lyrics-editor-backdrop")?.addEventListener("click", closeLyricsEditor);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modal.classList.contains("open"))
      closeLyricsEditor();
  });

  // Tabs
  $$(".le-tab").forEach((btn) => {
    btn.addEventListener("click", () => _leShowTab(btn.dataset.leTab));
  });

  // ── Search tab ──
  $("le-search-btn")?.addEventListener("click", _leSearch);
  $("le-search-title")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") _leSearch();
  });
  $("le-search-artist")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") _leSearch();
  });

  // ── File tab ──
  const fileInput = $("le-file-input");
  const fileDrop = $("le-file-drop");
  fileDrop?.addEventListener("click", () => fileInput?.click());
  fileInput?.addEventListener("change", () => {
    const f = fileInput.files?.[0];
    if (f) _leLoadFile(f);
  });
  fileDrop?.addEventListener("dragover", (e) => {
    e.preventDefault();
    fileDrop.classList.add("dragover");
  });
  fileDrop?.addEventListener("dragleave", () =>
    fileDrop.classList.remove("dragover"),
  );
  fileDrop?.addEventListener("drop", (e) => {
    e.preventDefault();
    fileDrop.classList.remove("dragover");
    const f = e.dataTransfer.files?.[0];
    if (f) _leLoadFile(f);
  });

  // ── Footer ──
  $("le-save-btn")?.addEventListener("click", _leSave);
  $("le-clear-btn")?.addEventListener("click", _leClear);
}

async function _leSearch() {
  const title = $("le-search-title")?.value.trim();
  const artist = $("le-search-artist")?.value.trim();
  if (!title) {
    _setSearchStatus("Enter a track title to search.", "warn");
    return;
  }
  _setSearchStatus("Searching LRCLIB…", "");
  $("le-search-results").innerHTML = "";

  try {
    const res = await window.novaAPI.invoke("lyrics:search-online", {
      title,
      artist: artist || "",
    });
    if (!res.success) {
      const isTimeout =
        res.error && res.error.toLowerCase().includes("timed out");
      _setSearchStatus(
        isTimeout
          ? "LRCLIB is slow right now — retried 3 times. Try again in a moment."
          : `Search failed: ${res.error}`,
        "error",
      );
      return;
    }
    const results = res.results || [];
    if (!results.length) {
      _setSearchStatus("No results found. Try adjusting the query...", "warn");
      return;
    }
    _setSearchStatus(
      `${results.length} result${results.length > 1 ? "s" : ""} found`,
      "ok",
    );
    _renderSearchResults(results);
  } catch (err) {
    _setSearchStatus(`Search failed: ${err.message}`, "error");
  }
}

function _setSearchStatus(msg, type) {
  const el = $("le-search-status");
  if (!el) return;
  el.textContent = msg;
  el.className = "le-search-status" + (type ? ` le-status-${type}` : "");
}

function _renderSearchResults(results) {
  const container = $("le-search-results");
  container.innerHTML = "";
  const trackDur = state.currentTrack?.duration || 0;
  results.slice(0, 20).forEach((item) => {
    const card = document.createElement("div");
    card.className = "le-result-card";
    const hasSynced = !!item.syncedLyrics;
    const hasPlain = !!item.plainLyrics;
    const itemDur = item.duration || 0;
    const durStr = itemDur ? formatTime(itemDur) : "";
    const durDiff = trackDur && itemDur ? Math.abs(trackDur - itemDur) : 999;
    const durMatch = durDiff <= 2;
    card.innerHTML = `
      <div class="le-result-meta">
        <span class="le-result-title">${escapeHtml(item.trackName || "")}</span>
        <span class="le-result-artist">${escapeHtml(item.artistName || "")}${item.albumName && item.albumName !== "null" ? ` · ${escapeHtml(item.albumName)}` : ""}</span>
      </div>
      <div class="le-result-badges">
        ${hasSynced ? '<span class="le-badge le-badge-synced">Synced</span>' : ""}
        ${hasPlain && !hasSynced ? '<span class="le-badge">Plain</span>' : ""}
        ${item.instrumental ? '<span class="le-badge le-badge-inst">Instrumental</span>' : ""}
        ${durStr ? `<span class="le-badge le-badge-dur${durMatch ? " le-badge-dur-match" : ""}">${durStr}</span>` : ""}
      </div>
      <button class="le-result-use-btn">Use</button>
    `;
    card.querySelector(".le-result-use-btn").addEventListener("click", () => {
      _lePendingLyrics = {
        plain: item.plainLyrics || "",
        synced: item.syncedLyrics || "",
        source: "lrclib",
      };
      _setSaveStatus(
        `Ready: "${item.trackName}" (${hasSynced ? "synced" : "plain"})`,
        "ok",
      );
      container
        .querySelectorAll(".le-result-card")
        .forEach((c) => c.classList.remove("selected"));
      card.classList.add("selected");
    });
    container.appendChild(card);
  });
}

function _leLoadFile(file) {
  const nameEl = $("le-file-name");
  if (nameEl) nameEl.textContent = file.name;
  const reader = new FileReader();
  reader.onload = (e) => {
    const text = e.target.result;
    const area = $("le-file-area");
    if (area) area.value = text;
    const isSynced = /\[\d{1,3}:\d{2}/.test(text);
    _lePendingLyrics = {
      plain: isSynced ? "" : text,
      synced: isSynced ? text : "",
      source: "file",
    };
    _setSaveStatus(
      `File loaded: ${file.name} (${isSynced ? "LRC synced" : "plain text"})`,
      "ok",
    );
  };
  reader.readAsText(file);
}

async function _leSave() {
  // Determine source of lyrics
  let payload = null;

  if (_leActiveTab === "paste") {
    const text = $("le-paste-area")?.value.trim();
    if (!text) {
      _setSaveStatus("Nothing to save — paste some lyrics first.", "warn");
      return;
    }
    const isSynced = /\[\d{1,3}:\d{2}/.test(text);
    payload = {
      plain: isSynced ? "" : text,
      synced: isSynced ? text : "",
      source: "paste",
    };
  } else if (_leActiveTab === "file") {
    if (!_lePendingLyrics) {
      _setSaveStatus("No file loaded yet.", "warn");
      return;
    }
    payload = _lePendingLyrics;
  } else {
    // search tab
    if (!_lePendingLyrics) {
      _setSaveStatus("Select a result first.", "warn");
      return;
    }
    payload = _lePendingLyrics;
  }

  const track = state.currentTrack;
  if (!track) {
    _setSaveStatus("No track is playing.", "warn");
    return;
  }

  _setSaveStatus("Saving…", "");
  try {
    const result = await window.novaAPI.invoke("lyrics:save-to-track", {
      trackId: track.id,
      filePath: track.filePath,
      plain: payload.plain,
      synced: payload.synced,
    });
    if (result && result.success) {
      _setSaveStatus("Saved! Reloading lyrics…", "ok");
      // Re-apply to player
      syncedLyrics = payload.synced ? parseLrcString(payload.synced) : null;
      lyricsData = payload.plain
        ? payload.plain
            .split("\n")
            .filter((l) => l.trim())
            .map((l) => ({ text: l.trim(), time: 0 }))
        : [];
      _updateSyncedBadge(syncedLyrics);
      _renderLyrics($("lyrics-body"));
      if (state.overlayOpen) _buildOverlayLyrics();
      lastActiveIdx = -1;
      setTimeout(closeLyricsEditor, 900);
    } else {
      _setSaveStatus(
        `Save failed: ${result?.error || "Unknown error"}`,
        "error",
      );
    }
  } catch (err) {
    _setSaveStatus(`Save error: ${err.message}`, "error");
  }
}

async function _leClear() {
  const track = state.currentTrack;
  if (!track) return;
  const ok = await showAppDialog({
    title: "Clear lyrics",
    message: "Remove saved lyrics for this track?",
    confirmText: "Clear",
    cancelText: "Keep",
    danger: true,
  });
  if (!ok) return;
  _lePendingLyrics = { plain: "", synced: "", source: "clear" };
  _leSave();
}
let lyricsData = [];
let syncedLyrics = null;
let lastActiveIdx = -1;
let lyricsTrackId = null;
// Task 7: Active Lyrics ±1s timing adjustment. Session-scoped (like most
// desktop players' manual sync nudge) — resets to 0 on every new track
// since a per-track offset is a property of that specific sync data's
// quality/version, not something that should silently carry over and
// mis-sync the next song.
let lyricsOffsetSec = 0;

function _applyLyricsOffsetDelta(deltaSec) {
  lyricsOffsetSec = Math.round((lyricsOffsetSec + deltaSec) * 10) / 10;
  const valueEl = $("lyrics-offset-value");
  if (valueEl) {
    const sign = lyricsOffsetSec > 0 ? "+" : "";
    valueEl.textContent = `${sign}${lyricsOffsetSec.toFixed(1)}s`;
  }
  // Force an immediate re-highlight at the new effective time instead of
  // waiting for the next timeupdate tick, so the nudge feels instant.
  lastActiveIdx = -2; // sentinel guaranteed to differ from any real index
  _updateLyricsHighlight(audioEngine.getCurrentTime());
}

function _resetLyricsOffset() {
  lyricsOffsetSec = 0;
  const valueEl = $("lyrics-offset-value");
  if (valueEl) valueEl.textContent = "0.0s";
}

// ─── Lyrics Prefetch ──────────────────────────────────────────────
// When the user clicks a track, we fire the LRCLIB fetch immediately,
// before playTrack() even starts audio init. By the time audio begins
// playing (~300-800ms later), the lyrics are usually already here.
let _prefetchPromise = null;
let _prefetchTrackId = null;

function prefetchLyrics(track) {
  if (!track) return;
  // Only skip prefetch if synced lyrics are already confirmed present.
  // plainLyrics alone may be raw LRC text that needs online upgrade to SYLT.
  if (track.syncedLyrics) return;
  // Same track already prefetching? Don't duplicate.
  if (_prefetchTrackId === track.id && _prefetchPromise) return;

  _prefetchTrackId = track.id;
  _prefetchPromise = window.novaAPI
    .invoke("lyrics:fetch-online", {
      artist: track.artist,
      title: track.title,
      album: track.album || "",
      duration: track.duration || 0,
    })
    .then((result) => {
      if (_prefetchTrackId !== track.id) return null; // stale
      return result;
    })
    .catch(() => null);
}

function consumePrefetch(track) {
  if (_prefetchTrackId !== track.id || !_prefetchPromise) return null;
  const p = _prefetchPromise;
  _prefetchPromise = null;
  return p;
}

async function _fetchLyrics(track) {
  if (!track) return;
  const lyricsBody = $("lyrics-body");
  lyricsTrackId = track.id;
  syncedLyrics = null;
  lyricsData = [];
  _buildOverlayLyrics();
  lyricsBody.innerHTML =
    '<div class="lyric-line" style="margin-top:30px;">Loading ...</div>';
  lastActiveIdx = -1; // Reset active lyric index
  _resetLyricsOffset();
  _lyricsSyncControlsOpen = false;
  const cachedPlain = track.plainLyrics || "";
  const cachedSynced = track.syncedLyrics || "";
  if (cachedPlain || cachedSynced) {
    syncedLyrics = cachedSynced ? parseLrcString(cachedSynced) : null;
    // If still no synced, try rescuing timestamps out of plainLyrics.
    // LRCLIB sometimes stores LRC-formatted text in plainLyrics when syncedLyrics is absent.
    if (!syncedLyrics && cachedPlain) {
      const rescued = parseLrcString(cachedPlain);
      if (rescued && rescued.length > 0) {
        syncedLyrics = rescued;
        // Promote: store LRC string in syncedLyrics, strip timestamps from plain.
        const lrcStr = rescued
          .map((l) => {
            const m = Math.floor(l.time / 60);
            const sec = Math.floor(l.time % 60);
            const ms = Math.round((l.time % 1) * 1000);
            return `[${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}]${l.text}`;
          })
          .join("\n");
        const cleanPlain = rescued.map((l) => l.text).join("\n");
        track.syncedLyrics = lrcStr;
        track.plainLyrics = cleanPlain;
        // Re-persist so next play hits the correct synced cache path.
        if (track.filePath) {
          window.novaAPI
            .invoke("lyrics:save-to-track", {
              trackId: track.id,
              filePath: track.filePath,
              plain: cleanPlain,
              synced: lrcStr,
            })
            .catch(() => {});
        }
      }
    }
    lyricsData =
      !syncedLyrics && cachedPlain
        ? cachedPlain
            .split("\n")
            .filter((l) => l.trim())
            .map((l) => ({
              text: l
                .trim()
                .replace(/^\[\d{1,3}:\d{2}(?:[.:]\d{2,3})?\]\s*/g, ""),
              time: 0,
            }))
        : [];
    _updateSyncedBadge(syncedLyrics);
    _renderLyrics(lyricsBody);
    if (state.overlayOpen) _buildOverlayLyrics();
    if (syncedLyrics)
      _updateLyricsHighlight(
        audioEngine.getCurrentTime ? audioEngine.getCurrentTime() : 0,
      );
    // If cache only had plain (no synced), still fire online to try upgrading to synced.
    // Don't return — fall through to the progressive loading block below.
    if (syncedLyrics) return;
  }

  // ── 1.5. Fast binary map lookup (O(1), zero fs.existsSync overhead) ──
  // If the lyrics binary map has an entry for this track, we get the .lrc
  // content instantly — no directory scanning, no sidecar fallback checks.
  // This is the fastest path after the in-memory track cache above.
  if (track.filePath && !syncedLyrics) {
    try {
      const fastRes = await window.novaAPI.invoke(
        "lyrics:fast-lookup",
        track.filePath,
      );
      if (fastRes && fastRes.success && fastRes.lyrics) {
        const s = fastRes.lyrics.synced
          ? parseLrcString(
              fastRes.lyrics.synced
                .map((l) => {
                  const m = Math.floor(l.time / 60);
                  const sec = Math.floor(l.time % 60);
                  const ms = Math.round((l.time % 1) * 1000);
                  return `[${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}]${l.text}`;
                })
                .join("\n"),
            )
          : null;
        const p = fastRes.lyrics.plain || "";
        if (s || p) {
          syncedLyrics = s;
          lyricsData =
            !s && p
              ? p
                  .split("\n")
                  .filter((l) => l.trim())
                  .map((l) => ({
                    text: l
                      .trim()
                      .replace(/^\[\d{1,3}:\d{2}(?:[.:]\d{2,3})?\]\s*/g, ""),
                    time: 0,
                  }))
              : [];
          track.plainLyrics = p || null;
          track.syncedLyrics = s
            ? s
                .map((l) => {
                  const m = Math.floor(l.time / 60);
                  const sec = Math.floor(l.time % 60);
                  const ms = Math.round((l.time % 1) * 1000);
                  return `[${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}]${l.text}`;
                })
                .join("\n")
            : null;
          _updateSyncedBadge(s);
          _renderLyrics(lyricsBody);
          if (state.overlayOpen) _buildOverlayLyrics();
          if (s)
            _updateLyricsHighlight(
              audioEngine.getCurrentTime ? audioEngine.getCurrentTime() : 0,
            );
          // If we have synced lyrics from fast-lookup, we're done — no need for slower paths
          if (s) return;
        }
      }
    } catch (_) {
      /* fall through to progressive loading */
    }
  }

  // ── 2. Progressive lyrics loading ──
  // Show lyrics the INSTANT any source returns. If a better source
  // arrives later (e.g. online synced beats local plain), upgrade.
  // This eliminates the "no lyrics" flash completely.

  function normSynced(val) {
    if (!val) return null;
    if (typeof val === "string") return parseLrcString(val);
    if (Array.isArray(val)) {
      if (val.length > 0 && val[0].time != null && val[0].text != null) {
        return val.sort((a, b) => (a.time || 0) - (b.time || 0));
      }
      return null;
    }
    if (val && Array.isArray(val.lines)) {
      return val.lines.sort((a, b) => (a.time || 0) - (b.time || 0));
    }
    return null;
  }

  // Helper: apply lyrics to UI + track object. Returns the source name.
  let _appliedSource = null; // track best source we've shown so far
  let _appliedHasSynced = false;

  function applyLyrics(source, s, p, rawSynced) {
    if (lyricsTrackId !== track.id) return; // stale
    const synced = s;
    const plain = p || "";

    // Skip if we already have synced lyrics and this source is plain-only
    if (_appliedHasSynced && !synced) return;
    // Skip if same quality already shown
    if (_appliedSource === source) return;

    syncedLyrics = synced;
    // Only build plain lyricsData when there are no synced lines — avoids
    // _renderLyrics falling back to plain when synced is available.
    lyricsData =
      !synced && plain
        ? plain
            .split("\n")
            .filter((l) => l.trim())
            .map((l) => ({
              text: l
                .trim()
                .replace(/^\[\d{1,3}:\d{2}(?:[.:]\d{2,3})?\]\s*/g, ""),
              time: 0,
            }))
        : [];
    track.plainLyrics = plain || null;
    track.syncedLyrics =
      rawSynced ||
      (synced
        ? synced
            .map((l) => {
              const m = Math.floor(l.time / 60);
              const sec = Math.floor(l.time % 60);
              const ms = Math.round((l.time % 1) * 1000);
              return `[${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}]${l.text}`;
            })
            .join("\n")
        : null);

    _updateSyncedBadge(synced);
    _renderLyrics(lyricsBody);
    if (state.overlayOpen) _buildOverlayLyrics();
    if (synced)
      _updateLyricsHighlight(
        audioEngine.getCurrentTime ? audioEngine.getCurrentTime() : 0,
      );

    _appliedSource = source;
    _appliedHasSynced = !!synced;

    // Auto-persist to .lrc + DB (skip if already a sidecar .lrc)
    if (track.filePath && source !== "lrc" && (plain || track.syncedLyrics)) {
      window.novaAPI
        .invoke("lyrics:save-to-track", {
          trackId: track.id,
          filePath: track.filePath,
          plain: plain,
          synced: track.syncedLyrics || "",
        })
        .catch((e) => console.warn("Lyrics auto-save failed:", e.message));
    }
  }

  // Fire all three sources. Each resolves independently.
  const localLrcP = track.filePath
    ? window.novaAPI
        .invoke("lyrics:read-local", track.filePath)
        .catch(() => null)
    : Promise.resolve(null);
  const embeddedP = track.filePath
    ? window.novaAPI
        .invoke("lyrics:read-embedded", track.filePath)
        .catch(() => null)
    : Promise.resolve(null);
  const prefetch = consumePrefetch(track);
  const onlineP = prefetch
    ? prefetch.catch(() => null)
    : window.novaAPI
        .invoke("lyrics:fetch-online", {
          artist: track.artist,
          title: track.title,
          album: track.album || "",
          duration: track.duration || 0,
        })
        .catch(() => null);

  // Process each source as it resolves — don't wait for all
  localLrcP.then((res) => {
    if (!res || !res.success || !res.lyrics) return;
    const s = normSynced(res.lyrics.synced);
    const p = res.lyrics.plain || "";
    if (s || p) applyLyrics("lrc", s, p, null);
  });

  embeddedP.then((res) => {
    if (!res || !res.success || !res.lyrics) return;
    const s = normSynced(res.lyrics.synced);
    const p = res.lyrics.plain || "";
    if (s || p) applyLyrics("embedded", s, p, null);
  });

  onlineP.then((res) => {
    if (!res || !res.success || !res.lyrics) return;
    const s = normSynced(res.lyrics.synced);
    const p = res.lyrics.plain || "";
    // res.lyrics.synced is always a parsed array from ipc.js — never a string.
    // Rebuild the LRC string from the array so applyLyrics can persist it correctly.
    const rawSynced =
      s && s.length
        ? s
            .map((l) => {
              const m = Math.floor(l.time / 60);
              const sec = Math.floor(l.time % 60);
              const ms = Math.round((l.time % 1) * 1000);
              return `[${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}]${l.text}`;
            })
            .join("\n")
        : "";
    if (s || p) applyLyrics("online", s, p, rawSynced);
  });

  // Wait for all to settle, then show "No lyrics" if nothing came through
  await Promise.allSettled([localLrcP, embeddedP, onlineP]);

  if (lyricsTrackId !== track.id) return; // stale

  if (!_appliedSource) {
    // No source had lyrics
    lyricsData = [];
    syncedLyrics = null;
    _updateSyncedBadge(null);
    _renderLyrics(lyricsBody);
    if (state.overlayOpen) _buildOverlayLyrics();
  }
}

function _updateSyncedBadge(synced) {
  const hasLyrics = !!(
    lyricsData.length > 0 ||
    (synced && Array.isArray(synced) && synced.length)
  );
  const isSynced = !!(synced && Array.isArray(synced) && synced.length);
  const badge = $("synced-badge");
  const ovBadge = $("ov-synced-badge");
  if (badge) {
    badge.style.display = hasLyrics ? "block" : "none";
    badge.textContent = isSynced ? "Synced" : "Unsynced";
    badge.classList.toggle("unsynced", !isSynced);
  }
  if (ovBadge) {
    ovBadge.style.display = hasLyrics ? "block" : "none";
    ovBadge.textContent = isSynced ? "Synced" : "Unsynced";
    ovBadge.classList.toggle("unsynced", !isSynced);
  }

  const lBody = $("lyrics-body");
  if (lBody) lBody.classList.toggle("unsynced-scroll", !isSynced);
  const ovScroll = $("ov-lyrics-scroll");
  if (ovScroll) ovScroll.classList.toggle("unsynced-scroll", !isSynced);

  // Task 7 (revised): the ±1s nudge only makes sense for time-synced
  // lyrics, and should only be VISIBLE when the user opens it via the
  // clock icon in the header — not shown permanently. _lyricsIsSynced
  // gates whether the clock button is usable; _updateLyricsSyncControlsVisibility
  // decides actual visibility (synced AND user has it open).
  _lyricsIsSynced = isSynced;
  if (!isSynced) _lyricsSyncControlsOpen = false; // auto-close if track has no sync data
  _updateLyricsSyncControlsVisibility();
}

let _lyricsIsSynced = false;
let _lyricsSyncControlsOpen = false;

function _updateLyricsSyncControlsVisibility() {
  const syncControls = $("lyrics-sync-controls");
  const toggleBtn = $("lyrics-sync-toggle-btn");
  const shouldShow = _lyricsIsSynced && _lyricsSyncControlsOpen;
  if (syncControls) syncControls.style.display = shouldShow ? "flex" : "none";
  if (toggleBtn) {
    toggleBtn.classList.toggle("active", shouldShow);
    toggleBtn.classList.toggle("disabled", !_lyricsIsSynced);
  }
}

// ── Manual-scroll detection for lyrics containers ──────────────────
// When the user scrolls a lyrics container manually (wheel/touch/drag),
// we set a flag that temporarily blocks auto-scroll.  The flag clears
// automatically when the next lyric line becomes active (see
// _updateLyricsHighlight), so auto-scroll always re-engages on the
// next line change.

function _wireLyricsManualScroll(container, isOverlay) {
  if (!container) return;
  if (container._manualScrollWired) return; // only wire once
  container._manualScrollWired = true;

  const setUserScrolling = () => {
    // Cancel any in-flight programmatic lerp so it stops fighting the
    // user's drag/wheel immediately.  This cancels BOTH the outer RAF
    // (from centerActiveLyric) and the inner lerp step chain — without
    // cancelling both, a started lerp keeps running for a few frames.
    _cancelLyricLerp(container);

    if (isOverlay) {
      _ovLyricsUserScrolling = true;
      if (_ovLyricsUserScrollTimer) clearTimeout(_ovLyricsUserScrollTimer);
      // Debounce: resume auto-scroll 3s after the LAST user scroll event.
      // (Was 5s — felt sluggish. 3s matches Spotify's behavior closely.)
      _ovLyricsUserScrollTimer = setTimeout(() => {
        _ovLyricsUserScrolling = false;
      }, 3000);
    } else {
      _lyricsUserScrolling = true;
      if (_lyricsUserScrollTimer) clearTimeout(_lyricsUserScrollTimer);
      _lyricsUserScrollTimer = setTimeout(() => {
        _lyricsUserScrolling = false;
      }, 3000);
    }
  };

  container.addEventListener("wheel", setUserScrolling, { passive: true });
  container.addEventListener("touchmove", setUserScrolling, { passive: true });

  // Detect programmatic scroll vs user scroll by listening for
  // "scroll" events that happen without a pending _lyricScrollTarget
  let _programmaticScroll = false;
  const origLerp = _lerpLyricScroll;

  // Patch: mark programmatic scrolls so we don't treat them as manual
  const origCenter = centerActiveLyric;
  container.addEventListener(
    "scroll",
    () => {
      // If the lerp engine is actively scrolling, it's programmatic — ignore
      if (container._lyricScrolling) return;
      // Otherwise it's a user-initiated scroll
      setUserScrolling();
    },
    { passive: true },
  );
}

// Task 2: Build "No lyrics" HTML with cover art + mini visualizer
function _buildNoLyricsHTML(isOverlay = false) {
  const track = state.currentTrack;
  const coverSrc = track ? _resolveCoverArtSrc(track) : "";
  const accentColor =
    getComputedStyle(document.documentElement)
      .getPropertyValue("--green")
      .trim() || "#1DB954";
  const overlayClass = isOverlay ? " ov-lyrics-empty" : "";
  return `
    <div class="lyrics-empty-anim${overlayClass}">
      <div class="lyrics-nolyrics-vinyl">
        ${coverSrc ? `<img src="${coverSrc}" alt="" class="lyrics-nolyrics-cover" onerror="this.style.display='none'">` : ""}
        <div class="lyrics-tonearm"><svg viewBox="0 0 36 90" aria-hidden="true">
          <rect x="13" y="0" width="10" height="8" rx="1.6" fill="#2d2d2d"/>
          <rect x="13" y="0" width="3" height="8" rx="1.2" fill="#4d4d4d"/>
          <rect x="14.5" y="7" width="7" height="6" fill="#6f6f6f"/>
          <circle cx="18" cy="12" r="9" fill="#1c1c1c"/>
          <circle cx="18" cy="12" r="8" fill="none" stroke-width="1" style="stroke:color-mix(in srgb, var(--green,#1db954) 30%, #6a6a6a)"/>
          <path d="M18 12 C18 40 19 52 12 66" fill="none" stroke="#8d8d8d" stroke-width="2.8" stroke-linecap="round"/>
          <path d="M18.7 14 C18.7 40 19.7 52 12.7 65" fill="none" stroke="#e0e0e0" stroke-width="0.9" stroke-linecap="round" opacity="0.8"/>
          <circle cx="18" cy="12" r="5.2" fill="#a9a9a9"/>
          <circle cx="18" cy="12" r="5.2" fill="none" stroke="#ececec" stroke-width="0.6" opacity="0.7"/>
          <circle cx="18" cy="12" r="2" style="fill:color-mix(in srgb, var(--green,#1db954) 55%, #3b3b3b)"/>
          <g transform="translate(12 66) rotate(18)">
            <rect x="-4.2" y="-1" width="8.4" height="13" rx="1.6" fill="#2a2a2a"/>
            <rect x="-4.2" y="-1" width="2.2" height="13" rx="1" fill="#555"/>
            <rect x="-3" y="10" width="6" height="5" rx="0.8" fill="#141414"/>
            <rect x="-3" y="10" width="6" height="1" style="fill:var(--green,#1db954)"/>
          </g>
        </svg></div>
        <div class="lyrics-nolyrics-visualizer" data-accent="${accentColor}">
          <div class="nolyric-bar" style="--i:0"></div>
          <div class="nolyric-bar" style="--i:1"></div>
          <div class="nolyric-bar" style="--i:2"></div>
          <div class="nolyric-bar" style="--i:3"></div>
          <div class="nolyric-bar" style="--i:4"></div>
          <div class="nolyric-bar" style="--i:5"></div>
          <div class="nolyric-bar" style="--i:6"></div>
          <div class="nolyric-bar" style="--i:7"></div>
          <div class="nolyric-bar" style="--i:6"></div>
          <div class="nolyric-bar" style="--i:5"></div>
          <div class="nolyric-bar" style="--i:4"></div>
          <div class="nolyric-bar" style="--i:3"></div>
          <div class="nolyric-bar" style="--i:2"></div>
          <div class="nolyric-bar" style="--i:1"></div>
          <div class="nolyric-bar" style="--i:0"></div>
        </div>
      </div>
      <span>No lyrics</span>
    </div>`;
}

function _renderLyrics(container) {
  // Cancel any in-flight lerp from a PREVIOUS render before rebuilding
  // the DOM.  Otherwise, when switching from synced → unsynced lyrics,
  // the synced lerp keeps running on the same container after we wipe
  // its content, fighting the user's manual scroll on the new plain
  // lyrics.  This is the primary fix for "unsynced lyrics can't be
  // scrolled after alternating with synced."
  _cancelLyricLerp(container);

  container.innerHTML = "";
  if (lyricsData.length === 0 && !syncedLyrics) {
    container.classList.add("is-empty");
    container.innerHTML = _buildNoLyricsHTML();
    return;
  }
  // Check if all lyrics are empty/blank after [object Object] fix
  const allEmpty = lyricsData.every((l) => {
    const t = typeof l.text === "string" ? l.text : "";
    return t.trim() === "" || t === "[object Object]";
  });
  if (allEmpty && !syncedLyrics) {
    container.classList.add("is-empty");
    container.innerHTML = _buildNoLyricsHTML();
    return;
  }
  container.classList.remove("is-empty");

  const lines =
    syncedLyrics && Array.isArray(syncedLyrics)
      ? syncedLyrics
      : lyricsData.map((l) => ({ text: l.text, time: l.time || 0 }));
  const isSynced = !!(
    syncedLyrics &&
    Array.isArray(syncedLyrics) &&
    syncedLyrics.length
  );

  lines.forEach((line, i) => {
    const el = document.createElement("div");
    el.className = "lyric-line" + (isSynced ? "" : " unsynced-lit");
    let rawText = "";
    if (typeof line.text === "string") {
      rawText = line.text;
    } else if (typeof line === "string") {
      rawText = line;
    } else if (line.text != null) {
      // Fix [Object object] — if line.text is not a string, stringify safely
      try {
        rawText = String(line.text);
      } catch (_) {
        rawText = "";
      }
    }
    // Detect [object Object] which indicates broken lyrics data
    if (
      rawText === "[object Object]" ||
      rawText === "[object Undefined]" ||
      rawText === "[object Null]"
    ) {
      rawText = "";
    }
    el.textContent = rawText
      .replace(/^\s*\[\d{1,3}:\d{2}(?:[.:]\d{2,3})?\]\s*/g, "")
      .trim();
    el.dataset.time = line.time || 0;
    el.addEventListener("click", () => {
      if (line.time && audioEngine.getDuration()) {
        // User explicitly jumped to a line — clear the manual-scroll
        // override so auto-scroll re-engages at the new position.
        _lyricsUserScrolling = false;
        if (_lyricsUserScrollTimer) {
          clearTimeout(_lyricsUserScrollTimer);
          _lyricsUserScrollTimer = null;
        }
        audioEngine.seek(line.time);
      }
    });
    container.appendChild(el);
  });

  // Wire manual-scroll detection (only once per container)
  _wireLyricsManualScroll(container, false);
}

function _updateLyricsHighlight(currentTime) {
  if (!syncedLyrics || syncedLyrics.length === 0) {
    // Unsynced/plain lyrics — never auto-scroll, just update overlay
    _updateOverlayLyrics(-1);
    return;
  }

  // Task 7: apply the user's manual ±1s sync nudge. Positive offset means
  // "lyrics were appearing too early" → treat playback as further along
  // than it is, so later lines light up sooner relative to the audio.
  const adjustedTime = currentTime + lyricsOffsetSec;

  let activeIdx = -1;
  for (let i = syncedLyrics.length - 1; i >= 0; i--) {
    if (adjustedTime >= syncedLyrics[i].time) {
      activeIdx = i;
      break;
    }
  }

  // Throttle changes to avoid layout/animation thrashing
  if (activeIdx === lastActiveIdx) return;

  // NOTE: We intentionally do NOT clear `_lyricsUserScrolling` /
  // `_ovLyricsUserScrolling` here.  Clearing the flag on every line
  // change was the bug that made manual scrolling feel impossible —
  // every 3–10s the next lyric line would snap the panel back to the
  // active position, overriding the user's scroll.  Now the flag is
  // only cleared by:
  //   1. The debounce timer in _wireLyricsManualScroll (3s of no scroll)
  //   2. An explicit seek (user clicks a lyric line — see handler below)
  //   3. A track change / panel re-open
  lastActiveIdx = activeIdx;

  const container = $("lyrics-body");
  if (!container) return;
  const lines = container.querySelectorAll(".lyric-line");

  lines.forEach((el, i) => {
    if (i === activeIdx) {
      el.classList.add("active");
      // Only autoscroll when the lyrics panel is actually visible
      const panel = $("lyrics-panel");
      if (!panel || !panel.classList.contains("closed")) {
        centerActiveLyric(container, el);
      }
    } else {
      el.classList.remove("active");
    }
  });

  // Also update overlay lyrics
  _updateOverlayLyrics(activeIdx);
}

function _buildOverlayLyrics() {
  const scroll = $("ov-lyrics-scroll");

  // Cancel any in-flight lerp from a PREVIOUS render before rebuilding
  // the DOM (see comment in _renderLyrics for the full rationale).
  _cancelLyricLerp(scroll);

  scroll.innerHTML = "";
  const lines =
    syncedLyrics && Array.isArray(syncedLyrics)
      ? syncedLyrics
      : lyricsData.map((l) => ({ text: l.text, time: l.time || 0 }));
  const isSynced = !!(
    syncedLyrics &&
    Array.isArray(syncedLyrics) &&
    syncedLyrics.length
  );

  if (lines.length === 0) {
    scroll.classList.add("is-empty");
    scroll.innerHTML = _buildNoLyricsHTML(true);
    _updateSyncedBadge(null);
    return;
  } else {
    scroll.classList.remove("is-empty");
  }

  lines.forEach((line, i) => {
    const el = document.createElement("div");
    el.className = "ov-lyric" + (isSynced ? "" : " unsynced-lit");
    let rawOvText = "";
    if (typeof line.text === "string") {
      rawOvText = line.text;
    } else if (typeof line === "string") {
      rawOvText = line;
    } else if (line.text != null) {
      try {
        rawOvText = String(line.text);
      } catch (_) {
        rawOvText = "";
      }
    }
    if (
      rawOvText === "[object Object]" ||
      rawOvText === "[object Undefined]" ||
      rawOvText === "[object Null]"
    ) {
      rawOvText = "";
    }
    el.textContent = rawOvText
      .replace(/^\s*\[\d{1,3}:\d{2}(?:[.:]\d{2,3})?\]\s*/g, "")
      .trim();
    el.dataset.idx = i;
    el.addEventListener("click", () => {
      if (line.time && audioEngine.getDuration()) {
        // User explicitly jumped to a line — clear the manual-scroll
        // override so auto-scroll re-engages at the new position.
        _ovLyricsUserScrolling = false;
        if (_ovLyricsUserScrollTimer) {
          clearTimeout(_ovLyricsUserScrollTimer);
          _ovLyricsUserScrollTimer = null;
        }
        audioEngine.seek(line.time);
      }
    });
    scroll.appendChild(el);
  });

  // Wire manual-scroll detection (only once per container)
  _wireLyricsManualScroll(scroll, true);

  // Sync state immediately if already playing
  _updateSyncedBadge(isSynced ? syncedLyrics : null);
  if (isSynced && lastActiveIdx !== -1) {
    _updateOverlayLyrics(lastActiveIdx);
  }
}

function _updateOverlayLyrics(activeIdx) {
  const lines = $$("#ov-lyrics-scroll .ov-lyric");
  if (lines.length === 0) return;
  const isSynced = !!(
    syncedLyrics &&
    Array.isArray(syncedLyrics) &&
    syncedLyrics.length
  );

  lines.forEach((el, i) => {
    el.classList.remove("active", "prev-1", "prev-2", "next-1", "next-2");
    if (!isSynced) {
      el.classList.add("unsynced-lit");
      return;
    }
    const diff = i - activeIdx;
    if (diff === 0) el.classList.add("active");
    else if (diff === -1) el.classList.add("prev-1");
    else if (diff === -2) el.classList.add("prev-2");
    else if (diff === 1) el.classList.add("next-1");
    else if (diff === 2) el.classList.add("next-2");
  });

  // Scroll active into center smoothly (only for synced lyrics)
  const activeEl = document.querySelector("#ov-lyrics-scroll .ov-lyric.active");
  const scrollContainer = $("ov-lyrics-scroll");
  if (isSynced && activeEl && scrollContainer) {
    centerActiveLyric(scrollContainer, activeEl);
  }
}

// ─── Left-Edge Hover Sidebar Activation (Mobile/Tablet) ────────────────
function _createFloatingNavCard() {
  // Build the floating nav card if it doesn't already exist in the DOM
  if (document.getElementById("floating-nav-card"))
    return document.getElementById("floating-nav-card");

  const sections = [
    {
      id: "home",
      label: "Home",
      icon: '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
    },
    {
      id: "library",
      label: "Music library",
      icon: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    },
    {
      id: "albums",
      label: "Albums",
      icon: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="12" cy="12" r="3"/>',
    },
    {
      id: "artists",
      label: "Artists",
      icon: '<path d="M20 21a8 8 0 0 0-16 0"/><circle cx="12" cy="7" r="4"/>',
    },
    {
      id: "queue",
      label: "Play queue",
      sw: "1.8",
      icon: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><line x1="14" y1="4" x2="21" y2="4"/><line x1="14" y1="9" x2="18" y2="9"/><line x1="14" y1="15" x2="21" y2="15"/><line x1="14" y1="20" x2="18" y2="20"/>',
    },
    {
      id: "playlists",
      label: "Playlists",
      icon: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3"/>',
    },
    {
      id: "settings",
      label: "Settings",
      icon: '<circle cx="12" cy="12" r="3"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M4.93 4.93a10 10 0 0 0 0 14.14"/>',
    },
    {
      id: "equalizer",
      label: "Equalizer",
      icon: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
    },
  ];

  const card = document.createElement("div");
  card.id = "floating-nav-card";
  card.className = "floating-nav-card";

  // Mark the currently active section
  const activeSection = state.activeNavSection || "library";

  let html = "";
  // CHANGED v2.9: Removed the X close button from inside the floating nav card.
  // The card is closed via the trigger button in the toolbar (which turns
  // into an X when the card is open) or by clicking the NovaTune logo.
  // Having two X buttons was redundant and confusing.
  sections.forEach((s) => {
    html += `<button class="fn-btn${s.id === activeSection ? " active" : ""}" data-section="${s.id}" data-tooltip="${s.label}" aria-label="${s.label}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${s.sw || 2}" stroke-linecap="round" stroke-linejoin="round">${s.icon}</svg>
    </button>`;
  });
  html += `<div class="fn-divider"></div>`;
  html += `<div class="fn-search-wrap">
    <button class="fn-btn" id="fn-search-btn" data-tooltip="Search" aria-label="Search">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
    </button>
    <input type="text" class="fn-search-input" id="fn-search-input" placeholder="Search…" spellcheck="false">
  </div>`;
  html += `<button class="fn-btn" id="fn-download-btn" data-section="discovery" data-tooltip="Music Downloader" aria-label="Music Downloader">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 12.0001L12 16.0001M12 16.0001L16 12.0001M12 16.0001V6.80006C12 5.40935 12 4.714 11.4495 3.93546C11.0837 3.41818 10.0306 2.77974 9.40278 2.69468C8.45789 2.56666 8.09907 2.75384 7.38143 3.1282C4.18333 4.79649 2 8.14331 2 12.0001C2 17.5229 6.47715 22.0001 12 22.0001C17.5228 22.0001 22 17.5229 22 12.0001C22 8.29865 19.989 5.06693 17 3.33788"/></svg>
  </button>`;
  html += `<button class="fn-btn fn-help-btn" id="fn-help-btn" data-section="help" data-tooltip="Help" aria-label="Help">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
  </button>`;

  card.innerHTML = html;
  document.body.appendChild(card);
  return card;
}

function initLeftEdgeHover() {
  let card = document.getElementById("floating-nav-card");
  if (!card) {
    card = _createFloatingNavCard();
  }
  if (!card) return;

  const BREAKPOINT = 950;
  const EDGE_SHOW = 20; // px from right edge to show card
  const EDGE_HIDE = 80; // px from right edge beyond which card hides
  let showTimeout = null;
  let hideTimeout = null;
  let lastX = 0;
  let pinned = false; // stays open while search is active

  function isNarrow() {
    // Show the floating card when the real sidebar is hidden
    // This happens at <=950px (sidebar hidden) OR when sidebar is toggled closed
    if (window.innerWidth <= BREAKPOINT) return true;
    const sidebar = document.getElementById("sidebar");
    return (
      sidebar &&
      !sidebar.classList.contains("open") &&
      window.innerWidth <= 1100
    );
  }

  function showCard() {
    card.style.display = "flex";
    requestAnimationFrame(() => card.classList.add("visible"));
    const trigger = document.getElementById("float-nav-trigger");
    if (trigger) {
      trigger.classList.add("nav-open");
      trigger.dataset.tooltip = "Close";
    }
  }

  function hideCard() {
    if (pinned) return;
    card.classList.remove("visible");
    const trigger = document.getElementById("float-nav-trigger");
    if (trigger) {
      trigger.classList.remove("nav-open");
      trigger.dataset.tooltip = "Menu";
    }
    card.addEventListener(
      "transitionend",
      () => {
        if (!card.classList.contains("visible")) card.style.display = "none";
      },
      { once: true },
    );
  }

  // Wire nav buttons
  card.querySelectorAll(".fn-btn[data-section]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const section = btn.dataset.section;
      // sync active state on both float card and main sidebar
      card
        .querySelectorAll(".fn-btn[data-section]")
        .forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".nav-item[data-section]").forEach((item) => {
        item.classList.toggle("active", item.dataset.section === section);
      });
      // Navigate directly — don't call sidebarItem.click() as that would
      // trigger toggleSidebar() and slide the full sidebar open
      state.activeNavSection = section;
      _navigateTo(section);

      // CHANGED v2.8→v2.9: Card stays open on navigation. No X button
      // inside the card anymore — close via the trigger button in the
      // toolbar (turns into X when card is open) or by clicking the
      // NovaTune logo.
    });
  });

  // Sync float card active state when sidebar navigates
  const observer = new MutationObserver(() => {
    const active = document.querySelector(".nav-item.active");
    if (!active) return;
    const sec = active.dataset.section;
    card.querySelectorAll(".fn-btn[data-section]").forEach((b) => {
      b.classList.toggle("active", b.dataset.section === sec);
    });
  });
  const sidebar = document.getElementById("sidebar");
  if (sidebar)
    observer.observe(sidebar, {
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });

  // Search button — expand inline input, relay to main search
  const fnSearchBtn = document.getElementById("fn-search-btn");
  const fnSearchInput = document.getElementById("fn-search-input");
  const mainSearch = document.getElementById("search-input");

  if (fnSearchBtn && fnSearchInput) {
    fnSearchBtn.addEventListener("click", () => {
      fnSearchInput.classList.toggle("open");
      pinned = fnSearchInput.classList.contains("open");
      if (pinned) {
        fnSearchInput.focus();
        fnSearchInput.select();
      } else {
        fnSearchInput.value = "";
        if (mainSearch) {
          mainSearch.value = "";
          mainSearch.dispatchEvent(new Event("input"));
        }
      }
    });

    fnSearchInput.addEventListener("input", () => {
      if (mainSearch) {
        mainSearch.value = fnSearchInput.value;
        mainSearch.dispatchEvent(new Event("input"));
      }
    });

    fnSearchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        fnSearchInput.classList.remove("open");
        pinned = false;
        fnSearchInput.value = "";
        if (mainSearch) {
          mainSearch.value = "";
          mainSearch.dispatchEvent(new Event("input"));
        }
      }
    });

    fnSearchInput.addEventListener("blur", () => {
      if (!fnSearchInput.value) {
        fnSearchInput.classList.remove("open");
        pinned = false;
      }
    });
  }

  // Edge hover detection (mouse)
  document.addEventListener("mousemove", (e) => {
    // Respect hover mode — only show on edge hover, not always
    if (!isNarrow()) {
      if (card.classList.contains("visible")) hideCard();
      if (showTimeout) {
        clearTimeout(showTimeout);
        showTimeout = null;
      }
      return;
    }

    // If nav mode is "always" or "icon", skip edge detection
    if (
      card.classList.contains("nav-always") ||
      card.classList.contains("nav-icon")
    )
      return;

    lastX = e.clientX;

    if (e.clientX > window.innerWidth - EDGE_SHOW) {
      if (!showTimeout) {
        showTimeout = setTimeout(() => {
          if (lastX > window.innerWidth - EDGE_SHOW) showCard();
          showTimeout = null;
        }, 100);
      }
      if (hideTimeout) {
        clearTimeout(hideTimeout);
        hideTimeout = null;
      }
    } else {
      if (showTimeout) {
        clearTimeout(showTimeout);
        showTimeout = null;
      }
      if (
        e.clientX < window.innerWidth - EDGE_HIDE &&
        card.classList.contains("visible")
      ) {
        if (card.contains(e.target)) {
          if (hideTimeout) {
            clearTimeout(hideTimeout);
            hideTimeout = null;
          }
        } else if (!hideTimeout) {
          hideTimeout = setTimeout(() => {
            hideCard();
            hideTimeout = null;
          }, 300);
        }
      } else if (e.clientX >= window.innerWidth - EDGE_HIDE) {
        if (hideTimeout) {
          clearTimeout(hideTimeout);
          hideTimeout = null;
        }
      }
    }
  });

  // Touch edge detection for tablets
  document.addEventListener(
    "touchstart",
    (e) => {
      if (!isNarrow()) return;
      if (
        card.classList.contains("nav-always") ||
        card.classList.contains("nav-icon")
      )
        return;

      const touch = e.touches[0];
      if (touch.clientX > window.innerWidth - EDGE_SHOW) {
        if (!showTimeout) {
          showTimeout = setTimeout(() => {
            if (touch.clientX > window.innerWidth - EDGE_SHOW) showCard();
            showTimeout = null;
          }, 100);
        }
      }
    },
    { passive: true },
  );

  document.addEventListener(
    "touchend",
    () => {
      if (
        card.classList.contains("nav-always") ||
        card.classList.contains("nav-icon")
      )
        return;
      if (!pinned && card.classList.contains("visible")) {
        hideTimeout = setTimeout(() => {
          hideCard();
          hideTimeout = null;
        }, 2500); // Stay open longer on touch devices
      }
    },
    { passive: true },
  );

  // Keep card visible while mouse is over it
  card.addEventListener("mouseenter", () => {
    if (hideTimeout) {
      clearTimeout(hideTimeout);
      hideTimeout = null;
    }
  });

  card.addEventListener("mouseleave", (e) => {
    if (!pinned && e.clientX < window.innerWidth - EDGE_HIDE) {
      hideTimeout = setTimeout(() => {
        hideCard();
        hideTimeout = null;
      }, 300);
    }
  });

  document.addEventListener("mouseleave", () => {
    if (showTimeout) {
      clearTimeout(showTimeout);
      showTimeout = null;
    }
  });
}

// Initialize on DOM ready
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initLeftEdgeHover);
} else {
  initLeftEdgeHover();
}

// ─── Task 5: Expanded Sidebar Toggle ─────────────────────────────────
// When the 'expandedSidebar' setting is true, add .expanded-sidebar class to body
async function _applyExpandedSidebarSetting() {
  try {
    const result = await window.novaAPI.invoke("settings:get-all");
    if (result.success && result.settings.expandedSidebar) {
      document.body.classList.add("expanded-sidebar");
    } else {
      document.body.classList.remove("expanded-sidebar");
    }
  } catch (_) {}
}
_applyExpandedSidebarSetting();

// ─── Task 7: Playlist Collage Caching Improvements ───────────────────
// Skip collage regeneration on every login. Only regenerate when:
// - New songs are added (content hash changes)
// - Playlist contents change (tracks added/removed)
// - Playlist has fewer than 5 songs (unstable collages — more likely to change)
//
// The existing _getCachedCollage already does content-hash checking against
// IDB and disk cache. This layer adds a lightweight in-memory hash tracker
// (_playlistHashCache, declared near _playlistCollageCache) so we can skip
// the IDB/disk lookup entirely when nothing changed.
// _shouldRegenerateCollage is used by _preloadPlaylistCovers and _tryCachedCollage.
// _invalidateCollageCache clears both caches + disk when playlists change.

function _shouldRegenerateCollage(playlistId, tracks) {
  const currentHash = _computePlaylistContentHash(
    (tracks || []).map((t) => t.id),
  );
  const cachedHash = _playlistHashCache.get(playlistId);

  // Playlists with fewer than 5 songs are always refreshed (live rendered)
  if (!tracks || tracks.length < 5) {
    _playlistHashCache.set(playlistId, currentHash);
    return true;
  }

  if (cachedHash === undefined) {
    _playlistHashCache.set(playlistId, currentHash);
    return true;
  }

  if (cachedHash !== currentHash) {
    // Content changed — update cache and regenerate
    _playlistHashCache.set(playlistId, currentHash);
    return true;
  }

  return false;
}

// ─── Task 9: Song Tag Editor ─────────────────────────────────────────
function _openTagEditor(track) {
  if (!track) return;

  const overlay = document.createElement("div");
  overlay.className = "tag-editor-overlay";
  const coverSrc = _resolveCoverArtSrc(track);
  overlay.innerHTML = `
    <div class="tag-editor-card">
      <div class="tag-editor-scroll">
      <h3>Edit Track Info</h3>
      <div class="tag-editor-cover">
        <img id="tag-cover-preview" src="${coverSrc || "../assets/default-cover.png"}" alt="">
        <div>
          <button id="tag-change-cover">Change Cover</button>
        </div>
      </div>
      <div class="tag-editor-field">
        <label>Title</label>
        <input id="tag-title" type="text" value="${escapeHtml(track.title || "")}" spellcheck="false">
      </div>
      <div class="tag-editor-field">
        <label>Artist</label>
        <input id="tag-artist" type="text" value="${escapeHtml(track.artist || "")}" spellcheck="false">
      </div>
      <div class="tag-editor-field">
        <label>Album</label>
        <input id="tag-album" type="text" value="${escapeHtml(track.album || "")}" spellcheck="false">
      </div>
      <div class="tag-editor-field">
        <label>Genre</label>
        <input id="tag-genre" type="text" value="${escapeHtml(track.genre || "")}" spellcheck="false">
      </div>
      <div class="tag-editor-field">
        <label>Year</label>
        <input id="tag-year" type="text" value="${track.year || ""}" spellcheck="false">
      </div>
      <div class="tag-editor-actions">
        <button class="btn-cancel" id="tag-cancel">Cancel</button>
        <button class="btn-save" id="tag-save">Save</button>
      </div>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  let newCoverData = null;

  // Change cover button
  const changeCoverBtn = overlay.querySelector("#tag-change-cover");
  changeCoverBtn.addEventListener("click", async () => {
    try {
      const result = await window.novaAPI.invoke("file:open-cover-art");
      if (result.success && result.data) {
        newCoverData = result.data;
        overlay.querySelector("#tag-cover-preview").src = newCoverData;
      }
    } catch (_) {}
  });

  // Cancel
  overlay.querySelector("#tag-cancel").addEventListener("click", () => {
    overlay.remove();
  });

  // Click overlay to close
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });

  // Save
  const saveBtn = overlay.querySelector("#tag-save");
  saveBtn.addEventListener("click", async () => {
    const newTitle = overlay.querySelector("#tag-title").value.trim();
    const newArtist = overlay.querySelector("#tag-artist").value.trim();
    const newAlbum = overlay.querySelector("#tag-album").value.trim();
    const newGenre = overlay.querySelector("#tag-genre").value.trim();
    const newYear = overlay.querySelector("#tag-year").value.trim();

    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";

    try {
      const result = await window.novaAPI.invoke("metadata:write-tags", {
        trackId: track.id,
        filePath: track.filePath,
        tags: {
          title: newTitle,
          artist: newArtist,
          album: newAlbum,
          genre: newGenre,
          year: newYear,
          coverArt: newCoverData,
        },
      });

      if (result.success) {
        // Update state for just this track (no full library refresh)
        const idx = state.tracks.findIndex((t) => t.id === track.id);
        if (idx >= 0) {
          state.tracks[idx].title = newTitle;
          state.tracks[idx].artist = newArtist;
          state.tracks[idx].album = newAlbum;
          state.tracks[idx].genre = newGenre;
          state.tracks[idx].year = newYear;
          if (newCoverData) {
            state.tracks[idx].coverArt = newCoverData;
            state.tracks[idx]._hasCoverArt = true;
          }
          if (result.updatedTrack) {
            Object.assign(state.tracks[idx], result.updatedTrack);
          }
        }
        // Update current track if it's playing
        if (state.currentTrack && state.currentTrack.id === track.id) {
          state.currentTrack.title = newTitle;
          state.currentTrack.artist = newArtist;
          state.currentTrack.album = newAlbum;
          state.currentTrack.genre = newGenre;
          state.currentTrack.year = newYear;
          if (newCoverData) {
            state.currentTrack.coverArt = newCoverData;
            state.currentTrack._hasCoverArt = true;
          }
        }

        // Re-render current section
        invalidateSectionCache();
        // Invalidate thumbnail cache for this track (cover art may have changed)
        TrackThumbHandler.invalidate(track.id);
        // Invalidate playlist collages that contain this track (cover art may have changed)
        _invalidatePlaylistCollagesForTrack(track.id);
        // Re-render the active view so updated tags appear immediately
        if (
          state.activeNavSection === "library" ||
          state.activeNavSection === "home"
        ) {
          renderTracks(state.filteredTracks, "library");
        } else if (state.activeNavSection === "queue") {
          renderTracks(state.queue, "queue");
        }
        // Update now-playing bar if this is the current track
        if (state.currentTrack && state.currentTrack.id === track.id) {
          _updateNpTitle(newTitle || "Unknown");
          $("np-artist").textContent = getArtistText({
            ...track,
            artist: newArtist,
          });
          if (newCoverData) {
            const artIdx = getArtIndex(track);
            $("np-art").innerHTML =
              `<img src="${newCoverData}" alt="Cover Art" style="width:100%;height:100%;object-fit:cover;display:block;border:none;outline:none;" />`;
            $("ov-art").innerHTML =
              `<img src="${newCoverData}" alt="Cover Art" style="width:100%;height:100%;object-fit:cover;display:block;border:none;outline:none;" />`;
            $("ov-mini-art").innerHTML =
              `<img src="${newCoverData}" alt="Cover Art" style="width:100%;height:100%;object-fit:cover;display:block;border:none;outline:none;" />`;
          }
          $("ov-title").textContent = newTitle || "Unknown";
          $("ov-artist").textContent = getArtistText({
            ...track,
            artist: newArtist,
          });
          $("ov-mini-title").textContent = newTitle || "Unknown";
          $("ov-mini-artist").textContent = getArtistText({
            ...track,
            artist: newArtist,
          });
        }
        _showActionToast(newTitle || track.title, "tags saved");
        overlay.remove();
      } else {
        alert("Failed to save tags: " + (result.error || "Unknown error"));
        saveBtn.disabled = false;
        saveBtn.textContent = "Save";
      }
    } catch (err) {
      console.error("[TagEditor] Save failed:", err);
      alert("Error saving tags: " + (err.message || err));
      saveBtn.disabled = false;
      saveBtn.textContent = "Save";
    }
  });
}

// ─── Task 10: Menu Icon Morph ────────────────────────────
// Smooth CSS morph: playlist icon → X via .menu-open class toggle.
// The .morph-wrap child holds the SVG + ::before/::after X bars.
// CSS handles the transition (opacity + transform), JS just toggles the class.
//
// TWO separate menus:
//   openPlaylistMenu  → used by now-playing bar / overlay buttons (simple playlist list + delete)
//   openActionsMenu   → used by song-row 3-dot buttons (full Actions: playlist, add-next, tag editor, delete)
//
// Morph only applies to the now-playing / overlay buttons when they open openPlaylistMenu.
// Song-row 3-dot anchors are NOT the np/ov buttons, so they never trigger morph on those.

// Override openPlaylistMenu to add .menu-open class on now-playing / overlay buttons.
const _origOpenPlaylistMenu = openPlaylistMenu;
openPlaylistMenu = function (anchor, track) {
  _origOpenPlaylistMenu(anchor, track);
  const isOpen = _playlistMenuOpener === anchor;
  const npMenuBtn = $("np-menu-btn");
  const ovAddBtn = $("ov-add-btn");
  if (anchor === npMenuBtn && npMenuBtn) {
    if (isOpen) {
      npMenuBtn.classList.add("menu-open");
      npMenuBtn.dataset.tooltip = "Close";
    } else {
      npMenuBtn.classList.remove("menu-open");
      npMenuBtn.dataset.tooltip = "Playlist";
    }
  } else if (npMenuBtn) {
    npMenuBtn.classList.remove("menu-open");
    npMenuBtn.dataset.tooltip = "Playlist";
  }
  if (anchor === ovAddBtn && ovAddBtn) {
    if (isOpen) {
      ovAddBtn.classList.add("menu-open");
      ovAddBtn.dataset.tooltip = "Close";
    } else {
      ovAddBtn.classList.remove("menu-open");
      ovAddBtn.dataset.tooltip = "Playlist";
    }
  } else if (ovAddBtn) {
    ovAddBtn.classList.remove("menu-open");
    ovAddBtn.dataset.tooltip = "Playlist";
  }
};

// Override closePlaylistMenus to remove .menu-open class
const _origClosePlaylistMenus = closePlaylistMenus;
closePlaylistMenus = function () {
  _origClosePlaylistMenus();
  const npMenuBtn = $("np-menu-btn");
  const ovAddBtn = $("ov-add-btn");
  if (npMenuBtn) {
    npMenuBtn.classList.remove("menu-open");
    npMenuBtn.dataset.tooltip = "Playlist";
  }
  if (ovAddBtn) {
    ovAddBtn.classList.remove("menu-open");
    ovAddBtn.dataset.tooltip = "Playlist";
  }
};

// ─── Custom window controls ───
(function initWinControls() {
  const inv = (ch) => window.novaAPI?.invoke?.(ch);
  const max = document.getElementById("win-max");
  if (!max) return;
  const restoreSvg =
    '<svg viewBox="0 0 12 12"><rect x="1.75" y="3.75" width="6.5" height="6.5" rx="1.2"/><path d="M3.75 3.75V2.9a1.15 1.15 0 0 1 1.15-1.15h4.2a1.15 1.15 0 0 1 1.15 1.15v4.2a1.15 1.15 0 0 1-1.15 1.15h-.85"/></svg>';
  const maxSvg = max.innerHTML;
  const sync = async () => {
    const m = await inv("window:is-maximized");
    max.innerHTML = m ? restoreSvg : maxSvg;
    max.setAttribute("aria-label", m ? "Restore" : "Maximize");
  };
  document
    .getElementById("win-min")
    .addEventListener("click", () => inv("window:minimize"));
  document
    .getElementById("win-close")
    .addEventListener("click", () => inv("window:close"));
  max.addEventListener("click", async () => {
    await inv("window:toggle-maximize");
    sync();
  });
  window.addEventListener("resize", sync);
  sync();
})();
