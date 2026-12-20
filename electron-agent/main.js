"use strict";

/**
 * Electron entry point.
 *
 * - Creates the secure BrowserWindow.
 * - Opens a dedicated Google Sign-In window for authentication.
 * - Wires up IPC handlers that proxy renderer requests into auth /
 *   device / metrics services.
 * - Drives the monitor loop and forwards samples to the renderer.
 */

const path = require("path");
const http = require("http");
const { exec } = require("child_process");
const { shell, nativeImage } = require("electron");
const { app, BrowserWindow, ipcMain, dialog, systemPreferences, Notification, Tray, Menu } = require("electron");
const { autoUpdater } = require("electron-updater");

// Disable Edge/Chromium built-in sidebar before app is ready
app.commandLine.appendSwitch("disable-features", "msEdgeSidebarV2,msEdgeSidebar,EdgeSidebar");
app.commandLine.appendSwitch("disable-extensions");

// Register custom protocol for deep linking (vlinked://)
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient("vlinked", process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient("vlinked");
}

// Handle vlinked:// protocol on macOS (must be registered early, before ready)
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

// Handle protocol URL on Windows (single instance)
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on("second-instance", (event, commandLine) => {
    // Someone tried to open vlinked:// while app is running — focus the window
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// Kill any process LISTENING on a specific port (excluding PID 0 and current process)
function killProcessOnPort(port) {
  return new Promise((resolve) => {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum <= 0) {
      resolve();
      return;
    }

    if (process.platform === "win32") {
      exec("netstat -ano -p TCP", { timeout: 3000 }, (err, stdout) => {
        if (err || !stdout) {
          resolve();
          return;
        }
        const pids = new Set();
        const portSuffix = `:${portNum}`;
        for (const rawLine of stdout.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.toUpperCase().startsWith("TCP")) continue;
          const parts = line.split(/\s+/);
          // Columns: Proto, Local Address, Foreign Address, State, PID
          if (parts.length < 5) continue;
          const localAddr = parts[1];
          const state = parts[3].toUpperCase();
          const pid = Number(parts[4]);
          if (state === "LISTENING" && localAddr.endsWith(portSuffix) && Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
            pids.add(pid);
          }
        }
        if (pids.size === 0) {
          resolve();
          return;
        }
        let pending = pids.size;
        for (const pid of pids) {
          exec(`taskkill /PID ${pid} /F`, { timeout: 3000 }, (killErr) => {
            if (killErr) {
              log.info(`Could not kill PID ${pid} on port ${portNum}`, { err: killErr.message });
            } else {
              log.info(`Killed stale listener PID ${pid} on port ${portNum}`);
            }
            pending -= 1;
            if (pending === 0) resolve();
          });
        }
      });
    } else {
      exec(`lsof -tiTCP:${portNum} -sTCP:LISTEN`, { timeout: 3000 }, (err, stdout) => {
        if (err || !stdout) {
          resolve();
          return;
        }
        const pids = stdout
          .split(/\s+/)
          .map((s) => Number(s.trim()))
          .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
        if (pids.length === 0) {
          resolve();
          return;
        }
        exec(`kill -9 ${pids.join(" ")}`, { timeout: 3000 }, () => resolve());
      });
    }
  });
}

const config = require("./core/config");
const monitor = require("./core/monitor");
const firebaseClient = require("./firebase/firebaseClient");
const authService = require("./services/authService");
const deviceService = require("./services/deviceService");
const localApiServer = require("./services/localApiServer");
const { make, getLogs } = require("./utils/logger");
const diagnosticsService = require("./services/diagnosticsService");

const log = make("main");

let mainWindow = null;
let currentTheme = "login";
let isAppQuitting = false;
let isQuitting = false;
let activeAuthAttemptId = 0;
let authServers = [];
let authServerPort = 0;
let activeAppleAuthWindow = null;
let tray = null;
let hasShownTrayNotification = false;

