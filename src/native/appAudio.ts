/* eslint-disable @typescript-eslint/no-explicit-any */
// Windows per-application audio for screen sharing.
//
// Electron's `audio: "loopback"` can only ever give us the entire system mix,
// so sharing a single window still leaks every other app's sound. Windows can
// produce a private submix for one process tree, so when the user picks a
// window we capture only that window's process and hand the PCM to the
// renderer, which turns it back into a MediaStreamTrack.
//
// Whole-screen shares get the mirror-image treatment: there is no single
// process to include, so we enumerate every process currently rendering
// audio and start one include-mode client per process that is neither
// blocklisted (see VOICE_APP_BLOCKLIST below) nor part of our own process
// tree, then mix them in native code into the same PCM chunk stream. This is
// the fix for the bug this file used to encode: capturing "system audio minus
// our own tree" put Discord -- and every other voice app -- straight into
// the mix, so the far end of a screen share heard the call it was already on,
// including its own voice coming back delayed.
//
// macOS does both through native/mac-app-audio, with one CoreAudio tap per
// share instead of one client per process: for a window, a tap over the
// application that owns it (its bundle, helper bundles and child
// processes); for a whole screen, a tap over everything audible except a
// list of applications. That list is the same idea -- MAC_VOICE_APP_BLOCKLIST
// below, plus this app's own bundle -- and the PCM either tap produces takes
// the identical route to the renderer.
//
// Everything here degrades quietly: if the native module is missing, the OS
// is too old, or activation fails, we report failure and the caller decides
// what to do. For *either* mode that means sharing video with no audio at
// all -- it must never widen to Chromium's `"loopback"`, which is the whole
// system mix including the voice call. See window.ts's respondToDisplayMedia
// and the `--allow-system-audio-mix` escape hatch that fallback now lives
// behind.
import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";

import { BrowserWindow, app, ipcMain, shell } from "electron";

import { rotateDiagnosticLog } from "./diagnosticLog";

export const APP_AUDIO_CHUNK = "appAudio:chunk";
export const APP_AUDIO_STATE = "appAudio:state";

/**
 * Voice/chat apps whose audio must never enter a whole-screen share's system
 * mix.
 *
 * The machine sharing its screen is, in the overwhelming common case, also
 * on the call being blocked here: missing one of these rebroadcasts a
 * private conversation back to the people on it, including their own voice
 * returning delayed. That failure mode -- leaking, silently -- is strictly
 * worse than the app simply being silent in the mix (a viewer says "I can't
 * hear it" and the log says why). That asymmetry is why this is a fixed
 * default with no UI: a setting nobody finds is a setting that is off when
 * it matters, and getting this list wrong is a privacy incident, not an
 * inconvenience.
 *
 * Matched case-insensitively against the lowercase exe basename, never a
 * PID: the offending process (someone starting a Discord call mid-share, say)
 * may not exist yet when the share begins, so there is no PID to exclude at
 * that point -- only a name to watch for on every rescan.
 *
 * Deliberately does NOT include Voicemeeter or any other virtual-audio-cable
 * software; that was an explicit decision, not an oversight, and is not
 * revisited here.
 */
export const VOICE_APP_BLOCKLIST = [
  "discord.exe",
  "discordptb.exe",
  "discordcanary.exe",
  "discorddevelopment.exe",
  "vesktop.exe",
  "armcord.exe",
  "slack.exe",
  "teams.exe",
  "ms-teams.exe",
  "zoom.exe",
  "cpthost.exe",
];

/**
 * The same list for macOS, as bundle identifiers.
 *
 * An entry covers the application and its helper bundles
 * ("com.hnc.Discord" also matches "com.hnc.Discord.helper"), which matters
 * because Electron- and Chromium-based apps play their audio from a helper.
 * Lowercase: mac-app-audio lowercases what CoreAudio reports before
 * comparing.
 */
export const MAC_VOICE_APP_BLOCKLIST = [
  "com.hnc.discord",
  "com.hnc.discordptb",
  "com.hnc.discordcanary",
  "com.hnc.discorddevelopment",
  "dev.vencord.vesktop",
  "com.tinyspeck.slackmacgap",
  "com.microsoft.teams",
  "com.microsoft.teams2",
  "us.zoom.xos",
];

const IS_MAC = process.platform === "darwin";

/** The blocklist that applies on this platform. */
const VOICE_APPS = IS_MAC ? MAC_VOICE_APP_BLOCKLIST : VOICE_APP_BLOCKLIST;

/**
 * Whether a process, as named by the native module's listAudioProcesses()
 * (exe basename on Windows, bundle id on macOS), is on the blocklist. The
 * native side makes the real decision; this mirrors its rule so the log can
 * say which audible apps were kept out.
 */
function isBlocklisted(name: string): boolean {
  const lower = name.toLowerCase();
  if (!IS_MAC) return VOICE_APPS.includes(lower);
  return VOICE_APPS.some((id) => lower === id || lower.startsWith(`${id}.`));
}

