import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { ObjectId } from 'mongodb';
import { getDb, initDb } from './db.js';
import { startBridge, refreshBridgeProjects } from './mqttBridge.js';
import { initFcm, isFcmEnabled, sendToTokens } from './fcm.js';

dotenv.config();

const app = express();
app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
// Raised from the default 100kb so project/group photos (base64) fit in the body.
app.use(express.json({ limit: '3mb' }));

// --- Auth Helpers ---
function getJwtSecret() {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET env var required');
  return s;
}

async function findUserByEmail(db, email) {
  return db.collection('users').findOne({ email: email.toLowerCase() });
}

function issueToken(user) {
  const payload = { uid: user._id.toString(), email: user.email };
  return jwt.sign(payload, getJwtSecret(), { expiresIn: '30d' });
}

function getAdminEmails() {
  return (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// Re-fetches the user doc on every request (instead of trusting only the JWT
// payload) so an admin's change to role/permission/allowedGroupIds takes
// effect on the account's very next request, with no re-login needed.
async function authMiddleware(req, res, next) {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) return res.status(401).json({ ok: false, error: 'missing bearer token' });
    const token = auth.substring(7);
    const decoded = jwt.verify(token, getJwtSecret());
    const db = await getDb();
    let userDoc;
    try {
      userDoc = await db.collection('users').findOne({ _id: new ObjectId(decoded.uid) });
    } catch {
      userDoc = null;
    }
    if (!userDoc) return res.status(401).json({ ok: false, error: 'user not found' });
    const isAdmin = userDoc.role === 'admin' || getAdminEmails().includes(userDoc.email);
    req.user = {
      uid: decoded.uid,
      email: userDoc.email,
      role: isAdmin ? 'admin' : (userDoc.role === 'restricted' ? 'restricted' : 'user'),
      permission: userDoc.permission === 'write' ? 'write' : 'read',
      allowedGroupIds: Array.isArray(userDoc.allowedGroupIds) ? userDoc.allowedGroupIds : [],
      ownerUserId: typeof userDoc.ownerUserId === 'string' ? userDoc.ownerUserId : null,
    };
    return next();
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'invalid token' });
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ ok: false, error: 'admin access required' });
  return next();
}

// The userId whose data an account should read/write: its own uid, unless it's
// a restricted account, in which case it's the admin account it was created under.
function dataOwnerId(user) {
  return user.role === 'restricted' && user.ownerUserId ? user.ownerUserId : user.uid;
}

// --- Auth Routes ---
// Body: { email, password }
app.post('/signup', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password || password.length < 6) {
      return res.status(400).json({ ok: false, error: 'email and password (min 6 chars) required' });
    }
    const db = await getDb();
    const existing = await findUserByEmail(db, email);
    if (existing) return res.status(409).json({ ok: false, error: 'email already exists' });
    const passwordHash = await bcrypt.hash(password, 10);
    const userDoc = { email: email.toLowerCase(), passwordHash, createdAt: new Date() };
    const insertRes = await db.collection('users').insertOne(userDoc);
    // Optionally auto-login after signup
    const token = issueToken({ _id: insertRes.insertedId, email: userDoc.email });
    res.json({ ok: true, token });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ ok: false, error: 'email and password required' });
    const db = await getDb();
    const user = await findUserByEmail(db, email);
    if (!user) return res.status(401).json({ ok: false, error: 'invalid credentials' });
    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match) return res.status(401).json({ ok: false, error: 'invalid credentials' });
    const token = issueToken(user);
    res.json({ ok: true, token });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Simple token validation & user info
