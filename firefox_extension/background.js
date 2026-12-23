"use strict";
const api = typeof browser !== "undefined" ? browser : chrome;
const ALARM = "amazonBatchWatchdog";
const DOMAINS = ["amazon.in", "amazon.com"];
const DEFAULTS = {
  queue: [], totalQueued: 0, processedCount: 0, failedList: [], retryMap: {}, consecutive503: 0,
  isRunning: false, isPaused: false, domain: "amazon.in", delayMs: 4000, nextAt: 0, runId: 0,
  workerTabId: null, scrapedData: [], lastStatus: "Ready"
};
// In memory on purpose: if the background is killed, the lock resets itself.
let busy = false;
let timer = null;

const getState = async () => ({ ...DEFAULTS, ...(await api.storage.local.get(Object.keys(DEFAULTS))) });
const setState = (patch) => api.storage.local.set(patch);
const status = (lastStatus) => setState({ lastStatus });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- identifiers ----------
const normalize = (v) => String(v || "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
const isCode = (c) => /^(97[89]\d{10}|\d{9}[\dX]|B[0-9A-Z]{9})$/.test(c);

function to10(c) {
  if (!/^978\d{10}$/.test(c)) return "";
  const core = c.slice(3, 12);
  const sum = [...core].reduce((s, d, i) => s + Number(d) * (10 - i), 0);
  const check = (11 - (sum % 11)) % 11;
  return core + (check === 10 ? "X" : String(check));
}
function to13(c) {
  if (!/^\d{9}[\dX]$/.test(c)) return "";
  const core = "978" + c.slice(0, 9);
  const sum = [...core].reduce((s, d, i) => s + Number(d) * (i % 2 ? 3 : 1), 0);
  return core + String((10 - (sum % 10)) % 10);
}
const equivalents = (c) => new Set([c, to10(c), to13(c)].filter(Boolean));

function parseCodes(text) {
  const out = new Set();
  for (const chunk of String(text || "").split(/[\n\r,;\t|]+/)) {
    const whole = normalize(chunk);
    for (const c of isCode(whole) ? [whole] : chunk.split(/\s+/).map(normalize)) {
      if (isCode(c)) out.add(c);
    }
  }
  return [...out];
}

function matchReason(row, code) {
  const wanted = equivalents(code);
  for (const field of ["ISBN13", "ISBN10", "ASIN"]) {
    if (row[field] && wanted.has(row[field])) return `${field} ${row[field]} matches`;
  }
  return "";
}

// ---------- rows ----------
async function saveRow(row) {
  const { scrapedData } = await getState();
  const sameQuery = (r) => r.QueriedISBN === row.QueriedISBN && r.Currency === row.Currency;
  const kept = scrapedData.filter((r) => {
    if (!sameQuery(r)) return true;
    if (row.MatchStatus === "MATCHED" && r.MatchStatus !== "MATCHED") return false;
    return !(r.ASIN === row.ASIN && (!r.Binding || r.Binding === row.Binding));
  });
  kept.push(row);
  await setState({ scrapedData: kept });
}

function makeRow(data, code, matchStatus, reason) {
  const { ISBN13, ISBN10, ...rest } = data;
  return { QueriedISBN: code, MatchStatus: matchStatus, MatchReason: reason, ...rest };
}

// ---------- tabs ----------
function navigate(tabId, url, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let loading = false;
    let done = false;
    let timeout = null;
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      api.tabs.onUpdated.removeListener(onUpdated);
      if (error) reject(error); else resolve();
    }
    function onUpdated(id, info) {
      if (id !== tabId) return;
      if (info.status === "loading") loading = true;
      else if (info.status === "complete" && loading) finish();
    }
    timeout = setTimeout(() => finish(), timeoutMs); // slow pages: read what is there
    api.tabs.onUpdated.addListener(onUpdated);
    api.tabs.update(tabId, { url }).catch(finish);
  });
}

async function workerTab() {
  const { workerTabId } = await getState();
  if (workerTabId != null) {
    try {
      return (await api.tabs.get(workerTabId)).id;
    } catch (_) { /* tab was closed */ }
  }
  const tab = await api.tabs.create({ url: "about:blank", active: false });
  await setState({ workerTabId: tab.id });
  return tab.id;
}

async function readTab(tabId) {
  const [frame] = await api.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  if (!frame?.result) throw new Error("Page could not be read (check site permission)");
  return frame.result;
}

