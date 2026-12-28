import { driveFetch, resolveLatestAudioFile } from "./driveApi.js";
import { driveAuth } from "./driveAuth.js";
import { playlistStore } from "./store.js";
import { inferAudioMimeType, isIOS } from "./utils.js";

const STREAM_MODE_KEY = "dmp_stream_mode";
const VOLUME_KEY = "dmp_volume";
const PLAYBACK_MODE_KEY = "dmp_playback_mode";

export const PLAYBACK_MODES = [
  { id: "playlist", label: "Play Playlist", shortLabel: "Playlist" },
  { id: "loop-playlist", label: "Loop Playlist", shortLabel: "Loop All" },
  { id: "loop-one", label: "Loop Song", shortLabel: "Loop One" },
  { id: "single", label: "Play Once (No Advance)", shortLabel: "Play Once" }
];

const VALID_PLAYBACK_MODES = new Set(PLAYBACK_MODES.map((m) => m.id));

class MusicPlayer {
  constructor() {
    this.audio = new Audio();
    this.audio.preload = "auto";
    this.audio.setAttribute("playsinline", "");
    this.audio.volume = Number(localStorage.getItem(VOLUME_KEY) ?? 0.9);

    this.queue = [];
    this.queuePlaylistId = null;
    this.queuePlaylistName = "";
    this.currentIndex = -1;
    this.currentTrack = null;
    this.shuffle = false;

    const savedMode = localStorage.getItem(PLAYBACK_MODE_KEY) || "playlist";
    this.playbackMode = VALID_PLAYBACK_MODES.has(savedMode) ? savedMode : "playlist";

    this.loading = false;
    this.error = null;
    this.activeBlobUrl = null;
    this.loadSequence = 0;
    this.listeners = new Set();

    // Pre-staged next track for gapless/synchronous iOS lockscreen transitions
    this.plannedShuffleIndex = null;
    this.preloadedNext = null; // { index, seq, track, blobUrl }
    this.preloadInFlight = null;

    // Lightweight silent Web Audio node to keep iOS audio session active during un-preloaded loads
    this._keepAliveCtx = null;
    this._keepAliveGain = null;

    this._bindAudioEvents();
    this._bindMediaSession();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit() {
    const state = this.getState();
    for (const fn of this.listeners) {
      try {
        fn(state);
      } catch (err) {
        console.error("Player listener error:", err);
      }
    }
  }

  getStreamMode() {
    return localStorage.getItem(STREAM_MODE_KEY) || "auto";
  }

  setStreamMode(mode) {
    localStorage.setItem(STREAM_MODE_KEY, mode);
    this._clearPreload();
    this._emit();
  }

  getPlaybackMode() {
    return this.playbackMode;
  }

  setPlaybackMode(mode) {
    if (!VALID_PLAYBACK_MODES.has(mode)) return;
    this.playbackMode = mode;
    localStorage.setItem(PLAYBACK_MODE_KEY, mode);
    this._clearPreload();
    this._schedulePreloadNext();
    this._emit();
  }

  cyclePlaybackMode() {
    const idx = PLAYBACK_MODES.findIndex((m) => m.id === this.playbackMode);
    const nextMode = PLAYBACK_MODES[(idx + 1) % PLAYBACK_MODES.length].id;
    this.setPlaybackMode(nextMode);
  }

  getState() {
    return {
      currentTrack: this.currentTrack,
      queue: this.queue,
      queuePlaylistId: this.queuePlaylistId,
      queuePlaylistName: this.queuePlaylistName,
      currentIndex: this.currentIndex,
      playing: !this.audio.paused && !this.audio.ended,
      paused: this.audio.paused,
      loading: this.loading,
      error: this.error,
      currentTime: this.audio.currentTime || 0,
      duration:
        Number.isFinite(this.audio.duration) && this.audio.duration > 0
          ? this.audio.duration
          : this.currentTrack?.duration || 0,
      volume: this.audio.volume,
      shuffle: this.shuffle,
      playbackMode: this.playbackMode,
      streamMode: this.getStreamMode()
    };
  }

  _unlockKeepAliveAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this._keepAliveCtx) {
        this._keepAliveCtx = new AudioCtx();
        const osc = this._keepAliveCtx.createOscillator();
        const gain = this._keepAliveCtx.createGain();
        gain.gain.value = 0;
        osc.connect(gain);
        gain.connect(this._keepAliveCtx.destination);
        osc.start();
        this._keepAliveGain = gain;
      }
      if (this._keepAliveCtx.state === "suspended") {
        this._keepAliveCtx.resume().catch(() => {});
      }
    } catch {
      // Optional Web Audio keep-alive not critical
    }
  }

  _bindAudioEvents() {
    this.audio.addEventListener("play", () => {
      this._updatePlaybackState("playing");
      this._schedulePreloadNext();
      this._emit();
    });
    this.audio.addEventListener("pause", () => {
      this._updatePlaybackState("paused");
      this._emit();
    });
    this.audio.addEventListener("timeupdate", () => {
      this._updatePositionState();
      this._emit();
    });
    this.audio.addEventListener("volumechange", () => {
      localStorage.setItem(VOLUME_KEY, String(this.audio.volume));
      this._emit();
    });
    this.audio.addEventListener("waiting", () => {
      this.loading = true;
      this._emit();
    });
    this.audio.addEventListener("canplay", () => {
      this.loading = false;
      this._schedulePreloadNext();
      this._emit();
    });
    this.audio.addEventListener("loadedmetadata", () => {
      this._saveObservedDuration(this.currentTrack, this.audio.duration);
      this._updateMediaSession();
      this._updatePositionState();
      this._emit();
    });
    this.audio.addEventListener("ended", () => {
      this._handleTrackEnded();
    });
  }

  _saveObservedDuration(track, dur) {
    if (!Number.isFinite(dur) || dur <= 0 || !track) return;
    const needsSave =
      !track.duration ||
      Math.abs(track.duration - dur) > 0.7 ||
      track.durationModifiedTime !== track.modifiedTime;

    track.duration = dur;
    track.durationModifiedTime = track.modifiedTime;
    if (needsSave && this.queuePlaylistId) {
      playlistStore.updateTrackMetadata(this.queuePlaylistId, track.uid, {
        duration: dur,
        durationModifiedTime: track.modifiedTime
      });
    }
  }

  _handleTrackEnded() {
    if (this.playbackMode === "loop-one") {
      this.audio.currentTime = 0;
      this.audio.play().catch(() => {});
      this._emit();
      return;
    }

    if (this.playbackMode === "single") {
      this.pause();
      this.audio.currentTime = 0;
      this._updatePlaybackState("paused");
      this._emit();
      return;
    }

    const nextIdx = this._computeNextIndex({ autoAdvance: true });
    if (nextIdx === null) {
      this.pause();
      this.audio.currentTime = 0;
      this._updatePlaybackState("paused");
      this._emit();
      return;
    }

    // Fast synchronous swap when the next track was preloaded (crucial for iOS lockscreen playback)
    if (this.preloadedNext && this.preloadedNext.index === nextIdx && this.preloadedNext.blobUrl) {
      this._activatePreloadedSynchronously(this.preloadedNext);
      return;
    }

    // Fallback async load (e.g. Service Worker stream or preload not yet finished)
    this.next({ autoAdvance: true });
  }

  _activatePreloadedSynchronously(preloaded) {
    const seq = ++this.loadSequence;
    this.preloadedNext = null;
    this.plannedShuffleIndex = null;

    this._revokeBlob();
    this.activeBlobUrl = preloaded.blobUrl;
    this.currentIndex = preloaded.index;
    this.currentTrack = preloaded.track;
    this.queue[this.currentIndex] = preloaded.track;
    this.loading = false;
    this.error = null;

    // Assign src and play synchronously within the 'ended' event tick so iOS keeps AVAudioSession active
    this.audio.src = this.activeBlobUrl;
    this._updateMediaSession();
    this._updatePlaybackState("playing");
    const playPromise = this.audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch((err) => {
        if (seq !== this.loadSequence) return;
        this.error = err?.message || "Playback blocked by browser.";
        this._emit();
      });
    }

    if (preloaded.latestMeta) {
      playlistStore.updateFileMetadataAcrossPlaylists(preloaded.latestMeta, {}, preloaded.previousFileId);
    }
    this._emit();
    this._schedulePreloadNext();
  }

  _bindMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    const safeHandle = (action, fn) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        // Some browsers don't support all actions
      }
    };
    safeHandle("play", () => this.play());
    safeHandle("pause", () => this.pause());
    safeHandle("previoustrack", () => this.prev());
    safeHandle("nexttrack", () => this.next());
    safeHandle("seekto", (details) => {
      if (typeof details.seekTime === "number") this.seek(details.seekTime);
    });
  }

  _updateMediaSession() {
    if (!("mediaSession" in navigator) || !this.currentTrack) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: this.currentTrack.title || this.currentTrack.fileName,
        artist: this.currentTrack.artist || this.queuePlaylistName || "Google Drive",
        album: this.currentTrack.album || this.queuePlaylistName || "Drive Music Player"
      });
    } catch {
      // Ignore MediaMetadata errors
    }
  }

  _updatePlaybackState(state) {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      // Ignore unsupported playbackState
    }
  }

  _updatePositionState() {
    if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
    const dur = this.audio.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    const pos = Math.min(Math.max(0, this.audio.currentTime || 0), dur);
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: this.audio.playbackRate || 1,
        position: pos
      });
    } catch {
      // Ignore setPositionState errors
    }
  }

  _revokeBlob() {
    if (this.activeBlobUrl) {
      URL.revokeObjectURL(this.activeBlobUrl);
      this.activeBlobUrl = null;
    }
  }

  _clearPreload() {
    if (this.preloadedNext?.blobUrl) {
      URL.revokeObjectURL(this.preloadedNext.blobUrl);
    }
    this.preloadedNext = null;
    this.preloadInFlight = null;
    this.plannedShuffleIndex = null;
  }

  _computeNextIndex({ autoAdvance = false } = {}) {
    if (!this.queue.length) return null;

    if (this.shuffle && this.queue.length > 1) {
      if (
        this.plannedShuffleIndex !== null &&
        this.plannedShuffleIndex >= 0 &&
        this.plannedShuffleIndex < this.queue.length &&
        this.plannedShuffleIndex !== this.currentIndex
      ) {
        return this.plannedShuffleIndex;
      }
      let randomIdx = this.currentIndex;
      while (randomIdx === this.currentIndex) {
        randomIdx = Math.floor(Math.random() * this.queue.length);
      }
      this.plannedShuffleIndex = randomIdx;
      return randomIdx;
    }

    const nextIdx = this.currentIndex + 1;
    if (nextIdx < this.queue.length) {
      return nextIdx;
    }
    if (this.playbackMode === "loop-playlist" || !autoAdvance) {
      return 0;
    }
    return null;
  }

  _schedulePreloadNext() {
    if (!this.queue.length || this.currentIndex < 0) return;
    if (this.playbackMode === "single" || this.playbackMode === "loop-one") return;

    const nextIdx = this._computeNextIndex({ autoAdvance: true });
    if (nextIdx === null) return;
    if (this.preloadedNext && this.preloadedNext.index === nextIdx && this.preloadedNext.seq === this.loadSequence) {
      return;
    }
    if (this.preloadInFlight === `${this.loadSequence}:${nextIdx}`) return;

    this._preloadTrackAtIndex(nextIdx, this.loadSequence);
  }

  async _preloadTrackAtIndex(index, ownerSeq) {
    const key = `${ownerSeq}:${index}`;
    this.preloadInFlight = key;
    const rawTrack = this.queue[index];
    if (!rawTrack) return;

    try {
      const previousFileId = rawTrack.fileId;
      const { file: latestMeta } = await resolveLatestAudioFile(rawTrack);
      if (ownerSeq !== this.loadSequence || !latestMeta || latestMeta.trashed) return;

      const track = {
        ...rawTrack,
        fileId: latestMeta.id,
        fileName: latestMeta.name || rawTrack.fileName,
        createdTime: latestMeta.createdTime || rawTrack.createdTime,
        modifiedTime: latestMeta.modifiedTime || rawTrack.modifiedTime,
        headRevisionId: latestMeta.headRevisionId || rawTrack.headRevisionId,
        parentId: latestMeta.parents?.[0] || rawTrack.parentId,
        size: Number(latestMeta.size || rawTrack.size || 0),
        mimeType: latestMeta.mimeType || rawTrack.mimeType,
        missing: false
      };

      await driveAuth.ensureToken({ interactive: false });
      if (ownerSeq !== this.loadSequence) return;

      // Always pre-fetch Blob URL on iOS (and when Blob mode is active) so transition on lockscreen is synchronous
      if (this._shouldUseBlobFetch()) {
        const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(track.fileId)}?alt=media&supportsAllDrives=true&_rev=${encodeURIComponent(track.modifiedTime || Date.now())}`;
        const res = await driveFetch(url);
        if (!res.ok || ownerSeq !== this.loadSequence) return;
        const rawBlob = await res.blob();
        if (ownerSeq !== this.loadSequence) return;

        const mimeType = inferAudioMimeType(track.fileName, track.mimeType || rawBlob.type);
        const typedBlob = rawBlob.type ? rawBlob : new Blob([rawBlob], { type: mimeType });
        const blobUrl = URL.createObjectURL(typedBlob);

        if (this.preloadedNext?.blobUrl) {
          URL.revokeObjectURL(this.preloadedNext.blobUrl);
        }
        this.preloadedNext = { index, seq: ownerSeq, track, blobUrl, latestMeta, previousFileId };
      }
    } catch {
      // Non-fatal; normal load will handle fallback if needed
    } finally {
      if (this.preloadInFlight === key) {
        this.preloadInFlight = null;
      }
    }
  }

  async playPlaylist(playlist, startIndex = 0) {
    if (!playlist || !playlist.tracks?.length) return;
    this._unlockKeepAliveAudio();
    this._clearPreload();
    this.queue = playlist.tracks.map((t) => ({ ...t }));
    this.queuePlaylistId = playlist.id;
    this.queuePlaylistName = playlist.name;
    await this._loadAndPlayIndex(startIndex);
  }

  async playTrackList(tracks, startIndex = 0, label = "Drive Library") {
    if (!tracks?.length) return;
    this._unlockKeepAliveAudio();
    this._clearPreload();
    this.queue = tracks.map((t) => ({ ...t }));
    this.queuePlaylistId = null;
    this.queuePlaylistName = label;
    await this._loadAndPlayIndex(startIndex);
  }

  async _loadAndPlayIndex(index) {
    if (index < 0 || index >= this.queue.length) return;
    this._unlockKeepAliveAudio();

    // Use preloaded blob immediately if it already matches this target index
    if (this.preloadedNext && this.preloadedNext.index === index && this.preloadedNext.blobUrl) {
      this._activatePreloadedSynchronously(this.preloadedNext);
      return;
    }

    this._clearPreload();
    const seq = ++this.loadSequence;
    this.currentIndex = index;
    this.currentTrack = this.queue[index];
    this.loading = true;
    this.error = null;
    this._emit();

    try {
      // Always resolve the latest Drive file (handles in-place revisions AND new uploads with same name/folder)
      const previousFileId = this.currentTrack.fileId;
      const { file: latestMeta, relinked } = await resolveLatestAudioFile(this.currentTrack);
      if (seq !== this.loadSequence) return;

      if (!latestMeta || latestMeta.trashed) {
        throw new Error(`"${this.currentTrack.title}" could not be found in Google Drive.`);
      }

      const modifiedChanged =
        relinked ||
        latestMeta.id !== previousFileId ||
        latestMeta.modifiedTime !== this.currentTrack.modifiedTime ||
        (latestMeta.headRevisionId && latestMeta.headRevisionId !== this.currentTrack.headRevisionId);

      this.currentTrack.fileId = latestMeta.id;
      this.currentTrack.fileName = latestMeta.name || this.currentTrack.fileName;
      this.currentTrack.createdTime = latestMeta.createdTime || this.currentTrack.createdTime;
      this.currentTrack.modifiedTime = latestMeta.modifiedTime || this.currentTrack.modifiedTime;
      this.currentTrack.headRevisionId = latestMeta.headRevisionId || this.currentTrack.headRevisionId;
      this.currentTrack.parentId = latestMeta.parents?.[0] || this.currentTrack.parentId;
      this.currentTrack.size = Number(latestMeta.size || this.currentTrack.size || 0);
      this.currentTrack.mimeType = latestMeta.mimeType || this.currentTrack.mimeType;
      this.currentTrack.missing = false;
      if (modifiedChanged) {
        this.currentTrack.duration = null;
      }

      playlistStore.updateFileMetadataAcrossPlaylists(latestMeta, {}, previousFileId);
      this._updateMediaSession();

      await driveAuth.ensureToken({ interactive: false });
      await driveAuth.syncTokenToServiceWorker();
      if (seq !== this.loadSequence) return;

      const useBlobDirect = this._shouldUseBlobFetch();
      if (useBlobDirect) {
        await this._playViaBlobFetch(this.currentTrack, seq);
      } else {
        await this._playViaServiceWorker(this.currentTrack, seq);
      }
    } catch (err) {
      if (seq !== this.loadSequence) return;
      this.loading = false;
      this.error = err.message || "Unable to stream this audio file.";
      this._emit();
    }
  }

  _shouldUseBlobFetch() {
    const mode = this.getStreamMode();
    if (mode === "blob") return true;
    if (mode === "sw") return false;
    // Auto mode: iOS AVFoundation bypasses Service Workers for <audio> range streams
    if (isIOS()) return true;
    return !navigator.serviceWorker?.controller;
  }

  async _playViaServiceWorker(track, seq) {
    this._revokeBlob();
    const rev = encodeURIComponent(track.modifiedTime || track.headRevisionId || String(Date.now()));
    const streamUrl = `./drive-stream/${encodeURIComponent(track.fileId)}?rev=${rev}`;

    const ok = await new Promise((resolve) => {
      const cleanup = () => {
        this.audio.removeEventListener("canplay", onReady);
        this.audio.removeEventListener("error", onFail);
      };
      const onReady = () => {
        cleanup();
        resolve(true);
      };
      const onFail = () => {
        cleanup();
        resolve(false);
      };
      this.audio.addEventListener("canplay", onReady, { once: true });
      this.audio.addEventListener("error", onFail, { once: true });
      this.audio.src = streamUrl;
      this.audio.load();
    });

    if (seq !== this.loadSequence) return;

    if (!ok) {
      // Automatic fallback to authenticated fetch -> Blob URL
      await this._playViaBlobFetch(track, seq);
      return;
    }

    this.loading = false;
    await this.audio.play();
    this._schedulePreloadNext();
    this._emit();
  }

  async _playViaBlobFetch(track, seq) {
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(track.fileId)}?alt=media&supportsAllDrives=true&_rev=${encodeURIComponent(track.modifiedTime || Date.now())}`;
    const res = await driveFetch(url);
    if (!res.ok) {
      throw new Error(`Stream failed (${res.status})`);
    }
    const rawBlob = await res.blob();
    if (seq !== this.loadSequence) return;

    const mimeType = inferAudioMimeType(track.fileName, track.mimeType || rawBlob.type);
    const typedBlob = rawBlob.type ? rawBlob : new Blob([rawBlob], { type: mimeType });

    this._revokeBlob();
    this.activeBlobUrl = URL.createObjectURL(typedBlob);
    this.audio.src = this.activeBlobUrl;
    this.audio.load();
    this.loading = false;
    await this.audio.play();
    this._schedulePreloadNext();
    this._emit();
  }

  async play() {
    this._unlockKeepAliveAudio();
    if (!this.currentTrack && this.queue.length > 0) {
      await this._loadAndPlayIndex(0);
      return;
    }
    if (!this.currentTrack) return;
    await this.audio.play();
  }

  pause() {
    this.audio.pause();
  }

  async togglePlay() {
    if (this.audio.paused) {
      await this.play();
    } else {
      this.pause();
    }
  }

  seek(seconds) {
    if (!Number.isFinite(seconds)) return;
    this.audio.currentTime = Math.max(0, seconds);
    this._updatePositionState();
    this._emit();
  }

  setVolume(val) {
    this.audio.volume = Math.max(0, Math.min(1, Number(val)));
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    this._clearPreload();
    this._schedulePreloadNext();
    this._emit();
  }

  async next({ autoAdvance = false } = {}) {
    if (!this.queue.length) return;
    const nextIdx = this._computeNextIndex({ autoAdvance });
    this.plannedShuffleIndex = null;

    if (nextIdx !== null) {
      await this._loadAndPlayIndex(nextIdx);
    } else {
      this.pause();
      this.audio.currentTime = 0;
      this._emit();
    }
  }

  async prev() {
    if (!this.queue.length) return;
    if (this.audio.currentTime > 3) {
      this.seek(0);
      return;
    }
    const prevIdx = this.currentIndex - 1;
    if (prevIdx >= 0) {
      await this._loadAndPlayIndex(prevIdx);
    } else if (this.playbackMode === "loop-playlist") {
      await this._loadAndPlayIndex(this.queue.length - 1);
    } else {
      this.seek(0);
    }
  }
}

export const musicPlayer = new MusicPlayer();
