/**
 * PocketVault — Firebase Configuration
 *
 * STEP 1: Create a project at https://console.firebase.google.com
 * STEP 2: Add a Web App (</>) and copy its firebaseConfig object below.
 * STEP 3: Enable Authentication -> Google and/or Email/Password.
 * STEP 4: Create Cloud Firestore and paste the rules from firestore.rules.
 *
 * Leave the placeholder values untouched to use PocketVault immediately
 * in Local-Only / Demo Mode until you are ready to connect cloud sync.
 *
 * You can also paste your firebaseConfig JSON inside the app's Settings tab
 * without editing this file.
 */
export const DEFAULT_FIREBASE_CONFIG = {
  apiKey: "PASTE_YOUR_API_KEY",
  authDomain: "PASTE_YOUR_PROJECT.firebaseapp.com",
  projectId: "PASTE_YOUR_PROJECT_ID",
  storageBucket: "PASTE_YOUR_PROJECT.firebasestorage.app",
  messagingSenderId: "PASTE_YOUR_SENDER_ID",
  appId: "PASTE_YOUR_APP_ID"
};

const OVERRIDE_KEY = "pocketvault_firebase_config_v1";

/**
 * Returns true if the config object contains real Firebase credentials
 * (not the placeholder template values above).
 */
export function isValidFirebaseConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return false;
  const required = ["apiKey", "authDomain", "projectId", "appId"];
  return required.every((key) => {
    const val = typeof cfg[key] === "string" ? cfg[key].trim() : "";
    return val.length > 5 && !val.includes("PASTE_YOUR_");
  });
}

/**
 * Resolves the active Firebase config:
 *   1. User-saved override in Settings (localStorage), if valid.
 *   2. DEFAULT_FIREBASE_CONFIG above, if valid.
 *   3. null (triggers Local-Only / Demo Mode option).
 */
export function getActiveFirebaseConfig() {
  try {
    const saved = localStorage.getItem(OVERRIDE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (isValidFirebaseConfig(parsed)) {
        return { config: parsed, source: "localStorage" };
      }
    }
  } catch {
    // Ignore malformed saved JSON
  }

  if (isValidFirebaseConfig(DEFAULT_FIREBASE_CONFIG)) {
    return { config: DEFAULT_FIREBASE_CONFIG, source: "file" };
  }

  return { config: null, source: "none" };
}

export function saveFirebaseConfigOverride(cfg) {
  localStorage.setItem(OVERRIDE_KEY, JSON.stringify(cfg));
}

export function clearFirebaseConfigOverride() {
  localStorage.removeItem(OVERRIDE_KEY);
}
