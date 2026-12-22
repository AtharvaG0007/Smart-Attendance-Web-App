import { initializeApp, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
const ids = (process.env.ADMIN_UIDS || "").split(",").map((v) => v.trim()).filter(Boolean);
if (!raw || ids.length === 0) throw new Error("Set FIREBASE_SERVICE_ACCOUNT_JSON and ADMIN_UIDS");
const app = initializeApp({ credential: cert(JSON.parse(raw)) });
const auth = getAuth(app);
for (const uid of ids) {
  const user = await auth.getUser(uid);
  await auth.setCustomUserClaims(uid, { ...(user.customClaims || {}), admin: true, role: "admin" });
  console.log(`Granted admin custom claim to ${uid}`);
}
