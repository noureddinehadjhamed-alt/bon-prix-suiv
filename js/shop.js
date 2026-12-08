// Public E-Commerce Storefront (shop.html)
// Directly connected to Bon Prix Suiv Firebase Inventory, Delivery Rates, Owner & Rep Accounts
const shopState = {
  mainData: null,
  products: [],
  deliveryRates: [],
  reps: [],
  settings: {
    storeName: "Bon Prix Suiv",
    whatsappPhone: "0550000000",
    fbPixelId: "",
    tiktokPixelId: ""
  },
  activeRep: null, // populated when URL has ?rep=REP-XX
  repOverrides: {}, // per-product customPrice & customImages from bon_prix_suiv_rep_catalog
  searchQuery: "",
  categoryFilter: "all",
  cart: [], // [{ productId, quantity }]
  lastOrder: null,
  pixelsLoaded: false,
  bannerIndex: 0,
  bannerTimer: null,
  chatSession: null, // { id, customerName, customerPhone }
  chatDoc: null,
  chatUnsubscribe: null
};

function getUrlRepParam() {
  const params = new URLSearchParams(window.location.search);
  return params.get("rep") || "";
}

function getShopRepOverride(productId) {
  if (!shopState.activeRep || !productId) return null;
  return (shopState.repOverrides && shopState.repOverrides[`${shopState.activeRep.id}__${productId}`]) || null;
}

function getShopProductImages(p) {
  if (!p) return [];
  const ov = getShopRepOverride(p.id);
  if (ov && Array.isArray(ov.customImages) && ov.customImages.length > 0) {
    return ov.customImages;
  }
  if (Array.isArray(p.images) && p.images.length > 0) {
    return p.images;
  }
  return p.image ? [p.image] : [];
}

function getShopDiscountConfig() {
  if (shopState.activeRep) {
    return { pct: 0, mode: "always", minQty: 0, minAmount: 0 };
  }
  const s = shopState.settings || {};
  const pct = Math.min(95, Math.max(0, parseFloat(s.discountPercent) || 0));
  const mode = s.discountConditionMode || "always";
  const minQty = Math.max(0, parseInt(s.discountMinQty) || 0);
  const minAmount = Math.max(0, parseFloat(s.discountMinAmount) || 0);
  return { pct, mode, minQty, minAmount };
}

// Immediate per-item visual discount % (only when mode === 'always')
function getShopActiveDiscountPercent() {
  const cfg = getShopDiscountConfig();
  return (cfg.pct > 0 && cfg.mode === "always") ? cfg.pct : 0;
}

// Per-product discount % (product's own discount takes priority, else store-wide 'always' discount)
function getShopItemDiscountPercent(p) {
  if (shopState.activeRep) return 0;
  const prdDisc = p ? Math.min(95, Math.max(0, parseFloat(p.discountPercent) || 0)) : 0;
  if (prdDisc > 0) return prdDisc;
  return getShopActiveDiscountPercent();
}

function getShopPromoBannerText() {
  const parts = [];
  if (!shopState.activeRep) {
    const discItems = getShopVisibleProducts().filter(p => (parseFloat(p.discountPercent) || 0) > 0);
    if (discItems.length > 0) {
      const maxPct = Math.max(...discItems.map(p => parseFloat(p.discountPercent) || 0));
      parts.push(`🏷️ تخفيضات تصل إلى ${maxPct}% على ${discItems.length} منتجات مختارة!`);
    }
  }
  const cfg = getShopDiscountConfig();
  if (cfg.pct > 0) {
    if (cfg.mode === "qty_only") {
      parts.push(`🔥 تخفيض ${cfg.pct}% تلقائياً عند شراء ${cfg.minQty} منتجات أو أكثر!`);
    } else if (cfg.mode === "amount_only") {
      parts.push(`🔥 تخفيض ${cfg.pct}% تلقائياً عند الشراء بمبلغ ${cfg.minAmount.toLocaleString()} دج أو أكثر!`);
    } else if (cfg.mode === "both") {
      parts.push(`🔥 تخفيض ${cfg.pct}% عند شراء ${cfg.minQty} منتجات فأكثر وبمبلغ ${cfg.minAmount.toLocaleString()} دج فأكثر!`);
    } else {
      parts.push(`🔥 تخفيض ${cfg.pct}% على جميع منتجات المتجر!`);
    }
  }
  return parts.join("   |   ");
}

function evaluateShopCartDiscount(totalQty, itemsDiscountedSubtotal) {
  const cfg = getShopDiscountConfig();
  if (cfg.pct <= 0 || cfg.mode === "always") {
    return { eligible: false, configuredPct: 0, appliedPct: 0, discountAmount: 0, finalSubtotal: itemsDiscountedSubtotal, missingQty: 0, missingAmount: 0, mode: cfg.mode };
  }
  const qtyOk = cfg.minQty <= 0 || totalQty >= cfg.minQty;
  const amtOk = cfg.minAmount <= 0 || itemsDiscountedSubtotal >= cfg.minAmount;
  let eligible = true;
  if (cfg.mode === "qty_only") eligible = qtyOk;
  else if (cfg.mode === "amount_only") eligible = amtOk;
  else if (cfg.mode === "both") eligible = qtyOk && amtOk;

  const discountAmount = eligible ? Math.round(itemsDiscountedSubtotal * (cfg.pct / 100)) : 0;
  return {
    eligible,
    configuredPct: cfg.pct,
    appliedPct: eligible ? cfg.pct : 0,
    discountAmount,
    finalSubtotal: Math.max(0, itemsDiscountedSubtotal - discountAmount),
    missingQty: (cfg.mode === "qty_only" || cfg.mode === "both") ? Math.max(0, cfg.minQty - totalQty) : 0,
    missingAmount: (cfg.mode === "amount_only" || cfg.mode === "both") ? Math.max(0, cfg.minAmount - itemsDiscountedSubtotal) : 0,
    mode: cfg.mode
  };
}

function getShopOriginalPrice(p) {
  const base = parseFloat(p.basePrice) || 0;
  if (shopState.activeRep) {
    const ov = getShopRepOverride(p.id);
    if (ov && ov.customPrice !== null && ov.customPrice !== undefined && ov.customPrice !== "") {
      const cp = parseFloat(ov.customPrice);
      if (!isNaN(cp) && cp >= base) return cp;
    }
    const suggested = (p.repSuggestedPrice !== undefined && p.repSuggestedPrice !== "" && parseFloat(p.repSuggestedPrice) > base)
      ? parseFloat(p.repSuggestedPrice)
      : 0;
    if (suggested > base) return suggested;
    const margin = shopState.activeRep.storeMargin !== undefined ? parseFloat(shopState.activeRep.storeMargin) : 500;
    return base + Math.max(0, isNaN(margin) ? 0 : margin);
  }
  return (p.storePrice !== undefined && p.storePrice !== "" && parseFloat(p.storePrice) > 0)
    ? parseFloat(p.storePrice)
    : base;
}

function getShopProductPrice(p) {
  const orig = getShopOriginalPrice(p);
  const discPct = getShopItemDiscountPercent(p);
  if (discPct > 0) {
    return Math.max(0, Math.round(orig * (1 - discPct / 100)));
  }
  return orig;
}

function getShopReservedStock(productId) {
  const orders = (shopState.mainData && shopState.mainData.orders) ? shopState.mainData.orders : [];
  return orders
    .filter(o => (o.status === "out_for_delivery" || o.status === "pending") && !o.stockDeducted)
    .reduce((sum, o) => {
      if (Array.isArray(o.items) && o.items.length > 0) {
        return sum + o.items.filter(it => it.productId === productId).reduce((s, it) => s + (parseInt(it.quantity) || 0), 0);
      }
      return sum + (o.productId === productId ? (parseInt(o.quantity) || 0) : 0);
    }, 0);
}

function getShopAvailableStock(p) {
  if (!p) return 0;
  if (p.unlimitedStock) return 999999;
  return Math.max(0, (parseInt(p.stock) || 0) - getShopReservedStock(p.id));
}

