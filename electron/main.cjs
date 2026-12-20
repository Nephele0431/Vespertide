const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  globalShortcut,
  ipcMain,
  nativeImage,
  powerSaveBlocker,
  safeStorage,
  shell,
} = require('electron');
const {
  VALID_GITHUB_REPO,
  checkForHotUpdate,
  downloadAndStageHotUpdate,
  resolveRuntimeBundle,
  rollbackHotUpdate,
  sanitizeMirrorPrefix,
} = require('./updater.cjs');

// Prevent transient upstream stream/network aborts from showing Electron's main-process crash dialog
process.on('uncaughtException', (err) => {
  console.error('[SyncBeat Main] Caught exception:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[SyncBeat Main] Unhandled rejection:', reason);
});

// Allow unattended audio/video autoplay for live-streaming song requests
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Single-instance lock so double-clicking the app focuses existing window
const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
}

const shellRootDir = path.resolve(__dirname, '..');
const shellPackageMeta = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(shellRootDir, 'package.json'), 'utf8'));
  } catch {
    return { version: '1.0.0', syncbeatUpdater: {} };
  }
})();
const shellVersion = String(shellPackageMeta.version || '1.0.0');
const defaultUpdaterMeta = shellPackageMeta.syncbeatUpdater || {};

let mainWindow = null;
let tray = null;
let httpServer = null;
let activeRoomManager = null;
let serverPort = 13880;
let powerBlockerId = null;
let isQuitting = false;
let activeRuntimeInfo = {
  mode: 'bundled',
  appVersion: shellVersion,
  shellVersion,
};

const desktopPrefs = {
  alwaysOnTop: false,
  closeToTray: true,
  globalHotkeysEnabled: true,
  githubRepo: String(defaultUpdaterMeta.githubRepo || '').trim(),
  mirrorPrefix: sanitizeMirrorPrefix(defaultUpdaterMeta.mirrorPrefix || ''),
  autoCheckUpdates: true,
};

let pendingManifest = null;
let updateState = {
  status: 'idle', // idle | checking | up-to-date | available | downloading | ready-to-restart | shell-update-required | error
  currentAppVersion: shellVersion,
  shellVersion,
  runtimeMode: 'bundled',
  latestVersion: '',
  minShellVersion: '',
  bundleSize: 0,
  downloadPercent: 0,
  releaseNotes: '',
  releasePageUrl: '',
  message: '',
  checkedAt: 0,
};

function resolveAppDataDir() {
  const userDir = path.join(app.getPath('userData'), 'syncbeat-data');
  fs.mkdirSync(userDir, { recursive: true });
  return userDir;
}

const dataDir = resolveAppDataDir();
const skinModsDir = path.join(dataDir, 'skin-mods');
fs.mkdirSync(skinModsDir, { recursive: true });
const prefsPath = path.join(dataDir, 'desktop-prefs.json');

function loadDesktopPrefs() {
  try {
    if (fs.existsSync(prefsPath)) {
      const parsed = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      if (typeof parsed.alwaysOnTop === 'boolean') desktopPrefs.alwaysOnTop = parsed.alwaysOnTop;
      if (typeof parsed.closeToTray === 'boolean') desktopPrefs.closeToTray = parsed.closeToTray;
      if (typeof parsed.globalHotkeysEnabled === 'boolean') {
        desktopPrefs.globalHotkeysEnabled = parsed.globalHotkeysEnabled;
      }
      if (typeof parsed.githubRepo === 'string' && parsed.githubRepo.trim()) {
        desktopPrefs.githubRepo = parsed.githubRepo.trim();
      }
      if (typeof parsed.mirrorPrefix === 'string') {
        desktopPrefs.mirrorPrefix = sanitizeMirrorPrefix(parsed.mirrorPrefix);
      }
      if (typeof parsed.autoCheckUpdates === 'boolean') {
        desktopPrefs.autoCheckUpdates = parsed.autoCheckUpdates;
      }
    }
  } catch {
    // use defaults
  }
}

function saveDesktopPrefs() {
  try {
    fs.writeFileSync(prefsPath, JSON.stringify(desktopPrefs, null, 2), 'utf8');
  } catch {
    // ignore write error
  }
}

