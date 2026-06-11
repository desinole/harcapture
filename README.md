# HAR Capture (Microsoft Edge extension)

A Manifest V3 browser extension for Microsoft Edge that records all network
traffic for the **active tab** and saves it as a `.har` file to your default
downloads folder. You start and stop the capture from the toolbar popup.

## How it works

The extension uses the `chrome.debugger` API (the Chrome DevTools Protocol
`Network` domain) to record requests and responses. This is the same mechanism
DevTools uses, so it captures full request/response data **without needing
DevTools open**.

- On **Start**, it connects to the active tab of the currently focused window.
  The capture keeps running across page navigations within that same tab.
- Every request/response (status, headers, cookies, query string, post data,
  timings, and response body up to 10 MB) is collected.
- On **Stop**, the data is written as a HAR 1.2 file named
  `capture-YYYYMMDD-HHmmss.har` and downloaded automatically.

> While a capture is running, Edge shows an automatic
> **"HAR Capture started debugging this browser"** notice bar. This is a
> built-in browser security notice for the debugger API and disappears when you
> stop the capture.

## Install (load unpacked)

1. Open Edge and go to `edge://extensions`.
2. Turn on **Developer mode** (toggle, bottom-left).
3. Click **Load unpacked** and select this folder (`harcapture`).
4. Pin **HAR Capture** from the extensions menu for easy access.

## Use

1. Click the HAR Capture toolbar icon.
2. Click **Start capture**. The badge turns red and shows the request count.
3. Browse / reproduce the issue in that window.
4. Click **Stop & save .har**. The `.har` file lands in your downloads folder.

Open the resulting file in Edge/Chrome DevTools (Network tab → import), Fiddler,
or any HAR viewer.

## Notes & limitations

- Only one debugger client may attach to a tab at a time. If the active tab
  already has **DevTools open**, or it is an internal page (`edge://`,
  `chrome://`, extension/store pages), it cannot be captured; the popup reports
  this.
- Response bodies larger than 10 MB are omitted from the HAR to keep the file
  manageable (see `MAX_BODY_SIZE` in `background.js`).
- Captures are scoped to the tab that was active when you pressed Start.
  Switching to a different tab afterwards does not change what is recorded.

## Project layout

| File | Purpose |
| --- | --- |
| `manifest.json` | MV3 manifest (permissions, popup, background worker). |
| `background.js` | Capture engine: debugger attach, CDP event handling, HAR build, download. |
| `popup.html` / `popup.js` | Start/stop UI with live status, request count, and elapsed timer. |
| `generate-icons.js` | Regenerates the PNG icons in `icons/`. |
| `test-har.js` | Node test that mocks `chrome.*` and validates HAR output. |

## Development

```powershell
node test-har.js        # run the HAR builder test
node generate-icons.js  # regenerate icons
```
