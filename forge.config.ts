import { MakerAppX } from "@electron-forge/maker-appx";
import { MakerDeb } from "@electron-forge/maker-deb";
import { MakerDMG } from "@electron-forge/maker-dmg";
import { MakerFlatpak } from "@electron-forge/maker-flatpak";
import { MakerFlatpakOptionsConfig } from "@electron-forge/maker-flatpak/dist/Config";
import { MakerSquirrel } from "@electron-forge/maker-squirrel";
import { MakerZIP } from "@electron-forge/maker-zip";
import { FusesPlugin } from "@electron-forge/plugin-fuses";
import { VitePlugin } from "@electron-forge/plugin-vite";
import { PublisherGithub } from "@electron-forge/publisher-github";
import type { ForgeConfig } from "@electron-forge/shared-types";
import { FuseV1Options, FuseVersion } from "@electron/fuses";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { version } from "./package.json";

// import { globSync } from "node:fs";

const STRINGS = {
  author: "Revolt Platforms LTD",
  name: "Stoat",
  execName: "stoat-desktop",
  description: "Open source user-first chat platform.",
  // Same reverse-DNS id the Flatpak and AppStream metadata already use.
  // macOS keys privacy grants (microphone, camera, screen recording), the
  // notification identity and the notarisation ticket to it, so changing it
  // after a release makes every installed copy re-ask for all of them.
  bundleId: "chat.stoat.StoatDesktop",
};

const ASSET_DIR = "assets/desktop";

/**
 * macOS code signing and notarisation, both opt-in through the environment
 * so a machine without an Apple Developer ID still produces a runnable app.
 *
 * `osxSign` has to be absent -- not merely failing -- when there is no
 * certificate. Flipping fuses rewrites the Electron binary and invalidates
 * the ad-hoc signature it shipped with, and Apple Silicon refuses to start a
 * binary whose signature does not verify. FusesPlugin re-applies an ad-hoc
 * signature after flipping, but only when `osxSign` is unset. With it set and
 * no identity in the keychain, @electron/osx-sign throws "No identity found
 * for signing", @electron/packager downgrades that to a warning
 * (`continueOnError` defaults to true), and the result is an arm64 .app that
 * packages cleanly and is killed on launch.
 *
 * APPLE_SIGNING_IDENTITY is the certificate's common name, e.g.
 * "Developer ID Application: Example Ltd (TEAMID1234)".
 */
const MAC_SIGNING_IDENTITY = process.env.APPLE_SIGNING_IDENTITY;
const MAC_NOTARIZE =
  MAC_SIGNING_IDENTITY &&
  process.env.APPLE_ID &&
  process.env.APPLE_PASSWORD &&
  process.env.APPLE_TEAM_ID
    ? {
        appleId: process.env.APPLE_ID,
        appleIdPassword: process.env.APPLE_PASSWORD,
        teamId: process.env.APPLE_TEAM_ID,
      }
    : undefined;

/**
 * Build targets for the desktop app
 */