function getPublicDesktopState() {
  return {
    isDesktop: true,
    platform: process.platform,
    alwaysOnTop: desktopPrefs.alwaysOnTop,
    closeToTray: desktopPrefs.closeToTray,
    globalHotkeysEnabled: desktopPrefs.globalHotkeysEnabled,
    isMaximized: mainWindow ? mainWindow.isMaximized() : false,
    serverPort,
    dataDir,
    hotkeys: {
      nextTrack: 'Ctrl+Alt+Right',
      togglePlay: 'Ctrl+Alt+P',
      toggleMute: 'Ctrl+Alt+M',
    },
    updaterConfig: {
      githubRepo: desktopPrefs.githubRepo,
      mirrorPrefix: desktopPrefs.mirrorPrefix,
      autoCheckUpdates: desktopPrefs.autoCheckUpdates,
    },
    updateState: {
      ...updateState,
      currentAppVersion: activeRuntimeInfo.appVersion,
      shellVersion: activeRuntimeInfo.shellVersion,
      runtimeMode: activeRuntimeInfo.mode,
    },
  };
}

function broadcastDesktopState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:state-changed', getPublicDesktopState());
  }
}

function dispatchPlaybackCommand(command) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:playback-command', command);
  }
}

function registerHotkeys() {
  globalShortcut.unregisterAll();
  if (!desktopPrefs.globalHotkeysEnabled) return;
  try {
    globalShortcut.register('CommandOrControl+Alt+Right', () => dispatchPlaybackCommand('next-track'));
    globalShortcut.register('CommandOrControl+Alt+P', () => dispatchPlaybackCommand('toggle-play'));
    globalShortcut.register('CommandOrControl+Alt+M', () => dispatchPlaybackCommand('toggle-mute'));
  } catch {
    // hotkey conflict on OS is non-fatal
  }
}

async function runUpdateCheck(silent = false) {
  if (!desktopPrefs.githubRepo) {
    if (!silent) {
      updateState = {
        ...updateState,
        status: 'error',
        message: '尚未配置 GitHub 仓库地址（如 用户名/仓库名），请先在下方填写并保存',
        checkedAt: Date.now(),
      };
      broadcastDesktopState();
    }
    return getPublicDesktopState();
  }

  updateState = {
    ...updateState,
    status: 'checking',
    message: '正在连接 GitHub Releases 检查最新版本...',
  };
  broadcastDesktopState();

  try {
    const result = await checkForHotUpdate({
      githubRepo: desktopPrefs.githubRepo,
      mirrorPrefix: desktopPrefs.mirrorPrefix,
      currentAppVersion: activeRuntimeInfo.appVersion,
      shellVersion: activeRuntimeInfo.shellVersion,
    });
    pendingManifest = result.manifest || null;

    if (result.status === 'up-to-date') {
      updateState = {
        ...updateState,
        status: 'up-to-date',
        latestVersion: result.latestVersion,
        releaseNotes: result.releaseNotes,
        releasePageUrl: result.releasePageUrl,
        message: `当前已是最新版本 v${activeRuntimeInfo.appVersion}`,
        checkedAt: Date.now(),
      };
    } else if (result.status === 'shell-update-required') {
      updateState = {
        ...updateState,
        status: 'shell-update-required',
        latestVersion: result.latestVersion,
        minShellVersion: result.minShellVersion || '',
        releaseNotes: result.releaseNotes,
        releasePageUrl: result.releasePageUrl,
        message: `新版本 v${result.latestVersion} 需要桌面外壳 >= v${result.minShellVersion}，请下载最新安装包`,
        checkedAt: Date.now(),
      };
    } else {
      const sizeMb = result.bundleSize ? `（约 ${(result.bundleSize / 1024 / 1024).toFixed(2)} MB）` : '';
      updateState = {
        ...updateState,
        status: 'available',
        latestVersion: result.latestVersion,
        minShellVersion: result.minShellVersion || '',
        bundleSize: result.bundleSize || 0,
        releaseNotes: result.releaseNotes,
        releasePageUrl: result.releasePageUrl,
        message: `发现新版本 v${result.latestVersion}${sizeMb}，支持轻量热更新`,
        checkedAt: Date.now(),
      };
    }
  } catch (err) {
    if (!silent) {
      updateState = {
        ...updateState,
        status: 'error',
        message: err instanceof Error ? err.message : '检查更新失败，请检查网络或配置加速镜像',
        checkedAt: Date.now(),
      };
    } else {
      updateState = { ...updateState, status: 'idle', message: '' };
    }
  }
  broadcastDesktopState();
  return getPublicDesktopState();
}

