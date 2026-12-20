"use strict";

const {
  doc,
  getDoc,
  collection,
  query,
  where,
  limit,
  getDocs,
} = require("firebase/firestore/lite");
const config = require("../core/config");
const firebaseClient = require("../firebase/firebaseClient");
const tokenStore = require("./tokenStore");
const { make } = require("../utils/logger");

const log = make("userBindingService");

const INVALID_PLACEHOLDERS = new Set(["null", "undefined", "none", "n/a", "-"]);

let lastBindingDiagnostics = {
  resolvedAt: "",
  source: "",
  uidDocExists: false,
  uidDocKeys: [],
  emailDocExists: false,
  emailDocKeys: [],
  apiFallbackTried: false,
  apiFallbackAttempts: [],
  resolvedCompanyId: "",
  lastError: "",
};

function cleanString(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (INVALID_PLACEHOLDERS.has(trimmed.toLowerCase())) return "";
  return trimmed;
}

function firstString(...values) {
  for (const value of values) {
    const cleaned = cleanString(value);
    if (cleaned) return cleaned;
  }
  return "";
}

function extractCompanyId(obj) {
  if (!obj || typeof obj !== "object") return "";

  const direct = firstString(
    obj.companyId,
    obj.idCompany,
    obj.idPerusahaan,
    obj.idperusahaan,
    obj.id_company,
    obj.id_perusahaan,
    obj.company_id,
    obj.companyID,
    obj.perusahaanId,
    obj.companyCode,
    obj.orgId,
    obj.organizationId,
    typeof obj.company === "string" ? obj.company : "",
    obj.company?.id,
    obj.company?.companyId,
    obj.company?.idCompany,
    obj.company?.idPerusahaan,
    obj.company?.idperusahaan,
    obj.company?.company_id,
    obj.companyRef?.id
  );
  if (direct) return direct;

  const lists = [obj.companies, obj.companyIds];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string") {
        const cleaned = cleanString(item);
        if (cleaned) return cleaned;
      } else if (item && typeof item === "object") {
        const nested = firstString(
          item.companyId,
          item.idCompany,
          item.idPerusahaan,
          item.idperusahaan,
          item.id,
          item.company_id
        );
        if (nested) return nested;
      }
    }
  }

  return "";
}

function extractCompanyName(obj) {
  if (!obj || typeof obj !== "object") return "";
  return firstString(
    obj.companyName,
    obj.namaPerusahaan,
    obj.company_name,
    obj.organizationName,
    obj.company?.name,
    obj.company?.companyName,
    obj.company?.namaPerusahaan
  );
}

