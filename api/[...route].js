import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createHmac, timingSafeEqual } from "node:crypto";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getDatabase } from "firebase-admin/database";
import { google } from "googleapis";

const app = express();
app.disable("x-powered-by");
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",").map((value) => value.trim()).filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin is not allowed by CORS"));
  },
  methods: ["GET", "POST", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));
app.use(express.json({ limit: "32kb" }));
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false }));

let services;
function getServices() {
  if (services) return services;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw Object.assign(new Error("Backend Firebase service account is not configured"), { status: 503 });
  const serviceAccount = JSON.parse(raw);
  const firebaseApp = getApps()[0] || initializeApp({
    credential: cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DATABASE_URL,
  });
  services = { auth: getAuth(firebaseApp), db: getDatabase(firebaseApp) };
  return services;
}

const adminUids = new Set((process.env.ADMIN_UIDS || "").split(",").map((v) => v.trim()).filter(Boolean));
const campus = {
  latitude: Number(process.env.CAMPUS_LATITUDE || 19.0458),
  longitude: Number(process.env.CAMPUS_LONGITUDE || 73.0149),
  radius: Number(process.env.CAMPUS_RADIUS_METERS || 100),
};
const qrSecret = () => {
  const secret = process.env.QR_TOKEN_SECRET;
  if (!secret || secret.length < 32) throw Object.assign(new Error("QR_TOKEN_SECRET must contain at least 32 characters"), { status: 503 });
  return secret;
};
const signQr = (lectureId, expiresAt) => createHmac("sha256", qrSecret()).update(`${lectureId}.${expiresAt}`).digest("hex");
const safeEqual = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
};
const makeQrData = (lecture) => ({
  lectureId: lecture.id,
  subject: lecture.subject,
  semester: lecture.semester,
  teacherId: lecture.teacherId,
  timestamp: Date.now(),
  expiresAt: lecture.expiresAt,
  token: signQr(lecture.id, lecture.expiresAt),
});
const distanceMeters = (lat1, lon1, lat2, lon2) => {
  const rad = (value) => value * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const match = header.match(/^Bearer (.+)$/i);
    if (!match) return res.status(401).json({ error: "Authentication required" });
    const { auth, db } = getServices();
    const decoded = await auth.verifyIdToken(match[1]);
    const snapshot = await db.ref(`users/${decoded.uid}`).get();
    const profile = snapshot.val();
    if (!profile || !["student", "teacher", "admin"].includes(profile.role)) {
      return res.status(403).json({ error: "A valid application profile is required" });
    }
    req.identity = decoded;
    req.profile = { ...profile, uid: decoded.uid };
    req.services = { auth, db };
    next();
  } catch (error) {
    console.error("Authentication failed:", error.message);
    res.status(401).json({ error: "Invalid or expired authentication token" });
  }
}
const requireRole = (...roles) => (req, res, next) => {
  const admin = req.identity?.admin === true || adminUids.has(req.identity?.uid);
  if (!admin && !roles.includes(req.profile?.role)) return res.status(403).json({ error: "Insufficient permissions" });
  next();
};
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "smart-attendance-api" }));
app.get("/api/me", authenticate, (req, res) => res.json({
  uid: req.identity.uid, role: req.profile.role, name: req.profile.name || "", email: req.profile.email || "",
}));

app.post("/api/lectures", authenticate, requireRole("teacher"), asyncRoute(async (req, res) => {
  const { subject, semester, enforceLocation = true } = req.body || {};
  if (typeof subject !== "string" || !subject.trim() || !Number.isInteger(Number(semester)) || Number(semester) < 1 || Number(semester) > 6) {
    return res.status(400).json({ error: "A valid subject and semester (1–6) are required" });
  }
  const subjects = Array.isArray(req.profile.subjects) ? req.profile.subjects : [];
  if (!subjects.includes(subject)) return res.status(403).json({ error: "You are not assigned to teach this subject" });
  const { db } = req.services;
  const lectureRef = db.ref("lectures").push();
  const lectureId = lectureRef.key;
  const lecture = {
    teacherId: req.identity.uid,
    teacherName: req.profile.name || req.identity.name || "Teacher",
    subject: subject.trim(),
    semester: Number(semester),
    timestamp: new Date().toISOString(),
    active: true,
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    enforceLocation: enforceLocation !== false,
  };
  await lectureRef.set(lecture);
  res.status(201).json({ lectureId, qrData: makeQrData({ ...lecture, id: lectureId }) });
}));