// A packaged Electron app on Windows has no console attached, so anything we
// print is lost. Diagnostics go to a file the user can actually find.
//
// On macOS the file is opt-in (--diagnostic-log): released builds there write
// nothing to disk, and every caller below already treats a null path as "no
// file". Where it is on, rotation keeps it to about 10 MiB in total
// (diagnosticLog.ts). Lines still go to stdout either way.
let logPath: string | null = null;
let fileLogEnabled: boolean | null = null;

export function appAudioLogPath() {
  if (logPath) return logPath;
  fileLogEnabled ??= !IS_MAC || app.commandLine.hasSwitch("diagnostic-log");
  if (!fileLogEnabled) return null;
  try {
    const dir = join(app.getPath("userData"), "logs");
    mkdirSync(dir, { recursive: true });
    logPath = join(dir, "app-audio.log");
  } catch {
    logPath = null;
  }
  return logPath;
}

// Buffered, async-flushed logging (plan PR A5 item 1).
//
// This used to be a statSync + appendFileSync pair on every single log()
// call, synchronously, on the main thread -- at up to 60fps once the C4
// per-frame health summary (screenCapture.ts's onFrame) started calling this,
// that is two blocking syscalls per frame competing with everything else the
// main thread does (IPC, window events, the display-media handler). Lines are
// now buffered in memory and flushed with async fs.appendFile, either every
// LOG_FLUSH_INTERVAL_MS or once LOG_FLUSH_BYTES of pending text piles up,
// whichever comes first -- so a burst still reaches disk promptly instead of
// waiting out the full interval.
//
// The obvious risk with buffering is losing the tail on quit, or corrupting
// the file by letting two writes race each other. Both are handled below:
// see {@link logFlushChain}'s doc comment for the anti-interleaving story and
// {@link flushAppAudioLogSync}'s for what runs on `before-quit`.
const LOG_FLUSH_INTERVAL_MS = 250;
const LOG_FLUSH_BYTES = 64 * 1024;
// Keep bounded history through serialized rotation: current 2MiB plus four archives.

let logBuffer: string[] = [];
let logBufferBytes = 0;
let logFlushTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Every async flush chains onto this instead of firing its own fs.appendFile
 * call directly. Two independent appendFile calls to the same path can
 * interleave their writes (each is its own open/append/close under the
 * hood), which would corrupt or reorder lines if a size-triggered flush ever
 * raced a timer-triggered one; chaining onto a single promise makes that
 * structurally impossible; there is only ever one appendFile in flight for
 * this file at a time; the next one always waits for the previous one to
 * settle first. `.catch(() => {})` on the chain itself, not on each link,
 * so one failed write cannot poison every flush after it.
 */
let logFlushChain: Promise<void> = Promise.resolve();
// Retain every queued batch until it settles. Quit can occur before the chain
// starts any of them; retaining only the latest batch would lose earlier ones.
// An already-started append may also land after the synchronous quit flush,
// producing duplicate diagnostic lines rather than losing the tail.
const pendingLogBatches = new Map<number, string>();
let logFlushSeq = 0;

export function log(...parts: unknown[]) {
  const line =
    new Date().toISOString() +
    " " +
    parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  console.log("[appAudio]", line);
  const file = appAudioLogPath();
  if (!file) return;

  logBuffer.push(line);
  // +1 for the "\n" flushLogBuffer joins in; counted here rather than after
  // the join so this stays O(1) per call instead of re-measuring the whole
  // buffer on every line.
  logBufferBytes += Buffer.byteLength(line, "utf8") + 1;
  if (logBufferBytes >= LOG_FLUSH_BYTES) {
    flushLogBuffer();
    return;
  }
  if (!logFlushTimer) {
    logFlushTimer = setTimeout(() => {
      logFlushTimer = null;
      flushLogBuffer();
    }, LOG_FLUSH_INTERVAL_MS);
    // Must never be the reason the process stays alive -- a quit with
    // nothing else pending should not wait around for a log flush timer.
    // `before-quit`'s sync flush (see flushAppAudioLogSync) is what actually
    // guarantees delivery, not this timer surviving to fire.
    logFlushTimer.unref?.();
  }
}

function flushLogBuffer() {
  if (logFlushTimer) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  if (logBuffer.length === 0) return;
  const file = appAudioLogPath();
  const data = logBuffer.join("\n") + "\n";
  logBuffer = [];
  logBufferBytes = 0;
  if (!file) return;

  const seq = ++logFlushSeq;
  pendingLogBatches.set(seq, data);
  logFlushChain = logFlushChain
    .then(() => {
      if (!pendingLogBatches.has(seq)) return; // already written at quit
      // Rotation belongs on the same chain as appends; otherwise a pending
      // write could race a rename and split one session across wrong files.
      try {
        rotateDiagnosticLog(file, Buffer.byteLength(data));
      } catch {
        /* preserve existing data on rotation failure */
      }
      return appendFile(file, data, "utf8");
    })
    .catch(() => {
      /* logging must never break screen sharing */
    })
    .finally(() => {
      pendingLogBatches.delete(seq);
    });
}

