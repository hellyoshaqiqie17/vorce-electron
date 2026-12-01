"use strict";

const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const { make } = require("./logger");

const log = make("deviceControl");

const CG_SESSION_PATH =
  "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession";

function tryLoadWifiNative() {
  try {
    return require("wifi-native");
  } catch (_) {
    try {
      return require("../native");
    } catch (_) {
      return null;
    }
  }
}

function lockMacFallbackViaSystemEventsAndSleep() {
  // Layer 3: AppleScript keystroke Ctrl+Cmd+Q via System Events (uses Automation/Accessibility)
  const cmdKeystroke =
    "osascript -e 'tell application \"System Events\" to keystroke \"q\" using {control down, command down}'";
  childProcess.exec(cmdKeystroke, { timeout: 4000 }, (err) => {
    if (!err) {
      log.info("macOS screen locked via System Events keystroke Ctrl+Cmd+Q");
      return;
    }
    log.warn("System Events keystroke Ctrl+Cmd+Q failed, trying key code 12...", {
      err: err.message,
    });

    const cmdKeyCode =
      "osascript -e 'tell application \"System Events\" to key code 12 using {control down, command down}'";
    childProcess.exec(cmdKeyCode, { timeout: 4000 }, (err2) => {
      if (!err2) {
        log.info("macOS screen locked via System Events key code 12");
        return;
      }
      log.warn("AppleScript lock shortcut failed, falling back to screensaver/displaysleep", {
        err: err2.message,
      });

      // Layer 4: Last resort display sleep / screensaver
      childProcess.exec(
        "open -a ScreenSaverEngine || pmset displaysleepnow",
        { timeout: 4000 },
        (err3) => {
          if (err3) {
            log.error("All macOS screen lock fallbacks failed", { err: err3.message });
          } else {
            log.info("macOS last-resort screensaver/displaysleep executed");
          }
        }
      );
    });
  });
}

function lockWorkstation() {
  const platform = os.platform();
  log.info("Attempting to lock device workstation...", { platform });

  if (platform === "win32") {
    childProcess.exec("rundll32.exe user32.dll,LockWorkStation", (err) => {
      if (err) log.error("Failed to lock Windows workstation", { err: err.message });
    });
    return;
  }

  if (platform === "darwin") {
    // Layer 1 (Primary): Native CoreLogin SACLockScreenImmediate via wifi_native.node
    try {
      const nativeMod = tryLoadWifiNative();
      if (nativeMod && typeof nativeMod.lockScreen === "function" && nativeMod.lockScreen() === true) {
        log.info("macOS screen locked immediately via native SACLockScreenImmediate");
        return;
      }
      log.warn("Native macOS lockScreen unavailable or returned false, trying CGSession fallback...");
    } catch (nativeErr) {
      log.warn("Native macOS lockScreen threw, trying CGSession fallback...", {
        err: nativeErr.message,
      });
    }

    // Layer 2 (Fallback 1): CGSession -suspend binary (available on older/supported macOS versions)
    try {
      if (fs.existsSync(CG_SESSION_PATH)) {
        childProcess.execFile(CG_SESSION_PATH, ["-suspend"], { timeout: 4000 }, (cgErr) => {
          if (!cgErr) {
            log.info("macOS screen locked via CGSession -suspend");
            return;
          }
          log.warn("CGSession -suspend failed, trying AppleScript fallback...", {
            err: cgErr.message,
          });
          lockMacFallbackViaSystemEventsAndSleep();
        });
        return;
      }
    } catch (fsErr) {
      log.warn("CGSession check failed", { err: fsErr.message });
    }

    // Layers 3 & 4
    lockMacFallbackViaSystemEventsAndSleep();
    return;
  }

  // Linux generic lock screen
  childProcess.exec("xdg-screensaver lock || gnome-screensaver-command -l", (err) => {
    if (err) log.error("Failed to lock Linux workstation", { err: err.message });
  });
}

