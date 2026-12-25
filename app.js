/**
 * PocketVault — App Logic (Firebase v10+ Modular SDK + Local Offline Engine)
 *
 * Firestore schema (strictly scoped to authenticated user UID):
 *   users/{uid}/expenses/{expenseId}
 *   users/{uid}/wishlist/{itemId}
 *   users/{uid}/settings/general          -> { defaultAllowance, updatedAt }
 *   users/{uid}/settings/month_YYYY-MM    -> { allowance, updatedAt }
 *   users/{uid}/settings/archive_YYYY-MM  -> { monthKey, allowance, spent, balance, categoryTotals, entryCount, archivedAt }
 */

import {
  getActiveFirebaseConfig,
  isValidFirebaseConfig,
  saveFirebaseConfigOverride,
  clearFirebaseConfigOverride
} from "./firebase-config.js";

const FIREBASE_VERSION = "10.14.1";
const FIREBASE_CDN = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;

const LOCAL_DATA_KEY = "pocketvault_local_data_v1";
const MODE_PREF_KEY = "pocketvault_mode_pref_v1"; // "local" | "cloud"

const CATEGORIES = [
  { id: "Study", color: "#38bdf8", bg: "rgba(56,189,248,0.14)", icon: "📚" },
  { id: "Essentials", color: "#34d399", bg: "rgba(52,211,153,0.14)", icon: "🧴" },
  { id: "Food", color: "#fb923c", bg: "rgba(251,146,60,0.14)", icon: "🍱" },
  { id: "Fashion", color: "#f472b6", bg: "rgba(244,114,182,0.14)", icon: "👕" },
  { id: "Travel", color: "#facc15", bg: "rgba(250,204,21,0.14)", icon: "🚌" },
  { id: "Other", color: "#a1a1aa", bg: "rgba(161,161,170,0.14)", icon: "📦" }
];

const PLATFORMS = ["Amazon", "Flipkart", "Myntra", "Meesho", "Offline", "Other"];
const PRIORITIES = ["Urgent", "Next Month", "Someday"];

