// Optional pre-configured Google OAuth 2.0 Web Client ID.
// If you host this app (e.g. on GitHub Pages, Netlify, Cloudflare Pages, or Firebase),
// you can paste your Client ID here so every device you open it on is ready immediately.
// You can also set or override it directly in the app's Settings screen.
export const APP_CONFIG = {
  DEFAULT_GOOGLE_CLIENT_ID: "511918564759-qnpijg3ea4aio6vs99p20kr6k8a4a4n9.apps.googleusercontent.com",
  DRIVE_FOLDER_NAME: "Drive Music Player",
  PLAYLIST_FILE_NAME: "playlists.json",
  // drive.readonly lets the app browse & stream all audio files in your Drive.
  // drive.file lets the app create & sync Drive Music Player/playlists.json.
  OAUTH_SCOPES: [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/drive.file"
  ].join(" ")
};
