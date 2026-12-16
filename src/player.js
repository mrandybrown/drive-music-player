import { driveFetch, getFileMetadata } from "./driveApi.js";
import { driveAuth } from "./driveAuth.js";
import { playlistStore } from "./store.js";
import { inferAudioMimeType, isIOS } from "./utils.js";

const STREAM_MODE_KEY = "dmp_stream_mode";
const VOLUME_KEY = "dmp_volume";

class MusicPlayer {
  constructor() {
    this.audio = new Audio();
    this.audio.preload = "auto";
    this.audio.volume = Number(localStorage.getItem(VOLUME_KEY) ?? 0.9);

    this.queue = [];
    this.queuePlaylistId = null;
    this.queuePlaylistName = "";
    this.currentIndex = -1;
    this.currentTrack = null;
    this.shuffle = false;
    this.repeat = "off"; // off | all | one
    this.loading = false;
    this.error = null;
    this.activeBlobUrl = null;
    this.loadSequence = 0;
    this.listeners = new Set();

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
    this._emit();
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
      repeat: this.repeat,
      streamMode: this.getStreamMode()
    };
  }

  _bindAudioEvents() {
    this.audio.addEventListener("play", () => this._emit());
    this.audio.addEventListener("pause", () => this._emit());
    this.audio.addEventListener("timeupdate", () => this._emit());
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
      this._emit();
    });
    this.audio.addEventListener("loadedmetadata", () => {
      const dur = this.audio.duration;
      if (Number.isFinite(dur) && dur > 0 && this.currentTrack) {
        const needsSave =
          !this.currentTrack.duration ||
          Math.abs(this.currentTrack.duration - dur) > 0.7 ||
          this.currentTrack.durationModifiedTime !== this.currentTrack.modifiedTime;

        this.currentTrack.duration = dur;
        this.currentTrack.durationModifiedTime = this.currentTrack.modifiedTime;
        if (needsSave && this.queuePlaylistId) {
          playlistStore.updateTrackMetadata(this.queuePlaylistId, this.currentTrack.uid, {
            duration: dur,
            durationModifiedTime: this.currentTrack.modifiedTime
          });
        }
      }
      this._updateMediaSession();
      this._emit();
    });
    this.audio.addEventListener("ended", () => {
      if (this.repeat === "one") {
        this.audio.currentTime = 0;
        this.audio.play().catch(() => {});
        return;
      }
      this.next({ autoAdvance: true });
    });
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

  _revokeBlob() {
    if (this.activeBlobUrl) {
      URL.revokeObjectURL(this.activeBlobUrl);
      this.activeBlobUrl = null;
    }
  }

  async playPlaylist(playlist, startIndex = 0) {
    if (!playlist || !playlist.tracks?.length) return;
    this.queue = playlist.tracks.map((t) => ({ ...t }));
    this.queuePlaylistId = playlist.id;
    this.queuePlaylistName = playlist.name;
    await this._loadAndPlayIndex(startIndex);
  }

  async playTrackList(tracks, startIndex = 0, label = "Drive Library") {
    if (!tracks?.length) return;
    this.queue = tracks.map((t) => ({ ...t }));
    this.queuePlaylistId = null;
    this.queuePlaylistName = label;
    await this._loadAndPlayIndex(startIndex);
  }

  async _loadAndPlayIndex(index) {
    if (index < 0 || index >= this.queue.length) return;
    const seq = ++this.loadSequence;
    this.currentIndex = index;
    this.currentTrack = this.queue[index];
    this.loading = true;
    this.error = null;
    this._emit();

    try {
      // Always fetch fresh metadata from Google Drive so we stream the newest version
      const latestMeta = await getFileMetadata(this.currentTrack.fileId);
      if (seq !== this.loadSequence) return;

      if (latestMeta.trashed) {
        throw new Error(`"${this.currentTrack.title}" was moved to Trash in Google Drive.`);
      }

      const modifiedChanged =
        latestMeta.modifiedTime !== this.currentTrack.modifiedTime ||
        (latestMeta.headRevisionId && latestMeta.headRevisionId !== this.currentTrack.headRevisionId);

      this.currentTrack.fileName = latestMeta.name || this.currentTrack.fileName;
      this.currentTrack.createdTime = latestMeta.createdTime || this.currentTrack.createdTime;
      this.currentTrack.modifiedTime = latestMeta.modifiedTime || this.currentTrack.modifiedTime;
      this.currentTrack.headRevisionId = latestMeta.headRevisionId || this.currentTrack.headRevisionId;
      this.currentTrack.size = Number(latestMeta.size || this.currentTrack.size || 0);
      this.currentTrack.mimeType = latestMeta.mimeType || this.currentTrack.mimeType;
      if (modifiedChanged) {
        this.currentTrack.duration = null;
      }

      playlistStore.updateFileMetadataAcrossPlaylists(latestMeta);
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
    this._emit();
  }

  async play() {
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
    this._emit();
  }

  setVolume(val) {
    this.audio.volume = Math.max(0, Math.min(1, Number(val)));
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    this._emit();
  }

  cycleRepeat() {
    const order = ["off", "all", "one"];
    const nextIdx = (order.indexOf(this.repeat) + 1) % order.length;
    this.repeat = order[nextIdx];
    this._emit();
  }

  async next({ autoAdvance = false } = {}) {
    if (!this.queue.length) return;
    if (this.shuffle && this.queue.length > 1) {
      let randomIdx = this.currentIndex;
      while (randomIdx === this.currentIndex) {
        randomIdx = Math.floor(Math.random() * this.queue.length);
      }
      await this._loadAndPlayIndex(randomIdx);
      return;
    }

    const nextIdx = this.currentIndex + 1;
    if (nextIdx < this.queue.length) {
      await this._loadAndPlayIndex(nextIdx);
    } else if (this.repeat === "all" || !autoAdvance) {
      await this._loadAndPlayIndex(0);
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
    } else if (this.repeat === "all") {
      await this._loadAndPlayIndex(this.queue.length - 1);
    } else {
      this.seek(0);
    }
  }
}

export const musicPlayer = new MusicPlayer();
