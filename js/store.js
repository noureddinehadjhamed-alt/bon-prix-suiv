// Central Data Store & Business Logic with High-Security RBAC, Role Approvals,
// Store Owner + Sales Rep Orders, Reference Pricing, Delivery Subsidy Deduction,
// and Immediate Stock Deduction upon Delivery Confirmation by Delivery Driver.
class Store {
  constructor() {
    this.storageKey = "BON_PRIX_SUIV_STATE_V4";
    this.authKey = "BON_PRIX_SUIV_AUTH_SESSION_V4";
    this.repCatalogKey = "BON_PRIX_SUIV_REP_CATALOG_V1";
    this.failedAttempts = 0;
    this.lockoutUntil = 0;
    try {
      localStorage.removeItem("BON_PRIX_SUIV_AUTH_USER");
    } catch (e) {}
    this.state = this.loadState();
    this.repCatalogOverrides = this.loadRepCatalogLocal();
    this.chats = this.loadChatsLocal();
    this.currentUser = this.loadCurrentUser();
    this.listeners = [];
    this.cloudStatus = "connecting"; // connecting, synced, offline
    this._isApplyingRemote = false;
    this._cloudReady = false;
  }

  loadChatsLocal() {
    try {
      const saved = localStorage.getItem("BON_PRIX_SUIV_CHATS_V1");
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      return [];
    }
  }

  _saveChatsLocal() {
    try {
      localStorage.setItem("BON_PRIX_SUIV_CHATS_V1", JSON.stringify(this.chats || []));
    } catch (e) {}
  }

  loadRepCatalogLocal() {
    try {
      const saved = localStorage.getItem(this.repCatalogKey);
      return saved ? JSON.parse(saved) : {};
    } catch (e) {
      return {};
    }
  }

  _saveRepCatalogLocal() {
    try {
      localStorage.setItem(this.repCatalogKey, JSON.stringify(this.repCatalogOverrides || {}));
    } catch (e) {
      console.warn("Rep catalog local cache skipped (cloud holds full data):", e);
    }
  }

  loadState() {
    try {
      const saved = localStorage.getItem(this.storageKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (!parsed.users || parsed.users.length === 0) {
          parsed.users = JSON.parse(JSON.stringify(DEFAULT_DATA.users));
        } else {
          const adminUser = parsed.users.find(u => u.role === "admin");
          if (adminUser && !adminUser.email) {
            adminUser.email = "noureddinehadjhamed1992@gmail.com";
            adminUser.authProvider = "google";
          }
          const defaultRepEmails = {
            "USR-002": "fatima.rep@gmail.com",
            "USR-003": "meriem.rep@gmail.com",
            "USR-004": "sara.rep@gmail.com"
          };
          parsed.users.forEach(u => {
            if (!u.securityPin) u.securityPin = "1234";
            if (!u.requestedRole) u.requestedRole = u.role === "pending" ? "rep" : u.role;
            if (!u.email && defaultRepEmails[u.id]) {
              u.email = defaultRepEmails[u.id];
              u.authProvider = "google";
            }
          });
        }
        if (!parsed.deliveryRates || parsed.deliveryRates.length === 0) {
          parsed.deliveryRates = JSON.parse(JSON.stringify(DEFAULT_DATA.deliveryRates));
        }
        if (!parsed.stockMovements) {
          parsed.stockMovements = JSON.parse(JSON.stringify(DEFAULT_DATA.stockMovements || []));
        }
        if (!parsed.securityLogs) {
          parsed.securityLogs = JSON.parse(JSON.stringify(DEFAULT_DATA.securityLogs || []));
        }
        return parsed;
      }
    } catch (e) {
      console.error("Error reading localStorage", e);
    }
    return JSON.parse(JSON.stringify(DEFAULT_DATA));
  }

  _saveLocalCache() {
    try {
      localStorage.setItem(this.storageKey, JSON.stringify(this.state));
    } catch (e) {
      // If localStorage quota is exceeded (many products/images), cache lightweight state without heavy base64 images
      try {
        const lightState = {
          ...this.state,
          products: (this.state.products || []).map(p => ({
            ...p,
            image: (p.image && p.image.startsWith("data:")) ? "" : p.image,
            images: (p.images || []).filter(img => !img.startsWith("data:"))
          }))
        };
        localStorage.setItem(this.storageKey, JSON.stringify(lightState));
      } catch (e2) {
        console.warn("Local cache skipped (cloud holds full data):", e2);
      }
    }
  }

  saveState() {
    this._saveLocalCache();
    this.notifyListeners();
    if (!this._isApplyingRemote) {
      this.syncToCloud();
    }
  }

  // --- Firebase Cloud Sync (Real-time across devices + Dedicated Collection for Unlimited Products) ---
  async initCloudSync() {
    if (!window.fbSync || !window.fbSync.db) {
      this.cloudStatus = "offline";
      this.notifyListeners();
      return;
    }

    try {
      const { db, doc, getDoc, setDoc, collection, getDocs, onSnapshot } = window.fbSync;
      const stateRef = doc(db, "bon_prix_suiv", "main_state");
      const productsColRef = collection(db, "bon_prix_suiv_products");
      const repCatalogColRef = collection(db, "bon_prix_suiv_rep_catalog");
      const chatsColRef = collection(db, "bon_prix_suiv_chats");

      // 1. Load main state (users, reps, drivers, orders, deliveryRates, etc.)
      const snap = await getDoc(stateRef);
      let legacyProducts = [];
      if (snap.exists()) {
        const remoteData = snap.data();
        if (remoteData && Array.isArray(remoteData.products) && remoteData.products.length > 0) {
          legacyProducts = remoteData.products;
        }
        if (remoteData && remoteData.users) {
          this._applyRemoteState(remoteData, true);
        }
        this._cloudReady = true;
      } else {
        this._cloudReady = true;
        await this.syncToCloud();
      }

      // 2. Load unlimited products from dedicated collection (and auto-migrate legacy products if needed)
      const prodSnaps = await getDocs(productsColRef);
      if (prodSnaps.empty && legacyProducts.length > 0) {
        for (const p of legacyProducts) {
          await setDoc(doc(db, "bon_prix_suiv_products", p.id), JSON.parse(JSON.stringify(p)));
        }
        this.state.products = legacyProducts;
        // Clear legacy products array from main_state so main_state stays lightweight forever
        await this.syncToCloud();
      } else if (!prodSnaps.empty) {
        const loadedProducts = [];
        prodSnaps.forEach(d => loadedProducts.push(d.data()));
        loadedProducts.sort((a, b) => (b.createdAt || b.id || "").localeCompare(a.createdAt || a.id || ""));
        this.state.products = loadedProducts;
        this._saveLocalCache();
      }

      // 2.5 Load Sales Reps per-product storefront overrides (custom prices & custom images)
      try {
        const repCatSnaps = await getDocs(repCatalogColRef);
        const loadedOverrides = {};
        repCatSnaps.forEach(d => {
          const data = d.data();
          if (data && data.repId && data.productId) {
            loadedOverrides[`${data.repId}__${data.productId}`] = data;
          }
        });
        this.repCatalogOverrides = loadedOverrides;
        this._saveRepCatalogLocal();
      } catch (e) {
        console.warn("Could not load rep catalog overrides:", e);
      }

      // 2.6 Load Customer Live Chats from dedicated collection
      try {
        const chatSnaps = await getDocs(chatsColRef);
        const loadedChats = [];
        chatSnaps.forEach(d => loadedChats.push(d.data()));
        loadedChats.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
        this.chats = loadedChats;
        this._saveChatsLocal();
      } catch (e) {
        console.warn("Could not load customer chats:", e);
      }

      this.cloudStatus = "synced";
      this.notifyListeners();

      // 3. Real-time listener on main_state
      onSnapshot(stateRef, (docSnap) => {
        if (docSnap.exists() && !docSnap.metadata.hasPendingWrites) {
          const remoteData = docSnap.data();
          if (remoteData && remoteData.users) {
            this._applyRemoteState(remoteData, true);
            this.cloudStatus = "synced";
            this.notifyListeners();
          }
        }
      }, (err) => {
        console.warn("Firestore main_state snapshot error:", err);
        this.cloudStatus = "offline";
        this.notifyListeners();
      });

      // 4. Real-time listener on unlimited products collection
      onSnapshot(productsColRef, (querySnap) => {
        if (!querySnap.metadata.hasPendingWrites) {
          const remoteProducts = [];
          querySnap.forEach(d => remoteProducts.push(d.data()));
          remoteProducts.sort((a, b) => (b.createdAt || b.id || "").localeCompare(a.createdAt || a.id || ""));
          this._isApplyingRemote = true;
          try {
            this.state.products = remoteProducts;
            this._saveLocalCache();
            this.notifyListeners();
          } finally {
            this._isApplyingRemote = false;
          }
        }
      }, (err) => {
        console.warn("Firestore products snapshot error:", err);
      });

      // 5. Real-time listener on Sales Reps per-product storefront overrides
      onSnapshot(repCatalogColRef, (querySnap) => {
        if (!querySnap.metadata.hasPendingWrites) {
          const remoteOverrides = {};
          querySnap.forEach(d => {
            const data = d.data();
            if (data && data.repId && data.productId) {
              remoteOverrides[`${data.repId}__${data.productId}`] = data;
            }
          });
          this.repCatalogOverrides = remoteOverrides;
          this._saveRepCatalogLocal();
          this.notifyListeners();
        }
      }, (err) => {
        console.warn("Firestore rep catalog snapshot error:", err);
      });

      // 6. Real-time listener on Customer Live Chats
      onSnapshot(chatsColRef, (querySnap) => {
        const remoteChats = [];
        querySnap.forEach(d => remoteChats.push(d.data()));
        remoteChats.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
        this.chats = remoteChats;
        this._saveChatsLocal();
        this.notifyListeners();
      }, (err) => {
        console.warn("Firestore chats snapshot error:", err);
      });
    } catch (e) {
      console.warn("Firebase Cloud Sync unavailable, using local storage:", e);
      this.cloudStatus = "offline";
      this.notifyListeners();
    }
  }

  _applyRemoteState(remoteData, preserveProducts = false) {
    this._isApplyingRemote = true;
    try {
      const currentProducts = this.state.products || [];
      this.state = {
        ...remoteData,
        products: preserveProducts ? currentProducts : (remoteData.products || [])
      };
      this._saveLocalCache();
      if (this.currentUser) {
        const refreshed = this.getUserById(this.currentUser.id);
        if (refreshed) {
          this.currentUser = refreshed;
          const sessionObj = {
            ...refreshed,
            sessionToken: this.computeSecurityToken(refreshed),
            loginAt: new Date().toISOString()
          };
          localStorage.setItem(this.authKey, JSON.stringify(sessionObj));
        }
      }
      this.notifyListeners();
    } finally {
      this._isApplyingRemote = false;
    }
  }