function createTray() {
  if (tray) return;

  try {
    const iconPath = path.join(__dirname, "vorcelogo", "Vlinked.png");
    const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });

    tray = new Tray(icon);
    tray.setToolTip("Vlinked Agent — Monitoring Aktif");

    const contextMenu = Menu.buildFromTemplate([
      {
        label: "Buka Vlinked",
        click: () => {
          if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      { type: "separator" },
      { label: "Status: Aktif Memantau", enabled: false },
      { label: `Versi: v${app.getVersion()}`, enabled: false },
      { type: "separator" },
      {
        label: "Bantuan & Informasi",
        click: () => {
          dialog.showMessageBox({
            type: "info",
            title: "Vlinked Agent",
            message: "Vlinked Agent Berjalan di Latar Belakang",
            detail: "Aplikasi ini memantau aktivitas perangkat sesuai kebijakan perusahaan.\nHanya Admin yang dapat menonaktifkan aplikasi ini.",
          });
        },
      },
      { type: "separator" },
      {
        label: "Keluar & Nonaktifkan Agent (Admin)",
        click: async () => {
          const { response } = await dialog.showMessageBox({
            type: "warning",
            title: "Konfirmasi Menonaktifkan Agent",
            message: "Matikan & Menonaktifkan Vlinked Agent?",
            detail: "Mematikan agent akan menghentikan pengiriman data monitoring ke server perusahaan.\n\nApakah Anda yakin ingin menonaktifkan Vlinked secara lokal?",
            buttons: ["Batal", "Matikan Agent"],
            defaultId: 0,
            cancelId: 0,
          });

          if (response === 1) {
            log.warn("Agent manually stopped by Admin from Tray context menu");
            isQuitting = true;
            isAppQuitting = true;
            try {
              await monitor.stop();
              await deviceService.markOffline();
              await localApiServer.stop();
            } catch (_) {}
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.destroy();
            }
            app.quit();
          }
        },
      },
    ]);

    tray.setContextMenu(contextMenu);

    tray.on("double-click", () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
    log.info("System Tray created successfully");
  } catch (err) {
    log.error("Failed to create System Tray icon", { err: err.message });
  }
}

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildAuthResultHtml({ ok, errorMessage }) {
  const title = ok ? "Login Berhasil" : "Login Gagal";
  const heading = ok ? "Login Berhasil" : "Login Gagal";
  const subtitle = ok
    ? "Akun Anda telah terverifikasi."
    : escapeHtml(errorMessage || "Gagal memverifikasi akun Anda.");
  const iconMarkup = ok
    ? `<div class="check ok"><svg viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></div>`
    : `<div class="check err"><svg viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></div>`;
  const hint = ok
    ? "Atau tab ini akan tertutup otomatis dalam 5 detik"
    : "Silakan kembali ke aplikasi Vlinked untuk melihat detail dan mencoba lagi.";
  const autoCloseScript = ok ? "setTimeout(() => window.close(), 5000);" : "";

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Vlinked - ${title}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #ffffff; display: flex; align-items: center; justify-content: center; height: 100vh; }
    .container { text-align: center; padding: 3rem; max-width: 520px; }
    .check { width: 64px; height: 64px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; margin-bottom: 1.5rem; }
    .check.ok { background: #f0fdf4; }
    .check.err { background: #fef2f2; }
    .check svg { width: 32px; height: 32px; }
    h1 { color: #1a1a1a; font-size: 1.5rem; font-weight: 700; margin-bottom: 0.5rem; }
    p { color: #4b5563; font-size: 0.92rem; line-height: 1.5; margin-bottom: 2rem; word-break: break-word; }
    .btn-open { display: inline-flex; align-items: center; gap: 8px; padding: 12px 28px; background: #5A30FF; color: #ffffff; border: none; border-radius: 8px; font-size: 0.9rem; font-weight: 600; cursor: pointer; text-decoration: none; transition: opacity .15s; }
    .btn-open:hover { opacity: .85; }
    .hint { color: #9ca3af; font-size: 0.78rem; margin-top: 1rem; margin-bottom: 0; }
    .brand { display: inline-flex; align-items: center; gap: 8px; color: #9ca3af; font-size: 0.8rem; margin-top: 2rem; }
  </style>
</head>
<body>
  <div class="container">
    ${iconMarkup}
    <h1>${heading}</h1>
    <p>${subtitle}</p>
    <a href="vlinked://auth-success" class="btn-open" id="btn-open">Buka Vlinked</a>
    <p class="hint">${hint}</p>
    <div class="brand">Vlinked by Vorce</div>
  </div>
  <script>
    document.getElementById('btn-open').addEventListener('click', function() {
      window.location.href = 'vlinked://auth-success';
      setTimeout(() => window.close(), 500);
    });
    ${autoCloseScript}
  </script>
</body>
</html>`;
}

async function closeAuthServers() {
  const serversToClose = authServers;
  authServers = [];
  authServerPort = 0;
  if (!serversToClose.length) return;
  await Promise.all(
    serversToClose.map(
      (srv) =>
        new Promise((resolve) => {
          try {
            if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
            srv.close(() => resolve());
          } catch (_) {
            resolve();
          }
        })
    )
  );
}

function startAuthServer(preferredPort = 0, attemptId = 0) {
  return new Promise(async (resolve, reject) => {
    await closeAuthServers();

    const makeHandler = (boundPort) => async (req, res) => {
      const fullUrl = `http://localhost:${boundPort}${req.url}`;

      if (req.url && req.url.startsWith("/__/auth/handler")) {
        const result = await handleOAuthCallback(fullUrl, attemptId);
        res.writeHead(result.ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(buildAuthResultHtml({ ok: result.ok, errorMessage: result.error }));
        setTimeout(() => {
          if (attemptId === activeAuthAttemptId) {
            closeAuthServers().catch(() => {});
          }
        }, 750);
        return;
      }

      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    };

    const bindHost = (port, host) =>
      new Promise((res, rej) => {
        const srv = http.createServer(makeHandler(port));
        srv.on("error", rej);
        srv.listen(port, host, () => {
          const actual = srv.address()?.port || port;
          res({ server: srv, port: actual });
        });
      });

    const tryListen = async (port, retries = 3) => {
      for (let i = 0; i <= retries; i++) {
        try {
          const primary = await bindHost(port, "127.0.0.1");
          authServers.push(primary.server);
          authServerPort = primary.port;

          // Best-effort IPv6 loopback listener so http://localhost:<port> also works on IPv6-first browsers
          try {
            const ipv6 = await bindHost(primary.port, "::1");
            authServers.push(ipv6.server);
          } catch (v6Err) {
            log.info("IPv6 loopback auth listener skipped", { port: primary.port, err: v6Err.code || v6Err.message });
          }

          log.info("auth callback server listening", { port: primary.port, listeners: authServers.length });
          return primary.port;
        } catch (err) {
          if (err.code === "EADDRINUSE" && i < retries) {
            log.warn(`Port ${port} in use, retrying in 500ms... (${retries - i} retries left)`);
            await new Promise((r) => setTimeout(r, 500));
          } else {
            throw err;
          }
        }
      }
    };

    if (preferredPort !== 0) {
      try {
        const port = await tryListen(preferredPort, 4);
        resolve(port);
        return;
      } catch (err) {
        log.warn(`Could not bind to preferred port ${preferredPort}, trying fallback`, { err: err.message });
      }
    }

    const fallbackPort = 28765;
    try {
      const port = await tryListen(fallbackPort, 2);
      resolve(port);
    } catch (_) {
      try {
        const port = await tryListen(0, 1);
        resolve(port);
      } catch (lastErr) {
        reject(lastErr);
      }
    }
  });
}

// Store session ID for OAuth flow
let currentAuthSessionId = null;

async function fetchGoogleAuthUrl(continueUri) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:createAuthUri?key=${config.firebase.apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        continueUri,
        providerId: "google.com",
        oauthScope: "email profile openid",
        customParameter: { prompt: "select_account" },
      }),
    }
  );
  const data = await res.json();
  if (!res.ok) {
    const msg = data.error?.message || JSON.stringify(data);
    log.error("createAuthUri failed", { status: res.status, msg });
    throw new Error(msg);
  }
  if (!data.authUri) throw new Error("Firebase tidak mengembalikan URL autentikasi.");

  // Store session ID for later use in signInWithIdp
  currentAuthSessionId = data.sessionId;
  log.info("createAuthUri ok", { sessionId: currentAuthSessionId?.slice(0, 10) + "..." });

  return data.authUri;
}

async function fetchAppleAuthUrl(continueUri) {
  // Apple doesn't support localhost redirect - use Firebase auth handler
  const firebaseRedirect = "https://hora-7394b.firebaseapp.com/__/auth/handler";
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:createAuthUri?key=${config.firebase.apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        continueUri: firebaseRedirect,
        providerId: "apple.com",
        oauthScope: "email name",
      }),
    }
  );
  const data = await res.json();
  if (!res.ok) {
    const msg = data.error?.message || JSON.stringify(data);
    log.error("createAuthUri (apple) failed", { status: res.status, msg });
    throw new Error(msg);
  }
  if (!data.authUri) throw new Error("Firebase tidak mengembalikan URL autentikasi Apple.");

  currentAuthSessionId = data.sessionId;
  log.info("createAuthUri (apple) ok", { sessionId: currentAuthSessionId?.slice(0, 10) + "..." });

  return data.authUri;
}

