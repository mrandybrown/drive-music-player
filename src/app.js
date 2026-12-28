import { APP_CONFIG } from "../config.js";
import { extractAudioMetadata } from "./audioMetadata.js";
import { listAudioFiles, listFolderChildren } from "./driveApi.js";
import { driveAuth } from "./driveAuth.js";
import { musicPlayer, PLAYBACK_MODES } from "./player.js";
import { playlistStore } from "./store.js";
import {
  cleanTitle,
  debounce,
  escapeHtml,
  formatBytes,
  formatDate,
  formatDateTime,
  formatDuration,
  formatTotalDuration
} from "./utils.js";

const THEME_STORAGE_KEY = "dmp_ui_theme";
const UI_THEMES = [
  { id: "midnight", name: "Midnight Sky", bg: "#0b0f17", accent: "#38bdf8", metaColor: "#0b0f17" },
  { id: "emerald", name: "Emerald Studio", bg: "#07110e", accent: "#34d399", metaColor: "#07110e" },
  { id: "sunset", name: "Sunset Amber", bg: "#130b0a", accent: "#fb923c", metaColor: "#130b0a" },
  { id: "violet", name: "Neon Synth", bg: "#0c0916", accent: "#e879f9", metaColor: "#0c0916" },
  { id: "ocean", name: "Deep Ocean", bg: "#06101c", accent: "#22d3ee", metaColor: "#06101c" },
  { id: "daylight", name: "Daylight Clean", bg: "#f1f5f9", accent: "#0284c7", metaColor: "#f1f5f9" }
];

function getDefaultTheme() {
  const saved = localStorage.getItem(THEME_STORAGE_KEY) || "midnight";
  return UI_THEMES.some((t) => t.id === saved) ? saved : "midnight";
}

function getTheme() {
  const active = playlistStore.getState().activePlaylist;
  if (active?.theme && UI_THEMES.some((t) => t.id === active.theme)) {
    return active.theme;
  }
  return getDefaultTheme();
}

function applyTheme(themeId) {
  const theme = UI_THEMES.find((t) => t.id === themeId) || UI_THEMES[0];
  document.documentElement.setAttribute("data-theme", theme.id);
  const meta = document.getElementById("meta-theme-color");
  if (meta) meta.setAttribute("content", theme.metaColor);
}

function setThemeForActivePlaylist(themeId) {
  const active = playlistStore.getState().activePlaylist;
  if (active) {
    playlistStore.updatePlaylistDetails(active.id, { theme: themeId });
  } else {
    localStorage.setItem(THEME_STORAGE_KEY, themeId);
    applyTheme(themeId);
    renderAll();
  }
}

function renderThemeSwatchGrid(selectedId, dataAttr = "data-pick-theme") {
  return `
    <div class="theme-grid">
      ${UI_THEMES.map(
        (t) => `
        <button type="button" class="theme-card ${selectedId === t.id ? "active" : ""}" ${dataAttr}="${t.id}">
          <span class="theme-swatch" style="background:${t.bg};">
            <span class="theme-swatch-accent" style="background:${t.accent};"></span>
          </span>
          <span>${escapeHtml(t.name)}</span>
        </button>`
      ).join("")}
    </div>
  `;
}

const uiState = {
  view: "playlists", // playlists | library | settings
  playlistFilter: "",
  sortBy: "custom", // custom | title | created | modified | duration
  sortDir: "asc",
  libraryTab: "all", // all | folders
  librarySearch: "",
  libraryLoading: false,
  libraryError: "",
  libraryFiles: [],
  libraryNextPageToken: null,
  selectedFileIds: new Set(),
  targetPlaylistId: "",
  folderStack: [{ id: "root", name: "My Drive" }],
  folderList: [],
  scanningDurations: false,
  refreshingPlaylist: false,
  dragFromIndex: null
};

const el = {
  sidebarPlaylists: document.getElementById("sidebar-playlists"),
  sidebarAuthFooter: document.getElementById("sidebar-auth-footer"),
  topbarActions: document.getElementById("topbar-actions"),
  syncPill: document.getElementById("sync-pill"),
  mainContent: document.getElementById("main-content"),
  modalRoot: document.getElementById("modal-root"),
  toastRoot: document.getElementById("toast-root"),
  playerTitle: document.getElementById("player-title"),
  playerSub: document.getElementById("player-sub"),
  playerPlayPause: document.getElementById("btn-play-pause"),
  playerPrev: document.getElementById("btn-prev"),
  playerNext: document.getElementById("btn-next"),
  playerShuffle: document.getElementById("btn-shuffle"),
  playerPlaybackMode: document.getElementById("player-playback-mode"),
  playerSeek: document.getElementById("player-seek"),
  playerTimeCur: document.getElementById("player-time-cur"),
  playerTimeDur: document.getElementById("player-time-dur"),
  playerVolume: document.getElementById("player-volume"),
  playerStreamBadge: document.getElementById("player-stream-badge"),
  playerTrackInfo: document.getElementById("player-track-info")
};

let seekingActive = false;

function showToast(message, type = "info") {
  const node = document.createElement("div");
  node.className = `toast ${type}`;
  node.textContent = message;
  el.toastRoot.appendChild(node);
  setTimeout(() => node.remove(), 3800);
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data?.type === "REQUEST_AUTH_TOKEN" && event.ports?.[0]) {
        event.ports[0].postMessage({ token: driveAuth.getToken() });
      }
    });
    await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    await driveAuth.syncTokenToServiceWorker();
  } catch (err) {
    console.warn("Service worker registration skipped:", err);
  }
}

function setView(view) {
  uiState.view = view;
  if (view === "library" && driveAuth.isSignedIn() && uiState.libraryFiles.length === 0) {
    loadLibraryView();
  }
  renderAll();
}

function renderNavActive() {
  document.querySelectorAll("[data-nav]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.nav === uiState.view);
  });
}

function renderSyncPill() {
  const auth = driveAuth.getState();
  const store = playlistStore.getState();
  el.syncPill.className = "sync-pill";

  if (!auth.isSignedIn) {
    el.syncPill.querySelector(".sync-text").textContent = "Not signed in";
    return;
  }

  if (store.syncStatus === "syncing") {
    el.syncPill.classList.add("syncing");
    el.syncPill.querySelector(".sync-text").textContent = "Syncing with Drive...";
  } else if (store.syncStatus === "error") {
    el.syncPill.classList.add("error");
    el.syncPill.querySelector(".sync-text").textContent = "Sync error";
  } else if (store.syncStatus === "saved") {
    el.syncPill.classList.add("saved");
    el.syncPill.querySelector(".sync-text").textContent = "Synced to Drive";
  } else {
    el.syncPill.querySelector(".sync-text").textContent = "Connected";
  }
}

function renderTopbarActions() {
  const auth = driveAuth.getState();
  const active = playlistStore.getState().activePlaylist;
  const activeTheme = getTheme();
  const themeTitle = active
    ? `Color theme for "${active.name}"`
    : "Default UI color theme";
  const parts = [
    `<select id="topbar-theme-select" class="theme-select" aria-label="Playlist color theme" title="${escapeHtml(themeTitle)}">
      ${UI_THEMES.map((t) => `<option value="${t.id}" ${t.id === activeTheme ? "selected" : ""}>${escapeHtml(t.name)}</option>`).join("")}
    </select>`
  ];
  if (auth.isSignedIn) {
    parts.push(`<button class="btn btn-sm" id="btn-sync-now" title="Sync playlists from Google Drive">&#8635; Sync</button>`);
    parts.push(`<button class="btn btn-sm btn-primary" id="btn-top-new-pl">+ Playlist</button>`);
  } else if (auth.clientId) {
    parts.push(`<button class="btn btn-sm btn-primary" id="btn-top-signin">Sign in with Google</button>`);
  } else {
    parts.push(`<button class="btn btn-sm btn-primary" id="btn-top-setup">Setup Drive</button>`);
  }
  el.topbarActions.innerHTML = parts.join("");

  document.getElementById("topbar-theme-select")?.addEventListener("change", (e) => {
    setThemeForActivePlaylist(e.target.value);
    e.target.blur();
  });
  document.getElementById("btn-sync-now")?.addEventListener("click", handleManualSync);
  document.getElementById("btn-top-new-pl")?.addEventListener("click", openCreatePlaylistModal);
  document.getElementById("btn-top-signin")?.addEventListener("click", handleSignIn);
  document.getElementById("btn-top-setup")?.addEventListener("click", () => setView("settings"));
}

