"use strict";

/**
 * Encrypted-at-rest token + agent state storage.
 *
 * Token is stored via Electron safeStorage (DPAPI on Windows, Keychain on
 * macOS, libsecret on Linux). Falls back to plaintext with a warning when
 * the OS keyring is unavailable.
 *
 * Non-secret state (deviceId, display email) lives in a small JSON file.
 */

const fs = require("fs");
const path = require("path");
const { app, safeStorage } = require("electron");
const config = require("../core/config");
const { make } = require("../utils/logger");

const log = make("tokenStore");

function tokenPath() {
  return path.join(app.getPath("userData"), config.storage.tokenFile);
}

function tokenJsonPath() {
  return path.join(app.getPath("userData"), "vlinked-agent-token.json");
}

function credsBinPath() {
  return path.join(app.getPath("userData"), "vlinked-auth-creds.bin");
}

function credsJsonPath() {
  return path.join(app.getPath("userData"), "vlinked-auth-creds.json");
}

function writeRestrictedJson(filePath, value) {
  const opts = process.platform === "win32" ? { encoding: "utf8" } : { encoding: "utf8", mode: 0o600 };
  fs.writeFileSync(filePath, typeof value === "string" ? value : JSON.stringify(value, null, 2), opts);
}

function isReadableTokenString(str) {
  return typeof str === "string" && str.length > 20 && /^[\x21-\x7E]+$/.test(str);
}

function statePath() {
  return path.join(app.getPath("userData"), config.storage.stateFile);
}

function ensureUserDataDir() {
  const dir = app.getPath("userData");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {
    /* already exists */
  }
}

function safeStorageAvailable() {
  try {
    return safeStorage && safeStorage.isEncryptionAvailable();
  } catch (_) {
    return false;
  }
}

/* ───────────── token (secret) ───────────── */

function saveToken(token) {
  if (!token || typeof token !== "string") return;
  ensureUserDataDir();
  try {
    writeRestrictedJson(tokenJsonPath(), { token, savedAt: Date.now() });
  } catch (err) {
    log.warn("Failed to write backup token JSON", { err: err.message });
  }
  try {
    if (safeStorageAvailable()) {
      const buf = safeStorage.encryptString(token);
      fs.writeFileSync(tokenPath(), buf);
    } else {
      log.warn(
        "OS-level encryption unavailable; persisting token in plaintext. " +
          "Install/configure a system keyring to enable safeStorage."
      );
      fs.writeFileSync(tokenPath(), Buffer.from(token, "utf8"));
    }
  } catch (err) {
    log.error("Failed to persist token", { err: err.message });
  }
}

function loadToken() {
  try {
    const p = tokenPath();
    if (fs.existsSync(p)) {
      const buf = fs.readFileSync(p);
      if (safeStorageAvailable()) {
        try {
          const decrypted = safeStorage.decryptString(buf);
          if (isReadableTokenString(decrypted)) return decrypted;
        } catch (_) {
          const utf = buf.toString("utf8");
          if (isReadableTokenString(utf)) return utf;
        }
      } else {
        const utf = buf.toString("utf8");
        if (isReadableTokenString(utf)) return utf;
      }
    }
  } catch (err) {
    log.warn("Failed to read primary token bin, checking backup JSON", { err: err.message });
  }

  try {
    const jp = tokenJsonPath();
    if (fs.existsSync(jp)) {
      const parsed = JSON.parse(fs.readFileSync(jp, "utf8"));
      if (isReadableTokenString(parsed?.token)) return parsed.token;
    }
  } catch (err) {
    log.warn("Failed to read backup token JSON", { err: err.message });
  }
  return null;
}

function clearToken() {
  try {
    if (fs.existsSync(tokenPath())) fs.unlinkSync(tokenPath());
  } catch (_) {
    /* missing is fine */
  }
  try {
    if (fs.existsSync(tokenJsonPath())) fs.unlinkSync(tokenJsonPath());
  } catch (_) {
    /* missing is fine */
  }
}

/* ───────────── non-secret state ───────────── */

function readState() {
  try {
    const p = statePath();
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, "utf8")) || {};
  } catch (err) {
    log.warn("State file unreadable, resetting", { err: err.message });
    return {};
  }
}

function writeState(next) {
  ensureUserDataDir();
  try {
    fs.writeFileSync(statePath(), JSON.stringify(next, null, 2));
  } catch (err) {
    log.error("Failed to write state", { err: err.message });
  }
}

function getDeviceId() {
  return readState().deviceId || null;
}

function setDeviceId(deviceId) {
  const next = readState();
  next.deviceId = deviceId;
  writeState(next);
}

function clearDeviceId() {
  const next = readState();
  delete next.deviceId;
  writeState(next);
}

function getDisplayEmail() {
  return readState().displayEmail || null;
}

function setDisplayEmail(email) {
  const next = readState();
  if (email) next.displayEmail = email;
  else delete next.displayEmail;
  writeState(next);
}

/* ───────────── cached session & oauth credentials ───────────── */

function saveAuthCredentials(creds) {
  if (!creds || typeof creds !== "object") return;
  ensureUserDataDir();
  const binPath = credsBinPath();
  const jsonPath = credsJsonPath();
  const json = JSON.stringify(creds);

  // Backup 0o600 JSON survives macOS Keychain ACL changes across updates & Windows DPAPI resets
  try {
    writeRestrictedJson(jsonPath, json);
  } catch (err) {
    log.warn("Failed to write backup auth credentials JSON", { err: err.message });
  }

  try {
    if (safeStorageAvailable()) {
      fs.writeFileSync(binPath, safeStorage.encryptString(json));
    } else {
      fs.writeFileSync(binPath, Buffer.from(json, "utf8"));
    }
  } catch (err) {
    log.error("Failed to save auth credentials", { err: err.message });
  }
}

function loadAuthCredentials() {
  const binPath = credsBinPath();
  const jsonPath = credsJsonPath();

  if (fs.existsSync(binPath)) {
    try {
      const buf = fs.readFileSync(binPath);
      let json = "";
      if (safeStorageAvailable()) {
        try {
          json = safeStorage.decryptString(buf);
        } catch (_) {
          json = buf.toString("utf8");
        }
      } else {
        json = buf.toString("utf8");
      }
      const parsed = JSON.parse(json);
      if (parsed && typeof parsed === "object") return parsed;
    } catch (err) {
      log.warn("Primary auth credentials bin unreadable, trying backup JSON", { err: err.message });
    }
  }

  if (fs.existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    } catch (err) {
      log.warn("Backup auth credentials JSON unreadable", { err: err.message });
    }
  }

  return null;
}

function clearAuthCredentials() {
  try {
    if (fs.existsSync(credsBinPath())) fs.unlinkSync(credsBinPath());
  } catch (_) {}
  try {
    if (fs.existsSync(credsJsonPath())) fs.unlinkSync(credsJsonPath());
  } catch (_) {}
}

function getCachedSession() {
  return readState().cachedSession || null;
}

function setCachedSession(session) {
  const next = readState();
  if (session && typeof session === "object") {
    next.cachedSession = session;
  } else {
    delete next.cachedSession;
  }
  writeState(next);
}

module.exports = {
  saveToken,
  loadToken,
  clearToken,
  getDeviceId,
  setDeviceId,
  clearDeviceId,
  getDisplayEmail,
  setDisplayEmail,
  saveAuthCredentials,
  loadAuthCredentials,
  clearAuthCredentials,
  getCachedSession,
  setCachedSession,
};