// App icon will use the SVG file - on Windows it falls back to default if not .ico
// For proper Windows icon, convert vorce-logo.svg to .ico externally

function checkAccessibility() {
  if (process.platform !== "darwin") return true;
  return systemPreferences.isTrustedAccessibilityClient(false);
}

function checkAutomation() {
  return new Promise((resolve) => {
    if (process.platform !== "darwin") {
      resolve(true);
      return;
    }
    // Check if we can control System Events via AppleScript without blocking
    exec("osascript -e 'tell application \"System Events\" to get name'", { timeout: 2000 }, (err) => {
      if (err) {
        resolve(false);
      } else {
        resolve(true);
      }
    });
  });
}

function checkScreenRecording() {
  if (process.platform !== "darwin") return true;
  try {
    return systemPreferences.getMediaAccessStatus("screen") === "granted";
  } catch (err) {
    return true;
  }
}

async function checkLocation() {
  if (process.platform !== "darwin") return true;
  try {
    const networkCollector = require("./collectors/networkCollector");
    const net = await networkCollector.collectNetwork();
    if (net.wifi && net.wifi !== "<redacted>") return true;

    const { execSync } = require("child_process");
    let wifiIface = "";
    try {
      const portsOut = execSync("networksetup -listallhardwareports", { timeout: 2000, encoding: "utf8" });
      const lines = portsOut.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes("Wi-Fi") || lines[i].includes("AirPort")) {
          const nextLine = lines[i + 1];
          if (nextLine && nextLine.includes("Device:")) {
            const devMatch = nextLine.match(/Device:\s+(\S+)/);
            if (devMatch) {
              wifiIface = devMatch[1];
              break;
            }
          }
        }
      }
    } catch (_) {}

    if (wifiIface && net.iface === wifiIface) {
      return false;
    }
  } catch (_) {}
  return true;
}

function installUpdate() {
  Promise.all([
    monitor.stop(),
    deviceService.markOffline(),
    localApiServer.stop()
  ]).finally(() => {
    autoUpdater.quitAndInstall();
  });
}

function showInstallDialog(info) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    dialog.showMessageBox(mainWindow, {
      type: "info",
      title: "Pembaruan Tersedia",
      message: `Versi baru (${info.version}) telah diunduh. Hubungkan ulang aplikasi untuk memasang pembaruan sekarang?`,
      buttons: ["Restart Sekarang", "Nanti"],
      defaultId: 0,
      cancelId: 1
    }).then((result) => {
      if (result.response === 0) {
        installUpdate();
      }
    });
  }
}

// Track update state so the renderer can query it
let updateState = {
  status: "idle", // idle | checking | available | not-available | downloading | ready | error
  version: null,
  progress: null,
  error: null,
};

let downloadNotification = null;
let lastNotificationProgress = -1;

function broadcastUpdateStatus() {
  broadcast("update:status", { ...updateState, currentVersion: app.getVersion() });
}