function renderSidebar() {
  const { playlists, activePlaylistId } = playlistStore.getState();
  if (playlists.length === 0) {
    el.sidebarPlaylists.innerHTML = `<div style="padding:10px;font-size:0.82rem;color:var(--text-dim);">No playlists yet.</div>`;
  } else {
    el.sidebarPlaylists.innerHTML = playlists
      .map((pl) => {
        const plTheme = UI_THEMES.find((t) => t.id === pl.theme) || UI_THEMES[0];
        return `
      <button class="side-pl-btn ${pl.id === activePlaylistId && uiState.view === "playlists" ? "active" : ""}" data-pl-id="${escapeHtml(pl.id)}">
        <span style="display:flex;align-items:center;gap:8px;min-width:0;">
          <span style="width:8px;height:8px;border-radius:50%;background:${plTheme.accent};flex-shrink:0;"></span>
          <span class="side-pl-name">${escapeHtml(pl.name)}</span>
        </span>
        <span class="side-pl-count">${pl.tracks.length}</span>
      </button>`;
      })
      .join("");

    el.sidebarPlaylists.querySelectorAll("[data-pl-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        playlistStore.setActivePlaylist(btn.dataset.plId);
        uiState.view = "playlists";
        renderAll();
      });
    });
  }

  const auth = driveAuth.getState();
  if (auth.isSignedIn) {
    const label = auth.user?.displayName || auth.user?.emailAddress || "Google Drive";
    el.sidebarAuthFooter.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <div style="min-width:0;">
          <div style="font-size:0.83rem;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(label)}</div>
          <div style="font-size:0.74rem;color:var(--text-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(auth.user?.emailAddress || "Connected")}</div>
        </div>
        <button class="btn btn-sm" id="btn-side-signout">Sign out</button>
      </div>
    `;
    document.getElementById("btn-side-signout")?.addEventListener("click", handleSignOut);
  } else {
    el.sidebarAuthFooter.innerHTML = `
      <button class="btn btn-primary" style="width:100%;" id="btn-side-signin">
        ${auth.clientId ? "Sign in with Google" : "Configure Google Drive"}
      </button>
    `;
    document.getElementById("btn-side-signin")?.addEventListener("click", () => {
      if (auth.clientId) handleSignIn();
      else setView("settings");
    });
  }
}

function renderOnboardingCard() {
  const clientId = driveAuth.getClientId();
  const origin = window.location.origin;

  if (!clientId) {
    return `
      <div class="card empty-state">
        <h2>Connect Your Google Drive</h2>
        <p style="color:var(--text-muted);">
          Create music playlists from audio files in Google Drive and access the exact same playlists on your computer and phone.
        </p>
        <ol class="setup-steps">
          <li>Open <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener" style="color:var(--accent);">Google Cloud Console &rarr; Credentials</a> and enable the <strong>Google Drive API</strong>.</li>
          <li>Create an <strong>OAuth 2.0 Client ID</strong> (Application type: <strong>Web application</strong>).</li>
          <li>Under <strong>Authorized JavaScript origins</strong>, add:<br><code>${escapeHtml(origin)}</code></li>
          <li>Under <strong>OAuth consent screen &rarr; Test users</strong>, add your Gmail address while in Testing mode.</li>
          <li>Paste your Client ID below and sign in.</li>
        </ol>
        <div class="form-row" style="margin-top:16px;text-align:left;">
          <label for="onboard-client-id">Google OAuth Client ID</label>
          <div class="inline-group">
            <input id="onboard-client-id" class="input" placeholder="1234567890-xxxx.apps.googleusercontent.com" />
            <button class="btn btn-primary" id="btn-onboard-save">Save &amp; Sign In</button>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="card empty-state">
      <h2>Sign in to Google Drive</h2>
      <p style="color:var(--text-muted);">
        Sign in with your Google account to load your synced playlists from <code>${escapeHtml(APP_CONFIG.DRIVE_FOLDER_NAME)}/${escapeHtml(APP_CONFIG.PLAYLIST_FILE_NAME)}</code> and stream your audio files.
      </p>
      <div style="display:flex;justify-content:center;gap:10px;margin-top:16px;">
        <button class="btn btn-primary" id="btn-welcome-signin">Sign in with Google</button>
        <button class="btn" id="btn-welcome-settings">Settings</button>
      </div>
    </div>
  `;
}

function getSortedFilteredTracks(playlist) {
  const filter = uiState.playlistFilter.trim().toLowerCase();
  const indexed = playlist.tracks.map((track, originalIndex) => ({ track, originalIndex }));

  const filtered = filter
    ? indexed.filter(
        ({ track }) =>
          (track.title || "").toLowerCase().includes(filter) ||
          (track.fileName || "").toLowerCase().includes(filter) ||
          (track.artist || "").toLowerCase().includes(filter)
      )
    : indexed;

  if (uiState.sortBy === "custom") {
    return filtered;
  }

  const dir = uiState.sortDir === "desc" ? -1 : 1;
  return [...filtered].sort((a, b) => {
    const ta = a.track;
    const tb = b.track;
    switch (uiState.sortBy) {
      case "title":
        return dir * (ta.title || "").localeCompare(tb.title || "", undefined, { sensitivity: "base" });
      case "created":
        return dir * (Date.parse(ta.createdTime || 0) - Date.parse(tb.createdTime || 0));
      case "modified":
        return dir * (Date.parse(ta.modifiedTime || 0) - Date.parse(tb.modifiedTime || 0));
      case "duration":
        return dir * ((ta.duration ?? -1) - (tb.duration ?? -1));
      default:
        return 0;
    }
  });
}

function renderPlaylistsView() {
  const auth = driveAuth.getState();
  const { playlists, activePlaylist, lastSyncedAt } = playlistStore.getState();

  if (!auth.isSignedIn && playlists.length === 0) {
    el.mainContent.innerHTML = renderOnboardingCard();
    wireOnboardingHandlers();
    return;
  }

  const mobileStripHtml = `
    <div class="mobile-playlist-strip">
      <button class="pl-chip" id="btn-mobile-new-pl">+ New</button>
      ${playlists
        .map(
          (pl) => `
        <button class="pl-chip ${pl.id === activePlaylist?.id ? "active" : ""}" data-m-pl-id="${escapeHtml(pl.id)}">
          ${escapeHtml(pl.name)} (${pl.tracks.length})
        </button>`
        )
        .join("")}
    </div>
  `;

  if (!activePlaylist) {
    el.mainContent.innerHTML = `
      ${mobileStripHtml}
      <div class="card empty-state">
        <h2>Create your first playlist</h2>
        <p style="color:var(--text-muted);">
          Organize audio files from Google Drive into playlists that sync automatically between your computer and mobile device.
        </p>
        <div style="display:flex;justify-content:center;gap:10px;margin-top:16px;">
          <button class="btn btn-primary" id="btn-empty-new-pl">+ Create Playlist</button>
          <button class="btn" id="btn-empty-browse">Browse Drive Audio</button>
        </div>
      </div>
    `;
    wirePlaylistStripEvents();
    document.getElementById("btn-empty-new-pl")?.addEventListener("click", openCreatePlaylistModal);
    document.getElementById("btn-empty-browse")?.addEventListener("click", () => setView("library"));
    return;
  }

  const totalSec = activePlaylist.tracks.reduce((acc, t) => acc + (Number(t.duration) || 0), 0);
  const rows = getSortedFilteredTracks(activePlaylist);
  const playerState = musicPlayer.getState();
  const isCustomOrder = uiState.sortBy === "custom" && !uiState.playlistFilter.trim();

  const sortArrow = (col) =>
    uiState.sortBy === col ? (uiState.sortDir === "asc" ? " ▲" : " ▼") : "";

  el.mainContent.innerHTML = `
    ${mobileStripHtml}
    ${
      !auth.isSignedIn
        ? `<div class="bulk-bar" style="margin-bottom:14px;">
             <span>Showing cached playlists. Sign in to stream latest Drive audio and sync changes.</span>
             <button class="btn btn-sm btn-primary" id="btn-banner-signin">Sign in with Google</button>
           </div>`
        : ""
    }
    <section class="playlist-hero">
      <div class="hero-left">
        <div class="hero-art">&#9835;</div>
        <div>
          <h1 class="hero-title">${escapeHtml(activePlaylist.name)}</h1>
          ${activePlaylist.description ? `<p class="hero-desc">${escapeHtml(activePlaylist.description)}</p>` : ""}
          <div class="hero-stats">
            <span>${activePlaylist.tracks.length} song${activePlaylist.tracks.length === 1 ? "" : "s"}</span>
            <span>&bull;</span>
            <span>${formatTotalDuration(totalSec)}</span>
            ${lastSyncedAt ? `<span>&bull;</span><span>Synced ${formatDateTime(lastSyncedAt)}</span>` : ""}
          </div>
        </div>
      </div>
      <div class="hero-actions">
        <button class="btn btn-primary" id="btn-play-all" ${activePlaylist.tracks.length ? "" : "disabled"}>&#9654; Play</button>
        <button class="btn" id="btn-add-songs">+ Add Songs</button>
        <button class="btn" id="btn-refresh-latest" ${uiState.refreshingPlaylist ? "disabled" : ""}>
          ${uiState.refreshingPlaylist ? "Checking Drive..." : "&#8635; Refresh Latest"}
        </button>
        <button class="btn" id="btn-scan-durations" ${uiState.scanningDurations ? "disabled" : ""}>
          ${uiState.scanningDurations ? "Scanning..." : "Scan Durations"}
        </button>
        <button class="btn" id="btn-edit-pl">Edit</button>
        <button class="btn" id="btn-dup-pl" title="Duplicate playlist">Copy</button>
        <button class="btn btn-danger" id="btn-del-pl">Delete</button>
      </div>
    </section>

    <div class="toolbar">
      <div class="toolbar-left">
        <input id="pl-search-input" class="input search-box" placeholder="Filter songs in playlist..." value="${escapeHtml(uiState.playlistFilter)}" />
      </div>
      <div class="toolbar-right">
        <label for="pl-sort-select" style="font-size:0.82rem;color:var(--text-muted);">Sort:</label>
        <select id="pl-sort-select" class="select" style="width:auto;">
          <option value="custom" ${uiState.sortBy === "custom" ? "selected" : ""}>Custom Order</option>
          <option value="title" ${uiState.sortBy === "title" ? "selected" : ""}>Title</option>
          <option value="created" ${uiState.sortBy === "created" ? "selected" : ""}>Created Date</option>
          <option value="modified" ${uiState.sortBy === "modified" ? "selected" : ""}>Modified Date</option>
          <option value="duration" ${uiState.sortBy === "duration" ? "selected" : ""}>Duration</option>
        </select>
        ${
          uiState.sortBy !== "custom"
            ? `<button class="btn btn-sm" id="btn-toggle-sort-dir">${uiState.sortDir === "asc" ? "Asc ↑" : "Desc ↓"}</button>`
            : ""
        }
      </div>
    </div>

    ${
      rows.length === 0
        ? `<div class="card empty-state">
             <h3>${activePlaylist.tracks.length === 0 ? "This playlist is empty" : "No matching songs"}</h3>
             <p style="color:var(--text-muted);">
               ${activePlaylist.tracks.length === 0 ? "Browse your Google Drive audio files to add songs here." : "Try clearing the search filter."}
             </p>
             ${activePlaylist.tracks.length === 0 ? `<button class="btn btn-primary" id="btn-empty-add-songs">+ Browse Drive Audio</button>` : ""}
           </div>`
        : `
      <!-- Desktop Table -->
      <div class="track-table-wrap playlist-table-desktop">
        <table class="track-table">
          <thead>
            <tr>
              <th class="col-num">#</th>
              <th class="col-title sortable" data-sort="title">Title${sortArrow("title")}</th>
              <th class="col-date sortable" data-sort="created">Created Date${sortArrow("created")}</th>
              <th class="col-date sortable" data-sort="modified">Modified Date${sortArrow("modified")}</th>
              <th class="col-dur sortable" data-sort="duration">Duration${sortArrow("duration")}</th>
              <th class="col-actions">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(({ track, originalIndex }, displayIdx) => {
                const isPlaying =
                  playerState.currentTrack?.fileId === track.fileId &&
                  playerState.queuePlaylistId === activePlaylist.id;
                return `
              <tr class="track-row ${isPlaying ? "playing" : ""}"
                  data-track-uid="${escapeHtml(track.uid)}"
                  data-orig-index="${originalIndex}"
                  draggable="${isCustomOrder ? "true" : "false"}">
                <td class="col-num">
                  ${isCustomOrder ? `<span class="drag-handle" title="Drag to reorder">&#8942;&#8942;</span>` : displayIdx + 1}
                </td>
                <td class="col-title">
                  <div class="track-title-cell">
                    <button class="play-cell-btn" data-play-index="${originalIndex}" title="Play latest version">
                      ${isPlaying && playerState.playing ? "&#10074;&#10074;" : "&#9654;"}
                    </button>
                    <div>
                      <div class="track-name-main">${escapeHtml(track.title)}</div>
                      <div class="track-name-sub">
                        <span>${escapeHtml(track.artist ? `${track.artist} • ${track.fileName}` : track.fileName)}</span>
                        ${track.updatedRecently ? `<span class="badge badge-updated">Updated in Drive</span>` : ""}
                        ${track.missing ? `<span class="badge badge-missing">Missing in Drive</span>` : ""}
                      </div>
                    </div>
                  </div>
                </td>
                <td class="col-date" title="${escapeHtml(formatDateTime(track.createdTime))}">${escapeHtml(formatDate(track.createdTime))}</td>
                <td class="col-date" title="${escapeHtml(formatDateTime(track.modifiedTime))}">${escapeHtml(formatDate(track.modifiedTime))}</td>
                <td class="col-dur">${escapeHtml(formatDuration(track.duration))}</td>
                <td class="col-actions">
                  <div class="action-group">
                    ${
                      track.suggestedReplacement
                        ? `<button class="btn btn-sm btn-primary" data-relink-uid="${escapeHtml(track.uid)}">Relink</button>`
                        : ""
                    }
                    ${
                      isCustomOrder
                        ? `<button class="icon-btn" data-move-up="${originalIndex}" title="Move up" ${originalIndex === 0 ? "disabled" : ""}>&#8593;</button>
                           <button class="icon-btn" data-move-down="${originalIndex}" title="Move down" ${originalIndex === activePlaylist.tracks.length - 1 ? "disabled" : ""}>&#8595;</button>`
                        : ""
                    }
                    <button class="icon-btn" data-info-uid="${escapeHtml(track.uid)}" title="Song details">&#9432;</button>
                    <button class="icon-btn" data-remove-uid="${escapeHtml(track.uid)}" title="Remove from playlist">&times;</button>
                  </div>
                </td>
              </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>

      <!-- Mobile Cards -->
      <div class="mobile-track-list">
        ${rows
          .map(({ track, originalIndex }) => {
            const isPlaying =
              playerState.currentTrack?.fileId === track.fileId &&
              playerState.queuePlaylistId === activePlaylist.id;
            return `
          <div class="mobile-track-card ${isPlaying ? "playing" : ""}">
            <div class="m-track-top">
              <button class="play-cell-btn" data-play-index="${originalIndex}" title="Play">
                ${isPlaying && playerState.playing ? "&#10074;&#10074;" : "&#9654;"}
              </button>
              <div style="min-width:0;flex:1;">
                <div class="track-name-main">${escapeHtml(track.title)}</div>
                <div class="track-name-sub">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(track.fileName)}</span>
                  ${track.updatedRecently ? `<span class="badge badge-updated">Updated</span>` : ""}
                  ${track.missing ? `<span class="badge badge-missing">Missing</span>` : ""}
                </div>
              </div>
            </div>
            <div class="m-track-meta-grid">
              <div><span class="m-meta-label">Created</span>${escapeHtml(formatDate(track.createdTime))}</div>
              <div><span class="m-meta-label">Modified</span>${escapeHtml(formatDate(track.modifiedTime))}</div>
              <div><span class="m-meta-label">Duration</span>${escapeHtml(formatDuration(track.duration))}</div>
            </div>
            <div class="m-track-actions">
              <div class="action-group">
                ${
                  isCustomOrder
                    ? `<button class="btn btn-sm" data-move-up="${originalIndex}" ${originalIndex === 0 ? "disabled" : ""}>&#8593;</button>
                       <button class="btn btn-sm" data-move-down="${originalIndex}" ${originalIndex === activePlaylist.tracks.length - 1 ? "disabled" : ""}>&#8595;</button>`
                    : ""
                }
                ${
                  track.suggestedReplacement
                    ? `<button class="btn btn-sm btn-primary" data-relink-uid="${escapeHtml(track.uid)}">Relink</button>`
                    : ""
                }
              </div>
              <div class="action-group">
                <button class="btn btn-sm" data-info-uid="${escapeHtml(track.uid)}">Info</button>
                <button class="btn btn-sm btn-danger" data-remove-uid="${escapeHtml(track.uid)}">Remove</button>
              </div>
            </div>
          </div>`;
          })
          .join("")}
      </div>
    `
    }
  `;

  wirePlaylistStripEvents();
  document.getElementById("btn-banner-signin")?.addEventListener("click", handleSignIn);
  document.getElementById("btn-empty-add-songs")?.addEventListener("click", () => setView("library"));
  document.getElementById("btn-play-all")?.addEventListener("click", (e) => {
    e.currentTarget.blur();
    musicPlayer.playPlaylist(activePlaylist, 0);
  });
  document.getElementById("btn-add-songs")?.addEventListener("click", () => {
    uiState.targetPlaylistId = activePlaylist.id;
    setView("library");
  });
  document.getElementById("btn-refresh-latest")?.addEventListener("click", () => handleRefreshPlaylist(activePlaylist.id));
  document.getElementById("btn-scan-durations")?.addEventListener("click", () => scanPlaylistDurations(activePlaylist.id, { force: true }));
  document.getElementById("btn-edit-pl")?.addEventListener("click", () => openEditPlaylistModal(activePlaylist));
  document.getElementById("btn-dup-pl")?.addEventListener("click", () => {
    const copy = playlistStore.duplicatePlaylist(activePlaylist.id);
    if (copy) showToast(`Duplicated "${copy.name}"`, "success");
  });
  document.getElementById("btn-del-pl")?.addEventListener("click", () => {
    if (confirm(`Delete playlist "${activePlaylist.name}"? Your audio files in Google Drive are not affected.`)) {
      playlistStore.deletePlaylist(activePlaylist.id);
      showToast("Playlist deleted", "info");
    }
  });

  const searchInput = document.getElementById("pl-search-input");
  searchInput?.addEventListener("input", (e) => {
    uiState.playlistFilter = e.target.value;
    renderPlaylistsView();
    const restored = document.getElementById("pl-search-input");
    if (restored) {
      restored.focus();
      restored.setSelectionRange(restored.value.length, restored.value.length);
    }
  });

  document.getElementById("pl-sort-select")?.addEventListener("change", (e) => {
    uiState.sortBy = e.target.value;
    renderPlaylistsView();
  });
  document.getElementById("btn-toggle-sort-dir")?.addEventListener("click", () => {
    uiState.sortDir = uiState.sortDir === "asc" ? "desc" : "asc";
    renderPlaylistsView();
  });

  el.mainContent.querySelectorAll("th[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const col = th.dataset.sort;
      if (uiState.sortBy === col) {
        uiState.sortDir = uiState.sortDir === "asc" ? "desc" : "asc";
      } else {
        uiState.sortBy = col;
        uiState.sortDir = "asc";
      }
      renderPlaylistsView();
    });
  });

  el.mainContent.querySelectorAll("[data-play-index]").forEach((btn) => {
    btn.addEventListener("click", () => {
      btn.blur();
      const idx = Number(btn.dataset.playIndex);
      const isSame =
        playerState.currentTrack?.fileId === activePlaylist.tracks[idx]?.fileId &&
        playerState.queuePlaylistId === activePlaylist.id;
      if (isSame) {
        musicPlayer.togglePlay();
      } else {
        musicPlayer.playPlaylist(activePlaylist, idx);
      }
    });
  });

  el.mainContent.querySelectorAll("[data-move-up]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.moveUp);
      playlistStore.moveTrack(activePlaylist.id, idx, idx - 1);
    });
  });

  el.mainContent.querySelectorAll("[data-move-down]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.moveDown);
      playlistStore.moveTrack(activePlaylist.id, idx, idx + 1);
    });
  });

  el.mainContent.querySelectorAll("[data-remove-uid]").forEach((btn) => {
    btn.addEventListener("click", () => {
      playlistStore.removeTrack(activePlaylist.id, btn.dataset.removeUid);
      showToast("Removed from playlist", "info");
    });
  });

  el.mainContent.querySelectorAll("[data-info-uid]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const track = activePlaylist.tracks.find((t) => t.uid === btn.dataset.infoUid);
      if (track) openTrackInfoModal(activePlaylist.id, track);
    });
  });

  el.mainContent.querySelectorAll("[data-relink-uid]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const track = activePlaylist.tracks.find((t) => t.uid === btn.dataset.relinkUid);
      if (track?.suggestedReplacement) {
        const updated = playlistStore.relinkTrack(activePlaylist.id, track.uid, track.suggestedReplacement);
        showToast(`Relinked "${updated.title}" to latest file in Drive`, "success");
        scanPlaylistDurations(activePlaylist.id);
      }
    });
  });

  if (isCustomOrder) {
    el.mainContent.querySelectorAll(".track-row[draggable='true']").forEach((row) => {
      row.addEventListener("dragstart", (e) => {
        uiState.dragFromIndex = Number(row.dataset.origIndex);
        row.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
      });
      row.addEventListener("dragend", () => {
        row.classList.remove("dragging");
        uiState.dragFromIndex = null;
        el.mainContent.querySelectorAll(".drag-over").forEach((n) => n.classList.remove("drag-over"));
      });
      row.addEventListener("dragover", (e) => {
        e.preventDefault();
        row.classList.add("drag-over");
      });
      row.addEventListener("dragleave", () => {
        row.classList.remove("drag-over");
      });
      row.addEventListener("drop", (e) => {
        e.preventDefault();
        row.classList.remove("drag-over");
        const toIndex = Number(row.dataset.origIndex);
        if (uiState.dragFromIndex !== null && uiState.dragFromIndex !== toIndex) {
          playlistStore.moveTrack(activePlaylist.id, uiState.dragFromIndex, toIndex);
        }
      });
    });
  }
}

function wirePlaylistStripEvents() {
  document.getElementById("btn-mobile-new-pl")?.addEventListener("click", openCreatePlaylistModal);
  el.mainContent.querySelectorAll("[data-m-pl-id]").forEach((chip) => {
    chip.addEventListener("click", () => {
      playlistStore.setActivePlaylist(chip.dataset.mPlId);
      renderAll();
    });
  });
}

function renderLibraryView() {
  const auth = driveAuth.getState();
  if (!auth.isSignedIn) {
    el.mainContent.innerHTML = renderOnboardingCard();
    wireOnboardingHandlers();
    return;
  }

  const { playlists, activePlaylistId } = playlistStore.getState();
  const targetId = uiState.targetPlaylistId || activePlaylistId || playlists[0]?.id || "";
  uiState.targetPlaylistId = targetId;

  const selectedCount = uiState.selectedFileIds.size;

  el.mainContent.innerHTML = `
    <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px;">
      <div>
        <h1 style="margin:0 0 4px;font-size:1.4rem;">Google Drive Audio Library</h1>
        <div style="font-size:0.85rem;color:var(--text-muted);">Browse audio files from your Drive and add them to any playlist.</div>
      </div>
      <div class="tabs">
        <button class="tab-btn ${uiState.libraryTab === "all" ? "active" : ""}" id="tab-lib-all">All Audio Files</button>
        <button class="tab-btn ${uiState.libraryTab === "folders" ? "active" : ""}" id="tab-lib-folders">Browse Folders</button>
      </div>
    </div>

    ${
      uiState.libraryTab === "all"
        ? `
      <div class="toolbar">
        <div class="toolbar-left">
          <input id="lib-search-input" class="input search-box" placeholder="Search audio files in Google Drive..." value="${escapeHtml(uiState.librarySearch)}" />
          <button class="btn" id="btn-lib-refresh">&#8635; Refresh</button>
        </div>
        <div class="toolbar-right">
          ${
            playlists.length > 0
              ? `<select id="lib-target-pl" class="select" style="width:auto;">
                   ${playlists
                     .map((pl) => `<option value="${escapeHtml(pl.id)}" ${pl.id === targetId ? "selected" : ""}>Add to: ${escapeHtml(pl.name)}</option>`)
                     .join("")}
                 </select>`
              : `<button class="btn btn-primary btn-sm" id="btn-lib-create-pl">+ Create Playlist First</button>`
          }
        </div>
      </div>
    `
        : `
      <div class="toolbar">
        <div class="breadcrumbs">
          ${uiState.folderStack
            .map(
              (f, idx) => `
            ${idx > 0 ? `<span style="color:var(--text-dim);">/</span>` : ""}
            <button class="crumb-btn" data-crumb-idx="${idx}">${escapeHtml(f.name)}</button>`
            )
            .join("")}
        </div>
        <div class="toolbar-right">
          ${
            playlists.length > 0
              ? `<select id="lib-target-pl" class="select" style="width:auto;">
                   ${playlists
                     .map((pl) => `<option value="${escapeHtml(pl.id)}" ${pl.id === targetId ? "selected" : ""}>Add to: ${escapeHtml(pl.name)}</option>`)
                     .join("")}
                 </select>`
              : `<button class="btn btn-primary btn-sm" id="btn-lib-create-pl">+ Create Playlist First</button>`
          }
          <button class="btn" id="btn-lib-refresh">&#8635; Refresh</button>
        </div>
      </div>
      ${
        uiState.folderList.length > 0
          ? `<div class="folder-grid">
               ${uiState.folderList
                 .map(
                   (folder) => `
                 <button class="folder-card" data-open-folder-id="${escapeHtml(folder.id)}" data-open-folder-name="${escapeHtml(folder.name)}">
                   <span>&#128193;</span>
                   <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(folder.name)}</span>
                 </button>`
                 )
                 .join("")}
             </div>`
          : ""
      }
    `
    }

    ${
      selectedCount > 0 && playlists.length > 0
        ? `<div class="bulk-bar">
             <span><strong>${selectedCount}</strong> audio file${selectedCount === 1 ? "" : "s"} selected</span>
             <div style="display:flex;gap:8px;">
               <button class="btn btn-sm" id="btn-lib-clear-sel">Clear</button>
               <button class="btn btn-sm btn-primary" id="btn-lib-add-sel">Add Selected to Playlist</button>
             </div>
           </div>`
        : ""
    }

    ${
      uiState.libraryError
        ? `<div class="card" style="border-color:rgba(239,68,68,0.4);color:#fca5a5;margin-bottom:14px;">${escapeHtml(uiState.libraryError)}</div>`
        : ""
    }

    ${
      uiState.libraryLoading && uiState.libraryFiles.length === 0
        ? `<div class="card empty-state">Loading audio files from Google Drive...</div>`
        : uiState.libraryFiles.length === 0
          ? `<div class="card empty-state">
               <h3>No audio files found here</h3>
               <p style="color:var(--text-muted);">Supported formats: MP3, M4A, AAC, WAV, FLAC, OGG, OPUS, AIFF, WMA.</p>
             </div>`
          : `
      <div class="track-table-wrap">
        <table class="track-table">
          <thead>
            <tr>
              <th style="width:42px;"><input type="checkbox" id="lib-check-all" aria-label="Select all" /></th>
              <th>Title / File</th>
              <th class="col-date">Created</th>
              <th class="col-date">Modified</th>
              <th class="col-dur">Size</th>
              <th class="col-actions">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${uiState.libraryFiles
              .map((file, idx) => {
                const checked = uiState.selectedFileIds.has(file.id);
                return `
              <tr class="track-row">
                <td><input type="checkbox" data-lib-check="${escapeHtml(file.id)}" ${checked ? "checked" : ""} /></td>
                <td class="col-title">
                  <div class="track-title-cell">
                    <button class="play-cell-btn" data-lib-play="${idx}" title="Stream now">&#9654;</button>
                    <div>
                      <div class="track-name-main">${escapeHtml(cleanTitle(file.name))}</div>
                      <div class="track-name-sub">${escapeHtml(file.name)}</div>
                    </div>
                  </div>
                </td>
                <td class="col-date" title="${escapeHtml(formatDateTime(file.createdTime))}">${escapeHtml(formatDate(file.createdTime))}</td>
                <td class="col-date" title="${escapeHtml(formatDateTime(file.modifiedTime))}">${escapeHtml(formatDate(file.modifiedTime))}</td>
                <td class="col-dur">${escapeHtml(formatBytes(file.size))}</td>
                <td class="col-actions">
                  <button class="btn btn-sm btn-primary" data-lib-add-one="${escapeHtml(file.id)}">+ Add</button>
                </td>
              </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>
      ${
        uiState.libraryNextPageToken
          ? `<div style="text-align:center;margin-top:14px;">
               <button class="btn" id="btn-lib-load-more" ${uiState.libraryLoading ? "disabled" : ""}>
                 ${uiState.libraryLoading ? "Loading..." : "Load More Files"}
               </button>
             </div>`
          : ""
      }
    `
    }
  `;

  document.getElementById("tab-lib-all")?.addEventListener("click", () => {
    uiState.libraryTab = "all";
    loadLibraryView();
  });
  document.getElementById("tab-lib-folders")?.addEventListener("click", () => {
    uiState.libraryTab = "folders";
    loadLibraryView();
  });
  document.getElementById("btn-lib-refresh")?.addEventListener("click", () => loadLibraryView());
  document.getElementById("btn-lib-create-pl")?.addEventListener("click", openCreatePlaylistModal);
  document.getElementById("lib-target-pl")?.addEventListener("change", (e) => {
    uiState.targetPlaylistId = e.target.value;
  });

  const libSearch = document.getElementById("lib-search-input");
  if (libSearch) {
    libSearch.addEventListener(
      "input",
      debounce((e) => {
        uiState.librarySearch = e.target.value;
        loadLibraryView();
      }, 350)
    );
  }

  el.mainContent.querySelectorAll("[data-crumb-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.crumbIdx);
      uiState.folderStack = uiState.folderStack.slice(0, idx + 1);
      loadLibraryView();
    });
  });

  el.mainContent.querySelectorAll("[data-open-folder-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      uiState.folderStack.push({
        id: btn.dataset.openFolderId,
        name: btn.dataset.openFolderName
      });
      loadLibraryView();
    });
  });

  document.getElementById("lib-check-all")?.addEventListener("change", (e) => {
    if (e.target.checked) {
      uiState.libraryFiles.forEach((f) => uiState.selectedFileIds.add(f.id));
    } else {
      uiState.selectedFileIds.clear();
    }
    renderLibraryView();
  });

  el.mainContent.querySelectorAll("[data-lib-check]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const id = cb.dataset.libCheck;
      if (cb.checked) uiState.selectedFileIds.add(id);
      else uiState.selectedFileIds.delete(id);
      renderLibraryView();
    });
  });

  document.getElementById("btn-lib-clear-sel")?.addEventListener("click", () => {
    uiState.selectedFileIds.clear();
    renderLibraryView();
  });

  document.getElementById("btn-lib-add-sel")?.addEventListener("click", () => {
    const selected = uiState.libraryFiles.filter((f) => uiState.selectedFileIds.has(f.id));
    addLibraryFilesToTarget(selected);
    uiState.selectedFileIds.clear();
    renderLibraryView();
  });

  el.mainContent.querySelectorAll("[data-lib-add-one]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const file = uiState.libraryFiles.find((f) => f.id === btn.dataset.libAddOne);
      if (file) addLibraryFilesToTarget([file]);
    });
  });

  el.mainContent.querySelectorAll("[data-lib-play]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.libPlay);
      const tracks = uiState.libraryFiles.map((f) => ({
        uid: f.id,
        fileId: f.id,
        title: cleanTitle(f.name),
        fileName: f.name,
        mimeType: f.mimeType,
        size: Number(f.size || 0),
        createdTime: f.createdTime,
        modifiedTime: f.modifiedTime,
        headRevisionId: f.headRevisionId
      }));
      musicPlayer.playTrackList(tracks, idx, "Drive Audio Library");
    });
  });

  document.getElementById("btn-lib-load-more")?.addEventListener("click", () => {
    loadLibraryView({ append: true });
  });
}

