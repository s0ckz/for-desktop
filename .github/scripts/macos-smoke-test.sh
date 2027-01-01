#!/usr/bin/env bash
# Checks the macOS apps `electron-forge make --arch=arm64,x64` left under out/:
# signature, architecture, that each one really starts, and that the native
# audio addon loaded in it. Shared by the PR build (multiplatform_build.yml)
# and the release build (win-app-audio.yml) so the two cannot drift.
#
# Packaging succeeding says nothing about whether the result starts. On Apple
# Silicon a binary whose signature does not verify is killed by the kernel at
# exec, before any of our code runs, and the build that produced it is green
# all the way through.
#
# "Started" means the main process reached `ready`: the marker is a line
# initAppAudio() logs from that handler. Merely staying alive is not enough
# for the x64 build -- under Rosetta the process spends its first launch being
# translated and survives for a long time without having run a line of ours.
#
# The same output says whether mac-app-audio loaded, which is the only check
# that its one universal binary really carries both architectures and made it
# into the package. Nothing here opens an audio tap: that needs a permission
# prompt answered by a person.
set -euo pipefail

for ARCH in arm64 x64; do
  APP="out/Stoat-darwin-$ARCH/Stoat.app"
  BIN="$APP/Contents/MacOS/stoat-desktop"
  LOG="$RUNNER_TEMP/stoat-$ARCH.log"
  echo "::group::$ARCH"
  plutil -extract CFBundleIdentifier raw "$APP/Contents/Info.plist"
  lipo -archs "$BIN"
  codesign --verify --deep --strict "$APP"

  if [ "$ARCH" = x64 ] && ! arch -x86_64 /usr/bin/true 2>/dev/null; then
    echo "::notice::Rosetta is not available on this runner; the x64 build was verified but not launched."
    echo "::endgroup::"
    continue
  fi

  "$BIN" --hidden >"$LOG" 2>&1 &
  PID=$!
  STARTED=
  for _ in $(seq 180); do
    if grep -q "per-process capture supported:" "$LOG"; then STARTED=1; break; fi
    kill -0 "$PID" 2>/dev/null || break
    sleep 1
  done
  cat "$LOG"

  if [ -z "$STARTED" ]; then
    if kill -0 "$PID" 2>/dev/null; then
      kill -9 "$PID" 2>/dev/null || true
      echo "::error::The $ARCH Stoat.app was still running after 180s but never reached app start."
    else
      wait "$PID" && CODE=0 || CODE=$?
      echo "::error::The $ARCH Stoat.app exited before app start (exit code $CODE; 137 means it was killed, which on Apple Silicon usually means an invalid code signature)."
    fi
    exit 1
  fi

  find "$APP" -name mac_app_audio.node -exec lipo -archs {} \;
  if ! grep -q "native module loaded: true" "$LOG" || ! grep -q "per-process capture supported: true" "$LOG"; then
    echo "::error::The $ARCH Stoat.app started, but mac-app-audio did not load (see the 'native module loaded' line above)."
    exit 1
  fi

  # Both builds share one single-instance lock, so the next launch
  # would quit on the spot if this one were still shutting down.
  kill "$PID"
  for _ in $(seq 20); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$PID" 2>/dev/null || true
  wait "$PID" 2>/dev/null || true
  echo "::endgroup::"
done