async function visit(tabId, url) {
  await navigate(tabId, url);
  await sleep(800);
  const page = await readTab(tabId);
  if (page.blocked) throw Object.assign(new Error("503 / CAPTCHA"), { blocked: true });
  return page;
}

// ---------- lookup ----------
async function lookup(code, domain) {
  const tabId = await workerTab();
  const base = `https://www.${domain}`;
  const seen = new Set();
  let fallback = null;

  async function tryProduct(url) {
    if (seen.has(url) || seen.size >= 10) return null;
    seen.add(url);
    const page = await visit(tabId, url);
    if (!page.row) return null;
    const reason = matchReason(page.row, code);
    if (reason) return makeRow(page.row, code, "MATCHED", reason);
    for (const next of page.bindingUrls) {
      const hit = await tryProduct(next);
      if (hit) return hit;
    }
    return null;
  }

  // 1. Direct page (print-book ASIN equals ISBN-10).
  const direct = code.startsWith("B") || code.length === 10 ? code : to10(code);
  if (direct) {
    const hit = await tryProduct(`${base}/dp/${direct}`);
    if (hit) return hit;
  }
  // 2. Search, then each result and its bindings.
  const search = await visit(tabId, `${base}/s?k=${encodeURIComponent(code)}`);
  for (const asin of search.searchAsins) {
    const url = `${base}/dp/${asin}`;
    const hit = await tryProduct(url);
    if (hit) return hit;
    fallback = fallback || url;
  }
  if (fallback) {
    const page = await visit(tabId, fallback);
    if (page.row) return makeRow(page.row, code, "PARTIAL_MATCH", "No exact ISBN/ASIN; first search result, please verify");
  }
  return null;
}

function notFoundRow(code, domain, reason) {
  return {
    QueriedISBN: code, MatchStatus: "NOT FOUND", MatchReason: reason, Title: "NOT FOUND", ASIN: "", Binding: "",
    Currency: domain === "amazon.com" ? "USD" : "INR", URL: `https://www.${domain}/s?k=${code}`
  };
}

// ---------- queue ----------
async function stopTimers() {
  clearTimeout(timer);
  await api.alarms.clear(ALARM);
}

async function schedule(delayMs) {
  await setState({ nextAt: Date.now() + delayMs });
  clearTimeout(timer);
  timer = setTimeout(() => tick(), delayMs);
  // Browsers clamp alarms to about 30s, so this only revives a sleeping background.
  if (!(await api.alarms.get(ALARM))) await api.alarms.create(ALARM, { periodInMinutes: 0.5 });
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const s = await getState();
    if (!s.isRunning || s.isPaused || Date.now() < s.nextAt - 250) return;
    if (!s.queue.length) {
      await setState({ isRunning: false, lastStatus: `Finished ${s.processedCount}/${s.totalQueued}, failed ${s.failedList.length}` });
      await stopTimers();
      return;
    }
    const code = s.queue[0]; // stays queued until done, so a crash loses nothing
    const retries = s.retryMap[code] || 0;
    await status(`Checking ${code} on ${s.domain} (${s.processedCount + 1}/${s.totalQueued})`);
    let row = null;
    let error = null;
    try {
      row = await lookup(code, s.domain);
    } catch (e) {
      error = e;
    }
    const now = await getState();
    if (now.runId !== s.runId) return; // stopped, cleared or restarted meanwhile

    const rest = now.queue.filter((c) => c !== code);
    if (error?.blocked) {
      const count = now.consecutive503 + 1;
      if (retries < 3) {
        const backoff = Math.min(120000, Math.max(10000, s.delayMs * 2 ** (retries + 1)));
        const pause = count >= 3;
        await setState({
          queue: pause ? now.queue : [...rest, code],
          retryMap: { ...now.retryMap, [code]: retries + 1 },
          consecutive503: count,
          isPaused: now.isPaused || pause,
          lastStatus: pause ? "Auto-paused: Amazon is blocking. Solve the CAPTCHA in the worker tab, then Resume."
            : `Blocked on ${code}; retry ${retries + 1}/3 after ${backoff / 1000}s`
        });
        if (pause) await stopTimers();
        else if (!now.isPaused) await schedule(backoff);
        return;
      }
    }
    const patch = {
      queue: rest,
      processedCount: now.processedCount + 1,
      consecutive503: error ? now.consecutive503 : 0,
      lastStatus: error ? `Failed ${code}: ${error.message}` : `${row?.MatchStatus || "NOT FOUND"}: ${code}`
    };
    if (error) patch.failedList = [...now.failedList, { code, error: error.message }];
    await saveRow(row || notFoundRow(code, s.domain, error ? error.message : "No product found"));
    if (!rest.length) {
      Object.assign(patch, { isRunning: false, isPaused: false,
        lastStatus: `Finished ${patch.processedCount}/${now.totalQueued}, failed ${(patch.failedList || now.failedList).length}` });
    }
    await setState(patch);
    if (!rest.length) await stopTimers();
    else if (!now.isPaused) await schedule(s.delayMs);
  } catch (e) {
    await status(`Error: ${e.message}`);
  } finally {
    busy = false;
  }
}