  async syncToCloud() {
    if (!window.fbSync || !window.fbSync.db) return false;
    if (!this._cloudReady) {
      console.warn("Blocked syncToCloud before initial cloud state was loaded to protect existing cloud data.");
      return false;
    }
    try {
      const { db, doc, setDoc } = window.fbSync;
      const stateRef = doc(db, "bon_prix_suiv", "main_state");
      // Store main_state without products array (products live in bon_prix_suiv_products for unlimited capacity!)
      const payload = JSON.parse(JSON.stringify(this.state));
      payload.products = [];
      payload.productsMigratedToCollection = true;
      await setDoc(stateRef, payload);
      this.cloudStatus = "synced";
      return true;
    } catch (e) {
      console.warn("Failed to sync main_state to Firestore:", e);
      this.cloudStatus = "offline";
      return false;
    }
  }

  async syncProductToCloud(product) {
    if (!product || !product.id || !window.fbSync || !window.fbSync.db) return false;
    try {
      const { db, doc, setDoc } = window.fbSync;
      const prodRef = doc(db, "bon_prix_suiv_products", product.id);
      await setDoc(prodRef, JSON.parse(JSON.stringify(product)));
      this.cloudStatus = "synced";
      return true;
    } catch (e) {
      console.warn("Failed to sync product to Firestore:", e);
      return false;
    }
  }

  async deleteProductFromCloud(productId) {
    if (!productId || !window.fbSync || !window.fbSync.db || !window.fbSync.deleteDoc) return false;
    try {
      const { db, doc, deleteDoc } = window.fbSync;
      await deleteDoc(doc(db, "bon_prix_suiv_products", productId));
      return true;
    } catch (e) {
      console.warn("Failed to delete product from Firestore:", e);
      return false;
    }
  }

  // --- Sales Rep Per-Product Storefront Overrides (تخصيص السعر والصور لمتجر المندوبة) ---
  getRepProductOverride(repId, productId) {
    if (!repId || !productId) return null;
    return (this.repCatalogOverrides && this.repCatalogOverrides[`${repId}__${productId}`]) || null;
  }

  getRepEffectiveStorePrice(rep, product) {
    if (!product) return 0;
    const base = parseFloat(product.basePrice) || 0;
    const suggested = (product.repSuggestedPrice !== undefined && product.repSuggestedPrice !== "" && parseFloat(product.repSuggestedPrice) > base)
      ? parseFloat(product.repSuggestedPrice)
      : 0;
    if (rep) {
      const ov = this.getRepProductOverride(rep.id, product.id);
      if (ov && ov.customPrice !== null && ov.customPrice !== undefined && ov.customPrice !== "") {
        const cp = parseFloat(ov.customPrice);
        if (!isNaN(cp) && cp >= base) return cp;
      }
      if (suggested > base) return suggested;
      const margin = rep.storeMargin !== undefined ? parseFloat(rep.storeMargin) : 500;
      return base + Math.max(0, isNaN(margin) ? 0 : margin);
    }
    return suggested > base ? suggested : base;
  }

  getRepEffectiveProductImages(repId, product) {
    if (!product) return [];
    const ov = this.getRepProductOverride(repId, product.id);
    if (ov && Array.isArray(ov.customImages) && ov.customImages.length > 0) {
      return ov.customImages;
    }
    if (Array.isArray(product.images) && product.images.length > 0) {
      return product.images;
    }
    return product.image ? [product.image] : [];
  }

  async saveRepProductOverride(repId, productId, { customPrice, customImages }) {
    const product = this.getProductById(productId);
    if (!product) throw new Error("المنتج غير موجود!");
    const base = parseFloat(product.basePrice) || 0;

    let finalPrice = null;
    if (customPrice !== null && customPrice !== undefined && String(customPrice).trim() !== "") {
      finalPrice = parseFloat(customPrice);
      if (isNaN(finalPrice) || finalPrice < base) {
        throw new Error(`سعر البيع في متجركِ (${customPrice} دج) يجب أن يكون أكبر من أو يساوي السعر المرجعي (${base} دج)!`);
      }
    }

    const cleanImages = Array.isArray(customImages) ? customImages.filter(Boolean) : [];
    const docId = `${repId}__${productId}`;
    const payload = {
      id: docId,
      repId,
      productId,
      customPrice: finalPrice,
      customImages: cleanImages,
      updatedAt: new Date().toISOString()
    };

    if (!this.repCatalogOverrides) this.repCatalogOverrides = {};
    this.repCatalogOverrides[docId] = payload;
    this._saveRepCatalogLocal();
    this.notifyListeners();

    if (window.fbSync && window.fbSync.db) {
      try {
        const { db, doc, setDoc } = window.fbSync;
        await setDoc(doc(db, "bon_prix_suiv_rep_catalog", docId), JSON.parse(JSON.stringify(payload)));
      } catch (e) {
        console.warn("Failed to sync rep product override to Firestore:", e);
      }
    }
    return payload;
  }

  async resetRepProductOverride(repId, productId) {
    const docId = `${repId}__${productId}`;
    if (this.repCatalogOverrides && this.repCatalogOverrides[docId]) {
      delete this.repCatalogOverrides[docId];
      this._saveRepCatalogLocal();
      this.notifyListeners();
    }
    if (window.fbSync && window.fbSync.db && window.fbSync.deleteDoc) {
      try {
        const { db, doc, deleteDoc } = window.fbSync;
        await deleteDoc(doc(db, "bon_prix_suiv_rep_catalog", docId));
      } catch (e) {
        console.warn("Failed to delete rep product override from Firestore:", e);
      }
    }
    return true;
  }

  // --- Customer Live Chat Methods (رسائل الزبائن من المتجر الإلكتروني) ---
  getChats() {
    return (this.chats || []).slice().sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }

  getUnreadChatsCount() {
    return (this.chats || []).filter(c => c.unreadByOwner).length;
  }

  async markChatReadByOwner(chatId) {
    const chat = (this.chats || []).find(c => c.id === chatId);
    if (!chat || !chat.unreadByOwner) return;
    chat.unreadByOwner = false;
    this._saveChatsLocal();
    this.notifyListeners();
    if (window.fbSync && window.fbSync.db) {
      try {
        const { db, doc, setDoc } = window.fbSync;
        await setDoc(doc(db, "bon_prix_suiv_chats", chatId), JSON.parse(JSON.stringify(chat)));
      } catch (e) {
        console.warn("Failed to mark chat read:", e);
      }
    }
  }

  async replyToChat(chatId, text, senderLabel = "صاحب المتجر") {
    const clean = (text || "").trim();
    if (!clean) return false;
    const chat = (this.chats || []).find(c => c.id === chatId);
    if (!chat) return false;
    if (!Array.isArray(chat.messages)) chat.messages = [];
    const now = new Date();
    chat.messages.push({
      sender: "owner",
      senderName: senderLabel,
      text: clean,
      time: now.toISOString().replace("T", " ").slice(0, 16)
    });
    chat.unreadByOwner = false;
    chat.unreadByCustomer = true;
    chat.updatedAt = now.toISOString();
    this._saveChatsLocal();
    this.notifyListeners();
    if (window.fbSync && window.fbSync.db) {
      try {
        const { db, doc, setDoc } = window.fbSync;
        await setDoc(doc(db, "bon_prix_suiv_chats", chatId), JSON.parse(JSON.stringify(chat)));
      } catch (e) {
        console.warn("Failed to send chat reply:", e);
      }
    }
    return true;
  }

  async deleteChat(chatId) {
    this.chats = (this.chats || []).filter(c => c.id !== chatId);
    this._saveChatsLocal();
    this.notifyListeners();
    if (window.fbSync && window.fbSync.db && window.fbSync.deleteDoc) {
      try {
        const { db, doc, deleteDoc } = window.fbSync;
        await deleteDoc(doc(db, "bon_prix_suiv_chats", chatId));
      } catch (e) {
        console.warn("Failed to delete chat:", e);
      }
    }
    return true;
  }

  computeSecurityToken(user) {
    if (!user) return "";
    const raw = `${user.id}:${user.role}:${user.status}:BPS_HIGH_SEC_2026`;
    let hash = 0;
    for (let i = 0; i < raw.length; i++) {
      hash = ((hash << 5) - hash) + raw.charCodeAt(i);
      hash |= 0;
    }
    return "SEC-" + Math.abs(hash).toString(16).toUpperCase();
  }

  addSecurityLog(event, actor, status = "success", details = "") {
    if (!this.state.securityLogs) this.state.securityLogs = [];
    const now = new Date().toISOString().replace("T", " ").slice(0, 16);
    this.state.securityLogs.unshift({
      id: "SEC-" + Math.floor(100 + Math.random() * 900),
      time: now,
      event,
      actor,
      status,
      details
    });
    if (this.state.securityLogs.length > 50) {
      this.state.securityLogs = this.state.securityLogs.slice(0, 50);
    }
  }

  getSecurityLogs() {
    return this.state.securityLogs || [];
  }

  loadCurrentUser() {
    try {
      const saved = localStorage.getItem(this.authKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        const userInState = this.getUserById(parsed.id);
        if (userInState) {
          return userInState;
        }
      }
    } catch (e) {
      console.error("Error reading auth user", e);
    }
    return null;
  }

  setCurrentUser(user) {
    this.currentUser = user;
    if (user) {
      const sessionObj = {
        ...user,
        sessionToken: this.computeSecurityToken(user),
        loginAt: new Date().toISOString()
      };
      localStorage.setItem(this.authKey, JSON.stringify(sessionObj));
    } else {
      localStorage.removeItem(this.authKey);
    }
    this.notifyListeners();
  }

  getCurrentUser() {
    if (this.currentUser) {
      const userInDb = this.getUserById(this.currentUser.id);
      if (userInDb) this.currentUser = userInDb;
    }
    return this.currentUser;
  }

  logout() {
    if (this.currentUser) {
      this.addSecurityLog("تسجيل خروج آمن", `${this.currentUser.name} (${this.currentUser.phone})`, "info", "إنهاء الجلسة المشفرة");
      this.saveState();
    }
    this.setCurrentUser(null);
  }

  subscribe(callback) {
    this.listeners.push(callback);
    return () => {
      this.listeners = this.listeners.filter(cb => cb !== callback);
    };
  }

  notifyListeners() {
    this.listeners.forEach(cb => cb(this.state));
  }

  resetDemo() {
    this.state = JSON.parse(JSON.stringify(DEFAULT_DATA));
    this.currentUser = null;
    localStorage.removeItem(this.authKey);
    this.saveState();
  }

  // --- Users & High-Security RBAC Logic ---
  getUsers() {
    if (!this.state.users) {
      this.state.users = JSON.parse(JSON.stringify(DEFAULT_DATA.users));
    }
    return this.state.users;
  }

  getUserById(id) {
    return this.getUsers().find(u => u.id === id);
  }

  getUserByPhone(phone) {
    if (!phone) return null;
    const clean = phone.trim().replace(/\s+/g, '');
    const users = this.getUsers();
    return users.find(u => u.phone === clean && u.status === "active") || users.find(u => u.phone === clean);
  }