function injectAdPixels() {
  if (shopState.pixelsLoaded) return;
  const { fbPixelId, tiktokPixelId } = shopState.settings || {};
  if (fbPixelId) {
    !(function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)})(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
    window.fbq('init', fbPixelId);
    window.fbq('track', 'PageView');
  }
  if (tiktokPixelId) {
    !(function(w,d,t){w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie"];ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);ttq.instance=function(t){for(var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e};ttq.load=function(e,n){var i="https://analytics.tiktok.com/i18n/pixel/events.js";ttq._i=ttq._i||{};ttq._i[e]=[];ttq._i[e]._u=i;ttq._t=ttq._t||{};ttq._t[e]=+new Date;ttq._o=ttq._o||{};ttq._o[e]=n||{};var o=d.createElement("script");o.type="text/javascript";o.async=!0;o.src=i+"?sdkid="+e+"&lib="+t;var a=d.getElementsByTagName("script")[0];a.parentNode.insertBefore(o,a)};ttq.load(tiktokPixelId);ttq.page();})(window,document,'ttq');
  }
  shopState.pixelsLoaded = true;
}

function trackAdEvent(eventName, value = 0) {
  try {
    if (window.fbq) window.fbq('track', eventName, { value, currency: 'DZD' });
    if (window.ttq) window.ttq.track(eventName === 'Purchase' ? 'CompletePayment' : eventName, { value, currency: 'DZD' });
  } catch (e) {}
}

window.initPublicShop = async function() {
  try {
    const { db, doc, getDoc, collection, getDocs, onSnapshot } = window.shopFb;
    const stateRef = doc(db, "bon_prix_suiv", "main_state");
    const productsCol = collection(db, "bon_prix_suiv_products");
    const repCatalogCol = collection(db, "bon_prix_suiv_rep_catalog");
    const repParam = getUrlRepParam();

    const [mainSnap, prodSnaps, repCatSnaps] = await Promise.all([
      getDoc(stateRef),
      getDocs(productsCol),
      repParam ? getDocs(repCatalogCol) : Promise.resolve(null)
    ]);
    if (mainSnap.exists()) {
      shopState.mainData = mainSnap.data();
    } else {
      shopState.mainData = JSON.parse(JSON.stringify(DEFAULT_DATA));
    }

    if (repCatSnaps && !repCatSnaps.empty) {
      const ovMap = {};
      repCatSnaps.forEach(d => {
        const data = d.data();
        if (data && data.repId && data.productId) {
          ovMap[`${data.repId}__${data.productId}`] = data;
        }
      });
      shopState.repOverrides = ovMap;
    }

    if (!prodSnaps.empty) {
      const list = [];
      prodSnaps.forEach(d => list.push(d.data()));
      list.sort((a, b) => (b.createdAt || b.id || "").localeCompare(a.createdAt || a.id || ""));
      shopState.products = list;
    } else if (shopState.mainData && Array.isArray(shopState.mainData.products)) {
      shopState.products = shopState.mainData.products;
    }

    hydrateShopFromMainData();
    initShopChatSession();
    injectAdPixels();
    renderShop();

    // Real-time sync of products & rates
    onSnapshot(productsCol, (qSnap) => {
      if (!qSnap.empty) {
        const list = [];
        qSnap.forEach(d => list.push(d.data()));
        list.sort((a, b) => (b.createdAt || b.id || "").localeCompare(a.createdAt || a.id || ""));
        shopState.products = list;
        renderShop();
      }
    });

    onSnapshot(stateRef, (dSnap) => {
      if (dSnap.exists()) {
        shopState.mainData = dSnap.data();
        hydrateShopFromMainData();
        renderShop();
      }
    });

    if (repParam) {
      onSnapshot(repCatalogCol, (qSnap) => {
        const ovMap = {};
        qSnap.forEach(d => {
          const data = d.data();
          if (data && data.repId && data.productId) {
            ovMap[`${data.repId}__${data.productId}`] = data;
          }
        });
        shopState.repOverrides = ovMap;
        renderShop();
      });
    }
  } catch (e) {
    console.error("Shop load error:", e);
    // Fallback to localStorage if offline
    try {
      const saved = localStorage.getItem("BON_PRIX_SUIV_STATE_V4");
      const savedOv = localStorage.getItem("BON_PRIX_SUIV_REP_CATALOG_V1");
      shopState.mainData = saved ? JSON.parse(saved) : JSON.parse(JSON.stringify(DEFAULT_DATA));
      shopState.products = shopState.mainData.products || [];
      shopState.repOverrides = savedOv ? JSON.parse(savedOv) : {};
      hydrateShopFromMainData();
      renderShop();
    } catch (e2) {
      document.getElementById("shop-root").innerHTML = `<div class="p-8 text-center text-red-600 font-bold">تعذر تحميل المتجر، يرجى التحقق من الاتصال بالإنترنت وإعادة المحاولة.</div>`;
    }
  }
};

function getEffectiveShopName() {
  if (shopState.activeRep && shopState.activeRep.storeName && shopState.activeRep.storeName.trim()) {
    return shopState.activeRep.storeName.trim();
  }
  return (shopState.settings && shopState.settings.storeName) || "Bon Prix Suiv";
}

function getEffectiveShopLogo() {
  if (shopState.activeRep && shopState.activeRep.storeLogo && shopState.activeRep.storeLogo.trim()) {
    return shopState.activeRep.storeLogo.trim();
  }
  if (shopState.settings && shopState.settings.logoUrl && shopState.settings.logoUrl.trim()) {
    return shopState.settings.logoUrl.trim();
  }
  return "./assets/logo.jpg";
}

function getEffectiveShopProfile() {
  const s = shopState.settings || {};
  const r = shopState.activeRep;
  if (r) {
    return {
      storeName: getEffectiveShopName(),
      logo: getEffectiveShopLogo(),
      aboutText: (r.storeAbout && r.storeAbout.trim())
        ? r.storeAbout.trim()
        : (s.aboutText || "متجر إلكتروني يوفر لكم أجود المنتجات مع خدمة توصيل سريعة والدفع عند الاستلام."),
      phone: (r.storePhone && r.storePhone.trim()) ? r.storePhone.trim() : (r.phone || s.contactPhone || s.whatsappPhone || ""),
      facebookUrl: (r.facebookUrl || "").trim(),
      instagramUrl: (r.instagramUrl || "").trim(),
      tiktokUrl: (r.tiktokUrl || "").trim()
    };
  }
  return {
    storeName: getEffectiveShopName(),
    logo: getEffectiveShopLogo(),
    aboutText: (s.aboutText && s.aboutText.trim())
      ? s.aboutText.trim()
      : "متجر إلكتروني متخصص في توفير أفضل المنتجات بجودة عالية وتوصيل سريع إلى كافة ولايات الوطن مع الدفع عند الاستلام.",
    phone: (s.contactPhone || s.whatsappPhone || "0550000000").trim(),
    facebookUrl: (s.facebookUrl || "").trim(),
    instagramUrl: (s.instagramUrl || "").trim(),
    tiktokUrl: (s.tiktokUrl || "").trim()
  };
}

function getShopVisibleProducts() {
  return shopState.products.filter(p => p.unlimitedStock || getShopAvailableStock(p) > 0);
}

function startShopBannerAutoplay() {
  if (shopState.bannerTimer) {
    clearInterval(shopState.bannerTimer);
    shopState.bannerTimer = null;
  }
  const items = getShopVisibleProducts();
  if (items.length <= 1) return;
  shopState.bannerTimer = setInterval(() => {
    const list = getShopVisibleProducts();
    if (list.length <= 1) return;
    shopState.bannerIndex = (shopState.bannerIndex + 1) % list.length;
    updateShopBannerSlideDom();
  }, 2000);
}

function goToShopBannerSlide(idx) {
  const list = getShopVisibleProducts();
  if (list.length === 0) return;
  shopState.bannerIndex = ((idx % list.length) + list.length) % list.length;
  updateShopBannerSlideDom();
  startShopBannerAutoplay();
}

function stepShopBannerSlide(delta) {
  goToShopBannerSlide(shopState.bannerIndex + delta);
}

function updateShopBannerSlideDom() {
  const list = getShopVisibleProducts();
  if (list.length === 0) return;
  const idx = shopState.bannerIndex % list.length;
  const p = list[idx];
  const imgs = getShopProductImages(p);
  const price = getShopProductPrice(p);
  const origPrice = getShopOriginalPrice(p);
  const discPct = getShopItemDiscountPercent(p);

  const imgEl = document.getElementById("shop-banner-img");
  const catEl = document.getElementById("shop-banner-cat");
  const nameEl = document.getElementById("shop-banner-name");
  const priceEl = document.getElementById("shop-banner-price");
  const origPriceEl = document.getElementById("shop-banner-orig-price");
  const buyBtn = document.getElementById("shop-banner-buy-btn");
  const viewBtn = document.getElementById("shop-banner-view-btn");
  const dotsEl = document.getElementById("shop-banner-dots");

  if (imgEl) {
    imgEl.style.opacity = "0.25";
    setTimeout(() => {
      imgEl.src = imgs[0] || p.image;
      imgEl.alt = p.name;
      imgEl.style.opacity = "1";
    }, 140);
  }
  if (catEl) catEl.innerText = p.category || "منتج مميز";
  if (nameEl) nameEl.innerText = p.name;
  if (priceEl) priceEl.innerText = `${price.toLocaleString()} دج`;
  if (origPriceEl) {
    origPriceEl.innerText = discPct > 0 ? `${origPrice.toLocaleString()} دج` : "";
    origPriceEl.classList.toggle("hidden", discPct <= 0);
  }
  if (buyBtn) buyBtn.setAttribute("onclick", `shopAddToCart('${p.id}', true)`);
  if (viewBtn) viewBtn.setAttribute("onclick", `openShopLightbox('${p.id}')`);
  if (dotsEl) {
    dotsEl.innerHTML = list.map((_, i) => `
      <button type="button" onclick="goToShopBannerSlide(${i})" aria-label="منتج ${i + 1}" class="h-2 rounded-full transition-all ${i === idx ? 'w-6 bg-red-600' : 'w-2 bg-slate-300 hover:bg-slate-400'}"></button>
    `).join('');
  }
}

function getShopDeliveryFee(wilayaName, communeName = "", delType = "home") {
  if (!wilayaName) return 0;
  const rate = (shopState.deliveryRates || []).find(r => r.wilayaName === wilayaName);
  if (!rate) return 0;
  const cleanCommune = (communeName || "").trim().toLowerCase();
  if (cleanCommune && Array.isArray(rate.communeRates) && rate.communeRates.length > 0) {
    const cRate = rate.communeRates.find(c => c.name && c.name.trim().toLowerCase() === cleanCommune);
    if (cRate) {
      return delType === "desk" ? (parseFloat(cRate.deskFee) || 0) : (parseFloat(cRate.homeFee) || 0);
    }
  }
  return delType === "desk" ? (parseFloat(rate.deskFee) || 0) : (parseFloat(rate.homeFee ?? rate.defaultFee) || 0);
}

function hydrateShopFromMainData() {
  const data = shopState.mainData || {};
  shopState.deliveryRates = (data.deliveryRates && data.deliveryRates.length > 0)
    ? data.deliveryRates.map(r => ({
        ...r,
        homeFee: r.homeFee ?? r.defaultFee ?? 500,
        deskFee: r.deskFee ?? Math.max(150, (r.defaultFee || 500) - 200),
        communeRates: Array.isArray(r.communeRates) ? r.communeRates : []
      }))
    : DEFAULT_DATA.deliveryRates;
  shopState.reps = data.reps || [];
  shopState.settings = {
    storeName: "Bon Prix Suiv",
    whatsappPhone: "0550000000",
    fbPixelId: "",
    tiktokPixelId: "",
    ...(data.storeSettings || {})
  };
  const repParam = getUrlRepParam();
  shopState.activeRep = repParam ? shopState.reps.find(r => r.id === repParam) || null : null;
  document.title = `${getEffectiveShopName()} | المتجر الإلكتروني`;
}

function shopToast(msg, type = "success") {
  const c = document.getElementById("shop-toast");
  if (!c) return;
  const el = document.createElement("div");
  el.className = `${type === "error" ? "bg-red-600" : "bg-emerald-600"} text-white text-xs font-bold px-4 py-3 rounded-2xl shadow-xl animate-fade-in`;
  el.innerText = msg;
  c.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function getShopCartCount() {
  return shopState.cart.reduce((s, it) => s + it.quantity, 0);
}

function getShopCartQty(productId) {
  const f = shopState.cart.find(it => it.productId === productId);
  return f ? f.quantity : 0;
}

function shopAddToCart(productId, openCheckout = false) {
  const p = shopState.products.find(x => x.id === productId);
  if (!p) return;
  const avail = getShopAvailableStock(p);
  const existing = shopState.cart.find(it => it.productId === productId);
  if (existing) {
    if (!p.unlimitedStock && existing.quantity >= avail) {
      shopToast("الكمية المطلوبة غير متوفرة حالياً!", "error");
      return;
    }
    existing.quantity += 1;
  } else {
    if (!p.unlimitedStock && avail < 1) {
      shopToast("هذا المنتج غير متوفر حالياً!", "error");
      return;
    }
    shopState.cart.push({ productId, quantity: 1 });
  }
  trackAdEvent("AddToCart", getShopProductPrice(p));
  renderShop();
  if (openCheckout) {
    openShopCheckoutModal();
  } else {
    shopToast(`تمت إضافة "${p.name}" إلى السلة 🛒`);
  }
}

function shopUpdateCartQty(productId, delta) {
  const p = shopState.products.find(x => x.id === productId);
  const idx = shopState.cart.findIndex(it => it.productId === productId);
  if (idx === -1) return;
  const next = shopState.cart[idx].quantity + delta;
  if (next <= 0) {
    shopState.cart.splice(idx, 1);
  } else {
    const avail = getShopAvailableStock(p);
    if (p && !p.unlimitedStock && next > avail) {
      shopToast(`المتوفر حالياً هو ${avail} قطعة فقط`, "error");
      return;
    }
    shopState.cart[idx].quantity = next;
  }
  renderShop();
  if (document.getElementById("shop-checkout-modal")) {
    openShopCheckoutModal();
  }
}

function onShopSearchInput(val) {
  shopState.searchQuery = val;
  renderShop();
  const el = document.getElementById("shop-search-input");
  if (el) {
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }
}

function setShopCategory(cat) {
  shopState.categoryFilter = cat;
  renderShop();
}

function openShopLightbox(productId) {
  const p = shopState.products.find(x => x.id === productId);
  if (!p) return;
  const imgs = getShopProductImages(p);
  document.getElementById("shop-modal").innerHTML = `
    <div class="fixed inset-0 bg-slate-900/80 backdrop-blur-sm z-50 flex items-center justify-center p-4" onclick="if(event.target===this) closeShopModal()">
      <div class="bg-white rounded-3xl max-w-lg w-full p-4 shadow-2xl space-y-3">
        <div class="flex items-center justify-between">
          <h3 class="text-sm font-bold text-slate-900">${p.name}</h3>
          <button onclick="closeShopModal()" class="text-slate-400 hover:text-slate-700 text-xl">&times;</button>
        </div>
        <div class="w-full h-72 bg-slate-100 rounded-2xl overflow-hidden flex items-center justify-center">
          <img id="shop-lb-img" src="${imgs[0]}" class="w-full h-full object-contain" alt="${p.name}" />
        </div>
        ${imgs.length > 1 ? `
          <div class="flex gap-2 overflow-x-auto pb-1">
            ${imgs.map(src => `<img src="${src}" onclick="document.getElementById('shop-lb-img').src='${src}'" class="w-16 h-16 rounded-xl object-cover border-2 border-slate-200 hover:border-red-500 cursor-pointer shrink-0" />`).join('')}
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

function closeShopModal() {
  const m = document.getElementById("shop-modal");
  if (m) m.innerHTML = "";
}

function openShopCheckoutModal() {
  const modal = document.getElementById("shop-modal");
  const resolved = shopState.cart
    .map(it => ({ ...it, product: shopState.products.find(p => p.id === it.productId) }))
    .filter(it => it.product);

  const totalCartQty = resolved.reduce((s, it) => s + it.quantity, 0);
  const rawProductsSubtotal = resolved.reduce((s, it) => s + (getShopProductPrice(it.product) * it.quantity), 0);
  const discEval = evaluateShopCartDiscount(totalCartQty, rawProductsSubtotal);
  const productsSubtotal = discEval.finalSubtotal;

  modal.innerHTML = `
    <div id="shop-checkout-modal" class="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-3">
      <div class="bg-white rounded-3xl max-w-lg w-full p-5 sm:p-6 shadow-2xl animate-fade-in max-h-[92vh] overflow-y-auto space-y-4">
        <div class="flex items-center justify-between pb-3 border-b border-slate-100">
          <h3 class="text-base font-black text-slate-900">🛒 إتمام الطلب — الدفع عند الاستلام</h3>
          <button onclick="closeShopModal()" class="text-slate-400 hover:text-slate-600 text-xl">&times;</button>
        </div>

        ${resolved.length === 0 ? `
          <div class="py-8 text-center text-slate-400 text-xs">السلة فارغة! أضف منتجاً واحداً على الأقل لإتمام الطلب.</div>
        ` : `
          <div class="space-y-2">
            ${resolved.map(it => `
              <div class="flex items-center justify-between gap-2 p-2.5 rounded-2xl bg-slate-50 border border-slate-200 text-xs">
                <div class="flex items-center gap-2 min-w-0">
                  <img src="${it.product.image}" class="w-11 h-11 rounded-xl object-cover shrink-0" />
                  <div class="min-w-0">
                    <div class="font-bold text-slate-900 truncate">${it.product.name}</div>
                    <div class="text-red-600 font-extrabold">${getShopProductPrice(it.product).toLocaleString()} دج</div>
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" onclick="shopUpdateCartQty('${it.productId}', -1)" class="w-7 h-7 rounded-lg bg-white border border-slate-200 font-bold">-</button>
                  <span class="font-black px-1">${it.quantity}</span>
                  <button type="button" onclick="shopUpdateCartQty('${it.productId}', 1)" class="w-7 h-7 rounded-lg bg-white border border-slate-200 font-bold">+</button>
                </div>
              </div>
            `).join('')}
          </div>

          <form onsubmit="handleShopCheckoutSubmit(event)" class="space-y-3 text-xs pt-2 border-t border-slate-100">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label class="block font-bold text-slate-700 mb-1">الاسم الكامل:</label>
                <input type="text" id="sc-name" required placeholder="الاسم واللقب" class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 outline-none focus:border-red-600" />
              </div>
              <div>
                <label class="block font-bold text-slate-700 mb-1">رقم الهاتف:</label>
                <input type="tel" id="sc-phone" required placeholder="05 / 06 / 07 ..." class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 font-mono outline-none focus:border-red-600" />
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label class="block font-bold text-slate-700 mb-1">الولاية:</label>
                <select id="sc-wilaya" required onchange="updateShopCheckoutTotals()" class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 font-semibold outline-none focus:border-red-600">
                  <option value="">-- اختر ولايتك --</option>
                  ${shopState.deliveryRates.map(r => `
                    <option value="${r.wilayaName}" data-homefee="${r.homeFee}" data-deskfee="${r.deskFee}">
                      ${r.wilayaCode ? r.wilayaCode + ' - ' : ''}${r.wilayaName}
                    </option>
                  `).join('')}
                </select>
              </div>
              <div>
                <label class="block font-bold text-slate-700 mb-1">طريقة التوصيل:</label>
                <select id="sc-delivery-type" onchange="updateShopCheckoutTotals()" class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 font-bold text-blue-700 outline-none focus:border-red-600">
                  <option value="home">🏠 توصيل لباب المنزل</option>
                  <option value="desk">🏢 توصيل للمكتب (Stop Desk)</option>
                </select>
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label class="block font-bold text-slate-700 mb-1">البلدية:</label>
                <input type="text" id="sc-commune" list="sc-communes-list" oninput="updateShopCheckoutTotals()" required placeholder="اختر أو اكتب اسم البلدية" class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 outline-none focus:border-red-600" />
                <datalist id="sc-communes-list"></datalist>
              </div>
              <div>
                <label class="block font-bold text-slate-700 mb-1">العنوان التفصيلي:</label>
                <input type="text" id="sc-address" required placeholder="الحي / الشارع" class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 outline-none focus:border-red-600" />
              </div>
            </div>

            <div>
              <input type="text" id="sc-notes" placeholder="ملاحظة إضافية (اختياري)" class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 outline-none focus:border-red-600" />
            </div>

            <div class="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl space-y-1.5">
              <div class="flex justify-between text-slate-700">
                <span>مجموع المنتجات (${totalCartQty}):</span>
                <strong>${rawProductsSubtotal.toLocaleString()} دج</strong>
              </div>
              ${discEval.eligible && discEval.discountAmount > 0 ? `
                <div class="flex justify-between text-rose-600 font-extrabold">
                  <span>🎉 تخفيض المتجر (-${discEval.appliedPct}%):</span>
                  <span>-${discEval.discountAmount.toLocaleString()} دج</span>
                </div>
              ` : (discEval.configuredPct > 0 && !discEval.eligible ? `
                <div class="p-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11px] font-bold">
                  💡 أضف ${[discEval.missingQty > 0 ? `${discEval.missingQty} منتج إضافي` : '', discEval.missingAmount > 0 ? `${discEval.missingAmount.toLocaleString()} دج إضافية` : ''].filter(Boolean).join(' و ')} للحصول على تخفيض ${discEval.configuredPct}% تلقائياً!
                </div>
              ` : '')}
              <div class="hidden" id="sc-subtotal" data-val="${productsSubtotal}"></div>
              <div class="flex justify-between text-slate-700">
                <span>سعر التوصيل:</span>
                <strong id="sc-delivery-fee" class="text-blue-700">0 دج</strong>
              </div>
              <div class="flex justify-between text-sm font-black text-emerald-900 pt-1.5 border-t border-emerald-200">
                <span>المجموع عند الاستلام:</span>
                <span id="sc-grand-total">${productsSubtotal.toLocaleString()} دج</span>
              </div>
            </div>

            <button type="submit" id="sc-submit-btn" class="w-full py-3.5 rounded-2xl bg-red-600 hover:bg-red-700 text-white font-black text-sm shadow-lg transition-all">
              ✅ تأكيد الطلب الآن (الدفع عند الاستلام)
            </button>
          </form>
        `}
      </div>
    </div>
  `;
}

function updateShopCheckoutTotals() {
  const wilSel = document.getElementById("sc-wilaya");
  const typeSel = document.getElementById("sc-delivery-type");
  const communeEl = document.getElementById("sc-commune");
  const datalist = document.getElementById("sc-communes-list");
  const subEl = document.getElementById("sc-subtotal");
  const feeEl = document.getElementById("sc-delivery-fee");
  const grandEl = document.getElementById("sc-grand-total");
  if (!wilSel || !subEl) return;

  const wilayaName = wilSel.value;
  if (datalist) {
    const rate = (shopState.deliveryRates || []).find(r => r.wilayaName === wilayaName);
    const names = new Set();
    if (rate) {
      (rate.communeRates || []).forEach(c => c.name && names.add(c.name.trim()));
      (rate.communes || "").split(/[،,]/).map(s => s.trim()).filter(Boolean).forEach(n => names.add(n));
    }
    datalist.innerHTML = Array.from(names).map(n => `<option value="${n}"></option>`).join('');
  }

  const subtotal = parseFloat(subEl.getAttribute("data-val")) || 0;
  const delType = typeSel ? typeSel.value : "home";
  const communeName = communeEl ? communeEl.value : "";
  const fee = getShopDeliveryFee(wilayaName, communeName, delType);

  if (feeEl) feeEl.innerText = `${fee.toLocaleString()} دج`;
  if (grandEl) grandEl.innerText = `${(subtotal + fee).toLocaleString()} دج`;
}

async function handleShopCheckoutSubmit(e) {
  e.preventDefault();
  const btn = document.getElementById("sc-submit-btn");
  if (btn) {
    btn.disabled = true;
    btn.innerText = "جاري تأكيد طلبك...";
  }

  try {
    const resolved = shopState.cart
      .map(it => ({ ...it, product: shopState.products.find(p => p.id === it.productId) }))
      .filter(it => it.product);
    if (resolved.length === 0) throw new Error("السلة فارغة!");

    const wilSel = document.getElementById("sc-wilaya");
    const delType = document.getElementById("sc-delivery-type").value;
    const communeVal = document.getElementById("sc-commune").value.trim();
    const deliveryFee = getShopDeliveryFee(wilSel.value, communeVal, delType);

    const isRepOrder = Boolean(shopState.activeRep);
    const totalQuantity = resolved.reduce((s, it) => s + it.quantity, 0);
    const totalAfterItemDiscounts = resolved.reduce((s, it) => s + (getShopProductPrice(it.product) * it.quantity), 0);
    const totalOrigSelling = resolved.reduce((s, it) => s + (getShopOriginalPrice(it.product) * it.quantity), 0);
    const discEval = evaluateShopCartDiscount(totalQuantity, totalAfterItemDiscounts);
    const activeDiscPct = discEval.appliedPct || getShopActiveDiscountPercent();
    const discountAmount = Math.max(0, totalOrigSelling - discEval.finalSubtotal);

    const items = resolved.map(it => {
      const unitAfterItemDisc = getShopProductPrice(it.product);
      const effUnit = discEval.appliedPct > 0 ? Math.max(0, Math.round(unitAfterItemDisc * (1 - discEval.appliedPct / 100))) : unitAfterItemDisc;
      return {
        productId: it.product.id,
        productName: it.product.name,
        quantity: it.quantity,
        costPrice: it.product.costPrice || 0,
        basePrice: it.product.basePrice || 0,
        sellingPrice: effUnit
      };
    });

    const totalCost = items.reduce((s, i) => s + (i.costPrice * i.quantity), 0);
    const totalBase = items.reduce((s, i) => s + (i.basePrice * i.quantity), 0);
    const totalProductSelling = discEval.finalSubtotal;
    const grossRepProfit = isRepOrder ? Math.max(0, totalProductSelling - totalBase) : 0;
    const repProfit = grossRepProfit;
    const ownerProfit = isRepOrder ? (totalBase - totalCost) : (totalProductSelling - totalCost);
    const totalCustomerAmount = totalProductSelling + deliveryFee;

    const now = new Date();
    const orderId = "ORD-" + now.getFullYear() + "-" + Math.floor(1000 + Math.random() * 9000);
    const summaryProductName = items.length === 1
      ? items[0].productName
      : items.map(it => `${it.productName} (x${it.quantity})`).join(" + ");

    // Fetch latest main_state from Firestore before writing to avoid overwriting concurrent orders
    const { db, doc, getDoc, setDoc } = window.shopFb;
    const stateRef = doc(db, "bon_prix_suiv", "main_state");
    const latestSnap = await getDoc(stateRef);
    const latestData = latestSnap.exists() ? latestSnap.data() : (shopState.mainData || JSON.parse(JSON.stringify(DEFAULT_DATA)));
    if (!Array.isArray(latestData.orders)) latestData.orders = [];

    const defaultDriverId = (latestData.drivers && latestData.drivers.length > 0) ? latestData.drivers[0].id : "";
    const newOrder = {
      id: orderId,
      date: now.toISOString().replace("T", " ").slice(0, 16),
      orderSource: isRepOrder ? "rep" : "owner",
      repId: isRepOrder ? shopState.activeRep.id : "OWNER",
      repName: isRepOrder ? `${shopState.activeRep.name} (متجر إلكتروني)` : "صاحب المتجر (المتجر الإلكتروني)",
      customerName: document.getElementById("sc-name").value.trim(),
      customerPhone: document.getElementById("sc-phone").value.trim(),
      wilaya: wilSel.value,
      commune: document.getElementById("sc-commune").value.trim(),
      address: document.getElementById("sc-address").value.trim(),
      deliveryType: delType,
      items,
      productId: items[0].productId,
      productName: summaryProductName,
      quantity: totalQuantity,
      costPrice: items.length === 1 ? items[0].costPrice : Math.round(totalCost / totalQuantity),
      basePrice: items.length === 1 ? items[0].basePrice : Math.round(totalBase / totalQuantity),
      sellingPrice: items.length === 1 ? items[0].sellingPrice : Math.round(totalProductSelling / totalQuantity),
      totalCost,
      totalBase,
      totalProductSelling,
      discountPercent: activeDiscPct,
      discountAmount,
      standardDeliveryFee: deliveryFee,
      chargedDeliveryFee: deliveryFee,
      deliverySubsidy: 0,
      totalCustomerAmount,
      grossRepProfit,
      repProfit,
      ownerProfit,
      status: "out_for_delivery",
      stockDeducted: false,
      driverId: defaultDriverId,
      driverNotes: document.getElementById("sc-notes").value.trim() ? `طلب من المتجر الإلكتروني — ملاحظة الزبون: ${document.getElementById("sc-notes").value.trim()}` : "طلب جديد من المتجر الإلكتروني 🌐",
      driverInquiryOpen: false,
      createdAt: now.toISOString()
    };

    latestData.orders.unshift(newOrder);
    latestData.products = [];
    await setDoc(stateRef, JSON.parse(JSON.stringify(latestData)));

    trackAdEvent("Purchase", totalCustomerAmount);
    shopState.lastOrder = newOrder;
    shopState.cart = [];
    closeShopModal();
    showOrderSuccessModal(newOrder);
    renderShop();
  } catch (err) {
    console.error(err);
    alert("حدث خطأ أثناء إرسال الطلب: " + err.message);
    if (btn) {
      btn.disabled = false;
      btn.innerText = "✅ تأكيد الطلب الآن (الدفع عند الاستلام)";
    }
  }
}

function showOrderSuccessModal(order) {
  const waPhone = (shopState.activeRep && shopState.activeRep.phone) ? shopState.activeRep.phone : (shopState.settings.whatsappPhone || "0550000000");
  const waMsg = encodeURIComponent(`مرحباً، قمت بتأكيد الطلب رقم ${order.id} (${order.productName}) بمبلغ ${order.totalCustomerAmount} دج.`);
  document.getElementById("shop-modal").innerHTML = `
    <div class="fixed inset-0 bg-slate-900/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div class="bg-white rounded-3xl max-w-md w-full p-6 text-center shadow-2xl animate-fade-in space-y-4">
        <div class="w-16 h-16 mx-auto rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center text-3xl">✅</div>
        <h3 class="text-lg font-black text-slate-900">تم استلام طلبك بنجاح!</h3>
        <p class="text-xs text-slate-600 leading-relaxed">
          شكراً لك يا <strong>${order.customerName}</strong>! تم تسجيل طلبك برقم <strong class="font-mono text-slate-900">${order.id}</strong>.
          سيتصل بك فريقنا قريباً لتأكيد التوصيل إلى <strong>${order.wilaya} - ${order.commune}</strong>.
        </p>
        <div class="p-3 bg-slate-50 border border-slate-200 rounded-2xl text-xs space-y-1">
          <div class="font-bold text-slate-800">${order.productName}</div>
          <div class="font-black text-emerald-700 text-sm">المبلغ عند الاستلام: ${order.totalCustomerAmount.toLocaleString()} دج</div>
        </div>
        <div class="flex flex-col gap-2">
          <a href="https://wa.me/213${waPhone.replace(/^0/, '')}?text=${waMsg}" target="_blank" class="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs">
            💬 تأكيد سريع عبر واتساب
          </a>
          <button onclick="closeShopModal()" class="w-full py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold text-xs">
            متابعة التسوق
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderShop() {
  const root = document.getElementById("shop-root");
  if (!root) return;

  const visibleProducts = shopState.products.filter(p => p.unlimitedStock || getShopAvailableStock(p) > 0);
  const categoriesMap = new Map();
  visibleProducts.forEach(p => {
    const c = (p.category || "عام").trim() || "عام";
    categoriesMap.set(c, (categoriesMap.get(c) || 0) + 1);
  });
  const categories = Array.from(categoriesMap.entries());

  const q = shopState.searchQuery.trim().toLowerCase();
  const discountedCount = visibleProducts.filter(p => getShopItemDiscountPercent(p) > 0).length;
  const filtered = visibleProducts.filter(p => {
    const c = (p.category || "عام").trim() || "عام";
    const matchCat = shopState.categoryFilter === "all"
      ? true
      : (shopState.categoryFilter === "__discounted__" ? getShopItemDiscountPercent(p) > 0 : c === shopState.categoryFilter);
    const matchQ = !q || (p.name && p.name.toLowerCase().includes(q)) || c.toLowerCase().includes(q) || (p.description && p.description.toLowerCase().includes(q));
    return matchCat && matchQ;
  });

  const cartCount = getShopCartCount();
  const profile = getEffectiveShopProfile();
  const waPhone = profile.phone || "0550000000";
  const displayStoreName = profile.storeName;
  const displayLogo = profile.logo;
  const activeDiscPct = getShopActiveDiscountPercent();
  const promoBannerText = getShopPromoBannerText();
  const bannerProduct = visibleProducts.length > 0 ? visibleProducts[shopState.bannerIndex % visibleProducts.length] : null;
  const bannerImgs = bannerProduct ? getShopProductImages(bannerProduct) : [];
  const bannerPrice = bannerProduct ? getShopProductPrice(bannerProduct) : 0;
  const bannerOrigPrice = bannerProduct ? getShopOriginalPrice(bannerProduct) : 0;
  const bannerDiscPct = bannerProduct ? getShopItemDiscountPercent(bannerProduct) : 0;

  root.innerHTML = `
    <!-- Promotional Discount Top Strip (when Owner sets a % discount with or without conditions) -->
    ${promoBannerText ? `
      <div class="bg-gradient-to-r from-rose-600 via-red-600 to-amber-500 text-white text-center py-2 px-3 text-xs font-black tracking-wide shadow-sm">
        ${promoBannerText}
      </div>
    ` : ''}

    <!-- Storefront Top Header (Name, Logo & Prominent Search Bar Directly Underneath) -->
    <header class="bg-white/95 backdrop-blur-md border-b border-rose-100 sticky top-0 z-30 shadow-sm">
      <div class="max-w-6xl mx-auto px-4 pt-2.5 pb-3 space-y-2.5">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-3 min-w-0">
            <div class="w-11 h-11 rounded-2xl bg-white border-2 border-rose-100 shadow-xs overflow-hidden p-0.5 shrink-0 flex items-center justify-center">
              <img src="${displayLogo}" alt="${displayStoreName}" class="w-full h-full object-contain" />
            </div>
            <div class="min-w-0">
              <h1 class="text-base sm:text-xl font-black bg-gradient-to-l from-red-600 to-rose-500 bg-clip-text text-transparent leading-tight truncate">${displayStoreName}</h1>
              <p class="text-[11px] text-slate-500 font-semibold truncate">
                ${shopState.activeRep ? `🌸 بإشراف المندوبة: ${shopState.activeRep.name}` : '✨ المتجر الإلكتروني الرسمي — الدفع عند الاستلام'}
              </p>
            </div>
          </div>

          <div class="flex items-center gap-2 shrink-0">
            <a href="https://wa.me/213${waPhone.replace(/^0/, '')}" target="_blank" class="hidden sm:inline-flex items-center gap-1.5 px-3.5 py-2 rounded-2xl bg-emerald-50 text-emerald-700 hover:bg-emerald-100 text-xs font-extrabold border border-emerald-200 transition-colors">
              <span>💬 واتساب</span>
            </a>
            <button onclick="openShopCheckoutModal()" class="px-4 py-2 rounded-2xl ${cartCount > 0 ? 'bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-700 hover:to-rose-700 text-white shadow-md shadow-red-500/20' : 'bg-slate-100 hover:bg-slate-200 text-slate-800'} font-extrabold text-xs flex items-center gap-1.5 transition-all">
              <span>🛒</span>
              <span>السلة</span>
              <span class="${cartCount > 0 ? 'bg-white text-red-600' : 'bg-slate-300 text-slate-800'} text-[11px] px-1.5 py-0.5 rounded-full font-black">${cartCount}</span>
            </button>
          </div>
        </div>

        <!-- Prominent Pill Search Bar Directly Under Store Name (AliExpress Style) -->
        <div class="flex items-center bg-white border-2 border-slate-900 rounded-full p-1 shadow-xs focus-within:ring-2 focus-within:ring-rose-500/30 transition-all">
          <input
            type="text"
            id="shop-search-input"
            value="${shopState.searchQuery.replace(/"/g, '&quot;')}"
            oninput="onShopSearchInput(this.value)"
            onkeydown="if(event.key==='Enter'){ const m=document.getElementById('shop-products-section'); if(m) m.scrollIntoView({behavior:'smooth'}); }"
            placeholder="ابحث عن المنتج الذي تريده..."
            class="flex-1 bg-transparent text-xs sm:text-sm font-semibold text-slate-800 placeholder:text-slate-400 px-3.5 py-1.5 outline-none"
          />
          ${shopState.searchQuery ? `
            <button type="button" onclick="onShopSearchInput('')" title="مسح البحث" class="px-2 text-slate-400 hover:text-slate-700 font-bold text-base">&times;</button>
          ` : ''}
          <button
            type="button"
            onclick="const m=document.getElementById('shop-products-section'); if(m) m.scrollIntoView({behavior:'smooth'});"
            aria-label="بحث"
            class="bg-slate-900 hover:bg-rose-600 text-white rounded-full px-4 sm:px-5 py-2 flex items-center justify-center transition-colors shrink-0"
          >
            <i data-lucide="search" class="w-4 h-4"></i>
          </button>
        </div>
      </div>
    </header>

    <!-- Animated Product Showcase Banner (2s Auto-Slider under Header) -->
    ${bannerProduct ? `
      <section class="relative bg-gradient-to-br from-slate-950 via-rose-950 to-slate-900 text-white py-5 sm:py-7 px-4 overflow-hidden">
        <!-- Decorative Ambient Glows -->
        <div class="pointer-events-none absolute -top-20 -right-20 w-72 h-72 rounded-full bg-rose-600/25 blur-3xl"></div>
        <div class="pointer-events-none absolute -bottom-24 -left-16 w-72 h-72 rounded-full bg-amber-500/20 blur-3xl"></div>

        <div class="relative max-w-6xl mx-auto">
          <div class="relative bg-white/10 backdrop-blur-xl border border-white/15 rounded-3xl p-4 sm:p-6 flex flex-col sm:flex-row items-center gap-5 shadow-2xl overflow-hidden">
            <!-- Product Image Stage -->
            <div class="relative w-full sm:w-64 h-52 sm:h-48 bg-white rounded-2xl overflow-hidden shrink-0 flex items-center justify-center p-2 shadow-xl ring-1 ring-white/30">
              <img
                id="shop-banner-img"
                src="${bannerImgs[0] || bannerProduct.image}"
                alt="${bannerProduct.name}"
                onclick="openShopLightbox('${bannerProduct.id}')"
                class="w-full h-full object-contain cursor-pointer transition-opacity duration-300"
              />
              <span id="shop-banner-cat" class="absolute top-2.5 right-2.5 bg-slate-900/85 text-white text-[10px] font-bold px-2.5 py-0.5 rounded-lg shadow">
                ${bannerProduct.category || 'منتج مميز'}
              </span>
              ${bannerDiscPct > 0 ? `
                <span class="absolute top-2.5 left-2.5 bg-gradient-to-r from-red-600 to-rose-500 text-white text-[11px] font-black px-2.5 py-0.5 rounded-lg shadow-md">
                  -${bannerDiscPct}%
                </span>
              ` : ''}
            </div>

            <!-- Product Info & CTA -->
            <div class="flex-1 text-center sm:text-right space-y-2.5 min-w-0 w-full">
              <div class="inline-flex items-center gap-1.5 bg-amber-400/20 text-amber-200 border border-amber-300/30 px-3 py-1 rounded-full text-[11px] font-extrabold">
                <span>✨</span>
                <span>${bannerDiscPct > 0 ? `تخفيض ${bannerDiscPct}% في ${displayStoreName}` : `تشكيلة ${displayStoreName} المميزة`}</span>
              </div>
              <h2 id="shop-banner-name" class="text-lg sm:text-2xl font-black text-white leading-snug line-clamp-2">${bannerProduct.name}</h2>
              <div class="flex items-center justify-center sm:justify-start gap-3 flex-wrap pt-1">
                <span id="shop-banner-price" class="text-2xl sm:text-3xl font-black text-amber-300">${bannerPrice.toLocaleString()} دج</span>
                <span id="shop-banner-orig-price" class="${bannerDiscPct > 0 ? '' : 'hidden'} text-sm sm:text-base text-slate-300 line-through font-bold">${bannerOrigPrice.toLocaleString()} دج</span>
                <span class="text-[11px] bg-emerald-500/20 text-emerald-200 border border-emerald-400/30 px-2.5 py-1 rounded-full font-bold">🚚 توصيل سريع لـ 58 ولاية</span>
              </div>
              <div class="flex items-center justify-center sm:justify-start gap-2.5 pt-1.5">
                <button id="shop-banner-buy-btn" type="button" onclick="shopAddToCart('${bannerProduct.id}', true)" class="px-5 py-2.5 rounded-2xl bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-500 hover:to-rose-500 text-white font-black text-xs shadow-lg shadow-red-600/30 transition-all active:scale-95">
                  ⚡ اطلب الآن
                </button>
                <button id="shop-banner-view-btn" type="button" onclick="openShopLightbox('${bannerProduct.id}')" class="px-4 py-2.5 rounded-2xl bg-white/15 hover:bg-white/25 text-white font-bold text-xs border border-white/20 transition-all">
                  🖼️ عرض الصور
                </button>
              </div>
            </div>

            <!-- Next / Prev Controls -->
            ${visibleProducts.length > 1 ? `
              <div class="flex sm:flex-col items-center gap-2 shrink-0">
                <button type="button" onclick="stepShopBannerSlide(-1)" title="السابق" class="w-9 h-9 rounded-full bg-white/15 hover:bg-white/30 text-white font-black flex items-center justify-center transition-colors">‹</button>
                <button type="button" onclick="stepShopBannerSlide(1)" title="التالي" class="w-9 h-9 rounded-full bg-white/15 hover:bg-white/30 text-white font-black flex items-center justify-center transition-colors">›</button>
              </div>
            ` : ''}
          </div>

          ${visibleProducts.length > 1 ? `
            <div id="shop-banner-dots" class="flex items-center justify-center gap-1.5 mt-3.5">
              ${visibleProducts.map((_, i) => `
                <button type="button" onclick="goToShopBannerSlide(${i})" aria-label="منتج ${i + 1}" class="h-2 rounded-full transition-all ${i === (shopState.bannerIndex % visibleProducts.length) ? 'w-7 bg-amber-400' : 'w-2 bg-white/30 hover:bg-white/60'}"></button>
              `).join('')}
            </div>
          ` : ''}
        </div>
      </section>
    ` : `
      <section class="bg-gradient-to-r from-slate-950 via-rose-950 to-slate-900 text-white py-7 px-4">
        <div class="max-w-6xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-4 text-center sm:text-right">
          <div>
            <h2 class="text-xl sm:text-2xl font-black">مرحباً بك في متجر ${displayStoreName} ✨</h2>
            <p class="text-xs sm:text-sm text-slate-200 mt-1">توصيل سريع إلى كافة الولايات (للمكتب أو لباب المنزل) — الدفع عند الاستلام 💵</p>
          </div>
        </div>
      </section>
    `}

    <!-- Store Value / Trust Strip -->
    <div class="bg-white border-b border-slate-100 py-3 px-4">
      <div class="max-w-6xl mx-auto grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-[11px] font-bold text-slate-700">
        <div class="bg-slate-50 rounded-xl py-2 px-2.5 flex items-center justify-center gap-1.5"><span>🚚</span><span>توصيل لـ 58 ولاية</span></div>
        <div class="bg-slate-50 rounded-xl py-2 px-2.5 flex items-center justify-center gap-1.5"><span>💵</span><span>الدفع عند الاستلام</span></div>
        <div class="bg-slate-50 rounded-xl py-2 px-2.5 flex items-center justify-center gap-1.5"><span>✅</span><span>جودة عالية ومضمونة</span></div>
        <div class="bg-slate-50 rounded-xl py-2 px-2.5 flex items-center justify-center gap-1.5"><span>⚡</span><span>تأكيد سريع للطلبات</span></div>
      </div>
    </div>

    <!-- Main Catalog -->
    <main id="shop-products-section" class="max-w-6xl w-full mx-auto px-4 py-5 flex-1 space-y-5">
      <!-- Category Filter Card -->
      <div class="bg-white p-3.5 sm:p-4 rounded-3xl border border-slate-200/80 shadow-sm">
        <!-- Sephora-Style Circular Categories Strip (دوائر التصنيفات مع صورة وعنوان تحت كل دائرة) -->
        <div class="flex items-start gap-3.5 sm:gap-5 overflow-x-auto pb-2 pt-1 px-1">
          <!-- All Products Circle -->
          <button type="button" onclick="setShopCategory('all')" class="flex flex-col items-center gap-1.5 shrink-0 w-[78px] sm:w-22 group focus:outline-none">
            <div class="w-[72px] h-[72px] sm:w-20 sm:h-20 rounded-full p-0.5 transition-all duration-200 ${shopState.categoryFilter === 'all' ? 'bg-gradient-to-tr from-red-600 via-rose-500 to-amber-400 shadow-md scale-105' : 'bg-slate-200 group-hover:bg-rose-300'}">
              <div class="w-full h-full rounded-full bg-white p-1.5 overflow-hidden flex items-center justify-center">
                <img src="${displayLogo}" alt="الكل" class="w-full h-full object-contain rounded-full" />
              </div>
            </div>
            <span class="text-[11px] sm:text-xs leading-tight text-center line-clamp-2 ${shopState.categoryFilter === 'all' ? 'font-black text-red-600' : 'font-bold text-slate-700 group-hover:text-slate-900'}">
              الكل (${visibleProducts.length})
            </span>
          </button>

          <!-- Discounted Products Circle (when discounts exist) -->
          ${discountedCount > 0 ? `
            <button type="button" onclick="setShopCategory('__discounted__')" class="flex flex-col items-center gap-1.5 shrink-0 w-[78px] sm:w-22 group focus:outline-none">
              <div class="w-[72px] h-[72px] sm:w-20 sm:h-20 rounded-full p-0.5 transition-all duration-200 ${shopState.categoryFilter === '__discounted__' ? 'bg-gradient-to-tr from-amber-500 via-red-600 to-rose-600 shadow-md scale-105' : 'bg-rose-200 group-hover:bg-rose-400'}">
                <div class="w-full h-full rounded-full bg-gradient-to-br from-rose-500 to-red-600 text-white flex flex-col items-center justify-center shadow-inner">
                  <span class="text-lg leading-none">🏷️</span>
                  <span class="text-[10px] font-black mt-0.5">عروض</span>
                </div>
              </div>
              <span class="text-[11px] sm:text-xs leading-tight text-center line-clamp-2 ${shopState.categoryFilter === '__discounted__' ? 'font-black text-red-600' : 'font-bold text-rose-700'}">
                التخفيضات (${discountedCount})
              </span>
            </button>
          ` : ''}

          <!-- Dynamic Category Circles -->
          ${(() => {
            const catMeta = (shopState.settings && shopState.settings.categoryMeta) || {};
            return categories.map(([cat, cnt]) => {
              const firstInCat = visibleProducts.find(p => ((p.category || "عام").trim() || "عام") === cat);
              const firstImgs = firstInCat ? getShopProductImages(firstInCat) : [];
              const circleImg = (catMeta[cat] && catMeta[cat].image) ? catMeta[cat].image : (firstImgs[0] || displayLogo);
              const isSelected = shopState.categoryFilter === cat;
              return `
                <button type="button" onclick="setShopCategory('${cat.replace(/'/g, "\\'")}')" class="flex flex-col items-center gap-1.5 shrink-0 w-[78px] sm:w-22 group focus:outline-none">
                  <div class="w-[72px] h-[72px] sm:w-20 sm:h-20 rounded-full p-0.5 transition-all duration-200 ${isSelected ? 'bg-gradient-to-tr from-red-600 via-rose-500 to-amber-400 shadow-md scale-105' : 'bg-gradient-to-tr from-slate-200 to-rose-100 group-hover:from-rose-300 group-hover:to-amber-200'}">
                    <div class="w-full h-full rounded-full bg-white p-0.5 overflow-hidden flex items-center justify-center">
                      <img src="${circleImg}" alt="${cat}" class="w-full h-full object-cover rounded-full group-hover:scale-105 transition-transform duration-300" />
                    </div>
                  </div>
                  <span class="text-[11px] sm:text-xs leading-tight text-center line-clamp-2 ${isSelected ? 'font-black text-red-600' : 'font-bold text-slate-700 group-hover:text-slate-900'}">
                    ${cat}
                  </span>
                </button>
              `;
            }).join('');
          })()}
        </div>
      </div>

      <!-- Products Grid -->
      ${filtered.length === 0 ? `
        <div class="bg-white rounded-3xl border border-slate-200 p-12 text-center text-slate-400 text-sm">
          لا توجد منتجات متوفرة حالياً مطابقة لبحثك.
        </div>
      ` : `
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          ${filtered.map(p => {
            const price = getShopProductPrice(p);
            const origPrice = getShopOriginalPrice(p);
            const itemDiscPct = getShopItemDiscountPercent(p);
            const inCart = getShopCartQty(p.id);
            const imgs = getShopProductImages(p);
            return `
              <div class="group bg-white rounded-3xl border ${itemDiscPct > 0 ? 'border-rose-200 ring-1 ring-rose-100' : 'border-slate-200/80'} overflow-hidden shadow-sm hover:shadow-xl hover:-translate-y-1 transition-all duration-300 flex flex-col justify-between">
                <div>
                  <div class="relative h-60 bg-white border-b border-slate-100 overflow-hidden flex items-center justify-center p-2">
                    <img id="shop-img-${p.id}" src="${imgs[0]}" onclick="openShopLightbox('${p.id}')" class="w-full h-full object-contain cursor-pointer group-hover:scale-105 transition-transform duration-300" alt="${p.name}" />
                    <span class="absolute top-3 right-3 bg-slate-900/80 backdrop-blur-xs text-white text-[10px] font-bold px-2.5 py-1 rounded-xl">${p.category || 'عام'}</span>
                    ${itemDiscPct > 0 ? `
                      <span class="absolute bottom-3 right-3 bg-gradient-to-r from-red-600 to-rose-500 text-white text-xs font-black px-2.5 py-1 rounded-xl shadow-md">
                        🏷️ تخفيض -${itemDiscPct}%
                      </span>
                    ` : ''}
                    ${imgs.length > 1 ? `<button type="button" onclick="openShopLightbox('${p.id}')" class="absolute top-3 left-3 bg-slate-900/80 text-white text-[10px] font-bold px-2.5 py-1 rounded-xl">🖼️ ${imgs.length} صور</button>` : ''}
                  </div>
                  ${imgs.length > 1 ? `
                    <div class="flex gap-1.5 px-3.5 pt-2.5 overflow-x-auto">
                      ${imgs.map(src => `<img src="${src}" onclick="document.getElementById('shop-img-${p.id}').src='${src}'" class="w-11 h-11 rounded-xl object-cover border-2 border-slate-100 hover:border-rose-500 cursor-pointer shrink-0 transition-colors" />`).join('')}
                    </div>
                  ` : ''}
                  <div class="p-4 space-y-2">
                    <h3 class="font-black text-slate-900 text-sm sm:text-base leading-snug">${p.name}</h3>
                    <p class="text-xs text-slate-500 line-clamp-2 leading-relaxed">${p.description || 'منتج عالي الجودة متوفر الآن للتوصيل الفوري.'}</p>
                    <div class="flex items-center justify-between pt-2 border-t border-slate-100">
                      <div class="flex items-baseline gap-2 flex-wrap">
                        <span class="text-xl font-black text-red-600">${price.toLocaleString()} <span class="text-xs font-bold">دج</span></span>
                        ${itemDiscPct > 0 ? `<span class="text-xs text-slate-400 line-through font-bold">${origPrice.toLocaleString()} دج</span>` : ''}
                      </div>
                      <span class="text-[10px] font-extrabold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">متوفر ✅</span>
                    </div>
                  </div>
                </div>

                <div class="p-3.5 bg-slate-50/80 border-t border-slate-100">
                  ${inCart > 0 ? `
                    <div class="flex items-center justify-between bg-rose-50 border border-rose-200 rounded-2xl px-3 py-2 text-xs">
                      <span class="font-bold text-rose-800">🛒 في السلة (${inCart})</span>
                      <div class="flex items-center gap-1.5">
                        <button type="button" onclick="shopUpdateCartQty('${p.id}', -1)" class="w-7 h-7 rounded-xl bg-white border border-rose-200 font-bold text-rose-700">-</button>
                        <button type="button" onclick="shopUpdateCartQty('${p.id}', 1)" class="w-7 h-7 rounded-xl bg-white border border-rose-200 font-bold text-rose-700">+</button>
                        <button type="button" onclick="openShopCheckoutModal()" class="px-3 py-1.5 rounded-xl bg-gradient-to-r from-red-600 to-rose-600 text-white font-extrabold text-[11px] shadow-xs">إتمام الطلب</button>
                      </div>
                    </div>
                  ` : `
                    <div class="grid grid-cols-2 gap-2">
                      <button type="button" onclick="shopAddToCart('${p.id}', false)" class="py-2.5 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs transition-all active:scale-95">
                        🛒 أضف للسلة
                      </button>
                      <button type="button" onclick="shopAddToCart('${p.id}', true)" class="py-2.5 rounded-2xl bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-700 hover:to-rose-700 text-white font-black text-xs shadow-md shadow-red-500/20 transition-all active:scale-95">
                        ⚡ اطلب الآن
                      </button>
                    </div>
                  `}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `}
    </main>

    <!-- Floating Action Stack: Live Chat Bubble + Temu-Style Animated Cart Widget -->
    <div class="fixed left-3 sm:left-5 bottom-20 sm:bottom-8 z-40 flex flex-col items-center gap-3 select-none">
      <!-- Floating Customer Live Chat Button (الشات المباشر مع صاحب المتجر) -->
      <button
        type="button"
        onclick="openShopChatModal()"
        aria-label="محادثة مباشرة مع المتجر"
        class="relative flex flex-col items-center group focus:outline-none"
      >
        <div class="relative w-14 h-14 rounded-full bg-gradient-to-br from-blue-600 to-indigo-600 border-[3px] border-white shadow-xl flex flex-col items-center justify-center text-white group-hover:scale-105 transition-transform">
          <i data-lucide="message-circle" class="w-6 h-6 stroke-[2.3]"></i>
          ${shopState.chatDoc && shopState.chatDoc.unreadByCustomer ? `
            <span class="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-600 border-2 border-white pulse-badge"></span>
          ` : ''}
        </div>
        <span class="-mt-2 px-2.5 py-0.5 rounded-full bg-slate-900 group-hover:bg-blue-700 text-white text-[9px] font-extrabold shadow-md whitespace-nowrap border border-white/80">
          ${shopState.chatDoc && shopState.chatDoc.unreadByCustomer ? 'رد جديد! 💬' : 'محادثة 💬'}
        </span>
      </button>

      <!-- Temu-Style Floating Animated Cart Widget (أيقونة السلة العائمة المتحركة) -->
      <button
        type="button"
        onclick="openShopCheckoutModal()"
        aria-label="فتح السلة"
        class="floating-cart-widget flex flex-col items-center group focus:outline-none"
      >
        <div class="relative w-16 h-16 rounded-full bg-white border-[3px] border-emerald-600 shadow-2xl flex flex-col items-center justify-center group-hover:scale-105 transition-transform">
          <i data-lucide="shopping-cart" class="floating-cart-icon w-6 h-6 text-emerald-700 stroke-[2.4]"></i>
          <span class="text-[10px] font-black text-emerald-800 leading-none mt-0.5">السلة</span>
          ${cartCount > 0 ? `
            <span class="absolute -top-1.5 -right-1.5 min-w-[22px] h-[22px] px-1 rounded-full bg-red-600 text-white text-[11px] font-black flex items-center justify-center border-2 border-white shadow-md">
              ${cartCount}
            </span>
          ` : ''}
        </div>
        <span class="-mt-2.5 px-2.5 py-0.5 rounded-full bg-emerald-600 group-hover:bg-emerald-700 text-white text-[9px] font-extrabold shadow-md whitespace-nowrap border border-white/80">
          ${cartCount > 0 ? `إتمام الطلب (${cartCount})` : 'توصيل سريع'}
        </span>
      </button>
    </div>

    <!-- Floating Checkout Bar on Mobile when Cart has items -->
    ${cartCount > 0 ? `
      <div class="sticky bottom-3 px-4 z-30 max-w-md mx-auto w-full">
        <button onclick="openShopCheckoutModal()" class="w-full py-3.5 px-5 rounded-2xl bg-red-600 hover:bg-red-700 text-white font-black text-sm shadow-2xl flex items-center justify-between">
          <span>🛒 إتمام الطلب (${cartCount} منتج)</span>
          <span>الدفع عند الاستلام ←</span>
        </button>
      </div>
    ` : ''}

    <!-- Rich Store Footer (من نحن، رقم الهاتف، وصفحات التواصل الاجتماعي) -->
    <footer class="bg-slate-900 text-slate-200 border-t border-slate-800 mt-10">
      <div class="max-w-6xl mx-auto px-4 py-8 grid grid-cols-1 md:grid-cols-3 gap-6 text-xs">
        <!-- About Us -->
        <div class="space-y-2.5">
          <div class="flex items-center gap-2.5">
            <div class="w-11 h-11 rounded-xl bg-white p-1 overflow-hidden shrink-0 flex items-center justify-center">
              <img src="${displayLogo}" alt="${displayStoreName}" class="w-full h-full object-contain" />
            </div>
            <div>
              <h3 class="text-sm font-black text-white">${displayStoreName}</h3>
              ${shopState.activeRep ? `<span class="text-[11px] text-pink-300 font-bold">🌸 بإشراف المندوبة: ${shopState.activeRep.name}</span>` : `<span class="text-[11px] text-slate-400">المتجر الإلكتروني الرسمي</span>`}
            </div>
          </div>
          <div>
            <h4 class="font-bold text-white mb-1">من نحن:</h4>
            <p class="text-slate-300 leading-relaxed whitespace-pre-line">${profile.aboutText}</p>
          </div>
        </div>

        <!-- Contact Phone & WhatsApp -->
        <div class="space-y-2.5">
          <h4 class="text-sm font-black text-white">📞 تواصل معنا</h4>
          ${profile.phone ? `
            <div class="space-y-2">
              <a href="tel:${profile.phone}" class="flex items-center gap-2 p-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white font-mono font-bold transition-colors">
                <span>📱</span>
                <span>${profile.phone}</span>
              </a>
              <a href="https://wa.me/213${profile.phone.replace(/^0/, '')}" target="_blank" class="flex items-center justify-center gap-2 p-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold transition-colors">
                <span>💬 مراسلتنا عبر واتساب</span>
              </a>
            </div>
          ` : `<p class="text-slate-400">خدمة الزبائن متوفرة على مدار الأسبوع.</p>`}
        </div>

        <!-- Social Media Links -->
        <div class="space-y-2.5">
          <h4 class="text-sm font-black text-white">🌐 تابعنا على صفحاتنا</h4>
          <div class="flex flex-col gap-2">
            ${profile.facebookUrl ? `
              <a href="${profile.facebookUrl}" target="_blank" rel="noopener" class="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold transition-colors">
                <span>📘</span>
                <span>صفحتنا على الفايسبوك (Facebook)</span>
              </a>
            ` : ''}
            ${profile.instagramUrl ? `
              <a href="${profile.instagramUrl}" target="_blank" rel="noopener" class="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-gradient-to-r from-pink-600 to-purple-600 hover:from-pink-700 hover:to-purple-700 text-white font-bold transition-colors">
                <span>📸</span>
                <span>صفحتنا على الانستغرام (Instagram)</span>
              </a>
            ` : ''}
            ${profile.tiktokUrl ? `
              <a href="${profile.tiktokUrl}" target="_blank" rel="noopener" class="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white font-bold transition-colors">
                <span>🎵</span>
                <span>صفحتنا على التيكتوك (TikTok)</span>
              </a>
            ` : ''}
            ${(!profile.facebookUrl && !profile.instagramUrl && !profile.tiktokUrl) ? `
              <p class="text-slate-400 text-[11px]">يمكن إضافة روابط الفايسبوك والانستغرام والتيكتوك من إعدادات المتجر.</p>
            ` : ''}
          </div>
        </div>
      </div>

      <div class="border-t border-slate-800 py-3.5 text-center text-[11px] text-slate-400">
        © ${new Date().getFullYear()} ${displayStoreName} — جميع الحقوق محفوظة
      </div>
    </footer>
  `;

  if (window.lucide) window.lucide.createIcons();
  startShopBannerAutoplay();
}

// ==========================================
// CUSTOMER LIVE CHAT WITH STORE OWNER (الشات المباشر مع صاحب المتجر)
// ==========================================
const SHOP_CHAT_SESSION_KEY = "BON_PRIX_SUIV_SHOP_CHAT_SESSION";

function initShopChatSession() {
  try {
    const saved = localStorage.getItem(SHOP_CHAT_SESSION_KEY);
    if (saved) {
      shopState.chatSession = JSON.parse(saved);
      subscribeToShopChat(shopState.chatSession.id);
    }
  } catch (e) {}
}

function subscribeToShopChat(chatId) {
  if (!chatId || !window.shopFb || !window.shopFb.db) return;
  if (shopState.chatUnsubscribe) {
    try { shopState.chatUnsubscribe(); } catch (e) {}
  }
  const { db, doc, onSnapshot } = window.shopFb;
  const chatRef = doc(db, "bon_prix_suiv_chats", chatId);
  shopState.chatUnsubscribe = onSnapshot(chatRef, (snap) => {
    if (snap.exists()) {
      shopState.chatDoc = snap.data();
      if (document.getElementById("shop-chat-modal")) {
        renderShopChatModalBody();
      } else {
        renderShop();
      }
    }
  });
}

function openShopChatModal() {
  if (shopState.chatDoc && shopState.chatDoc.unreadByCustomer && window.shopFb && window.shopFb.db) {
    shopState.chatDoc.unreadByCustomer = false;
    const { db, doc, setDoc } = window.shopFb;
    setDoc(doc(db, "bon_prix_suiv_chats", shopState.chatDoc.id), JSON.parse(JSON.stringify(shopState.chatDoc))).catch(() => {});
  }
  renderShopChatModalBody();
}

function renderShopChatModalBody() {
  const modal = document.getElementById("shop-modal");
  if (!modal) return;
  const storeName = getEffectiveShopName();
  const hasSession = Boolean(shopState.chatSession && shopState.chatSession.id);
  const msgs = (shopState.chatDoc && Array.isArray(shopState.chatDoc.messages)) ? shopState.chatDoc.messages : [];

  modal.innerHTML = `
    <div id="shop-chat-modal" class="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-end sm:items-center justify-center p-2 sm:p-4" onclick="if(event.target===this) closeShopModal()">
      <div class="bg-white rounded-3xl max-w-md w-full shadow-2xl overflow-hidden flex flex-col max-h-[88vh] animate-fade-in">
        <!-- Chat Header -->
        <div class="bg-gradient-to-r from-blue-700 to-indigo-700 text-white p-4 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-10 h-10 rounded-full bg-white p-0.5 overflow-hidden shrink-0 flex items-center justify-center">
              <img src="${getEffectiveShopLogo()}" alt="${storeName}" class="w-full h-full object-contain rounded-full" />
            </div>
            <div class="min-w-0">
              <h3 class="text-sm font-black truncate">💬 محادثة مباشرة — ${storeName}</h3>
              <p class="text-[10px] text-blue-100">تصل رسالتك مباشرةً لإدارة المتجر وسنرد عليك فوراً</p>
            </div>
          </div>
          <button onclick="closeShopModal()" class="text-white/80 hover:text-white text-2xl leading-none px-1">&times;</button>
        </div>

        ${!hasSession ? `
          <form onsubmit="handleStartShopChat(event)" class="p-5 space-y-3 text-xs">
            <p class="text-slate-600 leading-relaxed">مرحباً بك! أدخل اسمك ورقم هاتفك واكتب استفسارك وسنجيبك مباشرة هنا:</p>
            <div>
              <label class="block font-bold text-slate-700 mb-1">اسمك:</label>
              <input type="text" id="schat-name" required placeholder="الاسم الكامل" class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 outline-none focus:border-blue-600" />
            </div>
            <div>
              <label class="block font-bold text-slate-700 mb-1">رقم هاتفك:</label>
              <input type="tel" id="schat-phone" required placeholder="05 / 06 / 07 ..." class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 font-mono outline-none focus:border-blue-600" />
            </div>
            <div>
              <label class="block font-bold text-slate-700 mb-1">رسالتك / استفسارك:</label>
              <textarea id="schat-first-msg" rows="3" required placeholder="السلام عليكم، أريد الاستفسار عن..." class="w-full bg-slate-50 border border-slate-200 rounded-xl p-2.5 outline-none focus:border-blue-600"></textarea>
            </div>
            <button type="submit" id="schat-start-btn" class="w-full py-3 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white font-black text-xs shadow-md">
              إرسال الرسالة وبدء المحادثة ✈️
            </button>
          </form>
        ` : `
          <div id="shop-chat-scroll" class="flex-1 p-4 space-y-2.5 overflow-y-auto bg-slate-50 min-h-[260px]">
            ${msgs.length === 0 ? `
              <div class="text-center text-xs text-slate-400 py-8">اكتب رسالتك في الأسفل وسنرد عليك فوراً...</div>
            ` : msgs.map(m => `
              <div class="flex ${m.sender === 'customer' ? 'justify-start' : 'justify-end'}">
                <div class="max-w-[82%] rounded-2xl px-3.5 py-2.5 text-xs shadow-2xs ${
                  m.sender === 'customer'
                    ? 'bg-blue-600 text-white rounded-tr-sm'
                    : 'bg-white border border-slate-200 text-slate-800 rounded-tl-sm'
                }">
                  <div class="text-[10px] font-bold mb-0.5 ${m.sender === 'customer' ? 'text-blue-100' : 'text-rose-600'}">
                    ${m.sender === 'customer' ? 'أنت' : `👑 ${storeName}`}
                  </div>
                  <div class="leading-relaxed whitespace-pre-line">${m.text}</div>
                  <div class="text-[9px] mt-1 ${m.sender === 'customer' ? 'text-blue-200' : 'text-slate-400'} font-mono text-left">${m.time || ''}</div>
                </div>
              </div>
            `).join('')}
          </div>

          <form onsubmit="handleSendShopChatMsg(event)" class="p-3 bg-white border-t border-slate-200 flex items-center gap-2">
            <input
              type="text"
              id="schat-msg-input"
              required
              placeholder="اكتب رسالتك هنا..."
              class="flex-1 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2.5 text-xs outline-none focus:border-blue-600"
            />
            <button type="submit" class="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-extrabold text-xs shrink-0">
              إرسال ✈️
            </button>
          </form>
        `}
      </div>
    </div>
  `;

  setTimeout(() => {
    const sc = document.getElementById("shop-chat-scroll");
    if (sc) sc.scrollTop = sc.scrollHeight;
  }, 40);
}

async function handleStartShopChat(e) {
  e.preventDefault();
  const name = document.getElementById("schat-name").value.trim();
  const phone = document.getElementById("schat-phone").value.trim();
  const text = document.getElementById("schat-first-msg").value.trim();
  if (!name || !phone || !text) return;

  const btn = document.getElementById("schat-start-btn");
  if (btn) { btn.disabled = true; btn.innerText = "جاري الإرسال..."; }

  const now = new Date();
  const chatId = "CHAT-" + Date.now().toString(36).toUpperCase() + Math.floor(10 + Math.random() * 90);
  const newChat = {
    id: chatId,
    customerName: name,
    customerPhone: phone,
    repId: shopState.activeRep ? shopState.activeRep.id : "OWNER",
    repName: shopState.activeRep ? shopState.activeRep.name : "",
    storeName: getEffectiveShopName(),
    messages: [{
      sender: "customer",
      senderName: name,
      text,
      time: now.toISOString().replace("T", " ").slice(0, 16)
    }],
    unreadByOwner: true,
    unreadByCustomer: false,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString()
  };

  try {
    if (window.shopFb && window.shopFb.db) {
      const { db, doc, setDoc } = window.shopFb;
      await setDoc(doc(db, "bon_prix_suiv_chats", chatId), newChat);
    }
    shopState.chatSession = { id: chatId, customerName: name, customerPhone: phone };
    shopState.chatDoc = newChat;
    localStorage.setItem(SHOP_CHAT_SESSION_KEY, JSON.stringify(shopState.chatSession));
    subscribeToShopChat(chatId);
    renderShopChatModalBody();
    shopToast("تم إرسال رسالتك بنجاح! سنرد عليك قريباً 💬");
  } catch (err) {
    alert("تعذر إرسال الرسالة، يرجى التحقق من الاتصال بالإنترنت.");
    if (btn) { btn.disabled = false; btn.innerText = "إرسال الرسالة وبدء المحادثة ✈️"; }
  }
}

async function handleSendShopChatMsg(e) {
  e.preventDefault();
  const input = document.getElementById("schat-msg-input");
  if (!input || !input.value.trim() || !shopState.chatSession) return;
  const text = input.value.trim();
  input.value = "";

  const now = new Date();
  const current = shopState.chatDoc || {
    id: shopState.chatSession.id,
    customerName: shopState.chatSession.customerName,
    customerPhone: shopState.chatSession.customerPhone,
    repId: shopState.activeRep ? shopState.activeRep.id : "OWNER",
    repName: shopState.activeRep ? shopState.activeRep.name : "",
    storeName: getEffectiveShopName(),
    messages: [],
    createdAt: now.toISOString()
  };
  if (!Array.isArray(current.messages)) current.messages = [];
  current.messages.push({
    sender: "customer",
    senderName: shopState.chatSession.customerName,
    text,
    time: now.toISOString().replace("T", " ").slice(0, 16)
  });
  current.unreadByOwner = true;
  current.unreadByCustomer = false;
  current.updatedAt = now.toISOString();
  shopState.chatDoc = current;
  renderShopChatModalBody();

  if (window.shopFb && window.shopFb.db) {
    try {
      const { db, doc, setDoc } = window.shopFb;
      await setDoc(doc(db, "bon_prix_suiv_chats", current.id), JSON.parse(JSON.stringify(current)));
    } catch (err) {
      shopToast("تعذر إرسال الرسالة، حاول مجدداً", "error");
    }
  }
}
