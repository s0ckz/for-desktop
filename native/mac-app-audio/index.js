// macOS counterpart of win-app-audio, exposing the same surface so
// src/native/appAudio.ts can drive either one.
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
  /**
   * Owning process id for a window, given the CGWindowID that is the middle
   * part of a desktopCapturer source id ("window:<id>:0"). 0 if unknown.
   */
  pidFromWindowHandle: (handle) => {
    try {
      return native ? native.pidFromWindowHandle(handle) : 0;
    } catch {
      return 0;
    }
  },
  // Not implemented: null is "cannot tell", which is what callers already
  // get when no native module is loaded, so the window re-acquire logic keeps
  // its conservative path on macOS.
  windowState: () => null,
  /**
   * Begin capturing only the application that `pid` belongs to: its bundle,
   * its helper bundles and its child processes. `includeTree` exists for
   * signature parity with win-app-audio and is ignored. Same wire format as
   * startSystemExcluding below. Throws on failure, including when `pid` is
   * this app itself.
   */
  start: (pid, includeTree, onChunk) => (native ? native.start(pid, includeTree, onChunk) : unavailable()),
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
   * The running capture: processes currently in it, scan count, last error.
   * The native side re-applies its process list to the live tap once a second
   * on its own; calling this forces a rescan first.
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