function decodeJwtPayload(token) {
  try {
    if (typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function unwrapApiPayload(raw) {
  let cur = raw;
  for (let i = 0; i < 4; i++) {
    if (typeof cur === "string") {
      try {
        cur = JSON.parse(cur);
        continue;
      } catch {
        break;
      }
    }
    if (cur && typeof cur === "object" && !Array.isArray(cur) && cur.data !== undefined && cur.data !== null) {
      const inner = cur.data;
      if (Array.isArray(inner) || typeof inner === "object" || typeof inner === "string") {
        cur = inner;
        continue;
      }
    }
    if (Array.isArray(cur)) {
      cur = cur[0] || null;
      continue;
    }
    break;
  }
  return cur && typeof cur === "object" ? cur : null;
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    const text = await res.text().catch(() => "");
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { ok: res.ok, status: res.status, data: parsed, error: null };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err?.name === "AbortError" ? "timeout" : (err?.message || String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readUserProfileByUid(db, uid) {
  if (!uid) return { profile: null, error: null };
  try {
    const snap = await getDoc(doc(db, "users", uid));
    if (!snap.exists()) return { profile: null, error: null };
    return { profile: { id: snap.id, ...snap.data() }, error: null };
  } catch (err) {
    log.warn("readUserProfileByUid failed", { uid, code: err?.code, err: err?.message });
    return { profile: null, error: err };
  }
}

async function readUserProfileByEmail(db, email) {
  if (!email) return { profile: null, error: null };
  const rawEmail = String(email).trim();
  const normalizedEmail = rawEmail.toLowerCase();
  const candidates = rawEmail === normalizedEmail ? [normalizedEmail] : [normalizedEmail, rawEmail];

  let fallbackProfile = null;
  let lastError = null;

  for (const docId of candidates) {
    try {
      const directSnap = await getDoc(doc(db, "users", docId));
      if (directSnap.exists()) {
        const prof = { id: directSnap.id, ...directSnap.data() };
        if (extractCompanyId(prof)) {
          return { profile: prof, error: null };
        }
        if (!fallbackProfile) fallbackProfile = prof;
      }
    } catch (err) {
      lastError = err;
      log.warn("readUserProfileByEmail direct doc lookup failed", {
        email: docId,
        code: err?.code,
        err: err?.message,
      });
    }
  }

  if (fallbackProfile) {
    return { profile: fallbackProfile, error: null };
  }

  // Fallback queries (may return permission-denied when collection list is restricted)
  for (const field of ["email", "userEmail", "alamatEmail"]) {
    try {
      const q = query(collection(db, "users"), where(field, "==", normalizedEmail), limit(1));
      const snaps = await getDocs(q);
      if (!snaps.empty) {
        const snap = snaps.docs[0];
        return { profile: { id: snap.id, ...snap.data() }, error: null };
      }
    } catch (err) {
      if (err?.code !== "permission-denied") {
        lastError = err;
        log.warn(`readUserProfileByEmail where(${field}) query failed`, {
          email: normalizedEmail,
          code: err?.code,
          err: err?.message,
        });
      }
    }
  }

  return { profile: null, error: lastError };
}

async function resolveCompanyFromVorceApi(user, email) {
  const attempts = [];
  const baseUrl = cleanString(config.vorceApiBaseUrl).replace(/\/+$/, "");
  if (!baseUrl || !user) {
    return { companyId: "", companyName: "", profile: null, source: "", attempts };
  }

  let idToken = "";
  try {
    idToken = await user.getIdToken();
  } catch (err) {
    attempts.push({ endpoint: "getIdToken", status: 0, error: err?.message || String(err) });
    return { companyId: "", companyName: "", profile: null, source: "", attempts };
  }

  const tryProfileEndpoints = async (bearerToken, tokenLabel) => {
    const authHeaders = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: "application/json",
    };

    if (email) {
      const userProfileUrl = `${baseUrl}/api/profile/user-profile/${encodeURIComponent(email)}`;
      const res = await fetchJsonWithTimeout(userProfileUrl, { method: "GET", headers: authHeaders });
      const unwrapped = res.ok ? unwrapApiPayload(res.data) : null;
      const cid = extractCompanyId(unwrapped);
      attempts.push({ endpoint: `user-profile(${tokenLabel})`, status: res.status, found: Boolean(cid), error: res.error || "" });
      if (cid) {
        return {
          companyId: cid,
          companyName: extractCompanyName(unwrapped),
          profile: unwrapped,
          source: `vorce-api:user-profile(${tokenLabel})`,
        };
      }
    }

    const companyProfileUrl = `${baseUrl}/api/profile/company-profile?t=${Date.now()}`;
    const compRes = await fetchJsonWithTimeout(companyProfileUrl, { method: "GET", headers: authHeaders });
    const unwrappedComp = compRes.ok ? unwrapApiPayload(compRes.data) : null;
    const compCid = extractCompanyId(unwrappedComp);
    attempts.push({ endpoint: `company-profile(${tokenLabel})`, status: compRes.status, found: Boolean(compCid), error: compRes.error || "" });
    if (compCid) {
      return {
        companyId: compCid,
        companyName: extractCompanyName(unwrappedComp),
        profile: unwrappedComp,
        source: `vorce-api:company-profile(${tokenLabel})`,
      };
    }

    return null;
  };

  // 1. Try profile endpoints directly with Firebase ID Token
  const directApi = await tryProfileEndpoints(idToken, "firebase");
  if (directApi) {
    return { ...directApi, attempts };
  }

  // 2. Exchange Firebase ID Token with Vorce backend login endpoint (handles company admin accounts
  //    whose profile endpoints require the backend JWT or embed idCompany in JWT claims)
  const providerIds = Array.isArray(user.providerData)
    ? user.providerData.map((p) => p?.providerId).filter(Boolean)
    : [];
  const isApple = providerIds.includes("apple.com");
  const loginEndpoints = isApple
    ? ["/api/Login/login-apple-admin", "/api/Login/login-google-admin"]
    : ["/api/Login/login-google-admin"];

  for (const endpoint of loginEndpoints) {
    const loginRes = await fetchJsonWithTimeout(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        idToken,
        deviceInfo: `Vlinked Desktop Agent (${process.platform})`,
      }),
    });

    if (!loginRes.ok || !loginRes.data || typeof loginRes.data !== "object") {
      attempts.push({ endpoint, status: loginRes.status, found: false, error: loginRes.error || "" });
      continue;
    }

    const rawBody = loginRes.data;
    const userPayload = unwrapApiPayload(rawBody.user || rawBody.data || rawBody);
    const vorceJwt = firstString(rawBody.token, rawBody.accessToken, rawBody.access_token);
    const jwtClaims = vorceJwt ? decodeJwtPayload(vorceJwt) : null;

    const cid = firstString(
      extractCompanyId(rawBody),
      extractCompanyId(userPayload),
      extractCompanyId(jwtClaims)
    );
    attempts.push({ endpoint, status: loginRes.status, found: Boolean(cid), hasJwt: Boolean(vorceJwt) });

    if (cid) {
      return {
        companyId: cid,
        companyName: firstString(extractCompanyName(rawBody), extractCompanyName(userPayload)),
        profile: userPayload || rawBody,
        source: `vorce-api:${endpoint}`,
        attempts,
      };
    }

    if (vorceJwt) {
      const viaJwt = await tryProfileEndpoints(vorceJwt, "vorce-jwt");
      if (viaJwt) {
        return { ...viaJwt, attempts };
      }
    }
  }

  return { companyId: "", companyName: "", profile: null, source: "", attempts };
}

async function readCompanyName(db, companyId, profileCompanyName) {
  if (profileCompanyName) return profileCompanyName;
  if (!companyId) return "";

  try {
    const snap = await getDoc(doc(db, "companies", companyId));
    if (!snap.exists()) return "";

    const data = snap.data() || {};
    return firstString(
      data.companyName,
      data.name,
      data.displayName,
      data.organizationName,
      data.namaPerusahaan
    );
  } catch (err) {
    log.warn("readCompanyName failed, using fallback", { companyId, code: err?.code, err: err?.message });
    return "";
  }
}

async function getAuthenticatedBinding() {
  let user = null;
  try {
    user = await firebaseClient.waitForAuthenticatedUser();
  } catch (err) {
    const cached = tokenStore.getCachedSession();
    if (cached?.uid && cached?.companyId) {
      log.warn("Using cached session binding because Firebase user is not yet hydrated", { uid: cached.uid });
      return {
        userId: cached.userId || cached.uid,
        companyId: cached.companyId,
        companyName: cached.companyName || "Vlinked",
        email: cached.email || "",
        displayName: cached.displayName || cached.email || "",
        firebaseUid: cached.uid,
      };
    }
    throw err;
  }

  const diag = {
    resolvedAt: new Date().toISOString(),
    source: "",
    uidDocExists: false,
    uidDocKeys: [],
    emailDocExists: false,
    emailDocKeys: [],
    apiFallbackTried: false,
    apiFallbackAttempts: [],
    resolvedCompanyId: "",
    lastError: "",
  };

  try {
    const db = firebaseClient.getDb();

    // 1. Check users/{uid}
    const uidRes = await readUserProfileByUid(db, user.uid);
    const uidProfile = uidRes.profile;
    const uidCompanyId = extractCompanyId(uidProfile);
    diag.uidDocExists = Boolean(uidProfile);
    diag.uidDocKeys = uidProfile ? Object.keys(uidProfile).slice(0, 25) : [];

    // 2. ALWAYS also check users/{email} if users/{uid} is missing OR lacks companyId!
    //    (Previously, an incomplete users/{uid} doc without idCompany skipped users/{email}.)
    const lookupEmail = firstString(
      user.email,
      uidProfile?.email,
      uidProfile?.alamatEmail,
      uidProfile?.userEmail
    );
    const emailRes = uidCompanyId
      ? { profile: null, error: null }
      : await readUserProfileByEmail(db, lookupEmail);
    const emailProfile = emailRes.profile;
    const emailCompanyId = extractCompanyId(emailProfile);
    diag.emailDocExists = Boolean(emailProfile);
    diag.emailDocKeys = emailProfile ? Object.keys(emailProfile).slice(0, 25) : [];

    let companyId = uidCompanyId || emailCompanyId;
    let source = uidCompanyId ? "firestore:users/{uid}" : (emailCompanyId ? "firestore:users/{email}" : "");
    let apiProfile = null;
    let apiCompanyName = "";

    // 3. Fallback to Vorce Cloud Run API if Firestore users/ docs exist without companyId or are missing
    if (!companyId) {
      diag.apiFallbackTried = true;
      const apiRes = await resolveCompanyFromVorceApi(user, lookupEmail);
      diag.apiFallbackAttempts = apiRes.attempts || [];
      if (apiRes.companyId) {
        companyId = apiRes.companyId;
        apiCompanyName = apiRes.companyName || "";
        apiProfile = apiRes.profile || null;
        source = apiRes.source || "vorce-api";
      }
    }

    const profile = {
      ...(apiProfile || {}),
      ...(uidProfile || {}),
      ...(emailProfile || {}),
    };
    const hasAnyProfile = Boolean(uidProfile || emailProfile || apiProfile);

    if (!hasAnyProfile) {
      const lookupErr = uidRes.error || emailRes.error;
      if (lookupErr) {
        const reason = lookupErr.code ? `${lookupErr.code}: ${lookupErr.message}` : lookupErr.message;
        diag.lastError = reason;
        lastBindingDiagnostics = diag;
        throw new Error(`Gagal mengakses profil user di Firestore (${reason}).`);
      }
      const msg = `Akun (${user.email || user.uid}) belum terdaftar di organisasi VLinked/Vorce.`;
      diag.lastError = msg;
      lastBindingDiagnostics = diag;
      throw new Error(msg);
    }

    if (!companyId) {
      const msg = `Akun ${user.email || user.uid} belum terhubung ke perusahaan (companyId kosong).`;
      diag.lastError = msg;
      lastBindingDiagnostics = diag;
      log.warn("user binding missing companyId across Firestore & Vorce API", diag);
      throw new Error(msg);
    }

    const userId = user.uid;
    const idAsEmail = typeof profile.id === "string" && profile.id.includes("@") ? profile.id : "";
    const email = firstString(
      profile.email,
      profile.alamatEmail,
      profile.userEmail,
      user.email,
      idAsEmail
    );
    const displayName = firstString(
      profile.displayName,
      profile.namaKaryawan,
      profile.name,
      profile.fullName,
      profile.nama,
      profile.namaLengkap,
      profile.username,
      user.displayName,
      email
    );
    const profileCompanyName = firstString(
      apiCompanyName,
      extractCompanyName(emailProfile),
      extractCompanyName(uidProfile),
      extractCompanyName(apiProfile)
    );
    const companyName = await readCompanyName(db, companyId, profileCompanyName);

    const binding = {
      userId,
      companyId,
      companyName,
      email,
      displayName,
      firebaseUid: user.uid,
    };

    diag.source = source;
    diag.resolvedCompanyId = companyId;
    lastBindingDiagnostics = diag;

    tokenStore.setCachedSession({
      uid: user.uid,
      userId: binding.userId,
      email: binding.email,
      displayName: binding.displayName,
      companyId: binding.companyId,
      companyName: binding.companyName || "Vlinked",
      hasToken: true,
    });

    log.info("user binding resolved", {
      userId: binding.userId,
      companyId: binding.companyId,
      source,
    });

    return binding;
  } catch (err) {
    const cached = tokenStore.getCachedSession();
    if (cached?.companyId && (cached?.uid === user.uid || cached?.email === user.email)) {
      log.warn("Firestore binding lookup failed at startup; using cached binding", { err: err.message });
      return {
        userId: user.uid,
        companyId: cached.companyId,
        companyName: cached.companyName || "Vlinked",
        email: cached.email || user.email || "",
        displayName: cached.displayName || user.displayName || cached.email || "",
        firebaseUid: user.uid,
      };
    }
    throw err;
  }
}

function getLastBindingDiagnostics() {
  return { ...lastBindingDiagnostics };
}

module.exports = {
  getAuthenticatedBinding,
  getLastBindingDiagnostics,
  // Exported for unit testing
  _extractCompanyId: extractCompanyId,
  _unwrapApiPayload: unwrapApiPayload,
  _decodeJwtPayload: decodeJwtPayload,
};
