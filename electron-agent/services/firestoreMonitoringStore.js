"use strict";

const {
  doc,
  collection,
  setDoc,
  addDoc,
  getDoc,
  serverTimestamp,
  Timestamp,
} = require("firebase/firestore/lite");
const firebaseClient = require("../firebase/firebaseClient");
const diagnosticsService = require("./diagnosticsService");
const { make } = require("../utils/logger");

const log = make("firestoreMonitoringStore");
const MAX_HISTORY_ENTRIES = 50;

function isFirestoreSpecialValue(value) {
  if (!value || typeof value !== "object") return false;
  if (value instanceof Date || value instanceof Timestamp) return true;
  const ctorName = value.constructor?.name || "";
  if (ctorName && ctorName !== "Object" && ctorName !== "Array") return true;
  if (typeof value._methodName === "string") return true;
  return false;
}

function sanitizeForFirestore(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value !== "object") return value;
  if (isFirestoreSpecialValue(value)) return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeForFirestore(item))
      .filter((item) => item !== undefined);
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const cleaned = sanitizeForFirestore(v);
    if (cleaned !== undefined) {
      out[k] = cleaned;
    }
  }
  return out;
}

function updateHistoryList(history, newValue) {
  const safeValue = String(newValue || "").trim() || "Unknown";
  const list = Array.isArray(history)
    ? history.filter((item) => item && typeof item === "object" && typeof item.value === "string")
    : [];
  const entry = {
    timestamp: new Date(),
    value: safeValue,
  };
  if (list.length === 0) {
    list.push(entry);
  } else {
    const lastEntry = list[list.length - 1];
    if (lastEntry?.value !== safeValue) {
      list.push(entry);
    }
  }
  return list.length > MAX_HISTORY_ENTRIES ? list.slice(-MAX_HISTORY_ENTRIES) : list;
}

function getDeviceRef(companyId, deviceId) {
  if (!companyId) throw new Error("companyId belum tersedia.");
  if (!deviceId) throw new Error("deviceId belum tersedia.");
  return doc(firebaseClient.getDb(), "companies", companyId, "device_monitoring", deviceId);
}

function getMetricsRef(companyId, deviceId) {
  if (!companyId) throw new Error("companyId belum tersedia.");
  if (!deviceId) throw new Error("deviceId belum tersedia.");
  return collection(firebaseClient.getDb(), "companies", companyId, "device_monitoring", deviceId, "live_metrics");
}

function getActivitySessionsRef(companyId, deviceId) {
  if (!companyId) throw new Error("companyId belum tersedia.");
  if (!deviceId) throw new Error("deviceId belum tersedia.");
  return collection(firebaseClient.getDb(), "companies", companyId, "device_monitoring", deviceId, "activity_sessions");
}

async function upsertDevice({ deviceId, binding, info, status = "online" }) {
  try {
    const ref = getDeviceRef(binding.companyId, deviceId);
    let existingExists = false;
    let existingData = {};
    try {
      const existing = await getDoc(ref);
      existingExists = existing.exists();
      existingData = existingExists ? existing.data() || {} : {};
    } catch (readErr) {
      log.warn("getDoc before upsertDevice failed; proceeding with merge setDoc", {
        companyId: binding.companyId,
        deviceId,
        code: readErr?.code,
        err: readErr?.message,
      });
    }

    // Construct current hardware spec strings with brands for history comparison
    const brandCpu = [info.cpu?.manufacturer, info.cpu?.brand || info.cpuModel].filter(Boolean).join(" ").trim() || "Unknown CPU";
    const brandRam = `${info.ram?.totalGB || info.totalRam || 0} GB ${info.ram?.type || ""} (${info.ram?.manufacturer || "Unknown Brand"})`.trim();
    const brandGpu = [info.gpu?.vendor, info.gpu?.model].filter(Boolean).join(" ").trim() || "Unknown GPU";
    const brandSsd = info.disk ? `${info.disk.vendor || ""} ${info.disk.name || "Unknown SSD"} (${info.disk.sizeGB || 0} GB) ${info.disk.type || ""}`.trim().replace(/\s+/g, " ") : "Unknown SSD";
    const brandOs = [info.os, info.osVersion, info.osRelease].filter(Boolean).join(" ").trim() || "Unknown OS";
    const brandIp = `IP: ${info.network?.localIp || "N/A"} (MAC: ${info.network?.macAddress || "N/A"})`;

    const cpuHistory = updateHistoryList(existingData.cpuHistory, brandCpu);
    const ramHistory = updateHistoryList(existingData.ramHistory, brandRam);
    const gpuHistory = updateHistoryList(existingData.gpuHistory, brandGpu);
    const ssdHistory = updateHistoryList(existingData.ssdHistory, brandSsd);
    const osHistory = updateHistoryList(existingData.osHistory, brandOs);
    const networkHistory = updateHistoryList(existingData.networkHistory, brandIp);

    const payload = sanitizeForFirestore({
      deviceId,
      userId: binding.userId,
      companyId: binding.companyId,
      userName: binding.displayName || "",
      userEmail: binding.email || "",
      companyName: binding.companyName || "",
      hostname: info.hostname || "",
      machineId: info.machineId || "",
      platform: info.platform || "",
      arch: info.arch || "",
      os: info.os || "",
      osVersion: info.osVersion || "",
      osRelease: info.osRelease || "",
      kernel: info.kernel || "",
      cpu: {
        manufacturer: info.cpu?.manufacturer || "",
        brand: info.cpu?.brand || info.cpuModel || "",
        physicalCores: Number(info.cpu?.physicalCores) || 0,
        logicalCores: Number(info.cpu?.logicalCores) || 0,
        speedGHz: Number(info.cpu?.speedGHz) || 0,
      },
      ram: {
        totalGB: Number(info.ram?.totalGB ?? info.totalRam) || 0,
        type: info.ram?.type || "",
        clockSpeed: Number(info.ram?.clockSpeed) || 0,
        manufacturer: info.ram?.manufacturer || "",
      },
      gpu: {
        vendor: info.gpu?.vendor || "",
        model: info.gpu?.model || "",
        vramMB: Number(info.gpu?.vramMB) || 0,
      },
      disk: {
        type: info.disk?.type || "",
        name: info.disk?.name || "",
        vendor: info.disk?.vendor || "",
        sizeGB: Number(info.disk?.sizeGB) || 0,
        interfaceType: info.disk?.interfaceType || "",
      },
      battery: {
        hasBattery: Boolean(info.battery?.hasBattery),
        percent: Number(info.battery?.percent) || 0,
        charging: Boolean(info.battery?.charging),
      },
      network: {
        localIp: info.network?.localIp || "",
        macAddress: info.network?.macAddress || "",
      },
      cpuHistory,
      ramHistory,
      gpuHistory,
      ssdHistory,
      osHistory,
      networkHistory,
      lastSeen: serverTimestamp(),
      status,
      updatedAt: serverTimestamp(),
    });

    await setDoc(
      ref,
      {
        ...payload,
        ...(existingExists ? {} : { createdAt: serverTimestamp() }),
      },
      { merge: true }
    );

    diagnosticsService.recordFirestoreWrite("device_monitoring", true);
    log.info("device document upserted", {
      companyId: binding.companyId,
      deviceId,
    });

    return payload;
  } catch (err) {
    diagnosticsService.recordFirestoreWrite("device_monitoring", false, err);
    log.error("upsertDevice failed", {
      companyId: binding?.companyId,
      deviceId,
      code: err?.code,
      err: err?.message,
    });
    throw err;
  }
}


