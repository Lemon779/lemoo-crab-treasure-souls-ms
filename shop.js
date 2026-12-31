// Crab Treasure Souls — commerce layer (Microsoft Store alpha, 31/12/2026).
// Digital Goods API (Edge 134+, PWA/MSIX from Microsoft Store), service
// https://store.microsoft.com/billing, item ID = product_id.
// Honesty rules (same as other LEMOO games):
// - Prices shown come from getDetails() when the Store service answers;
//   referencePriceUsd is the Partner Center catalogue price used only as
//   fallback display outside the Store build.
// - Entitlement only from listPurchases()/purchase token, never local flag
//   alone: local flags cache the last Store-verified state for offline UI.
// - Grant before consume; claimed-token hash multiset prevents double grant;
//   Restore is mutexed (startup + shop + manual share one promise).
// - MS_IAP_ENABLED stays false until the 5 add-ons are In Store; shop
//   buttons stay enabled and explain, never "Coming soon"/disabled.
(function (global) {
  "use strict";
  var MS_BILLING_SERVICE = "https://store.microsoft.com/billing";
  var MS_IAP_ENABLED = false;
  // Order = cheapest first; starter is the highlighted best-value entry.
  var PRODUCTS = [
    { id: "starter", kind: "durable", referencePriceUsd: 0.99, coins: 1000,
      title: "Starter Pack", badge: "BEST START",
      desc: "1,000 microplastic to upgrade your crab. One-time pack." },
    { id: "coins_small", kind: "consumable", referencePriceUsd: 0.99, coins: 600,
      title: "Small Microplastic", badge: "",
      desc: "600 microplastic for checkpoint upgrades." },
    { id: "coins_medium", kind: "consumable", referencePriceUsd: 2.49, coins: 2000,
      title: "Medium Microplastic", badge: "POPULAR",
      desc: "2,000 microplastic — better value per piece." },
    { id: "remove_ads_pro", kind: "durable", referencePriceUsd: 2.49, coins: 0,
      grantsPro: true, title: "Pro Pack (Lifetime)", badge: "",
      desc: "Lifetime Pro: 2x microplastic drops, all sea themes unlocked, Pro badge. This game has no ads — Pro is the reward/theme pack." },
    { id: "premium_pass", kind: "subscription", referencePriceUsd: 2.49, coins: 0,
      grantsPremium: true, title: "Premium Pass", badge: "",
      desc: "Monthly: 3x microplastic drops, 500 bonus microplastic every day, all sea themes unlocked. Auto-renews monthly until cancelled in your Microsoft account." }
  ];
  var THEMES = [
    { id: "sunset", title: "Deep Sea", cost: 0, filter: "" },
    { id: "neon", title: "Golden Tide", cost: 800, filter: "hue-rotate(-24deg) saturate(1.3) brightness(1.06)" },
    { id: "gold", title: "Abyss Glow", cost: 1500, filter: "hue-rotate(48deg) saturate(1.35) contrast(1.06)" }
  ];
  var RACE_REWARDS = { enemy: 60, midBoss: 300, boss: 500 };

  function product(id) { for (var i = 0; i < PRODUCTS.length; i++) if (PRODUCTS[i].id === id) return PRODUCTS[i]; return null; }
  function rewardFor(kind, ent) {
    var base = RACE_REWARDS[kind] || 60;
    var mult = ent && ent.premium ? 3 : ent && ent.pro ? 2 : 1;
    return base * mult;
  }
  function entitlementFromPurchases(purchases) {
    var owned = [];
    (purchases || []).forEach(function (p) { if (p && product(p.itemId) && owned.indexOf(p.itemId) < 0) owned.push(p.itemId); });
    var premium = owned.indexOf("premium_pass") >= 0;
    var pro = premium || owned.indexOf("remove_ads_pro") >= 0;
    return { ownedIds: owned, pro: pro, premium: premium };
  }
  function tokenHash(token) {
    var h1 = 0x811c9dc5, h2 = 0x01000193, s = String(token);
    for (var i = 0; i < s.length; i++) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (s.charCodeAt(s.length - 1 - i) + i), 0x85ebca6b) >>> 0;
    }
    return ("0000000" + h1.toString(16)).slice(-8) + ("0000000" + h2.toString(16)).slice(-8);
  }
  // Restore/claim: grant unclaimed consumable+durable coins once per token
  // occurrence (multiset), then consume consumables. opts: claimedCount(hash),
  // onGrant(coins, hash, itemId). Returns entitlement + claim summary.
  function restorePurchases(service, opts) {
    opts = opts || {};
    if (!service) return Promise.resolve(null);
    return service.listPurchases().then(function (purchases) {
      var ent = entitlementFromPurchases(purchases);
      var occurrence = {}, claimedCoins = 0, claimedCount = 0, found = 0, already = 0;
      var chain = Promise.resolve();
      (purchases || []).forEach(function (item) {
        var p = item && product(item.itemId);
        if (!p || typeof item.purchaseToken !== "string" || !item.purchaseToken) return;
        found++;
        chain = chain.then(function () {
          var hash = tokenHash(item.purchaseToken);
          var n = (occurrence[hash] = (occurrence[hash] || 0) + 1);
          var claimedBefore = typeof opts.claimedCount === "function" ? Number(opts.claimedCount(hash)) || 0 : 0;
          var isClaimed = claimedBefore >= n;
          if (isClaimed) already++;
          var grant = isClaimed ? 0 : (p.coins || 0);
          return Promise.resolve().then(function () { return opts.onGrant ? opts.onGrant(grant, hash, item.itemId) : null; })
            .then(function () {
              if (grant > 0) { claimedCoins += grant; claimedCount++; }
              if (p.kind === "consumable") return service.consume(item.purchaseToken).catch(function () {});
            })
            .catch(function () { /* grant failed: do not consume, retry on next restore */ });
        });
      });
      return chain.then(function () {
        ent.claimedCoins = claimedCoins; ent.claimedCount = claimedCount;
        ent.foundCount = found; ent.alreadyClaimedCount = already;
        return ent;
      });
    }).catch(function () { return null; });
  }
  function purchase(service, productId, opts) {
    opts = opts || {};
    var p = product(productId);
    if (!service || !p) return Promise.resolve({ status: "unavailable" });
    return service.getDetails([productId]).then(function (details) {
      var d = (details || []).filter(function (x) { return x && x.itemId === productId && x.price && Number(x.price.value) > 0; })[0];
      if (!d) return { status: "unavailable" };
      var Ctor = opts.paymentRequestCtor || (typeof PaymentRequest !== "undefined" ? PaymentRequest : null);
      if (!Ctor) return { status: "unavailable" };
      var req = new Ctor(
        [{ supportedMethods: MS_BILLING_SERVICE, data: { sku: productId } }],
        { total: { label: d.title || p.title, amount: { currency: d.price.currency, value: d.price.value } } });
      return req.show().then(function (response) {
        var token = response && response.details && response.details.purchaseToken;
        if (!token) return response.complete("fail").then(function () { return { status: "error" }; });
        return response.complete("success").then(function () {
          var hash = tokenHash(token), grantFailed = false;
          return Promise.resolve().then(function () { return opts.onGrant ? opts.onGrant(p.coins || 0, hash, productId) : null; })
            .catch(function () { grantFailed = true; })
            .then(function () {
              var consumePending = grantFailed && p.kind === "consumable";
              var done = function () {
                return { status: "purchased", coins: p.coins || 0, pro: Boolean(p.grantsPro || p.grantsPremium),
                  premium: Boolean(p.grantsPremium), consumePending: consumePending, purchaseTokenHash: hash };
              };
              if (p.kind === "consumable" && !grantFailed)
                return service.consume(token).then(done, function () { consumePending = true; return done(); });
              return done();
            });
        });
      }).catch(function (err) {
        return { status: err && err.name === "AbortError" ? "cancelled" : "error" };
      });
    }).catch(function () { return { status: "unavailable" }; });
  }

  var api = { MS_BILLING_SERVICE: MS_BILLING_SERVICE, MS_IAP_ENABLED: MS_IAP_ENABLED,
    PRODUCTS: PRODUCTS, THEMES: THEMES, RACE_REWARDS: RACE_REWARDS, product: product,
    rewardFor: rewardFor, entitlementFromPurchases: entitlementFromPurchases,
    tokenHash: tokenHash, restorePurchases: restorePurchases, purchase: purchase };
  if (typeof module !== "undefined" && module.exports) { module.exports = api; return; }
  global.CrabShop = api;

  // ---------------- Browser UI ----------------
  var LS_KEY = "crab-treasure-souls-v1";
  var state = { coins: 100, claimed: {}, ent: { pro: false, premium: false, ownedIds: [] },
    theme: "sunset", ownedThemes: ["sunset"], lastDaily: "", races: 0, wins: 0 };
  try { var raw = localStorage.getItem(LS_KEY); if (raw) state = Object.assign(state, JSON.parse(raw)); } catch (e) {}
  function save() { try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) {} }
  function claimedCount(hash) { return state.claimed[hash] || 0; }
  function onGrant(coins, hash) {
    // Only coin grants consume a claimed slot; 0-coin entitlements are
    // re-derived from listPurchases() on every restore.
    if (coins > 0) { state.claimed[hash] = (state.claimed[hash] || 0) + 1; state.coins += coins; state.pendingPlastic = (state.pendingPlastic || 0) + coins; syncWallet(); }
    save(); render();
  }
  var servicePromise = null, restorePromise = null, storePrices = {};
  function openService() {
    if (!MS_IAP_ENABLED) return Promise.resolve(null);
    if (!servicePromise) {
      var fn = global.getDigitalGoodsService;
      servicePromise = typeof fn === "function"
        ? fn.call(global, MS_BILLING_SERVICE).catch(function () { return null; })
        : Promise.resolve(null);
    }
    return servicePromise;
  }
  function restore(manual) {
    if (restorePromise) return restorePromise;
    restorePromise = openService().then(function (service) {
      if (!service) { if (manual) msg("Restore works in the Microsoft Store version. / Khôi phục chỉ hoạt động trong bản Microsoft Store."); return null; }
      return restorePurchases(service, { claimedCount: claimedCount, onGrant: onGrant }).then(function (ent) {
        if (ent) {
          state.ent = { pro: ent.pro, premium: ent.premium, ownedIds: ent.ownedIds }; save(); render();
          if (manual) msg(ent.foundCount ? ("Restored " + ent.foundCount + " purchase(s)" + (ent.claimedCoins ? ", +" + ent.claimedCoins + " microplastic" : "") + ".")
            : "No previous purchases found on this Microsoft account.");
        }
        return ent;
      });
    }).then(function (r) { restorePromise = null; return r; }, function () { restorePromise = null; return null; });
    return restorePromise;
  }
  function buy(id) {
    return openService().then(function (service) {
      if (!service) { msg("Purchases open in the Microsoft Store version. / Mua gói mở trong bản Microsoft Store."); return { status: "unavailable" }; }
      return purchase(service, id, { onGrant: onGrant }).then(function (r) {
        if (r.status === "purchased") {
          if (r.pro) state.ent.pro = true;
          if (r.premium) { state.ent.premium = true; state.ent.pro = true; }
          if (state.ent.ownedIds.indexOf(id) < 0) state.ent.ownedIds.push(id);
          save(); render();
          msg("Purchased! " + (r.coins ? "+" + r.coins + " microplastic." : "Entitlement active."));
        } else if (r.status === "cancelled") msg("Purchase cancelled. / Đã hủy mua.");
        else if (r.status === "unavailable") msg("This pack is not available yet in the Store. / Gói chưa mở trên Store.");
        else msg("Purchase failed, no charge made. / Mua thất bại, chưa trừ tiền.");
        return r;
      });
    });
  }
  // Daily bonus: 100 microplastic free, 500 with Premium. Grants go to
  // the game's own microplastic wallet when it is loaded.
  function syncWallet() {
    var g = global.__game;
    if (g && typeof g.addPlastic === "function" && state.pendingPlastic > 0) {
      g.addPlastic(state.pendingPlastic); state.pendingPlastic = 0; save();
    }
  }
  (function daily() {
    var today = new Date().toISOString().slice(0, 10);
    if (state.lastDaily !== today) {
      state.lastDaily = today;
      state.coins += state.ent.premium ? 500 : 100;
      state.pendingPlastic = (state.pendingPlastic || 0) + (state.ent.premium ? 500 : 100);
      save();
    }
  })();
  global.__crabRewardMult = function () {
    return state.ent.premium ? 3 : state.ent.pro ? 2 : 1;
  };
  setInterval(syncWallet, 700);

  var root, coinEl, msgEl, listEl, themeEl;
  function msg(t) { if (msgEl) { msgEl.textContent = t; msgEl.style.display = "block"; } }
  function priceLabel(p) {
    var d = storePrices[p.id];
    if (d) return d.price.currency + " " + Number(d.price.value).toFixed(2);
    return "$" + p.referencePriceUsd.toFixed(2);
  }
  function applyTheme() {
    var t = THEMES.filter(function (x) { return x.id === state.theme; })[0] || THEMES[0];
    var game = document.getElementById("game");
    if (game) game.style.filter = t.filter;
  }
  function render() {
    if (!root) return;
    coinEl.textContent = "🦀 " + state.coins.toLocaleString("en-US") + " microplastic" +
      (state.ent.premium ? "  •  PREMIUM" : state.ent.pro ? "  •  PRO" : "");
    listEl.innerHTML = "";
    PRODUCTS.forEach(function (p, i) {
      var owned = p.kind !== "consumable" && state.ent.ownedIds.indexOf(p.id) >= 0;
      var card = document.createElement("div");
      card.className = "nrr-card" + (i === 0 ? " nrr-first" : "");
      card.innerHTML = "<div class='nrr-card-main'><div class='nrr-title'>" + p.title +
        (p.badge ? " <span class='nrr-badge'>" + p.badge + "</span>" : "") + "</div>" +
        "<div class='nrr-desc'>" + p.desc + "</div></div>";
      var btn = document.createElement("button");
      btn.className = "nrr-buy"; btn.type = "button";
      btn.textContent = owned ? "OWNED" : priceLabel(p);
      btn.setAttribute("data-product", p.id);
      btn.addEventListener("click", function () { if (!owned) buy(p.id); else msg("Already owned. / Đã sở hữu gói này."); });
      card.appendChild(btn);
      listEl.appendChild(card);
    });
    themeEl.innerHTML = "";
    THEMES.forEach(function (t) {
      var unlocked = state.ent.pro || state.ownedThemes.indexOf(t.id) >= 0;
      var b = document.createElement("button");
      b.type = "button"; b.className = "nrr-theme" + (state.theme === t.id ? " nrr-active" : "");
      b.textContent = t.title + (unlocked ? (state.theme === t.id ? " ✓" : "") : " • 🦀" + t.cost);
      b.setAttribute("data-theme", t.id);
      b.addEventListener("click", function () {
        if (!unlocked) {
          if (state.coins < t.cost) { msg("Not enough microplastic for " + t.title + ". / Chưa đủ vi nhựa."); return; }
          state.coins -= t.cost; state.ownedThemes.push(t.id);
        }
        state.theme = t.id; save(); applyTheme(); render();
      });
      themeEl.appendChild(b);
    });
  }
  function build() {
    var bar = document.createElement("div"); bar.id = "nrr-bar";
    coinEl = document.createElement("span"); coinEl.id = "nrr-coins";
    var shopBtn = document.createElement("button");
    shopBtn.id = "nrr-shop-btn"; shopBtn.type = "button"; shopBtn.textContent = "🛒 SHOP";
    bar.appendChild(coinEl); bar.appendChild(shopBtn);
    document.body.appendChild(bar);
    root = document.createElement("div"); root.id = "nrr-shop"; root.style.display = "none";
    root.innerHTML = "<div class='nrr-panel'><div class='nrr-head'><h2>🛒 SHOP</h2>" +
      "<button type='button' id='nrr-close'>✕</button></div>" +
      "<div id='nrr-msg'></div><div id='nrr-list'></div>" +
      "<h3>Sea themes (spend microplastic)</h3><div id='nrr-themes'></div>" +
      "<div class='nrr-foot'><button type='button' id='nrr-restore'>Restore purchases</button>" +
      "<a href='privacy.html'>Privacy</a></div>" +
      "<p class='nrr-note'>Microplastic is earned by defeating enemies and daily bonus. Packs are optional; the full adventure is playable free. Pro/Premium multiply microplastic drops and unlock sea themes.</p></div>";
    document.body.appendChild(root);
    msgEl = root.querySelector("#nrr-msg");
    listEl = root.querySelector("#nrr-list");
    themeEl = root.querySelector("#nrr-themes");
    shopBtn.addEventListener("click", function () { root.style.display = "flex"; render(); });
    root.querySelector("#nrr-close").addEventListener("click", function () { root.style.display = "none"; });
    root.querySelector("#nrr-restore").addEventListener("click", function () { restore(true); });
    root.addEventListener("click", function (e) { if (e.target === root) root.style.display = "none"; });
    applyTheme(); render();
    // Store prices + silent restore on startup (mutexed with manual).
    openService().then(function (service) {
      if (!service) return;
      service.getDetails(PRODUCTS.map(function (p) { return p.id; })).then(function (details) {
        (details || []).forEach(function (d) { if (d && product(d.itemId)) storePrices[d.itemId] = d; });
        render();
      }).catch(function () {});
      restore(false);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build);
  else build();
})(typeof window !== "undefined" ? window : globalThis);
