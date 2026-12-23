// Injected per page. Pure reader: returns page data; matching is done in background.js.
(async () => {
  "use strict";
  const BINDING_REGEX = /\b(Mass Market Paperback|Paperback|Hardcover|Hardback|Kindle Edition|Kindle|Audible Audiobook|Audiobook|Board book|Spiral-bound|Flexibound|Library Binding|Audio CD|Box set|Leather Bound)\b/i;
  const DP_REGEX = /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?=[/?#]|$)/i;
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (v) => String(v || "").replace(/[\u200E\u200F\u202A-\u202E\u00A0]/g, " ").replace(/\s+/g, " ").trim();
  const q = (s) => document.querySelector(s);
  const textOf = (s) => clean(q(s)?.textContent);
  const firstText = (list) => {
    for (const s of list) {
      const t = textOf(s);
      if (/\d/.test(t)) return t;
    }
    return "";
  };
  const amount = (s) => (clean(s).match(/\d[\d,]*(?:\.\d{1,2})?/) || [""])[0].replace(/,/g, "");

  const isoDate = (raw) => {
    const s = clean(raw).toLowerCase();
    let m = s.match(/(\d{1,2})\s+([a-z]{3,})\.?,?\s+(\d{4})/);
    let parts = m ? [m[3], m[2], m[1]] : null;
    if (!parts) {
      m = s.match(/([a-z]{3,})\.?\s+(\d{1,2}),?\s+(\d{4})/);
      if (m) parts = [m[3], m[1], m[2]];
    }
    const month = parts ? MONTHS.indexOf(parts[1].slice(0, 3)) + 1 : 0;
    if (!month) return clean(raw);
    return `${parts[0]}-${String(month).padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
  };

  const binding = (raw) => {
    const m = clean(raw).match(BINDING_REGEX);
    if (!m) return "";
    if (/^hardback$/i.test(m[1])) return "Hardcover";
    if (/^kindle/i.test(m[1])) return "Kindle Edition";
    return m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
  };

  const grams = (raw) => {
    const m = clean(raw).match(/([\d.,]+)\s*(kg|kilograms?|grams?|gms?|g|ounces?|oz|pounds?|lbs?)\b/i);
    if (!m) return "";
    const u = m[2].toLowerCase();
    const factor = /^k/.test(u) ? 1000 : /^g/.test(u) ? 1 : /^o/.test(u) ? 28.3495 : 453.592;
    return String(Math.round(parseFloat(m[1].replace(/,/g, "")) * factor));
  };

  const detailMap = () => {
    const map = {};
    const put = (k, v) => {
      const key = clean(k).replace(/[:\s]+$/, "").toLowerCase();
      const val = clean(v).replace(/^[:\s]+/, "");
      if (key && val && !map[key]) map[key] = val;
    };
    document.querySelectorAll("#detailBullets_feature_div li, #detailBulletsWrapper_feature_div li").forEach((li) => {
      const label = li.querySelector(".a-text-bold");
      if (label) put(label.textContent, clean(li.textContent).replace(clean(label.textContent), ""));
    });
    document.querySelectorAll('[id^="productDetails"] tr, .prodDetTable tr').forEach((tr) => {
      put(tr.querySelector("th")?.textContent, tr.querySelector("td")?.textContent);
    });
    document.querySelectorAll('[id^="rpi-attribute-"]').forEach((el) => {
      put(el.querySelector(".rpi-attribute-label")?.textContent, el.querySelector(".rpi-attribute-value")?.textContent);
    });
    return map;
  };

  // Amazon uses several layouts, so try each place that can name the current format.
  const findBinding = (map, title, series) => {
    // 1. Line under the title, e.g. "Paperback – 15 November 2026"
    for (const el of document.querySelectorAll("#productSubtitle, #title span, #titleSection span, #bylineInfo_feature_div + div span")) {
      if (el.id === "productTitle") continue;
      const t = clean(el.textContent);
      const b = t.length < 80 && binding(t);
      if (b && t.toLowerCase().startsWith(b.split(" ")[0].toLowerCase())) return b;
    }
    // 2. Product details, where the label itself is the format: "Paperback : 96 pages"
    for (const key of Object.keys(map)) {
      const b = binding(key);
      if (b && key.length <= b.length + 2) return b;
    }
    // 3. Selected swatch (it has no link to another product)
    const swatches = [...document.querySelectorAll('#tmmSwatches .selected, #formats .selected, [id^="tmm-grid-swatch"].selected')];
    document.querySelectorAll('#tmmSwatches a[href^="javascript"], #formats a[href^="javascript"]').forEach((a) => swatches.push(a));
    for (const el of swatches) {
      const b = binding(el.textContent);
      if (b) return b;
    }
    // 4. Details field, title, then the format named in the series link
    return binding(map.binding || map.format) || binding(title) ||
      binding(series?.href.match(/[?&]binding=([a-z_]+)/i)?.[1]?.replace(/_/g, " "));
  };

  for (let i = 0; i < 12; i++) {
    if (q("#productTitle, [data-component-type='s-search-result'], form[action*='validateCaptcha']")) break;
    await sleep(500);
  }

  const bodyStart = clean(document.body?.textContent).slice(0, 3000).toLowerCase();
  const hasTitle = Boolean(q("#productTitle"));
  const blocked = Boolean(q("form[action*='validateCaptcha'], #captchacharacters")) ||
    (!hasTitle && /503|service unavailable|robot check|something went wrong/i.test(document.title + " " + bodyStart.slice(0, 300)));

  const searchAsins = [...document.querySelectorAll('[data-component-type="s-search-result"][data-asin]')]
    .filter((el) => !el.classList.contains("AdHolder"))
    .map((el) => el.getAttribute("data-asin")).filter(Boolean).slice(0, 4);

  const bindingUrls = [...new Set([...document.querySelectorAll('#tmmSwatches a[href], #formats a[href], [id^="tmm-grid-swatch"] a[href]')]
    .map((a) => (a.getAttribute("href") || "").match(DP_REGEX)?.[1])
    .filter(Boolean)
    .map((asin) => `${location.origin}/dp/${asin.toUpperCase()}`))].slice(0, 6);

  if (!hasTitle) return { blocked, searchAsins, bindingUrls, row: null };

  const map = detailMap();
  const find = (...keys) => {
    for (const k of keys) {
      const hit = Object.keys(map).find((name) => name.startsWith(k));
      if (hit) return map[hit];
    }
    return "";
  };

  const urlAsin = location.pathname.match(DP_REGEX)?.[1] || "";
  const asin = (q("input#ASIN, input[name='ASIN']")?.value || urlAsin || find("asin")).toUpperCase();
  const isbn13 = find("isbn-13", "isbn 13").replace(/\D/g, "");
  const isbn10 = find("isbn-10", "isbn 10").replace(/[^0-9X]/gi, "").toUpperCase();

  const authors = [...new Set([...document.querySelectorAll("#bylineInfo .author a.a-link-normal, #bylineInfo .contributorNameID")]
    .map((a) => clean(a.textContent)).filter((n) => n && !/visit|search|follow/i.test(n)))].slice(0, 5).join(", ");

  const price = amount(firstText([
    "#corePriceDisplay_desktop_feature_div .priceToPay .a-offscreen",
    "#corePriceDisplay_desktop_feature_div .priceToPay .a-price-whole",
    "#corePrice_feature_div .a-price .a-offscreen",
    "#tmmSwatches .swatchElement.selected .a-color-price",
    "#tmmSwatches .selected .slot-price",
    '[id^="tmm-grid-swatch"].selected .slot-price',
    "#kindle-price", "#price",
    "#buybox .a-price .a-offscreen",
    ".priceToPay .a-offscreen", ".apexPriceToPay .a-offscreen"
  ]));
  const listPrice = amount(firstText([
    "#corePriceDisplay_desktop_feature_div .basisPrice .a-offscreen",
    ".basisPrice .a-offscreen", "#listPrice"
  ]));

  const rawPublisher = find("publisher");
  const dateInPublisher = rawPublisher.match(/\(([^)]*\d{4})\)/)?.[1] || "";
  const series = q("#seriesBulletWidget_feature_div a, #seriesTitle_feature_div a");
  const title = textOf("#productTitle");

  return {
    blocked: false,
    searchAsins,
    bindingUrls,
    row: {
      Title: title,
      Author: authors,
      Binding: findBinding(map, title, series),
      ISBN: isbn13 || isbn10,
      ISBN13: isbn13,
      ISBN10: isbn10,
      ASIN: asin,
      Seller: textOf("#sellerProfileTriggerId") || textOf('[offer-display-feature-name="desktop-merchant-info"] .offer-display-feature-text-message') || textOf("#merchant-info"),
      PubDate: isoDate(find("publication date") || dateInPublisher),
      Currency: location.hostname.endsWith("amazon.in") ? "INR" : "USD",
      Price: price,
      ListPrice: listPrice,
      SalesRank: amount((find("best sellers rank", "amazon bestsellers rank") || textOf("#SalesRank") || textOf("#detailBulletsWrapper_feature_div").match(/#\s*\d[\d,]*\s+in\s+Books/i)?.[0] || "").match(/#?\s*\d[\d,]*/)?.[0]),
      Language: find("language"),
      Publisher: clean(rawPublisher.split(";")[0].replace(/\([^)]*\d{4}[^)]*\)/, "")),
      WeightGrams: grams(find("item weight", "weight")) || grams(find("package dimensions", "product dimensions", "dimensions").split(";")[1]),
      BoxSetInfo: clean(series?.textContent),
      BoxSetLink: series?.href || "",
      URL: `${location.origin}/dp/${asin}`
    }
  };
})();
