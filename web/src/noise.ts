// WebKit (the macOS client, Safari, iOS) ignores the noiseSuppression constraint,
// so RNNoise is the only noise reduction there.
export function browserNoise() {
  return navigator.mediaDevices?.getSupportedConstraints?.().noiseSuppression === true;
}