app.get('/me', authMiddleware, async (req, res) => {
  try {
    res.json({
      ok: true,
      user: {
        id: req.user.uid,
        email: req.user.email,
        role: req.user.role,
        permission: req.user.permission,
        allowedGroupIds: req.user.allowedGroupIds,
      },
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});
// Register a device token for FCM notifications
// Body: { token: string, projectId?: string }
app.post('/register-device', authMiddleware, async (req, res) => {
  try {
    const { token, projectId } = req.body || {};
    if (typeof token !== 'string' || !token) return res.status(400).json({ ok: false, error: 'token required' });
    const db = await getDb();
    // A device token belongs to whichever account is currently signed in on
    // it. Drop any registration of this same token left behind by a
    // different account that previously signed in on this device, so a
    // shared/test phone never gets notifications for an account it's no
    // longer logged into.
    await db.collection('devices').deleteMany({ token, userId: { $ne: req.user.uid } });
    const doc = {
      token,
      projectId: typeof projectId === 'string' && projectId ? projectId : null,
      userId: req.user.uid,
      updatedAt: new Date(),
    };
    await db.collection('devices').updateOne({ token, userId: req.user.uid }, { $set: doc }, { upsert: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// List device tokens for current user (diagnostics)
app.get('/devices', authMiddleware, async (req, res) => {
  try {
    const db = await getDb();
    const items = await db.collection('devices').find({ userId: req.user.uid }, { projection: { _id: 0 } }).toArray();
    res.json({ ok: true, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Prune duplicate device tokens for current user
app.post('/devices/prune', authMiddleware, async (req, res) => {
  try {
    const db = await getDb();
    const items = await db.collection('devices').find({ userId: req.user.uid }).toArray();
    const byToken = new Map();
    for (const d of items) {
      if (!d.token) continue;
      if (!byToken.has(d.token)) byToken.set(d.token, []);
      byToken.get(d.token).push(d);
    }
    let removed = 0;
    for (const [token, list] of byToken.entries()) {
      if (list.length > 1) {
        // Keep the most recent updatedAt (or arbitrary first) and remove the rest
        list.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
        const toRemove = list.slice(1);
        // Safer removal: delete all entries for this token+user and re-insert the latest one
        await db.collection('devices').deleteMany({ userId: req.user.uid, token });
        await db.collection('devices').insertOne({ ...list[0], _id: undefined });
        removed += toRemove.length;
      }
    }
    res.json({ ok: true, removed });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Send a one-off test push to the signed-in account's own registered
// devices, bypassing MQTT/threshold logic entirely -- lets any account
// (including read-only restricted ones) confirm notification delivery.
app.post('/notify-test', authMiddleware, async (req, res) => {
  try {
    if (!isFcmEnabled()) return res.status(503).json({ ok: false, error: 'FCM not configured on server' });
    const db = await getDb();
    const devices = await db.collection('devices').find({ userId: req.user.uid }, { projection: { _id: 0, token: 1 } }).toArray();
    const tokens = Array.from(new Set(devices.map(d => d.token).filter(Boolean)));
    if (!tokens.length) return res.status(404).json({ ok: false, error: 'No registered devices for this account' });
    const ts = new Date();
    const result = await sendToTokens(tokens, {
      data: {
        title: 'Test notification',
        body: `Sent to ${req.user.email || 'this account'} at ${ts.toLocaleTimeString()}`,
        projectId: 'test',
        projectName: 'Test',
        ts: ts.toISOString(),
        messageId: `test:${Date.now()}`,
      },
    }, { android: { collapseKey: 'test' } });
    if (!result.ok) return res.status(502).json({ ok: false, error: result.error });
    res.json({ ok: true, sentTo: tokens.length });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/health', async (req, res) => {
  try {
    const db = await getDb();
    const admin = db.admin();
    const info = await admin.serverStatus();
    res.json({ ok: true, info: { version: info.version } });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Lightweight ping that doesn't touch Mongo (good for uptime monitors)
app.get('/ping', (req, res) => {
  res.json({ ok: true, ts: new Date().toISOString() });
});

// Example route: list projects
app.get('/projects', authMiddleware, async (req, res) => {
  try {
    const db = await getDb();
    const filter = req.user.role === 'restricted'
      ? { userId: dataOwnerId(req.user), groupId: { $in: req.user.allowedGroupIds } }
      : { userId: req.user.uid };
    const items = await db.collection('projects').find(filter).limit(200).toArray();
    res.json({ ok: true, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Upsert a project (from app) so bridge can subscribe
// Body: {
//   id, name,
//   broker, port, topic, username?, password?,
//   storeHistory,
//   multiplier?, offset?, sensorType?, tankType?,
//   alertsEnabled?, alertLow?, alertHigh?, alertCooldownSec?, notifyOnRecover?,
//   alertHysteresisMeters?, noiseDeadbandMeters?
// }
app.post('/projects', authMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const id = body.id;
    if (typeof id !== 'string' || !id) return res.status(400).json({ ok: false, error: 'id required' });
    const db = await getDb();
    const ownerId = dataOwnerId(req.user);
    if (req.user.role === 'restricted') {
      if (req.user.permission !== 'write') return res.status(403).json({ ok: false, error: 'read-only account' });
      const groupId = typeof body.groupId === 'string' ? body.groupId.trim() : '';
      if (!groupId || !req.user.allowedGroupIds.includes(groupId)) {
        return res.status(403).json({ ok: false, error: 'groupId must be one of your allowed groups' });
      }
      const existing = await db.collection('projects').findOne({ id, userId: ownerId });
      if (existing && !req.user.allowedGroupIds.includes(existing.groupId)) {
        return res.status(403).json({ ok: false, error: 'not allowed to modify this project' });
      }
    }
    const doc = {
      id,
      name: body.name || '',
      broker: body.broker,
      port: Number(body.port || 1883),
      topic: body.topic,
      username: body.username || null,
      password: body.password || null,
      storeHistory: body.storeHistory === true,
      multiplier: typeof body.multiplier === 'number' ? body.multiplier : 1,
      offset: typeof body.offset === 'number' ? body.offset : 0,
      sensorType: body.sensorType,
      tankType: body.tankType,
      alertsEnabled: body.alertsEnabled === true,
      alertLow: (typeof body.alertLow === 'number') ? body.alertLow : null,
      alertHigh: (typeof body.alertHigh === 'number') ? body.alertHigh : null,
      alertCooldownSec: Number.isFinite(body.alertCooldownSec) ? Number(body.alertCooldownSec) : 1800, // default 30m
      notifyOnRecover: body.notifyOnRecover === true,
      alertHysteresisMeters: (typeof body.alertHysteresisMeters === 'number' && body.alertHysteresisMeters >= 0)
        ? body.alertHysteresisMeters
        : null,
      noiseDeadbandMeters: (typeof body.noiseDeadbandMeters === 'number' && body.noiseDeadbandMeters >= 0)
        ? body.noiseDeadbandMeters
        : null,
      // --- Extended persisted fields for cross-device sync (optional on POST) ---
      height: (typeof body.height === 'number') ? body.height : null,
      diameter: (typeof body.diameter === 'number') ? body.diameter : null,
      length: (typeof body.length === 'number') ? body.length : null,
      width: (typeof body.width === 'number') ? body.width : null,
      wallThickness: (typeof body.wallThickness === 'number') ? body.wallThickness : null,
      minThreshold: (typeof body.minThreshold === 'number') ? body.minThreshold : null,
      maxThreshold: (typeof body.maxThreshold === 'number') ? body.maxThreshold : null,
      connectedTankCount: Number.isFinite(body.connectedTankCount) ? Number(body.connectedTankCount) : 1,
      useCustomFormula: body.useCustomFormula === true,
      customFormula: (typeof body.customFormula === 'string' && body.customFormula.trim().length) ? body.customFormula.trim() : null,
      useControlButton: body.useControlButton === true,
      controlTopic: (typeof body.controlTopic === 'string' && body.controlTopic.trim().length) ? body.controlTopic.trim() : null,
      controlMode: body.controlMode,
      onValue: (typeof body.onValue === 'string') ? body.onValue : 'ON',
      offValue: (typeof body.offValue === 'string') ? body.offValue : 'OFF',
      autoControl: body.autoControl === true,
      controlRetained: body.controlRetained === true,
      controlQos: body.controlQos,
      lastWillTopic: (typeof body.lastWillTopic === 'string' && body.lastWillTopic.trim().length) ? body.lastWillTopic.trim() : null,
      payloadIsJson: body.payloadIsJson === true,
      jsonFieldIndex: Number.isFinite(body.jsonFieldIndex) ? Number(body.jsonFieldIndex) : 1,
      jsonKeyName: (typeof body.jsonKeyName === 'string' && body.jsonKeyName.trim().length) ? body.jsonKeyName.trim() : null,
      displayTimeFromJson: body.displayTimeFromJson === true,
      jsonTimeFieldIndex: Number.isFinite(body.jsonTimeFieldIndex) ? Number(body.jsonTimeFieldIndex) : 1,
      jsonTimeKeyName: (typeof body.jsonTimeKeyName === 'string' && body.jsonTimeKeyName.trim().length) ? body.jsonTimeKeyName.trim() : null,
      graduationSide: (typeof body.graduationSide === 'string' && body.graduationSide.trim().length) ? body.graduationSide.trim() : null,
      scaleMajorTickMeters: (typeof body.scaleMajorTickMeters === 'number') ? body.scaleMajorTickMeters : null,
      scaleMinorDivisions: Number.isFinite(body.scaleMinorDivisions) ? Number(body.scaleMinorDivisions) : null,
      groupId: (typeof body.groupId === 'string' && body.groupId.trim().length) ? body.groupId.trim() : null,
      photoBase64: (typeof body.photoBase64 === 'string' && body.photoBase64.length) ? body.photoBase64 : null,
      createdAt: body.createdAt ? new Date(body.createdAt) : new Date(),
      userId: ownerId,
      updatedAt: new Date(),
    };
    await db.collection('projects').updateOne({ id, userId: ownerId }, { $set: doc }, { upsert: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Delete a project
app.delete('/projects/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ ok: false, error: 'id required' });
    const db = await getDb();
    const ownerId = dataOwnerId(req.user);
    if (req.user.role === 'restricted') {
      if (req.user.permission !== 'write') return res.status(403).json({ ok: false, error: 'read-only account' });
      const existing = await db.collection('projects').findOne({ id, userId: ownerId });
      if (existing && !req.user.allowedGroupIds.includes(existing.groupId)) {
        return res.status(403).json({ ok: false, error: 'not allowed to delete this project' });
      }
    }
    const del = await db.collection('projects').deleteOne({ id, userId: ownerId });
    res.json({ ok: true, deleted: del.deletedCount });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// List groups for current user
app.get('/groups', authMiddleware, async (req, res) => {
  try {
    const db = await getDb();
    const filter = req.user.role === 'restricted'
      ? { userId: dataOwnerId(req.user), id: { $in: req.user.allowedGroupIds } }
      : { userId: req.user.uid };
    const items = await db.collection('groups').find(filter).limit(200).toArray();
    res.json({ ok: true, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Upsert a group
// Body: { id, name, photoBase64?, createdAt? }
// Group management is admin/owner-only: restricted accounts can manage the
// projects inside their assigned group(s), but not the group itself.
app.post('/groups', authMiddleware, async (req, res) => {
  try {
    if (req.user.role === 'restricted') return res.status(403).json({ ok: false, error: 'admin access required' });
    const body = req.body || {};
    const id = body.id;
    if (typeof id !== 'string' || !id) return res.status(400).json({ ok: false, error: 'id required' });
    const db = await getDb();
    const doc = {
      id,
      name: typeof body.name === 'string' ? body.name : '',
      photoBase64: (typeof body.photoBase64 === 'string' && body.photoBase64.length) ? body.photoBase64 : null,
      createdAt: body.createdAt ? new Date(body.createdAt) : new Date(),
      userId: req.user.uid,
      updatedAt: new Date(),
    };
    await db.collection('groups').updateOne({ id, userId: req.user.uid }, { $set: doc }, { upsert: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Delete a group
app.delete('/groups/:id', authMiddleware, async (req, res) => {
  try {
    if (req.user.role === 'restricted') return res.status(403).json({ ok: false, error: 'admin access required' });
    const { id } = req.params;
    if (!id) return res.status(400).json({ ok: false, error: 'id required' });
    const db = await getDb();
    const del = await db.collection('groups').deleteOne({ id, userId: req.user.uid });
    res.json({ ok: true, deleted: del.deletedCount });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// --- Admin: manage restricted (group-scoped) accounts ---
// List restricted accounts created by this admin
app.get('/admin/accounts', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const db = await getDb();
    const items = await db.collection('users')
      .find({ role: 'restricted', ownerUserId: req.user.uid })
      .toArray();
    res.json({
      ok: true,
      items: items.map((u) => ({
        id: u._id.toString(),
        email: u.email,
        allowedGroupIds: Array.isArray(u.allowedGroupIds) ? u.allowedGroupIds : [],
        permission: u.permission === 'write' ? 'write' : 'read',
        createdAt: u.createdAt,
      })),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Create a restricted account scoped to one or more of the admin's groups
// Body: { email, password, allowedGroupIds: string[], permission?: 'read'|'write' }
app.post('/admin/accounts', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const { email, password, allowedGroupIds, permission } = req.body || {};
    if (!email || !password || password.length < 6) {
      return res.status(400).json({ ok: false, error: 'email and password (min 6 chars) required' });
    }
    if (!Array.isArray(allowedGroupIds) || allowedGroupIds.length === 0) {
      return res.status(400).json({ ok: false, error: 'allowedGroupIds must be a non-empty array' });
    }
    const db = await getDb();
    const existing = await findUserByEmail(db, email);
    if (existing) return res.status(409).json({ ok: false, error: 'email already exists' });
    const ownedGroups = await db.collection('groups')
      .find({ userId: req.user.uid, id: { $in: allowedGroupIds } })
      .toArray();
    if (ownedGroups.length !== allowedGroupIds.length) {
      return res.status(400).json({ ok: false, error: 'one or more groupIds are invalid' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const userDoc = {
      email: email.toLowerCase(),
      passwordHash,
      role: 'restricted',
      ownerUserId: req.user.uid,
      allowedGroupIds,
      permission: permission === 'write' ? 'write' : 'read',
      createdAt: new Date(),
    };
    const insertRes = await db.collection('users').insertOne(userDoc);
    res.json({ ok: true, id: insertRes.insertedId.toString() });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// List accounts that signed up on their own and are not yet claimed by any
// admin, so the admin can pick one to claim instead of typing an email blind.
app.get('/admin/accounts/candidates', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const db = await getDb();
    const users = await db.collection('users')
      .find({
        _id: { $ne: new ObjectId(req.user.uid) },
        role: { $nin: ['admin', 'restricted'] },
      })
      .project({ email: 1 })
      .toArray();
    const adminEmails = getAdminEmails();
    const candidates = users.filter((u) => !adminEmails.includes((u.email || '').toLowerCase()));
    const items = await Promise.all(candidates.map(async (u) => {
      const uid = u._id.toString();
      const groupCount = await db.collection('groups').countDocuments({ userId: uid });
      const projectCount = await db.collection('projects').countDocuments({ userId: uid });
      return { email: u.email, groupCount, projectCount };
    }));
    res.json({ ok: true, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Look up the groups an existing account currently owns, so the admin can
// pick which of ITS groups to keep access to before claiming it (the admin
// may not own any groups of its own yet, e.g. right after promoting a fresh
// account to admin).
app.get('/admin/accounts/lookup', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const email = (req.query.email || '').toString().trim();
    if (!email) return res.status(400).json({ ok: false, error: 'email required' });
    const db = await getDb();
    const targetUser = await findUserByEmail(db, email);
    if (!targetUser) return res.status(404).json({ ok: false, error: 'no account with that email' });
    if (targetUser._id.toString() === req.user.uid) {
      return res.status(400).json({ ok: false, error: 'that is your own account' });
    }
    const groups = await db.collection('groups')
      .find({ userId: targetUser._id.toString() })
      .project({ id: 1, name: 1, _id: 0 })
      .toArray();
    res.json({ ok: true, groups });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Convert an existing, independent account into a restricted account owned
// by the calling admin: merges everything that account already owned into
// the admin's own data (so the admin sees it regardless of scope), then
// scopes the account itself to the given groups. No password is touched.
// Body: { email, allowedGroupIds: string[], permission?: 'read'|'write' }
app.post('/admin/accounts/claim', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const { email, allowedGroupIds, permission } = req.body || {};
    if (typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ ok: false, error: 'email required' });
    }
    if (!Array.isArray(allowedGroupIds) || allowedGroupIds.length === 0) {
      return res.status(400).json({ ok: false, error: 'allowedGroupIds must be a non-empty array' });
    }
    const db = await getDb();
    const targetUser = await findUserByEmail(db, email.trim());
    if (!targetUser) return res.status(404).json({ ok: false, error: 'no account with that email' });
    const oldUid = targetUser._id.toString();
    if (oldUid === req.user.uid) {
      return res.status(400).json({ ok: false, error: 'cannot claim your own account' });
    }
    // Merge everything the claimed account owned into the admin's pool first,
    // so a groupId that belonged only to it is already valid for the check below.
    await db.collection('projects').updateMany({ userId: oldUid }, { $set: { userId: req.user.uid } });
    await db.collection('groups').updateMany({ userId: oldUid }, { $set: { userId: req.user.uid } });
    await db.collection('readings').updateMany({ userId: oldUid }, { $set: { userId: req.user.uid } });
    const ownedGroups = await db.collection('groups')
      .find({ userId: req.user.uid, id: { $in: allowedGroupIds } })
      .toArray();
    if (ownedGroups.length !== allowedGroupIds.length) {
      return res.status(400).json({ ok: false, error: 'one or more groupIds are invalid' });
    }
    await db.collection('users').updateOne(
      { _id: targetUser._id },
      { $set: {
        role: 'restricted',
        ownerUserId: req.user.uid,
        allowedGroupIds,
        permission: permission === 'write' ? 'write' : 'read',
      } }
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Update a restricted account's group access and/or permission.
// Since authMiddleware re-fetches the user doc on every request, this takes
// effect for that account on its very next API call.
// Body: { allowedGroupIds?: string[], permission?: 'read'|'write' }
app.patch('/admin/accounts/:id', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    let targetId;
    try {
      targetId = new ObjectId(id);
    } catch {
      return res.status(400).json({ ok: false, error: 'invalid id' });
    }
    const { allowedGroupIds, permission } = req.body || {};
    const db = await getDb();
    const target = await db.collection('users').findOne({ _id: targetId, role: 'restricted', ownerUserId: req.user.uid });
    if (!target) return res.status(404).json({ ok: false, error: 'account not found' });
    const update = {};
    if (Array.isArray(allowedGroupIds)) {
      const ownedGroups = await db.collection('groups')
        .find({ userId: req.user.uid, id: { $in: allowedGroupIds } })
        .toArray();
      if (ownedGroups.length !== allowedGroupIds.length) {
        return res.status(400).json({ ok: false, error: 'one or more groupIds are invalid' });
      }
      update.allowedGroupIds = allowedGroupIds;
    }
    if (permission === 'read' || permission === 'write') {
      update.permission = permission;
    }
    if (Object.keys(update).length === 0) {
      return res.status(400).json({ ok: false, error: 'nothing to update' });
    }
    await db.collection('users').updateOne({ _id: target._id }, { $set: update });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Revoke (delete) a restricted account
app.delete('/admin/accounts/:id', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    let targetId;
    try {
      targetId = new ObjectId(id);
    } catch {
      return res.status(400).json({ ok: false, error: 'invalid id' });
    }
    const db = await getDb();
    const del = await db.collection('users').deleteOne({ _id: targetId, role: 'restricted', ownerUserId: req.user.uid });
    res.json({ ok: true, deleted: del.deletedCount });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Store a reading
// Body: { projectId: string, levelMeters: number, percent: number, liquidLiters: number, totalLiters: number, ts?: ISOString }
app.post('/readings', authMiddleware, async (req, res) => {
  try {
    const { projectId, levelMeters, percent, liquidLiters, totalLiters, ts } = req.body || {};
    if (typeof projectId !== 'string' || !projectId) return res.status(400).json({ ok: false, error: 'projectId required' });
    const db = await getDb();
    const ownerId = dataOwnerId(req.user);
    if (req.user.role === 'restricted') {
      if (req.user.permission !== 'write') return res.status(403).json({ ok: false, error: 'read-only account' });
      const project = await db.collection('projects').findOne({ id: projectId, userId: ownerId });
      if (!project || !req.user.allowedGroupIds.includes(project.groupId)) {
        return res.status(403).json({ ok: false, error: 'not allowed to post readings for this project' });
      }
    }
    const now = new Date(ts || Date.now());
    const doc = {
      projectId,
      levelMeters: Number(levelMeters ?? 0),
      percent: Number(percent ?? 0),
      liquidLiters: Number(liquidLiters ?? 0),
      totalLiters: Number(totalLiters ?? 0),
      ts: now,
      userId: ownerId,
    };
    await db.collection('readings').insertOne(doc);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Query readings for charts
// Query params: projectId (required), from (ISO), to (ISO), limit (default 500)
app.get('/readings', authMiddleware, async (req, res) => {
  try {
    const { projectId, from, to, limit } = req.query;
    if (typeof projectId !== 'string' || !projectId) return res.status(400).json({ ok: false, error: 'projectId required' });
    const db = await getDb();
    const ownerId = dataOwnerId(req.user);
    if (req.user.role === 'restricted') {
      const project = await db.collection('projects').findOne({ id: projectId, userId: ownerId });
      if (!project || !req.user.allowedGroupIds.includes(project.groupId)) {
        return res.status(403).json({ ok: false, error: 'not allowed to view readings for this project' });
      }
    }
    const q = { projectId, userId: ownerId };
    if (from || to) {
      q.ts = {};
      if (from) q.ts.$gte = new Date(from);
      if (to) q.ts.$lte = new Date(to);
    }
    const lim = Math.min(Number(limit || 500), 5000);
    const items = await db
      .collection('readings')
      .find(q, { projection: { _id: 0 } })
      .sort({ ts: 1 })
      .limit(lim)
      .toArray();
    res.json({ ok: true, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

const port = Number(process.env.PORT);
if (!port || Number.isNaN(port)) {
  console.error('Missing required PORT environment variable. On Render, this is injected automatically.');
  process.exit(1);
}
initDb().then(() => {
  app.listen(port, '0.0.0.0', () => {
    console.log(`API listening on port ${port}`);
    try {
      const routes = [];
      app._router?.stack?.forEach(layer => {
        if (layer.route && layer.route.path) {
          routes.push(`${Object.keys(layer.route.methods).join(',').toUpperCase()} ${layer.route.path}`);
        }
      });
      console.log('[RouteList]', routes.join(' | '));
    } catch (e) {
      console.log('Route list error', e.message);
    }
  });
  // Start MQTT bridge after DB init
  initFcm();
  startBridge().catch(err => console.error('Bridge start error', err));
});

// Diagnostics: list registered top-level routes (non-production recommended)
app.get('/debug/routes', authMiddleware, (req, res) => {
  try {
    const out = [];
    app._router?.stack?.forEach(layer => {
      if (layer.route && layer.route.path) {
        const methods = Object.keys(layer.route.methods).join(',');
        out.push({ path: layer.route.path, methods });
      }
    });
    res.json({ ok: true, routes: out });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Version endpoint (include commit SHA if provided at build time via env)
app.get('/version', (req, res) => {
  res.json({ ok: true, sha: process.env.GIT_COMMIT || null });
});

app.get('/routes-check', authMiddleware, (req, res) => {
  try {
    const info = {};
    const list = [];
    app._router?.stack?.forEach(layer => {
      if (layer.route && layer.route.path) {
        const methods = Object.keys(layer.route.methods);
        list.push({ path: layer.route.path, methods });
        if (layer.route.path === '/signup') info.signup = true;
      }
    });
    res.json({ ok: true, signupPresent: info.signup === true, routes: list });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Admin endpoint to reload bridge projects (optional)
app.post('/bridge/reload', authMiddleware, async (req, res) => {
  try {
    await refreshBridgeProjects();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});
