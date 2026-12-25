# PocketVault — Student Expense Tracker & Postponed Wishlist PWA

A fast, lightweight, zero-build, AMOLED dark-mode Progressive Web App (PWA) designed for students tracking monthly pocket money (₹ INR) and postponed shopping wishlists across devices with **Firebase v10+ Auth, Cloud Firestore real-time sync, and offline persistence (`persistentLocalCache`)**.

## Features

- **Ultra-Fast Expense Logging**: Floating `+` button and quick-log bar with numeric keypad focus, 1-tap amount chips (`₹20`–`₹500`), category pills (`Study`, `Essentials`, `Food`, `Fashion`, `Travel`, `Other`), optional 3-word note counter, and auto-filled local date.
- **Monthly Budget Bar**: Live **Remaining Balance**, **Allowance Received** (editable + `+₹` mid-month top-up), **Total Spent**, progress bar, and safe daily spending hint.
- **Month-End Summary & Reset**: SVG donut chart, category-wise breakdown, one-tap **Copy Report** (ready to share with parents on WhatsApp), month CSV export, and **Archive & Start Next Month** (with optional balance carry-forward).
- **Postponed Wishlist Vault**: Save product name, estimated ₹ price, platform pill (`Amazon`, `Flipkart`, `Myntra`, `Meesho`, `Offline`, `Other`), safe clickable URL, priority (`Urgent`, `Next Month`, `Someday`), and **one-tap "Bought"** action that atomically archives the item and logs it as a current-month expense (with **Undo**).
- **Firebase Auth + Offline Sync**: Google Sign-In and Email/Password auth, strict UID-scoped Firestore schema (`users/{uid}/expenses`, `users/{uid}/wishlist`, `users/{uid}/settings`), real-time `onSnapshot` listeners, and `persistentLocalCache` offline queueing.
- **Local Backup & PWA Install**: One-click **Export JSON / CSV**, **Import JSON Backup**, manifest + service worker with Android home-screen shortcuts, and pure `#000000` AMOLED styling.
- **Instant Local / Demo Mode**: Works immediately even before pasting Firebase credentials, with one-click migration to upload local entries to Firestore after sign-in.

---

## Firestore Data Structure

All documents are strictly scoped to the signed-in user's UID:

```text
users/{uid}/expenses/{expenseId}
users/{uid}/wishlist/{itemId}
users/{uid}/settings/general          # defaultAllowance
users/{uid}/settings/month_YYYY-MM    # monthly allowance
users/{uid}/settings/archive_YYYY-MM  # month-end snapshot
```

---

## Setup Step-by-Step

### 1. Create a Firebase Project
1. Go to [Firebase Console](https://console.firebase.google.com/) and create a free (Spark plan) project.
2. Click the **Web (`</>`)** icon to register a web app and copy the generated `firebaseConfig` object.

### 2. Plug in Your `firebaseConfig`
You have two options:
- **Permanent (recommended):** Open [`firebase-config.js`](./firebase-config.js) and replace the placeholder values inside `DEFAULT_FIREBASE_CONFIG`.
- **Quick browser override:** Open the app → **Settings** → **Firebase Config**, paste your JSON object, and tap **Save & Reload**.

### 3. Enable Authentication
1. In Firebase Console, open **Build → Authentication → Get started**.
2. Under **Sign-in method**, enable **Google** and/or **Email/Password**.
3. Under **Authentication → Settings → Authorized domains**, add your hosting domain:
   - `93763trainer.github.io` (for GitHub Pages)
   - `localhost` (already added by default for local testing)

### 4. Create Cloud Firestore & Apply Security Rules
1. Open **Build → Firestore Database → Create database** (choose `asia-south1` Mumbai for fast latency in India, and start in **production mode**).
2. Open the **Rules** tab, paste the exact contents of [`firestore.rules`](./firestore.rules) (also copyable inside the app's **Settings** tab), and click **Publish**:

```javascript
rules_version = '2';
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

    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

### 5. Host for Free

#### Option A: GitHub Pages (Zero Build Step)
This repository already has GitHub Pages enabled from `main`:
- Live URL: `https://93763trainer.github.io/Expense-Tracker/`
- Every push to `main` automatically deploys the app — all manifest, icon, CSS, JS, and service worker paths are relative (`./`) so subpath hosting works cleanly.

#### Option B: Firebase Hosting
```bash
npm install -g firebase-tools
firebase login
firebase init hosting   # public directory: "." | SPA rewrite: No | overwrite index.html: No
firebase deploy --only hosting
```

### 6. Install on Android
1. Open your live HTTPS URL (e.g. `https://93763trainer.github.io/Expense-Tracker/`) in **Chrome on Android**.
2. Tap the **Install** button in the top bar (or Settings), OR tap Chrome menu **⋮ → Add to Home screen / Install app**.
3. PocketVault pins to your home screen, opens full-screen in AMOLED black, and works even when offline.

---

## Local Development

```bash
python3 -m http.server 8080
# Open http://localhost:8080
```