app.patch("/api/lectures/:id/end", authenticate, requireRole("teacher"), asyncRoute(async (req, res) => {
  const ref = req.services.db.ref(`lectures/${req.params.id}`);
  const snap = await ref.get();
  if (!snap.exists()) return res.status(404).json({ error: "Lecture not found" });
  if (snap.child("teacherId").val() !== req.identity.uid) return res.status(403).json({ error: "You do not own this lecture" });
  await ref.child("active").set(false);
  res.json({ ok: true });
}));

app.patch("/api/lectures/:id/refresh", authenticate, requireRole("teacher"), asyncRoute(async (req, res) => {
  const ref = req.services.db.ref(`lectures/${req.params.id}`);
  const snap = await ref.get();
  if (!snap.exists()) return res.status(404).json({ error: "Lecture not found" });
  const lecture = snap.val();
  if (lecture.teacherId !== req.identity.uid) return res.status(403).json({ error: "You do not own this lecture" });
  if (!lecture.active) return res.status(409).json({ error: "This lecture has ended" });
  lecture.expiresAt = new Date(Date.now() + 120_000).toISOString();
  await ref.child("expiresAt").set(lecture.expiresAt);
  res.json({ qrData: makeQrData({ ...lecture, id: req.params.id }) });
}));

app.post("/api/attendance/mark", authenticate, requireRole("student"), asyncRoute(async (req, res) => {
  const { qrData, location } = req.body || {};
  if (!qrData || typeof qrData.lectureId !== "string" || typeof qrData.expiresAt !== "string" ||
      !safeEqual(qrData.token, signQr(qrData.lectureId, qrData.expiresAt))) {
    return res.status(400).json({ error: "Invalid QR signature. Ask your teacher to refresh the code." });
  }
  const lat = Number(location?.latitude), lng = Number(location?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ error: "Valid location coordinates are required" });
  }

  const { db } = req.services;
  const lectureRef = db.ref(`lectures/${qrData.lectureId}`);
  const lectureSnap = await lectureRef.get();
  if (!lectureSnap.exists()) return res.status(404).json({ error: "Lecture not found" });
  const lecture = lectureSnap.val();
  if (!lecture.active) return res.status(409).json({ error: "Lecture has ended" });
  const expiry = new Date(lecture.expiresAt).getTime();
  if (!Number.isFinite(expiry) || Date.now() > expiry || qrData.expiresAt !== lecture.expiresAt) {
    return res.status(410).json({ error: "QR code expired. Ask your teacher to refresh it." });
  }
  if (Number(req.profile.semester) !== Number(lecture.semester)) {
    return res.status(403).json({ error: `This lecture is for Semester ${lecture.semester}` });
  }
  let verifiedOnCampus = false;
  if (lecture.enforceLocation !== false) {
    const distance = distanceMeters(lat, lng, campus.latitude, campus.longitude);
    if (distance > campus.radius) return res.status(403).json({ error: `You must be on campus. Distance: ${Math.round(distance)}m.` });
    verifiedOnCampus = true;
  }

  const now = new Date().toISOString();
  const record = {
    studentId: req.identity.uid,
    studentName: req.profile.name || req.identity.name || "Student",
    studentEmail: req.profile.email || req.identity.email || "",
    rollNumber: req.profile.rollNumber || "",
    division: req.profile.division || "",
    markedAt: now,
    location: { latitude: lat, longitude: lng, verifiedOnCampus, enforcementEnabled: lecture.enforceLocation !== false },
  };
  const attendanceRef = lectureRef.child(`students/${req.identity.uid}`);
  const result = await attendanceRef.transaction((current) => current === null ? record : undefined);
  if (!result.committed) return res.status(409).json({ error: "Attendance has already been marked for this lecture" });

  await db.ref().update({
    [`studentAttendance/${req.identity.uid}/${qrData.lectureId}`]: {
      subject: lecture.subject,
      semester: lecture.semester,
      teacherId: lecture.teacherId,
      teacherName: lecture.teacherName || "",
      timestamp: now,
      lectureDate: lecture.timestamp,
      rollNumber: req.profile.rollNumber || "",
      division: req.profile.division || "",
      location: record.location,
    },
  });
  res.status(201).json({ ok: true, subject: lecture.subject, verifiedOnCampus });
}));

app.get("/api/attendance/recent", authenticate, requireRole("student"), asyncRoute(async (req, res) => {
  const snap = await req.services.db.ref(`studentAttendance/${req.identity.uid}`).get();
  const data = snap.val() || {};
  const scans = Object.entries(data).map(([lectureId, value]) => ({
    lectureId, subject: value.subject || "Unknown", timestamp: value.timestamp || "",
    teacherName: value.teacherName || "Unknown Teacher",
  })).sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()).slice(0, 5);
  res.json({ scans });
}));

