// Standalone test: mocks the chrome.* APIs, loads background.js, simulates a
// capture session with synthetic CDP Network events, and validates the HAR
// that would be downloaded. Run: node test-har.js
const assert = require("assert");

let onEventCb, onMessageCb;
let downloaded = null;
let capturedJson = null;

global.chrome = {
  runtime: {
    lastError: null,
    onMessage: { addListener: (cb) => (onMessageCb = cb) },
    // Emulate the offscreen document: capture the HAR JSON and hand back a URL.
    sendMessage: (msg, cb) => {
      if (msg && msg.target === "offscreen" && msg.type === "make-blob-url") {
        capturedJson = msg.json;
        cb({ url: "blob:mock-har" });
      } else {
        cb({ ok: true });
      }
    },
  },
  debugger: {
    onEvent: { addListener: (cb) => (onEventCb = cb) },
    onDetach: { addListener: () => {} },
    attach: (_t, _v, cb) => cb(),
    detach: (_t, cb) => cb(),
    sendCommand: (_t, method, _p, cb) => {
      if (method === "Network.getResponseBody") {
        cb({ body: '{"hello":"world"}', base64Encoded: false });
      } else {
        cb({});
      }
    },
  },
  tabs: {
    query: async () => [{ id: 10, url: "https://example.com", title: "Example", active: true }],
    get: async (id) => ({ id, url: "https://example.com", title: "Example", windowId: 1 }),
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
  },
  windows: { getLastFocused: async () => ({ id: 1 }) },
  storage: {
    local: {
      _d: {},
      get: async function (k) { return k in this._d ? { [k]: this._d[k] } : {}; },
      set: async function (o) { Object.assign(this._d, o); },
      remove: async function (k) { delete this._d[k]; },
    },
  },
  alarms: { create: () => {}, clear: () => {}, onAlarm: { addListener: () => {} } },
  action: { setBadgeBackgroundColor: () => {}, setBadgeText: () => {} },
  offscreen: {
    _open: false,
    hasDocument: async function () { return this._open; },
    createDocument: async function () { this._open = true; },
    closeDocument: async function () { this._open = false; },
  },
  downloads: {
    download: (opts, cb) => {
      downloaded = opts;
      cb(1);
    },
  },
};

require("./background.js");

function msg(type) {
  return new Promise((resolve) => onMessageCb({ type }, {}, resolve));
}

(async () => {
  const startState = await msg("start");
  assert.strictEqual(startState.capturing, true, "should be capturing after start");
  assert.strictEqual(startState.attachedTabs, 1, "one tab attached");

  const src = { tabId: 10 };
  const requestId = "req-1";
  const t0 = 1000;

  onEventCb(src, "Network.requestWillBeSent", {
    requestId,
    request: {
      url: "https://example.com/api?q=1",
      method: "GET",
      headers: { "User-Agent": "test", Cookie: "a=1; b=2" },
    },
    wallTime: 1700000000,
    timestamp: t0,
    type: "XHR",
  });

  onEventCb(src, "Network.responseReceived", {
    requestId,
    type: "XHR",
    response: {
      url: "https://example.com/api?q=1",
      status: 200,
      statusText: "OK",
      mimeType: "application/json",
      protocol: "h2",
      remoteIPAddress: "93.184.216.34",
      connectionId: 42,
      headers: { "Content-Type": "application/json", "Set-Cookie": "session=abc; Path=/; HttpOnly" },
      timing: {
        requestTime: t0,
        dnsStart: 0, dnsEnd: 5,
        connectStart: 5, connectEnd: 20,
        sslStart: 10, sslEnd: 20,
        sendStart: 20, sendEnd: 22,
        receiveHeadersEnd: 50,
      },
    },
  });

  onEventCb(src, "Network.dataReceived", { requestId, dataLength: 17, encodedDataLength: 17 });
  onEventCb(src, "Network.loadingFinished", { requestId, timestamp: t0 + 0.1, encodedDataLength: 17 });

  // Let the async getResponseBody / finalize settle.
  await new Promise((r) => setTimeout(r, 50));

  const stopRes = await msg("stop");
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(downloaded, "download should have been triggered");
  assert.ok(downloaded.filename.endsWith(".har"), "filename ends with .har");

  const json = capturedJson || decodeURIComponent(downloaded.url.split(",")[1]);
  const har = JSON.parse(json);

  assert.strictEqual(har.log.version, "1.2");
  assert.strictEqual(har.log.entries.length, 1, "one entry captured");

  const e = har.log.entries[0];
  assert.strictEqual(e.request.method, "GET");
  assert.strictEqual(e.response.status, 200);
  assert.strictEqual(e.response.content.text, '{"hello":"world"}');
  assert.strictEqual(e.response.content.mimeType, "application/json");
  assert.strictEqual(e.serverIPAddress, "93.184.216.34");

  // query string parsed
  assert.deepStrictEqual(e.request.queryString, [{ name: "q", value: "1" }]);
  // request cookies parsed
  assert.deepStrictEqual(
    e.request.cookies.map((c) => c.name).sort(),
    ["a", "b"]
  );
  // response cookie parsed with attributes
  const sc = e.response.cookies.find((c) => c.name === "session");
  assert.ok(sc && sc.httpOnly === true && sc.path === "/", "set-cookie parsed");
  // redirectURL empty for non-redirect
  assert.strictEqual(e.response.redirectURL, "");

  // timings sane
  assert.ok(e.timings.dns >= 0 && e.timings.connect >= 0 && e.timings.ssl >= 0);
  assert.ok(e.time > 0, "total time positive");
  assert.strictEqual(stopRes.count, 1);

  console.log("All HAR builder assertions passed.");
})().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