const FIRESTORE_RULES_TEXT = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isOwner(uid) {
      return request.auth != null && request.auth.uid == uid;
    }

    match /users/{uid}/expenses/{expenseId} {
      allow read, delete: if isOwner(uid);
      allow create, update: if isOwner(uid)
        && request.resource.data.amount is number
        && request.resource.data.amount > 0
        && request.resource.data.category is string
        && request.resource.data.date is string;
    }

    match /users/{uid}/wishlist/{itemId} {
      allow read, delete: if isOwner(uid);
      allow create, update: if isOwner(uid)
        && request.resource.data.name is string
        && request.resource.data.price is number
        && request.resource.data.price >= 0;
    }

    match /users/{uid}/settings/{settingId} {
      allow read, write: if isOwner(uid);
    }

    // Deny access to every other path
    match /{document=**} {
      allow read, write: if false;
    }
  }
}`;

/* ==========================================================================
   Runtime State
   ========================================================================== */

const state = {
  mode: "auth", // "auth" | "local" | "cloud"
  activeTab: "expenses",
  selectedMonth: currentMonthKey(),
  expenseFilterCat: "All",
  wishlistFilterPriority: "All",
  showBoughtArchive: false,
  authMode: "signin", // "signin" | "signup"
  allowanceModalMode: "set", // "set" | "topup"

  // Data
  expenses: [],
  wishlist: [],
  settings: {
    defaultAllowance: 0,
    months: {}, // { "2026-12": { allowance: 4000 } }
    archives: {} // { "2026-11": { ... } }
  },

  // Selected pills inside modals
  formExpenseCategory: "Food",
  formWishPlatform: "Amazon",
  formWishPriority: "Next Month",
  formWishCategory: "Fashion",

  // Sync status
  online: navigator.onLine,
  pendingWrites: false,
  fromCache: false,

  // Firebase handles
  fb: null,
  fbConfigSource: "none",
  user: null,
  unsubscribers: [],

  // PWA install prompt
  deferredInstallPrompt: null
};

const inrFormatter0 = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0
});
const inrFormatter2 = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

/* ==========================================================================
   Helpers (Dates, Currency, Security, IDs)
   ========================================================================== */

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpUrl(raw) {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") return u.href;
    return "";
  } catch {
    return "";
  }
}

function formatINR(num) {
  const n = Number(num) || 0;
  if (Math.abs(n - Math.round(n)) < 0.005) {
    return inrFormatter0.format(Math.round(n));
  }
  return inrFormatter2.format(n);
}

function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function currentMonthKey() {
  return todayStr().slice(0, 7);
}

function monthKeyFromDate(dateStr) {
  if (typeof dateStr === "string" && /^\d{4}-\d{2}/.test(dateStr)) {
    return dateStr.slice(0, 7);
  }
  return currentMonthKey();
}

function shiftMonthKey(monthKey, delta) {
  const [y, m] = monthKey.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function formatMonthLabel(monthKey, long = false) {
  const [y, m] = monthKey.split("-").map(Number);
  const d = new Date(y, m - 1, 1);
  return d.toLocaleDateString("en-IN", {
    month: long ? "long" : "short",
    year: "numeric"
  });
}

function formatDateHeading(dateStr) {
  const today = todayStr();
  if (dateStr === today) return "Today";
  const [ty, tm, td] = today.split("-").map(Number);
  const yest = new Date(ty, tm - 1, td - 1);
  const yestStr = `${yest.getFullYear()}-${String(yest.getMonth() + 1).padStart(2, "0")}-${String(yest.getDate()).padStart(2, "0")}`;
  if (dateStr === yestStr) return "Yesterday";
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short"
  });
}

function daysLeftInMonth(monthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const today = new Date();
  return Math.max(1, lastDay - today.getDate() + 1);
}

function makeId(prefix = "id") {
  if (crypto && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function categoryMeta(catId) {
  return CATEGORIES.find((c) => c.id === catId) || CATEGORIES[CATEGORIES.length - 1];
}

function csvCell(val) {
  let s = String(val ?? "");
  // Prevent CSV formula injection in spreadsheet apps
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function countWords(text) {
  const t = String(text ?? "").trim();
  return t ? t.split(/\s+/).length : 0;
}

function truncate(text, max) {
  const s = String(text ?? "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ==========================================================================
   Toast Notifications (with optional Undo action)
   ========================================================================== */

let toastTimer = null;
function showToast(message, options = {}) {
  const region = $("toastRegion");
  region.innerHTML = "";
  const toast = document.createElement("div");
  toast.className = "toast";

  const msg = document.createElement("span");
  msg.textContent = message;
  toast.appendChild(msg);

  if (options.undoLabel && typeof options.onUndo === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-undo";
    btn.textContent = options.undoLabel;
    btn.addEventListener("click", async () => {
      clearTimeout(toastTimer);
      region.innerHTML = "";
      try {
        await options.onUndo();
      } catch (err) {
        showToast("Could not undo action.");
        console.error(err);
      }
    });
    toast.appendChild(btn);
  }

  region.appendChild(toast);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.remove();
  }, options.duration || (options.onUndo ? 6000 : 2800));
}

/* ==========================================================================
   Local Persistence Layer
   ========================================================================== */

function emptyLocalData() {
  return {
    expenses: [],
    wishlist: [],
    settings: {
      defaultAllowance: 0,
      months: {},
      archives: {}
    }
  };
}

function readLocalData() {
  try {
    const raw = localStorage.getItem(LOCAL_DATA_KEY);
    if (!raw) return emptyLocalData();
    const parsed = JSON.parse(raw);
    return {
      expenses: Array.isArray(parsed.expenses) ? parsed.expenses : [],
      wishlist: Array.isArray(parsed.wishlist) ? parsed.wishlist : [],
      settings: {
        defaultAllowance: Number(parsed.settings?.defaultAllowance) || 0,
        months: parsed.settings?.months && typeof parsed.settings.months === "object" ? parsed.settings.months : {},
        archives: parsed.settings?.archives && typeof parsed.settings.archives === "object" ? parsed.settings.archives : {}
      }
    };
  } catch {
    return emptyLocalData();
  }
}

function writeLocalData() {
  localStorage.setItem(
    LOCAL_DATA_KEY,
    JSON.stringify({
      expenses: state.expenses,
      wishlist: state.wishlist,
      settings: state.settings
    })
  );
}

function seedSampleData() {
  const mk = currentMonthKey();
  const today = todayStr();
  const [y, m, d] = today.split("-").map(Number);
  const shiftDay = (delta) => {
    const dt = new Date(y, m - 1, Math.max(1, d + delta));
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  };

  const now = Date.now();
  state.settings = {
    defaultAllowance: 4500,
    months: { [mk]: { allowance: 4500 } },
    archives: {}
  };
  state.expenses = [
    { id: makeId("exp"), amount: 65, category: "Food", note: "Canteen lunch", date: today, monthKey: mk, createdAtMs: now - 1000 },
    { id: makeId("exp"), amount: 180, category: "Study", note: "DBMS printouts", date: today, monthKey: mk, createdAtMs: now - 2000 },
    { id: makeId("exp"), amount: 40, category: "Travel", note: "Metro card recharge", date: shiftDay(-1), monthKey: mk, createdAtMs: now - 3000 },
    { id: makeId("exp"), amount: 320, category: "Essentials", note: "Hostel toiletries", date: shiftDay(-2), monthKey: mk, createdAtMs: now - 4000 },
    { id: makeId("exp"), amount: 599, category: "Fashion", note: "Cotton tee", date: shiftDay(-4), monthKey: mk, createdAtMs: now - 5000 },
    { id: makeId("exp"), amount: 120, category: "Food", note: "Chai & samosa", date: shiftDay(-5), monthKey: mk, createdAtMs: now - 6000 },
    { id: makeId("exp"), amount: 450, category: "Study", note: "Reference notebook pack", date: shiftDay(-6), monthKey: mk, createdAtMs: now - 7000 }
  ];
  state.wishlist = [
    {
      id: makeId("wish"),
      name: "Casio fx-991CW Scientific Calculator",
      price: 1395,
      platform: "Amazon",
      category: "Study",
      priority: "Urgent",
      url: "https://www.amazon.in/s?k=Casio+fx-991CW",
      status: "active",
      createdAtMs: now - 1000
    },
    {
      id: makeId("wish"),
      name: "Minimalist Canvas Backpack 22L",
      price: 899,
      platform: "Myntra",
      category: "Fashion",
      priority: "Next Month",
      url: "https://www.myntra.com/backpacks",
      status: "active",
      createdAtMs: now - 2000
    },
    {
      id: makeId("wish"),
      name: "USB-C Braided Charging Cable 2m",
      price: 249,
      platform: "Flipkart",
      category: "Essentials",
      priority: "Next Month",
      url: "https://www.flipkart.com/search?q=usb+c+cable+2m",
      status: "active",
      createdAtMs: now - 3000
    },
    {
      id: makeId("wish"),
      name: "White Sneakers (Casual)",
      price: 749,
      platform: "Meesho",
      category: "Fashion",
      priority: "Someday",
      url: "https://www.meesho.com/search?q=white+sneakers",
      status: "active",
      createdAtMs: now - 4000
    }
  ];
  writeLocalData();
}

/* ==========================================================================
   Firebase v10+ Lazy Initialization & Real-Time Listeners
   ========================================================================== */

async function loadFirebase(config) {
  const [appMod, authMod, fsMod] = await Promise.all([
    import(`${FIREBASE_CDN}/firebase-app.js`),
    import(`${FIREBASE_CDN}/firebase-auth.js`),
    import(`${FIREBASE_CDN}/firebase-firestore.js`)
  ]);

  const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(config);
  const auth = authMod.getAuth(app);

  // Enable persistentLocalCache for offline writes + multi-tab sync
  let db;
  try {
    db = fsMod.initializeFirestore(app, {
      localCache: fsMod.persistentLocalCache({
        tabManager: fsMod.persistentMultipleTabManager()
      })
    });
  } catch {
    try {
      db = fsMod.initializeFirestore(app, {
        localCache: fsMod.persistentLocalCache({})
      });
    } catch {
      db = fsMod.getFirestore(app);
    }
  }

  return { app, auth, db, authMod, fsMod };
}

function clearFirestoreListeners() {
  state.unsubscribers.forEach((unsub) => {
    try { unsub(); } catch {}
  });
  state.unsubscribers = [];
}

function userCol(name) {
  const { db, fsMod } = state.fb;
  return fsMod.collection(db, "users", state.user.uid, name);
}

function userDoc(colName, docId) {
  const { db, fsMod } = state.fb;
  return fsMod.doc(db, "users", state.user.uid, colName, docId);
}

function startFirestoreSync() {
  clearFirestoreListeners();
  const { fsMod } = state.fb;

  const snapFlags = {
    expenses: { pending: false, cached: false },
    wishlist: { pending: false, cached: false },
    settings: { pending: false, cached: false }
  };

  const updateSyncMeta = () => {
    state.pendingWrites = Object.values(snapFlags).some((f) => f.pending);
    state.fromCache = Object.values(snapFlags).some((f) => f.cached);
    renderSyncStatus();
  };

  // Expenses real-time listener
  const unsubExpenses = fsMod.onSnapshot(
    userCol("expenses"),
    { includeMetadataChanges: true },
    (snapshot) => {
      snapFlags.expenses.pending = snapshot.metadata.hasPendingWrites;
      snapFlags.expenses.cached = snapshot.metadata.fromCache;
      state.expenses = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          amount: Number(data.amount) || 0,
          category: data.category || "Other",
          note: data.note || "",
          date: data.date || todayStr(),
          monthKey: data.monthKey || monthKeyFromDate(data.date),
          fromWishlistId: data.fromWishlistId || null,
          pendingWrite: snapshot.metadata.hasPendingWrites && d.metadata.hasPendingWrites,
          createdAtMs:
            data.createdAt?.toMillis?.() ?? data.createdAtMs ?? Date.now()
        };
      });
      renderExpenses();
      updateSyncMeta();
    },
    (err) => {
      console.error("Expenses sync error:", err);
      showToast("Expenses sync error — check Firestore rules.");
    }
  );

  // Wishlist real-time listener
  const unsubWishlist = fsMod.onSnapshot(
    userCol("wishlist"),
    { includeMetadataChanges: true },
    (snapshot) => {
      snapFlags.wishlist.pending = snapshot.metadata.hasPendingWrites;
      snapFlags.wishlist.cached = snapshot.metadata.fromCache;
      state.wishlist = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          name: data.name || "Untitled Item",
          price: Number(data.price) || 0,
          platform: data.platform || "Other",
          category: data.category || "Other",
          priority: data.priority || "Next Month",
          url: data.url || "",
          status: data.status || "active",
          boughtExpenseId: data.boughtExpenseId || null,
          pendingWrite: snapshot.metadata.hasPendingWrites && d.metadata.hasPendingWrites,
          createdAtMs:
            data.createdAt?.toMillis?.() ?? data.createdAtMs ?? Date.now()
        };
      });
      renderWishlist();
      updateSyncMeta();
    },
    (err) => {
      console.error("Wishlist sync error:", err);
      showToast("Wishlist sync error — check Firestore rules.");
    }
  );

  // Settings real-time listener
  const unsubSettings = fsMod.onSnapshot(
    userCol("settings"),
    { includeMetadataChanges: true },
    (snapshot) => {
      snapFlags.settings.pending = snapshot.metadata.hasPendingWrites;
      snapFlags.settings.cached = snapshot.metadata.fromCache;
      const nextSettings = { defaultAllowance: 0, months: {}, archives: {} };
      snapshot.docs.forEach((d) => {
        const data = d.data();
        if (d.id === "general") {
          nextSettings.defaultAllowance = Number(data.defaultAllowance) || 0;
        } else if (d.id.startsWith("month_")) {
          const mk = d.id.slice(6);
          nextSettings.months[mk] = { allowance: Number(data.allowance) || 0 };
        } else if (d.id.startsWith("archive_")) {
          const mk = d.id.slice(8);
          nextSettings.archives[mk] = data;
        }
      });
      state.settings = nextSettings;
      renderExpenses();
      renderSettings();
      updateSyncMeta();
    },
    (err) => {
      console.error("Settings sync error:", err);
    }
  );

  state.unsubscribers.push(unsubExpenses, unsubWishlist, unsubSettings);
}

/* ==========================================================================
   Unified CRUD Operations (Cloud Firestore & Local Mode)
   ========================================================================== */

function getMonthAllowance(monthKey) {
  const m = state.settings.months?.[monthKey];
  if (m && typeof m.allowance === "number") return m.allowance;
  return Number(state.settings.defaultAllowance) || 0;
}

function getMonthExpenses(monthKey) {
  return state.expenses
    .filter((e) => (e.monthKey || monthKeyFromDate(e.date)) === monthKey)
    .sort((a, b) => {
      if (b.date !== a.date) return b.date.localeCompare(a.date);
      return (b.createdAtMs || 0) - (a.createdAtMs || 0);
    });
}

async function saveExpense(payload, editId = null) {
  const monthKey = monthKeyFromDate(payload.date);
  const record = {
    amount: Number(payload.amount),
    category: payload.category,
    note: payload.note.trim(),
    date: payload.date,
    monthKey,
    createdAtMs: editId
      ? state.expenses.find((e) => e.id === editId)?.createdAtMs || Date.now()
      : Date.now()
  };

  if (state.mode === "cloud") {
    const { fsMod } = state.fb;
    const id = editId || makeId("exp");
    const ref = userDoc("expenses", id);
    await fsMod.setDoc(
      ref,
      {
        ...record,
        updatedAt: fsMod.serverTimestamp(),
        ...(editId ? {} : { createdAt: fsMod.serverTimestamp() })
      },
      { merge: true }
    );
    return id;
  }

  if (editId) {
    const idx = state.expenses.findIndex((e) => e.id === editId);
    if (idx !== -1) state.expenses[idx] = { ...state.expenses[idx], ...record };
  } else {
    state.expenses.push({ id: makeId("exp"), ...record });
  }
  writeLocalData();
  renderExpenses();
  return editId;
}

async function deleteExpense(id) {
  const backup = state.expenses.find((e) => e.id === id);
  if (!backup) return;

  if (state.mode === "cloud") {
    const { fsMod } = state.fb;
    await fsMod.deleteDoc(userDoc("expenses", id));
  } else {
    state.expenses = state.expenses.filter((e) => e.id !== id);
    writeLocalData();
    renderExpenses();
  }

  showToast(`Deleted ${formatINR(backup.amount)}`, {
    undoLabel: "Undo",
    onUndo: async () => {
      if (state.mode === "cloud") {
        const { fsMod } = state.fb;
        await fsMod.setDoc(userDoc("expenses", backup.id), {
          amount: backup.amount,
          category: backup.category,
          note: backup.note,
          date: backup.date,
          monthKey: backup.monthKey,
          createdAtMs: backup.createdAtMs || Date.now(),
          updatedAt: fsMod.serverTimestamp()
        });
      } else {
        state.expenses.push(backup);
        writeLocalData();
        renderExpenses();
      }
      showToast("Expense restored");
    }
  });
}

async function saveWishlistItem(payload, editId = null) {
  const existing = editId ? state.wishlist.find((w) => w.id === editId) : null;
  const record = {
    name: payload.name.trim(),
    price: Number(payload.price) || 0,
    platform: payload.platform,
    category: payload.category,
    priority: payload.priority,
    url: payload.url,
    status: existing?.status || "active",
    createdAtMs: existing?.createdAtMs || Date.now()
  };

  if (state.mode === "cloud") {
    const { fsMod } = state.fb;
    const id = editId || makeId("wish");
    await fsMod.setDoc(
      userDoc("wishlist", id),
      {
        ...record,
        updatedAt: fsMod.serverTimestamp(),
        ...(editId ? {} : { createdAt: fsMod.serverTimestamp() })
      },
      { merge: true }
    );
    return id;
  }

  if (editId) {
    const idx = state.wishlist.findIndex((w) => w.id === editId);
    if (idx !== -1) state.wishlist[idx] = { ...state.wishlist[idx], ...record };
  } else {
    state.wishlist.push({ id: makeId("wish"), ...record });
  }
  writeLocalData();
  renderWishlist();
  return editId;
}

async function deleteWishlistItem(id) {
  const backup = state.wishlist.find((w) => w.id === id);
  if (!backup) return;

  if (state.mode === "cloud") {
    const { fsMod } = state.fb;
    await fsMod.deleteDoc(userDoc("wishlist", id));
  } else {
    state.wishlist = state.wishlist.filter((w) => w.id !== id);
    writeLocalData();
    renderWishlist();
  }
  showToast(`Removed "${truncate(backup.name, 24)}"`);
}

async function moveWishlistToExpense(itemId) {
  const item = state.wishlist.find((w) => w.id === itemId);
  if (!item) return;

  const date = todayStr();
  const monthKey = currentMonthKey();
  const expId = makeId("exp");
  const note = truncate(`${item.name} (${item.platform})`, 48);
  const expenseAmount = Number(item.price) > 0 ? Number(item.price) : 0;

  if (expenseAmount <= 0) {
    // Open edit modal so user can confirm actual price before logging
    showToast("Set a price greater than ₹0 before marking Bought.");
    openWishlistModal(itemId);
    return;
  }

  const newExpense = {
    id: expId,
    amount: expenseAmount,
    category: item.category || "Other",
    note,
    date,
    monthKey,
    fromWishlistId: item.id,
    createdAtMs: Date.now()
  };

  if (state.mode === "cloud") {
    const { db, fsMod } = state.fb;
    const batch = fsMod.writeBatch(db);
    batch.set(userDoc("expenses", expId), {
      amount: newExpense.amount,
      category: newExpense.category,
      note: newExpense.note,
      date: newExpense.date,
      monthKey: newExpense.monthKey,
      fromWishlistId: item.id,
      createdAtMs: newExpense.createdAtMs,
      createdAt: fsMod.serverTimestamp(),
      updatedAt: fsMod.serverTimestamp()
    });
    batch.update(userDoc("wishlist", item.id), {
      status: "bought",
      boughtExpenseId: expId,
      boughtAt: fsMod.serverTimestamp(),
      updatedAt: fsMod.serverTimestamp()
    });
    await batch.commit();
  } else {
    state.expenses.push(newExpense);
    const idx = state.wishlist.findIndex((w) => w.id === item.id);
    if (idx !== -1) {
      state.wishlist[idx] = {
        ...state.wishlist[idx],
        status: "bought",
        boughtExpenseId: expId
      };
    }
    writeLocalData();
    renderExpenses();
    renderWishlist();
  }

  showToast(`Logged ${formatINR(expenseAmount)} to ${formatMonthLabel(monthKey)}`, {
    undoLabel: "Undo",
    onUndo: async () => {
      if (state.mode === "cloud") {
        const { db, fsMod } = state.fb;
        const batch = fsMod.writeBatch(db);
        batch.delete(userDoc("expenses", expId));
        batch.update(userDoc("wishlist", item.id), {
          status: "active",
          boughtExpenseId: null,
          updatedAt: fsMod.serverTimestamp()
        });
        await batch.commit();
      } else {
        state.expenses = state.expenses.filter((e) => e.id !== expId);
        const idx = state.wishlist.findIndex((w) => w.id === item.id);
        if (idx !== -1) {
          state.wishlist[idx] = { ...state.wishlist[idx], status: "active", boughtExpenseId: null };
        }
        writeLocalData();
        renderExpenses();
        renderWishlist();
      }
      showToast("Moved back to wishlist");
    }
  });
}

async function restoreWishlistItem(itemId) {
  if (state.mode === "cloud") {
    const { fsMod } = state.fb;
    await fsMod.updateDoc(userDoc("wishlist", itemId), {
      status: "active",
      boughtExpenseId: null,
      updatedAt: fsMod.serverTimestamp()
    });
  } else {
    const idx = state.wishlist.findIndex((w) => w.id === itemId);
    if (idx !== -1) {
      state.wishlist[idx] = { ...state.wishlist[idx], status: "active", boughtExpenseId: null };
      writeLocalData();
      renderWishlist();
    }
  }
  showToast("Restored to active wishlist");
}

async function saveMonthAllowance(monthKey, amount, alsoSaveDefault) {
  const num = Math.max(0, Number(amount) || 0);
  if (state.mode === "cloud") {
    const { db, fsMod } = state.fb;
    const batch = fsMod.writeBatch(db);
    batch.set(
      userDoc("settings", `month_${monthKey}`),
      { allowance: num, updatedAt: fsMod.serverTimestamp() },
      { merge: true }
    );
    if (alsoSaveDefault) {
      batch.set(
        userDoc("settings", "general"),
        { defaultAllowance: num, updatedAt: fsMod.serverTimestamp() },
        { merge: true }
      );
    }
    await batch.commit();
    return;
  }

  state.settings.months[monthKey] = { allowance: num };
  if (alsoSaveDefault) state.settings.defaultAllowance = num;
  writeLocalData();
  renderExpenses();
  renderSettings();
}

async function saveDefaultAllowance(amount) {
  const num = Math.max(0, Number(amount) || 0);
  if (state.mode === "cloud") {
    const { fsMod } = state.fb;
    await fsMod.setDoc(
      userDoc("settings", "general"),
      { defaultAllowance: num, updatedAt: fsMod.serverTimestamp() },
      { merge: true }
    );
    return;
  }
  state.settings.defaultAllowance = num;
  writeLocalData();
  renderExpenses();
  renderSettings();
}

async function archiveAndStartNewMonth(fromMonthKey, nextAllowance) {
  const summary = computeMonthSummary(fromMonthKey);
  const nextMk = shiftMonthKey(fromMonthKey, 1);

  const archiveDoc = {
    monthKey: fromMonthKey,
    allowance: summary.allowance,
    spent: summary.spent,
    balance: summary.remaining,
    categoryTotals: summary.totals,
    entryCount: summary.count,
    archivedAtMs: Date.now()
  };

  if (state.mode === "cloud") {
    const { db, fsMod } = state.fb;
    const batch = fsMod.writeBatch(db);
    batch.set(userDoc("settings", `archive_${fromMonthKey}`), {
      ...archiveDoc,
      archivedAt: fsMod.serverTimestamp()
    });
    batch.set(
      userDoc("settings", `month_${nextMk}`),
      { allowance: nextAllowance, updatedAt: fsMod.serverTimestamp() },
      { merge: true }
    );
    await batch.commit();
  } else {
    state.settings.archives[fromMonthKey] = archiveDoc;
    state.settings.months[nextMk] = { allowance: nextAllowance };
    writeLocalData();
  }

  state.selectedMonth = nextMk;
  state.expenseFilterCat = "All";
  closeModal("summaryModal");
  renderExpenses();
  showToast(`Started ${formatMonthLabel(nextMk)} with ${formatINR(nextAllowance)}`);
}

async function resetMonthEntries(monthKey, newAllowance) {
  const toDelete = getMonthExpenses(monthKey);
  if (state.mode === "cloud") {
    const { db, fsMod } = state.fb;
    // Commit in safe chunks <= 400
    for (let i = 0; i < toDelete.length; i += 400) {
      const batch = fsMod.writeBatch(db);
      toDelete.slice(i, i + 400).forEach((e) => {
        batch.delete(userDoc("expenses", e.id));
      });
      await batch.commit();
    }
    await saveMonthAllowance(monthKey, newAllowance, false);
  } else {
    const ids = new Set(toDelete.map((e) => e.id));
    state.expenses = state.expenses.filter((e) => !ids.has(e.id));
    state.settings.months[monthKey] = { allowance: newAllowance };
    writeLocalData();
    renderExpenses();
  }
  closeModal("summaryModal");
  showToast(`Cleared ${formatMonthLabel(monthKey)} entries`);
}

async function migrateLocalDataToCloud() {
  const local = readLocalData();
  const total = local.expenses.length + local.wishlist.length;
  if (total === 0 && !local.settings.defaultAllowance && !Object.keys(local.settings.months).length) {
    showToast("No local entries to upload.");
    return;
  }

  const { db, fsMod } = state.fb;
  const ops = [];

  local.expenses.forEach((e) => {
    const id = e.id || makeId("exp");
    ops.push((batch) =>
      batch.set(userDoc("expenses", id), {
        amount: Number(e.amount) || 0,
        category: e.category || "Other",
        note: e.note || "",
        date: e.date || todayStr(),
        monthKey: e.monthKey || monthKeyFromDate(e.date),
        createdAtMs: e.createdAtMs || Date.now(),
        createdAt: fsMod.serverTimestamp(),
        updatedAt: fsMod.serverTimestamp()
      })
    );
  });

  local.wishlist.forEach((w) => {
    const id = w.id || makeId("wish");
    ops.push((batch) =>
      batch.set(userDoc("wishlist", id), {
        name: w.name || "Untitled Item",
        price: Number(w.price) || 0,
        platform: w.platform || "Other",
        category: w.category || "Other",
        priority: w.priority || "Next Month",
        url: w.url || "",
        status: w.status || "active",
        createdAtMs: w.createdAtMs || Date.now(),
        createdAt: fsMod.serverTimestamp(),
        updatedAt: fsMod.serverTimestamp()
      })
    );
  });

  if (local.settings.defaultAllowance > 0) {
    ops.push((batch) =>
      batch.set(
        userDoc("settings", "general"),
        { defaultAllowance: local.settings.defaultAllowance, updatedAt: fsMod.serverTimestamp() },
        { merge: true }
      )
    );
  }
  Object.entries(local.settings.months || {}).forEach(([mk, obj]) => {
    ops.push((batch) =>
      batch.set(
        userDoc("settings", `month_${mk}`),
        { allowance: Number(obj.allowance) || 0, updatedAt: fsMod.serverTimestamp() },
        { merge: true }
      )
    );
  });

  for (let i = 0; i < ops.length; i += 400) {
    const batch = fsMod.writeBatch(db);
    ops.slice(i, i + 400).forEach((fn) => fn(batch));
    await batch.commit();
  }

  localStorage.removeItem(LOCAL_DATA_KEY);
  renderSettings();
  showToast(`Uploaded ${local.expenses.length} expenses & ${local.wishlist.length} wishlist items`);
}

/* ==========================================================================
   Calculations & Rendering
   ========================================================================== */

function computeMonthSummary(monthKey) {
  const list = getMonthExpenses(monthKey);
  const allowance = getMonthAllowance(monthKey);
  const totals = {};
  CATEGORIES.forEach((c) => (totals[c.id] = 0));

  let spent = 0;
  list.forEach((e) => {
    const amt = Number(e.amount) || 0;
    spent += amt;
    totals[e.category] = (totals[e.category] || 0) + amt;
  });

  const remaining = allowance - spent;
  const pct = allowance > 0 ? Math.round((spent / allowance) * 100) : spent > 0 ? 100 : 0;

  return { list, allowance, spent, remaining, pct, totals, count: list.length };
}

function renderSyncStatus() {
  const dot = $("syncDot");
  const label = $("syncLabel");
  dot.className = "sync-dot";

  if (state.mode === "local") {
    dot.classList.add("local");
    label.textContent = state.online ? "Local Mode" : "Offline • Local";
    return;
  }

  if (!state.online) {
    dot.classList.add("offline");
    label.textContent = state.pendingWrites ? "Offline • Queued" : "Offline • Cached";
  } else if (state.pendingWrites) {
    dot.classList.add("syncing");
    label.textContent = "Syncing…";
  } else if (state.fromCache) {
    dot.classList.add("syncing");
    label.textContent = "Connecting…";
  } else {
    label.textContent = "Synced";
  }
}

function renderExpenseCategoryFilter(monthExpenses) {
  const wrap = $("expenseCategoryFilter");
  const activeCats = new Set(monthExpenses.map((e) => e.category));
  const chips = ["All", ...CATEGORIES.map((c) => c.id).filter((id) => activeCats.has(id) || state.expenseFilterCat === id)];

  wrap.innerHTML = chips
    .map((id) => {
      const active = state.expenseFilterCat === id ? "active" : "";
      const meta = id === "All" ? null : categoryMeta(id);
      const label = meta ? `${meta.icon} ${id}` : "All";
      return `<button type="button" class="pill ${active}" data-filter-cat="${escapeHtml(id)}">${escapeHtml(label)}</button>`;
    })
    .join("");
}

function renderExpenses() {
  const mk = state.selectedMonth;
  const nowMk = currentMonthKey();
  const { list, allowance, spent, remaining, pct, count } = computeMonthSummary(mk);

  $("currentMonthLabel").textContent = formatMonthLabel(mk);
  $("currentMonthBadge").textContent =
    mk === nowMk ? "Active month" : mk < nowMk ? "Past month" : "Upcoming month";

  const balEl = $("remainingBalanceEl");
  balEl.textContent = remaining < 0 ? `-${formatINR(Math.abs(remaining))}` : formatINR(remaining);
  balEl.className = "balance-value tabular";
  if (remaining < 0) balEl.classList.add("over");
  else if (allowance > 0 && pct >= 75) balEl.classList.add("warn");

  const hintEl = $("dailySafeHint");
  if (allowance <= 0) {
    hintEl.textContent = "Tap Allowance to set your pocket money";
  } else if (remaining < 0) {
    hintEl.textContent = `Over budget by ${formatINR(Math.abs(remaining))}`;
  } else if (mk === nowMk) {
    const days = daysLeftInMonth(mk);
    const perDay = Math.floor(remaining / days);
    hintEl.textContent = `${formatINR(perDay)}/day left (${days}d)`;
  } else if (mk < nowMk) {
    hintEl.textContent = `Saved ${formatINR(remaining)} this month`;
  } else {
    hintEl.textContent = `Planned allowance ${formatINR(allowance)}`;
  }

  $("monthlyAllowanceEl").textContent = formatINR(allowance);
  $("statAllowanceEl").textContent = formatINR(allowance);
  $("totalSpentEl").textContent = formatINR(spent);
  $("budgetPercentEl").textContent = `${pct}%`;

  const bar = $("budgetProgressBar");
  const clamped = Math.min(100, Math.max(0, pct));
  bar.style.width = `${clamped}%`;
  bar.className = "progress-fill";
  if (remaining < 0 || pct >= 100) bar.classList.add("over");
  else if (pct >= 75) bar.classList.add("warn");
  $("budgetProgressTrack").setAttribute("aria-valuenow", String(clamped));

  renderExpenseCategoryFilter(list);

  const filtered =
    state.expenseFilterCat === "All"
      ? list
      : list.filter((e) => e.category === state.expenseFilterCat);

  $("expenseCountEl").textContent =
    state.expenseFilterCat === "All"
      ? `${count} ${count === 1 ? "entry" : "entries"}`
      : `${filtered.length} of ${count}`;

  const container = $("expenseListContainer");
  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">
          <svg width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8V7m0 1v8m0 0v1m9-9a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
        </div>
        <h3>${state.expenseFilterCat === "All" ? "No expenses yet" : `No ${escapeHtml(state.expenseFilterCat)} expenses`}</h3>
        <p>${state.expenseFilterCat === "All" ? "Tap the + button below to log an expense in 2 taps." : "Try switching the category filter back to All."}</p>
      </div>`;
    return;
  }

  // Group chronologically by date
  const groups = new Map();
  filtered.forEach((e) => {
    if (!groups.has(e.date)) groups.set(e.date, []);
    groups.get(e.date).push(e);
  });

  let html = "";
  groups.forEach((items, dateStr) => {
    const daySum = items.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    html += `<div class="date-group-label"><span>${escapeHtml(formatDateHeading(dateStr))}</span><span class="tabular">${formatINR(daySum)}</span></div>`;
    items.forEach((e) => {
      const meta = categoryMeta(e.category);
      const title = e.note ? e.note : e.category;
      html += `
        <button type="button" class="expense-item" data-edit-expense="${escapeHtml(e.id)}">
          <span class="cat-badge" style="background:${meta.bg};color:${meta.color};" aria-hidden="true">${meta.icon}</span>
          <span class="expense-info">
            <span class="expense-note" style="display:block;">${escapeHtml(title)}</span>
            <span class="expense-meta">
              <span>${escapeHtml(e.category)}</span>
              ${e.fromWishlistId ? `<span class="badge" style="padding:1px 6px;font-size:10px;">Wishlist</span>` : ""}
              ${e.pendingWrite ? `<span class="pending-chip">Syncing</span>` : ""}
            </span>
          </span>
          <span class="expense-amount tabular">-${formatINR(e.amount)}</span>
        </button>`;
    });
  });

  container.innerHTML = html;
}

