# Drive Music Player (PWA)

A responsive Progressive Web App (desktop + mobile) for creating and playing music playlists backed directly by your **Google Drive**.

## Key Features
- **Cross-device synced playlists**: Playlists are stored in `Drive Music Player/playlists.json` inside your Google Drive, so your computer and phone always see the same playlists.
- **Always streams the latest version**: Checks live Drive file metadata (`modifiedTime` and `headRevisionId`) before playback and streams with `cache: 'no-store'` (via Service Worker HTTP Range requests on Desktop/Android, with automatic authenticated Fetch Blob fallback on iOS Safari).
- **Rich song metadata**: Displays **Title**, **Created Date**, **Modified Date**, **Duration** (auto-extracted from MP3/M4A/WAV/FLAC headers via Range requests or playback), file size, format, and Drive revision info.
- **Full playlist management**: Create multiple playlists, edit/duplicate/delete, drag-and-drop or button reorder, sort by Title / Created Date / Modified Date / Duration / Custom Order, search/filter, and relink moved/replaced files.
- **Zero build step**: Pure HTML, CSS, ES Modules, and Service Worker — host free anywhere or run locally.

---

## 1. Create a Free Google OAuth Client ID (2 minutes)

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create (or select) a project.
2. Enable **Google Drive API** (*APIs & Services → Library → Google Drive API → Enable*).
3. Configure **OAuth consent screen** (*External* → fill App name & emails → add your Gmail address under **Test users**).
4. Go to **Credentials → Create Credentials → OAuth client ID → Web application**.
5. Under **Authorized JavaScript origins**, add every URL where you will open the app:
   - Local testing: `http://localhost:8080`
   - Hosted URL (recommended for mobile + desktop): e.g. `https://<your-username>.github.io` or `https://<your-app>.netlify.app`
6. Copy the **Client ID** (`...apps.googleusercontent.com`).
   - Either paste it into `config.js` (`DEFAULT_GOOGLE_CLIENT_ID`) before deploying, **or** paste it inside the app's **Settings & Setup** page and use the generated **Quick-Config Link** on your phone.

---

## 2. Run Locally on Windows

Run the included PowerShell script:

```powershell
.\serve.ps1
```

Then open `http://localhost:8080`.

---

## 3. Host Free for Computer + Mobile Access

Upload this entire folder to any static HTTPS host (no build command needed):
- **GitHub Pages**: Push to a repo → *Settings → Pages → Deploy from branch*.
- **Netlify / Cloudflare Pages / Vercel**: Drag-and-drop this folder or connect the repo with no build step.
- **Firebase Hosting**: `firebase deploy --only hosting`

On your phone, open the hosted URL and use **Add to Home Screen** (iOS Safari / Android Chrome) to install it like a native music app.