function setupAutoUpdater() {
  // Log update progress using the custom logger
  autoUpdater.logger = log;

  // Disable automatic downloading of updates to prompt the user first
  autoUpdater.autoDownload = false;

  // Set the update feed URL programmatically because building with '--publish never'
  // prevents electron-builder from generating and packaging app-update.yml.
  try {
    autoUpdater.setFeedURL({
      provider: "github",
      owner: "hellyoshaqiqie17",
      repo: "vorce-electron",
      vPrefixedTagName: true,
      tagNamePrefix: "v"
    });
  } catch (err) {
    log.error("Failed to set feed URL programmatically:", err.message);
  }

  // Listen to update events
  autoUpdater.on("checking-for-update", () => {
    log.info("Checking for update...");
    updateState = { status: "checking", version: null, progress: null, error: null };
    broadcastUpdateStatus();
  });

  autoUpdater.on("update-available", (info) => {
    log.info("Update available:", info);
    updateState = { status: "available", version: info.version, progress: null, error: null };
    broadcastUpdateStatus();
    if (Notification.isSupported()) {
      new Notification({
        title: "Vlinked — Pembaruan Tersedia",
        body: `Mengunduh versi baru (${info.version}) di latar belakang...`,
        silent: true
      }).show();
    }
  });

  autoUpdater.on("update-not-available", (info) => {
    log.info("Update not available.");
    updateState = { status: "not-available", version: info.version, progress: null, error: null };
    broadcastUpdateStatus();
    if (downloadNotification) {
      downloadNotification.close();
      downloadNotification = null;
    }
    lastNotificationProgress = -1;
  });

  autoUpdater.on("error", (err) => {
    log.error("Error in auto-updater:", err ? err.message : err);
    updateState = { ...updateState, status: "error", error: err ? err.message : "Unknown error" };
    broadcastUpdateStatus();
    if (downloadNotification) {
      downloadNotification.close();
      downloadNotification = null;
    }
    lastNotificationProgress = -1;
  });

  autoUpdater.on("download-progress", (progressObj) => {
    const percent = Math.round(progressObj.percent);
    log.info(`Download speed: ${progressObj.bytesPerSecond} - Downloaded ${percent}%`);
    updateState = { ...updateState, status: "downloading", progress: percent };
    broadcastUpdateStatus();

    // Throttled notification update to avoid notification spam
    if (percent - lastNotificationProgress >= 10 || percent === 100) {
      lastNotificationProgress = percent;
      if (Notification.isSupported()) {
        if (downloadNotification) {
          downloadNotification.close();
        }
        downloadNotification = new Notification({
          title: "Vlinked — Sedang Mengunduh",
          body: `Sedang mengunduh pembaruan: ${percent}% selesai.`,
          silent: true
        });
        downloadNotification.show();
      }
    }
  });

  autoUpdater.on("update-downloaded", (info) => {
    log.info("Update downloaded:", info);
    updateState = { status: "ready", version: info.version, progress: 100, error: null };
    broadcastUpdateStatus();
    
    if (downloadNotification) {
      downloadNotification.close();
      downloadNotification = null;
    }
    lastNotificationProgress = -1;

    if (Notification.isSupported()) {
      const notif = new Notification({
        title: "Vlinked — Pembaruan Siap Dipasang",
        body: `Versi baru (${info.version}) telah selesai diunduh. Klik untuk memasang sekarang.`
      });
      notif.show();
      notif.on("click", () => {
        installUpdate();
      });
    }
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1180,
    minHeight: 760,
    title: "Vlinked",
    icon: path.join(__dirname, "vorcelogo", "Vlinked.png"),
    show: false,
    frame: false,
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: "rgba(0, 0, 0, 0)",
      symbolColor: "#ffffff",
      height: 36,
    },
    autoHideMenuBar: true,
    backgroundColor: "#f8f9fb",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow.maximize();
    mainWindow.webContents.setZoomFactor(0.85);
    mainWindow.show();

    // Setup auto updater and check for updates
    setupAutoUpdater();
    if (app.isPackaged) {
      autoUpdater.checkForUpdatesAndNotify();
    } else {
      log.info("App is in development mode - skipping auto-update check (simulating up-to-date state in UI)");
      setTimeout(() => {
        updateState = { status: "not-available", version: app.getVersion(), progress: null, error: null };
        broadcastUpdateStatus();
      }, 2000);
    }
  });

  mainWindow.on("close", async (e) => {
    if (isQuitting || isAppQuitting) return;

    e.preventDefault();
    mainWindow.hide();

    if (!hasShownTrayNotification) {
      hasShownTrayNotification = true;
      if (Notification.isSupported()) {
        new Notification({
          title: "Vlinked Agent Tetap Aktif",
          body: "Aplikasi berjalan di latar belakang (System Tray). Monitoring & kontrol perangkat tetap berjalan.",
          silent: false,
        }).show();
      }
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  if (process.platform === "darwin") {
    const hasAccessibility = checkAccessibility();
    const hasScreenRecording = checkScreenRecording();
    Promise.all([checkAutomation(), checkLocation()]).then(([hasAutomation, hasLocation]) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (hasAccessibility && hasAutomation && hasScreenRecording && hasLocation) {
        mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
      } else {
        mainWindow.loadFile(path.join(__dirname, "renderer", "permissions.html"));
      }
    });
  } else {
    mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
  }

  // Hide any Edge/Chromium sidebar overlay after page loads
  mainWindow.webContents.on("dom-ready", () => {
    mainWindow.webContents.insertCSS(
      ".__ms-edge-sidebar, .edge-sidebar, [data-testid='sidebar'], #sidebar-container, .sidebar-container, #edge-sidebar { display: none !important; width: 0 !important; visibility: hidden !important; }"
    );
  });

  // Enable zoom shortcuts (Ctrl+Plus/Minus/0)
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.control && input.type === "keyDown") {
      if (input.key === "=" || input.key === "+") {
        event.preventDefault();
        const currentZoom = mainWindow.webContents.getZoomLevel();
        mainWindow.webContents.setZoomLevel(Math.min(currentZoom + 1, 5)); // Max zoom ~300%
      } else if (input.key === "-") {
        event.preventDefault();
        const currentZoom = mainWindow.webContents.getZoomLevel();
        mainWindow.webContents.setZoomLevel(Math.max(currentZoom - 1, -5)); // Min zoom ~33%
      } else if (input.key === "0") {
        event.preventDefault();
        mainWindow.webContents.setZoomLevel(0); // Reset to 100%
      }
    }
  });
}

