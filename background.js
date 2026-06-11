/*
 * HAR Capture - background service worker
 *
 * Uses the chrome.debugger API (Chrome DevTools Protocol "Network" domain) to
 * record all network traffic for every tab in the focused window, then writes a
 * HAR 1.2 file to the default downloads folder when the user stops the capture.
 *
 * Capture works without DevTools being open. Edge shows an automatic
 * "HAR Capture started debugging this browser" notice bar while a session is
 * active; this is expected and disappears when the capture is stopped.
 */

const PROTOCOL_VERSION = "1.3";
const CREATOR = { name: "HAR Capture (Edge)", version: "1.0.0" };
const MAX_BODY_SIZE = 10 * 1024 * 1024; // skip storing response bodies larger than 10 MB
const STORAGE_KEY = "harCaptureSession";
const KEEPALIVE_ALARM = "harCaptureKeepAlive";

// In-memory session. Mirrored to chrome.storage.local so an unexpected service
// worker restart does not lose already-completed entries.
let session = null;
let lastPersist = 0;

/* ------------------------------------------------------------------ helpers */

function nowSec() {
  return Date.now() / 1000;
}

function isCapturableUrl(url) {
  if (!url) return true; // brand new tabs (about:blank) are fine to attach to
  return (
    url.startsWith("http://") ||
    url.startsWith("https://") ||
    url.startsWith("file://") ||
    url === "about:blank"
  );
}

function sendCommand(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (result) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(result);
      }
    });
  });
}

function attachDebugger(tabId) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, PROTOCOL_VERSION, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

function detachDebugger(tabId) {
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      // Ignore errors (tab may already be gone / detached).
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

/* ------------------------------------------------------------- session state */

function newSession(windowId) {
  return {
    capturing: true,
    windowId,
    startedDateTime: new Date().toISOString(),
    tabs: {}, // tabId -> { url, title, status: "attached" | "failed", error? }
    pending: {}, // "tabId:requestId" -> partial record
    entries: [], // finished HAR entries
  };
}

async function persist(force) {
  if (!session) return;
  const t = Date.now();
  if (!force && t - lastPersist < 2000) return;
  lastPersist = t;
  await chrome.storage.local.set({
    [STORAGE_KEY]: {
      capturing: session.capturing,
      windowId: session.windowId,
      startedDateTime: session.startedDateTime,
      tabs: session.tabs,
      entries: session.entries,
    },
  });
}

async function restoreSession() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const saved = data[STORAGE_KEY];
  if (saved && saved.capturing) {
    session = newSession(saved.windowId);
    session.startedDateTime = saved.startedDateTime;
    session.tabs = saved.tabs || {};
    session.entries = saved.entries || [];
    // The debugger attachment may have been dropped while the worker was idle.
    // Re-attach to the tabs we were tracking so capture continues.
    for (const tabId of Object.keys(session.tabs)) {
      try {
        const tab = await chrome.tabs.get(Number(tabId));
        await ensureAttached(tab.id, tab);
      } catch {
        delete session.tabs[tabId];
      }
    }
    updateBadge();
  }
}

/* ----------------------------------------------------------- attach handling */

async function ensureAttached(tabId, tab) {
  if (!session || !session.capturing) return;
  const key = String(tabId);
  if (session.tabs[key] && session.tabs[key].status === "attached") return;
  try {
    await attachDebugger(tabId);
    await sendCommand(tabId, "Network.enable");
    session.tabs[key] = {
      url: tab ? tab.url : undefined,
      title: tab ? tab.title : undefined,
      status: "attached",
    };
  } catch (err) {
    session.tabs[key] = {
      url: tab ? tab.url : undefined,
      title: tab ? tab.title : undefined,
      status: "failed",
      error: err.message,
    };
  }
  await persist(true);
}

/* ------------------------------------------------------- CDP event handling */

function recordKey(source, requestId) {
  return `${source.tabId}:${requestId}`;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!session || !session.capturing || source.tabId == null) return;
  try {
    handleEvent(source, method, params);
  } catch (err) {
    console.error("HAR Capture event error", method, err);
  }
});

