const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || 'AIzaSyC2F187ZSGxrJGiSL8hniGJ4uxZwshykPc',
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || 'web3-jobs-aggregator.firebaseapp.com',
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'web3-jobs-aggregator',
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || 'web3-jobs-aggregator.firebasestorage.app',
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '227783834156',
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || '1:227783834156:web:d4c85206293ad792f5ef89',
};

export const FIREBASE_PROJECT_ID = firebaseConfig.projectId;

const FIREBASE_APP_CDN = 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
const FIREBASE_AUTH_CDN = 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';

export interface FirebaseAuthUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  metadata?: { creationTime?: string };
  getIdToken: () => Promise<string>;
  delete: () => Promise<void>;
}

type FirebaseCtx = { appMod: any; authMod: any; auth: any };

let cachedCtx: FirebaseCtx | null = null;
let cachedPromise: Promise<FirebaseCtx | null> | null = null;

async function loadFirebaseClient(): Promise<FirebaseCtx | null> {
  if (typeof window === 'undefined') return null;
  if (cachedCtx) return cachedCtx;
  if (!cachedPromise) {
    cachedPromise = (async () => {
      const [appMod, authMod] = await Promise.all([
        import(/* webpackIgnore: true */ FIREBASE_APP_CDN),
        import(/* webpackIgnore: true */ FIREBASE_AUTH_CDN),
      ]);
      const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(firebaseConfig);
      const auth = authMod.getAuth(app);
      cachedCtx = { appMod, authMod, auth };
      return cachedCtx;
    })().catch((err) => {
      cachedPromise = null;
      throw err;
    });
  }
  return cachedPromise;
}

/** Eagerly load Firebase Auth CDN modules so button clicks can open popups synchronously. */
export function preloadFirebaseClient(): void {
  if (typeof window === 'undefined' || cachedCtx) return;
  loadFirebaseClient().catch(() => {});
}

export async function signInWithFirebaseGoogle(): Promise<FirebaseAuthUser | null> {
  if (typeof window === 'undefined') throw new Error('Browser environment required');
  // When Firebase is already preloaded, invoke signInWithPopup synchronously in
  // the click turn (zero await beforehand) so Safari/iOS keeps user activation.
  let ctx = cachedCtx;
  let popupPromise: Promise<any>;
  if (ctx) {
    const provider = new ctx.authMod.GoogleAuthProvider();
    popupPromise = ctx.authMod.signInWithPopup(ctx.auth, provider);
  } else {
    ctx = await loadFirebaseClient();
    if (!ctx) throw new Error('Browser environment required');
    const provider = new ctx.authMod.GoogleAuthProvider();
    popupPromise = ctx.authMod.signInWithPopup(ctx.auth, provider);
  }

  try {
    const cred = await popupPromise;
    return cred.user as FirebaseAuthUser;
  } catch (err: any) {
    const code = String(err?.code || '');
    if (code === 'auth/popup-blocked') {
      // Fall back to redirect flow so users behind strict popup blockers can still sign in.
      const provider = new ctx.authMod.GoogleAuthProvider();
      await ctx.authMod.signInWithRedirect(ctx.auth, provider);
      return null;
    }
    throw err;
  }
}

export async function getFirebaseRedirectUser(): Promise<FirebaseAuthUser | null> {
  try {
    const ctx = await loadFirebaseClient();
    if (!ctx) return null;
    const cred = await ctx.authMod.getRedirectResult(ctx.auth);
    return (cred?.user as FirebaseAuthUser) || null;
  } catch {
    return null;
  }
}

export async function signInWithFirebaseCustomToken(
  customToken: string
): Promise<FirebaseAuthUser> {
  const ctx = await loadFirebaseClient();
  if (!ctx) throw new Error('Browser environment required');
  const cred = await ctx.authMod.signInWithCustomToken(ctx.auth, customToken);
  return cred.user as FirebaseAuthUser;
}

export async function onFirebaseAuthChange(
  cb: (user: FirebaseAuthUser | null) => void
): Promise<() => void> {
  try {
    const ctx = await loadFirebaseClient();
    if (!ctx) {
      cb(null);
      return () => {};
    }
    return ctx.authMod.onAuthStateChanged(ctx.auth, cb);
  } catch {
    cb(null);
    return () => {};
  }
}

export async function getFirebaseIdToken(): Promise<string | null> {
  try {
    const ctx = await loadFirebaseClient();
    const u = ctx?.auth?.currentUser;
    if (!u) return null;
    return await u.getIdToken();
  } catch {
    return null;
  }
}

export async function firebaseSignOut(): Promise<void> {
  try {
    const ctx = await loadFirebaseClient();
    if (ctx?.auth) await ctx.authMod.signOut(ctx.auth);
  } catch {
    // Ignore if not loaded
  }
}

export async function deleteCurrentFirebaseUser(): Promise<void> {
  const ctx = await loadFirebaseClient();
  const u = ctx?.auth?.currentUser;
  if (u) await u.delete();
}