async function startRun(codes, domain, delayMs) {
  const { runId } = await getState();
  await stopTimers();
  await setState({
    queue: codes, totalQueued: codes.length, processedCount: 0, failedList: [], retryMap: {}, consecutive503: 0,
    isRunning: true, isPaused: false, domain, delayMs, runId: runId + 1, lastStatus: `Queued ${codes.length} codes`
  });
  await schedule(500);
}

// ---------- current page: all bindings ----------
async function scrapeCurrent() {
  const s = await getState();
  if (busy || (s.isRunning && !s.isPaused)) return status("Pause or stop the batch first.");
  busy = true;
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!/^https:\/\/www\.amazon\.(in|com)\//.test(tab?.url || "")) return status("Open an amazon.in or amazon.com product page.");
    const first = await readTab(tab.id);
    if (!first.row) return status("No product found on this page.");
    const code = first.row.ISBN || first.row.ASIN;
    await saveRow(makeRow(first.row, code, "MATCHED", "Current page"));
    let saved = 1;
    const others = first.bindingUrls.filter((u) => !u.endsWith("/" + first.row.ASIN));
    if (others.length) {
      const tabId = await workerTab();
      for (const url of others) {
        await status(`Reading binding ${saved + 1}/${others.length + 1}`);
        await sleep(s.delayMs);
        const page = await visit(tabId, url);
        if (!page.row) continue;
        // Other bindings carry their own ISBN, so each is queried under its own code.
        await saveRow(makeRow(page.row, page.row.ISBN || page.row.ASIN, "MATCHED", `Binding of ${code}`));
        saved++;
      }
    }
    await status(`Saved ${saved} binding(s) for ${code}`);
  } catch (e) {
    await status(`Scrape error: ${e.message}`);
  } finally {
    busy = false;
  }
}

async function handle(msg) {
  const s = await getState();
  switch (msg.action) {
    case "triggerScrape":
      return scrapeCurrent();
    case "startBatch": {
      const codes = parseCodes(msg.rawCodes);
      if (!codes.length) return status("No valid ISBN-10, ISBN-13 or ASIN found.");
      const domain = DOMAINS.includes(msg.domain) ? msg.domain : DOMAINS[0];
      return startRun(codes, domain, Math.max(2000, Number(msg.delayMs) || 4000));
    }
    case "retryFailed": {
      const codes = s.failedList.map((f) => f.code);
      if (!codes.length || s.queue.length) return status(codes.length ? "Finish or stop the batch first." : "Nothing to retry.");
      return startRun(codes, s.domain, s.delayMs);
    }
    case "pauseBatch":
      if (!s.isRunning) return undefined;
      await stopTimers();
      return setState({ isPaused: true, lastStatus: "Paused." });
    case "resumeBatch":
      if (!s.queue.length) return status("Nothing to resume.");
      await setState({ isRunning: true, isPaused: false, consecutive503: 0, lastStatus: "Resumed." });
      return schedule(500);
    case "stopBatch":
    case "clearData":
      await stopTimers();
      return setState({
        queue: [], isRunning: false, isPaused: false, runId: s.runId + 1, lastStatus: msg.action === "stopBatch" ? "Stopped." : "Cleared.",
        ...(msg.action === "clearData" ? { scrapedData: [], failedList: [], retryMap: {}, totalQueued: 0, processedCount: 0 } : {})
      });
    default:
      return undefined;
  }
}

api.runtime.onMessage.addListener((msg) => {
  handle(msg).catch((e) => status(`Error: ${e.message}`));
});
api.alarms.onAlarm.addListener((a) => {
  if (a.name === ALARM) tick();
});
api.commands.onCommand.addListener((c) => {
  if (c === "trigger-scrape") scrapeCurrent();
});
// Revive an unfinished batch after a browser or background restart.
getState().then((s) => {
  if (s.isRunning && !s.isPaused) schedule(Math.max(1000, s.nextAt - Date.now()));
});
