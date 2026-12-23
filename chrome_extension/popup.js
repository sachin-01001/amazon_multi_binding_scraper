"use strict";
const api = typeof browser !== "undefined" ? browser : chrome;

function buildCsv(rows) {
  const headers = [
    "QueriedISBN", "MatchStatus", "MatchReason", "Title", "Author", "Binding", "ISBN", "ASIN",
    "Seller", "PubDate", "Currency", "Price", "ListPrice",
    "SalesRank", "Language", "Publisher", "WeightGrams",
    "BoxSetInfo", "BoxSetLink", "URL"
  ];
  // Leading = + - @ would run as a formula in Excel, so prefix those with an apostrophe.
  const esc = (v) => `"${String(v ?? "").replace(/^(?=[=+\-@])/, "'").replace(/"/g, '""')}"`;
  return "\uFEFF" + [
    headers.map(esc).join(","),
    ...rows.map((r) => headers.map((h) => esc(r[h])).join(","))
  ].join("\r\n");
}

function refreshUI() {
  api.storage.local.get([
    "scrapedData", "count", "queue", "totalQueued", "processedCount",
    "failedList", "lastStatus"
  ]).then((st) => {
    const liveRows = Array.isArray(st.scrapedData) ? st.scrapedData.length : (st.count || 0);
    const queueLen = Array.isArray(st.queue) ? st.queue.length : 0;
    const failedLen = Array.isArray(st.failedList) ? st.failedList.length : 0;
    document.getElementById("statusBox").innerText = st.lastStatus || "Ready";
    const rowsArr = Array.isArray(st.scrapedData) ? st.scrapedData : [];
    const matchedCnt = rowsArr.filter((r) => r.MatchStatus === "MATCHED").length;
    const partialCnt = rowsArr.filter((r) => r.MatchStatus === "PARTIAL_MATCH").length;
    const nfCnt = rowsArr.filter((r) => r.MatchStatus === "NOT FOUND").length;
    document.getElementById("statsLine").innerText =
      `Rows: ${liveRows} (M:${matchedCnt} P:${partialCnt} NF:${nfCnt}) | Q:${queueLen} | ${st.processedCount || 0}/${st.totalQueued || 0} | Fail:${failedLen}`;
  });
}

document.getElementById("scrapeBtn").addEventListener("click", () => {
  api.runtime.sendMessage({ action: "triggerScrape" });
});

document.getElementById("startBatchBtn").addEventListener("click", () => {
  const rawCodes = document.getElementById("rawCodes").value;
  const domain = document.getElementById("domainSelect").value;
  const delayMs = Number(document.getElementById("delayMs").value) || 4000;
  api.runtime.sendMessage({ action: "startBatch", rawCodes, domain, delayMs });
});

document.getElementById("pauseBtn").addEventListener("click", () => {
  api.runtime.sendMessage({ action: "pauseBatch" });
});

document.getElementById("resumeBtn").addEventListener("click", () => {
  api.runtime.sendMessage({ action: "resumeBatch" });
});

document.getElementById("stopBtn").addEventListener("click", () => {
  api.runtime.sendMessage({ action: "stopBatch" });
});

document.getElementById("retryFailedBtn").addEventListener("click", () => {
  api.runtime.sendMessage({ action: "retryFailed" });
});

// Download directly from popup context using Blob URL (works reliably in MV3 Chrome/Edge/Firefox)
document.getElementById("downloadBtn").addEventListener("click", async () => {
  try {
    const { scrapedData = [] } = await api.storage.local.get(["scrapedData"]);
    if (!Array.isArray(scrapedData) || scrapedData.length === 0) {
      document.getElementById("statusBox").innerText = "No scraped rows in storage to download.";
      return;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `Amazon_Batch_Scrape_${stamp}_${scrapedData.length}rows.csv`;
    const csv = buildCsv(scrapedData);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    document.getElementById("statusBox").innerText = `Downloaded ${scrapedData.length} rows (${filename}).`;
  } catch (err) {
    document.getElementById("statusBox").innerText = `Download error: ${String(err?.message || err)}`;
  }
});

document.getElementById("clearBtn").addEventListener("click", () => {
  api.runtime.sendMessage({ action: "clearData" });
});

setInterval(refreshUI, 1000);
refreshUI();
