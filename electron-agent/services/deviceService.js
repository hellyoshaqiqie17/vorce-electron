"use strict";

/**
 * Device registration.
 *
 *   POST /api/device/register
 *   Headers: X-VORCE-Agent-Secret: <local-secret>
 *   Body:    { deviceId, binding, info, status }
 *
 * The local API writes the device document at:
 *   companies/{companyId}/device_monitoring/{deviceId}
 */

const tokenStore = require("./tokenStore");
const { collectDeviceInfo } = require("../collectors/deviceInfo");
const deviceIdentity = require("./deviceIdentity");
const userBindingService = require("./userBindingService");
const localApiClient = require("./localApiClient");
const config = require("../core/config");
const { make } = require("../utils/logger");
const diagnosticsService = require("./diagnosticsService");

const log = make("deviceService");

let registrationState = null;
let inFlightRegistration = null;
let syncInFlight = null;
let nextFirestoreSyncAt = 0;
let consecutiveSyncFailures = 0;

function computeRetryDelayMs(failures) {
  const schedule = [10_000, 30_000, 60_000, 180_000, 300_000];
  return schedule[Math.min(Math.max(0, failures - 1), schedule.length - 1)];
}

async function syncDeviceDocument(state) {
  if (!config.firestoreDeviceRegistrationEnabled) {
    state.firestoreSynced = true;
    state.lastError = "";
    return true;
  }
  if (!state?.deviceId || !state?.binding?.companyId || !state?.binding?.userId) {
    return false;
  }
  try {
    await localApiClient.registerDevice({
      deviceId: state.deviceId,
      binding: state.binding,
      info: state.info || {},
      status: "online",
    });
    state.firestoreSynced = true;
    state.lastError = "";
    consecutiveSyncFailures = 0;
    nextFirestoreSyncAt = 0;
    log.info("device registered in Firestore", {
      deviceId: state.deviceId,
      companyId: state.binding.companyId,
    });
    return true;
  } catch (err) {
    consecutiveSyncFailures += 1;
    const retryMs = computeRetryDelayMs(consecutiveSyncFailures);
    nextFirestoreSyncAt = Date.now() + retryMs;
    state.firestoreSynced = false;
    state.lastError = err?.message || "Gagal registrasi perangkat ke Firestore.";
    log.warn("Firestore device registration failed; will retry in background without blocking monitor", {
      deviceId: state.deviceId,
      companyId: state.binding.companyId,
      err: state.lastError,
      retryInMs: retryMs,
    });
    return false;
  }
}

async function registerDevice() {
  const startTime = Date.now();
  let info;
  try {
    info = await collectDeviceInfo();
    diagnosticsService.recordCollector("deviceInfo", Date.now() - startTime, true);
  } catch (err) {
    diagnosticsService.recordCollector("deviceInfo", Date.now() - startTime, false, err);
    throw err;
  }
  const deviceId = await deviceIdentity.getOrCreateDeviceId();
  const binding = await userBindingService.getAuthenticatedBinding();

  log.info("registering device", {
    deviceId,
    companyId: binding.companyId,
    userId: binding.userId,
  });

  // Populate registrationState as soon as identity + binding are valid so monitoring,
  // RTDB presence, and remote control commands can start even if Firestore registration
  // fails transiently at startup (and retry automatically on subsequent ticks).
  const state = {
    deviceId,
    info,
    binding,
    registered: true,
    firestoreSynced: false,
    lastError: "",
  };
  registrationState = state;
  tokenStore.setDeviceId(deviceId);

  await syncDeviceDocument(state);

  return {
    ...state,
    error: state.firestoreSynced ? null : state.lastError,
  };
}

async function ensureRegistered() {
  if (registrationState?.deviceId && registrationState?.binding) {
    return {
      ...registrationState,
      registered: false,
      error: registrationState.firestoreSynced ? null : registrationState.lastError || null,
    };
  }
  if (inFlightRegistration) {
    return inFlightRegistration;
  }
  inFlightRegistration = registerDevice().finally(() => {
    inFlightRegistration = null;
  });
  return inFlightRegistration;
}

async function syncRegistrationIfNeeded() {
  if (!registrationState?.deviceId || !registrationState?.binding) return false;
  if (registrationState.firestoreSynced) return true;
  if (!config.firestoreDeviceRegistrationEnabled) {
    registrationState.firestoreSynced = true;
    return true;
  }
  if (Date.now() < nextFirestoreSyncAt) return false;
  if (syncInFlight) return syncInFlight;

  syncInFlight = (async () => {
    try {
      const freshBinding = await userBindingService.getAuthenticatedBinding().catch(() => registrationState.binding);
      if (freshBinding?.companyId && freshBinding?.userId) {
        registrationState.binding = freshBinding;
      }
      return await syncDeviceDocument(registrationState);
    } finally {
      syncInFlight = null;
    }
  })();

  return syncInFlight;
}

function getDeviceId() {
  return registrationState?.deviceId || tokenStore.getDeviceId();
}

function getRegistrationState() {
  return registrationState;
}

function resetRegistrationState() {
  registrationState = null;
  inFlightRegistration = null;
  syncInFlight = null;
  nextFirestoreSyncAt = 0;
  consecutiveSyncFailures = 0;
}

async function markOffline() {
  if (!registrationState?.deviceId || !registrationState?.binding) return;
  if (!config.firestoreDeviceStatusEnabled) return;
  try {
    await localApiClient.updateStatus({
      deviceId: registrationState.deviceId,
      binding: registrationState.binding,
      status: "offline",
    });
  } catch (err) {
    log.warn("failed to mark device offline", { err: err.message });
  }
}

module.exports = {
  registerDevice,
  ensureRegistered,
  syncRegistrationIfNeeded,
  getDeviceId,
  getRegistrationState,
  resetRegistrationState,
  markOffline,
};