/**
 * Last-chance synchronous flush for `before-quit` (plan PR A5 item 1).
 *
 * Buffering plus async fs.appendFile means a line can sit unwritten for up
 * to LOG_FLUSH_INTERVAL_MS, or an already-started appendFile can still be
 * in flight, at the exact moment the process quits. `before-quit` has no
 * mechanism to await anything -- see window.ts's handler, which is
 * fire-and-forget for the native capture stop calls for the same reason --
 * and nothing here can assume the event loop survives long enough to let a
 * pending fs.appendFile finish once quit actually proceeds. So this bypasses
 * the buffer and the async chain entirely: it re-sends whatever write was in
 * flight or queued (an active write can produce duplicate diagnostic lines)
 * and then appendFileSync's
 * whatever is still sitting in the buffer, synchronously, on the main
 * thread -- exactly what every line paid before this change, just once at
 * quit instead of once per line.
 *
 * Called from window.ts's `before-quit` handler, deliberately last in that
 * handler's body, so it also catches whatever that handler itself logged
 * (e.g. "quit: native capture stop requested") on its way out.
 */
export function flushAppAudioLogSync() {
  if (logFlushTimer) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  const file = appAudioLogPath();
  if (!file) {
    logBuffer = [];
    logBufferBytes = 0;
    pendingLogBatches.clear();
    return;
  }
  try {
    for (const data of pendingLogBatches.values())
      appendFileSync(file, data, "utf8");
  } catch {
    /* logging must never break screen sharing, not even at quit */
  } finally {
    pendingLogBatches.clear();
  }
  if (logBuffer.length === 0) return;
  const data = logBuffer.join("\n") + "\n";
  logBuffer = [];
  logBufferBytes = 0;
  try {
    appendFileSync(file, data, "utf8");
  } catch {
    /* logging must never break screen sharing, not even at quit */
  }
}

/**
 * Caps how often a chattering, page-controlled log source can write to
 * app-audio.log (plan PR A5 item 2) -- the injected patch's forwarded
 * console (`screenCapture:pageLog`) and the raw `console-message` event in
 * window.ts both read from a remote page we do not control, so a page bug
 * that logs in a tight loop must not get to flood the bounded log history (see
 * diagnosticLog.ts) with nothing else ever making it in edgewise.
 *
 * A plain drop would fix the flood but hide it -- the log would just go
 * quiet with no sign anything was suppressed. Instead this returns whether
 * THIS call may log, and counts every call it refuses; the moment the
 * one-second window rolls over, one marker line reports how many were
 * suppressed since the last one got through, so a flood is visible in the
 * log instead of an unexplained gap.
 *
 * A fixed one-second bucket, not a sliding window -- simpler, and "roughly
 * 50/s" is all a diagnostic-log cap needs to be; nothing here bills by it.
 */
export function createLogRateLimiter(label: string, maxPerSecond: number) {
  let windowStartMs = Date.now();
  let countThisWindow = 0;
  let suppressedThisWindow = 0;
  return (): boolean => {
    const now = Date.now();
    if (now - windowStartMs >= 1000) {
      if (suppressedThisWindow > 0) {
        log(
          `${label}: suppressed ${suppressedThisWindow} line(s) over the ${maxPerSecond}/s cap`,
        );
      }
      windowStartMs = now;
      countThisWindow = 0;
      suppressedThisWindow = 0;
    }
    if (countThisWindow >= maxPerSecond) {
      suppressedThisWindow++;
      return false;
    }
    countThisWindow++;
    return true;
  };
}

type NativeModule = typeof import("win-app-audio");
// Derived from NativeModule rather than imported directly: the module is
// declared with `export =`, and going through the same type alias already
// used for `native` below sidesteps any doubt about named type exports
// alongside `export =` resolving the way we expect.
type AudioProcess = ReturnType<NativeModule["listAudioProcesses"]>[number];
type MixReport = ReturnType<NativeModule["startSystemExcluding"]>;
type MixState = ReturnType<NativeModule["mixState"]>;

let native: NativeModule | null = null;
let nativeLoadError: string | null = null;

function loadNative(): NativeModule | null {
  if (native || nativeLoadError) return native;
  if (process.platform !== "win32" && !IS_MAC) {
    nativeLoadError = "unsupported platform";
    return null;
  }
  try {
    // mac-app-audio exposes the same surface. The one gap is windowState(),
    // which it answers with null ("cannot tell").
    native = (
      IS_MAC
        ? // eslint-disable-next-line @typescript-eslint/no-var-requires
          require("mac-app-audio")
        : // eslint-disable-next-line @typescript-eslint/no-var-requires
          require("win-app-audio")
    ) as NativeModule;
  } catch (err) {
    nativeLoadError = String((err as Error)?.message ?? err);
    log("native module unavailable:", nativeLoadError);
  }
  return native;
}

/**
 * Cached answer from the native isSupported() probe (item 6). Each call does
 * a full RoInitialize plus a factory activation, and buildState() calls this
 * on every appAudio:getState round-trip and every broadcastState(), so an
 * uncached call turns "just report state" into "reprobe the OS" on a hot
 * path -- mirrors screenCapture.ts's identical cache; see its comment for
 * why re-probing is pointless (hardware/OS support cannot change
 * mid-process). Null means "not probed yet", not "unsupported".
 */