  getUserByEmail(email) {
    if (!email) return null;
    const cleanEmail = email.trim().toLowerCase();
    const users = this.getUsers();
    return users.find(u => u.email && u.email.toLowerCase() === cleanEmail && u.status === "active") ||
           users.find(u => u.email && u.email.toLowerCase() === cleanEmail);
  }

  getUserByRole(role) {
    return this.getUsers().find(u => u.role === role);
  }

  getPendingUsers() {
    return this.getUsers().filter(u => u.status === "pending" || u.role === "pending");
  }

  // Register a new user (requires Store Owner approval before access!)
  registerUser({ name, phone, email = "", password, requestedRole = "rep", wilaya = "الجزائر العاصمة", note = "" }) {
    if (window.fbSync && window.fbSync.db && !this._cloudReady && this.cloudStatus === "connecting") {
      throw new Error("⏳ جاري تحميل بيانات السحابة، يرجى الانتظار ثانيتين ثم إعادة المحاولة.");
    }
    if (!name || !phone || !password) {
      throw new Error("يرجى ملء جميع الحقول المطلوبة (الاسم، الهاتف، وكلمة المرور)");
    }

    if (password.trim().length < 3) {
      throw new Error("درجة الأمان: يرجى اختيار كلمة مرور قوية (3 أحرف أو أرقام على الأقل)");
    }

    const cleanPhone = phone.trim().replace(/\s+/g, '');
    const existing = this.getUserByPhone(cleanPhone);
    if (existing) {
      throw new Error("رقم الهاتف هذا مسجل مسبقاً! يرجى تسجيل الدخول أو استخدام رقم آخر.");
    }

    const validRequestedRole = requestedRole === "driver" ? "driver" : "rep";
    const roleLabel = validRequestedRole === "driver" ? "عامل توصيل" : "مندوبة مبيعات";

    const id = "USR-" + Math.floor(100 + Math.random() * 900);
    const newUser = {
      id,
      name: name.trim(),
      phone: cleanPhone,
      email: email.trim().toLowerCase(),
      password: password.trim(),
      role: "pending", // Blocked until Store Owner approves!
      requestedRole: validRequestedRole,
      wilaya: (wilaya || "الجزائر العاصمة").trim(),
      status: "pending",
      securityLevel: "high",
      note: note.trim() || `طلب تسجيل جديد للعمل بصفة (${roleLabel}) في ${wilaya || 'الجزائر'}`,
      createdAt: new Date().toISOString()
    };

    this.state.users.unshift(newUser);
    this.addSecurityLog(
      `طلب تسجيل حساب جديد (${roleLabel})`,
      `${newUser.name} (${newUser.phone})`,
      "pending_approval",
      `تم إنشاء الطلب بدرجة أمان عالية وإحالته إلى صاحب المتجر للموافقة.`
    );
    this.saveState();
    return newUser;
  }

  // High-Security Login Authentication (Phone/Email + Password)
  loginUser(identifier, password) {
    const now = Date.now();
    if (this.lockoutUntil && now < this.lockoutUntil) {
      const remainingSec = Math.ceil((this.lockoutUntil - now) / 1000);
      throw new Error(`🔒 حماية الأمان العالي: تم قفل المحاولات مؤقتاً بسبب محاولات خاطئة متكررة. يرجى الانتظار ${remainingSec} ثانية.`);
    }

    const cleanId = identifier.trim();
    let user = null;

    if (cleanId.includes("@")) {
      user = this.getUserByEmail(cleanId);
    } else {
      user = this.getUserByPhone(cleanId.replace(/\s+/g, ''));
    }

    if (!user || user.password !== password.trim()) {
      this.failedAttempts = (this.failedAttempts || 0) + 1;
      if (this.failedAttempts >= 5) {
        this.lockoutUntil = Date.now() + 30000;
        this.addSecurityLog("حظر مؤقت (محاولات دخول فاشلة متكررة)", cleanId, "blocked", "تم تفعيل قفل الحماية الأمني لمدة 30 ثانية");
        this.saveState();
      }
      throw new Error("البريد الإلكتروني / رقم الهاتف أو كلمة المرور غير صحيحة!");
    }

    if (user.status === "suspended") {
      throw new Error("🔒 هذا الحساب مجمد مؤقتاً من طرف صاحب المتجر (المسير العام).");
    }

    this.failedAttempts = 0;
    this.lockoutUntil = 0;
    this.addSecurityLog(
      "تسجيل دخول ناجح",
      `${user.name} (${user.phone})`,
      "success",
      `الدور: ${user.role === 'admin' ? 'صاحب المتجر' : user.role === 'rep' ? 'مندوبة' : user.role === 'driver' ? 'عامل توصيل' : 'قيد انتظار الموافقة'}`
    );
    this.saveState();
    this.setCurrentUser(user);
    return user;
  }

  // Google Sign-In for Sales Reps (المندوبات), Admin (Owner), and Delivery Drivers
  loginWithGoogle({ email, name = "", phone = "", password = "", securityPin = "1234", wilaya = "الجزائر العاصمة", requestedRole = "rep", isOAuthVerified = false }) {
    if (window.fbSync && window.fbSync.db && !this._cloudReady && this.cloudStatus === "connecting") {
      throw new Error("⏳ جاري تحميل بيانات السحابة، يرجى الانتظار ثانيتين ثم إعادة المحاولة.");
    }
    const cleanEmail = (email || "").trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      throw new Error("يرجى إدخال بريد Google الإلكتروني الصحيح (مثال: name@gmail.com)");
    }

    const adminUser = this.getUserByRole("admin");
    if (
      adminUser &&
      ((adminUser.email && adminUser.email.toLowerCase() === cleanEmail) ||
        cleanEmail === "noureddinehadjhamed1992@gmail.com")
    ) {
      if (!isOAuthVerified && password.trim() !== adminUser.password) {
        throw new Error("كلمة مرور المدير لحساب Google غير صحيحة!");
      }
      adminUser.email = cleanEmail;
      adminUser.authProvider = "google";
      this.addSecurityLog("دخول المدير العام عبر Google", cleanEmail, "success", "صلاحيات المسير العام كاملة");
      this.saveState();
      this.setCurrentUser(adminUser);
      return adminUser;
    }

    const existingUser = this.getUserByEmail(cleanEmail) || (phone ? this.getUserByPhone(phone.trim().replace(/\s+/g, '')) : null);
    if (existingUser) {
      if (!isOAuthVerified && existingUser.password && password.trim() !== "" && existingUser.password !== password.trim()) {
        throw new Error("كلمة المرور غير صحيحة لحساب Google هذا!");
      }
      if (existingUser.status === "suspended") {
        throw new Error("🔒 هذا الحساب مجمد مؤقتاً من طرف صاحب المتجر.");
      }
      existingUser.email = cleanEmail;
      existingUser.authProvider = "google";
      this.addSecurityLog(
        `دخول عبر حساب Google (${existingUser.role === 'rep' ? 'مندوبة' : existingUser.role === 'driver' ? 'عامل توصيل' : 'قيد المراجعة'})`,
        `${existingUser.name} (${cleanEmail})`,
        "success",
        "تم التحقق من بريد Google وتفعيل الجلسة"
      );
      this.saveState();
      this.setCurrentUser(existingUser);
      return existingUser;
    }

    // New Sales Rep (or Driver) signing in with Google for the first time -> Create pending approval request for Store Owner
    const derivedName = name.trim() || cleanEmail.split("@")[0];
    const cleanPhone = phone.trim().replace(/\s+/g, '') || cleanEmail;
    const cleanPin = (securityPin && /^\d{4}$/.test(securityPin.trim())) ? securityPin.trim() : "1234";
    const id = "USR-" + Math.floor(100 + Math.random() * 900);
    const validRole = requestedRole === "driver" ? "driver" : "rep";
    const newPendingUser = {
      id,
      name: derivedName,
      email: cleanEmail,
      phone: cleanPhone,
      password: password.trim() || "123",
      securityPin: cleanPin,
      authProvider: "google",
      role: "pending",
      requestedRole: validRole,
      wilaya: (wilaya || "الجزائر العاصمة").trim(),
      status: "pending",
      securityLevel: "high",
      note: `طلب تسجيل ${validRole === 'rep' ? 'مندوبة مبيعات' : 'عامل توصيل'} عبر حساب Google (${cleanEmail}) بانتظار موافقة صاحب المتجر`,
      createdAt: new Date().toISOString()
    };