async function runDownloadHotUpdate() {
  if (!pendingManifest) {
    await runUpdateCheck(false);
  }
  if (!pendingManifest || updateState.status !== 'available') {
    return getPublicDesktopState();
  }

  updateState = {
    ...updateState,
    status: 'downloading',
    downloadPercent: 0,
    message: `正在下载热更新包 v${pendingManifest.version}...`,
  };
  broadcastDesktopState();

  try {
    let lastEmit = 0;
    const staged = await downloadAndStageHotUpdate({
      githubRepo: desktopPrefs.githubRepo,
      mirrorPrefix: desktopPrefs.mirrorPrefix,
      manifest: pendingManifest,
      dataDir,
      onProgress: (percent) => {
        const now = Date.now();
        if (percent === 100 || now - lastEmit > 160) {
          lastEmit = now;
          updateState = {
            ...updateState,
            status: 'downloading',
            downloadPercent: percent,
            message: `正在下载并校验热更新包（${percent}%）...`,
          };
          broadcastDesktopState();
        }
      },
    });
    updateState = {
      ...updateState,
      status: 'ready-to-restart',
      downloadPercent: 100,
      latestVersion: staged.version,
      message: `热更新 v${staged.version} 已下载并通过 SHA-256 校验，点击重启立即生效`,
    };
  } catch (err) {
    updateState = {
      ...updateState,
      status: 'error',
      downloadPercent: 0,
      message: err instanceof Error ? err.message : '下载热更新失败',
    };
  }
  broadcastDesktopState();
  return getPublicDesktopState();
}

function getAppIconPath() {
  return path.join(__dirname, 'icon.png');
}

function createTrayIconImage() {
  const iconPath = getAppIconPath();
  if (fs.existsSync(iconPath)) {
    const img = nativeImage.createFromPath(iconPath);
    if (!img.isEmpty()) {
      return img.resize({ width: 16, height: 16 });
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
    <rect width="32" height="32" rx="8" fill="#3b4a7a"/>
    <circle cx="16" cy="16" r="8" fill="none" stroke="#38bdf8" stroke-width="2.5"/>
    <circle cx="16" cy="16" r="3" fill="#ffe066"/>
  </svg>`;
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  return nativeImage.createFromDataURL(dataUrl).resize({ width: 16, height: 16 });
}

function updateTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: '显示 Vespertide',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    { type: 'separator' },
    {
      label: '播放 / 暂停 (Ctrl+Alt+P)',
      click: () => dispatchPlaybackCommand('toggle-play'),
    },
    {
      label: '切下一首 (Ctrl+Alt+→)',
      click: () => dispatchPlaybackCommand('next-track'),
    },
    {
      label: '静音切换 (Ctrl+Alt+M)',
      click: () => dispatchPlaybackCommand('toggle-mute'),
    },
    { type: 'separator' },
    {
      label: '窗口置顶',
      type: 'checkbox',
      checked: desktopPrefs.alwaysOnTop,
      click: (item) => {
        desktopPrefs.alwaysOnTop = item.checked;
        if (mainWindow) mainWindow.setAlwaysOnTop(item.checked);
        saveDesktopPrefs();
        broadcastDesktopState();
      },
    },
    {
      label: '检查热更新',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
        void runUpdateCheck(false);
      },
    },
    {
      label: '打开本地数据目录',
      click: () => void shell.openPath(dataDir),
    },
    {
      label: '打开皮肤 Mod 文件夹',
      click: () => void shell.openPath(skinModsDir),
    },
    { type: 'separator' },
    {
      label: '退出 Vespertide',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function setupTray() {
  tray = new Tray(createTrayIconImage());
  tray.setToolTip(`Vespertide v${activeRuntimeInfo.appVersion}`);
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
  updateTrayMenu();
}

function isTrustedAppOrigin(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    return parsed.origin === `http://127.0.0.1:${serverPort}`;
  } catch {
    return false;
  }
}

function assertTrustedIpcSender(event) {
  const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
  if (!isTrustedAppOrigin(senderUrl)) {
    throw new Error('已拒绝来自非受信任来源的桌面 IPC 调用');
  }
}

function handleTrustedIpc(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedIpcSender(event);
    return handler(event, ...args);
  });
}