let cachedSupported: boolean | null = null;

function isAppAudioSupported(): boolean {
  if (cachedSupported !== null) return cachedSupported;
  const mod = loadNative();
  // Not cached: same reasoning as screenCapture.ts -- `!mod` is already a
  // cheap check on its own.
  if (!mod) return false;
  try {
    cachedSupported = mod.isSupported();
  } catch {
    cachedSupported = false;
  }
  return cachedSupported;
}

/** One process's audio, formatted for a log line. */
function describeProcess(p: AudioProcess): string {
  return p.name ? `${p.name}(${p.pid})` : `pid:${p.pid}`;
}

/** Capture state for the session currently being shared, if any. */
let active: {
  sourceId: string;
  mode: "include" | "system";
  /** 0 in system mode: there is no single owning process. */
  pid: number;
  /**
   * When *this attempt* began. Reset on every watchdog restart -- used only
   * for the system path's healthy-session failure-count reset, mirroring
   * screenCapture.ts's HEALTHY_SESSION_MS.
   */
  attemptStartedAt: number;
  /**
   * Identity of the request that started this session -- mirrors
   * screenCapture.ts's `active.sessionId` (A3 item 4). Preserved, not
   * reassigned, across an in-place watchdog restart (`handleSystemStall`),
   * since that is still the same logical session.
   */
  sessionId: number;
} | null = null;

/**
 * System-mix bookkeeping that spans the whole share, i.e. survives the
 * watchdog's in-place restarts -- unlike `active`, which is replaced on every
 * (re)start. Created when a system capture first begins, cleared by stop().
 */
let systemSession: {
  startedAt: number;
  bytes: number;
  restarts: number;
} | null = null;

/**
 * Include-mode bookkeeping, symmetric with `systemSession` above but for the
 * single-process path. Include capture never restarts in place (no watchdog
 * for it), so this is simply created alongside `active` and read back in
 * stop() -- it exists so a window share's audio has *some* telemetry at all;
 * before this, only system-mix shares emitted a byte rate to compare against.
 */
let includeSession: {
  startedAt: number;
  bytes: number;
} | null = null;

/** Last known count of processes actually contributing to the mix. */
let systemSources = 0;
/** Names blocked by the blocklist so far this session (deduped), for buildState(). */
let systemBlockedNames: string[] = [];
/** Live-client pids as of the last watchdog tick, for attached/dropped diffing. */
let knownClientPids: Set<number> = new Set();
/** Pids we've already logged a "refused" line for, until they stop trying. */
let refusedPidsLogged: Set<number> = new Set();

/**
 * The mixer emits a chunk on a fixed ~10ms cadence, even with zero live
 * clients (a silence heartbeat, verified on this machine) -- so no chunks at
 * all, for anything meaningfully longer than that cadence, is an unambiguous
 * death signal, never a legitimately silent machine. Generous relative to
 * 10ms to absorb scheduler jitter under load. The same holds on macOS, where
 * chunks follow the audio device's own IO cycle, which runs whether or not
 * anything is playing.
 */
const SYSTEM_STALL_MS = 1500;
/**
 * How often the watchdog checks for a stall and diffs mixer membership.
 * Matches the native mixer's own rescan cadence, so a membership check never
 * fires between two rescans for no reason.
 */
const SYSTEM_WATCHDOG_POLL_MS = 2000;
/**
 * A session that has been delivering chunks this long is working, whatever
 * happened before it, so it clears the failure count. Mirrors
 * screenCapture.ts's HEALTHY_SESSION_MS.
 */
const SYSTEM_HEALTHY_MS = 10_000;
/**
 * Consecutive stall-and-restart cycles before we give up on mixed capture for
 * the rest of this share. One higher than screenCapture.ts's
 * MAX_NATIVE_FAILURES (2): there, giving up falls back to a *slower* capture
 * path and the share survives untouched. Here, giving up means the share goes
 * back to silence -- never to Chromium's raw loopback, see the file header --
 * so we should be slower to accept that outcome. Scoped to the system path
 * only: a broken mixer says nothing about single-process (include) capture.
 */
const MAX_SYSTEM_FAILURES = 3;

let consecutiveSystemFailures = 0;
let lastSystemChunkAt = 0;
let systemWatchdogTimer: ReturnType<typeof setInterval> | null = null;

/**
 * desktopCapturer window ids look like `window:<hwnd>:<n>`, where the middle
 * field is the native window handle. Screens use `screen:<id>:<n>` and have no
 * owning process, so they always fall back to the system mix.
 */
export function windowHandleFromSourceId(sourceId: string): string | null {
  const parts = sourceId.split(":");
  if (parts[0] !== "window" || parts.length < 2) return null;
  return parts[1] || null;
}

/**
 * The process owning a desktopCapturer window source, or 0 when it has none
 * (a screen source) or the native module is unavailable.
 */
export function pidForSourceId(sourceId: string): number {
  const mod = loadNative();
  const handle = windowHandleFromSourceId(sourceId);
  if (!mod || !handle) return 0;
  try {
    return mod.pidFromWindowHandle(handle);
  } catch {
    return 0;
  }
}

