// Client package links shared by the personal popover card and Settings › 下载应用,
// matching scripts/release.sh and scripts/android.sh asset names.
export const REPO_SLUG = "kumoSleeping/TsuguSpeak";
export const RELEASES_URL = `https://github.com/${REPO_SLUG}/releases/latest`;
const DOWNLOAD_BASE = `${RELEASES_URL}/download/`;

export type AppDownload = {
  url: string;
  os: string;
  label: string;
  asset: string;
};

function pkg(os: string, label: string, asset: string): AppDownload {
  return { url: DOWNLOAD_BASE + asset, os, label, asset };
}

export const ALL_DOWNLOADS: AppDownload[] = [
  pkg("macOS", "macOS (Apple Silicon)", "tsuguspeak-app-darwin-arm64.zip"),
  pkg("macOS", "macOS (Intel)", "tsuguspeak-app-darwin-amd64.zip"),
  pkg("Windows", "Windows (x64)", "tsuguspeak-app-windows-amd64.zip"),
  pkg("Windows", "Windows (ARM64)", "tsuguspeak-app-windows-arm64.zip"),
  pkg("Linux", "Linux (x64)", "tsuguspeak-app-linux-amd64.tar.gz"),
  pkg("Linux", "Linux (ARM64)", "tsuguspeak-app-linux-arm64.tar.gz"),
  pkg("Android", "Android (APK)", "tsuguspeak-app-android.apk"),
];

export function isDesktopApp(): boolean {
  const w = window as Window & { _wails?: { desktop?: boolean } };
  return Boolean(w._wails?.desktop);
}

/** Direct download package matching the current browser's OS; null when none fits (e.g. iOS). */
export function appDownload(ua = navigator.userAgent, touch = navigator.maxTouchPoints): AppDownload | null {
  const arm = /arm64|aarch64/i.test(ua);
  if (/Windows/i.test(ua)) {
    return pkg("Windows", arm ? "Windows (ARM64)" : "Windows (x64)", `tsuguspeak-app-windows-${arm ? "arm64" : "amd64"}.zip`);
  }
  if (/Android/i.test(ua)) {
    return pkg("Android", "Android (APK)", "tsuguspeak-app-android.apk");
  }
  if (/Macintosh/i.test(ua) && touch <= 1) {
    return pkg("macOS", "macOS (Apple Silicon)", "tsuguspeak-app-darwin-arm64.zip");
  }
  if (/Linux/i.test(ua)) {
    return pkg("Linux", arm ? "Linux (ARM64)" : "Linux (x64)", `tsuguspeak-app-linux-${arm ? "arm64" : "amd64"}.tar.gz`);
  }
  return null;
}