function handleEvent(source, method, params) {
  const key = recordKey(source, params.requestId);

  switch (method) {
    case "Network.requestWillBeSent": {
      if (params.redirectResponse) {
        // The in-flight request was redirected: finalize the previous leg.
        const prev = session.pending[key];
        if (prev) {
          prev.response = params.redirectResponse;
          prev.finishedTime = params.timestamp;
          finalizeEntry(key, prev);
        }
      }
      session.pending[key] = {
        tabId: source.tabId,
        requestId: params.requestId,
        request: params.request,
        wallTime: params.wallTime,
        startTime: params.timestamp,
        resourceType: params.type,
        requestExtraHeaders: null,
        response: null,
        responseExtraHeaders: null,
        dataLength: 0,
        encodedDataLength: 0,
        finishedTime: null,
        failed: false,
        errorText: null,
        fromCache: false,
      };
      break;
    }

    case "Network.requestWillBeSentExtraInfo": {
      const rec = session.pending[key];
      if (rec) rec.requestExtraHeaders = params.headers;
      break;
    }

    case "Network.responseReceived": {
      const rec = session.pending[key];
      if (rec) {
        rec.response = params.response;
        rec.resourceType = params.type || rec.resourceType;
        rec.fromCache = !!params.response.fromDiskCache;
      }
      break;
    }

    case "Network.responseReceivedExtraInfo": {
      const rec = session.pending[key];
      if (rec) rec.responseExtraHeaders = params.headers;
      break;
    }

    case "Network.dataReceived": {
      const rec = session.pending[key];
      if (rec) {
        rec.dataLength += params.dataLength || 0;
        rec.encodedDataLength += params.encodedDataLength || 0;
      }
      break;
    }

    case "Network.loadingFinished": {
      const rec = session.pending[key];
      if (rec) {
        rec.finishedTime = params.timestamp;
        if (params.encodedDataLength) rec.encodedDataLength = params.encodedDataLength;
        // Fetch the body asynchronously, then finalize.
        fetchBodyAndFinalize(key, rec);
      }
      break;
    }

    case "Network.loadingFailed": {
      const rec = session.pending[key];
      if (rec) {
        rec.finishedTime = params.timestamp;
        rec.failed = true;
        rec.errorText = params.errorText;
        finalizeEntry(key, rec);
      }
      break;
    }
  }
}

async function fetchBodyAndFinalize(key, rec) {
  try {
    if (rec.encodedDataLength <= MAX_BODY_SIZE) {
      const body = await sendCommand(rec.tabId, "Network.getResponseBody", {
        requestId: rec.requestId,
      });
      rec.body = body.body;
      rec.bodyBase64 = body.base64Encoded;
    }
  } catch {
    // No body available (redirects, 204s, cached, already evicted) - ignore.
  }
  finalizeEntry(key, rec);
}

/* --------------------------------------------------------- HAR construction */

function headersObjectToArray(obj) {
  const out = [];
  if (!obj) return out;
  for (const name of Object.keys(obj)) {
    const raw = obj[name];
    const value = raw == null ? "" : String(raw);
    // CDP joins duplicate headers with newlines.
    for (const part of value.split("\n")) {
      out.push({ name, value: part });
    }
  }
  return out;
}

function pickHeaders(extra, base) {
  if (extra && Object.keys(extra).length) return headersObjectToArray(extra);
  return headersObjectToArray(base);
}

function parseRequestCookies(headers) {
  const cookieHeader = headers.find((h) => h.name.toLowerCase() === "cookie");
  if (!cookieHeader) return [];
  return cookieHeader.value
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf("=");
      return idx === -1
        ? { name: pair, value: "" }
        : { name: pair.slice(0, idx), value: pair.slice(idx + 1) };
    });
}

function parseResponseCookies(headers) {
  const out = [];
  for (const h of headers) {
    if (h.name.toLowerCase() !== "set-cookie") continue;
    const parts = h.value.split(";").map((p) => p.trim());
    const [nameValue, ...attrs] = parts;
    const eq = nameValue.indexOf("=");
    const cookie = {
      name: eq === -1 ? nameValue : nameValue.slice(0, eq),
      value: eq === -1 ? "" : nameValue.slice(eq + 1),
    };
    for (const attr of attrs) {
      const [k, v] = attr.split("=");
      const key = k.toLowerCase();
      if (key === "path") cookie.path = v;
      else if (key === "domain") cookie.domain = v;
      else if (key === "expires") cookie.expires = new Date(v).toISOString?.() || v;
      else if (key === "httponly") cookie.httpOnly = true;
      else if (key === "secure") cookie.secure = true;
    }
    out.push(cookie);
  }
  return out;
}

function parseQueryString(url) {
  try {
    const u = new URL(url);
    const out = [];
    for (const [name, value] of u.searchParams.entries()) {
      out.push({ name, value });
    }
    return out;
  } catch {
    return [];
  }
}

function buildPostData(request) {
  if (!request.hasPostData && !request.postData && !request.postDataEntries) {
    return undefined;
  }
  const contentTypeHeader = Object.keys(request.headers || {}).find(
    (h) => h.toLowerCase() === "content-type"
  );
  const mimeType = contentTypeHeader ? request.headers[contentTypeHeader] : "";
  let text = request.postData || "";
  if (!text && Array.isArray(request.postDataEntries)) {
    text = request.postDataEntries
      .map((e) => (e.bytes ? safeAtob(e.bytes) : ""))
      .join("");
  }
  return { mimeType: mimeType || "", text };
}