/**
 * Whether a window source still names a window we could capture. Windows
 * Graphics Capture refuses minimised windows, so re-acquiring a share has to
 * wait for the user to restore the application. Null means "cannot tell".
 */
export function windowStateForSourceId(
  sourceId: string,
): { exists: boolean; visible: boolean; iconic: boolean } | null {
  const mod = loadNative();
  const handle = windowHandleFromSourceId(sourceId);
  if (!mod || !handle) return null;
  try {
    return mod.windowState(handle);
  } catch {
    return null;
  }
}

type CapturePlan = { mode: "include"; pid: number } | { mode: "system" };

/**
 * Whether an earlier stop()'s native join is still running past
 * {@link NATIVE_STOP_TIMEOUT_MS} -- mirrors screenCapture.ts's identical
 * flag; see that file's doc comment on `nativeBusy` and `stopNative()` for
 * the full reasoning (the two modules share the same native stop() contract
 * and the same timeout-vs-join race). While true, native start() /
 * startSystemExcluding() would throw "previous capture still shutting
 * down", so beginCapture() checks this instead of finding out the hard way.
 * A stuck `true` here would disable both capture modes for the rest of the
 * process's life (item 4), so every path that sets it has a matching path
 * that clears it below.
 */
let nativeBusy = false;

/** Mirrors screenCapture.ts's identical constant. */
const NATIVE_STOP_TIMEOUT_MS = 3000;

/**
 * Stops whatever native capture is running, without touching our own
 * bookkeeping. Used both by the public stop() and by beginCapture itself
 * before starting anew (a plain restart, or switching modes).
 *
 * Returns a promise that resolves once it is safe to call mod.start() /
 * mod.startSystemExcluding() again -- either because the native join
 * actually finished, or because NATIVE_STOP_TIMEOUT_MS elapsed first, in
 * which case {@link nativeBusy} is set. See screenCapture.ts's stopNative()
 * for the full reasoning on the race, the explicit `clearTimeout` (without
 * it a fast join would still leave a stray timer to wrongly flip nativeBusy
 * back on minutes later), and why this can never reject.
 */
function stopNative(): Promise<void> {
  const mod = loadNative();
  if (!mod) return Promise.resolve();

  const settle = Promise.resolve(mod.stop())
    .catch(() => {
      /* already stopped, or the native side reported an error tearing down
         -- either way the thread has been reaped by the time this runs. */
    })
    .then(() => {
      nativeBusy = false;
    });

  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      log(`native stop still pending after ${NATIVE_STOP_TIMEOUT_MS}ms`);
      nativeBusy = true;
      resolve();
    }, NATIVE_STOP_TIMEOUT_MS);
    void settle.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Begin capture in one of two modes:
 *   include - only the shared application's process tree (window shares)
 *   system  - every audible process except VOICE_APP_BLOCKLIST and our own
 *             tree, mixed together (whole-screen shares)
 *
 * Generalised over both so the stop()/try-catch/active/broadcastState()
 * bookkeeping lives in exactly one place. The include path's behaviour and
 * log wording are unchanged from before this generalisation, so old logs
 * still grep.
 * @param sessionId Stamped onto `active` -- see its doc comment. Callers
 *   restarting the *same* session in place (handleSystemStall) pass the
 *   existing id back; a genuinely new share passes a fresh one.
 */
