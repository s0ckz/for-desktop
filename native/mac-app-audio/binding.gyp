{
  "targets": [
    {
      "target_name": "mac_app_audio",
      "include_dirs": ["<!(node -p \"require('path').dirname(require.resolve('node-addon-api/package.json'))\")"],
      "defines": ["NAPI_DISABLE_CPP_EXCEPTIONS"],
      "sources": ["src/addon.mm"],
      "libraries": ["-framework AppKit", "-framework CoreAudio", "-framework CoreGraphics", "-framework Foundation"],
      "xcode_settings": {
        "CLANG_CXX_LANGUAGE_STANDARD": "c++17",
        "CLANG_ENABLE_OBJC_ARC": "YES",
        "MACOSX_DEPLOYMENT_TARGET": "14.2",
        "OTHER_CFLAGS": ["-arch arm64", "-arch x86_64"],
        "OTHER_LDFLAGS": ["-arch arm64", "-arch x86_64"]
      }
    }
  ]
}