function safeAtob(b64) {
  try {
    return atob(b64);
  } catch {
    return "";
  }
}

function computeTimings(rec) {
  const timing = rec.response && rec.response.timing;
  if (!timing) {
    return { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 0, receive: 0 };
  }
  const firstNonNegative = (vals) => {
    const v = vals.find((n) => n >= 0);
    return v === undefined ? -1 : v;
  };

  const blocked = firstNonNegative([timing.dnsStart, timing.connectStart, timing.sendStart]);

  let dns = -1;
  if (timing.dnsStart >= 0) {
    const end = firstNonNegative([timing.connectStart, timing.sendStart]);
    dns = (end >= 0 ? end : timing.dnsEnd) - timing.dnsStart;
  }

  let connect = -1;
  let ssl = -1;
  if (timing.connectStart >= 0) {
    connect = timing.sendStart - timing.connectStart;
    if (timing.sslStart >= 0 && timing.sslEnd >= 0) {
      ssl = timing.sslEnd - timing.sslStart;
    }
  }

  const send = Math.max(0, timing.sendEnd - timing.sendStart);
  const wait = Math.max(0, timing.receiveHeadersEnd - timing.sendEnd);

  let receive = 0;
  if (rec.finishedTime != null) {
    const total = (rec.finishedTime - timing.requestTime) * 1000;
    receive = Math.max(0, total - timing.receiveHeadersEnd);
  }

  return {
    blocked: blocked >= 0 ? blocked : -1,
    dns,
    connect,
    ssl,
    send,
    wait,
    receive,
  };
}

function finalizeEntry(key, rec) {
  if (!session) return;
  delete session.pending[key];

  const request = rec.request || {};
  const response = rec.response || {};
  const reqHeaders = pickHeaders(rec.requestExtraHeaders, request.headers);
  const resHeaders = pickHeaders(rec.responseExtraHeaders, response.headers);

  const httpVersion = response.protocol || "HTTP/1.1";

  const postData = buildPostData(request);

  const harRequest = {
    method: request.method || "GET",
    url: request.url || "",
    httpVersion,
    cookies: parseRequestCookies(reqHeaders),
    headers: reqHeaders,
    queryString: parseQueryString(request.url || ""),
    headersSize: -1,
    bodySize: postData && postData.text ? postData.text.length : 0,
  };
  if (postData) harRequest.postData = postData;

  const bodySize = rec.encodedDataLength || rec.dataLength || 0;
  const content = {
    size: rec.dataLength || 0,
    mimeType: response.mimeType || "x-unknown",
  };
  if (rec.body != null) {
    content.text = rec.body;
    if (rec.bodyBase64) content.encoding = "base64";
    if (!rec.dataLength) {
      content.size = rec.bodyBase64 ? Math.floor((rec.body.length * 3) / 4) : rec.body.length;
    }
  }
  const compression = content.size - bodySize;
  if (compression > 0) content.compression = compression;

  const harResponse = {
    status: rec.failed ? 0 : response.status || 0,
    statusText: rec.failed ? rec.errorText || "Failed" : response.statusText || "",
    httpVersion,
    cookies: parseResponseCookies(resHeaders),
    headers: resHeaders,
    content,
    redirectURL: findHeader(resHeaders, "location") || "",
    headersSize: -1,
    bodySize: rec.failed ? -1 : bodySize,
  };
  if (rec.fromCache) harResponse._fromCache = "disk";

  const timings = computeTimings(rec);
  const time = Object.values(timings).reduce(
    (sum, v) => (v > 0 ? sum + v : sum),
    0
  );

  const entry = {
    startedDateTime: rec.wallTime
      ? new Date(rec.wallTime * 1000).toISOString()
      : new Date().toISOString(),
    time,
    request: harRequest,
    response: harResponse,
    cache: {},
    timings,
    _resourceType: rec.resourceType,
    _tabId: rec.tabId,
  };

  if (response.remoteIPAddress) entry.serverIPAddress = response.remoteIPAddress;
  if (response.connectionId != null) entry.connection = String(response.connectionId);

  session.entries.push(entry);
  updateBadge();
  persist(false);
}

