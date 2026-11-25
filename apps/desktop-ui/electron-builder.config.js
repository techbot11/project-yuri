// electron-builder.config.js
const path = require('path');

module.exports = {
  // Changing this makes macOS treat the build as a DIFFERENT app: TCC keys
  // microphone and screen-recording grants to the bundle id, so an existing
  // install has to grant them again. Worth knowing before bumping it again.
  "appId": "ai.yuri.app",
  // The daemon's native modules are staged for Electron's ABI by
  // scripts/stage-daemon-deps.mjs, so there is nothing here for electron-builder
  // to rebuild. Leaving it on also let @electron/rebuild rewrite the `version`
  // field of this, the daemon's and the root package.json to 1.0.0 on every
  // package run.
  "npmRebuild": false,
  // The workspace uses pnpm's hoisted linker, so electron lives in the ROOT
  // node_modules — electron-builder only looks beside this package.json and
  // gave up with "Cannot compute electron version". Node's own resolution walks
  // up and finds it; reading the installed copy keeps this exact and in step
  // with whatever `pnpm install` put there.
  "electronVersion": require('electron/package.json').version,
  "productName": "Yuri",
  "copyright": "Copyright © 2025 Yuri",
  "mac": {
    "target": "dmg",
    // macOS 26+ sets any icon not on Apple's grid on a grey plate, so the mac
    // build uses the grid version made by scripts/make-mac-icon.swift.
    "icon": "app-logo-mac.png",
    "category": "public.app-category.developer-tools",
    "hardenedRuntime": false,
    "identity": null,
    "extendInfo": {
      "NSHighResolutionCapable": true,
      "LSApplicationCategoryType": "public.app-category.developer-tools"
    }
  },
  "win": {
    "target": "nsis",
    "icon": "app-logo-512.png"
  },
  "linux": {
    "target": "AppImage",
    "icon": "app-logo-512.png",
    "category": "Development"
  },
  "nsis": {
    "oneClick": false,
    "allowToChangeInstallationDirectory": true,
    "createDesktopShortcut": true,
    "createStartMenuShortcut": true
  },
  // The daemon runs as its own process out of Resources/daemon, so everything it
  // needs at runtime has to land beside it. `dist` alone was not enough: the
  // bundle marks better-sqlite3 and friends external, and without node_modules
  // here the daemon dies on require() the moment the .app is anywhere other than
  // inside the source repo. See scripts/stage-daemon-deps.mjs.
  "extraResources": [
    {
      "from": "../daemon/dist",
      "to": "daemon/dist"
    },
    {
      "from": "../daemon/package.json",
      "to": "daemon/package.json"
    },
    {
      "from": "resources/daemon-deps/node_modules",
      "to": "daemon/node_modules"
    },
    // Yuri's opencode plugin (staged by the same script): her brain's server loads it from
    // here, beside daemon/dist — resolvePluginPath() in the daemon looks there first.
    {
      "from": "resources/daemon-deps/opencode-plugin",
      "to": "daemon/opencode-plugin"
    },
    // Yuri IDE's Claude hook plugin (loaded per session with --plugin-dir), beside daemon/dist:
    // resolveIdePluginDir() in the daemon looks there first.
    {
      "from": "../daemon/resources/yuri-ide-events",
      "to": "daemon/yuri-ide-events"
    }
  ]
};