async function beginCapture(
  plan: CapturePlan,
  sourceId: string,
  sessionId: number,
): Promise<boolean> {
  const mod = loadNative();
  if (!mod) return false;

  // A previous stop() (this share's own pre-start stop in startForSource, a
  // watchdog restart, ...) may still be joining a thread on the libuv
  // threadpool -- see nativeBusy's doc comment above stopNative(). This is
  // the ONE place that matters for that check: stop()'s own `if (!active)`
  // fast path means a second stop() call after the first already cleared
  // `active` never re-invokes stopNative() at all, so nativeBusy set by an
  // earlier stopNative() call would otherwise never be consulted before the
  // native start()/startSystemExcluding() below throws "previous capture
  // still shutting down" the hard way.
  if (nativeBusy) {
    log("capture not started: previous native stop still in flight");
    return false;
  }

  // Unconditionally, not `if (active)`. Native stop() is a no-op when nothing
  // is capturing, so this is free in the common case -- and `active` is not a
  // trustworthy proxy for "native is idle": stopNative() swallows a failing
  // mod.stop(), so a capture can survive an exported stop() that already
  // cleared `active`. Skipping the call there would leave the addon running,
  // every later start throwing "capture already running", and screen-share
  // audio dead for the rest of the session. Awaited (item 4): the native
  // start calls below must never run while the native side still considers
  // itself mid-teardown.
  await stopNative();

  // stopNative() above may itself be the call that just timed out --
  // nativeBusy can only be known for certain once it returns, so it's
  // checked again here rather than trusting the pre-check alone.
  if (nativeBusy) {
    log("capture not started: native stop did not finish in time");
    return false;
  }

  if (plan.mode === "include") {
    try {
      mod.start(plan.pid, true, (chunk: Buffer) => {
        if (includeSession) includeSession.bytes += chunk.length;
        const win = BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) return;
        win.webContents.send(APP_AUDIO_CHUNK, chunk);
      });
    } catch (err) {
      log(
        `capture failed to start (include ${plan.pid}):`,
        String(err),
        "lastError:",
        mod.lastError(),
      );
      return false;
    }

    active = {
      sourceId,
      mode: "include",
      pid: plan.pid,
      attemptStartedAt: Date.now(),
      sessionId,
    };
    includeSession = { startedAt: Date.now(), bytes: 0 };
    log(`capturing include pid ${plan.pid} for ${sourceId}`);
    broadcastState();
    return true;
  }

  // system mode
  let report: MixReport;
  try {
    report = mod.startSystemExcluding(VOICE_APPS, onSystemChunk);
  } catch (err) {
    log(
      "capture failed to start (system mix):",
      String(err),
      "lastError:",
      mod.lastError(),
    );
    return false;
  }

  active = {
    sourceId,
    mode: "system",
    pid: 0,
    attemptStartedAt: Date.now(),
    sessionId,
  };
  // Only a genuinely new share (systemSession still null, because stop()
  // cleared it) resets the failure budget and the running totals -- an
  // in-place watchdog restart must preserve both, or the receipt in stop()
  // would only ever describe the last attempt.
  if (!systemSession) {
    systemSession = { startedAt: Date.now(), bytes: 0, restarts: 0 };
    consecutiveSystemFailures = 0;
  }
  systemSources = report.started.length;
  for (const p of report.blocked) {
    if (p.reason !== "blocklist") continue;
    const label = p.name || `pid:${p.pid}`;
    if (!systemBlockedNames.includes(label)) systemBlockedNames.push(label);
  }
  knownClientPids = new Set(report.started.map((p) => p.pid));
  refusedPidsLogged.clear();
  logMixReport(report);
  startSystemWatchdog();
  broadcastState();
  return true;
}

function logMixReport(report: MixReport) {
  log("enumerated:", report.enumerated.map(describeProcess));
  log(
    "blocked:",
    report.blocked.map((p) => `${describeProcess(p)} [${p.reason}]`),
  );
  log("started:", report.started.map(describeProcess));
  log(`capturing ${report.started.length} of ${report.enumerated.length}`);
  if (report.failed.length > 0) {
    log(
      "failed:",
      report.failed.map((p) => `${describeProcess(p)}: ${p.error}`),
    );
  }
}

function onSystemChunk(chunk: Buffer) {
  if (!active || active.mode !== "system") return;
  lastSystemChunkAt = Date.now();
  if (systemSession) systemSession.bytes += chunk.length;

  // A session that has been healthy for a while clears whatever failed
  // before it, so one transient hiccup can't spend down the whole budget.
  if (
    consecutiveSystemFailures > 0 &&
    Date.now() - active.attemptStartedAt > SYSTEM_HEALTHY_MS
  ) {
    log("system mix: healthy again, clearing failure count");
    consecutiveSystemFailures = 0;
  }

  const win = BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed()) return;
  win.webContents.send(APP_AUDIO_CHUNK, chunk);
}

function startSystemWatchdog() {
  stopSystemWatchdog();
  lastSystemChunkAt = Date.now();
  systemWatchdogTimer = setInterval(() => {
    try {
      tickSystemWatchdog();
    } catch (err) {
      // A watchdog is only useful if it cannot itself crash the process.
      log("system mix watchdog: unexpected error, ignoring:", String(err));
    }
  }, SYSTEM_WATCHDOG_POLL_MS);
}

function stopSystemWatchdog() {
  if (systemWatchdogTimer) clearInterval(systemWatchdogTimer);
  systemWatchdogTimer = null;
}

function tickSystemWatchdog() {
  if (!active || active.mode !== "system") return;

  if (Date.now() - lastSystemChunkAt > SYSTEM_STALL_MS) {
    // handleSystemStall is async (it awaits beginCapture -- item 4), but
    // this is a sync setInterval tick wrapped in startSystemWatchdog's own
    // try/catch, which only catches synchronous throws. Fire it and attach
    // our own catch so a rejection here can't become an unhandled one; the
    // rest of this file's promises are designed to never reject, but this
    // one guards the boundary anyway since handleSystemStall's failure
    // paths are more involved than a single stopNative() call.
    void handleSystemStall().catch((err) => {
      log("system mix watchdog: stall handler failed, ignoring:", String(err));
    });
    return;
  }

  checkSystemMembership();
}

/**
 * A stall first gets one in-place stop() + startSystemExcluding() restart:
 * chunks are just IPC into a live AudioWorklet, so there is no track to
 * renegotiate and no share-recovery budget to spend. Only if the restart
 * also stalls -- or fails to start at all -- do we give up.
 */
