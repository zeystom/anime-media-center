import { app, BrowserWindow, ipcMain, screen } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { applyWindowAppDetails, KAIKO_APP_ID, resolveWindowIconPath } from './appIdentity';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const startupApp = app as typeof app & {
  __kaikoStartupSplash?: BrowserWindow;
  __kaikoStartupShownAt?: number;
  __kaikoSplashLoadedApp?: boolean;
  __kaikoBackendReadyPromise?: Promise<void>;
  __kaikoMarkBackendReady?: () => void;
  __kaikoUserMinimized?: boolean;
};

// These need to be registered before app readiness. Keep Chromium's startup
// and rendering configuration in the lightweight entry point.
app.commandLine.appendSwitch('disable-direct-composition-video-overlays');
app.commandLine.appendSwitch('disable-features', 'DirectCompositionVideoOverlays');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Electron inherits its executable name in the Windows taskbar context menu
// during development unless the branded app name/AUMID are set before startup.
app.setName('Kaiko');
if (process.platform === 'win32') {
  app.setAppUserModelId(KAIKO_APP_ID);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const visibleWindow = BrowserWindow.getAllWindows().find((window) => !window.isDestroyed());
    if (!visibleWindow) return;
    if (visibleWindow.isMinimized()) visibleWindow.restore();
    if (!visibleWindow.isVisible()) visibleWindow.show();
    visibleWindow.focus();
  });

  app.whenReady().then(async () => {
    if (process.platform === 'win32') {
      app.setAppUserModelId(KAIKO_APP_ID);
    }

    const icon = resolveWindowIconPath(__dirname);
    const { x, y, width, height } = screen.getPrimaryDisplay().workArea;
    const restoredWidth = Math.max(1024, Math.min(1400, Math.round(width * 0.82)));
    const restoredHeight = Math.max(700, Math.min(900, Math.round(height * 0.84)));
    const restoredX = Math.round(x + (width - restoredWidth) / 2);
    const restoredY = Math.round(y + (height - restoredHeight) / 2);
    const splashPath = app.isPackaged
      ? path.join(__dirname, '../dist/kaiko-splash.html')
      : path.join(app.getAppPath(), 'public/kaiko-splash.html');

    const splash = new BrowserWindow({
      x,
      y,
      width,
      height,
      minWidth: 1024,
      minHeight: 700,
      show: false,
      paintWhenInitiallyHidden: true,
      opacity: 0,
      backgroundColor: '#07060a',
      title: 'Kaiko',
      icon,
      autoHideMenuBar: true,
      titleBarStyle: 'hidden',
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: false,
        backgroundThrottling: false,
      },
    });
    applyWindowAppDetails(splash, __dirname);
    splash.setMenu(null);
    splash.removeMenu();
    // Maximize while opacity is 0 so Windows 11's open/maximize animation finishes invisibly.
    splash.maximize();

    startupApp.__kaikoUserMinimized = false;
    let hasRestoredBounds = false;
    const applyInitialRestoredBounds = () => {
      if (hasRestoredBounds || splash.isDestroyed() || splash.isMaximized() || splash.isMinimized()) return;
      hasRestoredBounds = true;
      splash.setBounds({
        x: restoredX,
        y: restoredY,
        width: restoredWidth,
        height: restoredHeight,
      });
    };

    let markBackendReady!: () => void;
    const backendReadyPromise = new Promise<void>((resolve) => {
      markBackendReady = resolve;
    });
    startupApp.__kaikoBackendReadyPromise = backendReadyPromise;
    startupApp.__kaikoMarkBackendReady = markBackendReady;
    ipcMain.handle('startup:wait-ready', () => backendReadyPromise);

    // Register controls before loading the startup page so they remain live
    // even while the heavier application modules are still initializing.
    ipcMain.handle('window:minimize', () => {
      startupApp.__kaikoUserMinimized = true;
      if (!splash.isDestroyed()) splash.minimize();
    });
    ipcMain.handle('window:toggle-maximize', () => {
      if (splash.isDestroyed()) return false;
      if (splash.isMaximized()) {
        splash.unmaximize();
        applyInitialRestoredBounds();
      } else {
        splash.maximize();
      }
      return splash.isMaximized();
    });
    ipcMain.handle('window:close', () => {
      if (!splash.isDestroyed()) splash.close();
    });
    ipcMain.handle('window:is-maximized', () => !splash.isDestroyed() && splash.isMaximized());
    const emitMaximizeState = () => {
      if (!splash.isDestroyed()) splash.webContents.send('window:maximized-change', splash.isMaximized());
    };
    splash.on('minimize', () => {
      startupApp.__kaikoUserMinimized = true;
    });
    splash.on('restore', () => {
      startupApp.__kaikoUserMinimized = false;
    });
    splash.on('maximize', () => {
      startupApp.__kaikoUserMinimized = false;
      emitMaximizeState();
    });
    splash.on('unmaximize', () => {
      applyInitialRestoredBounds();
      emitMaximizeState();
    });

    startupApp.__kaikoStartupSplash = splash;

    let splashRevealed = false;
    let resolveSplashShown!: () => void;
    const splashShownPromise = new Promise<void>((resolve) => {
      resolveSplashShown = resolve;
    });

    const revealSplash = () => {
      if (splashRevealed) return;
      splashRevealed = true;
      if (splash.isDestroyed()) {
        resolveSplashShown();
        return;
      }
      if (!startupApp.__kaikoUserMinimized) {
        if (!splash.isMaximized()) splash.maximize();
        if (!splash.isVisible()) splash.show();
        if (splash.isMinimized()) splash.restore();
        splash.setOpacity(1);
        if (process.platform === 'win32') {
          splash.setAlwaysOnTop(true);
          splash.focus();
          splash.moveTop();
          splash.setAlwaysOnTop(false);
        }
      } else {
        splash.setOpacity(1);
      }
      startupApp.__kaikoStartupShownAt = Date.now();
      resolveSplashShown();
    };

    splash.once('closed', resolveSplashShown);
    const fallbackRevealTimer = setTimeout(revealSplash, 900);

    // This is the app's only native window. Load index.html directly once so
    // the inline preboot splash runs uninterrupted on the GPU compositor while
    // main-process IPC handlers finish initializing in the background.
    try {
      if (process.env.VITE_DEV_SERVER_URL) {
        await splash.loadURL(process.env.VITE_DEV_SERVER_URL);
      } else {
        await splash.loadFile(path.join(__dirname, '../dist/index.html'));
      }
      startupApp.__kaikoSplashLoadedApp = true;
    } catch (error) {
      console.error('[Electron] Could not load app entry directly, falling back to splash:', error);
      startupApp.__kaikoSplashLoadedApp = false;
      try {
        await splash.loadFile(splashPath);
      } catch (fallbackError) {
        console.error('[Electron] Could not load fallback startup splash:', fallbackError);
      }
    }

    // Show while still at opacity 0 so DWM latches the maximized swapchain invisibly
    // before Chromium commits and settles the dark splash frame.
    if (!splash.isDestroyed() && !startupApp.__kaikoUserMinimized && !splash.isVisible()) {
      splash.show();
    }

    await Promise.race([
      splash.webContents
        .executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))))')
        .catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 250)),
    ]);
    revealSplash();
    await splashShownPromise;
    clearTimeout(fallbackRevealTimer);

    // Heavy application imports begin only after the painted splash window is visible.
    try {
      await import('./main');
    } catch (error) {
      console.error('[Electron] Failed to start Kaiko:', error);
    } finally {
      markBackendReady();
    }
  });
}
