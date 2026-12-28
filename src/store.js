import {
  findOrCreatePlaylistsFile,
  getFileMetadata,
  readPlaylistsFile,
  resolveLatestAudioFile,
  savePlaylistsFile
} from "./driveApi.js";
import { cleanTitle, debounce, uid } from "./utils.js";

const LOCAL_CACHE_KEY = "dmp_playlists_cache_v1";

function createDefaultDoc() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    playlists: []
  };
}

function normalizeTrackFromDrive(file, existingTrack = {}) {
  const sameRevision =
    existingTrack.modifiedTime === file.modifiedTime &&
    (!file.headRevisionId || existingTrack.headRevisionId === file.headRevisionId);

  const fileName = file.name || existingTrack.fileName || "Untitled";
  const cleaned = cleanTitle(fileName);
  // Keep user-customized or ID3 title if file didn't rename, otherwise update fallback
  const prevDefaultTitle = cleanTitle(existingTrack.fileName || "");
  const title =
    existingTrack.title && existingTrack.title !== prevDefaultTitle
      ? existingTrack.title
      : cleaned;

  return {
    uid: existingTrack.uid || uid("trk"),
    fileId: file.id,
    title,
    fileName,
    artist: existingTrack.artist || "",
    album: existingTrack.album || "",
    mimeType: file.mimeType || existingTrack.mimeType || "",
    size: Number(file.size || existingTrack.size || 0),
    createdTime: file.createdTime || existingTrack.createdTime || "",
    modifiedTime: file.modifiedTime || existingTrack.modifiedTime || "",
    headRevisionId: file.headRevisionId || existingTrack.headRevisionId || "",
    parentId: file.parents?.[0] || existingTrack.parentId || "",
    webViewLink: file.webViewLink || existingTrack.webViewLink || "",
    duration: sameRevision ? existingTrack.duration ?? null : null,
    durationModifiedTime: sameRevision ? existingTrack.durationModifiedTime || "" : "",
    addedAt: existingTrack.addedAt || new Date().toISOString(),
    missing: Boolean(file.trashed),
    updatedRecently: existingTrack.modifiedTime ? !sameRevision : false
  };
}

class PlaylistStore {
  constructor() {
    this.doc = this._loadLocalCache() || createDefaultDoc();
    this.playlistsFileId = null;
    this.playlistsFolderId = null;
    this.remoteModifiedTime = null;
    this.syncStatus = "idle"; // idle | syncing | saved | error
    this.syncError = null;
    this.lastSyncedAt = null;
    this.activePlaylistId = this.doc.playlists[0]?.id || null;
    this.listeners = new Set();
    this._debouncedSave = debounce(() => this.saveToDrive(), 550);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit() {
    const snap = this.getState();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch (err) {
        console.error("Store listener error:", err);
      }
    }
  }

  getState() {
    return {
      doc: this.doc,
      playlists: this.doc.playlists,
      activePlaylistId: this.activePlaylistId,
      activePlaylist: this.getPlaylist(this.activePlaylistId),
      playlistsFileId: this.playlistsFileId,
      playlistsFolderId: this.playlistsFolderId,
      syncStatus: this.syncStatus,
      syncError: this.syncError,
      lastSyncedAt: this.lastSyncedAt
    };
  }