async function handleSystemStall() {
  if (!active || active.mode !== "system") return;
  const sourceId = active.sourceId;
  const sessionId = active.sessionId;
  consecutiveSystemFailures++;
  log(
    `system mix stalled: no chunks for over ${SYSTEM_STALL_MS}ms (failure ${consecutiveSystemFailures}/${MAX_SYSTEM_FAILURES})`,
  );

  if (consecutiveSystemFailures > MAX_SYSTEM_FAILURES) {
    log(
      "system mix: giving up after repeated stalls - sharing continues with no audio rather than falling back to the raw system mix",
    );
    await stop();
    return;
  }

  log("system mix: attempting an in-place restart");
  if (systemSession) systemSession.restarts++;
  const restarted = await beginCapture({ mode: "system" }, sourceId, sessionId);
  if (!restarted) {
    log("system mix: restart failed to start at all, giving up");
    await stop();
  }
}

/**
 * Diff mixState().clients against what we saw last tick (attached/dropped),
 * and separately diff listAudioProcesses() against the blocklist to catch
 * apps that are audible right now but never made it into the mix (refused) --
 * mixState() only reports what IS mixed, not what was turned away.
 */
function checkSystemMembership() {
  if (!active || active.mode !== "system") return;
  const mod = loadNative();
  if (!mod) return;

  let state: MixState;
  try {
    state = mod.mixState();
  } catch (err) {
    log("system mix: mixState() failed, skipping this tick:", String(err));
    return;
  }

  const currentPids = new Set(state.clients.map((c) => c.pid));
  for (const client of state.clients) {
    if (!knownClientPids.has(client.pid)) {
      log(`attached ${describeProcess(client)}`);
    }
  }
  for (const pid of knownClientPids) {
    if (!currentPids.has(pid)) {
      log(`dropped pid:${pid}`);
    }
  }
  knownClientPids = currentPids;
  systemSources = state.clients.length;

  let audible: AudioProcess[];
  try {
    audible = mod.listAudioProcesses();
  } catch (err) {
    log(
      "system mix: listAudioProcesses() failed, skipping refusal check:",
      String(err),
    );
    return;
  }

  const stillAudible = new Set<number>();
  for (const proc of audible) {
    stillAudible.add(proc.pid);
    if (!isBlocklisted(proc.name)) continue;
    if (currentPids.has(proc.pid)) continue;
    if (refusedPidsLogged.has(proc.pid)) continue;
    refusedPidsLogged.add(proc.pid);
    log(`refused ${describeProcess(proc)} [blocklist]`);
    const label = proc.name || `pid:${proc.pid}`;
    if (!systemBlockedNames.includes(label)) systemBlockedNames.push(label);
  }
  // A pid that's no longer even audible gets a fresh "refused" line if it
  // comes back later, instead of being rate-limited forever.
  for (const pid of refusedPidsLogged) {
    if (!stillAudible.has(pid)) refusedPidsLogged.delete(pid);
  }
}

/**
 * Try to start per-application capture for a desktopCapturer source.
 * Returns true only when audio is actually flowing from that process.
 * @param sessionId Identity of the request starting this session -- see
 *   `active`'s doc comment and screenCapture.ts's identical parameter for
 *   why (A3 item 4).
 */
export async function startForSource(
  sourceId: string,
  sessionId: number,
): Promise<boolean> {
  const mod = loadNative();
  if (!mod) {
    log("no per-app capture: native module not loaded:", nativeLoadError);
    return false;
  }
  if (!isAppAudioSupported()) {
    log("no per-app capture: OS reports process loopback unsupported");
    return false;
  }

  // Clear whatever was running before this attempt -- a no-op if a still
  // newer session has already taken over, mirroring screenCapture.ts's
  // identical pre-start guard. Awaited (item 4): beginCapture()'s own
  // nativeBusy check right below relies on this having already kicked off
  // (and possibly finished) the native reap for whatever this call is
  // superseding.
  await stop(sessionId);

  const handle = windowHandleFromSourceId(sourceId);

  // Whole-screen share: there is no single app to capture, so mix every
  // audible process except the blocklist and our own tree instead of the
  // system-minus-self capture this used to be (see the file header).
  if (!handle) {
    log(
      "whole-screen share: mixing every audible process except the blocklist",
    );
    return await beginCapture({ mode: "system" }, sourceId, sessionId);
  }

  // A window share must never be widened to the system mix: that is how the
  // voice call, and every other app, ended up inside people's window shares.
  // If we cannot capture just this application, the caller shares video only.
  const pid = mod.pidFromWindowHandle(handle);
  if (!pid) {
    log(
      "window share: no process behind window",
      handle,
      "- no audio for this share",
    );
    return false;
  }

  // Include the process *tree*: browsers and Electron apps render audio from
  // a child process, so targeting the visible window's pid alone is silent.
  if (!(await beginCapture({ mode: "include", pid }, sourceId, sessionId))) {
    log(
      `window share: include capture failed for pid ${pid} - no audio for this share`,
    );
    return false;
  }

  return true;
}

