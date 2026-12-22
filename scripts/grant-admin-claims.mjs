import { initializeApp, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getDatabase } from "firebase-admin/database";

const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
const databaseURL = process.env.FIREBASE_DATABASE_URL;
const ids = (process.env.ADMIN_UIDS || "").split(",").map((v) => v.trim()).filter(Boolean);
if (!raw || !databaseURL || ids.length === 0) {
  throw new Error("Set FIREBASE_SERVICE_ACCOUNT_JSON, FIREBASE_DATABASE_URL and ADMIN_UIDS");
}
const app = initializeApp({ credential: cert(JSON.parse(raw)), databaseURL });
const auth = getAuth(app);
const db = getDatabase(app);

for (const uid of ids) {
  const user = await auth.getUser(uid);
  await auth.setCustomUserClaims(uid, { ...(user.customClaims || {}), admin: true, role: "admin" });
  await db.ref(`users/${uid}`).update({
    name: user.displayName || user.email || "Administrator",
    email: user.email || "",
    role: "admin",
    updatedAt: new Date().toISOString(),
  });
  console.log(`Granted admin claim and profile role to ${uid}`);
}