function renderSettingsView() {
  const auth = driveAuth.getState();
  const origin = window.location.origin;
  const shareUrl = auth.clientId
    ? `${window.location.origin}${window.location.pathname}?client_id=${encodeURIComponent(auth.clientId)}`
    : "";
  const streamMode = musicPlayer.getStreamMode();
  const { playlistsFileId } = playlistStore.getState();

  el.mainContent.innerHTML = `
    <div style="max-width:820px;">
      <h1 style="margin:0 0 6px;font-size:1.45rem;">Settings &amp; Cross-Device Setup</h1>
      <p style="margin:0 0 20px;color:var(--text-muted);font-size:0.9rem;">
        Configure Google Drive access, mobile sync, and audio streaming behavior.
      </p>

      <div class="settings-grid">
        <div class="card">
          <h3 style="margin-top:0;">1. Google Drive Account</h3>
          ${
            auth.isSignedIn
              ? `<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
                   <div>
                     <div style="font-weight:700;">${escapeHtml(auth.user?.displayName || "Signed in")}</div>
                     <div style="font-size:0.85rem;color:var(--text-muted);">${escapeHtml(auth.user?.emailAddress || "")}</div>
                     ${
                       playlistsFileId
                         ? `<div style="font-size:0.8rem;color:var(--text-dim);margin-top:4px;">
                              Syncing to <code>${escapeHtml(APP_CONFIG.DRIVE_FOLDER_NAME)}/${escapeHtml(APP_CONFIG.PLAYLIST_FILE_NAME)}</code>
                            </div>`
                         : ""
                     }
                   </div>
                   <div style="display:flex;gap:8px;">
                     <button class="btn" id="btn-set-sync">Sync Now</button>
                     <button class="btn btn-danger" id="btn-set-signout">Sign Out</button>
                   </div>
                 </div>`
              : `<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
                   <span style="color:var(--text-muted);">Not currently signed in to Google Drive.</span>
                   <button class="btn btn-primary" id="btn-set-signin" ${auth.clientId ? "" : "disabled"}>Sign in with Google</button>
                 </div>`
          }
        </div>

        <div class="card">
          <h3 style="margin-top:0;">2. Google OAuth Client ID</h3>
          <div class="form-row">
            <label for="set-client-id">Web Application Client ID</label>
            <div class="inline-group">
              <input id="set-client-id" class="input" value="${escapeHtml(auth.clientId)}" placeholder="1234567890-xxxx.apps.googleusercontent.com" />
              <button class="btn btn-primary" id="btn-save-client-id">Save</button>
            </div>
          </div>
          <details style="font-size:0.85rem;color:var(--text-muted);">
            <summary style="cursor:pointer;color:var(--accent);font-weight:600;">How to create a free OAuth Client ID (2 minutes)</summary>
            <ol class="setup-steps" style="margin-top:10px;">
              <li>Go to <a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noopener" style="color:var(--accent);">Google Cloud Console</a>, create/select a project, and enable <strong>Google Drive API</strong>.</li>
              <li>Open <strong>APIs &amp; Services &rarr; OAuth consent screen</strong>, choose <strong>External</strong>, and add your email under <strong>Test users</strong>.</li>
              <li>Open <strong>Credentials &rarr; Create Credentials &rarr; OAuth client ID &rarr; Web application</strong>.</li>
              <li>Add this exact origin under <strong>Authorized JavaScript origins</strong>:<br><code>${escapeHtml(origin)}</code></li>
              <li>Copy the Client ID and paste it above. (Tip: you can also hardcode it in <code>config.js</code> before deploying.)</li>
            </ol>
          </details>
        </div>

        <div class="card">
          <h3 style="margin-top:0;">3. Use on Your Phone / Other Devices</h3>
          <p style="font-size:0.88rem;color:var(--text-muted);margin-top:0;">
            Host this folder on any static HTTPS host (GitHub Pages, Netlify, Cloudflare Pages, or Firebase Hosting). Open the same URL on your phone, sign in with the same Google account, and your playlists appear automatically.
          </p>
          ${
            shareUrl
              ? `<div class="form-row" style="margin-bottom:0;">
                   <label>Quick-Config Link (includes your Client ID)</label>
                   <div class="inline-group">
                     <input class="input" id="share-url-input" readonly value="${escapeHtml(shareUrl)}" />
                     <button class="btn" id="btn-copy-share">Copy Link</button>
                   </div>
                 </div>`
              : `<div style="font-size:0.85rem;color:var(--text-dim);">Save a Client ID above to generate a quick-config mobile link.</div>`
          }
        </div>

        <div class="card">
          <h3 style="margin-top:0;">4. Audio Streaming &amp; Playback</h3>
          <div class="form-row">
            <label for="set-playback-mode">Default Playback Behavior</label>
            <select id="set-playback-mode" class="select">
              ${PLAYBACK_MODES.map(
                (m) =>
                  `<option value="${m.id}" ${musicPlayer.getPlaybackMode() === m.id ? "selected" : ""}>${escapeHtml(m.label)}</option>`
              ).join("")}
            </select>
          </div>
          <div class="form-row">
            <label for="set-stream-mode">Streaming Mode</label>
            <select id="set-stream-mode" class="select">
              <option value="auto" ${streamMode === "auto" ? "selected" : ""}>Auto (HTTP Range stream on Desktop/Android, Fetch Blob on iOS Safari)</option>
              <option value="sw" ${streamMode === "sw" ? "selected" : ""}>Service Worker Range Stream (instant seek for large files)</option>
              <option value="blob" ${streamMode === "blob" ? "selected" : ""}>Full Authenticated Fetch (highest browser compatibility)</option>
            </select>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;">
            <button class="btn" id="btn-export-json">Export Playlists Backup (.json)</button>
            <label class="btn" style="margin:0;">
              Import Backup (.json)
              <input type="file" id="input-import-json" accept="application/json,.json" hidden />
            </label>
          </div>
        </div>

        <div class="card">
          <h3 style="margin-top:0;">5. Playlist Color Theme</h3>
          <p style="font-size:0.86rem;color:var(--text-muted);margin-top:0;">
            ${
              playlistStore.getState().activePlaylist
                ? `Choose the color combination for <strong>${escapeHtml(playlistStore.getState().activePlaylist.name)}</strong> (synced to Google Drive so every device matches).`
                : `Choose the default color combination (each playlist can have its own theme).`
            }
          </p>
          ${renderThemeSwatchGrid(getTheme())}
        </div>
      </div>
    </div>
  `;

  document.getElementById("btn-set-signin")?.addEventListener("click", handleSignIn);
  document.getElementById("btn-set-signout")?.addEventListener("click", handleSignOut);
  document.getElementById("btn-set-sync")?.addEventListener("click", handleManualSync);

  document.getElementById("btn-save-client-id")?.addEventListener("click", () => {
    const val = document.getElementById("set-client-id").value;
    driveAuth.setClientId(val);
    showToast("Client ID saved", "success");
    renderAll();
  });

  document.getElementById("btn-copy-share")?.addEventListener("click", async () => {
    const val = document.getElementById("share-url-input").value;
    try {
      await navigator.clipboard.writeText(val);
      showToast("Quick-config link copied", "success");
    } catch {
      showToast("Select and copy the URL manually", "info");
    }
  });

  document.getElementById("set-playback-mode")?.addEventListener("change", (e) => {
    musicPlayer.setPlaybackMode(e.target.value);
    showToast("Playback mode updated", "success");
  });

  document.getElementById("set-stream-mode")?.addEventListener("change", (e) => {
    musicPlayer.setStreamMode(e.target.value);
    showToast("Streaming mode updated", "success");
  });

  el.mainContent.querySelectorAll("[data-pick-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setThemeForActivePlaylist(btn.dataset.pickTheme);
    });
  });

  document.getElementById("btn-export-json")?.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(playlistStore.getState().doc, null, 2)], {
      type: "application/json"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `drive-music-playlists-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById("input-import-json")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      playlistStore.importPlaylistsJson(JSON.parse(text));
      showToast("Playlists imported & queued for Drive sync", "success");
      setView("playlists");
    } catch (err) {
      showToast(err.message || "Invalid JSON file", "error");
    }
  });
}

function wireOnboardingHandlers() {
  document.getElementById("btn-onboard-save")?.addEventListener("click", async () => {
    const val = document.getElementById("onboard-client-id").value.trim();
    if (!val) {
      showToast("Please paste a valid Google OAuth Client ID", "error");
      return;
    }
    driveAuth.setClientId(val);
    await handleSignIn();
  });
  document.getElementById("btn-welcome-signin")?.addEventListener("click", handleSignIn);
  document.getElementById("btn-welcome-settings")?.addEventListener("click", () => setView("settings"));
}

function renderPlayerBar() {
  const p = musicPlayer.getState();
  if (!p.currentTrack) {
    el.playerTitle.textContent = "No track playing";
    el.playerSub.textContent = "Choose a song from a playlist or Drive library";
    el.playerPlayPause.innerHTML = "&#9654;";
    el.playerSeek.value = 0;
    el.playerTimeCur.textContent = "0:00";
    el.playerTimeDur.textContent = "0:00";
  } else {
    el.playerTitle.textContent = p.currentTrack.title || p.currentTrack.fileName;
    if (p.error) {
      el.playerSub.textContent = `Error: ${p.error}`;
    } else if (p.loading) {
      el.playerSub.textContent = "Streaming latest version from Google Drive...";
    } else {
      const mod = formatDate(p.currentTrack.modifiedTime);
      el.playerSub.textContent = `${p.queuePlaylistName || "Drive"} • Modified ${mod}`;
    }
    el.playerPlayPause.innerHTML = p.loading ? "&#8987;" : p.playing ? "&#10074;&#10074;" : "&#9654;";

    const dur = p.duration || 0;
    el.playerSeek.max = dur > 0 ? dur : 100;
    if (!seekingActive) {
      el.playerSeek.value = dur > 0 ? Math.min(p.currentTime, dur) : 0;
    }
    el.playerTimeCur.textContent = formatDuration(p.currentTime);
    el.playerTimeDur.textContent = formatDuration(dur);
  }

  el.playerShuffle.classList.toggle("active", p.shuffle);
  if (el.playerPlaybackMode) {
    el.playerPlaybackMode.value = p.playbackMode;
  }
  el.playerVolume.value = p.volume;
}

function renderAll() {
  applyTheme(getTheme());
  renderNavActive();
  renderSyncPill();
  renderTopbarActions();
  renderSidebar();
  renderPlayerBar();

  if (uiState.view === "playlists") renderPlaylistsView();
  else if (uiState.view === "library") renderLibraryView();
  else renderSettingsView();
}

// Modals
function openModal(html) {
  el.modalRoot.innerHTML = `<div class="modal-card">${html}</div>`;
  el.modalRoot.classList.remove("hidden");
}

function closeModal() {
  el.modalRoot.classList.add("hidden");
  el.modalRoot.innerHTML = "";
}

function openCreatePlaylistModal() {
  let selectedTheme = getDefaultTheme();
  openModal(`
    <div class="modal-header">
      <h3>Create Playlist</h3>
      <button class="icon-btn" id="modal-close">&times;</button>
    </div>
    <div class="form-row">
      <label for="new-pl-name">Playlist Name</label>
      <input id="new-pl-name" class="input" placeholder="e.g. Road Trip Mix" autofocus />
    </div>
    <div class="form-row">
      <label for="new-pl-desc">Description (optional)</label>
      <textarea id="new-pl-desc" class="textarea" rows="2" placeholder="Notes about this playlist"></textarea>
    </div>
    <div class="form-row">
      <label>Playlist Color Theme</label>
      <div id="new-pl-theme-wrap">${renderThemeSwatchGrid(selectedTheme, "data-modal-theme")}</div>
    </div>
    <div class="modal-footer">
      <button class="btn" id="modal-cancel">Cancel</button>
      <button class="btn btn-primary" id="modal-save-pl">Create</button>
    </div>
  `);

  const bindSwatches = () => {
    el.modalRoot.querySelectorAll("[data-modal-theme]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedTheme = btn.dataset.modalTheme;
        document.getElementById("new-pl-theme-wrap").innerHTML = renderThemeSwatchGrid(selectedTheme, "data-modal-theme");
        bindSwatches();
      });
    });
  };
  bindSwatches();

  document.getElementById("modal-close")?.addEventListener("click", closeModal);
  document.getElementById("modal-cancel")?.addEventListener("click", closeModal);
  const submit = () => {
    const name = document.getElementById("new-pl-name").value.trim();
    if (!name) return;
    const desc = document.getElementById("new-pl-desc").value.trim();
    const pl = playlistStore.createPlaylist(name, desc, selectedTheme);
    uiState.targetPlaylistId = pl.id;
    uiState.view = "playlists";
    closeModal();
    showToast(`Created "${pl.name}"`, "success");
    renderAll();
  };
  document.getElementById("modal-save-pl")?.addEventListener("click", submit);
  document.getElementById("new-pl-name")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
  });
}

function openEditPlaylistModal(playlist) {
  let selectedTheme = playlist.theme || "midnight";
  openModal(`
    <div class="modal-header">
      <h3>Edit Playlist</h3>
      <button class="icon-btn" id="modal-close">&times;</button>
    </div>
    <div class="form-row">
      <label for="edit-pl-name">Playlist Name</label>
      <input id="edit-pl-name" class="input" value="${escapeHtml(playlist.name)}" />
    </div>
    <div class="form-row">
      <label for="edit-pl-desc">Description</label>
      <textarea id="edit-pl-desc" class="textarea" rows="2">${escapeHtml(playlist.description || "")}</textarea>
    </div>
    <div class="form-row">
      <label>Playlist Color Theme</label>
      <div id="edit-pl-theme-wrap">${renderThemeSwatchGrid(selectedTheme, "data-modal-theme")}</div>
    </div>
    <div class="modal-footer">
      <button class="btn" id="modal-cancel">Cancel</button>
      <button class="btn btn-primary" id="modal-update-pl">Save Changes</button>
    </div>
  `);

  const bindSwatches = () => {
    el.modalRoot.querySelectorAll("[data-modal-theme]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedTheme = btn.dataset.modalTheme;
        document.getElementById("edit-pl-theme-wrap").innerHTML = renderThemeSwatchGrid(selectedTheme, "data-modal-theme");
        bindSwatches();
      });
    });
  };
  bindSwatches();

  document.getElementById("modal-close")?.addEventListener("click", closeModal);
  document.getElementById("modal-cancel")?.addEventListener("click", closeModal);
  document.getElementById("modal-update-pl")?.addEventListener("click", () => {
    const name = document.getElementById("edit-pl-name").value.trim();
    const description = document.getElementById("edit-pl-desc").value.trim();
    if (!name) return;
    playlistStore.updatePlaylistDetails(playlist.id, { name, description, theme: selectedTheme });
    closeModal();
    showToast("Playlist updated", "success");
  });
}

function openTrackInfoModal(playlistId, track) {
  openModal(`
    <div class="modal-header">
      <h3>Song Information</h3>
      <button class="icon-btn" id="modal-close">&times;</button>
    </div>
    <div class="form-row">
      <label for="edit-trk-title">Display Title</label>
      <input id="edit-trk-title" class="input" value="${escapeHtml(track.title)}" />
    </div>
    <div class="form-row">
      <label for="edit-trk-artist">Artist (optional)</label>
      <input id="edit-trk-artist" class="input" value="${escapeHtml(track.artist || "")}" />
    </div>
    <div class="detail-list">
      <div class="detail-key">Drive File</div><div class="detail-val">${escapeHtml(track.fileName)}</div>
      <div class="detail-key">Created Date</div><div class="detail-val">${escapeHtml(formatDateTime(track.createdTime))}</div>
      <div class="detail-key">Modified Date</div><div class="detail-val">${escapeHtml(formatDateTime(track.modifiedTime))}</div>
      <div class="detail-key">Duration</div><div class="detail-val">${escapeHtml(formatDuration(track.duration))}</div>
      <div class="detail-key">File Size</div><div class="detail-val">${escapeHtml(formatBytes(track.size))}</div>
      <div class="detail-key">Format</div><div class="detail-val">${escapeHtml(track.mimeType || "audio")}</div>
      <div class="detail-key">Revision ID</div><div class="detail-val"><code>${escapeHtml(track.headRevisionId || "—")}</code></div>
      <div class="detail-key">Drive File ID</div><div class="detail-val"><code>${escapeHtml(track.fileId)}</code></div>
    </div>
    <div class="modal-footer">
      ${
        track.webViewLink
          ? `<a class="btn" href="${escapeHtml(track.webViewLink)}" target="_blank" rel="noopener">Open in Drive</a>`
          : ""
      }
      <button class="btn" id="modal-cancel">Close</button>
      <button class="btn btn-primary" id="modal-save-trk">Save Title</button>
    </div>
  `);

  document.getElementById("modal-close")?.addEventListener("click", closeModal);
  document.getElementById("modal-cancel")?.addEventListener("click", closeModal);
  document.getElementById("modal-save-trk")?.addEventListener("click", () => {
    const title = document.getElementById("edit-trk-title").value.trim();
    const artist = document.getElementById("edit-trk-artist").value.trim();
    if (!title) return;
    playlistStore.updateTrackMetadata(playlistId, track.uid, { title, artist });
    closeModal();
    showToast("Song details updated", "success");
  });
}

// Async Actions
async function handleSignIn() {
  try {
    await driveAuth.signIn({ prompt: "select_account" });
    showToast("Signed in to Google Drive", "success");
    await playlistStore.syncFromDrive({ preserveLocalIfNewer: true });
    const active = playlistStore.getState().activePlaylist;
    if (active) {
      handleRefreshPlaylist(active.id, { silent: true });
    }
    if (uiState.view === "library") {
      loadLibraryView();
    }
    renderAll();
  } catch (err) {
    showToast(err.message || "Google sign-in failed", "error");
  }
}

async function handleSignOut() {
  await driveAuth.signOut();
  uiState.libraryFiles = [];
  uiState.folderList = [];
  showToast("Signed out", "info");
  renderAll();
}

async function handleManualSync() {
  try {
    await playlistStore.syncFromDrive({ preserveLocalIfNewer: false });
    const active = playlistStore.getState().activePlaylist;
    if (active) {
      await handleRefreshPlaylist(active.id, { silent: true });
    }
    showToast("Playlists synced with Google Drive", "success");
  } catch (err) {
    showToast(err.message || "Sync failed", "error");
  }
}

async function handleRefreshPlaylist(playlistId, { silent = false } = {}) {
  if (!driveAuth.isSignedIn()) {
    if (!silent) showToast("Sign in to check Drive for updates", "info");
    return;
  }
  uiState.refreshingPlaylist = true;
  renderAll();
  try {
    const { updatedCount, missingCount, staleTracks } = await playlistStore.refreshPlaylistMetadata(playlistId);
    if (!silent) {
      if (updatedCount > 0) {
        showToast(`${updatedCount} track${updatedCount === 1 ? "" : "s"} updated from latest Drive version`, "success");
      } else if (missingCount > 0) {
        showToast(`${missingCount} track${missingCount === 1 ? "" : "s"} missing in Drive`, "error");
      } else {
        showToast("All songs match the latest versions in Google Drive", "success");
      }
    }
    if (staleTracks.length > 0) {
      scanPlaylistDurations(playlistId);
    }
  } catch (err) {
    if (!silent) showToast(err.message || "Failed to refresh Drive metadata", "error");
  } finally {
    uiState.refreshingPlaylist = false;
    renderAll();
  }
}

async function scanPlaylistDurations(playlistId, { force = false } = {}) {
  const pl = playlistStore.getPlaylist(playlistId);
  if (!pl || !driveAuth.isSignedIn() || uiState.scanningDurations) return;

  const targets = pl.tracks.filter(
    (t) =>
      !t.missing &&
      (force ||
        t.duration === null ||
        t.duration === undefined ||
        t.durationModifiedTime !== t.modifiedTime)
  );
  if (targets.length === 0) {
    if (force) showToast("All durations are already up to date", "info");
    return;
  }

  uiState.scanningDurations = true;
  renderAll();

  let scanned = 0;
  try {
    for (const track of targets) {
      try {
        const meta = await extractAudioMetadata(track);
        const patch = {
          durationModifiedTime: track.modifiedTime
        };
        if (meta.duration) patch.duration = meta.duration;
        if (meta.title && track.title === cleanTitle(track.fileName)) {
          patch.title = meta.title;
        }
        if (meta.artist && !track.artist) patch.artist = meta.artist;
        if (meta.album && !track.album) patch.album = meta.album;

        playlistStore.updateTrackMetadata(playlistId, track.uid, patch, { persist: false });
        if (meta.duration) scanned += 1;
      } catch {
        // Continue scanning remaining tracks
      }
    }
    await playlistStore.saveToDrive();
    if (scanned > 0) {
      showToast(`Updated durations for ${scanned} song${scanned === 1 ? "" : "s"}`, "success");
    }
  } finally {
    uiState.scanningDurations = false;
    renderAll();
  }
}

async function loadLibraryView({ append = false } = {}) {
  if (!driveAuth.isSignedIn()) return;
  uiState.libraryLoading = true;
  uiState.libraryError = "";
  if (!append) {
    uiState.libraryFiles = [];
    uiState.libraryNextPageToken = null;
    if (uiState.libraryTab === "folders") uiState.folderList = [];
  }
  renderLibraryView();

  try {
    if (uiState.libraryTab === "all") {
      const res = await listAudioFiles({
        searchText: uiState.librarySearch,
        pageToken: append ? uiState.libraryNextPageToken : ""
      });
      uiState.libraryFiles = append ? [...uiState.libraryFiles, ...res.files] : res.files;
      uiState.libraryNextPageToken = res.nextPageToken;
    } else {
      const currentFolder = uiState.folderStack[uiState.folderStack.length - 1];
      const res = await listFolderChildren({
        folderId: currentFolder.id,
        pageToken: append ? uiState.libraryNextPageToken : ""
      });
      uiState.folderList = append ? [...uiState.folderList, ...res.folders] : res.folders;
      uiState.libraryFiles = append ? [...uiState.libraryFiles, ...res.audioFiles] : res.audioFiles;
      uiState.libraryNextPageToken = res.nextPageToken;
    }
  } catch (err) {
    uiState.libraryError = err.message || "Failed to load Google Drive files";
  } finally {
    uiState.libraryLoading = false;
    renderLibraryView();
  }
}

function addLibraryFilesToTarget(files) {
  let targetId = uiState.targetPlaylistId || playlistStore.getState().activePlaylistId;
  if (!targetId) {
    const created = playlistStore.createPlaylist("My Drive Playlist");
    targetId = created.id;
    uiState.targetPlaylistId = targetId;
  }
  const { added, skipped } = playlistStore.addFilesToPlaylist(targetId, files);
  const pl = playlistStore.getPlaylist(targetId);
  if (added > 0) {
    showToast(`Added ${added} song${added === 1 ? "" : "s"} to "${pl.name}"`, "success");
    scanPlaylistDurations(targetId);
  } else if (skipped > 0) {
    showToast(`Already in "${pl.name}" (metadata refreshed)`, "info");
  }
}

// Global Wire-up
function initEvents() {
  document.querySelectorAll("[data-nav]").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.nav));
  });

  document.getElementById("btn-new-playlist-side")?.addEventListener("click", openCreatePlaylistModal);

  el.modalRoot.addEventListener("click", (e) => {
    if (e.target === el.modalRoot) closeModal();
  });

  el.playerPlayPause.addEventListener("click", () => {
    el.playerPlayPause.blur();
    musicPlayer.togglePlay();
  });
  el.playerNext.addEventListener("click", () => {
    el.playerNext.blur();
    musicPlayer.next();
  });
  el.playerPrev.addEventListener("click", () => {
    el.playerPrev.blur();
    musicPlayer.prev();
  });
  el.playerShuffle.addEventListener("click", () => {
    el.playerShuffle.blur();
    musicPlayer.toggleShuffle();
  });
  el.playerPlaybackMode.addEventListener("change", (e) => {
    musicPlayer.setPlaybackMode(e.target.value);
    e.target.blur();
  });

  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space" && e.key !== " ") return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (!el.modalRoot.classList.contains("hidden")) return;

    const target = e.target;
    const tag = target?.tagName?.toUpperCase();
    if (target?.isContentEditable || tag === "TEXTAREA" || tag === "SELECT") return;
    if (tag === "INPUT") {
      const inputType = (target.type || "text").toLowerCase();
      if (inputType !== "range") return;
    }

    e.preventDefault();
    const state = musicPlayer.getState();
    if (!state.currentTrack) {
      const active = playlistStore.getState().activePlaylist;
      if (active?.tracks?.length) {
        musicPlayer.playPlaylist(active, 0);
      }
      return;
    }
    musicPlayer.togglePlay();
  });

  el.playerSeek.addEventListener("mousedown", () => (seekingActive = true));
  el.playerSeek.addEventListener("touchstart", () => (seekingActive = true), { passive: true });
  el.playerSeek.addEventListener("input", (e) => {
    el.playerTimeCur.textContent = formatDuration(Number(e.target.value));
  });
  el.playerSeek.addEventListener("change", (e) => {
    seekingActive = false;
    musicPlayer.seek(Number(e.target.value));
  });

  el.playerVolume.addEventListener("input", (e) => {
    musicPlayer.setVolume(e.target.value);
  });

  el.playerTrackInfo.addEventListener("click", () => {
    const p = musicPlayer.getState();
    if (!p.currentTrack) return;
    openTrackInfoModal(p.queuePlaylistId || playlistStore.getState().activePlaylistId, p.currentTrack);
  });

  driveAuth.onChange(() => renderAll());
  playlistStore.onChange(() => renderAll());
  musicPlayer.onChange(() => {
    renderPlayerBar();
    // Keep playing highlight in sync without full re-render on every timeupdate
    const activePlayBtns = el.mainContent.querySelectorAll(".play-cell-btn");
    if (activePlayBtns.length && uiState.view === "playlists") {
      // Only update button glyph when play state changes
      const p = musicPlayer.getState();
      el.mainContent.querySelectorAll(".track-row, .mobile-track-card").forEach((row) => {
        const btn = row.querySelector(".play-cell-btn");
        if (!btn) return;
        const idx = Number(btn.dataset.playIndex);
        const pl = playlistStore.getState().activePlaylist;
        const isCurrent =
          pl &&
          p.currentTrack?.fileId === pl.tracks[idx]?.fileId &&
          p.queuePlaylistId === pl.id;
        row.classList.toggle("playing", Boolean(isCurrent));
        btn.innerHTML = isCurrent && p.playing ? "&#10074;&#10074;" : "&#9654;";
      });
    }
  });
}

async function boot() {
  applyTheme(getTheme());
  initEvents();
  await registerServiceWorker();
  renderAll();

  if (driveAuth.isSignedIn()) {
    try {
      await playlistStore.syncFromDrive({ preserveLocalIfNewer: true });
      const active = playlistStore.getState().activePlaylist;
      if (active) {
        handleRefreshPlaylist(active.id, { silent: true });
      }
    } catch (err) {
      showToast(err.message || "Could not sync on startup", "error");
    }
  }
}

boot();