function findHeader(headers, name) {
  const h = headers.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

function buildHar() {
  return {
    log: {
      version: "1.2",
      creator: CREATOR,
      pages: [],
      entries: session.entries.slice().sort((a, b) => {
        return new Date(a.startedDateTime) - new Date(b.startedDateTime);
      }),
    },
  };
}

/* ------------------------------------------------------------------ control */

async function startCapture() {
  if (session && session.capturing) return getState();
  const win = await chrome.windows.getLastFocused({ populate: false });
  session = newSession(win.id);
  await persist(true);

  const tabs = await chrome.tabs.query({ windowId: win.id });
  for (const tab of tabs) {
    if (isCapturableUrl(tab.url)) {
      await ensureAttached(tab.id, tab);
    }
  }

  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
  updateBadge();
  return getState();
}

async function stopCapture() {
  if (!session) return { capturing: false, count: 0 };

  session.capturing = false;
  chrome.alarms.clear(KEEPALIVE_ALARM);

  // Give any in-flight body fetches a brief moment to settle.
  await new Promise((r) => setTimeout(r, 300));

  for (const tabId of Object.keys(session.tabs)) {
    await detachDebugger(Number(tabId));
  }

  const har = buildHar();
  const count = har.log.entries.length;
  const filename = makeFilename();
  await downloadHar(har, filename);

  await chrome.storage.local.remove(STORAGE_KEY);
  session = null;
  updateBadge();
  return { capturing: false, count, filename };
}

function makeFilename() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `capture-${stamp}.har`;
}

async function downloadHar(har, filename) {
  const json = JSON.stringify(har, null, 2);
  try {
    const blobUrl = await createBlobUrl(json);
    await downloadUrl(blobUrl, filename);
    // Give the browser a moment to read the blob, then revoke + tidy up.
    setTimeout(() => {
      chrome.runtime.sendMessage(
        { target: "offscreen", type: "revoke-blob-url", url: blobUrl },
        () => void chrome.runtime.lastError
      );
      closeOffscreen();
    }, 10000);
  } catch (err) {
    // Fall back to a data URL if the offscreen/blob path is unavailable.
    console.warn("HAR Capture: blob download failed, using data URL", err);
    const url = "data:application/json;charset=utf-8," + encodeURIComponent(json);
    await downloadUrl(url, filename);
  }
}

function downloadUrl(url, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download({ url, filename, saveAs: false }, (id) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(id);
    });
  });
}

async function createBlobUrl(json) {
  await ensureOffscreen();
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      { target: "offscreen", type: "make-blob-url", json },
      (res) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else if (res && res.url) resolve(res.url);
        else reject(new Error(res && res.error ? res.error : "no blob url"));
      }
    );
  });
}

async function ensureOffscreen() {
  const has = await chrome.offscreen.hasDocument();
  if (has) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "Create object URLs to download captured HAR files.",
  });
}

async function closeOffscreen() {
  try {
    if (await chrome.offscreen.hasDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    /* ignore */
  }
}

/* --------------------------------------------------------------- UI / badge */

function updateBadge() {
  if (session && session.capturing) {
    chrome.action.setBadgeBackgroundColor({ color: "#d13438" });
    const n = session.entries.length;
    chrome.action.setBadgeText({ text: n > 999 ? "999+" : String(n) });
  } else {
    chrome.action.setBadgeText({ text: "" });
  }
}

function getState() {
  if (!session) return { capturing: false, count: 0 };
  const tabs = Object.values(session.tabs);
  return {
    capturing: session.capturing,
    startedDateTime: session.startedDateTime,
    count: session.entries.length,
    windowId: session.windowId,
    attachedTabs: tabs.filter((t) => t.status === "attached").length,
    failedTabs: tabs
      .filter((t) => t.status === "failed")
      .map((t) => ({ url: t.url, error: t.error })),
  };
}

/* --------------------------------------------------------------- listeners */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.target === "offscreen") return false; // handled by offscreen.js
  (async () => {
    try {
      if (msg.type === "start") sendResponse(await startCapture());
      else if (msg.type === "stop") sendResponse(await stopCapture());
      else if (msg.type === "getState") sendResponse(getState());
      else sendResponse({ error: "unknown message" });
    } catch (err) {
      sendResponse({ error: err.message });
    }
  })();
  return true; // keep the message channel open for the async response
});

chrome.tabs.onCreated.addListener((tab) => {
  if (session && session.capturing && tab.windowId === session.windowId) {
    ensureAttached(tab.id, tab);
  }
});

chrome.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => {
  if (
    session &&
    session.capturing &&
    tab.windowId === session.windowId &&
    isCapturableUrl(tab.url) &&
    !(String(tabId) in session.tabs)
  ) {
    ensureAttached(tabId, tab);
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (session && source.tabId != null) {
    const key = String(source.tabId);
    if (session.tabs[key] && reason !== "target_closed" && session.capturing) {
      session.tabs[key].status = "failed";
      session.tabs[key].error = "detached: " + reason;
    }
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) persist(true);
});

// Restore an in-progress capture if the service worker was restarted.
restoreSession();
