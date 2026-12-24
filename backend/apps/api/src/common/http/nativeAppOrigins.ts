/**
 * The origins of installed apps' pages, always allowed to call the API: Capacitor on iOS
 * (`capacitor://`, `ionic://`) and Android (`http(s)://localhost`), Tauri on macOS and Linux
 * (`tauri://`) and Windows (`http://tauri.localhost`).
 *
 * An entry is not a sign-in. Every app built with the same toolkit has the same origin, and its
 * webview does not share the browser's cookies, so the app must send a key or token of its own.
 */
export const NATIVE_APP_ORIGINS = [
  'capacitor://localhost',
  'ionic://localhost',
  'http://localhost',
  'https://localhost',
  'tauri://localhost',
  'http://tauri.localhost',
];