/**
 * Ends whatever per-app/system-mix audio capture is running, if any.
 * @param sessionId When given, this call only takes effect against the
 *   session it names (or an older one) -- see `active`'s doc comment.
 *   Omitted by callers that mean "stop whatever is active right now,
 *   unconditionally" (the page's own `appAudio:stop`). Mirrors
 *   screenCapture.ts's `stop()` (A3 item 4).
 * @returns A promise resolving once the native reap has settled (or
 *   NATIVE_STOP_TIMEOUT_MS has elapsed -- see stopNative()). Same ordering
 *   choice as screenCapture.ts's stop(): every JS-visible bookkeeping step
 *   below (`active`, the session receipts, `broadcastState()`) runs
 *   synchronously before this function returns, so the renderer is never
 *   told a stale "still active" story while a join finishes in the
 *   background -- only the native reap itself is async. Sync-context callers
 *   in this file (the ipcMain handler) fire this with `void`; startForSource
 *   and handleSystemStall, which need to know when it's safe to start again,
 *   await it.
 */
export function stop(sessionId?: number): Promise<void> {
  if (sessionId !== undefined && active && sessionId < active.sessionId) {
    log(`stop ignored: stale session ${sessionId}`);
    return Promise.resolve();
  }
  stopSystemWatchdog();
  if (!active) return Promise.resolve();
  const nativeStopPromise = stopNative();

  if (active.mode === "system" && systemSession) {
    const durationS = ((Date.now() - systemSession.startedAt) / 1000).toFixed(
      1,
    );
    log(
      `system mix receipt for ${active.sourceId}: ${durationS}s, ${systemSession.bytes} bytes, ${systemSources} source(s), ${systemSession.restarts} restart(s)`,
    );
  }
  // Symmetric with the system-mix receipt above -- gives window shares the
  // same byte-rate telemetry system-mix shares already had, so a silent or
  // choppy window share can be checked against system mode's known-good
  // ~192,000 B/s instead of having no audio telemetry at all.
  if (active.mode === "include" && includeSession) {
    const durationS = ((Date.now() - includeSession.startedAt) / 1000).toFixed(
      1,
    );
    log(
      `include receipt for ${active.sourceId}: ${durationS}s, ${includeSession.bytes} bytes`,
    );
  }
  // The include wording is preserved verbatim from before this module grew a
  // second mode, so old logs and any habit of grepping for it still work.
  // System mode gets its own phrasing rather than reusing it: there is no one
  // pid behind a system mix, and "stopped capturing system pid 0" reads like
  // a bug report about pid 0 rather than a normal end-of-share line.
  if (active.mode === "system") {
    log(`stopped capturing the system mix for ${active.sourceId}`);
  } else {
    log(`stopped capturing ${active.mode} pid ${active.pid}`);
  }

  active = null;
  systemSession = null;
  includeSession = null;
  systemSources = 0;
  systemBlockedNames = [];
  knownClientPids = new Set();
  refusedPidsLogged = new Set();
  broadcastState();
  return nativeStopPromise;
}

function broadcastState() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(APP_AUDIO_STATE, buildState());
    }
  }
}

function buildState() {
  const mod = loadNative();
  return {
    active: active !== null,
    pid: active?.pid ?? 0,
    // "include" = just the shared app, "system" = every audible process
    // except the blocklist and our own tree, mixed together.
    mode: active?.mode ?? null,
    supported: isAppAudioSupported(),
    sampleRate: mod?.sampleRate ?? 48000,
    channels: mod?.channels ?? 2,
    // Diagnostics only -- the injected page patch reads just `active` and
    // `sampleRate` (see appAudioPatch.ts), nothing here is load-bearing.
    sources: active?.mode === "system" ? systemSources : active ? 1 : 0,
    blocked: active?.mode === "system" ? systemBlockedNames.slice() : [],
    // Diagnostic only -- see active's doc comment (item 4).
    sessionId: active?.sessionId ?? 0,
  };
}

export function initAppAudio() {
  const mod = loadNative();
  log("--- session start ---");
  log("app version:", app.getVersion());
  log("platform:", process.platform, "os release:", release());
  log(
    "native module loaded:",
    Boolean(mod),
    nativeLoadError ? `(${nativeLoadError})` : "",
  );
  log("per-process capture supported:", isAppAudioSupported());
  log("voice-app blocklist:", VOICE_APPS);
  // Skipped on macOS: nothing there should touch CoreAudio's process list
  // before the user has actually started a share.
  if (mod && !IS_MAC) {
    try {
      log("audible processes at startup:", mod.listAudioProcesses());
    } catch (err) {
      log("could not enumerate audible processes at startup:", String(err));
    }
  }
  log(
    "log file:",
    appAudioLogPath() ??
      (IS_MAC ? "(off; start with --diagnostic-log)" : "(unavailable)"),
  );

  ipcMain.handle("appAudio:getLogPath", () => appAudioLogPath());
  ipcMain.on("appAudio:openLogs", () => {
    const file = appAudioLogPath();
    if (file) shell.showItemInFolder(file);
  });

  // The renderer asks for this right after getDisplayMedia resolves, so it can
  // decide whether to swap in our track. Answering from the main process avoids
  // any race with the IPC notification.
  ipcMain.handle("appAudio:getState", () => buildState());
  // Sync ipcMain handler -- same "fire and let stop() settle its own
  // bookkeeping synchronously" reasoning as screenCapture.ts's identical
  // handler.
  ipcMain.on("appAudio:stop", () => void stop());
}
