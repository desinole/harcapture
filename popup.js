const dot = document.getElementById("dot");
const statusEl = document.getElementById("status");
const countEl = document.getElementById("count");
const elapsedEl = document.getElementById("elapsed");
const toggleBtn = document.getElementById("toggle");
const warnEl = document.getElementById("warn");

let state = { capturing: false, count: 0 };
let startMs = null;
let timer = null;

function send(type) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type }, (res) => resolve(res || {}));
  });
}

function formatElapsed(ms) {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function render() {
  countEl.textContent = state.count ?? 0;

  if (state.capturing) {
    dot.classList.add("live");
    statusEl.textContent =
      `Capturing • ${state.attachedTabs ?? 0} tab(s)`;
    toggleBtn.textContent = "Stop & save .har";
    toggleBtn.className = "stop";
    if (state.startedDateTime && startMs == null) {
      startMs = new Date(state.startedDateTime).getTime();
    }
    if (!timer) {
      timer = setInterval(() => {
        if (startMs != null) {
          elapsedEl.textContent = formatElapsed(Date.now() - startMs);
        }
      }, 1000);
    }
    if (state.failedTabs && state.failedTabs.length) {
      warnEl.textContent =
        `${state.failedTabs.length} tab(s) could not be captured ` +
        `(e.g. browser pages or tabs with DevTools open).`;
    } else {
      warnEl.textContent = "";
    }
  } else {
    dot.classList.remove("live");
    statusEl.textContent = "Idle";
    toggleBtn.textContent = "Start capture";
    toggleBtn.className = "start";
    elapsedEl.textContent = "0:00";
    startMs = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }
}

async function refresh() {
  const res = await send("getState");
  if (!res.error) state = res;
  render();
}

toggleBtn.addEventListener("click", async () => {
  toggleBtn.disabled = true;
  warnEl.textContent = "";
  try {
    if (state.capturing) {
      const res = await send("stop");
      if (res.error) {
        warnEl.textContent = res.error;
      } else {
        statusEl.textContent = `Saved ${res.filename} (${res.count} requests)`;
        state = { capturing: false, count: 0 };
        startMs = null;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        render();
        statusEl.textContent = `Saved ${res.filename} (${res.count} requests)`;
      }
    } else {
      const res = await send("start");
      if (res.error) warnEl.textContent = res.error;
      else state = res;
      render();
    }
  } finally {
    toggleBtn.disabled = false;
  }
});

// Live-update while the popup is open.
setInterval(refresh, 1000);
refresh();