async function appendMetric({ deviceId, binding, metric }) {
  try {
    const metricsRef = getMetricsRef(binding.companyId, deviceId);
    const metricRef = await addDoc(metricsRef, sanitizeForFirestore(metric));
    await setDoc(
      getDeviceRef(binding.companyId, deviceId),
      {
        deviceId,
        companyId: binding.companyId,
        userId: binding.userId,
        lastSeen: serverTimestamp(),
        status: "online",
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    diagnosticsService.recordFirestoreWrite("live_metrics", true);
    log.debug("metric document written", { id: metricRef.id });
    return metricRef.id;
  } catch (err) {
    diagnosticsService.recordFirestoreWrite("live_metrics", false, err);
    throw err;
  }
}

async function updateDeviceStatus({ deviceId, binding, status }) {
  if (!deviceId || !binding?.companyId) return;
  try {
    await setDoc(
      getDeviceRef(binding.companyId, deviceId),
      {
        deviceId,
        companyId: binding.companyId,
        ...(binding.userId ? { userId: binding.userId } : {}),
        lastSeen: serverTimestamp(),
        status,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    diagnosticsService.recordFirestoreWrite("device_monitoring", true);
  } catch (err) {
    diagnosticsService.recordFirestoreWrite("device_monitoring", false, err);
    throw err;
  }
}

async function heartbeat({ deviceId, binding }) {
  if (!deviceId || !binding?.companyId) return;
  try {
    await setDoc(
      getDeviceRef(binding.companyId, deviceId),
      {
        deviceId,
        companyId: binding.companyId,
        ...(binding.userId ? { userId: binding.userId } : {}),
        lastSeen: serverTimestamp(),
        status: "online",
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    diagnosticsService.recordFirestoreWrite("heartbeat", true);
  } catch (err) {
    diagnosticsService.recordFirestoreWrite("heartbeat", false, err);
    throw err;
  }
}

async function upsertActivitySession({ deviceId, binding, session }) {
  if (!session?.sessionId) throw new Error("sessionId belum tersedia.");
  try {
    const ref = doc(getActivitySessionsRef(binding.companyId, deviceId), session.sessionId);
    await setDoc(
      ref,
      sanitizeForFirestore({
        ...session,
        updatedAt: serverTimestamp(),
      }),
      { merge: true }
    );
    await heartbeat({ deviceId, binding });
    diagnosticsService.recordFirestoreWrite("activity_sessions", true);
    log.debug("activity session upserted", { id: session.sessionId });
    return session.sessionId;
  } catch (err) {
    diagnosticsService.recordFirestoreWrite("activity_sessions", false, err);
    throw err;
  }
}

module.exports = {
  getDeviceRef,
  getMetricsRef,
  getActivitySessionsRef,
  upsertDevice,
  appendMetric,
  updateDeviceStatus,
  heartbeat,
  upsertActivitySession,
  sanitizeForFirestore,
  updateHistoryList,
};