app.post("/api/integrations/sheets", authenticate, requireRole("student"), asyncRoute(async (req, res) => {
  const { lectureId } = req.body || {};
  if (typeof lectureId !== "string") return res.status(400).json({ error: "lectureId is required" });
  const rawCredentials = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!rawCredentials) return res.status(503).json({ error: "Google Sheets integration is not configured" });
  const { db } = req.services;
  const lectureSnap = await db.ref(`lectures/${lectureId}`).get();
  const attendanceSnap = await db.ref(`lectures/${lectureId}/students/${req.identity.uid}`).get();
  if (!lectureSnap.exists() || !attendanceSnap.exists()) return res.status(404).json({ error: "Attendance record not found" });
  const lecture = lectureSnap.val();
  const settingsSnap = await db.ref(`teacherSettings/${lecture.teacherId}`).get();
  const sheetUrl = settingsSnap.val()?.googleSheetUrl;
  const match = typeof sheetUrl === "string" && sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!match) return res.status(404).json({ error: "Teacher has not configured a valid Google Sheet" });
  const credentials = JSON.parse(rawCredentials);
  const auth = new google.auth.JWT({ email: credentials.client_email, key: credentials.private_key, scopes: ["https://www.googleapis.com/auth/spreadsheets"] });
  const sheets = google.sheets({ version: "v4", auth });
  const marked = attendanceSnap.val();
  await sheets.spreadsheets.values.append({
    spreadsheetId: match[1], range: "Sheet1!A:H", valueInputOption: "USER_ENTERED",
    requestBody: { values: [[new Date(marked.markedAt).toLocaleDateString("en-IN"), new Date(marked.markedAt).toLocaleTimeString("en-IN"), lecture.subject, String(lecture.semester), marked.studentName, marked.rollNumber || "", marked.division || "", marked.location ? `${marked.location.latitude}, ${marked.location.longitude}` : ""]] },
  });
  res.json({ ok: true });
}));

app.post("/api/devices/register", authenticate, requireRole("student"), asyncRoute(async (req, res) => {
  const { deviceId, description, userAgent, screenResolution, timezone, language, platform } = req.body || {};
  if (typeof deviceId !== "string" || deviceId.length < 16 || deviceId.length > 256) return res.status(400).json({ error: "Invalid device fingerprint" });
  const deviceRef = req.services.db.ref("devices/" + req.identity.uid);
  const existing = await deviceRef.get();
  const now = new Date().toISOString();
  if (!existing.exists()) {
    await deviceRef.set({ deviceId, description: String(description || "").slice(0, 200), userAgent: String(userAgent || "").slice(0, 500), screenResolution: String(screenResolution || ""), timezone: String(timezone || ""), language: String(language || ""), platform: String(platform || ""), registeredAt: now, lastLoginAt: now });
    return res.status(201).json({ ok: true, registeredNow: true });
  }
  const saved = existing.val();
  if (saved.deviceId !== deviceId) {
    const logRef = req.services.db.ref("deviceMismatchLogs/" + req.identity.uid).push();
    await logRef.set({ attemptedDeviceId: deviceId, registeredDeviceId: saved.deviceId || "", description: String(description || "").slice(0, 200), userAgent: String(userAgent || "").slice(0, 500), timestamp: now, studentName: req.profile.name || "", studentEmail: req.profile.email || "", rollNumber: req.profile.rollNumber || "" });
    return res.status(403).json({ error: "This device is not registered. Contact your teacher or administrator to reset your device." });
  }
  await deviceRef.child("lastLoginAt").set(now);
  res.json({ ok: true, registeredNow: false });
}));

app.get("/api/attendance/history", authenticate, requireRole("student"), asyncRoute(async (req, res) => {
  const db = req.services.db;
  const [attendanceSnap, lecturesSnap] = await Promise.all([
    db.ref("studentAttendance/" + req.identity.uid).get(),
    db.ref("lectures").get(),
  ]);
  const recordsData = attendanceSnap.val() || {};
  const lectures = lecturesSnap.val() || {};
  const currentRecords = Object.entries(recordsData).filter(([, record]) => Number(record.semester) === Number(req.profile.semester));
  const subjectMap = {};
  for (const lecture of Object.values(lectures)) {
    if (Number(lecture.semester) !== Number(req.profile.semester)) continue;
    const subject = lecture.subject || "Unknown";
    if (!subjectMap[subject]) subjectMap[subject] = { attended: 0, total: 0 };
    subjectMap[subject].total += 1;
  }
  const records = currentRecords.map(([lectureId, record]) => {
    const subject = record.subject || "Unknown";
    if (!subjectMap[subject]) subjectMap[subject] = { attended: 0, total: 0 };
    subjectMap[subject].attended += 1;
    const date = new Date(record.timestamp || Date.now());
    return { lectureId, date: date.toLocaleDateString("en-IN", { month: "short", day: "numeric", year: "numeric" }), subject, status: "present", time: date.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }), teacherName: record.teacherName || "Unknown" };
  }).sort((a,b) => new Date(b.date + " " + b.time).getTime() - new Date(a.date + " " + a.time).getTime());
  const subjectStats = Object.entries(subjectMap).map(([name, value]) => ({ name, attended: value.attended, total: value.total, percentage: value.total ? Math.round(value.attended / value.total * 100) : 0 }));
  res.json({ records, subjectStats });
}));