function broadcast(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

/**
 * IMPORTANT: Firebase/Google Cloud Console Setup Required
 *
 * 1. Go to https://console.cloud.google.com/apis/credentials
 * 2. Find the OAuth 2.0 Client ID for your Firebase project (hora-7394b)
 * 3. Add to "Authorized redirect URIs": http://localhost:8765/__/auth/handler
 * 4. Save and wait 5 minutes for propagation
 *
 * Without this, you'll get "redirect_uri_mismatch" error.
 */
const AUTH_CALLBACK_PORT = 8765;

async function openGoogleAuthInBrowser() {
  const attemptId = ++activeAuthAttemptId;
  try {
    await startExternalBrowserOAuth(attemptId);
    return { ok: true };
  } catch (err) {
    log.error("external oauth flow failed", { err: err.message });
    const isRedirectMismatch = err.message?.toLowerCase().includes("redirect_uri") ||
                               err.message?.toLowerCase().includes("mismatch");
    if (isRedirectMismatch) {
      const actualPort = authServerPort || AUTH_CALLBACK_PORT;
      dialog.showErrorBox(
        "Vlinked Auth Setup Required",
        "Error: redirect_uri_mismatch\n\n" +
        "Anda perlu menambahkan localhost ke Authorized Redirect URIs:\n\n" +
        "1. Buka https://console.cloud.google.com/apis/credentials\n" +
        "2. Cari OAuth 2.0 Client ID untuk project hora-7394b\n" +
        "3. Tambahkan ke 'Authorized Redirect URIs':\n" +
        `   http://localhost:${actualPort}/__/auth/handler\n\n` +
        "4. Save dan tunggu 5 menit, lalu coba lagi."
      );
    }
    if (attemptId === activeAuthAttemptId) {
      broadcast("auth:login-error", { error: err.message || "Gagal membuka login Google." });
    }
    await closeAuthServers();
    return { ok: false, error: err.message || "Gagal membuka login Google." };
  }
}

async function startExternalBrowserOAuth(attemptId) {
  await closeAuthServers();

  // Safely stop any stale listener holding the preferred callback port
  await killProcessOnPort(AUTH_CALLBACK_PORT);
  await new Promise((r) => setTimeout(r, 150));

  const port = await startAuthServer(AUTH_CALLBACK_PORT, attemptId);
  const continueUri = `http://localhost:${port}/__/auth/handler`;

  const authUri = await fetchGoogleAuthUrl(continueUri);
  if (attemptId !== activeAuthAttemptId) {
    await closeAuthServers();
    return;
  }
  log.info("opening external browser for oauth", { uri: authUri.slice(0, 80) + "..." });

  await shell.openExternal(authUri);
}

async function startExternalBrowserAppleOAuth(attemptId) {
  if (activeAppleAuthWindow && !activeAppleAuthWindow.isDestroyed()) {
    activeAppleAuthWindow.close();
    activeAppleAuthWindow = null;
  }

  const firebaseRedirect = "https://hora-7394b.firebaseapp.com/__/auth/handler";
  
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:createAuthUri?key=${config.firebase.apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        continueUri: firebaseRedirect,
        providerId: "apple.com",
        oauthScope: "email name",
      }),
    }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || "Failed to get Apple auth URL");
  if (!data.authUri) throw new Error("Firebase tidak mengembalikan URL autentikasi Apple.");
  if (attemptId !== activeAuthAttemptId) return;

  currentAuthSessionId = data.sessionId;
  log.info("apple auth uri ready", { sessionId: currentAuthSessionId?.slice(0, 10) + "..." });

  const authWindow = new BrowserWindow({
    width: 600,
    height: 700,
    title: "Sign in with Apple",
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });
  activeAppleAuthWindow = authWindow;

  let appleHandled = false;
  const finishAppleCallback = async (url, event) => {
    if (appleHandled || attemptId !== activeAuthAttemptId) return;
    if (!url.includes("/__/auth/handler") && !url.includes("/__/auth/action")) return;

    let urlObj;
    try {
      urlObj = new URL(url);
    } catch (_) {
      return;
    }

    const oauthErr = urlObj.searchParams.get("error");
    const code = urlObj.searchParams.get("code");
    if (!code && !oauthErr) return;

    appleHandled = true;
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    if (!authWindow.isDestroyed()) authWindow.close();

    try {
      if (oauthErr) {
        throw new Error(urlObj.searchParams.get("error_description") || `Login Apple dibatalkan (${oauthErr}).`);
      }
      const authPayload = await exchangeCodeForToken(code, url);
      const session = await authService.loginWithGoogle(authPayload);
      if (attemptId === activeAuthAttemptId) {
        broadcast("auth:login-success", session);
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      }
    } catch (err) {
      log.error("apple auth callback failed", { err: err.message });
      if (attemptId === activeAuthAttemptId) {
        broadcast("auth:login-error", { error: err.message || "Apple login gagal." });
      }
    }
  };

  authWindow.loadURL(data.authUri);
  authWindow.webContents.on("will-redirect", (event, url) => finishAppleCallback(url, event));
  authWindow.webContents.on("did-navigate", (_event, url) => finishAppleCallback(url, null));

  authWindow.on("closed", () => {
    if (activeAppleAuthWindow === authWindow) activeAppleAuthWindow = null;
    if (!appleHandled && attemptId === activeAuthAttemptId) {
      broadcast("auth:login-error", { error: "Login Apple dibatalkan." });
    }
  });
}

async function openAppleAuthInBrowser() {
  const attemptId = ++activeAuthAttemptId;
  try {
    await startExternalBrowserAppleOAuth(attemptId);
    return { ok: true };
  } catch (err) {
    log.error("apple oauth flow failed", { err: err.message });
    if (attemptId === activeAuthAttemptId) {
      broadcast("auth:login-error", { error: err.message || "Apple login gagal." });
    }
    return { ok: false, error: err.message || "Apple login gagal." };
  }
}