const makers: ForgeConfig["makers"] = [
  new MakerSquirrel({
    name: STRINGS.name,
    authors: STRINGS.author,
    // todo: hoist this
    iconUrl: `https://stoat.chat/app/assets/icon-DUSNE-Pb.ico`,
    // todo: loadingGif
    setupIcon: `${ASSET_DIR}/icon.ico`,
    description: STRINGS.description,
    exe: `${STRINGS.execName}.exe`,
    setupExe: `${STRINGS.execName}-setup.exe`,
    copyright: "Copyright (C) 2025 Revolt Platforms LTD",
  }),
  new MakerZIP({}),
  // macOS only. The .zip above is what Squirrel.Mac auto-update consumes; the
  // .dmg is the drag-to-Applications download a person actually opens.
  //
  // The name carries the architecture because Forge runs the makers of every
  // requested architecture concurrently and MakerDMG builds at a fixed
  // `<name>.dmg`, only renaming it afterwards: left at its default,
  // `make --arch=arm64,x64` fails with "Target already exists".
  new MakerDMG((arch) => ({
    format: "ULFO",
    name: `${STRINGS.name}-${version}-${arch}`,
    title: STRINGS.name,
  })),
  new MakerFlatpak({
    options: {
      id: "chat.stoat.StoatDesktop",
      description: STRINGS.description,
      productName: STRINGS.name,
      productDescription: STRINGS.description,
      runtimeVersion: "25.08",
      icon: {
        "16x16": `${ASSET_DIR}/hicolor/16x16.png`,
        "32x32": `${ASSET_DIR}/hicolor/32x32.png`,
        "64x64": `${ASSET_DIR}/hicolor/64x64.png`,
        "128x128": `${ASSET_DIR}/hicolor/128x128.png`,
        "256x256": `${ASSET_DIR}/hicolor/256x256.png`,
        "512x512": `${ASSET_DIR}/hicolor/512x512.png`,
      } as unknown,
      categories: ["Network"],
      modules: [
        // use the latest zypak -- Electron sandboxing for Flatpak
        {
          name: "zypak",
          sources: [
            {
              type: "git",
              url: "https://github.com/refi64/zypak",
              tag: "v2025.09",
            },
          ],
        },
      ],
      finishArgs: [
        // default arguments found by running
        // DEBUG=electron-installer-flatpak* pnpm make
        "--socket=fallback-x11",
        "--socket=wayland",
        "--share=ipc",
        "--share=network",
        "--device=dri",
        "--device=all",
        "--socket=pulseaudio",
        "--filesystem=xdg-run/pipewire-0",
        "--filesystem=xdg-videos:ro",
        "--filesystem=xdg-pictures:ro",
        "--filesystem=xdg-download",
        "--filesystem=xdg-run/speech-dispatcher",
        "--talk-name=org.freedesktop.ScreenSaver",
        "--talk-name=org.freedesktop.Notifications",
        "--talk-name=org.kde.StatusNotifierWatcher",
        "--talk-name=com.canonical.AppMenu.Registrar",
        "--talk-name=com.canonical.indicator.application",
        "--talk-name=com.canonical.Unity",
        "--env=XCURSOR_PATH=/run/host/user-share/icons:/run/host/share/icons",
        "--env=ELECTRON_TRASH=gio",
        "--env=TMPDIR=xdg-run/app/chat.stoat.StoatDesktop",
      ],
      files: [],
    } as MakerFlatpakOptionsConfig,
  }),
];

