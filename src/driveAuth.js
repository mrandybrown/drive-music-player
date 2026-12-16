import { APP_CONFIG } from "../config.js";

const STORAGE_KEYS = {
  CLIENT_ID: "dmp_google_client_id",
  TOKEN: "dmp_oauth_token",
  EXPIRES_AT: "dmp_oauth_expires_at",
  USER: "dmp_google_user"
};

class DriveAuth {
  constructor() {
    this.tokenClient = null;
    this.initializedClientId = null;
    this.pendingResolve = null;
    this.pendingReject = null;
    this.listeners = new Set();
    this._hydrateFromUrl();
  }

  _hydrateFromUrl() {
    try {
      const url = new URL(window.location.href);
      const paramClientId = url.searchParams.get("client_id")?.trim();
      if (paramClientId) {
        localStorage.setItem(STORAGE_KEYS.CLIENT_ID, paramClientId);
        url.searchParams.delete("client_id");
        window.history.replaceState({}, "", url.toString());
      }
    } catch {
      // Ignore URL parsing issues
    }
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
        console.error("Auth listener error:", err);
      }
    }
  }

  getClientId() {
    return (
      localStorage.getItem(STORAGE_KEYS.CLIENT_ID)?.trim() ||
      APP_CONFIG.DEFAULT_GOOGLE_CLIENT_ID?.trim() ||
      ""
    );
  }

  setClientId(clientId) {
    const cleaned = (clientId || "").trim();
    if (cleaned) {
      localStorage.setItem(STORAGE_KEYS.CLIENT_ID, cleaned);
    } else {
      localStorage.removeItem(STORAGE_KEYS.CLIENT_ID);
    }
    this.tokenClient = null;
    this.initializedClientId = null;
    this._emit();
  }

  getToken() {
    const token = sessionStorage.getItem(STORAGE_KEYS.TOKEN) || localStorage.getItem(STORAGE_KEYS.TOKEN);
    const expiresAt = Number(
      sessionStorage.getItem(STORAGE_KEYS.EXPIRES_AT) ||
      localStorage.getItem(STORAGE_KEYS.EXPIRES_AT) ||
      0
    );
    if (!token || !expiresAt || Date.now() >= expiresAt - 30_000) {
      return null;
    }
    return token;
  }

  getUser() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.USER);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  isSignedIn() {
    return Boolean(this.getToken());
  }

  getState() {
    return {
      clientId: this.getClientId(),
      isSignedIn: this.isSignedIn(),
      user: this.getUser(),
      token: this.getToken()
    };
  }

  async waitForGis(timeoutMs = 10000) {
    if (window.google?.accounts?.oauth2) return;
    const start = Date.now();
    while (!window.google?.accounts?.oauth2) {
      if (Date.now() - start > timeoutMs) {
        throw new Error("Google Sign-In library failed to load. Check your internet connection.");
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async _ensureClient() {
    const clientId = this.getClientId();
    if (!clientId) {
      throw new Error("Google OAuth Client ID is not configured yet.");
    }
    await this.waitForGis();
    if (this.tokenClient && this.initializedClientId === clientId) {
      return this.tokenClient;
    }
    this.tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: APP_CONFIG.OAUTH_SCOPES,
      callback: async (response) => {
        if (response.error) {
          const err = new Error(response.error_description || response.error || "Sign-in failed");
          this.pendingReject?.(err);
          this.pendingResolve = null;
          this.pendingReject = null;
          return;
        }
        const expiresInSec = Number(response.expires_in || 3600);
        const expiresAt = Date.now() + expiresInSec * 1000;
        this._storeToken(response.access_token, expiresAt);
        await this.syncTokenToServiceWorker();
        await this._fetchAndStoreUserInfo(response.access_token);
        this._emit();
        this.pendingResolve?.(response.access_token);
        this.pendingResolve = null;
        this.pendingReject = null;
      },
      error_callback: (err) => {
        const error = new Error(err?.message || err?.type || "Google sign-in popup closed or blocked");
        this.pendingReject?.(error);
        this.pendingResolve = null;
        this.pendingReject = null;
      }
    });
    this.initializedClientId = clientId;
    return this.tokenClient;
  }

  _storeToken(token, expiresAt) {
    sessionStorage.setItem(STORAGE_KEYS.TOKEN, token);
    sessionStorage.setItem(STORAGE_KEYS.EXPIRES_AT, String(expiresAt));
    localStorage.setItem(STORAGE_KEYS.TOKEN, token);
    localStorage.setItem(STORAGE_KEYS.EXPIRES_AT, String(expiresAt));
  }

  clearToken() {
    sessionStorage.removeItem(STORAGE_KEYS.TOKEN);
    sessionStorage.removeItem(STORAGE_KEYS.EXPIRES_AT);
    localStorage.removeItem(STORAGE_KEYS.TOKEN);
    localStorage.removeItem(STORAGE_KEYS.EXPIRES_AT);
    this.syncTokenToServiceWorker(null);
    this._emit();
  }

  async _fetchAndStoreUserInfo(token) {
    try {
      const res = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink)", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store"
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.user) {
        localStorage.setItem(STORAGE_KEYS.USER, JSON.stringify(data.user));
      }
    } catch {
      // Non-critical
    }
  }

  async signIn({ prompt = "select_account" } = {}) {
    const client = await this._ensureClient();
    if (this.pendingPromise) return this.pendingPromise;
    this.pendingPromise = new Promise((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;
      try {
        client.requestAccessToken({ prompt });
      } catch (err) {
        this.pendingResolve = null;
        this.pendingReject = null;
        reject(err);
      }
    }).finally(() => {
      this.pendingPromise = null;
    });
    return this.pendingPromise;
  }

  async ensureToken({ interactive = false } = {}) {
    const existing = this.getToken();
    if (existing) {
      await this.syncTokenToServiceWorker();
      return existing;
    }
    if (!interactive) {
      // Try silent refresh first if user previously signed in
      const user = this.getUser();
      if (user?.emailAddress && this.getClientId()) {
        try {
          const client = await this._ensureClient();
          return await new Promise((resolve, reject) => {
            this.pendingResolve = resolve;
            this.pendingReject = reject;
            client.requestAccessToken({ prompt: "", hint: user.emailAddress });
          });
        } catch {
          // Fall through
        }
      }
      throw new Error("Session expired. Please sign in to Google Drive.");
    }
    return this.signIn({ prompt: "" });
  }

  async signOut() {
    const token = this.getToken();
    if (token && window.google?.accounts?.oauth2?.revoke) {
      try {
        await new Promise((resolve) => window.google.accounts.oauth2.revoke(token, resolve));
      } catch {
        // Ignore revoke failures
      }
    }
    localStorage.removeItem(STORAGE_KEYS.USER);
    this.clearToken();
  }

  async syncTokenToServiceWorker(explicitToken) {
    if (!("serviceWorker" in navigator)) return;
    const token = explicitToken === undefined ? this.getToken() : explicitToken;
    const expiresAt = Number(localStorage.getItem(STORAGE_KEYS.EXPIRES_AT) || 0);
    const msg = { type: "SET_AUTH_TOKEN", token: token || null, expiresAt };
    try {
      if (navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage(msg);
      }
      const reg = await navigator.serviceWorker.ready;
      reg.active?.postMessage(msg);
    } catch {
      // Service worker may not be registered in unsupported contexts
    }
  }
}

export const driveAuth = new DriveAuth();
