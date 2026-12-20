"use strict";

const os = require("os");
const si = require("systeminformation");
const { readMachineId } = require("../services/deviceIdentity");
const { collectBattery } = require("./batteryCollector");
const { collectGpu } = require("./gpuCollector");
const { collectNetwork } = require("./networkCollector");
const { collectRam, collectRamLayout } = require("./ramCollector");
const { collectDiskLayout } = require("./storageCollector");

const COLLECTOR_TIMEOUT_MS = 8000;
let cachedStaticSpecs = null;

function round(value, digits = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

async function fallback(valuePromise, fallbackValue, timeoutMs = COLLECTOR_TIMEOUT_MS) {
  let timer = null;
  try {
    const result = await Promise.race([
      Promise.resolve(valuePromise),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
        if (timer.unref) timer.unref();
      }),
    ]);
    return result === undefined || result === null ? fallbackValue : result;
  } catch (_) {
    return fallbackValue;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveOsVersion(osInfo) {
  const release = String(osInfo?.release || "").trim();
  const codename = String(osInfo?.codename || "").trim();
  const build = String(osInfo?.build || "").trim();

  if (os.platform() === "darwin") {
    // On macOS 27+ (or newer OS releases unknown to systeminformation), codename falls back to generic "macOS".
    // Prefer the real macOS product version (e.g., "27.3") or codename + release.
    if (codename && codename.toLowerCase() !== "macos") {
      return release ? `${codename} ${release}` : codename;
    }
    return release || build || os.release();
  }

  return codename || build || release || os.release();
}

async function collectDeviceInfo() {
  if (!cachedStaticSpecs) {
    const [machineId, osInfo, cpu, ramLayout, diskLayout, gpu] = await Promise.all([
      fallback(readMachineId(), ""),
      fallback(si.osInfo(), {}),
      fallback(si.cpu(), {}),
      fallback(collectRamLayout(), { type: "Unknown", clockSpeed: 0, manufacturer: "Unknown" }),
      fallback(collectDiskLayout(), { type: "Unknown", name: "Unknown", vendor: "", sizeGB: 0, interfaceType: "Unknown" }),
      fallback(collectGpu(), { vendor: "", model: "", vramMB: 0 }),
    ]);
    cachedStaticSpecs = { machineId, osInfo, cpu, ramLayout, diskLayout, gpu };
  }

  const { machineId, osInfo, cpu, ramLayout, diskLayout, gpu } = cachedStaticSpecs;

  const [ram, battery, network] = await Promise.all([
    fallback(collectRam(), { totalGB: round(os.totalmem() / 1024 / 1024 / 1024, 2) }),
    fallback(collectBattery(), { hasBattery: false, percent: 0, charging: false }),
    fallback(collectNetwork(), { localIp: "", macAddress: "" }),
  ]);

  const cpuBrand = [cpu.manufacturer, cpu.brand].filter(Boolean).join(" ").trim() || os.cpus()[0]?.model || "Unknown CPU";
  const osLabel = [osInfo.distro || osInfo.platform || os.type(), osInfo.release || os.release()]
    .filter(Boolean)
    .join(" ")
    .trim();

  return {
    hostname: os.hostname(),
    machineId: machineId || "",
    platform: os.platform(),
    arch: os.arch(),
    os: osLabel || `${os.type()} ${os.release()}`,
    osVersion: resolveOsVersion(osInfo),
    osRelease: osInfo.release || os.release(),
    kernel: osInfo.kernel || os.release(),
    cpu: {
      manufacturer: cpu.manufacturer || "",
      brand: cpu.brand || cpuBrand,
      physicalCores: Number(cpu.physicalCores || 0) || 0,
      logicalCores: Number(cpu.cores || os.cpus().length || 0) || 0,
      speedGHz: round(cpu.speed || 0, 2),
    },
    ram: {
      totalGB: Number(ram.totalGB) || 0,
      type: ramLayout.type || "Unknown",
      clockSpeed: Number(ramLayout.clockSpeed) || 0,
      manufacturer: ramLayout.manufacturer || "Unknown",
    },
    gpu: {
      vendor: gpu?.vendor || "",
      model: gpu?.model || "",
      vramMB: Number(gpu?.vramMB) || 0,
    },
    disk: {
      type: diskLayout?.type || "Unknown",
      name: diskLayout?.name || "Unknown",
      vendor: diskLayout?.vendor || "",
      sizeGB: Number(diskLayout?.sizeGB) || 0,
      interfaceType: diskLayout?.interfaceType || "Unknown",
    },
    battery: {
      hasBattery: Boolean(battery?.hasBattery),
      percent: Number(battery?.percent) || 0,
      charging: Boolean(battery?.charging),
    },
    network: {
      localIp: network.localIp || "",
      macAddress: network.macAddress || "",
    },
    cpuModel: cpuBrand,
    totalRam: Number(ram.totalGB) || 0,
    totalRamGb: Number(ram.totalGB) || 0,
  };
}

module.exports = { collectDeviceInfo, resolveOsVersion };