    this.state.users.unshift(newPendingUser);
    this.addSecurityLog(
      `طلب تسجيل ${validRole === 'rep' ? 'مندوبة' : 'عامل توصيل'} عبر Google`,
      `${derivedName} (${cleanEmail})`,
      "pending_approval",
      "تم إرسال طلب التسجيل بحساب Google إلى صاحب المتجر للموافقة"
    );
    this.saveState();
    this.setCurrentUser(newPendingUser);
    return newPendingUser;
  }

  updateAdminAccount({ name, email, phone, password, securityPin }) {
    const adminUser = this.getUserByRole("admin");
    if (!adminUser) return null;
    if (name) adminUser.name = name.trim();
    if (email) adminUser.email = email.trim().toLowerCase();
    if (phone) adminUser.phone = phone.trim();
    if (password) adminUser.password = password.trim();
    if (securityPin) adminUser.securityPin = securityPin.trim();
    this.addSecurityLog("تحديث بيانات أمان المدير العام", adminUser.name, "success", "تم تحديث بيانات الحساب المرجعي");
    this.saveState();
    if (this.currentUser && this.currentUser.id === adminUser.id) {
      this.setCurrentUser(adminUser);
    }
    return adminUser;
  }

  // Store Owner Approval & Role Classification
  approveUser(userId, assignedRole, details = {}) {
    const user = this.getUserById(userId);
    if (!user) throw new Error("المستخدم غير موجود!");

    const targetRole = assignedRole || user.requestedRole || "rep";

    if (targetRole === "rep") {
      let rep = this.state.reps.find(r => r.phone === user.phone || r.userId === user.id);
      if (!rep) {
        const repId = "REP-" + String(this.state.reps.length + 1).padStart(2, "0");
        rep = {
          id: repId,
          userId: user.id,
          name: user.name,
          phone: user.phone,
          wilaya: details.wilaya || user.wilaya || "الجزائر العاصمة",
          notes: details.notes || user.note || "تم قبول طلب التسجيل من صاحب المتجر",
          totalPaidProfits: 0
        };
        this.state.reps.push(rep);
      }
      user.role = "rep";
      user.requestedRole = "rep";
      user.status = "active";
      user.linkedId = rep.id;
      user.approvedAt = new Date().toISOString();
      this.addSecurityLog("قبول طلب تسجيل مندوبة", `${user.name} (${user.phone})`, "success", `تم تفعيل حساب المندوبة (${rep.id}) من طرف صاحب المتجر`);
    } else if (targetRole === "driver") {
      let driver = this.state.drivers.find(d => d.phone === user.phone || d.userId === user.id);
      if (!driver) {
        const driverId = "DRV-" + String(this.state.drivers.length + 1).padStart(2, "0");
        driver = {
          id: driverId,
          userId: user.id,
          name: user.name,
          phone: user.phone,
          vehicle: details.vehicle || "سيارة توصيل",
          activeOrdersCount: 0
        };
        this.state.drivers.push(driver);
      }
      user.role = "driver";
      user.requestedRole = "driver";
      user.status = "active";
      user.linkedId = driver.id;
      user.approvedAt = new Date().toISOString();
      this.addSecurityLog("قبول طلب تسجيل عامل توصيل", `${user.name} (${user.phone})`, "success", `تم تفعيل حساب عامل التوصيل (${driver.id}) من طرف صاحب المتجر`);
    }

    this.saveState();
    return user;
  }

  rejectUser(userId, reason = "تم رفض طلب التسجيل من قبل صاحب المتجر") {
    const user = this.getUserById(userId);
    if (!user) return false;
    user.status = "rejected";
    user.role = "rejected";
    user.rejectReason = reason;
    this.addSecurityLog("رفض طلب تسجيل", `${user.name} (${user.phone})`, "blocked", `السبب: ${reason}`);
    this.saveState();
    return true;
  }

  deleteUser(userId) {
    const user = this.getUserById(userId);
    if (user) {
      this.addSecurityLog("حذف حساب مستخدم", `${user.name} (${user.phone})`, "warning", "تم إزالة الحساب من النظام");
      this.state.reps = (this.state.reps || []).filter(r =>
        r.userId !== userId &&
        r.id !== user.linkedId &&
        (!user.phone || r.phone !== user.phone)
      );
      this.state.drivers = (this.state.drivers || []).filter(d =>
        d.userId !== userId &&
        d.id !== user.linkedId &&
        (!user.phone || d.phone !== user.phone)
      );
    }
    this.state.users = this.state.users.filter(u => u.id !== userId);
    this.saveState();
  }

  deleteRep(repId) {
    const rep = this.getRepById(repId);
    if (!rep) return false;
    this.state.reps = (this.state.reps || []).filter(r => r.id !== repId);
    this.state.users = (this.state.users || []).filter(u => {
      if (u.role === "admin") return true;
      if (u.id === rep.userId || u.linkedId === repId) return false;
      if (rep.phone && u.phone && u.phone === rep.phone) return false;
      return true;
    });
    this.addSecurityLog("حذف حساب مندوبة", `${rep.name} (${rep.phone})`, "warning", "تم حذف المندوبة وحساب دخولها نهائياً من النظام");
    this.saveState();
    return true;
  }

  // Change own password & PIN (for Sales Rep, Driver, or Admin)
  changeOwnPassword(userId, currentPassword, newPassword, newPin = "") {
    const user = this.getUserById(userId);
    if (!user) throw new Error("المستخدم غير موجود!");

    if (!currentPassword || user.password !== currentPassword.trim()) {
      throw new Error("كلمة المرور الحالية غير صحيحة!");
    }

    if (!newPassword || newPassword.trim().length < 3) {
      throw new Error("يجب أن تتكون كلمة المرور الجديدة من 3 أحرف أو أرقام على الأقل!");
    }

    if (newPin && newPin.trim() !== "") {
      if (!/^\d{4}$/.test(newPin.trim())) {
        throw new Error("رمز الأمان (PIN) يجب أن يتكون من 4 أرقام بالضبط!");
      }
      user.securityPin = newPin.trim();
    }

    user.password = newPassword.trim();
    this.addSecurityLog(
      "تغيير كلمة المرور الشخصية",
      `${user.name} (${user.phone})`,
      "success",
      `قام المستخدم بتحديث كلمة مروره${newPin ? ' ورمز PIN' : ''} بنجاح`
    );
    this.saveState();
    if (this.currentUser && this.currentUser.id === user.id) {
      this.setCurrentUser(user);
    }
    return user;
  }

  // Admin resets a user's password / PIN / Google email
  adminResetUserPassword(userId, newPassword, newPin = "", newEmail = "") {
    const user = this.getUserById(userId);
    if (!user) throw new Error("المستخدم غير موجود!");
    if (!newPassword || newPassword.trim().length < 3) {
      throw new Error("كلمة المرور الجديدة قصيرة جداً (3 أحرف على الأقل)!");
    }
    if (newPin && !/^\d{4}$/.test(newPin.trim())) {
      throw new Error("رمز PIN يجب أن يكون 4 أرقام!");
    }
    user.password = newPassword.trim();
    if (newPin) user.securityPin = newPin.trim();
    if (newEmail !== undefined && newEmail.trim() !== "") {
      user.email = newEmail.trim().toLowerCase();
      user.authProvider = "google";
    }
    this.addSecurityLog(
      "تحديث حساب / كلمة مرور من صاحب المتجر",
      `${user.name} (${user.email || user.phone})`,
      "info",
      "تم تحديث بيانات الدخول وحساب Google بواسطة المسير العام"
    );
    this.saveState();
    return user;
  }

  // --- Products & Inventory Logic (Linked to Orders & Delivery Confirmation) ---
  getProducts() {
    return this.state.products || [];
  }

  getProductById(id) {
    return this.getProducts().find(p => p.id === id);
  }

  // Calculate quantity currently in active orders (pending / out_for_delivery) not yet delivered/deducted
  // Supports both multi-product orders (o.items) and legacy single-product orders
  getReservedStock(productId) {
    return this.getOrders()
      .filter(o => (o.status === "out_for_delivery" || o.status === "pending") && !o.stockDeducted)
      .reduce((sum, o) => {
        if (Array.isArray(o.items) && o.items.length > 0) {
          const itemQty = o.items
            .filter(it => it.productId === productId)
            .reduce((s, it) => s + (parseInt(it.quantity) || 0), 0);
          return sum + itemQty;
        }
        return sum + (o.productId === productId ? (parseInt(o.quantity) || 0) : 0);
      }, 0);
  }

  // Calculate available stock for new bookings (Actual Stock - Reserved in active deliveries)
  getAvailableStock(productId) {
    const p = this.getProductById(productId);
    if (!p) return 0;
    if (p.unlimitedStock) return 999999;
    return Math.max(0, p.stock - this.getReservedStock(productId));
  }

  getStockMovements() {
    return this.state.stockMovements || [];
  }

  getStoreSettings() {
    if (!this.state.storeSettings) {
      this.state.storeSettings = {
        storeName: "Bon Prix Suiv",
        logoUrl: "",
        whatsappPhone: "0550000000",
        contactPhone: "0550000000",
        aboutText: "متجر إلكتروني متخصص في توفير أفضل المنتجات بجودة عالية وتوصيل سريع إلى كافة ولايات الوطن مع الدفع عند الاستلام.",
        facebookUrl: "",
        instagramUrl: "",
        tiktokUrl: "",
        discountPercent: 0,
        discountConditionMode: "always", // 'always' | 'qty_only' | 'amount_only' | 'both'
        discountMinQty: 0,
        discountMinAmount: 0,
        fbPixelId: "",
        tiktokPixelId: ""
      };
    }
    return this.state.storeSettings;
  }

  updateStoreSettings(updates) {
    const current = this.getStoreSettings();
    const rawDisc = updates.discountPercent !== undefined ? parseFloat(updates.discountPercent) : (parseFloat(current.discountPercent) || 0);
    const cleanDisc = isNaN(rawDisc) ? 0 : Math.min(95, Math.max(0, rawDisc));
    const validModes = ["always", "qty_only", "amount_only", "both"];
    const mode = validModes.includes(updates.discountConditionMode)
      ? updates.discountConditionMode
      : (current.discountConditionMode || "always");
    const minQty = updates.discountMinQty !== undefined ? Math.max(0, parseInt(updates.discountMinQty) || 0) : (parseInt(current.discountMinQty) || 0);
    const minAmount = updates.discountMinAmount !== undefined ? Math.max(0, parseFloat(updates.discountMinAmount) || 0) : (parseFloat(current.discountMinAmount) || 0);
    this.state.storeSettings = {
      ...current,
      storeName: (updates.storeName || current.storeName).trim(),
      logoUrl: updates.logoUrl !== undefined ? String(updates.logoUrl).trim() : (current.logoUrl || ""),
      whatsappPhone: (updates.whatsappPhone !== undefined ? updates.whatsappPhone : current.whatsappPhone).trim(),
      contactPhone: (updates.contactPhone !== undefined ? updates.contactPhone : (updates.whatsappPhone || current.contactPhone || current.whatsappPhone || "")).trim(),
      aboutText: updates.aboutText !== undefined ? String(updates.aboutText).trim() : (current.aboutText || ""),
      facebookUrl: updates.facebookUrl !== undefined ? String(updates.facebookUrl).trim() : (current.facebookUrl || ""),
      instagramUrl: updates.instagramUrl !== undefined ? String(updates.instagramUrl).trim() : (current.instagramUrl || ""),
      tiktokUrl: updates.tiktokUrl !== undefined ? String(updates.tiktokUrl).trim() : (current.tiktokUrl || ""),
      discountPercent: cleanDisc,
      discountConditionMode: mode,
      discountMinQty: minQty,
      discountMinAmount: minAmount,
      fbPixelId: (updates.fbPixelId !== undefined ? updates.fbPixelId : (current.fbPixelId || "")).trim(),
      tiktokPixelId: (updates.tiktokPixelId !== undefined ? updates.tiktokPixelId : (current.tiktokPixelId || "")).trim(),
      categoryMeta: updates.categoryMeta !== undefined ? updates.categoryMeta : (current.categoryMeta || {})
    };
    this.saveState();
    return this.state.storeSettings;
  }

  // --- Storefront Circular Categories Metadata (تعديل صورة وعنوان كل تصنيف في المتجر) ---
  getCategoryMeta() {
    const s = this.getStoreSettings();
    if (!s.categoryMeta || typeof s.categoryMeta !== "object") {
      s.categoryMeta = {};
    }
    return s.categoryMeta;
  }

  saveCategoryCustomization(oldCategoryName, { newTitle, image } = {}) {
    const oldKey = (oldCategoryName || "عام").trim() || "عام";
    const finalTitle = (newTitle !== undefined && String(newTitle).trim() !== "") ? String(newTitle).trim() : oldKey;
    const meta = { ...this.getCategoryMeta() };
    const existing = meta[oldKey] || {};
    const finalImage = image !== undefined ? String(image).trim() : (existing.image || "");

    // If category title changed, rename it across all products in inventory & sync them to cloud
    if (finalTitle !== oldKey) {
      delete meta[oldKey];
      const products = this.getProducts();
      products.forEach(p => {
        const curCat = (p.category || "عام").trim() || "عام";
        if (curCat === oldKey) {
          p.category = finalTitle;
          this.syncProductToCloud(p);
        }
      });
    }

    meta[finalTitle] = {
      title: finalTitle,
      image: finalImage
    };

    const settings = this.getStoreSettings();
    settings.categoryMeta = meta;
    this.saveState();
    return meta[finalTitle];
  }

  evaluateStoreDiscount(totalQty, totalRawAmount, overridePercent = undefined) {
    const s = this.getStoreSettings();
    const pct = overridePercent !== undefined
      ? Math.min(95, Math.max(0, parseFloat(overridePercent) || 0))
      : Math.min(95, Math.max(0, parseFloat(s.discountPercent) || 0));
    const mode = s.discountConditionMode || "always";
    const minQty = Math.max(0, parseInt(s.discountMinQty) || 0);
    const minAmount = Math.max(0, parseFloat(s.discountMinAmount) || 0);
    const qty = Math.max(0, parseInt(totalQty) || 0);
    const raw = Math.max(0, parseFloat(totalRawAmount) || 0);

    if (pct <= 0) {
      return { eligible: false, mode, minQty, minAmount, discountPercent: 0, discountAmount: 0, finalTotal: raw, missingQty: 0, missingAmount: 0 };
    }

    const qtyOk = minQty <= 0 || qty >= minQty;
    const amtOk = minAmount <= 0 || raw >= minAmount;
    let eligible = true;
    if (mode === "qty_only") eligible = qtyOk;
    else if (mode === "amount_only") eligible = amtOk;
    else if (mode === "both") eligible = qtyOk && amtOk;

    const discountAmount = eligible ? Math.round(raw * (pct / 100)) : 0;
    return {
      eligible,
      mode,
      minQty,
      minAmount,
      discountPercent: eligible ? pct : 0,
      configuredPercent: pct,
      discountAmount,
      finalTotal: Math.max(0, raw - discountAmount),
      missingQty: (mode === "qty_only" || mode === "both") ? Math.max(0, minQty - qty) : 0,
      missingAmount: (mode === "amount_only" || mode === "both") ? Math.max(0, minAmount - raw) : 0
    };
  }

  updateRepStoreSettings(repId, updates = {}) {
    const rep = this.getRepById(repId);
    if (!rep) return false;
    if (updates.storeMargin !== undefined) rep.storeMargin = Math.max(0, parseFloat(updates.storeMargin) || 0);
    if (updates.storeName !== undefined) rep.storeName = String(updates.storeName).trim();
    if (updates.storeLogo !== undefined) rep.storeLogo = String(updates.storeLogo).trim();
    if (updates.storeAbout !== undefined) rep.storeAbout = String(updates.storeAbout).trim();
    if (updates.storePhone !== undefined) rep.storePhone = String(updates.storePhone).trim();
    if (updates.facebookUrl !== undefined) rep.facebookUrl = String(updates.facebookUrl).trim();
    if (updates.instagramUrl !== undefined) rep.instagramUrl = String(updates.instagramUrl).trim();
    if (updates.tiktokUrl !== undefined) rep.tiktokUrl = String(updates.tiktokUrl).trim();
    this.saveState();
    return true;
  }

  updateRepStoreMargin(repId, margin, storeName = undefined) {
    return this.updateRepStoreSettings(repId, {
      storeMargin: margin,
      ...(storeName !== undefined ? { storeName } : {})
    });
  }

  addProduct(product) {
    const id = "PRD-" + Date.now().toString(36).toUpperCase().slice(-5) + Math.floor(10 + Math.random() * 90);
    const costPrice = parseFloat(product.costPrice) || 0;
    const basePrice = parseFloat(product.basePrice) || 0;
    const storePrice = (product.storePrice !== undefined && product.storePrice !== "")
      ? parseFloat(product.storePrice)
      : basePrice;
    const rawRepSuggested = (product.repSuggestedPrice !== undefined && product.repSuggestedPrice !== "")
      ? parseFloat(product.repSuggestedPrice)
      : basePrice;
    const repSuggestedPrice = (!isNaN(rawRepSuggested) && rawRepSuggested >= basePrice) ? rawRepSuggested : basePrice;
    const rawPrdDisc = parseFloat(product.discountPercent) || 0;
    const discountPercent = Math.min(95, Math.max(0, isNaN(rawPrdDisc) ? 0 : rawPrdDisc));
    const defaultImg = "https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=300&q=80";

    let images = Array.isArray(product.images)
      ? product.images.filter(img => typeof img === "string" && img.trim() !== "")
      : [];
    if (images.length === 0) {
      images = [product.image || defaultImg];
    }

    const newProduct = {
      id,
      name: product.name,
      category: product.category || "عام",
      costPrice,
      basePrice,
      repSuggestedPrice,
      storePrice,
      discountPercent,
      stock: parseInt(product.stock) || 0,
      unlimitedStock: Boolean(product.unlimitedStock),
      minStockAlert: parseInt(product.minStockAlert) || 5,
      image: images[0],
      images,
      description: product.description || "",
      createdAt: new Date().toISOString()
    };
    this.state.products.unshift(newProduct);
    this._saveLocalCache();
    this.notifyListeners();
    this.syncProductToCloud(newProduct);
    return newProduct;
  }

  updateProduct(id, updates) {
    const p = this.getProductById(id);
    if (!p) return false;

    let images = p.images && p.images.length > 0 ? p.images : (p.image ? [p.image] : []);
    if (Array.isArray(updates.images) && updates.images.length > 0) {
      images = updates.images.filter(img => typeof img === "string" && img.trim() !== "");
    } else if (updates.image && updates.image !== p.image) {
      images = [updates.image, ...images.filter(img => img !== updates.image)];
    }

    Object.assign(p, {
      name: updates.name ?? p.name,
      category: updates.category ?? p.category,
      costPrice: updates.costPrice !== undefined ? parseFloat(updates.costPrice) : p.costPrice,
      basePrice: updates.basePrice !== undefined ? parseFloat(updates.basePrice) : p.basePrice,
      repSuggestedPrice: (() => {
        const nextBase = updates.basePrice !== undefined ? parseFloat(updates.basePrice) : p.basePrice;
        if (updates.repSuggestedPrice !== undefined && updates.repSuggestedPrice !== "") {
          const v = parseFloat(updates.repSuggestedPrice);
          return (!isNaN(v) && v >= nextBase) ? v : nextBase;
        }
        return (p.repSuggestedPrice !== undefined && p.repSuggestedPrice >= nextBase) ? p.repSuggestedPrice : nextBase;
      })(),
      storePrice: updates.storePrice !== undefined && updates.storePrice !== "" ? parseFloat(updates.storePrice) : (p.storePrice ?? p.basePrice),
      discountPercent: updates.discountPercent !== undefined
        ? Math.min(95, Math.max(0, parseFloat(updates.discountPercent) || 0))
        : (parseFloat(p.discountPercent) || 0),
      stock: updates.stock !== undefined ? parseInt(updates.stock) : p.stock,
      unlimitedStock: updates.unlimitedStock !== undefined ? Boolean(updates.unlimitedStock) : Boolean(p.unlimitedStock),
      minStockAlert: updates.minStockAlert !== undefined ? parseInt(updates.minStockAlert) : p.minStockAlert,
      image: images[0] || updates.image || p.image,
      images,
      description: updates.description ?? p.description
    });
    this._saveLocalCache();
    this.notifyListeners();
    this.syncProductToCloud(p);
    return true;
  }

  adjustStock(productId, delta) {
    const p = this.getProductById(productId);
    if (!p) return false;
    const before = p.stock;
    p.stock = Math.max(0, p.stock + delta);
    if (!this.state.stockMovements) this.state.stockMovements = [];
    this.state.stockMovements.unshift({
      id: "MOV-" + Math.floor(1000 + Math.random() * 9000),
      date: new Date().toISOString().replace("T", " ").slice(0, 16),
      orderId: "-",
      orderSource: "owner",
      productId: p.id,
      productName: p.name,
      quantity: Math.abs(delta),
      stockBefore: before,
      stockAfter: p.stock,
      type: delta >= 0 ? "manual_add" : "manual_sub",
      actor: "صاحب المتجر (المسير العام)",
      note: `تعديل مخزون يدوي (${delta >= 0 ? '+' + delta : delta}) من صاحب المتجر`
    });
    this.syncProductToCloud(p);
    this.saveState();
    return true;
  }

  deleteProduct(id) {
    this.state.products = this.state.products.filter(p => p.id !== id);
    this._saveLocalCache();
    this.notifyListeners();
    this.deleteProductFromCloud(id);
  }

  setProductDiscount(id, discountPercent) {
    const p = this.getProductById(id);
    if (!p) return false;
    const clean = Math.min(95, Math.max(0, parseFloat(discountPercent) || 0));
    p.discountPercent = clean;
    this._saveLocalCache();
    this.notifyListeners();
    this.syncProductToCloud(p);
    return true;
  }

  // --- Delivery Rates Logic (Set by Store Owner: Home & Desk/Office) ---
  getDeliveryRates() {
    if (!this.state.deliveryRates) {
      this.state.deliveryRates = JSON.parse(JSON.stringify(DEFAULT_DATA.deliveryRates));
    }
    this.state.deliveryRates.forEach(r => {
      if (r.homeFee === undefined) r.homeFee = parseFloat(r.defaultFee) || 500;
      if (r.deskFee === undefined) r.deskFee = Math.max(150, r.homeFee - 200);
      if (r.defaultFee === undefined) r.defaultFee = r.homeFee;
      if (!Array.isArray(r.communeRates)) r.communeRates = [];
    });
    return this.state.deliveryRates;
  }

  getDeliveryFee(wilayaName, communeName = "", deliveryType = "home") {
    const rate = this.getDeliveryRateForWilaya(wilayaName);
    if (!rate) return 0;
    const cleanCommune = (communeName || "").trim().toLowerCase();
    if (cleanCommune && Array.isArray(rate.communeRates) && rate.communeRates.length > 0) {
      const cRate = rate.communeRates.find(c => c.name && c.name.trim().toLowerCase() === cleanCommune);
      if (cRate) {
        return deliveryType === "desk"
          ? (parseFloat(cRate.deskFee) || 0)
          : (parseFloat(cRate.homeFee) || 0);
      }
    }
    return deliveryType === "desk"
      ? (parseFloat(rate.deskFee) || 0)
      : (parseFloat(rate.homeFee ?? rate.defaultFee) || 0);
  }

  addOrUpdateCommuneRate(rateId, { name, homeFee, deskFee, oldName = "" }) {
    const rate = this.getDeliveryRates().find(r => r.id === rateId);
    if (!rate) throw new Error("الولاية غير موجودة!");
    const cleanName = (name || "").trim();
    if (!cleanName) throw new Error("يرجى إدخال اسم البلدية!");
    const hFee = parseFloat(homeFee);
    const dFee = parseFloat(deskFee);
    if (isNaN(hFee) || hFee < 0 || isNaN(dFee) || dFee < 0) {
      throw new Error("يرجى إدخال أسعار توصيل صالحة!");
    }
    if (!Array.isArray(rate.communeRates)) rate.communeRates = [];

    const lookupName = (oldName || cleanName).trim().toLowerCase();
    const existingIdx = rate.communeRates.findIndex(c => c.name && c.name.trim().toLowerCase() === lookupName);
    const entry = { name: cleanName, homeFee: hFee, deskFee: dFee };
    if (existingIdx >= 0) {
      rate.communeRates[existingIdx] = entry;
    } else {
      rate.communeRates.push(entry);
    }

    // Keep communes text string synced with added communes
    const currentList = (rate.communes || "").split(/[،,]/).map(s => s.trim()).filter(Boolean);
    if (oldName && oldName.trim() !== cleanName) {
      const oldIdx = currentList.findIndex(s => s.toLowerCase() === oldName.trim().toLowerCase());
      if (oldIdx >= 0) currentList[oldIdx] = cleanName;
    }
    if (!currentList.some(s => s.toLowerCase() === cleanName.toLowerCase())) {
      currentList.push(cleanName);
    }
    rate.communes = currentList.join("، ");
    this.saveState();
    return entry;
  }

  deleteCommuneRate(rateId, communeName) {
    const rate = this.getDeliveryRates().find(r => r.id === rateId);
    if (!rate || !Array.isArray(rate.communeRates)) return false;
    const target = (communeName || "").trim().toLowerCase();
    rate.communeRates = rate.communeRates.filter(c => !c.name || c.name.trim().toLowerCase() !== target);
    this.saveState();
    return true;
  }

  getDeliveryRateForWilaya(wilayaName) {
    if (!wilayaName) return null;
    return this.getDeliveryRates().find(r =>
      r.wilayaName.toLowerCase().includes(wilayaName.toLowerCase()) ||
      wilayaName.toLowerCase().includes(r.wilayaName.toLowerCase())
    );
  }

  addDeliveryRate(rate) {
    const id = "DEL-" + String(this.getDeliveryRates().length + 1).padStart(2, "0");
    const homeFee = parseFloat(rate.homeFee !== undefined ? rate.homeFee : rate.defaultFee) || 500;
    const deskFee = rate.deskFee !== undefined && rate.deskFee !== "" ? parseFloat(rate.deskFee) : Math.max(150, homeFee - 200);
    const newRate = {
      id,
      wilayaCode: rate.wilayaCode || "",
      wilayaName: rate.wilayaName,
      defaultFee: homeFee,
      homeFee,
      deskFee,
      communes: rate.communes || "كافة بلديات الولاية"
    };
    this.state.deliveryRates.push(newRate);
    this.saveState();
    return newRate;
  }

  updateDeliveryRate(id, updates) {
    const rate = this.getDeliveryRates().find(r => r.id === id);
    if (!rate) return false;
    const homeFee = updates.homeFee !== undefined
      ? parseFloat(updates.homeFee)
      : (updates.defaultFee !== undefined ? parseFloat(updates.defaultFee) : rate.homeFee);
    const deskFee = updates.deskFee !== undefined ? parseFloat(updates.deskFee) : rate.deskFee;
    Object.assign(rate, {
      wilayaCode: updates.wilayaCode ?? rate.wilayaCode,
      wilayaName: updates.wilayaName ?? rate.wilayaName,
      defaultFee: homeFee,
      homeFee,
      deskFee,
      communes: updates.communes ?? rate.communes
    });
    this.saveState();
    return true;
  }

  deleteDeliveryRate(id) {
    this.state.deliveryRates = this.state.deliveryRates.filter(r => r.id !== id);
    this.saveState();
    return true;
  }

  // --- Sales Reps Logic ---
  getReps() {
    return this.state.reps || [];
  }

  getRepById(id) {
    return this.getReps().find(r => r.id === id);
  }

  getRepByUserId(userId) {
    return this.getReps().find(r => r.userId === userId);
  }

  addRep(rep) {
    const id = "REP-" + String(this.state.reps.length + 1).padStart(2, "0");
    const newRep = {
      id,
      userId: rep.userId || null,
      name: rep.name,
      phone: rep.phone,
      wilaya: rep.wilaya || "",
      notes: rep.notes || "",
      totalPaidProfits: 0
    };
    this.state.reps.push(newRep);
    this.saveState();
    return newRep;
  }

  getRepFinancials(repId) {
    const orders = this.getOrders().filter(o => o.repId === repId);
    let pendingProfits = 0;
    let confirmedProfits = 0;
    let deliveredOrdersCount = 0;
    let activeOrdersCount = 0;

    orders.forEach(o => {
      if (o.status === "delivered") {
        confirmedProfits += (o.repProfit || 0);
        deliveredOrdersCount++;
      } else if (o.status === "pending" || o.status === "out_for_delivery") {
        pendingProfits += (o.repProfit || 0);
        activeOrdersCount++;
      }
    });

    const rep = this.getRepById(repId);
    const totalPaidProfits = rep ? (rep.totalPaidProfits || 0) : 0;
    const availableBalance = Math.max(0, confirmedProfits - totalPaidProfits);

    return {
      totalOrders: orders.length,
      deliveredOrdersCount,
      activeOrdersCount,
      pendingProfits,
      confirmedProfits,
      totalPaidProfits,
      availableBalance
    };
  }

  recordPayout(repId, amount, paymentMethod = "نقداً", note = "") {
    amount = parseFloat(amount) || 0;
    if (amount <= 0) return false;

    const rep = this.getRepById(repId);
    if (!rep) return false;

    rep.totalPaidProfits = (rep.totalPaidProfits || 0) + amount;

    const payout = {
      id: "PAY-" + (this.state.payouts.length + 1),
      date: new Date().toISOString().slice(0, 10),
      repId,
      amount,
      paymentMethod,
      note
    };

    if (!this.state.payouts) this.state.payouts = [];
    this.state.payouts.unshift(payout);
    this.saveState();
    return true;
  }

  // --- Orders Logic (Supports BOTH Sales Rep Orders & Store Owner Direct Orders) ---
  // IMPORTANT (Requirement 3): Stock quantity does NOT decrease on order creation;
  // it decreases IMMEDIATELY AFTER delivery confirmation by the Delivery Driver!
  getOrders() {
    return this.state.orders || [];
  }

  getOrderById(id) {
    return this.getOrders().find(o => o.id === id);
  }

  createOrder(data) {
    const isOwnerOrder = data.orderSource === "owner" || data.repId === "OWNER";

    // Build normalized items array (supports multi-product orders OR legacy single-product)
    const rawItems = Array.isArray(data.items) && data.items.length > 0
      ? data.items
      : [{ productId: data.productId, quantity: data.quantity, sellingPrice: data.sellingPrice }];

    if (rawItems.length === 0) {
      throw new Error("يرجى اختيار منتج واحد على الأقل!");
    }

    // Aggregate requested quantities per productId to validate stock accurately
    const qtyByProduct = {};
    const resolvedItems = [];

    for (const raw of rawItems) {
      const product = this.getProductById(raw.productId);
      if (!product) throw new Error("أحد المنتجات المختارة غير موجود!");

      const quantity = parseInt(raw.quantity) || 1;
      if (quantity < 1) throw new Error(`الكمية للمنتج (${product.name}) يجب أن تكون 1 على الأقل!`);

      qtyByProduct[product.id] = (qtyByProduct[product.id] || 0) + quantity;

      const sellingPrice = parseFloat(raw.sellingPrice) || product.basePrice;
      if (!isOwnerOrder && sellingPrice < product.basePrice) {
        throw new Error(`سعر البيع للمنتج "${product.name}" (${sellingPrice} دج) لا يمكن أن يكون أقل من السعر المرجعي (${product.basePrice} دج)!`);
      }

      resolvedItems.push({
        productId: product.id,
        productName: product.name,
        quantity,
        costPrice: product.costPrice || 0,
        basePrice: product.basePrice,
        sellingPrice
      });
    }

    // Check stock availability for each distinct product
    for (const [prodId, totalRequestedQty] of Object.entries(qtyByProduct)) {
      const product = this.getProductById(prodId);
      if (product.unlimitedStock) continue;
      const reserved = this.getReservedStock(prodId);
      const availableForBooking = Math.max(0, product.stock - reserved);

      if (product.stock < totalRequestedQty) {
        throw new Error(`الكمية المطلوبة من "${product.name}" (${totalRequestedQty}) تتجاوز المخزون الفعلي (${product.stock})!`);
      }
      if (availableForBooking < totalRequestedQty) {
        throw new Error(`الكمية المطلوبة من "${product.name}" (${totalRequestedQty}) غير متاحة للحجز! المتوفر: ${product.stock} (محجوز قيد التوصيل: ${reserved}).`);
      }
    }

    const standardDeliveryFee = parseFloat(data.standardDeliveryFee) || 0;
    const chargedDeliveryFee = data.chargedDeliveryFee !== undefined && data.chargedDeliveryFee !== ""
      ? parseFloat(data.chargedDeliveryFee)
      : standardDeliveryFee;

    if (chargedDeliveryFee < 0) {
      throw new Error("سعر التوصيل لا يمكن أن يكون سالباً!");
    }

    if (!isOwnerOrder && chargedDeliveryFee > standardDeliveryFee) {
      throw new Error(`سعر التوصيل الرسمي يحدده صاحب المتجر (${standardDeliveryFee} دج). يمكنكِ الإبقاء عليه أو تخفيضه للزبون مع خصم الفارق من ربحكِ.`);
    }

    const deliverySubsidy = Math.max(0, standardDeliveryFee - chargedDeliveryFee);
    const totalQuantity = resolvedItems.reduce((s, it) => s + it.quantity, 0);
    const totalCost = resolvedItems.reduce((s, it) => s + (it.costPrice * it.quantity), 0);
    const totalBase = resolvedItems.reduce((s, it) => s + (it.basePrice * it.quantity), 0);
    const totalProductSellingRaw = resolvedItems.reduce((s, it) => s + (it.sellingPrice * it.quantity), 0);
    const discountPercent = isOwnerOrder ? Math.min(95, Math.max(0, parseFloat(data.discountPercent) || 0)) : 0;
    const discountAmount = discountPercent > 0 ? Math.round(totalProductSellingRaw * (discountPercent / 100)) : 0;
    const totalProductSelling = Math.max(0, totalProductSellingRaw - discountAmount);
    const grossRepProfit = isOwnerOrder ? 0 : (totalProductSelling - totalBase);

    if (!isOwnerOrder && deliverySubsidy > grossRepProfit) {
      throw new Error(`فارق تخفيض سعر التوصيل (${deliverySubsidy} دج) يتجاوز إجمالي ربحكِ المضاف فوق السعر المرجعي (${grossRepProfit} دج)! يرجى زيادة سعر البيع أو تقليل تخفيض التوصيل.`);
    }

    const repProfit = isOwnerOrder ? 0 : (grossRepProfit - deliverySubsidy);
    const totalCustomerAmount = totalProductSelling + chargedDeliveryFee;
    const ownerProfit = isOwnerOrder
      ? ((totalProductSelling - totalCost) - deliverySubsidy)
      : (totalBase - totalCost);

    const rep = isOwnerOrder ? null : this.getRepById(data.repId);

    const now = new Date();
    const dateStr = now.toISOString().replace("T", " ").slice(0, 16);
    const orderId = "ORD-" + now.getFullYear() + "-" + Math.floor(1000 + Math.random() * 9000);

    const summaryProductName = resolvedItems.length === 1
      ? resolvedItems[0].productName
      : resolvedItems.map(it => `${it.productName} (x${it.quantity})`).join(" + ");

    const defaultDriverId = (this.state.drivers && this.state.drivers.length > 0) ? this.state.drivers[0].id : "";

    const newOrder = {
      id: orderId,
      date: dateStr,
      orderSource: isOwnerOrder ? "owner" : "rep",
      repId: isOwnerOrder ? "OWNER" : data.repId,
      repName: isOwnerOrder ? "صاحب المتجر (طلب مباشر)" : (rep ? rep.name : (data.repName || "مندوبة")),
      customerName: data.customerName,
      customerPhone: data.customerPhone,
      wilaya: data.wilaya || "",
      commune: data.commune || "",
      address: data.address,
      items: resolvedItems,
      productId: resolvedItems[0].productId,
      productName: summaryProductName,
      quantity: totalQuantity,
      costPrice: resolvedItems.length === 1 ? resolvedItems[0].costPrice : Math.round(totalCost / totalQuantity),
      basePrice: resolvedItems.length === 1 ? resolvedItems[0].basePrice : Math.round(totalBase / totalQuantity),
      sellingPrice: resolvedItems.length === 1 ? resolvedItems[0].sellingPrice : Math.round(totalProductSelling / totalQuantity),
      totalCost,
      totalBase,
      totalProductSelling,
      discountPercent,
      discountAmount,
      deliveryType: data.deliveryType === "desk" ? "desk" : "home", // 'home' لباب المنزل أو 'desk' للمكتب
      standardDeliveryFee,
      chargedDeliveryFee,
      deliverySubsidy,
      totalCustomerAmount,
      grossRepProfit,
      repProfit,
      ownerProfit,
      status: "out_for_delivery",
      stockDeducted: false, // Deducted immediately upon delivery confirmation by driver
      driverId: data.driverId || defaultDriverId,
      driverNotes: data.customerNotes ? `ملاحظة الزبون: ${data.customerNotes}` : "",
      driverInquiryOpen: false,
      createdAt: now.toISOString()
    };

    this.state.orders.unshift(newOrder);
    this.saveState();
    return newOrder;
  }

  // Update an existing order (edit/add/remove items, prices, delivery type/fee, customer details)
  updateOrder(orderId, data) {
    const order = this.getOrderById(orderId);
    if (!order) throw new Error("الطلبية غير موجودة!");

    const isOwnerOrder = order.orderSource === "owner" || order.repId === "OWNER";
    const rawItems = Array.isArray(data.items) && data.items.length > 0
      ? data.items
      : (Array.isArray(order.items) && order.items.length > 0 ? order.items : [{ productId: order.productId, quantity: order.quantity, sellingPrice: order.sellingPrice }]);

    if (rawItems.length === 0) {
      throw new Error("يجب أن تحتوي الطلبية على منتج واحد على الأقل!");
    }

    // Track previous quantities of this order for stock validation
    const prevItems = (Array.isArray(order.items) && order.items.length > 0)
      ? order.items
      : [{ productId: order.productId, quantity: order.quantity || 1 }];
    const prevQtyByProduct = {};
    prevItems.forEach(it => {
      prevQtyByProduct[it.productId] = (prevQtyByProduct[it.productId] || 0) + (parseInt(it.quantity) || 0);
    });

    const newQtyByProduct = {};
    const resolvedItems = [];
    for (const raw of rawItems) {
      const product = this.getProductById(raw.productId);
      if (!product) throw new Error("أحد المنتجات المختارة غير موجود!");
      const quantity = parseInt(raw.quantity) || 1;
      if (quantity < 1) throw new Error(`الكمية للمنتج "${product.name}" يجب أن تكون 1 على الأقل!`);
      newQtyByProduct[product.id] = (newQtyByProduct[product.id] || 0) + quantity;

      const sellingPrice = parseFloat(raw.sellingPrice) || product.basePrice;
      if (!isOwnerOrder && sellingPrice < product.basePrice) {
        throw new Error(`سعر البيع للمنتج "${product.name}" (${sellingPrice} دج) أقل من السعر المرجعي (${product.basePrice} دج)!`);
      }

      resolvedItems.push({
        productId: product.id,
        productName: product.name,
        quantity,
        costPrice: product.costPrice || 0,
        basePrice: product.basePrice,
        sellingPrice
      });
    }

    // Validate stock availability (excluding this order's own previous reservation/deduction)
    for (const [prodId, reqQty] of Object.entries(newQtyByProduct)) {
      const product = this.getProductById(prodId);
      if (product.unlimitedStock) continue;
      const ownPrev = prevQtyByProduct[prodId] || 0;
      const effectiveStock = order.stockDeducted ? (product.stock + ownPrev) : product.stock;
      const otherReserved = Math.max(0, this.getReservedStock(prodId) - (!order.stockDeducted ? ownPrev : 0));
      const available = Math.max(0, effectiveStock - otherReserved);
      if (reqQty > available) {
        throw new Error(`الكمية المطلوبة من "${product.name}" (${reqQty}) تتجاوز المتاح (${available})!`);
      }
    }

    const standardDeliveryFee = parseFloat(data.standardDeliveryFee !== undefined ? data.standardDeliveryFee : order.standardDeliveryFee) || 0;
    const chargedDeliveryFee = data.chargedDeliveryFee !== undefined && data.chargedDeliveryFee !== ""
      ? parseFloat(data.chargedDeliveryFee)
      : standardDeliveryFee;

    if (chargedDeliveryFee < 0) throw new Error("سعر التوصيل لا يمكن أن يكون سالباً!");
    if (!isOwnerOrder && chargedDeliveryFee > standardDeliveryFee) {
      throw new Error(`سعر التوصيل الرسمي (${standardDeliveryFee} دج). يمكنكِ تخفيضه فقط بشرط خصم الفارق من ربحكِ.`);
    }

    const deliverySubsidy = Math.max(0, standardDeliveryFee - chargedDeliveryFee);
    const totalQuantity = resolvedItems.reduce((s, it) => s + it.quantity, 0);
    const totalCost = resolvedItems.reduce((s, it) => s + (it.costPrice * it.quantity), 0);
    const totalBase = resolvedItems.reduce((s, it) => s + (it.basePrice * it.quantity), 0);
    const totalProductSellingRaw = resolvedItems.reduce((s, it) => s + (it.sellingPrice * it.quantity), 0);
    const rawUpdDisc = data.discountPercent !== undefined ? parseFloat(data.discountPercent) : (parseFloat(order.discountPercent) || 0);
    const discountPercent = isOwnerOrder ? Math.min(95, Math.max(0, isNaN(rawUpdDisc) ? 0 : rawUpdDisc)) : 0;
    const discountAmount = discountPercent > 0 ? Math.round(totalProductSellingRaw * (discountPercent / 100)) : 0;
    const totalProductSelling = Math.max(0, totalProductSellingRaw - discountAmount);
    const grossRepProfit = isOwnerOrder ? 0 : (totalProductSelling - totalBase);

    if (!isOwnerOrder && deliverySubsidy > grossRepProfit) {
      throw new Error(`فارق تخفيض التوصيل (${deliverySubsidy} دج) يتجاوز إجمالي ربح المندوبة (${grossRepProfit} دج)!`);
    }

    // If stock was already deducted, adjust difference in actual inventory
    if (order.stockDeducted) {
      prevItems.forEach(it => {
        const p = this.getProductById(it.productId);
        if (p && !p.unlimitedStock) {
          p.stock += (parseInt(it.quantity) || 0);
          this.syncProductToCloud(p);
        }
      });
      resolvedItems.forEach(it => {
        const p = this.getProductById(it.productId);
        if (p && !p.unlimitedStock) {
          p.stock = Math.max(0, p.stock - it.quantity);
          this.syncProductToCloud(p);
        }
      });
    }

    const repProfit = isOwnerOrder ? 0 : (grossRepProfit - deliverySubsidy);
    const totalCustomerAmount = totalProductSelling + chargedDeliveryFee;
    const ownerProfit = isOwnerOrder
      ? ((totalProductSelling - totalCost) - deliverySubsidy)
      : (totalBase - totalCost);

    const summaryProductName = resolvedItems.length === 1
      ? resolvedItems[0].productName
      : resolvedItems.map(it => `${it.productName} (x${it.quantity})`).join(" + ");

    Object.assign(order, {
      customerName: data.customerName ?? order.customerName,
      customerPhone: data.customerPhone ?? order.customerPhone,
      wilaya: data.wilaya ?? order.wilaya,
      commune: data.commune ?? order.commune,
      address: data.address ?? order.address,
      deliveryType: data.deliveryType === "desk" ? "desk" : (data.deliveryType === "home" ? "home" : (order.deliveryType || "home")),
      items: resolvedItems,
      productId: resolvedItems[0].productId,
      productName: summaryProductName,
      quantity: totalQuantity,
      costPrice: resolvedItems.length === 1 ? resolvedItems[0].costPrice : Math.round(totalCost / totalQuantity),
      basePrice: resolvedItems.length === 1 ? resolvedItems[0].basePrice : Math.round(totalBase / totalQuantity),
      sellingPrice: resolvedItems.length === 1 ? resolvedItems[0].sellingPrice : Math.round(totalProductSelling / totalQuantity),
      totalCost,
      totalBase,
      totalProductSelling,
      standardDeliveryFee,
      chargedDeliveryFee,
      deliverySubsidy,
      totalCustomerAmount,
      grossRepProfit,
      repProfit,
      ownerProfit,
      driverNotes: data.driverNotes !== undefined ? data.driverNotes : order.driverNotes
    });

    this.addSecurityLog(
      `تعديل الطلبية #${order.id}`,
      data.actor || "صاحب المتجر / المندوبة",
      "info",
      `تم تحديث تفاصيل الطلبية (${resolvedItems.length} منتج | التحصيل: ${totalCustomerAmount} دج)`
    );
    this.saveState();
    return order;
  }

  // Delete an order permanently (and restore stock if it had already been deducted)
  deleteOrder(orderId, actor = "صاحب المتجر") {
    const order = this.getOrderById(orderId);
    if (!order) return false;

    if (order.stockDeducted) {
      const orderItems = (Array.isArray(order.items) && order.items.length > 0)
        ? order.items
        : [{ productId: order.productId, productName: order.productName, quantity: order.quantity || 1 }];

      if (!this.state.stockMovements) this.state.stockMovements = [];
      orderItems.forEach(it => {
        const product = this.getProductById(it.productId);
        if (!product) return;
        const before = product.stock;
        const qty = parseInt(it.quantity) || 1;
        if (!product.unlimitedStock) {
          product.stock += qty;
          this.syncProductToCloud(product);
        }
        this.state.stockMovements.unshift({
          id: "MOV-" + Math.floor(1000 + Math.random() * 9000),
          date: new Date().toISOString().replace("T", " ").slice(0, 16),
          orderId: order.id,
          orderSource: order.orderSource || "rep",
          productId: product.id,
          productName: product.name,
          quantity: qty,
          stockBefore: before,
          stockAfter: product.stock,
          type: "order_returned",
          actor,
          note: `إرجاع الكمية (+${qty}) للمخزون بعد حذف الطلبية #${order.id}`
        });
      });
    }

    this.state.orders = this.state.orders.filter(o => o.id !== orderId);
    this.addSecurityLog("حذف طلبية", actor, "warning", `تم حذف الطلبية #${orderId} (${order.customerName})`);
    this.saveState();
    return true;
  }

  // Requirement 3: Stock decreases IMMEDIATELY AFTER delivery confirmation by the Delivery Driver (for ALL items in the order)
  markOrderDelivered(orderId, note = "", confirmedBy = "عامل التوصيل") {
    const order = this.getOrderById(orderId);
    if (!order) return false;
    if (order.status === "delivered" && order.stockDeducted) return true;

    const orderItems = (Array.isArray(order.items) && order.items.length > 0)
      ? order.items
      : [{ productId: order.productId, productName: order.productName, quantity: order.quantity || 1 }];

    let firstBefore = 0;
    let firstAfter = 0;
    const deductedDetails = [];

    if (!order.stockDeducted) {
      if (!this.state.stockMovements) this.state.stockMovements = [];
      orderItems.forEach((it, idx) => {
        const product = this.getProductById(it.productId);
        if (!product) return;
        const stockBefore = product.stock;
        const qty = parseInt(it.quantity) || 1;
        if (!product.unlimitedStock) {
          product.stock = Math.max(0, product.stock - qty);
          this.syncProductToCloud(product);
        }
        const stockAfter = product.stock;
        if (idx === 0) {
          firstBefore = stockBefore;
          firstAfter = stockAfter;
        }
        deductedDetails.push(`${product.name}: -${qty} (${stockBefore} ← ${stockAfter})`);

        this.state.stockMovements.unshift({
          id: "MOV-" + Math.floor(1000 + Math.random() * 9000),
          date: new Date().toISOString().replace("T", " ").slice(0, 16),
          orderId: order.id,
          orderSource: order.orderSource || (order.repId === "OWNER" ? "owner" : "rep"),
          productId: product.id,
          productName: product.name,
          quantity: qty,
          stockBefore,
          stockAfter,
          type: "delivery_confirmed",
          actor: confirmedBy,
          note: `خصم فوري من المخزون (-${qty}) مباشرة بعد تأكيد تسليم الطلبية #${order.id}`
        });
      });

      order.stockDeducted = true;
      order.stockDeductedAt = new Date().toISOString();
    }

    order.status = "delivered";
    order.deliveredAt = new Date().toISOString();
    order.driverInquiryOpen = false;
    if (note) {
      order.driverNotes = (order.driverNotes ? order.driverNotes + " | " : "") + `[تم التسليم وخصم المخزون]: ${note}`;
    } else {
      order.driverNotes = (order.driverNotes ? order.driverNotes + " | " : "") + `[تم تأكيد التسليم وخصم ${order.quantity} قطعة من المخزون]`;
    }

    this.addSecurityLog(
      `تأكيد تسليم الطلبية #${order.id} وخصم المخزون`,
      confirmedBy,
      "success",
      deductedDetails.join(" | ") || `تم خصم (${order.quantity}) قطعة من المخزون`
    );

    this.saveState();
    return {
      order,
      stockBefore: firstBefore,
      stockAfter: firstAfter,
      deductedDetails
    };
  }

  addDriverInquiry(orderId, noteText, isUrgent = true) {
    const order = this.getOrderById(orderId);
    if (!order) return false;

    const timeStr = new Date().toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" });
    const formattedNote = `[${timeStr}] ⚠️ ${noteText}`;
    order.driverNotes = order.driverNotes ? `${formattedNote}\n${order.driverNotes}` : formattedNote;
    order.driverInquiryOpen = isUrgent;
    this.saveState();
    return true;
  }

  resolveInquiry(orderId, resolutionNote = "") {
    const order = this.getOrderById(orderId);
    if (!order) return false;
    order.driverInquiryOpen = false;
    if (resolutionNote) {
      order.driverNotes = `[تم التوضيح]: ${resolutionNote}\n` + (order.driverNotes || "");
    }
    this.saveState();
    return true;
  }

  markOrderReturned(orderId, reason = "") {
    const order = this.getOrderById(orderId);
    if (!order) return false;

    // Only restore stock if it had previously been deducted upon delivery
    if (order.status !== "returned" && order.stockDeducted) {
      const orderItems = (Array.isArray(order.items) && order.items.length > 0)
        ? order.items
        : [{ productId: order.productId, productName: order.productName, quantity: order.quantity || 1 }];

      if (!this.state.stockMovements) this.state.stockMovements = [];
      orderItems.forEach(it => {
        const product = this.getProductById(it.productId);
        if (!product) return;
        const before = product.stock;
        const qty = parseInt(it.quantity) || 1;
        if (!product.unlimitedStock) {
          product.stock += qty;
          this.syncProductToCloud(product);
        }
        this.state.stockMovements.unshift({
          id: "MOV-" + Math.floor(1000 + Math.random() * 9000),
          date: new Date().toISOString().replace("T", " ").slice(0, 16),
          orderId: order.id,
          orderSource: order.orderSource || "rep",
          productId: product.id,
          productName: product.name,
          quantity: qty,
          stockBefore: before,
          stockAfter: product.stock,
          type: "order_returned",
          actor: "عامل التوصيل / الإدارة",
          note: `إرجاع الكمية (+${qty}) للمخزون بعد إلغاء/إرجاع الطلبية #${order.id}`
        });
      });
      order.stockDeducted = false;
    }

    order.status = "returned";
    order.driverInquiryOpen = false;
    order.returnedAt = new Date().toISOString();
    order.driverNotes = (order.driverNotes ? order.driverNotes + " | " : "") + `[مرتجع/ملغى]: ${reason || "رفض الاستلام"}`;

    this.saveState();
    return true;
  }

  getDriverFinancials(driverId = "DRV-01") {
    const orders = this.getOrders().filter(o => !driverId || o.driverId === driverId || !o.driverId);

    let deliveredCount = 0;
    let activeDeliveryCount = 0;
    let earnedDeliveryFees = 0;
    let pendingDeliveryFees = 0;
    let totalCashCollected = 0;

    orders.forEach(o => {
      const stdFee = parseFloat(o.standardDeliveryFee) || 0;
      const totalCollected = o.totalCustomerAmount || ((o.sellingPrice * o.quantity) + (o.chargedDeliveryFee || 0));

      if (o.status === "delivered") {
        deliveredCount++;
        earnedDeliveryFees += stdFee;
        totalCashCollected += totalCollected;
      } else if (o.status === "out_for_delivery") {
        activeDeliveryCount++;
        pendingDeliveryFees += stdFee;
      }
    });

    const netCashDueToStore = Math.max(0, totalCashCollected - earnedDeliveryFees);

    return {
      deliveredCount,
      activeDeliveryCount,
      totalOrders: orders.length,
      earnedDeliveryFees,
      pendingDeliveryFees,
      totalExpectedDeliveryFees: earnedDeliveryFees + pendingDeliveryFees,
      totalCashCollected,
      netCashDueToStore,
      orders
    };
  }

  getDashboardStats() {
    const orders = this.getOrders();
    const products = this.getProducts();

    let totalCollectedRevenue = 0;
    let totalBaseSales = 0;
    let totalDeliveredCost = 0;
    let totalDeliveredOwnerProfit = 0;
    let totalDeliveredRepProfits = 0;
    let totalPendingRepProfits = 0;
    let totalStandardDeliveryFees = 0;

    let deliveredCount = 0;
    let activeDeliveryCount = 0;
    let pendingCount = 0;
    let returnedCount = 0;
    let inquiriesCount = 0;
    let ownerOrdersCount = 0;
    let repOrdersCount = 0;

    orders.forEach(o => {
      if (o.orderSource === "owner" || o.repId === "OWNER") {
        ownerOrdersCount++;
      } else {
        repOrdersCount++;
      }

      const orderTotal = (o.totalCustomerAmount !== undefined)
        ? o.totalCustomerAmount
        : ((o.sellingPrice || 0) * (o.quantity || 1));

      const orderBaseTotal = o.totalBase !== undefined ? o.totalBase : ((o.basePrice || 0) * (o.quantity || 1));
      const orderCostTotal = o.totalCost !== undefined ? o.totalCost : ((o.costPrice || 0) * (o.quantity || 1));
      const orderOwnerProfit = orderBaseTotal - orderCostTotal;

      if (o.status === "delivered") {
        deliveredCount++;
        totalCollectedRevenue += orderTotal;
        totalBaseSales += orderBaseTotal;
        totalDeliveredCost += orderCostTotal;
        totalDeliveredOwnerProfit += (o.ownerProfit !== undefined ? o.ownerProfit : orderOwnerProfit);
        totalDeliveredRepProfits += (o.repProfit || 0);
        totalStandardDeliveryFees += (o.standardDeliveryFee || 0);
      } else if (o.status === "out_for_delivery") {
        activeDeliveryCount++;
        totalPendingRepProfits += (o.repProfit || 0);
      } else if (o.status === "pending") {
        pendingCount++;
        totalPendingRepProfits += (o.repProfit || 0);
      } else if (o.status === "returned") {
        returnedCount++;
      }

      if (o.driverInquiryOpen) {
        inquiriesCount++;
      }
    });

    const lowStockCount = products.filter(p => !p.unlimitedStock && p.stock <= (p.minStockAlert || 5) && p.stock > 0).length;
    const outOfStockCount = products.filter(p => !p.unlimitedStock && p.stock === 0).length;
    const pendingUsersCount = this.getPendingUsers().length;

    const totalPaidPayouts = (this.state.payouts || []).reduce((sum, p) => sum + (p.amount || 0), 0);
    const totalRemainingPayableReps = Math.max(0, totalDeliveredRepProfits - totalPaidPayouts);

    const ownerProfitMarginPct = totalDeliveredCost > 0
      ? Math.round((totalDeliveredOwnerProfit / totalDeliveredCost) * 100)
      : 0;

    return {
      totalCollectedRevenue,
      totalBaseSales,
      totalDeliveredCost,
      totalDeliveredOwnerProfit,
      ownerProfitMarginPct,
      totalDeliveredRepProfits,
      totalPendingRepProfits,
      totalStandardDeliveryFees,
      totalPaidPayouts,
      totalRemainingPayableReps,
      deliveredCount,
      activeDeliveryCount,
      pendingCount,
      returnedCount,
      inquiriesCount,
      pendingUsersCount,
      lowStockCount,
      outOfStockCount,
      totalOrders: orders.length,
      ownerOrdersCount,
      repOrdersCount,
      totalProducts: products.length
    };
  }
}

// Global store instance
window.store = new Store();