async function cancelPendingAuth() {
  activeAuthAttemptId += 1;
  currentAuthSessionId = null;
  if (activeAppleAuthWindow && !activeAppleAuthWindow.isDestroyed()) {
    activeAppleAuthWindow.close();
    activeAppleAuthWindow = null;
  }
  await closeAuthServers();
}

async function exchangeCodeForToken(code, redirectUri) {
  if (!currentAuthSessionId) {
    throw new Error("Session ID autentikasi tidak tersedia atau kedaluwarsa. Silakan coba login lagi.");
  }

  let effectiveRequestUri = redirectUri;
  if (code && !String(redirectUri).includes("code=")) {
    const sep = String(redirectUri).includes("?") ? "&" : "?";
    effectiveRequestUri = `${redirectUri}${sep}code=${encodeURIComponent(code)}`;
  }

  // Exchange OAuth authorization code for Firebase ID token using sessionId
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=${config.firebase.apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestUri: effectiveRequestUri,
        sessionId: currentAuthSessionId,
        returnSecureToken: true,
        returnIdpCredential: true,
      }),
    }
  );
  const data = await res.json();
  if (!res.ok || data.error) {
    const msg = data.error?.message || JSON.stringify(data);
    log.error("signInWithIdp failed", { msg });
    throw new Error(msg || "Gagal menukar code dengan token");
  }

  // Clear session ID after successful use
  currentAuthSessionId = null;

  if (!data.idToken) {
    throw new Error("Server tidak mengembalikan ID token");
  }

  return {
    idToken: data.idToken,
    refreshToken: data.refreshToken || "",
    localId: data.localId || "",
    email: data.email || "",
    displayName: data.displayName || "",
    oauthIdToken: data.oauthIdToken || "",
    oauthAccessToken: data.oauthAccessToken || "",
  };
}

async function handleOAuthCallback(url, attemptId = activeAuthAttemptId) {
  log.info("oauth callback received", { url: url.split("?")[0] });

  try {
    if (attemptId && attemptId !== activeAuthAttemptId) {
      return { ok: false, error: "Sesi login ini sudah digantikan oleh percobaan baru." };
    }

    const urlObj = new URL(url);
    const params = new URLSearchParams(urlObj.search);

    const oauthError = params.get("error");
    if (oauthError) {
      const desc = params.get("error_description") || oauthError;
      throw new Error(`Autentikasi Google dibatalkan atau ditolak (${desc}).`);
    }

    const code = params.get("code");
    if (!code) {
      const paramKeys = Array.from(params.keys()).join(", ");
      log.error("no auth code found in callback", { paramKeys });
      throw new Error(`Kode autentikasi tidak ditemukan di callback (${paramKeys || "kosong"}).`);
    }

    log.info("auth code received, exchanging for token");

    const authPayload = await exchangeCodeForToken(code, url);
    log.info("token received", { idToken: authPayload.idToken.slice(0, 20) + "..." });

    const session = await authService.loginWithGoogle(authPayload);
    if (attemptId && attemptId !== activeAuthAttemptId) {
      return { ok: false, error: "Sesi login dibatalkan." };
    }

    broadcast("auth:login-success", session);

    // Bring app to foreground immediately after successful login
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      mainWindow.flashFrame(false);
    }
    return { ok: true, session };
  } catch (err) {
    log.warn("oauth callback failed", { err: err.message });
    if (!attemptId || attemptId === activeAuthAttemptId) {
      broadcast("auth:login-error", { error: err.message || "Gagal memproses login Google." });
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    }
    return { ok: false, error: err.message || "Gagal memproses login Google." };
  }
}

function openMacPreferences(url) {
  if (process.platform !== "darwin") return;
  log.info("Opening macOS system preferences via exec open", { url });
  exec(`open "${url}"`, (err) => {
    if (err) {
      log.error("Failed to open macOS preferences via exec open", { err: err.message });
      shell.openExternal(url).catch((ex) => {
        log.error("Failed to open macOS preferences via shell.openExternal fallback", { err: ex.message });
      });
    }
  });
}

