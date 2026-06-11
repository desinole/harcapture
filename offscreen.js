// Offscreen document. Creates and revokes Blob object URLs on behalf of the
// service worker so large HAR files can be downloaded reliably.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return false;

  if (msg.type === "make-blob-url") {
    try {
      const blob = new Blob([msg.json], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      sendResponse({ url });
    } catch (err) {
      sendResponse({ error: err.message });
    }
    return false;
  }

  if (msg.type === "revoke-blob-url") {
    try {
      URL.revokeObjectURL(msg.url);
    } catch {
      /* ignore */
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
