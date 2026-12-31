// macOS counterpart of win-app-audio, exposing the same surface so
// src/native/appAudio.ts can drive either one. Only the whole-screen mix is
// implemented natively; the per-window entry points are inert (see below).
//
// Loading must never be fatal: a missing binary, or one that refuses to load
// because the OS predates the tap API it links against (macOS 14.2), just
// means there is no native mix.
let native = null;
let loadError = null;

try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  native = require("./build/Release/mac_app_audio.node");
} catch (err) {
  loadError = err;
}

const deadMixState = { running: false, clients: [], scans: 0, lastError: "not loaded" };
const unavailable = () => {
  throw new Error("mac-app-audio native module is not available");
};

module.exports = {
  /** True when the OS has the process-tap API (macOS 14.2 or newer). */
  isSupported: () => {
    try {
      return Boolean(native) && native.isSupported();
    } catch {
      return false;
    }
  },
  // Per-window audio is not implemented on macOS. Answering "no process" and
  // "cannot tell" is exactly what appAudio.ts sees when no native module is
  // loaded at all, so a window share behaves as it did before this module
  // existed: video only.
  pidFromWindowHandle: () => 0,
  windowState: () => null,
  start: () => {
    throw new Error("per-window audio capture is not implemented on macOS");
  },
  /**
   * Begin mixed capture of everything audible except this app and the apps
   * named in excludedBundleIds (lowercase bundle identifiers; an app's helper
   * bundles are covered by its main id). onChunk receives 48kHz stereo signed
   * 16-bit LE PCM buffers -- the same wire format as win-app-audio.
   */
  startSystemExcluding: (excludedBundleIds, onChunk) =>
    native ? native.startSystemExcluding(excludedBundleIds, onChunk) : unavailable(),
  stop: () => {
    try {
      return native ? native.stop() : Promise.resolve();
    } catch {
      return Promise.resolve();
    }
  },
  lastError: () => {
    try {
      return native ? native.lastError() : String((loadError && loadError.message) || loadError || "not loaded");
    } catch {
      return "unknown";
    }
  },
  /** Every process that currently has an audio client. Swallows on error. */
  listAudioProcesses: () => {
    try {
      return (native && native.listAudioProcesses()) || [];
    } catch {
      return [];
    }
  },
  /**
   * The running mix: processes currently in it, scan count, last error. On
   * macOS this call is also what re-applies the exclusion list to the live
   * tap, so an excluded app that starts mid-share is only caught as often as
   * this is called.
   */
  mixState: () => {
    try {
      return (native && native.mixState()) || deadMixState;
    } catch {
      return deadMixState;
    }
  },
  sampleRate: (native && native.sampleRate) || 48000,
  channels: (native && native.channels) || 2,
};