app.get("/api/attendance/summary", authenticate, requireRole("student"), asyncRoute(async (req, res) => {
  const db = req.services.db;
  const [attendanceSnap, lecturesSnap] = await Promise.all([
    db.ref("studentAttendance/" + req.identity.uid).get(),
    db.ref("lectures").get(),
  ]);
  const records = attendanceSnap.val() || {};
  const lectures = lecturesSnap.val() || {};
  const semester = Number(req.profile.semester);
  const currentRecords = Object.entries(records).filter(([, record]) => Number(record.semester) === semester);
  const totalClasses = Object.values(lectures).filter((lecture) => Number(lecture.semester) === semester).length;
  const activities = currentRecords.map(([lectureId, record]) => ({ lectureId, subject: record.subject || "Unknown", timestamp: record.timestamp || "", teacherName: record.teacherName || "Unknown" }))
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()).slice(0, 4);
  const classesAttended = currentRecords.length;
  res.json({ classesAttended, totalClasses, attendancePercentage: totalClasses ? Math.round(classesAttended / totalClasses * 100) : 0, recentActivity: activities });
}));

app.post("/api/devices/mismatch", authenticate, requireRole("student"), asyncRoute(async (req, res) => {
  const { attemptedDeviceId, registeredDeviceId, description, userAgent } = req.body || {};
  if (typeof attemptedDeviceId !== "string" || typeof registeredDeviceId !== "string") return res.status(400).json({ error: "Device identifiers are required" });
  const ref = req.services.db.ref("deviceMismatchLogs/" + req.identity.uid).push();
  await ref.set({
    attemptedDeviceId, registeredDeviceId,
    description: typeof description === "string" ? description.slice(0, 200) : "",
    userAgent: typeof userAgent === "string" ? userAgent.slice(0, 500) : "",
    timestamp: new Date().toISOString(),
    studentName: req.profile.name || "",
    studentEmail: req.profile.email || "",
    rollNumber: req.profile.rollNumber || "",
  });
  res.status(201).json({ ok: true });
}));

app.post("/api/admin/teachers/:uid", authenticate, asyncRoute(async (req, res) => {
  const isAdmin = req.identity.admin === true || adminUids.has(req.identity.uid);
  if (!isAdmin) return res.status(403).json({ error: "Administrator access required" });
  const { name, subjects } = req.body || {};
  if (typeof name !== "string" || !name.trim() || !Array.isArray(subjects) || subjects.length === 0 || subjects.some((s) => typeof s !== "string")) {
    return res.status(400).json({ error: "Teacher name and assigned subjects are required" });
  }
  const target = await req.services.auth.getUser(req.params.uid);
  const profile = {
    name: name.trim(), email: target.email || "", role: "teacher",
    subjects: [...new Set(subjects)], department: "BCA",
    createdAt: new Date().toISOString(), provisionedBy: req.identity.uid,
  };
  await req.services.db.ref(`users/${req.params.uid}`).set(profile);
  await req.services.auth.setCustomUserClaims(req.params.uid, { ...(target.customClaims || {}), role: "teacher" });
  res.status(201).json({ ok: true, uid: req.params.uid, role: "teacher" });
}));

app.post("/api/admin/devices/:uid/reset", authenticate, asyncRoute(async (req, res) => {
  const isAdmin = req.identity.admin === true || adminUids.has(req.identity.uid);
  if (!isAdmin) return res.status(403).json({ error: "Administrator access required" });
  await req.services.db.ref(`devices/${req.params.uid}`).remove();
  res.json({ ok: true });
}));

app.use((error, _req, res, _next) => {
  console.error("API error:", error.message);
  const status = Number(error.status) || 500;
  res.status(status).json({ error: status >= 500 ? "Server error" : error.message });
});

export default app;
