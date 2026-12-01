"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { maxBuffer: 10 * 1024 * 1024, ...opts },
      (error, stdout, stderr) => {
        resolve({
          code: error && typeof error.code === "number" ? error.code : error ? 1 : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          error: error ? error.message : "",
        });
      }
    );
  });
}

function tryParseJson(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    return null;
  }
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = async function notarizeApp(context) {
  if (!context || context.electronPlatformName !== "darwin") {
    return;
  }

  if (process.env.SKIP_NOTARIZE === "true") {
    console.log("SKIP_NOTARIZE=true — skipping macOS notarization");
    return;
  }

  const appleId = (process.env.APPLE_ID || "").trim();
  const appleIdPassword = (process.env.APPLE_APP_SPECIFIC_PASSWORD || "").trim();
  const teamId = (process.env.APPLE_TEAM_ID || "TK5W5C4S89").trim();

  if (!appleId || !appleIdPassword) {
    console.log(
      "::warning::APPLE_ID or APPLE_APP_SPECIFIC_PASSWORD is missing — skipping Apple notarization (keeping Developer ID signature)"
    );
    return;
  }

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  if (!fs.existsSync(appPath)) {
    throw new Error(`notarizeApp: signed app bundle not found at ${appPath}`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vlinked-notarize-"));
  const zipPath = path.join(tempDir, `${appName}.zip`);

  try {
    console.log(`Zipping ${appName}.app for Apple notarization...`);
    const zipRes = await runCmd(
      "ditto",
      ["-c", "-k", "--sequesterRsrc", "--keepParent", `${appName}.app`, zipPath],
      { cwd: context.appOutDir }
    );
    if (zipRes.code !== 0) {
      throw new Error(`ditto failed (${zipRes.code}): ${zipRes.stderr || zipRes.stdout || zipRes.error}`);
    }

    const submitArgs = [
      "notarytool",
      "submit",
      zipPath,
      "--apple-id",
      appleId,
      "--password",
      appleIdPassword,
      "--team-id",
      teamId,
      "--wait",
      "--output-format",
      "json",
    ];

    let attemptRes = null;
    let parsed = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      console.log(`Submitting ${appName}.zip to Apple notarytool (attempt ${attempt}/2)...`);
      attemptRes = await runCmd("xcrun", submitArgs);
      parsed = tryParseJson(attemptRes.stdout);

      if (attemptRes.code === 0 && parsed?.status === "Accepted") {
        break;
      }

      const rawOutput = `${attemptRes.stdout}\n${attemptRes.stderr}`.trim();
      console.warn(`notarytool attempt ${attempt} exited with ${attemptRes.code}:`, rawOutput);

      if (parsed?.id && parsed?.status && parsed.status !== "Accepted") {
        const logRes = await runCmd("xcrun", [
          "notarytool",
          "log",
          parsed.id,
          "--apple-id",
          appleId,
          "--password",
          appleIdPassword,
          "--team-id",
          teamId,
        ]);
        console.warn("Apple notarization log:", logRes.stdout || logRes.stderr);
        break; // No retry needed when Apple rejected an inspected submission
      }

      if (attempt < 2) {
        console.log("Waiting 15s before retrying Apple notarytool submit...");
        await sleep(15000);
      }
    }

    if (attemptRes && attemptRes.code === 0 && parsed?.status === "Accepted") {
      console.log(`::notice::Apple notarization Accepted for ${appName}.app (id=${parsed.id || "n/a"}). Stapling ticket...`);
      const stapleRes = await runCmd("xcrun", ["stapler", "staple", appPath]);
      if (stapleRes.code !== 0) {
        console.warn("xcrun stapler staple warning:", stapleRes.stderr || stapleRes.stdout);
      } else {
        const validateRes = await runCmd("xcrun", ["stapler", "validate", appPath]);
        console.log("xcrun stapler validate:", (validateRes.stdout || validateRes.stderr).trim());
      }
      return;
    }

    const fullMsg = `${attemptRes?.stdout || ""} ${attemptRes?.stderr || ""} ${attemptRes?.error || ""}`
      .replace(/\s+/g, " ")
      .trim();
    const summary = fullMsg.slice(0, 320) || `exit=${attemptRes?.code}`;

    if (process.env.REQUIRE_NOTARIZATION === "true") {
      throw new Error(`Apple notarization failed: ${fullMsg}`);
    }

    console.warn(
      `::warning::Apple notarization did not succeed (${summary}). Continuing with Developer ID signed build.`
    );
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  }
};