  _loadLocalCache() {
    try {
      const raw = localStorage.getItem(LOCAL_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.playlists)) return parsed;
    } catch {
      // Ignore corrupt cache
    }
    return null;
  }

  _saveLocalCache() {
    try {
      localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(this.doc));
    } catch {
      // Ignore quota issues
    }
  }

  getPlaylist(playlistId) {
    return this.doc.playlists.find((p) => p.id === playlistId) || null;
  }

  setActivePlaylist(playlistId) {
    this.activePlaylistId = playlistId;
    this._emit();
  }

  async syncFromDrive({ preserveLocalIfNewer = false } = {}) {
    this.syncStatus = "syncing";
    this.syncError = null;
    this._emit();

    try {
      const { folder, file, created } = await findOrCreatePlaylistsFile(this.doc);
      this.playlistsFolderId = folder.id;
      this.playlistsFileId = file.id;

      if (!created) {
        const remoteDoc = await readPlaylistsFile(file.id);
        if (Array.isArray(remoteDoc?.playlists)) {
          if (preserveLocalIfNewer && this._isLocalNewer(remoteDoc)) {
            this.doc = this._mergeDocs(remoteDoc, this.doc);
            await this._writeDocNow();
          } else {
            this.doc = remoteDoc;
          }
        }
      }

      this.remoteModifiedTime = file.modifiedTime || null;
      this.lastSyncedAt = new Date().toISOString();
      this.syncStatus = "saved";
      if (!this.getPlaylist(this.activePlaylistId)) {
        this.activePlaylistId = this.doc.playlists[0]?.id || null;
      }
      this._saveLocalCache();
      this._emit();
      return this.doc;
    } catch (err) {
      this.syncStatus = "error";
      this.syncError = err.message || "Failed to sync playlists with Google Drive";
      this._emit();
      throw err;
    }
  }

  _isLocalNewer(remoteDoc) {
    const localTime = Date.parse(this.doc?.updatedAt || 0);
    const remoteTime = Date.parse(remoteDoc?.updatedAt || 0);
    return localTime > remoteTime && (this.doc?.playlists?.length || 0) > 0;
  }

  _mergeDocs(remoteDoc, localDoc) {
    const byId = new Map();
    for (const pl of remoteDoc.playlists || []) {
      byId.set(pl.id, pl);
    }
    for (const pl of localDoc.playlists || []) {
      const existing = byId.get(pl.id);
      if (!existing || Date.parse(pl.updatedAt || 0) > Date.parse(existing.updatedAt || 0)) {
        byId.set(pl.id, pl);
      }
    }
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      playlists: Array.from(byId.values())
    };
  }

  async saveToDrive() {
    this._saveLocalCache();
    if (!this.playlistsFileId) return;

    this.syncStatus = "syncing";
    this.syncError = null;
    this._emit();

    try {
      // Check if another device updated playlists.json since our last sync
      const remoteMeta = await getFileMetadata(this.playlistsFileId);
      if (
        this.remoteModifiedTime &&
        remoteMeta.modifiedTime &&
        remoteMeta.modifiedTime !== this.remoteModifiedTime
      ) {
        const remoteDoc = await readPlaylistsFile(this.playlistsFileId);
        this.doc = this._mergeDocs(remoteDoc, this.doc);
        this._saveLocalCache();
      }
      await this._writeDocNow();
      this.syncStatus = "saved";
      this.lastSyncedAt = new Date().toISOString();
      this._emit();
    } catch (err) {
      this.syncStatus = "error";
      this.syncError = err.message || "Failed to save playlists to Google Drive";
      this._emit();
    }
  }

  async _writeDocNow() {
    if (!this.playlistsFileId) return;
    this.doc.updatedAt = new Date().toISOString();
    const updatedMeta = await savePlaylistsFile(this.playlistsFileId, this.doc);
    this.remoteModifiedTime = updatedMeta.modifiedTime || new Date().toISOString();
  }

  _touchPlaylist(pl) {
    const now = new Date().toISOString();
    pl.updatedAt = now;
    this.doc.updatedAt = now;
    this._saveLocalCache();
    this._emit();
    this._debouncedSave();
  }

  createPlaylist(name, description = "", theme = "midnight") {
    const now = new Date().toISOString();
    const playlist = {
      id: uid("pl"),
      name: (name || "New Playlist").trim(),
      description: (description || "").trim(),
      theme: theme || "midnight",
      createdAt: now,
      updatedAt: now,
      tracks: []
    };
    this.doc.playlists.unshift(playlist);
    this.activePlaylistId = playlist.id;
    this.doc.updatedAt = now;
    this._saveLocalCache();
    this._emit();
    this._debouncedSave();
    return playlist;
  }

  updatePlaylistDetails(playlistId, { name, description, theme }) {
    const pl = this.getPlaylist(playlistId);
    if (!pl) return null;
    if (name !== undefined) pl.name = name.trim() || pl.name;
    if (description !== undefined) pl.description = description.trim();
    if (theme !== undefined) pl.theme = theme;
    this._touchPlaylist(pl);
    return pl;
  }

  duplicatePlaylist(playlistId) {
    const src = this.getPlaylist(playlistId);
    if (!src) return null;
    const now = new Date().toISOString();
    const copy = {
      id: uid("pl"),
      name: `${src.name} (Copy)`,
      description: src.description,
      theme: src.theme || "midnight",
      createdAt: now,
      updatedAt: now,
      tracks: src.tracks.map((t) => ({ ...t, uid: uid("trk"), addedAt: now }))
    };
    this.doc.playlists.unshift(copy);
    this.activePlaylistId = copy.id;
    this.doc.updatedAt = now;
    this._saveLocalCache();
    this._emit();
    this._debouncedSave();
    return copy;
  }

  deletePlaylist(playlistId) {
    const idx = this.doc.playlists.findIndex((p) => p.id === playlistId);
    if (idx === -1) return false;
    this.doc.playlists.splice(idx, 1);
    if (this.activePlaylistId === playlistId) {
      this.activePlaylistId = this.doc.playlists[0]?.id || null;
    }
    this.doc.updatedAt = new Date().toISOString();
    this._saveLocalCache();
    this._emit();
    this._debouncedSave();
    return true;
  }

  addFilesToPlaylist(playlistId, driveFiles = []) {
    const pl = this.getPlaylist(playlistId);
    if (!pl) return { added: 0, skipped: 0 };
    const existingIds = new Set(pl.tracks.map((t) => t.fileId));
    let added = 0;
    let skipped = 0;
    for (const file of driveFiles) {
      if (existingIds.has(file.id)) {
        // Refresh metadata for existing entry
        const existing = pl.tracks.find((t) => t.fileId === file.id);
        Object.assign(existing, normalizeTrackFromDrive(file, existing));
        skipped += 1;
        continue;
      }
      pl.tracks.push(normalizeTrackFromDrive(file));
      existingIds.add(file.id);
      added += 1;
    }
    this._touchPlaylist(pl);
    return { added, skipped };
  }

  removeTrack(playlistId, trackUid) {
    const pl = this.getPlaylist(playlistId);
    if (!pl) return;
    pl.tracks = pl.tracks.filter((t) => t.uid !== trackUid);
    this._touchPlaylist(pl);
  }

  moveTrack(playlistId, fromIndex, toIndex) {
    const pl = this.getPlaylist(playlistId);
    if (!pl) return;
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= pl.tracks.length ||
      toIndex >= pl.tracks.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const [moved] = pl.tracks.splice(fromIndex, 1);
    pl.tracks.splice(toIndex, 0, moved);
    this._touchPlaylist(pl);
  }

  updateTrackMetadata(playlistId, trackUid, patch, { persist = true } = {}) {
    const pl = this.getPlaylist(playlistId);
    if (!pl) return;
    const track = pl.tracks.find((t) => t.uid === trackUid);
    if (!track) return;
    Object.assign(track, patch);
    if (persist) {
      this._touchPlaylist(pl);
    } else {
      this._saveLocalCache();
      this._emit();
    }
  }

  updateFileMetadataAcrossPlaylists(driveFile, extraPatch = {}, matchFileId = null) {
    let changed = false;
    const targetId = matchFileId || driveFile.id;
    for (const pl of this.doc.playlists) {
      for (const track of pl.tracks) {
        if (track.fileId === targetId || track.fileId === driveFile.id) {
          const updated = normalizeTrackFromDrive(driveFile, track);
          Object.assign(track, updated, extraPatch);
          delete track.suggestedReplacement;
          pl.updatedAt = new Date().toISOString();
          changed = true;
        }
      }
    }
    if (changed) {
      this.doc.updatedAt = new Date().toISOString();
      this._saveLocalCache();
      this._emit();
      this._debouncedSave();
    }
  }

  async refreshPlaylistMetadata(playlistId) {
    const pl = this.getPlaylist(playlistId);
    if (!pl || pl.tracks.length === 0) return { updatedCount: 0, missingCount: 0, staleTracks: [] };

    const results = new Array(pl.tracks.length);
    let idx = 0;
    const concurrency = Math.min(6, pl.tracks.length);
    async function worker() {
      while (idx < pl.tracks.length) {
        const cur = idx++;
        const track = pl.tracks[cur];
        try {
          results[cur] = { ok: true, ...(await resolveLatestAudioFile(track)) };
        } catch (err) {
          results[cur] = { ok: false, error: err };
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    let updatedCount = 0;
    let missingCount = 0;
    const staleTracks = [];

    for (let i = 0; i < pl.tracks.length; i++) {
      const track = pl.tracks[i];
      const res = results[i];
      if (!res || !res.ok) continue;

      const file = res.file;
      if (!file || file.trashed) {
        track.missing = true;
        missingCount += 1;
        continue;
      }

      const wasModified =
        res.relinked ||
        file.id !== track.fileId ||
        file.modifiedTime !== track.modifiedTime ||
        (file.headRevisionId && file.headRevisionId !== track.headRevisionId);

      const normalized = normalizeTrackFromDrive(file, track);
      Object.assign(track, normalized);
      track.missing = false;
      delete track.suggestedReplacement;

      if (wasModified) {
        track.updatedRecently = true;
        updatedCount += 1;
      }
      if (wasModified || track.duration === null || track.duration === undefined) {
        staleTracks.push(track);
      }
    }

    this._touchPlaylist(pl);
    return { updatedCount, missingCount, staleTracks };
  }

  relinkTrack(playlistId, trackUid, replacementFile) {
    const pl = this.getPlaylist(playlistId);
    if (!pl) return;
    const idx = pl.tracks.findIndex((t) => t.uid === trackUid);
    if (idx === -1) return;
    const old = pl.tracks[idx];
    const updated = normalizeTrackFromDrive(replacementFile, {
      ...old,
      duration: null,
      durationModifiedTime: ""
    });
    delete updated.suggestedReplacement;
    pl.tracks[idx] = updated;
    this._touchPlaylist(pl);
    return updated;
  }

  importPlaylistsJson(jsonObject) {
    if (!Array.isArray(jsonObject?.playlists)) {
      throw new Error("Invalid playlists JSON file.");
    }
    this.doc = this._mergeDocs(this.doc, jsonObject);
    if (!this.getPlaylist(this.activePlaylistId)) {
      this.activePlaylistId = this.doc.playlists[0]?.id || null;
    }
    this.doc.updatedAt = new Date().toISOString();
    this._saveLocalCache();
    this._emit();
    this._debouncedSave();
  }
}

export const playlistStore = new PlaylistStore();