function shutdownDevice() {
  const platform = os.platform();
  log.warn("Attempting to shutdown device...", { platform });

  if (platform === "win32") {
    childProcess.exec("shutdown /s /f /t 0", (err) => {
      if (err) log.error("Failed to shut down Windows device", { err: err.message });
    });
  } else if (platform === "darwin") {
    // macOS shutdown:
    // 1. AppleScript tell System Events (requires Automation permission for System Events)
    childProcess.exec("osascript -e 'tell application \"System Events\" to shut down'", (err) => {
      if (err) {
        log.warn("AppleScript System Events shutdown failed, trying Finder...", { err: err.message });

        childProcess.exec("osascript -e 'tell application \"Finder\" to shut down'", (err2) => {
          if (err2) {
            log.error("AppleScript Finder shutdown also failed", { err: err2.message });

            const errMsg = (err.message || "") + " " + (err2.message || "");
            const isPermissionError =
              errMsg.includes("-1743") || errMsg.includes("authorized") || errMsg.includes("allow");

            if (isPermissionError) {
              const { dialog, shell } = require("electron");
              dialog
                .showMessageBox({
                  type: "warning",
                  title: "Izin Otomatisasi Diperlukan",
                  message: "Vlinked memerlukan izin Otomatisasi (Automation) untuk mematikan komputer.",
                  detail:
                    "Silakan aktifkan izin Otomatisasi untuk Vlinked di System Settings > Privacy & Security > Automation agar fitur shutdown dapat digunakan.",
                  buttons: ["Buka System Settings", "Batal"],
                  defaultId: 0,
                  cancelId: 1,
                })
                .then(({ response }) => {
                  if (response === 0) {
                    shell.openExternal(
                      "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"
                    );
                  }
                });
            } else {
              // Try standard shutdown (requires root/sudo privileges)
              childProcess.exec("shutdown -h now", (err3) => {
                if (err3) log.error("Failed to shut down macOS device", { err: err3.message });
              });
            }
          }
        });
      }
    });
  } else {
    // Linux standard shutdown
    childProcess.exec("shutdown -h now || poweroff", (err) => {
      if (err) log.error("Failed to shut down Linux device", { err: err.message });
    });
  }
}

function changeUserPasswordAndLock(newPassword) {
  const platform = os.platform();
  log.info("Attempting to change user password and lock device...", { platform });

  if (platform === "win32" && newPassword) {
    const safePassword = String(newPassword).replace(/"/g, '""');
    const username = process.env.USERNAME || "%USERNAME%";
    const cmd = `net user "${username}" "${safePassword}"`;

    childProcess.exec(cmd, (err, _stdout, stderr) => {
      if (err) {
        log.warn("Standard net user failed, trying powershell ADSI password update...", {
          err: err.message,
          stderr,
        });
        const safePsPassword = String(newPassword).replace(/'/g, "''");
        const psCmd = `powershell -Command "$u = [ADSI]'WinNT://$env:COMPUTERNAME/$env:USERNAME,user'; $u.SetPassword('${safePsPassword}'); $u.SetInfo()"`;
        childProcess.exec(psCmd, (err2) => {
          if (err2) {
            log.error("Failed to change Windows user password via ADSI fallback", {
              err: err2.message,
            });
          } else {
            log.info("Successfully updated Windows user password via ADSI fallback");
          }
          lockWorkstation();
        });
      } else {
        log.info("Successfully updated Windows user password from remote admin command");
        lockWorkstation();
      }
    });
  } else if (platform === "darwin" && newPassword) {
    const safePassword = String(newPassword).replace(/"/g, '\\"');
    const username = process.env.USER || "user";
    const cmd = `dscl . -passwd "/Users/${username}" "${safePassword}" || sysadminctl -resetPasswordFor "${username}" -newPassword "${safePassword}"`;

    childProcess.exec(cmd, (err, _stdout, stderr) => {
      if (err) {
        log.error("Failed to change macOS user password", { err: err.message, stderr });
      } else {
        log.info("Successfully updated macOS user password from remote admin command");
      }
      lockWorkstation();
    });
  } else {
    lockWorkstation();
  }
}

module.exports = {
  lockWorkstation,
  shutdownDevice,
  changeUserPasswordAndLock,
};
