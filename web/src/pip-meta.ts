import { pref } from "./ui";

type WebKitVideo = HTMLVideoElement & {
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: "inline" | "picture-in-picture" | "fullscreen") => void;
  webkitPresentationMode?: string;
};

export const pipModes = ["col", "full"] as const;
export type PipMode = (typeof pipModes)[number];
export const pipModeNames = ["竖排", "完整"] as const;

export function pipMode(): PipMode {
  return pref("pip") === "full" ? "full" : "col";
}

export function setPipMode(mode: PipMode) {
  pref("pip", mode === "col" ? null : mode);
}

const isDesktopShell = () => (window as Window & { _wails?: { desktop?: boolean } })._wails?.desktop === true;

export function pipSupported() {
  if (isDesktopShell()) return false;
  if (typeof HTMLCanvasElement.prototype.captureStream !== "function") return false;
  if (document.pictureInPictureEnabled && typeof HTMLVideoElement.prototype.requestPictureInPicture === "function")
    return true;
  const probe = document.createElement("video") as WebKitVideo;
  return Boolean(
    typeof probe.webkitSetPresentationMode === "function" &&
      probe.webkitSupportsPresentationMode?.("picture-in-picture"),
  );
}