function setupIpcHandlers() {
  handleTrustedIpc('desktop:get-state', () => getPublicDesktopState());

  handleTrustedIpc('desktop:window-minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });

  handleTrustedIpc('desktop:window-toggle-maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
    broadcastDesktopState();
    return mainWindow.isMaximized();
  });

  handleTrustedIpc('desktop:window-close', () => {
    if (!mainWindow) return;
    if (desktopPrefs.closeToTray) {
      mainWindow.hide();
    } else {
      isQuitting = true;
      app.quit();
    }
  });

  handleTrustedIpc('desktop:set-always-on-top', (_event, enabled) => {
    desktopPrefs.alwaysOnTop = Boolean(enabled);
    if (mainWindow) mainWindow.setAlwaysOnTop(desktopPrefs.alwaysOnTop);
    saveDesktopPrefs();
    updateTrayMenu();
    broadcastDesktopState();
    return getPublicDesktopState();
  });

  handleTrustedIpc('desktop:set-close-to-tray', (_event, enabled) => {
    desktopPrefs.closeToTray = Boolean(enabled);
    saveDesktopPrefs();
    broadcastDesktopState();
    return getPublicDesktopState();
  });

  handleTrustedIpc('desktop:set-global-hotkeys', (_event, enabled) => {
    desktopPrefs.globalHotkeysEnabled = Boolean(enabled);
    registerHotkeys();
    saveDesktopPrefs();
    broadcastDesktopState();
    return getPublicDesktopState();
  });

  handleTrustedIpc('desktop:open-data-folder', async () => {
    await shell.openPath(dataDir);
    return true;
  });

  handleTrustedIpc('desktop:open-skin-mods-folder', async () => {
    fs.mkdirSync(skinModsDir, { recursive: true });
    await shell.openPath(skinModsDir);
    return true;
  });

  handleTrustedIpc('desktop:save-updater-config', (_event, cfg) => {
    if (cfg && typeof cfg === 'object') {
      if (typeof cfg.githubRepo === 'string') {
        const trimmed = cfg.githubRepo.trim();
        if (!trimmed || VALID_GITHUB_REPO.test(trimmed)) {
          desktopPrefs.githubRepo = trimmed;
        }
      }
      if (typeof cfg.mirrorPrefix === 'string') {
        desktopPrefs.mirrorPrefix = sanitizeMirrorPrefix(cfg.mirrorPrefix);
      }
      if (typeof cfg.autoCheckUpdates === 'boolean') {
        desktopPrefs.autoCheckUpdates = cfg.autoCheckUpdates;
      }
      saveDesktopPrefs();
      broadcastDesktopState();
    }
    return getPublicDesktopState();
  });

  handleTrustedIpc('desktop:check-for-updates', () => runUpdateCheck(false));
  handleTrustedIpc('desktop:download-hot-update', () => runDownloadHotUpdate());

  handleTrustedIpc('desktop:apply-hot-update', () => {
    isQuitting = true;
    if (activeRoomManager && typeof activeRoomManager.flushPersist === 'function') {
      activeRoomManager.flushPersist();
    }
    app.relaunch();
    app.exit(0);
    return true;
  });

  handleTrustedIpc('desktop:open-external-url', async (_event, url) => {
    try {
      const parsed = new URL(String(url || ''));
      if (parsed.protocol === 'https:') {
        await shell.openExternal(parsed.toString());
        return true;
      }
    } catch {
      // ignore invalid URL
    }
    return false;
  });
}

async function startEmbeddedServerWithRollback(preferredPort) {
  let runtime = resolveRuntimeBundle(shellRootDir, dataDir, shellVersion);

  const bootFrom = async (rt) => {
    process.env.SYNCBEAT_DIST_DIR = rt.distDir;
    process.env.SYNCBEAT_BUILTIN_SKIN_MODS_DIR = rt.builtinSkinModsDir;
    const { startStandaloneServer } = require(rt.serverEntry);
    const started = await startStandaloneServer(preferredPort);
    activeRuntimeInfo = {
      mode: rt.mode,
      appVersion: rt.appVersion,
      shellVersion: rt.shellVersion,
    };
    return started;
  };

  try {
    return await bootFrom(runtime);
  } catch (err) {
    if (runtime.mode === 'hot-updated') {
      console.error('[SyncBeat Main] Hot-updated bundle failed to start, rolling back:', err);
      rollbackHotUpdate(dataDir);
      runtime = resolveRuntimeBundle(shellRootDir, dataDir, shellVersion);
      return await bootFrom(runtime);
    }
    throw err;
  }
}