// skip these makers in CI/CD
if (!process.env.PLATFORM) {
  makers.push(
    // must be manually built (freezes CI process)
    // not much use in being published anyhow
    new MakerAppX({
      certPass: "",
      packageExecutable: `app\\${STRINGS.execName}.exe`,
      publisher: "CN=B040CC7E-0016-4AF5-957F-F8977A6CFA3B",
    }),
    // testing purposes
    new MakerDeb({
      options: {
        productName: STRINGS.name,
        productDescription: STRINGS.description,
        categories: ["Network"],
        icon: `${ASSET_DIR}/icon.png`,
      },
    }),
  );
}

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    name: STRINGS.name,
    executableName: STRINGS.execName,
    icon:
      process.platform === "darwin"
        ? `${ASSET_DIR}/icon.icon`
        : `${ASSET_DIR}/icon`,
    appBundleId: STRINGS.bundleId,
    appCategoryType: "public.app-category.social-networking",
    // Shown in the macOS permission prompts. AudioCapture is the system-audio
    // tap behind screen share audio (`audio: "loopback"`), required from
    // macOS 14.2.
    usageDescription: {
      Microphone: "Stoat uses the microphone for voice and video calls.",
      Camera: "Stoat uses the camera for video calls.",
      AudioCapture:
        "Stoat captures system audio when you share your screen with sound.",
    },
    osxSign: MAC_SIGNING_IDENTITY
      ? {
          identity: MAC_SIGNING_IDENTITY,
          optionsForFile: () => {
            return {
              entitlements: "./entitlements.plist",
            };
          },
        }
      : undefined,
    osxNotarize: MAC_NOTARIZE,

    // extraResource: [
    //   // include all the asset files
    //   ...globSync(ASSET_DIR + "/**/*"),
    // ],
  },
  rebuildConfig: {},
  makers,
  hooks: {
    // Unsigned macOS builds only: seal the finished bundle. FusesPlugin's
    // ad-hoc signature (see MAC_SIGNING_IDENTITY above) is applied while the
    // bundle is still the stock Electron.app; @electron/packager then rewrites
    // Info.plist and renames the executables and helpers, so every Mach-O in
    // it is individually valid -- which is all the kernel needs to start it --
    // but the bundle no longer matches its own seal and fails
    // `codesign --verify`. Signing once more over the final layout fixes that.
    postPackage: async (_config, { platform, outputPaths }) => {
      if (platform !== "darwin" || MAC_SIGNING_IDENTITY) return;
      for (const dir of outputPaths) {
        execFileSync(
          "codesign",
          [
            "--force",
            "--deep",
            "--sign",
            "-",
            path.join(dir, `${STRINGS.name}.app`),
          ],
          { stdio: "inherit" },
        );
      }
    },
    // Copy the node-pipewire dist to the app on linux
    packageAfterCopy: async (_config, buildPath, _version, platform) => {
      // Per-application screen share audio (Windows only). Ship the compiled
      // addon plus its loader; node-addon-api is header-only and not needed at
      // runtime, so node_modules is deliberately skipped.
      if (platform === "win32") {
        const from = "node_modules/win-app-audio";
        const to = path.join(buildPath, "node_modules/win-app-audio");
        fs.mkdirSync(path.join(to, "build/Release"), { recursive: true });
        for (const entry of [
          "package.json",
          "index.js",
          "index.d.ts",
          "build/Release/win_app_audio.node",
        ]) {
          fs.cpSync(path.join(from, entry), path.join(to, entry));
        }
      }

      // GPU-downscaled window capture (Windows only). Same story as
      // win-app-audio above: it is a file: dependency, so Forge prunes it and
      // the compiled addon has to be copied in by hand. Without this the app
      // packages cleanly, finds no binary at runtime, and silently falls back
      // to Chromium capture at the old frame rate -- which is exactly what the
      // "Confirm addon shipped" gate in win-app-audio.yml exists to catch.
      if (platform === "win32") {
        const from = "node_modules/win-capture";
        const to = path.join(buildPath, "node_modules/win-capture");
        fs.mkdirSync(path.join(to, "build/Release"), { recursive: true });
        for (const entry of [
          "package.json",
          "index.js",
          "index.d.ts",
          "build/Release/win_capture.node",
        ]) {
          fs.cpSync(path.join(from, entry), path.join(to, entry));
        }
      }

      if (platform === "linux") {
        // Copy only the files we need to run the code, which is dist, LICENSE, and package.json
        fs.cpSync(
          "node_modules/node-pipewire/dist",
          path.join(buildPath, "node_modules/node-pipewire/dist"),
          { recursive: true },
        );
        fs.cpSync(
          "node_modules/node-pipewire/LICENSE",
          path.join(buildPath, "node_modules/node-pipewire/LICENSE"),
          { recursive: true },
        );
        fs.cpSync(
          "node_modules/node-pipewire/package.json",
          path.join(buildPath, "node_modules/node-pipewire/package.json"),
          { recursive: true },
        );
      }
    },
  },
  plugins: [
    {
      name: "@electron-forge/plugin-auto-unpack-natives",
      config: {},
    },
    new VitePlugin({
      // `build` can specify multiple entry builds, which can be Main process, Preload scripts, Worker process, etc.
      // If you are familiar with Vite configuration, it will look really familiar.
      build: [
        {
          // `entry` is just an alias for `build.lib.entry` in the corresponding file of `config`.
          entry: "src/main.ts",
          config: "vite.main.config.ts",
          target: "main",
        },
        {
          entry: "src/preload.ts",
          config: "vite.preload.config.ts",
          target: "preload",
        },
      ],
      renderer: [],
    }),
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
  publishers: [
    new PublisherGithub({
      repository: {
        owner: "s0ckz",
        name: "for-desktop",
      },
    }),
  ],
};

export default config;