function priorityRank(p) {
  return p === "Urgent" ? 0 : p === "Next Month" ? 1 : 2;
}

function priorityBadgeClass(p) {
  return p === "Urgent" ? "badge-urgent" : p === "Next Month" ? "badge-next" : "badge-someday";
}

function renderWishlist() {
  const active = state.wishlist
    .filter((w) => w.status !== "bought")
    .sort((a, b) => {
      const r = priorityRank(a.priority) - priorityRank(b.priority);
      if (r !== 0) return r;
      return (b.createdAtMs || 0) - (a.createdAtMs || 0);
    });

  const bought = state.wishlist
    .filter((w) => w.status === "bought")
    .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));

  const total = active.reduce((s, w) => s + (Number(w.price) || 0), 0);
  const urgentCount = active.filter((w) => w.priority === "Urgent").length;

  $("wishlistTotalEl").textContent = formatINR(total);
  $("wishlistCountBadge").textContent = `${active.length} saved`;

  const urgentEl = $("wishlistUrgentBadge");
  urgentEl.textContent = `${urgentCount} urgent`;
  urgentEl.classList.toggle("hidden", urgentCount === 0);

  // Filter pill highlights
  document.querySelectorAll("#wishlistPriorityFilter .pill").forEach((btn) => {
    const match = btn.dataset.priority === state.wishlistFilterPriority;
    btn.className = "pill";
    if (match) {
      btn.classList.add(
        btn.dataset.priority === "Urgent"
          ? "active-rose"
          : btn.dataset.priority === "Next Month"
          ? "active-amber"
          : "active-sky"
      );
    }
  });

  const filtered =
    state.wishlistFilterPriority === "All"
      ? active
      : active.filter((w) => w.priority === state.wishlistFilterPriority);

  const container = $("wishlistContainer");
  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon" style="color:var(--accent-sky);">
          <svg width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z"/></svg>
        </div>
        <h3>${state.wishlistFilterPriority === "All" ? "Wishlist vault is empty" : `No ${escapeHtml(state.wishlistFilterPriority)} items`}</h3>
        <p>Postpone a purchase? Save the product name, cheapest platform, and direct link here so you never forget it.</p>
      </div>`;
  } else {
    container.innerHTML = filtered
      .map((item) => {
        const safeUrl = safeHttpUrl(item.url);
        const cat = categoryMeta(item.category);
        return `
          <article class="wish-card">
            <div class="wish-top">
              <div style="min-width:0;flex:1;">
                <h3 class="wish-title">${escapeHtml(item.name)}</h3>
              </div>
              <span class="wish-price tabular">${formatINR(item.price)}</span>
            </div>
            <div class="wish-badges">
              <span class="badge badge-platform">${escapeHtml(item.platform)}</span>
              <span class="badge ${priorityBadgeClass(item.priority)}">${escapeHtml(item.priority)}</span>
              <span class="badge">${cat.icon} ${escapeHtml(item.category || "Other")}</span>
              ${item.pendingWrite ? `<span class="pending-chip">Syncing</span>` : ""}
            </div>
            <div class="wish-actions">
              <button type="button" class="btn btn-primary" data-buy-wish="${escapeHtml(item.id)}">
                <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>
                Bought
              </button>
              ${
                safeUrl
                  ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary">Open ↗</a>`
                  : `<button type="button" class="btn btn-secondary" data-edit-wish="${escapeHtml(item.id)}">Add Link</button>`
              }
              <button type="button" class="icon-btn-bordered" data-edit-wish="${escapeHtml(item.id)}" aria-label="Edit wishlist item">
                <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"/></svg>
              </button>
            </div>
          </article>`;
      })
      .join("");
  }

  // Bought Archive
  const archiveWrap = $("boughtArchiveWrap");
  if (bought.length === 0) {
    archiveWrap.classList.add("hidden");
  } else {
    archiveWrap.classList.remove("hidden");
    $("boughtArchiveLabel").textContent = `Bought Archive (${bought.length})`;
    const archList = $("boughtArchiveList");
    archList.classList.toggle("hidden", !state.showBoughtArchive);
    $("toggleBoughtArchiveBtn").setAttribute("aria-expanded", String(state.showBoughtArchive));
    $("boughtChevron").style.transform = state.showBoughtArchive ? "rotate(180deg)" : "rotate(0deg)";

    archList.innerHTML = bought
      .map(
        (item) => `
          <article class="wish-card bought">
            <div class="wish-top">
              <div style="min-width:0;flex:1;">
                <h3 class="wish-title" style="text-decoration:line-through;">${escapeHtml(item.name)}</h3>
                <p class="expense-meta">${escapeHtml(item.platform)} • Logged to expenses</p>
              </div>
              <span class="wish-price tabular">${formatINR(item.price)}</span>
            </div>
            <div class="wish-actions">
              <button type="button" class="btn btn-secondary btn-sm" data-restore-wish="${escapeHtml(item.id)}">Restore</button>
              <button type="button" class="btn btn-danger btn-sm" data-delete-wish="${escapeHtml(item.id)}">Delete</button>
            </div>
          </article>`
      )
      .join("");
  }
}

function renderSettings() {
  const statusEl = $("settingsAuthStatus");
  const emailEl = $("settingsAuthEmail");
  const actionBtn = $("settingsAuthActionBtn");
  const migrateBtn = $("migrateLocalBtn");

  if (state.mode === "cloud" && state.user) {
    statusEl.textContent = "Cloud Sync Active";
    statusEl.style.color = "var(--accent-emerald-bright)";
    emailEl.textContent = state.user.email || state.user.displayName || state.user.uid;
    actionBtn.textContent = "Sign Out";

    const local = readLocalData();
    const localCount = local.expenses.length + local.wishlist.length;
    if (localCount > 0) {
      migrateBtn.classList.remove("hidden");
      migrateBtn.textContent = `Upload ${localCount} Local ${localCount === 1 ? "Entry" : "Entries"} to Cloud`;
    } else {
      migrateBtn.classList.add("hidden");
    }
  } else {
    statusEl.textContent = "Local-Only Mode";
    statusEl.style.color = "var(--text-secondary)";
    emailEl.textContent = state.fb ? "Signed out • Tap Sign In for cloud sync" : "Firebase config not set yet";
    actionBtn.textContent = state.fb ? "Sign In" : "Setup";
    migrateBtn.classList.add("hidden");
  }

  $("defaultAllowanceInput").value = state.settings.defaultAllowance > 0 ? String(state.settings.defaultAllowance) : "";

  const srcText = $("firebaseConfigSourceText");
  if (state.fbConfigSource === "localStorage") {
    srcText.innerHTML = "Active source: <strong>Saved in this browser</strong>. Clear below to revert to <code>firebase-config.js</code>.";
  } else if (state.fbConfigSource === "file") {
    srcText.innerHTML = "Active source: <strong>firebase-config.js</strong>. You can override it in this browser below.";
  } else {
    srcText.innerHTML = "Edit <code>firebase-config.js</code> or paste your Firebase web app JSON below to connect directly in this browser.";
  }

  $("firestoreRulesDisplay").textContent = FIRESTORE_RULES_TEXT;
}

function renderSummaryModal() {
  const mk = state.selectedMonth;
  const { allowance, spent, remaining, pct, totals, count } = computeMonthSummary(mk);

  $("summaryMonthSubtitle").textContent = `${formatMonthLabel(mk, true)} • ${count} ${count === 1 ? "entry" : "entries"}`;
  $("sumAllowance").textContent = formatINR(allowance);
  $("sumSpent").textContent = formatINR(spent);

  const remLabel = $("sumRemainingLabel");
  const remVal = $("sumRemaining");
  if (remaining < 0) {
    remLabel.textContent = "Overspent";
    remVal.textContent = formatINR(Math.abs(remaining));
    remVal.style.color = "var(--accent-rose)";
  } else {
    remLabel.textContent = "Saved";
    remVal.textContent = formatINR(remaining);
    remVal.style.color = "var(--accent-emerald-bright)";
  }

  // Inline SVG donut chart
  const radius = 38;
  const circ = 2 * Math.PI * radius;
  let offset = 0;
  let arcs = "";

  if (spent > 0) {
    CATEGORIES.forEach((c) => {
      const val = totals[c.id] || 0;
      if (val <= 0) return;
      const frac = val / spent;
      const len = frac * circ;
      arcs += `<circle cx="48" cy="48" r="${radius}" fill="none" stroke="${c.color}" stroke-width="11" stroke-dasharray="${len.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 48 48)" />`;
      offset += len;
    });
  }

  $("summaryDonut").innerHTML = `
    <svg viewBox="0 0 96 96" width="96" height="96" aria-hidden="true">
      <circle cx="48" cy="48" r="${radius}" fill="none" stroke="#1e1e24" stroke-width="11" />
      ${arcs}
    </svg>
    <div class="donut-center">
      <span class="donut-pct tabular">${pct}%</span>
      <span class="donut-sub">used</span>
    </div>`;

  // Category breakdown rows sorted highest spend first
  const catList = $("summaryCategoryList");
  const sorted = CATEGORIES.map((c) => ({ ...c, amount: totals[c.id] || 0 })).sort(
    (a, b) => b.amount - a.amount
  );
  const nonZero = sorted.filter((c) => c.amount > 0);
  if (nonZero.length === 0) {
    catList.innerHTML = `<p class="field-hint" style="margin:0;">No spending logged in ${escapeHtml(formatMonthLabel(mk))} yet.</p>`;
  } else {
    catList.innerHTML = nonZero
      .map((c) => {
        const share = spent > 0 ? Math.round((c.amount / spent) * 100) : 0;
        return `
          <div class="cat-row">
            <div class="cat-row-top">
              <span class="cat-row-name">
                <span class="cat-dot" style="background:${c.color};"></span>
                ${c.icon} ${escapeHtml(c.id)}
              </span>
              <span class="tabular"><strong>${formatINR(c.amount)}</strong> <span class="field-hint">(${share}%)</span></span>
            </div>
            <div class="cat-bar-track">
              <div class="cat-bar-fill" style="width:${share}%;background:${c.color};"></div>
            </div>
          </div>`;
      })
      .join("");
  }

  const nextBase = state.settings.defaultAllowance || allowance || 0;
  $("carryForwardCheckbox").checked = false;
  $("carryForwardLabel").textContent = `Carry forward remaining balance (${formatINR(Math.max(0, remaining))})`;
  $("nextMonthAllowanceInput").value = nextBase > 0 ? String(nextBase) : "";
}

/* ==========================================================================
   Modal Helpers & Form Pill Builders
   ========================================================================== */

function buildModalPills() {
  $("expenseCategoryPills").innerHTML = CATEGORIES.map(
    (c) => `<button type="button" class="pill" data-exp-cat="${escapeHtml(c.id)}">${c.icon} ${escapeHtml(c.id)}</button>`
  ).join("");

  $("wishPlatformPills").innerHTML = PLATFORMS.map(
    (p) => `<button type="button" class="pill" data-wish-platform="${escapeHtml(p)}">${escapeHtml(p)}</button>`
  ).join("");

  $("wishPriorityPills").innerHTML = PRIORITIES.map(
    (p) => `<button type="button" class="pill" data-wish-priority="${escapeHtml(p)}">${escapeHtml(p)}</button>`
  ).join("");

  $("wishCategoryPills").innerHTML = CATEGORIES.map(
    (c) => `<button type="button" class="pill" data-wish-cat="${escapeHtml(c.id)}">${c.icon} ${escapeHtml(c.id)}</button>`
  ).join("");
}

function syncModalPillSelection() {
  document.querySelectorAll("[data-exp-cat]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.expCat === state.formExpenseCategory);
  });
  document.querySelectorAll("[data-wish-platform]").forEach((btn) => {
    btn.classList.toggle("active-sky", btn.dataset.wishPlatform === state.formWishPlatform);
  });
  document.querySelectorAll("[data-wish-priority]").forEach((btn) => {
    btn.className = "pill";
    if (btn.dataset.wishPriority === state.formWishPriority) {
      btn.classList.add(
        btn.dataset.wishPriority === "Urgent"
          ? "active-rose"
          : btn.dataset.wishPriority === "Next Month"
          ? "active-amber"
          : "active-sky"
      );
    }
  });
  document.querySelectorAll("[data-wish-cat]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.wishCat === state.formWishCategory);
  });
}

function openModal(id) {
  $(id).classList.remove("hidden");
  document.body.style.overflow = "hidden";
}

function closeModal(id) {
  $(id).classList.add("hidden");
  document.body.style.overflow = "";
}

function openExpenseModal(editId = null) {
  const existing = editId ? state.expenses.find((e) => e.id === editId) : null;
  $("expenseModalTitle").textContent = existing ? "Edit Expense" : "Add Expense";
  $("expenseEditId").value = existing ? existing.id : "";
  $("expenseAmountInput").value = existing ? String(existing.amount) : "";
  $("expenseNoteInput").value = existing ? existing.note : "";
  $("expenseDateInput").value = existing
    ? existing.date
    : state.selectedMonth === currentMonthKey()
    ? todayStr()
    : `${state.selectedMonth}-01`;
  state.formExpenseCategory = existing ? existing.category : "Food";
  $("deleteExpenseBtn").classList.toggle("hidden", !existing);
  $("saveExpenseBtn").textContent = existing ? "Update Expense" : "Save Expense";
  updateNoteCounter();
  syncModalPillSelection();
  openModal("expenseModal");
  setTimeout(() => $("expenseAmountInput").focus(), 80);
}

function openWishlistModal(editId = null) {
  const existing = editId ? state.wishlist.find((w) => w.id === editId) : null;
  $("wishlistModalTitle").textContent = existing ? "Edit Wishlist Item" : "Save to Wishlist";
  $("wishlistEditId").value = existing ? existing.id : "";
  $("wishNameInput").value = existing ? existing.name : "";
  $("wishPriceInput").value = existing ? String(existing.price) : "";
  $("wishUrlInput").value = existing ? existing.url : "";
  state.formWishPlatform = existing ? existing.platform : "Amazon";
  state.formWishPriority = existing ? existing.priority : "Next Month";
  state.formWishCategory = existing ? existing.category || "Fashion" : "Fashion";
  $("deleteWishBtn").classList.toggle("hidden", !existing);
  $("saveWishBtn").textContent = existing ? "Update Item" : "Save Item";
  syncModalPillSelection();
  openModal("wishlistModal");
  setTimeout(() => $("wishNameInput").focus(), 80);
}

function openAllowanceModal(mode = "set") {
  state.allowanceModalMode = mode;
  setAllowanceModeUI(mode);
  openModal("allowanceModal");
  setTimeout(() => $("allowanceAmountInput").focus(), 80);
}

function setAllowanceModeUI(mode) {
  state.allowanceModalMode = mode;
  $("allowanceModeSet").classList.toggle("active", mode === "set");
  $("allowanceModeTopUp").classList.toggle("active", mode === "topup");
  $("saveAsDefaultWrap").classList.toggle("hidden", mode === "topup");
  if (mode === "set") {
    $("allowanceInputLabel").textContent = `Total allowance for ${formatMonthLabel(state.selectedMonth)} (₹)`;
    const current = getMonthAllowance(state.selectedMonth);
    $("allowanceAmountInput").value = current > 0 ? String(current) : "";
  } else {
    $("allowanceInputLabel").textContent = `Extra money received in ${formatMonthLabel(state.selectedMonth)} (₹)`;
    $("allowanceAmountInput").value = "";
  }
}

function updateNoteCounter() {
  const words = countWords($("expenseNoteInput").value);
  const el = $("noteWordCounter");
  el.textContent = `${words}/3 words`;
  el.style.color = words > 3 ? "var(--accent-amber)" : "var(--text-muted)";
}

/* ==========================================================================
   Navigation & Screen Switching
   ========================================================================== */

function switchTab(tab) {
  state.activeTab = tab;
  ["expenses", "wishlist", "settings"].forEach((name) => {
    const cap = name.charAt(0).toUpperCase() + name.slice(1);
    $(`tab${cap}`).classList.toggle("hidden", name !== tab);
    const nav = $(`nav${cap}`);
    nav.classList.toggle("active", name === tab);
    if (name === tab) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  });

  // Hide FAB on Settings tab
  const fab = $("fabBtn");
  fab.classList.toggle("hidden", tab === "settings");
  fab.setAttribute("aria-label", tab === "wishlist" ? "Save wishlist item" : "Add expense");
  fab.style.background = tab === "wishlist" ? "var(--accent-sky)" : "var(--accent-emerald)";
  fab.style.boxShadow =
    tab === "wishlist"
      ? "0 10px 28px rgba(56, 189, 248, 0.32)"
      : "0 10px 28px rgba(16, 185, 129, 0.32)";

  if (tab === "settings") renderSettings();
  if (tab === "wishlist") renderWishlist();
  if (tab === "expenses") renderExpenses();
}

function showAuthScreen() {
  state.mode = "auth";
  $("authScreen").classList.remove("hidden");
  $("appShell").classList.add("hidden");
  $("authSetupCallout").classList.toggle("hidden", Boolean(state.fb));
  $("authFormWrap").classList.toggle("hidden", !state.fb);
  $("enterLocalModeBtn").classList.toggle("hidden", false);
  $("enterLocalModeBtn").textContent = state.fb
    ? "Continue Offline (Local Mode)"
    : "Open PocketVault (Local Mode)";
}

function showAppShell(mode) {
  state.mode = mode;
  $("authScreen").classList.add("hidden");
  $("appShell").classList.remove("hidden");
  $("localModeBanner").classList.toggle("hidden", mode !== "local");
  $("localModeBannerText").textContent = state.fb
    ? "Local mode active — sign in for real-time cloud sync."
    : "Local mode active — add Firebase config for cloud sync.";
  $("bannerConnectBtn").textContent = state.fb ? "Sign In" : "Setup";
  renderSyncStatus();
  renderExpenses();
  renderWishlist();
  renderSettings();
}

/* ==========================================================================
   Export / Import / Parent Report
   ========================================================================== */

function exportJSON() {
  const payload = {
    app: "PocketVault",
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: state.settings,
    expenses: state.expenses,
    wishlist: state.wishlist
  };
  downloadFile(
    `pocketvault-backup-${todayStr()}.json`,
    JSON.stringify(payload, null, 2),
    "application/json"
  );
  showToast("JSON backup downloaded");
}

function exportCSV(monthOnly = null) {
  const rows = [
    ["Type", "Date", "Month", "Category", "Item/Note", "Amount (INR)", "Platform", "Priority", "Status", "URL"].map(csvCell).join(",")
  ];

  const expList = monthOnly ? getMonthExpenses(monthOnly) : [...state.expenses].sort((a, b) => b.date.localeCompare(a.date));
  expList.forEach((e) => {
    rows.push(
      ["Expense", e.date, e.monthKey, e.category, e.note, e.amount, "", "", "logged", ""].map(csvCell).join(",")
    );
  });

  if (!monthOnly) {
    state.wishlist.forEach((w) => {
      rows.push(
        ["Wishlist", "", "", w.category || "", w.name, w.price, w.platform, w.priority, w.status, w.url].map(csvCell).join(",")
      );
    });
  }

  // UTF-8 BOM so Microsoft Excel renders ₹ properly
  const filename = monthOnly ? `pocketvault-${monthOnly}.csv` : `pocketvault-all-${todayStr()}.csv`;
  downloadFile(filename, `\uFEFF${rows.join("\n")}`, "text/csv;charset=utf-8");
  showToast("CSV exported");
}

async function importJSONFile(file) {
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    const expenses = Array.isArray(data.expenses) ? data.expenses : [];
    const wishlist = Array.isArray(data.wishlist) ? data.wishlist : [];
    if (expenses.length === 0 && wishlist.length === 0 && !data.settings) {
      showToast("Backup file appears empty.");
      return;
    }

    if (state.mode === "cloud") {
      const { db, fsMod } = state.fb;
      const ops = [];
      expenses.forEach((e) => {
        const id = e.id || makeId("exp");
        ops.push((b) =>
          b.set(userDoc("expenses", id), {
            amount: Number(e.amount) || 0,
            category: e.category || "Other",
            note: String(e.note || ""),
            date: e.date || todayStr(),
            monthKey: e.monthKey || monthKeyFromDate(e.date),
            createdAtMs: Number(e.createdAtMs) || Date.now(),
            updatedAt: fsMod.serverTimestamp()
          })
        );
      });
      wishlist.forEach((w) => {
        const id = w.id || makeId("wish");
        ops.push((b) =>
          b.set(userDoc("wishlist", id), {
            name: String(w.name || "Untitled"),
            price: Number(w.price) || 0,
            platform: w.platform || "Other",
            category: w.category || "Other",
            priority: w.priority || "Next Month",
            url: safeHttpUrl(w.url),
            status: w.status === "bought" ? "bought" : "active",
            createdAtMs: Number(w.createdAtMs) || Date.now(),
            updatedAt: fsMod.serverTimestamp()
          })
        );
      });
      if (data.settings?.defaultAllowance) {
        ops.push((b) =>
          b.set(
            userDoc("settings", "general"),
            { defaultAllowance: Number(data.settings.defaultAllowance) || 0, updatedAt: fsMod.serverTimestamp() },
            { merge: true }
          )
        );
      }
      for (let i = 0; i < ops.length; i += 400) {
        const b = fsMod.writeBatch(db);
        ops.slice(i, i + 400).forEach((fn) => fn(b));
        await b.commit();
      }
    } else {
      state.expenses = expenses.map((e) => ({
        ...e,
        id: e.id || makeId("exp"),
        amount: Number(e.amount) || 0,
        date: e.date || todayStr(),
        monthKey: e.monthKey || monthKeyFromDate(e.date)
      }));
      state.wishlist = wishlist.map((w) => ({
        ...w,
        id: w.id || makeId("wish"),
        price: Number(w.price) || 0,
        url: safeHttpUrl(w.url),
        status: w.status === "bought" ? "bought" : "active"
      }));
      if (data.settings) {
        state.settings = {
          defaultAllowance: Number(data.settings.defaultAllowance) || 0,
          months: data.settings.months && typeof data.settings.months === "object" ? data.settings.months : {},
          archives: data.settings.archives && typeof data.settings.archives === "object" ? data.settings.archives : {}
        };
      }
      writeLocalData();
      renderExpenses();
      renderWishlist();
      renderSettings();
    }

    showToast(`Imported ${expenses.length} expenses & ${wishlist.length} items`);
  } catch (err) {
    console.error(err);
    showToast("Invalid JSON backup file.");
  }
}

async function copyMonthlyReport() {
  const mk = state.selectedMonth;
  const { allowance, spent, remaining, totals, count } = computeMonthSummary(mk);
  const lines = [
    `PocketVault Summary — ${formatMonthLabel(mk, true)}`,
    `Allowance Received: ${formatINR(allowance)}`,
    `Total Spent: ${formatINR(spent)} (${count} entries)`,
    remaining >= 0 ? `Remaining Balance: ${formatINR(remaining)}` : `Overspent By: ${formatINR(Math.abs(remaining))}`,
    "",
    "Category Breakdown:"
  ];

  CATEGORIES.forEach((c) => {
    const val = totals[c.id] || 0;
    if (val > 0) lines.push(`• ${c.id}: ${formatINR(val)}`);
  });
  const text = lines.join("\n");

  try {
    await navigator.clipboard.writeText(text);
    showToast("Report copied — ready to paste in WhatsApp");
  } catch {
    showToast("Copy blocked by browser.");
  }
}

/* ==========================================================================
   Auth Actions
   ========================================================================== */

function friendlyAuthError(err) {
  const code = err?.code || "";
  if (code.includes("invalid-credential") || code.includes("wrong-password") || code.includes("user-not-found")) {
    return "Incorrect email or password.";
  }
  if (code.includes("email-already-in-use")) return "An account already exists with this email.";
  if (code.includes("weak-password")) return "Password should be at least 6 characters.";
  if (code.includes("popup-closed-by-user")) return "Sign-in window closed before finishing.";
  if (code.includes("unauthorized-domain")) {
    return "Add this domain to Firebase Console → Authentication → Settings → Authorized domains.";
  }
  if (code.includes("network-request-failed")) return "Network error. Check your internet connection.";
  return err?.message || "Authentication failed. Please try again.";
}

function showAuthError(msg) {
  const box = $("authErrorBox");
  box.textContent = msg;
  box.classList.toggle("hidden", !msg);
}

/* ==========================================================================
   Event Wiring
   ========================================================================== */

function bindEvents() {
  // Online / offline listeners
  window.addEventListener("online", () => {
    state.online = true;
    renderSyncStatus();
  });
  window.addEventListener("offline", () => {
    state.online = false;
    renderSyncStatus();
  });

  // PWA install prompt
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    $("installAppHeaderBtn").classList.remove("hidden");
    $("installAppSettingsBtn").classList.remove("hidden");
    $("installHintText").textContent = "Install PocketVault right on your home screen for full-screen, offline-ready access.";
  });
  window.addEventListener("appinstalled", () => {
    state.deferredInstallPrompt = null;
    $("installAppHeaderBtn").classList.add("hidden");
    $("installAppSettingsBtn").classList.add("hidden");
    $("installHintText").textContent = "PocketVault is installed on your device.";
    showToast("PocketVault installed!");
  });

  const triggerInstall = async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    const res = await state.deferredInstallPrompt.userChoice;
    if (res.outcome === "accepted") {
      state.deferredInstallPrompt = null;
      $("installAppHeaderBtn").classList.add("hidden");
      $("installAppSettingsBtn").classList.add("hidden");
    }
  };
  $("installAppHeaderBtn").addEventListener("click", triggerInstall);
  $("installAppSettingsBtn").addEventListener("click", triggerInstall);

  // Auth screen tabs
  $("authTabSignIn").addEventListener("click", () => {
    state.authMode = "signin";
    $("authTabSignIn").classList.add("active");
    $("authTabSignUp").classList.remove("active");
    $("emailAuthSubmitBtn").textContent = "Sign In";
    $("forgotPasswordBtn").classList.remove("hidden");
    showAuthError("");
  });
  $("authTabSignUp").addEventListener("click", () => {
    state.authMode = "signup";
    $("authTabSignUp").classList.add("active");
    $("authTabSignIn").classList.remove("active");
    $("emailAuthSubmitBtn").textContent = "Create Account";
    $("forgotPasswordBtn").classList.add("hidden");
    showAuthError("");
  });

  $("googleAuthBtn").addEventListener("click", async () => {
    if (!state.fb) return;
    showAuthError("");
    const { auth, authMod } = state.fb;
    const provider = new authMod.GoogleAuthProvider();
    try {
      await authMod.signInWithPopup(auth, provider);
    } catch (err) {
      if (err?.code === "auth/popup-blocked") {
        await authMod.signInWithRedirect(auth, provider);
      } else {
        showAuthError(friendlyAuthError(err));
      }
    }
  });

  $("emailAuthForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.fb) return;
    showAuthError("");
    const email = $("authEmail").value.trim();
    const password = $("authPassword").value;
    const btn = $("emailAuthSubmitBtn");
    btn.disabled = true;
    try {
      const { auth, authMod } = state.fb;
      if (state.authMode === "signup") {
        await authMod.createUserWithEmailAndPassword(auth, email, password);
      } else {
        await authMod.signInWithEmailAndPassword(auth, email, password);
      }
    } catch (err) {
      showAuthError(friendlyAuthError(err));
    } finally {
      btn.disabled = false;
    }
  });

  $("forgotPasswordBtn").addEventListener("click", async () => {
    if (!state.fb) return;
    const email = $("authEmail").value.trim();
    if (!email) {
      showAuthError("Enter your email address first, then tap Forgot password.");
      return;
    }
    try {
      await state.fb.authMod.sendPasswordResetEmail(state.fb.auth, email);
      showToast("Password reset link sent to your email");
    } catch (err) {
      showAuthError(friendlyAuthError(err));
    }
  });

  $("enterLocalModeBtn").addEventListener("click", () => {
    localStorage.setItem(MODE_PREF_KEY, "local");
    const data = readLocalData();
    state.expenses = data.expenses;
    state.wishlist = data.wishlist;
    state.settings = data.settings;
    showAppShell("local");
    switchTab("expenses");
  });

  $("loadDemoDataBtn").addEventListener("click", () => {
    localStorage.setItem(MODE_PREF_KEY, "local");
    seedSampleData();
    showAppShell("local");
    switchTab("expenses");
    showToast("Sample student data loaded");
  });

  // Banner connect button
  $("bannerConnectBtn").addEventListener("click", () => {
    if (state.fb) {
      localStorage.setItem(MODE_PREF_KEY, "cloud");
      showAuthScreen();
    } else {
      switchTab("settings");
      $("firebaseSetupSection").scrollIntoView({ behavior: "smooth" });
    }
  });

  // Bottom navigation
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // FAB
  $("fabBtn").addEventListener("click", () => {
    if (state.activeTab === "wishlist") openWishlistModal();
    else openExpenseModal();
  });

  // Header & Expense controls
  $("openSummaryBtn").addEventListener("click", () => {
    renderSummaryModal();
    openModal("summaryModal");
  });
  $("openResetMonthFromSettingsBtn").addEventListener("click", () => {
    renderSummaryModal();
    openModal("summaryModal");
  });
  $("prevMonthBtn").addEventListener("click", () => {
    state.selectedMonth = shiftMonthKey(state.selectedMonth, -1);
    state.expenseFilterCat = "All";
    renderExpenses();
  });
  $("nextMonthBtn").addEventListener("click", () => {
    state.selectedMonth = shiftMonthKey(state.selectedMonth, 1);
    state.expenseFilterCat = "All";
    renderExpenses();
  });
  $("editAllowanceBtn").addEventListener("click", () => openAllowanceModal("set"));
  $("quickTopUpBtn").addEventListener("click", () => openAllowanceModal("topup"));
  $("quickBarAddBtn").addEventListener("click", () => openExpenseModal());
  $("quickAddWishBtn").addEventListener("click", () => openWishlistModal());

  // Category filter delegation
  $("expenseCategoryFilter").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-filter-cat]");
    if (!btn) return;
    state.expenseFilterCat = btn.dataset.filterCat;
    renderExpenses();
  });

  // Expense list delegation
  $("expenseListContainer").addEventListener("click", (e) => {
    const item = e.target.closest("[data-edit-expense]");
    if (item) openExpenseModal(item.dataset.editExpense);
  });

  // Wishlist priority filters
  $("wishlistPriorityFilter").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-priority]");
    if (!btn) return;
    state.wishlistFilterPriority = btn.dataset.priority;
    renderWishlist();
  });

  // Wishlist actions delegation
  $("wishlistContainer").addEventListener("click", async (e) => {
    const buyBtn = e.target.closest("[data-buy-wish]");
    if (buyBtn) {
      buyBtn.disabled = true;
      try {
        await moveWishlistToExpense(buyBtn.dataset.buyWish);
      } catch (err) {
        console.error(err);
        showToast("Could not move item to expenses.");
        buyBtn.disabled = false;
      }
      return;
    }
    const editBtn = e.target.closest("[data-edit-wish]");
    if (editBtn) openWishlistModal(editBtn.dataset.editWish);
  });

  // Bought Archive toggle & actions
  $("toggleBoughtArchiveBtn").addEventListener("click", () => {
    state.showBoughtArchive = !state.showBoughtArchive;
    renderWishlist();
  });
  $("boughtArchiveList").addEventListener("click", async (e) => {
    const restoreBtn = e.target.closest("[data-restore-wish]");
    if (restoreBtn) {
      await restoreWishlistItem(restoreBtn.dataset.restoreWish);
      return;
    }
    const delBtn = e.target.closest("[data-delete-wish]");
    if (delBtn) {
      await deleteWishlistItem(delBtn.dataset.deleteWish);
    }
  });

  // Modal close buttons + backdrop click + Escape key
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll(".modal-backdrop").forEach((bd) => {
    bd.addEventListener("click", (e) => {
      if (e.target === bd) closeModal(bd.id);
    });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((m) => closeModal(m.id));
    }
  });

  // Expense modal quick amount presets & pills
  $("amountPresetRow").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-preset]");
    if (!btn) return;
    $("expenseAmountInput").value = btn.dataset.preset;
    $("expenseAmountInput").focus();
  });
  $("expenseCategoryPills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-exp-cat]");
    if (!btn) return;
    state.formExpenseCategory = btn.dataset.expCat;
    syncModalPillSelection();
  });
  $("expenseNoteInput").addEventListener("input", updateNoteCounter);

  $("expenseForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const amount = Number($("expenseAmountInput").value);
    if (!Number.isFinite(amount) || amount <= 0) {
      showToast("Enter an amount greater than ₹0.");
      return;
    }
    const editId = $("expenseEditId").value || null;
    const date = $("expenseDateInput").value || todayStr();
    const note = $("expenseNoteInput").value;
    const btn = $("saveExpenseBtn");
    btn.disabled = true;
    try {
      await saveExpense({ amount, category: state.formExpenseCategory, note, date }, editId);
      state.selectedMonth = monthKeyFromDate(date);
      closeModal("expenseModal");
      showToast(editId ? "Expense updated" : `Logged ${formatINR(amount)}`);
    } catch (err) {
      console.error(err);
      showToast("Failed to save expense.");
    } finally {
      btn.disabled = false;
    }
  });

  $("deleteExpenseBtn").addEventListener("click", async () => {
    const id = $("expenseEditId").value;
    if (!id) return;
    closeModal("expenseModal");
    await deleteExpense(id);
  });

  // Wishlist modal pills & submit
  $("wishPlatformPills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-wish-platform]");
    if (!btn) return;
    state.formWishPlatform = btn.dataset.wishPlatform;
    syncModalPillSelection();
  });
  $("wishPriorityPills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-wish-priority]");
    if (!btn) return;
    state.formWishPriority = btn.dataset.wishPriority;
    syncModalPillSelection();
  });
  $("wishCategoryPills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-wish-cat]");
    if (!btn) return;
    state.formWishCategory = btn.dataset.wishCat;
    syncModalPillSelection();
  });

  $("wishlistForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("wishNameInput").value.trim();
    const price = Number($("wishPriceInput").value) || 0;
    const rawUrl = $("wishUrlInput").value.trim();
    if (!name) {
      showToast("Enter a product name.");
      return;
    }
    const url = rawUrl ? safeHttpUrl(rawUrl) : "";
    if (rawUrl && !url) {
      showToast("Link must start with https:// or http://");
      return;
    }
    const editId = $("wishlistEditId").value || null;
    const btn = $("saveWishBtn");
    btn.disabled = true;
    try {
      await saveWishlistItem(
        {
          name,
          price,
          platform: state.formWishPlatform,
          priority: state.formWishPriority,
          category: state.formWishCategory,
          url
        },
        editId
      );
      closeModal("wishlistModal");
      showToast(editId ? "Wishlist updated" : "Saved to wishlist");
    } catch (err) {
      console.error(err);
      showToast("Failed to save wishlist item.");
    } finally {
      btn.disabled = false;
    }
  });

  $("deleteWishBtn").addEventListener("click", async () => {
    const id = $("wishlistEditId").value;
    if (!id) return;
    closeModal("wishlistModal");
    await deleteWishlistItem(id);
  });

  // Allowance modal
  $("allowanceModeSet").addEventListener("click", () => setAllowanceModeUI("set"));
  $("allowanceModeTopUp").addEventListener("click", () => setAllowanceModeUI("topup"));
  $("allowancePresetRow").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-allowance]");
    if (!btn) return;
    const add = Number(btn.dataset.allowance);
    const cur = Number($("allowanceAmountInput").value) || 0;
    $("allowanceAmountInput").value = String(cur + add);
  });
  $("allowanceForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const val = Math.max(0, Number($("allowanceAmountInput").value) || 0);
    const mk = state.selectedMonth;
    if (state.allowanceModalMode === "topup") {
      const next = getMonthAllowance(mk) + val;
      await saveMonthAllowance(mk, next, false);
      showToast(`Added ${formatINR(val)} to allowance`);
    } else {
      await saveMonthAllowance(mk, val, $("saveAsDefaultCheckbox").checked);
      showToast(`Allowance set to ${formatINR(val)}`);
    }
    closeModal("allowanceModal");
  });

  // Summary modal actions
  $("copyReportBtn").addEventListener("click", copyMonthlyReport);
  $("exportMonthCsvBtn").addEventListener("click", () => exportCSV(state.selectedMonth));

  $("carryForwardCheckbox").addEventListener("change", (e) => {
    const summary = computeMonthSummary(state.selectedMonth);
    const base = state.settings.defaultAllowance || summary.allowance || 0;
    const carry = Math.max(0, summary.remaining);
    $("nextMonthAllowanceInput").value = String(e.target.checked ? base + carry : base);
  });

  $("startNewMonthBtn").addEventListener("click", async () => {
    const nextAllow = Math.max(0, Number($("nextMonthAllowanceInput").value) || 0);
    await archiveAndStartNewMonth(state.selectedMonth, nextAllow);
  });

  $("resetCurrentMonthBtn").addEventListener("click", async () => {
    const mk = state.selectedMonth;
    if (!confirm(`Clear all expenses logged in ${formatMonthLabel(mk, true)}? This cannot be undone.`)) return;
    const nextAllow = Math.max(0, Number($("nextMonthAllowanceInput").value) || 0);
    await resetMonthEntries(mk, nextAllow);
  });

  // Settings actions
  $("settingsAuthActionBtn").addEventListener("click", async () => {
    if (state.mode === "cloud" && state.fb && state.user) {
      clearFirestoreListeners();
      await state.fb.authMod.signOut(state.fb.auth);
      state.user = null;
      state.expenses = [];
      state.wishlist = [];
      showAuthScreen();
    } else if (state.fb) {
      localStorage.setItem(MODE_PREF_KEY, "cloud");
      showAuthScreen();
    } else {
      $("firebaseSetupSection").scrollIntoView({ behavior: "smooth" });
      $("firebaseConfigTextarea").focus();
    }
  });

  $("migrateLocalBtn").addEventListener("click", async () => {
    try {
      await migrateLocalDataToCloud();
    } catch (err) {
      console.error(err);
      showToast("Migration failed — check Firestore rules.");
    }
  });

  $("saveDefaultAllowanceBtn").addEventListener("click", async () => {
    const val = Math.max(0, Number($("defaultAllowanceInput").value) || 0);
    await saveDefaultAllowance(val);
    showToast(`Default allowance saved (${formatINR(val)})`);
  });

  $("exportJsonBtn").addEventListener("click", exportJSON);
  $("exportCsvBtn").addEventListener("click", () => exportCSV(null));
  $("importJsonInput").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (file) await importJSONFile(file);
    e.target.value = "";
  });

  $("saveFirebaseConfigBtn").addEventListener("click", () => {
    const raw = $("firebaseConfigTextarea").value.trim();
    try {
      const parsed = JSON.parse(raw);
      if (!isValidFirebaseConfig(parsed)) {
        showToast("Config must include apiKey, authDomain, projectId, and appId.");
        return;
      }
      saveFirebaseConfigOverride(parsed);
      localStorage.setItem(MODE_PREF_KEY, "cloud");
      showToast("Config saved — reloading…");
      setTimeout(() => location.reload(), 500);
    } catch {
      showToast("Invalid JSON. Paste the JSON object directly.");
    }
  });

  $("clearFirebaseConfigBtn").addEventListener("click", () => {
    clearFirebaseConfigOverride();
    showToast("Saved browser config cleared — reloading…");
    setTimeout(() => location.reload(), 500);
  });

  $("copyRulesBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(FIRESTORE_RULES_TEXT);
      showToast("Firestore rules copied");
    } catch {
      showToast("Copy blocked by browser.");
    }
  });

  $("clearLocalDataBtn").addEventListener("click", () => {
    if (!confirm("Erase all local PocketVault data stored in this browser? Cloud data in Firebase will NOT be affected.")) return;
    localStorage.removeItem(LOCAL_DATA_KEY);
    if (state.mode === "local") {
      state.expenses = [];
      state.wishlist = [];
      state.settings = { defaultAllowance: 0, months: {}, archives: {} };
      renderExpenses();
      renderWishlist();
      renderSettings();
    }
    showToast("Local browser data cleared");
  });
}

/* ==========================================================================
   Service Worker Registration & Bootstrap
   ========================================================================== */

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const isSecure =
    location.protocol === "https:" ||
    location.hostname === "localhost" ||
    location.hostname === "127.0.0.1";
  if (!isSecure) return;
  navigator.serviceWorker.register("./sw.js").catch((err) => {
    console.warn("SW registration skipped:", err);
  });
}

function handleShortcutParams() {
  const params = new URLSearchParams(location.search);
  const action = params.get("action");
  if (action === "add-expense") {
    switchTab("expenses");
    openExpenseModal();
  } else if (action === "add-wishlist") {
    switchTab("wishlist");
    openWishlistModal();
  }
}

async function init() {
  buildModalPills();
  bindEvents();
  registerServiceWorker();

  const { config, source } = getActiveFirebaseConfig();
  state.fbConfigSource = source;

  const pref = localStorage.getItem(MODE_PREF_KEY);

  if (config) {
    try {
      state.fb = await loadFirebase(config);
      state.fb.authMod.onAuthStateChanged(state.fb.auth, (user) => {
        if (user) {
          state.user = user;
          localStorage.setItem(MODE_PREF_KEY, "cloud");
          showAppShell("cloud");
          startFirestoreSync();
          handleShortcutParams();
        } else {
          clearFirestoreListeners();
          state.user = null;
          if (localStorage.getItem(MODE_PREF_KEY) === "local") {
            const local = readLocalData();
            state.expenses = local.expenses;
            state.wishlist = local.wishlist;
            state.settings = dataOrDefault(local.settings);
            showAppShell("local");
            handleShortcutParams();
          } else {
            showAuthScreen();
          }
        }
      });
      return;
    } catch (err) {
      console.error("Firebase init failed:", err);
      showToast("Could not connect to Firebase — opened Local Mode.");
    }
  }

  // No valid firebaseConfig yet (placeholder untouched)
  if (pref === "local") {
    const local = readLocalData();
    state.expenses = local.expenses;
    state.wishlist = local.wishlist;
    state.settings = dataOrDefault(local.settings);
    showAppShell("local");
    handleShortcutParams();
  } else {
    showAuthScreen();
  }
}

function dataOrDefault(s) {
  return {
    defaultAllowance: Number(s?.defaultAllowance) || 0,
    months: s?.months && typeof s.months === "object" ? s.months : {},
    archives: s?.archives && typeof s.archives === "object" ? s.archives : {}
  };
}

init();