function setupIpc() {
  ipcMain.handle("auth:open-google", async () => {
    return await openGoogleAuthInBrowser();
  });

  ipcMain.handle("auth:open-apple", async () => {
    return await openAppleAuthInBrowser();
  });

  ipcMain.handle("auth:cancel", async () => {
    await cancelPendingAuth();
    return { ok: true };
  });

  ipcMain.handle("auth:logout", async () => {
    await cancelPendingAuth();
    await monitor.stop();
    broadcast("monitor:status-changed", { running: false });
    await authService.logout();
    return { ok: true };
  });

  ipcMain.handle("auth:session", async () => {
    try {
      await firebaseClient.getAuthReadyPromise();
      const session = await authService.getSession();
      return {
        ok: true,
        data: session,
      };
    } catch (err) {
      log.warn("getAuthReadyPromise / getSession failed", { err: err.message });
      return {
        ok: false,
        error: err.message,
      };
    }
  });

  ipcMain.handle("device:register", async () => {
    try {
      const out = await deviceService.ensureRegistered();
      return { ok: true, data: out };
    } catch (err) {
      log.warn("device register failed", { err: err.message });
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("monitor:start", async () => {
    try {
      if (!authService.isLoggedIn()) {
        return { ok: false, error: "Belum login." };
      }
      const { deviceId, info, error } = await deviceService.ensureRegistered();

      // Broadcast device info to renderer for display
      if (info) {
        broadcast("device:info", { deviceId, info, error, intervalMs: config.metricsIntervalMs });
      }

      monitor.start({
        onSample: (sample) => broadcast("monitor:sample", sample),
      });
      broadcast("monitor:status-changed", { running: true });
      return { ok: true, deviceId, error, intervalMs: config.metricsIntervalMs };
    } catch (err) {
      log.error("monitor start failed", { err: err.message });
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("monitor:stop", async () => {
    await monitor.stop();
    await deviceService.markOffline();
    broadcast("monitor:status-changed", { running: false });
    return { ok: true };
  });

  ipcMain.handle("monitor:status", () => ({
    ok: true,
    data: {
      running: monitor.isRunning(),
      intervalMs: config.metricsIntervalMs,
      deviceId: deviceService.getDeviceId(),
    },
  }));

  ipcMain.handle("device:get-history", async () => {
    try {
      const state = deviceService.getRegistrationState();
      if (!state?.deviceId || !state?.binding?.companyId) {
        return { ok: false, error: "Device belum teregistrasi." };
      }
      const { getDoc } = require("firebase/firestore/lite");
      const monitoringStore = require("./services/firestoreMonitoringStore");
      const docRef = monitoringStore.getDeviceRef(state.binding.companyId, state.deviceId);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        const data = snap.data();
        return {
          ok: true,
          data: {
            cpuHistory: data.cpuHistory || [],
            ramHistory: data.ramHistory || [],
            gpuHistory: data.gpuHistory || [],
            ssdHistory: data.ssdHistory || [],
          }
        };
      }
      return { ok: true, data: { cpuHistory: [], ramHistory: [], gpuHistory: [], ssdHistory: [] } };
    } catch (err) {
      log.error("Failed to get device history", { err: err.message });
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("permissions:check", async (event, rendererLocationStatus) => {
    const accessibility = checkAccessibility();
    const automation = await checkAutomation();
    const screenRecording = checkScreenRecording();
    const location = rendererLocationStatus !== undefined ? rendererLocationStatus : await checkLocation();
    const ok = accessibility && automation && screenRecording && location;
    
    if (ok && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
    }
    
    return { ok, accessibility, automation, screenRecording, location };
  });

  ipcMain.handle("permissions:bypass", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
    }
    return { ok: true };
  });

  ipcMain.handle("permissions:request-accessibility", () => {
    openMacPreferences("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
    return { ok: true };
  });

  ipcMain.handle("permissions:request-automation", () => {
    openMacPreferences("x-apple.systempreferences:com.apple.preference.security?Privacy_Automation");
    return { ok: true };
  });

  ipcMain.handle("permissions:request-screen-recording", async () => {
    if (process.platform === "darwin") {
      const { desktopCapturer } = require("electron");
      try {
        await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } });
      } catch (err) {
        log.error("Failed to trigger screen recording prompt", { err: err.message });
      }
      openMacPreferences("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture");
    }
    return { ok: true };
  });

  ipcMain.handle("permissions:request-location", () => {
    openMacPreferences("x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices");
    return { ok: true };
  });

  ipcMain.handle("app:get-version", () => {
    return {
      ok: true,
      data: {
        currentVersion: app.getVersion(),
        updateState: { ...updateState },
      },
    };
  });

  ipcMain.handle("app:check-update", async () => {
    if (app.isPackaged) {
      try {
        await autoUpdater.checkForUpdatesAndNotify();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    } else {
      // In development mode, simulate checking for 1.5 seconds, then state becomes "available" (latest version)
      updateState = { status: "checking", version: null, progress: null, error: null };
      broadcastUpdateStatus();
      setTimeout(() => {
        updateState = { status: "available", version: "1.0.9", progress: null, error: null };
        broadcastUpdateStatus();
      }, 1500);
      return { ok: true };
    }
  });

  ipcMain.handle("app:download-update", async () => {
    if (app.isPackaged) {
      try {
        await autoUpdater.downloadUpdate();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    } else {
      // In development mode, simulate downloading progress
      let pct = 0;
      updateState = { status: "downloading", version: "1.0.9", progress: pct, error: null };
      broadcastUpdateStatus();
      const interval = setInterval(() => {
        pct += 10;
        if (pct >= 100) {
          clearInterval(interval);
          updateState = { status: "ready", version: "1.0.9", progress: 100, error: null };
          broadcastUpdateStatus();
        } else {
          updateState = { status: "downloading", version: "1.0.9", progress: pct, error: null };
          broadcastUpdateStatus();
        }
      }, 300);
      return { ok: true };
    }
  });

  ipcMain.handle("app:install-update", () => {
    if (app.isPackaged) {
      installUpdate();
    } else {
      log.info("Simulating app install - quitting");
      app.quit();
    }
    return { ok: true };
  });

  ipcMain.handle("app:confirm-close", async () => {
    isQuitting = true;
    try {
      log.info("App close confirmed, running cleanup...");
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
      }
      await monitor.stop();
      await deviceService.markOffline();
      await localApiServer.stop();
    } catch (err) {
      log.error("Error during app close cleanup", { err: err.message });
    } finally {
      app.quit();
    }
    return { ok: true };
  });

  ipcMain.handle("titlebar:dim", (event, dim) => {
    if (mainWindow && !mainWindow.isDestroyed() && process.platform === "win32" && mainWindow.setTitleBarOverlay) {
      try {
        if (dim) {
          if (currentTheme === "login") {
            mainWindow.setTitleBarOverlay({
              color: "rgba(0, 0, 0, 0)",
              symbolColor: "rgba(255, 255, 255, 0.6)"
            });
          } else {
            mainWindow.setTitleBarOverlay({
              color: "#f8f9fb",
              symbolColor: "#8a8a8a"
            });
          }
        } else {
          if (currentTheme === "login") {
            mainWindow.setTitleBarOverlay({
              color: "rgba(0, 0, 0, 0)",
              symbolColor: "#ffffff"
            });
          } else {
            mainWindow.setTitleBarOverlay({
              color: "#f8f9fb",
              symbolColor: "#1a1a1a"
            });
          }
        }
      } catch (err) {
        log.error("Failed to set title bar overlay color dynamically", { err: err.message });
      }
    }
    return { ok: true };
  });

  ipcMain.handle("titlebar:set-theme", (event, theme) => {
    currentTheme = theme;
    if (mainWindow && !mainWindow.isDestroyed() && process.platform === "win32" && mainWindow.setTitleBarOverlay) {
      try {
        if (theme === "login") {
          mainWindow.setTitleBarOverlay({
            color: "rgba(0, 0, 0, 0)",
            symbolColor: "#ffffff"
          });
        } else {
          mainWindow.setTitleBarOverlay({
            color: "#f8f9fb",
            symbolColor: "#1a1a1a"
          });
        }
      } catch (err) {
        log.error("Failed to set title bar overlay theme", { err: err.message });
      }
    }
    return { ok: true };
  });

  ipcMain.handle("diagnostics:get-report", async (event, rendererLocationStatus) => {
    return await diagnosticsService.getReport(rendererLocationStatus, deviceService, authService, monitor);
  });

  ipcMain.handle("diagnostics:get-logs", async (event, filters) => {
    const { search = "", level = "ALL" } = filters || {};
    let allLogs = getLogs();
    
    if (level && level !== "ALL") {
      allLogs = allLogs.filter(l => l.level === level.toUpperCase());
    }
    
    if (search && search.trim() !== "") {
      const q = search.toLowerCase();
      allLogs = allLogs.filter(l => 
        l.message.toLowerCase().includes(q) || 
        l.module.toLowerCase().includes(q)
      );
    }
    
    return allLogs;
  });

  ipcMain.handle("diagnostics:export-report", async (event, rendererLocationStatus) => {
    const report = await diagnosticsService.getReport(rendererLocationStatus, deviceService, authService, monitor);
    
    const { filePath } = await dialog.showSaveDialog(mainWindow, {
      title: "Export Diagnostic Report",
      defaultPath: path.join(app.getPath("downloads"), "diagnostics.json"),
      filters: [
        { name: "JSON Files", extensions: ["json"] }
      ]
    });

    if (filePath) {
      const fs = require("fs");
      fs.writeFileSync(filePath, JSON.stringify(report, null, 2), "utf8");
      log.info("Diagnostics report exported", { filePath });
      return { ok: true, filePath };
    }
    return { ok: false, error: "Dibatalkan oleh user." };
  });
}

// Cleanup on app quit
app.on("before-quit", async () => {
  isAppQuitting = true;
  await closeAuthServers();
});

app.whenReady().then(async () => {
  log.info("agent starting", {
    apiBaseUrl: config.apiBaseUrl,
    intervalMs: config.metricsIntervalMs,
  });

  if (process.platform === "win32" || process.platform === "darwin") {
    if (process.platform === "win32") {
      app.setAppUserModelId("com.vlinked.vlinked");
    }
    try {
      app.setLoginItemSettings({
        openAtLogin: true,
        openAsHidden: true,
      });
      log.info("openAtLogin configured successfully for auto-start", { platform: process.platform });
    } catch (err) {
      log.warn("Failed to set openAtLogin settings", { err: err.message });
    }
  }

  await localApiServer.start();
  setupIpc();
  createWindow();
  createTray();

  // Proactively restore session and auto-start background monitoring at boot
  (async () => {
    try {
      await firebaseClient.getAuthReadyPromise();
      if (authService.isLoggedIn()) {
        const session = await authService.getSession();
        log.info("Auto-login session restored on startup", { email: session?.email, companyId: session?.companyId });
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.webContents.isLoading()) {
            mainWindow.webContents.once("did-finish-load", () => broadcast("auth:login-success", session));
          } else {
            broadcast("auth:login-success", session);
          }
        }
        if (!monitor.isRunning()) {
          const { deviceId, info, error } = await deviceService.ensureRegistered();
          if (info) {
            broadcast("device:info", { deviceId, info, error, intervalMs: config.metricsIntervalMs });
          }
          monitor.start({
            onSample: (sample) => broadcast("monitor:sample", sample),
          });
          broadcast("monitor:status-changed", { running: true });
        }
      }
    } catch (err) {
      log.warn("Startup auto-login / auto-monitor check warning", { err: err.message });
    }
  })();

  const realtimePresenceStore = require("./services/realtimePresenceStore");
  realtimePresenceStore.setRemoteQuitHandler(async () => {
    log.warn("Executing remote quit command from Web Admin");
    isQuitting = true;
    isAppQuitting = true;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
    app.quit();
  });

  diagnosticsService.runStartupAudit(deviceService, authService, monitor);

  if (process.platform === "darwin") {
    try {
      const iconPath = path.join(__dirname, "vorcelogo", "Vlinked.png");
      const image = nativeImage.createFromPath(iconPath);
      if (!image.isEmpty()) {
        app.dock.setIcon(image);
      } else {
        log.warn("macOS dock icon image is empty or not found at path", { iconPath });
      }
    } catch (err) {
      log.error("Failed to set macOS dock icon", { err: err.message });
    }
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", async () => {
  // Do NOT quit app when windows are closed — stay alive in system tray!
  log.info("All windows closed; keeping background agent running in System Tray");
});

app.on("before-quit", async () => {
  await monitor.stop();
  await deviceService.markOffline();
  await localApiServer.stop();
  await closeAuthServers();
});