function ensureDesktopVaultKey() {
  if (process.env.SYNCBEAT_VAULT_KEY) return;
  const safeKeyPath = path.join(dataDir, '.vault-key.safe');
  const legacyKeyPath = path.join(dataDir, '.vault-key');
  const vaultFilePath = path.join(dataDir, '.credentials.enc');

  try {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      // If a safeStorage-protected key already exists, NEVER fall back to generating a new plain key!
      if (fs.existsSync(safeKeyPath)) {
        process.env.SYNCBEAT_VAULT_KEY_UNAVAILABLE = '1';
        console.error('[SyncBeat Main] OS safeStorage unavailable while .vault-key.safe exists; blocking vault overwrite.');
      }
      return;
    }

    if (fs.existsSync(safeKeyPath)) {
      const encryptedBuf = fs.readFileSync(safeKeyPath);
      const decrypted = safeStorage.decryptString(encryptedBuf).trim();
      if (decrypted.length >= 32) {
        process.env.SYNCBEAT_VAULT_KEY = decrypted;
        return;
      }
      // Existing .vault-key.safe could not be decrypted cleanly — NEVER overwrite it!
      process.env.SYNCBEAT_VAULT_KEY_UNAVAILABLE = '1';
      console.error('[SyncBeat Main] Existing .vault-key.safe decrypted to invalid key; refusing to overwrite.');
      return;
    }

    // Migrate an existing legacy .vault-key into .vault-key.safe without changing the underlying key
    if (fs.existsSync(legacyKeyPath)) {
      const existingRaw = fs.readFileSync(legacyKeyPath, 'utf8').trim();
      if (existingRaw.length >= 32) {
        const encryptedBuf = safeStorage.encryptString(existingRaw);
        const tmpSafePath = `${safeKeyPath}.tmp`;
        fs.writeFileSync(tmpSafePath, encryptedBuf, { mode: 0o600 });
        fs.renameSync(tmpSafePath, safeKeyPath);
        process.env.SYNCBEAT_VAULT_KEY = existingRaw;
        return;
      }
    }

    // If an encrypted vault already exists without any readable key, refuse to create a fresh key
    if (fs.existsSync(vaultFilePath)) {
      process.env.SYNCBEAT_VAULT_KEY_UNAVAILABLE = '1';
      console.error('[SyncBeat Main] .credentials.enc exists without readable vault key; blocking overwrite.');
      return;
    }

    const freshKey = crypto.randomBytes(32).toString('hex');
    const encryptedBuf = safeStorage.encryptString(freshKey);
    const tmpSafePath = `${safeKeyPath}.tmp`;
    fs.writeFileSync(tmpSafePath, encryptedBuf, { mode: 0o600 });
    fs.renameSync(tmpSafePath, safeKeyPath);
    process.env.SYNCBEAT_VAULT_KEY = freshKey;
  } catch (err) {
    if (fs.existsSync(safeKeyPath) || fs.existsSync(vaultFilePath)) {
      process.env.SYNCBEAT_VAULT_KEY_UNAVAILABLE = '1';
      console.error('[SyncBeat Main] Vault key unlock failed; preserving existing vault without overwrite:', err);
    }
  }
}

async function bootDesktopApp() {
  loadDesktopPrefs();
  process.env.SYNCBEAT_DATA_DIR = dataDir;
  ensureDesktopVaultKey();

  // Prevent OS from suspending background music/danmaku while gaming
  powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');

  const preferredPort = Number(process.env.PORT || 13880);
  const { server, port, roomManager } = await startEmbeddedServerWithRollback(preferredPort);
  httpServer = server;
  activeRoomManager = roomManager;
  serverPort = port;

  setupIpcHandlers();
  setupTray();
  registerHotkeys();

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    title: 'Vespertide',
    icon: fs.existsSync(getAppIconPath()) ? getAppIconPath() : undefined,
    backgroundColor: '#0f172a',
    alwaysOnTop: desktopPrefs.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(String(url || ''));
      if (parsed.protocol === 'https:') {
        void shell.openExternal(parsed.toString());
      }
    } catch {
      // ignore invalid URL
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedAppOrigin(targetUrl)) {
      event.preventDefault();
      try {
        const parsed = new URL(String(targetUrl || ''));
        if (parsed.protocol === 'https:') {
          void shell.openExternal(parsed.toString());
        }
      } catch {
        // ignore invalid URL
      }
    }
  });

  mainWindow.on('maximize', broadcastDesktopState);
  mainWindow.on('unmaximize', broadcastDesktopState);

  mainWindow.on('close', (event) => {
    if (!isQuitting && desktopPrefs.closeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(`http://127.0.0.1:${port}`);

  // Silently check for hot updates 5s after startup when configured
  if (desktopPrefs.autoCheckUpdates && desktopPrefs.githubRepo) {
    setTimeout(() => {
      void runUpdateCheck(true);
    }, 5000);
  }
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (!mainWindow.isVisible()) mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(bootDesktopApp).catch((err) => {
  console.error('SyncBeat desktop startup failed:', err);
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  globalShortcut.unregisterAll();
  if (activeRoomManager && typeof activeRoomManager.flushPersist === 'function') {
    activeRoomManager.flushPersist();
  }
  if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
    powerSaveBlocker.stop(powerBlockerId);
  }
  if (httpServer) {
    httpServer.close();
    httpServer = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !desktopPrefs.closeToTray) {
    app.quit();
  }
});

app.on('activate', () => {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  } else {
    void bootDesktopApp();
  }
});
