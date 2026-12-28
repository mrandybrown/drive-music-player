import { APP_CONFIG } from "../config.js";
import { driveAuth } from "./driveAuth.js";
import { isAudioFile } from "./utils.js";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";

const FILE_FIELDS =
  "id,name,mimeType,size,createdTime,modifiedTime,headRevisionId,md5Checksum,parents,webViewLink,trashed";

function escapeDriveQuery(val = "") {
  return String(val).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export async function driveFetch(url, options = {}, { retryOn401 = true } = {}) {
  const token = await driveAuth.ensureToken({ interactive: false });
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);

  const response = await fetch(url, {
    ...options,
    headers,
    cache: "no-store"
  });

  if (response.status === 401 && retryOn401) {
    driveAuth.clearToken();
    const freshToken = await driveAuth.ensureToken({ interactive: true });
    const retryHeaders = new Headers(options.headers || {});
    retryHeaders.set("Authorization", `Bearer ${freshToken}`);
    return fetch(url, {
      ...options,
      headers: retryHeaders,
      cache: "no-store"
    });
  }

  return response;
}

async function driveJson(url, options = {}) {
  const res = await driveFetch(url, options);
  if (!res.ok) {
    let message = `Google Drive API error (${res.status})`;
    try {
      const errBody = await res.json();
      if (errBody?.error?.message) message = errBody.error.message;
    } catch {
      // Ignore parse error
    }
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

export async function listAudioFiles({ searchText = "", pageToken = "", pageSize = 100 } = {}) {
  const audioClause =
    "(mimeType contains 'audio/' or mimeType = 'application/ogg' or " +
    "name contains '.mp3' or name contains '.m4a' or name contains '.wav' or " +
    "name contains '.flac' or name contains '.ogg' or name contains '.opus' or " +
    "name contains '.aac' or name contains '.wma' or name contains '.aiff' or name contains '.aif')";

  let q = `trashed = false and ${audioClause}`;
  if (searchText.trim()) {
    q += ` and name contains '${escapeDriveQuery(searchText.trim())}'`;
  }

  const params = new URLSearchParams({
    q,
    pageSize: String(pageSize),
    orderBy: "modifiedTime desc",
    fields: `nextPageToken,files(${FILE_FIELDS})`,
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true"
  });
  if (pageToken) params.set("pageToken", pageToken);

  const data = await driveJson(`${DRIVE_API}/files?${params.toString()}`);
  return {
    files: (data.files || []).filter(isAudioFile),
    nextPageToken: data.nextPageToken || null
  };
}

export async function listFolderChildren({ folderId = "root", pageToken = "", pageSize = 200 } = {}) {
  const q = `'${escapeDriveQuery(folderId)}' in parents and trashed = false`;
  const params = new URLSearchParams({
    q,
    pageSize: String(pageSize),
    orderBy: "folder,name_natural",
    fields: `nextPageToken,files(${FILE_FIELDS})`,
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true"
  });
  if (pageToken) params.set("pageToken", pageToken);

  const data = await driveJson(`${DRIVE_API}/files?${params.toString()}`);
  const all = data.files || [];
  const folders = all.filter((f) => f.mimeType === "application/vnd.google-apps.folder");
  const audioFiles = all.filter(isAudioFile);

  return {
    folders,
    audioFiles,
    nextPageToken: data.nextPageToken || null
  };
}

export async function getFileMetadata(fileId) {
  const params = new URLSearchParams({
    fields: FILE_FIELDS,
    supportsAllDrives: "true"
  });
  return driveJson(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?${params.toString()}`);
}

export async function batchGetFileMetadata(fileIds = [], concurrency = 6) {
  const uniqueIds = [...new Set(fileIds.filter(Boolean))];
  const results = new Map();
  let index = 0;

  async function worker() {
    while (index < uniqueIds.length) {
      const currentIdx = index++;
      const id = uniqueIds[currentIdx];
      try {
        const meta = await getFileMetadata(id);
        results.set(id, { ok: true, file: meta });
      } catch (err) {
        results.set(id, { ok: false, status: err.status || 0, error: err.message });
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, uniqueIds.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export async function findReplacementAudioFile(fileName, parentId) {
  if (!fileName) return null;
  let q = `name = '${escapeDriveQuery(fileName)}' and trashed = false`;
  if (parentId) {
    q = `'${escapeDriveQuery(parentId)}' in parents and ${q}`;
  }
  const params = new URLSearchParams({
    q,
    pageSize: "10",
    orderBy: "modifiedTime desc",
    fields: `files(${FILE_FIELDS})`,
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true"
  });
  const data = await driveJson(`${DRIVE_API}/files?${params.toString()}`);
  const matches = (data.files || []).filter(isAudioFile);
  return matches[0] || null;
}

export async function resolveLatestAudioFile({ fileId, fileName, parentId }) {
  let directFile = null;
  let directStatus = 0;

  if (fileId) {
    try {
      directFile = await getFileMetadata(fileId);
    } catch (err) {
      directStatus = err.status || 0;
      if (directStatus !== 404) {
        throw err;
      }
    }
  }

  const lookupName = directFile?.name || fileName;
  const lookupParent = directFile?.parents?.[0] || parentId;

  // If the original file ID is missing (404) or trashed, find the newest non-trashed
  // audio file with the same name and folder location.
  if (!directFile || directFile.trashed) {
    const replacement = await findReplacementAudioFile(lookupName, lookupParent);
    if (replacement) {
      return { file: replacement, relinked: true };
    }
    return { file: directFile, relinked: false };
  }

  // Even if the original file isn't trashed, check if a newer file with the exact
  // same name & location was uploaded as a separate Drive file.
  if (lookupName && lookupParent) {
    try {
      const newestInFolder = await findReplacementAudioFile(lookupName, lookupParent);
      if (
        newestInFolder &&
        newestInFolder.id !== directFile.id &&
        Date.parse(newestInFolder.modifiedTime || 0) > Date.parse(directFile.modifiedTime || 0)
      ) {
        return { file: newestInFolder, relinked: true };
      }
    } catch {
      // Fall back to directFile if folder lookup fails
    }
  }

  return { file: directFile, relinked: false };
}

export async function findOrCreateAppFolder() {
  const folderName = escapeDriveQuery(APP_CONFIG.DRIVE_FOLDER_NAME);
  const q =
    `name = '${folderName}' and mimeType = 'application/vnd.google-apps.folder' ` +
    `and trashed = false`;
  const params = new URLSearchParams({
    q,
    pageSize: "5",
    fields: "files(id,name,modifiedTime)"
  });
  const data = await driveJson(`${DRIVE_API}/files?${params.toString()}`);
  if (data.files?.length > 0) {
    return data.files[0];
  }

  return driveJson(`${DRIVE_API}/files?fields=id,name,modifiedTime`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: APP_CONFIG.DRIVE_FOLDER_NAME,
      mimeType: "application/vnd.google-apps.folder"
    })
  });
}

export async function findOrCreatePlaylistsFile(initialPayload) {
  const folder = await findOrCreateAppFolder();
  const fileName = escapeDriveQuery(APP_CONFIG.PLAYLIST_FILE_NAME);
  const q =
    `'${escapeDriveQuery(folder.id)}' in parents and name = '${fileName}' and trashed = false`;
  const params = new URLSearchParams({
    q,
    pageSize: "5",
    fields: "files(id,name,modifiedTime,headRevisionId)"
  });
  const data = await driveJson(`${DRIVE_API}/files?${params.toString()}`);
  if (data.files?.length > 0) {
    return { folder, file: data.files[0], created: false };
  }

  const created = await createMultipartJsonFile({
    name: APP_CONFIG.PLAYLIST_FILE_NAME,
    parents: [folder.id],
    jsonPayload: initialPayload
  });
  return { folder, file: created, created: true };
}

async function createMultipartJsonFile({ name, parents, jsonPayload }) {
  const boundary = `dmp_boundary_${Date.now().toString(36)}`;
  const metadataPart = JSON.stringify({
    name,
    parents,
    mimeType: "application/json"
  });
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadataPart}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(jsonPayload, null, 2)}\r\n` +
    `--${boundary}--`;

  return driveJson(`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,modifiedTime,headRevisionId`, {
    method: "POST",
    headers: {
      "Content-Type": `multipart/related; boundary=${boundary}`
    },
    body
  });
}

export async function readPlaylistsFile(fileId) {
  const res = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`);
  if (!res.ok) {
    const err = new Error(`Failed to read playlists.json (${res.status})`);
    err.status = res.status;
    throw err;
  }
  const text = await res.text();
  if (!text.trim()) {
    return { version: 1, updatedAt: new Date().toISOString(), playlists: [] };
  }
  return JSON.parse(text);
}

export async function savePlaylistsFile(fileId, payload) {
  return driveJson(
    `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,modifiedTime,headRevisionId`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify(payload, null, 2)
    }
  );
}

export async function fetchDriveAudioRange(fileId, startByte = 0, endByte = 131071) {
  const res = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: {
      Range: `bytes=${startByte}-${endByte}`
    }
  });
  if (!res.ok && res.status !== 206) {
    throw new Error(`Failed to fetch audio bytes (${res.status})`);
  }
  const buffer = await res.arrayBuffer();
  return {
    buffer,
    contentRange: res.headers.get("content-range"),
    contentType: res.headers.get("content-type")
  };
}
