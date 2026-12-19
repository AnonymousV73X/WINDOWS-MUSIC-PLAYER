/**
 * NovaTune — Discovery & Download View
 * Ultra-lightweight UI component matching NovaTune's Spotify-dark aesthetics.
 * Features instant iTunes+Deezer search and one-click M4A download.
 */

class DiscoveryView {
  constructor(container, novaAPI, onPlayTrack, onCheckDuplicate, hooks = {}) {
    this.container = container;
    this.novaAPI = novaAPI;
    this._fmt = "M4A";
    this._pf = new Set();
    container.addEventListener("mouseover", (e) => {
      const id = e.target.closest?.(".discovery-track-row")?.dataset?.id;
      if (!id || this._pf.has(id)) return;
      const t = this.tracks.find((x) => x.id === id);
      if (t && t.videoId) {
        this._pf.add(id);
        novaAPI.invoke("discovery:prefetch", t.videoId).catch(() => {});
      }
    });
    try {
      novaAPI
        .invoke("settings:get-all")
        .then((r) => {
          if (r?.settings?.downloadFormat === "mp3") this._fmt = "MP3";
        })
        .catch(() => {});
    } catch (_) {}
    window.addEventListener("dlfmt-changed", (e) => {
      this._fmt = e.detail === "mp3" ? "MP3" : "M4A";
    });
    this.onPlayTrack = onPlayTrack;
    this.onCheckDuplicate = onCheckDuplicate;
    this.hooks = hooks || {};
    this._syncTimer = null;
    this._lastPbSig = "";
    this.tracks = [];
    this.currentPreviewAudio = null;
    this.playingTrackId = null;
    this.debounceTimer = null;
    this.downloadStates = new Map(); // trackId -> { status, percent, message, track }
    this._toastTimeout = null;

    this._setupProgressEvents();
    // Delegated cancel: buttons are re-rendered on every progress tick, so
    // per-button listeners are lost. mousedown fires before any re-render.
    this.container.addEventListener("mousedown", (e) => {
      const btn = e.target.closest(".action-cancel-btn");
      if (!btn || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      this._cancelDownload(btn.dataset.id);
    });
    this.container.addEventListener(
      "click",
      (e) => {
        if (e.target.closest(".action-cancel-btn")) e.stopPropagation();
      },
      true,
    );
  }

  // ── In-App Toast Notification ─────────────────────────────────────────────
  _showToast(message, type = "error") {
    // Remove any existing toast
    const existing = document.getElementById("discovery-toast");
    if (existing) existing.remove();
    if (this._toastTimeout) clearTimeout(this._toastTimeout);

    const isError = type === "error";
    const iconSvg = isError
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px;flex-shrink:0;margin-top:1px"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:18px;height:18px;flex-shrink:0;margin-top:1px"><polyline points="20 6 9 17 4 12"/></svg>`;

    const accentColor = isError ? "#f87171" : "var(--green, #1db954)";
    const bgColor = isError ? "rgba(239,68,68,0.12)" : "rgba(29,185,84,0.12)";
    const borderColor = isError ? "rgba(239,68,68,0.3)" : "rgba(29,185,84,0.3)";

    const toast = document.createElement("div");
    toast.id = "discovery-toast";
    toast.style.cssText = [
      "position:fixed",
      "bottom:100px",
      "left:50%",
      "transform:translateX(-50%) translateY(20px)",
      "z-index:99999",
      `background:${bgColor}`,
      "backdrop-filter:blur(12px)",
      "-webkit-backdrop-filter:blur(12px)",
      `border:1px solid ${borderColor}`,
      "border-radius:12px",
      "padding:12px 20px",
      "display:flex",
      "align-items:flex-start",
      "gap:10px",
      "max-width:420px",
      "width:calc(100vw - 48px)",
      "box-shadow:0 8px 32px rgba(0,0,0,0.5)",
      "font-family:inherit",
      `color:${accentColor}`,
      "font-size:13px",
      "font-weight:500",
      "line-height:1.4",
      "opacity:0",
      "transition:opacity 0.2s ease, transform 0.25s ease",
    ].join(";");

    toast.innerHTML = `
      ${iconSvg}
      <div style="flex:1;min-width:0;color:#fff;opacity:0.9">${message}</div>
      <button onclick="this.parentElement.remove()" style="background:none;border:none;cursor:pointer;color:rgba(255,255,255,0.4);padding:0;line-height:1;font-size:16px;flex-shrink:0">✕</button>
    `;

    document.body.appendChild(toast);

    // Animate in
    requestAnimationFrame(() => {
      toast.style.opacity = "1";
      toast.style.transform = "translateX(-50%) translateY(0)";
    });

    // Auto-dismiss after 5s
    this._toastTimeout = setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transform = "translateX(-50%) translateY(10px)";
      setTimeout(() => toast.remove(), 250);
    }, 5000);
  }

  _setupProgressEvents() {
    if (this.novaAPI?.on) {
      this.novaAPI.on("discovery:progress", (data) => {
        if (!data || !data.trackId) return;
        if (this._cancelledIds && this._cancelledIds.has(data.trackId)) return;
        const current = this.downloadStates.get(data.trackId) || {};
        const updated = { ...current, ...data };
        this.downloadStates.set(data.trackId, updated);
        this._updateTrackDownloadUI(data.trackId, updated);
      });

      this.novaAPI.on("discovery:search-update", (d) => {
        if (!d || d.searchId !== this._searchSeq || !Array.isArray(d.results))
          return;
        // Hold back partial waves; show everything once, fully ranked.
        if (!this._searchDone) return;
        this.tracks = this._stableMerge(this.tracks, d.results);
        this._renderResults(this.tracks);
      });

      // When main confirms the track is saved & scannable, promote to "done"
      this.novaAPI.on("library:track-added", (parsedTrack) => {
        if (!parsedTrack || !parsedTrack.filePath) return;
        // Find matching download by filePath
        for (const [trackId, state] of this.downloadStates) {
          if (
            state._pendingFilePath &&
            state._pendingFilePath === parsedTrack.filePath
          ) {
            const doneState = {
              status: "done",
              percent: 100,
              track: parsedTrack,
            };
            this.downloadStates.set(trackId, doneState);
            this._updateTrackDownloadUI(trackId, doneState);
            break;
          }
        }
      });
    }
  }

  _getPlayback() {
    try {
      return this.hooks.getPlayback ? this.hooks.getPlayback() : null;
    } catch (_) {
      return null;
    }
  }

  // Songs already in the library show Play/Pause instead of the download CTA.
  _applyLibraryMatches(tracks) {
    if (typeof this.hooks.findLibraryTrack !== "function") return;
    const claimed = new Set();
    for (const t of tracks) {
      const cur = this.downloadStates.get(t.id);
      if (cur && cur.fromLibrary) this.downloadStates.delete(t.id);
      else if (cur && cur.status && cur.status !== "idle") {
        if (cur.track) claimed.add(cur.track.id);
        continue;
      }
      let lib = null;
      try {
        lib = this.hooks.findLibraryTrack(t);
      } catch (_) {}
      // One library song can only back ONE result row.
      if (lib && !claimed.has(lib.id)) {
        claimed.add(lib.id);
        this.downloadStates.set(t.id, {
          status: "done",
          percent: 100,
          track: lib,
          fromLibrary: true,
        });
      }
    }
  }

  _onPlayClick(id) {
    const state = this.downloadStates.get(id);
    if (!state || state.status !== "done" || !state.track) return;
    if (this.currentPreviewAudio) {
      this.currentPreviewAudio.pause();
      this.currentPreviewAudio = null;
      this.playingTrackId = null;
    }
    const pb = this._getPlayback();
    if (
      pb &&
      this._samePb(pb, state.track) &&
      typeof this.hooks.togglePlay === "function"
    ) {
      this.hooks.togglePlay();
    } else if (typeof this.onPlayTrack === "function") {
      this.onPlayTrack(state.track);
    }
    setTimeout(() => this._syncPlaybackButtons(true), 120);
  }

  _syncPlaybackButtons(force = false) {
    if (!this.container.isConnected) {
      clearInterval(this._syncTimer);
      this._syncTimer = null;
      return;
    }
    const pb = this._getPlayback();
    const sig = pb ? `${pb.trackId}|${pb.filePath}|${pb.isPlaying}` : "";
    if (!force && sig === this._lastPbSig) return;
    this._lastPbSig = sig;
    for (const [id, st] of this.downloadStates) {
      if (st.status === "done" && st.track) this._updateTrackDownloadUI(id, st);
    }
  }

  render() {
    if (!this._syncTimer) {
      this._syncTimer = setInterval(() => this._syncPlaybackButtons(), 400);
    }
    this.container.innerHTML = `
      <div class="discovery-container" style="padding: 24px 32px 48px; box-sizing: border-box; color: var(--text-primary); scrollbar-width: none; -ms-overflow-style: none;">
        <!-- Header & Search -->
        <div class="discovery-header" style="margin-bottom: 24px;">
          <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 8px;">
            <h1 style="font-size: 28px; font-weight: 700; margin: 0; letter-spacing: -0.5px;">Music Search & Download </h1>
            <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.8px; padding: 2px 8px; border-radius: 6px; background: color-mix(in srgb, var(--green, #1ed760) 15%, transparent); color: var(--green, #1ed760); border: 1px solid color-mix(in srgb, var(--green, #1ed760) 30%, transparent); display: inline-flex; align-items: center; gap: 5px;">
              <span style="width: 5px; height: 5px; border-radius: 50%; background: var(--green, #1ed760);"></span>
              Beta
            </span>
          </div>
          <p style="color: var(--text-muted); font-size: 14px; margin: 0 0 20px 0;">
            Search any song and download high-quality M4A audio directly to your library.
          </p>

          <div class="discovery-search-wrap" style="position: relative; width: 100%; max-width: none; display: flex; align-items: center; gap: 10px;">
            <div style="position: relative; flex: 1; min-width: 0;">
            <input 
              type="text" 
              id="discovery-search-input" 
              placeholder="Search by song name, artist, or Spotify link..." 
              style="width: 100%; height: 46px; background: var(--dv-field-bg); border: 1px solid var(--dv-border); border-radius: 23px; padding: 0 54px 0 20px; color: var(--text-primary); font-size: 15px; outline: none; transition: border-color 0.2s;"
            />
            <button 
              id="discovery-search-btn" 
              data-tooltip="Search" 
              style="position: absolute; right: 6px; top: 5px; width: 36px; height: 36px; background: var(--green); border: none; border-radius: 50%; cursor: pointer; display: flex; align-items: center; justify-content: center; color: #000; transition: transform 0.15s, opacity 0.15s;"
              onmouseenter="this.style.opacity='0.85'; this.style.transform='scale(1.05)'"
              onmouseleave="this.style.opacity='1'; this.style.transform='scale(1)'"
            >
              <svg id="discovery-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="width: 18px; height: 18px;">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <div id="discovery-search-spinner" style="display: none; width: 18px; height: 18px; border: 2px solid rgba(0,0,0,0.25); border-top-color: #000; border-radius: 50%; animation: spin 0.8s linear infinite;"></div>
            </button>
            </div>
            <button id="discovery-video-dl-btn" title="Video Downloader" style="flex-shrink: 0; width: 46px; height: 46px; padding: 0; border-radius: 50%; border: 1px solid var(--dv-border, rgba(255,255,255,0.12)); background: var(--dv-field-bg, rgba(255,255,255,0.06)); color: var(--text-primary); cursor: pointer; display: flex; align-items: center; justify-content: center; transition: background 0.15s, border-color 0.15s;" onmouseenter="this.style.background='rgba(255,255,255,0.11)';this.style.borderColor='rgba(255,255,255,0.25)'" onmouseleave="this.style.background='var(--dv-field-bg, rgba(255,255,255,0.06))';this.style.borderColor='var(--dv-border, rgba(255,255,255,0.12))'">
              <svg width="18" height="18" viewBox="128 175 768 672" fill="currentColor" style="display: block;"><path d="M414.562 240.884c17.674 0 32 14.327 32 32 0 17.673-14.326 32-32 32H280c-48.601 0-88 39.399-88 88v302.014c0 48.602 39.399 88 88 88h466.766c48.601 0 88-39.398 88-88V549.966c0-17.673 14.327-32 32-32 17.673 0 32 14.327 32 32v144.932c0 83.948-68.053 152-152 152H280c-83.947 0-152-68.052-152-152V392.884c0-83.947 68.053-152 152-152h134.562zM422 479.254c0-24.634 26.667-40.03 48-27.713l126 72.746c21.333 12.317 21.333 43.109 0 55.426l-126 72.746c-21.333 12.317-48-3.079-48-27.713V479.254z m254.998-268.997c13.163-40.023 69.44-40.335 83.276-0.938l0.32 0.938 18.497 56.246 56.247 18.499c40.338 13.267 40.338 70.329 0 83.596l-56.247 18.497-18.497 56.247c-13.267 40.338-70.329 40.337-83.596 0l-18.499-56.247-56.246-18.497c-40.337-13.267-40.337-70.329 0-83.596l56.246-18.499 18.499-56.246z m39.143 85.837a44.002 44.002 0 0 1-28.051 28.051l-8.074 2.655 8.074 2.655a44.002 44.002 0 0 1 28.051 28.051l2.655 8.073 2.655-8.073 0.209-0.62a44.001 44.001 0 0 1 27.842-27.431l8.073-2.655-8.073-2.655a44.004 44.004 0 0 1-28.051-28.051l-2.655-8.074-2.655 8.074z"/></svg>
            </button>
          </div>
        </div>

        <!-- Search Results Grid / List -->
        <div id="discovery-results" style="display: flex; flex-direction: column; gap: 8px;">
          <div style="text-align: center; padding: 60px 0; color: var(--text-muted); font-size: 14px;">
            Type a song or artist above to start discovering music.
          </div>
        </div>
      </div>
    `;

    const input = this.container.querySelector("#discovery-search-input");
    const searchBtn = this.container.querySelector("#discovery-search-btn");
    if (input) {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          this._performSearch(input.value);
        }
      });
      input.addEventListener("focus", () => {
        input.style.borderColor = "var(--green)";
      });
      input.addEventListener("blur", () => {
        input.style.borderColor = "";
      });
    }
    if (searchBtn) {
      searchBtn.addEventListener("click", () => {
        if (input) this._performSearch(input.value);
      });
    }

    const videoDlBtn = this.container.querySelector("#discovery-video-dl-btn");
    if (videoDlBtn) {
      videoDlBtn.addEventListener("click", () => {
        // Placeholder — Video Downloader coming soon
        if (window._showActionToast) {
          window._showActionToast("Video Downloader coming soon! 🎬");
        } else {
          const t = document.createElement("div");
          t.className = "action-toast";
          t.innerHTML = "<span>Video Downloader coming soon! 🎬</span>";
          document.body.appendChild(t);
          setTimeout(() => { t.classList.add("action-toast-exit"); setTimeout(() => t.remove(), 250); }, 2200);
        }
      });
    }
  }

  async _performSearch(value) {
    const query = (value || "").trim();
    if (!query) {
      this._renderEmpty(
        "Type a song or artist above to start discovering music.",
      );
      return;
    }

    const spinner = this.container.querySelector("#discovery-search-spinner");
    const icon = this.container.querySelector("#discovery-search-icon");
    const btn = this.container.querySelector("#discovery-search-btn");
    const setBusy = (b) => {
      if (spinner) spinner.style.display = b ? "block" : "none";
      if (icon) icon.style.display = b ? "none" : "";
      if (btn) btn.style.pointerEvents = b ? "none" : "";
    };
    setBusy(true);
    this._searchBusyFn = setBusy;
    const searchId = (this._searchSeq = (this._searchSeq || 0) + 1);
    this.tracks = [];
    this._searchDone = false;

    try {
      const res = await this.novaAPI.invoke(
        "discovery:search",
        query,
        searchId,
      );
      if (searchId !== this._searchSeq) return;
      this._searchDone = true;
      setBusy(false);
      if (
        res &&
        res.success &&
        Array.isArray(res.results) &&
        res.results.length > 0
      ) {
        this.tracks = this._stableMerge(this.tracks, res.results);
        this._renderResults(this.tracks);
        return;
      }
      if (this.tracks && this.tracks.length > 0) return;

      if (res && res.success && Array.isArray(res.results)) {
        this.tracks = res.results;
        this._renderResults(this.tracks);
      } else {
        this._renderEmpty("No results found. Try another query.");
      }
    } catch (err) {
      this._searchDone = true;
      setBusy(false);
      this._renderEmpty("Error searching tracks: " + err.message);
    }
  }

  _scroller() {
    return document.getElementById("track-area");
  }

  _atTop() {
    const sc = this._scroller();
    return !sc || sc.scrollTop < 8;
  }

  // Keep rows already on screen in place; refresh their data, append new ones.
  _stableMerge(prev, next) {
    if (!prev || !prev.length) return next;
    const byId = new Map(next.map((t) => [t.id, t]));
    const seen = new Set();
    const out = [];
    for (const t of prev) {
      out.push(byId.get(t.id) || t);
      seen.add(t.id);
    }
    for (const t of next) if (!seen.has(t.id)) out.push(t);
    return out;
  }

  async _cancelDownload(id) {
    if (!id) return;
    (this._cancelledIds = this._cancelledIds || new Set()).add(id);
    this.downloadStates.delete(id);
    this._updateTrackDownloadUI(id, { status: "idle" });
    try {
      await this.novaAPI.invoke("discovery:cancel", { trackId: id });
    } catch (_) {}
  }

  _renderEmpty(message) {
    const list = this.container.querySelector("#discovery-results");
    if (!list) return;
    list.innerHTML = `
      <div style="text-align: center; padding: 60px 0; color: var(--text-muted); font-size: 14px;">
        ${message}
      </div>
    `;
  }

  _renderResults(tracks) {
    const list = this.container.querySelector("#discovery-results");
    if (!list) return;
    this._applyLibraryMatches(tracks);

    if (tracks.length === 0) {
      this._renderEmpty("No matching songs found.");
      return;
    }

    const sc = this._scroller();
    const prevTop = sc ? sc.scrollTop : 0;
    list.innerHTML = tracks
      .map((track) => {
        const durationMin = track.durationMs
          ? `${Math.floor(track.durationMs / 60000)}:${String(Math.floor((track.durationMs % 60000) / 1000)).padStart(2, "0")}`
          : "";

        const state = this.downloadStates.get(track.id) || { status: "idle" };
        const isDownloaded = state.status === "done";
        const rowPlaying = this._isRowPlaying(state, this._getPlayback());

        return `
          <div class="discovery-track-row ${isDownloaded ? "is-downloaded" : ""}${rowPlaying ? " is-playing" : ""}" data-id="${track.id}" style="display: flex; align-items: center; justify-content: space-between; padding: 10px 16px; border-radius: 8px; background: var(--dv-row-bg); transition: background 0.15s; cursor: ${isDownloaded ? "pointer" : "default"};">
            <!-- Left: Artwork & Info -->
            <div style="display: flex; align-items: center; gap: 14px; min-width: 0; flex: 1; padding-right: 32px;">
              <div class="discovery-art" style="position: relative; width: 44px; height: 44px; flex-shrink: 0; border-radius: 4px; overflow: hidden; background: #222;">
                <img src="${track.artworkThumbnail || track.artworkUrl}" alt="" style="width: 100%; height: 100%; object-fit: cover;" />
                ${isDownloaded ? DiscoveryView.EQ_HTML : ""}
              </div>

              <div style="min-width: 0; flex: 1; overflow: hidden;">
                <div style="font-weight: 600; font-size: 14px; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                  ${track.trackName}
                </div>
                <div style="font-size: 12px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px;">
                  ${track.artistName} • ${track.albumName || "Single"} ${track.releaseYear ? `(${track.releaseYear})` : ""}
                </div>
              </div>
            </div>

            <!-- Right: Duration & Download CTA -->
            <div style="display: flex; align-items: center; gap: 16px; flex-shrink: 0;">
              <span style="font-size: 12px; color: var(--text-muted); font-variant-numeric: tabular-nums;">
                ${durationMin}
              </span>

              <div class="download-btn-container" id="dl-container-${track.id}">
                ${this._getDownloadButtonHtml(track.id, state)}
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    // Attach listeners
    this._attachResultEvents();
    if (sc && prevTop) sc.scrollTop = prevTop;
  }

  _getDownloadButtonHtml(trackId, state) {
    if (state.status === "queued") {
      return `
        <div style="display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-muted, #888); font-weight: 500;">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width: 14px; height: 14px; opacity: 0.7;"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
          <span>Queued</span>
          <button class="action-cancel-btn" data-id="${trackId}" data-tooltip="Cancel queued download" style="display:flex;align-items:center;gap:4px;padding:3px 8px;border-radius:999px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.35);color:#ff6b6b;font-size:11px;font-weight:600;font-family:inherit;cursor:pointer;" onmouseover="this.style.background='#ef4444';this.style.color='#fff';" onmouseout="this.style.background='rgba(239,68,68,0.12)';this.style.color='#ff6b6b';"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" style="width:9px;height:9px;"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>Cancel</button>
        </div>
      `;
    }

    if (state.status === "downloading" || state.status === "resolving") {
      return `
        <div style="display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--green); font-weight: 500;">
          <div style="width: 14px; height: 14px; border: 2px solid color-mix(in srgb, var(--green) 30%, transparent); border-top-color: var(--green); border-radius: 50%; animation: spin 0.8s linear infinite;"></div>
          <span>${state.percent || 10}%</span>
          <button class="action-cancel-btn" data-id="${trackId}" data-tooltip="Cancel download" style="display:flex;align-items:center;gap:5px;padding:4px 10px 4px 8px;border-radius:999px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.35);color:#ff6b6b;font-size:11px;font-weight:600;font-family:inherit;cursor:pointer;transition:background .15s,color .15s,transform .1s;" onmouseover="this.style.background='#ef4444';this.style.color='#fff';" onmouseout="this.style.background='rgba(239,68,68,0.12)';this.style.color='#ff6b6b';" onmousedown="this.style.transform='scale(0.95)'" onmouseup="this.style.transform=''"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" style="width:10px;height:10px;"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>Cancel</button>
        </div>
      `;
    }

    if (state.status === "tagging") {
      return `<span style="font-size: 12px; color: #3b82f6;">Tagging...</span>`;
    }

    if (state.status === "verifying") {
      return `
        <div style="display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--green); font-weight: 500;">
          <div style="width: 14px; height: 14px; border: 2px solid color-mix(in srgb, var(--green) 30%, transparent); border-top-color: var(--green); border-radius: 50%; animation: spin 0.8s linear infinite;"></div>
          <span>Preparing...</span>
        </div>
      `;
    }

    if (state.status === "done") {
      const pb = this._getPlayback();
      const isPlaying = !!(
        pb &&
        state.track &&
        this._samePb(pb, state.track) &&
        pb.isPlaying
      );
      const icon = isPlaying
        ? `<svg viewBox="0 0 24 24" fill="currentColor" style="width: 14px; height: 14px;"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`
        : `<svg viewBox="0 0 24 24" fill="currentColor" style="width: 14px; height: 14px;"><polygon points="5 3 19 12 5 21" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/></svg>`;
      return `
        <button class="action-play-downloaded-btn" data-id="${trackId}" style="background: none; border: none; padding: 4px 8px; cursor: pointer; display: flex; align-items: center; gap: 6px; color: var(--green); font-size: 12px; font-weight: 600; transition: transform 0.15s ease;">
          ${icon}
          <span>${isPlaying ? "Pause" : "Play"}</span>
        </button>
      `;
    }

    return `
      <button class="action-download-btn" data-id="${trackId}" style="display: flex; align-items: center; gap: 6px; padding: 6px 14px; background: var(--dv-btn-bg); border: none; border-radius: 16px; color: var(--text-primary); font-size: 12px; font-weight: 500; cursor: pointer; transition: all 0.2s;">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width: 14px; height: 14px;">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
        <span>${this._fmt}</span>
      </button>
    `;
  }

  _attachResultEvents() {
    // 30s audio preview buttons
    this.container.querySelectorAll(".preview-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = btn.dataset.id;
        const url = btn.dataset.url;
        this._togglePreview(id, url, btn);
      });
    });

    // Download buttons
    this.container.querySelectorAll(".action-download-btn").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = btn.dataset.id;
        const track = this.tracks.find((t) => t.id === id);
        if (track) {
          this._startDownload(track);
        }
      });
    });

    // Cancel buttons
    this.container.querySelectorAll(".action-cancel-btn").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = btn.dataset.id;
        (this._cancelledIds = this._cancelledIds || new Set()).add(id);
        try {
          await this.novaAPI.invoke("discovery:cancel", { trackId: id });
        } catch (_) {}
        this.downloadStates.delete(id);
        this._updateTrackDownloadUI(id, { status: "idle" });
      });
    });

    // Clicking row of a downloaded song plays it
    this.container.querySelectorAll(".discovery-track-row").forEach((row) => {
      row.addEventListener("mouseenter", () => {
        row.style.background = "var(--dv-row-hover)";
      });
      row.addEventListener("mouseleave", () => {
        row.style.background = "var(--dv-row-bg)";
      });

      row.addEventListener("click", (e) => {
        if (
          e.target.closest(".preview-btn") ||
          e.target.closest(".action-download-btn") ||
          e.target.closest(".action-cancel-btn")
        )
          return;
        this._onPlayClick(row.dataset.id);
      });
    });

    // Play downloaded CTA
    this.container
      .querySelectorAll(".action-play-downloaded-btn")
      .forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          this._onPlayClick(btn.dataset.id);
        });
      });
  }

  _togglePreview(id, url, buttonEl) {
    if (this.playingTrackId === id) {
      if (this.currentPreviewAudio) {
        this.currentPreviewAudio.pause();
        this.currentPreviewAudio = null;
      }
      this.playingTrackId = null;
      buttonEl.classList.remove("playing");
      buttonEl.style.opacity = "1";
      buttonEl.innerHTML = `<svg viewBox="0 0 24 24" fill="#fff" style="width: 20px; height: 20px;"><polygon points="5,3 19,12 5,21" stroke="#fff" stroke-width="3" stroke-linejoin="round"/></svg>`;
      return;
    }

    if (this.currentPreviewAudio) {
      this.currentPreviewAudio.pause();
      this.container.querySelectorAll(".preview-btn.playing").forEach((b) => {
        b.classList.remove("playing");
        b.style.opacity = "1";
        b.innerHTML = `<svg viewBox="0 0 24 24" fill="#fff" style="width: 20px; height: 20px;"><polygon points="5,3 19,12 5,21" stroke="#fff" stroke-width="3" stroke-linejoin="round"/></svg>`;
      });
    }

    const audio = new Audio(url);
    this.currentPreviewAudio = audio;
    this.playingTrackId = id;
    buttonEl.classList.add("playing");
    buttonEl.style.opacity = "1";
    buttonEl.innerHTML = `<svg viewBox="0 0 24 24" fill="#fff" style="width: 20px; height: 20px;"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`;

    audio.play().catch((err) => {
      console.warn("Could not play preview audio:", err);
      this._togglePreview(id, url, buttonEl);
    });

    audio.onended = () => {
      this._togglePreview(id, url, buttonEl);
    };
  }

  async _startDownload(track) {
    // Duplicate guard: song already in the user's library → notify, skip download.
    if (typeof this.onCheckDuplicate === "function") {
      try {
        if (await this.onCheckDuplicate(track)) return;
      } catch (_) {}
    }
    this._cancelledIds?.delete(track.id);
    const activeCount = Array.from(this.downloadStates.values()).filter(
      (st) =>
        st &&
        (st.status === "downloading" ||
          st.status === "resolving" ||
          st.status === "tagging" ||
          st.status === "verifying"),
    ).length;
    const initialStatus = activeCount >= 2 ? "queued" : "resolving";
    const initialState = {
      status: initialStatus,
      percent: initialStatus === "queued" ? 2 : 5,
    };
    this.downloadStates.set(track.id, initialState);
    this._updateTrackDownloadUI(track.id, initialState);

    try {
      const res = await this.novaAPI.invoke("discovery:download", track);
      if (res && res.success) {
        // Show "verifying" state while we wait for library:track-added confirmation
        // that the file is fully saved and scannable before showing the Play button.
        const savedPath = res.filePath;
        const verifyingState = {
          status: "verifying",
          percent: 100,
          _pendingFilePath: savedPath,
          track: res.track || {
            id: track.id,
            title: track.trackName,
            artist: track.artistName,
            album: track.albumName,
            filePath: savedPath,
            duration: track.durationMs
              ? Math.round(track.durationMs / 1000)
              : 0,
            coverArt: track.artworkUrl,
            _hasCoverArt: !!track.artworkUrl,
          },
        };
        this.downloadStates.set(track.id, verifyingState);
        this._updateTrackDownloadUI(track.id, verifyingState);

        // Fallback: if library:track-added doesn't arrive within 4s, promote anyway
        // (handles edge cases where the IPC event was missed)
        setTimeout(() => {
          const current = this.downloadStates.get(track.id);
          if (current && current.status === "verifying") {
            const doneState = {
              status: "done",
              percent: 100,
              track: current.track,
            };
            this.downloadStates.set(track.id, doneState);
            this._updateTrackDownloadUI(track.id, doneState);
          }
        }, 4000);
      } else {
        const msg = res?.error || "Unknown error";
        if (
          !res?.cancelled &&
          !(this._cancelledIds && this._cancelledIds.has(track.id))
        )
          this._showToast("Download failed: " + msg);
        this.downloadStates.delete(track.id);
        this._updateTrackDownloadUI(track.id, { status: "idle" });
      }
    } catch (err) {
      if (!(this._cancelledIds && this._cancelledIds.has(track.id)))
        this._showToast("Download error: " + err.message);
      this.downloadStates.delete(track.id);
      this._updateTrackDownloadUI(track.id, { status: "idle" });
    }
  }

  _isRowPlaying(state, pb) {
    return !!(
      state &&
      state.status === "done" &&
      state.track &&
      pb &&
      this._samePb(pb, state.track) &&
      pb.isPlaying
    );
  }

  _samePb(pb, t) {
    if (!pb || !t) return false;
    if (pb.trackId != null && pb.trackId === t.id) return true;
    return !!(pb.filePath && t.filePath && pb.filePath === t.filePath);
  }

  _updateTrackDownloadUI(trackId, state) {
    const container = this.container.querySelector(`#dl-container-${trackId}`);
    if (container) {
      container.innerHTML = this._getDownloadButtonHtml(trackId, state);
      const row = this.container.querySelector(
        `.discovery-track-row[data-id="${trackId}"]`,
      );
      if (row) {
        row.classList.toggle(
          "is-playing",
          this._isRowPlaying(state, this._getPlayback()),
        );
        if (state.status === "done") {
          const art = row.querySelector(".discovery-art");
          if (art && !art.querySelector(".eq-icon")) {
            art.insertAdjacentHTML("beforeend", DiscoveryView.EQ_HTML);
          }
          row.classList.add("is-downloaded");
          row.style.cursor = "pointer";
        } else {
          row.classList.remove("is-downloaded");
          row.style.cursor = "default";
        }
      }

      // Re-attach download click if idle
      if (state.status === "idle") {
        const btn = container.querySelector(".action-download-btn");
        if (btn) {
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            const track = this.tracks.find((t) => t.id === trackId);
            if (track) this._startDownload(track);
          });
        }
      }

      // Attach play click if done
      if (state.status === "done") {
        const playBtn = container.querySelector(".action-play-downloaded-btn");
        if (playBtn) {
          playBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            this._onPlayClick(trackId);
          });
        }
      }
    }
  }
}

DiscoveryView.EQ_HTML =
  '<div class="eq-icon"><div class="eq-bar"></div><div class="eq-bar"></div><div class="eq-bar"></div></div>';

if (typeof module !== "undefined" && module.exports) {
  module.exports = DiscoveryView;
}
