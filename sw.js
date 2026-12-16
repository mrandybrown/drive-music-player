const SHELL_CACHE = "dmp-shell-v1";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./config.js",
  "./manifest.webmanifest",
  "./assets/icon.svg",
  "./assets/icon-192.png",
  "./assets/icon-512.png",
  "./src/app.js",
  "./src/audioMetadata.js",
  "./src/driveApi.js",
  "./src/driveAuth.js",
  "./src/player.js",
  "./src/store.js",
  "./src/utils.js"
];

let cachedToken = null;
let cachedExpiresAt = 0;

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((keys) =>
        Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k)))
      )
    ])
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data) return;
  if (data.type === "SET_AUTH_TOKEN") {
    cachedToken = data.token || null;
    cachedExpiresAt = Number(data.expiresAt || 0);
  }
});

async function getActiveToken() {
  if (cachedToken && (!cachedExpiresAt || Date.now() < cachedExpiresAt - 15_000)) {
    return cachedToken;
  }

  const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of allClients) {
    try {
      const token = await new Promise((resolve) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => resolve(null), 1500);
        channel.port1.onmessage = (e) => {
          clearTimeout(timer);
          resolve(e.data?.token || null);
        };
        client.postMessage({ type: "REQUEST_AUTH_TOKEN" }, [channel.port2]);
      });
      if (token) {
        cachedToken = token;
        return token;
      }
    } catch {
      // Try next client
    }
  }
  return null;
}

async function handleDriveStream(request, url) {
  const marker = "/drive-stream/";
  const idx = url.pathname.indexOf(marker);
  const fileId = decodeURIComponent(url.pathname.slice(idx + marker.length)).split("/")[0];
  if (!fileId) {
    return new Response("Missing file ID", { status: 400 });
  }

  const token = await getActiveToken();
  if (!token) {
    return new Response("Not authenticated with Google Drive", { status: 401 });
  }

  const upstreamHeaders = new Headers();
  upstreamHeaders.set("Authorization", `Bearer ${token}`);
  const range = request.headers.get("Range");
  if (range) {
    upstreamHeaders.set("Range", range);
  }

  const upstreamUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const upstreamRes = await fetch(upstreamUrl, {
    method: "GET",
    headers: upstreamHeaders,
    cache: "no-store"
  });

  const respHeaders = new Headers();
  for (const key of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const val = upstreamRes.headers.get(key);
    if (val) respHeaders.set(key, val);
  }
  if (!respHeaders.has("accept-ranges")) {
    respHeaders.set("Accept-Ranges", "bytes");
  }
  respHeaders.set("Cache-Control", "no-store, no-cache, must-revalidate");

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: respHeaders
  });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (url.origin === self.location.origin && url.pathname.includes("/drive-stream/")) {
    event.respondWith(handleDriveStream(event.request, url));
    return;
  }

  // Never cache Google API or auth requests
  if (url.hostname.includes("googleapis.com") || url.hostname.includes("accounts.google.com")) {
    return;
  }

  // Network-first for same-origin shell assets so updates deploy cleanly
  if (url.origin === self.location.origin && event.request.method === "GET") {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(event.request))
    );
  }
});
