// ============================================================================
//  firebase-admin yerine geçen küçük Cloudflare Workers uyumlu katman
//  (7 Aralık 2026 — Vercel'den Cloudflare'e taşıma)
//
//  Gerçek `firebase-admin` paketi Node'a özgü (gRPC, http2...) olduğu için
//  Cloudflare Workers'ta çalışmıyor. api/*.js dosyaları DEĞİŞMEDEN kalsın diye
//  wrangler.jsonc içindeki "alias" ayarı `require('firebase-admin')` çağrısını
//  bu dosyaya yönlendiriyor. Burada YALNIZCA api/ klasörünün kullandığı
//  parçalar var; hepsi Google'ın resmi REST API'leri üzerinden çalışıyor:
//
//    admin.initializeApp({ credential: admin.credential.cert({...}) })
//    admin.auth().verifyIdToken / getUserByEmail / deleteUser /
//                 generatePasswordResetLink
//    admin.firestore(): collection().doc().get/set/update/delete,
//                       runTransaction (tx.get / tx.set / tx.update / tx.delete)
//    admin.firestore.FieldValue.delete() / .increment(n)
//
//  api/ altında yeni bir firebase-admin özelliği kullanılırsa BURAYA da
//  eklenmesi gerekir.
// ============================================================================

const { SignJWT, importPKCS8, jwtVerify, createRemoteJWKSet } = require('jose');

// ---------------------------------------------------------------------------
// Uygulama / kimlik bilgisi
// ---------------------------------------------------------------------------
const apps = [];
let tokenCache = { token: null, exp: 0 };

function cert(cfg) {
  return { projectId: cfg.projectId, clientEmail: cfg.clientEmail, privateKey: cfg.privateKey };
}

function currentApp() {
  if (!apps.length) throw new Error('Firebase uygulaması başlatılmadı (initializeApp çağrılmadı).');
  return apps[0];
}

const SCOPES = [
  'https://www.googleapis.com/auth/datastore',
  'https://www.googleapis.com/auth/identitytoolkit',
  'https://www.googleapis.com/auth/cloud-platform',
].join(' ');

async function accessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache.token && tokenCache.exp - 120 > now) return tokenCache.token;
  const cred = currentApp().credential;
  const key = await importPKCS8(cred.privateKey, 'RS256');
  const assertion = await new SignJWT({ scope: SCOPES })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(cred.clientEmail)
    .setSubject(cred.clientEmail)
    .setAudience('https://oauth2.googleapis.com/token')
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(key);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Error('Google erişim anahtarı alınamadı: ' + r.status + ' ' + JSON.stringify(j));
  }
  tokenCache = { token: j.access_token, exp: now + (Number(j.expires_in) || 3600) };
  return j.access_token;
}

async function googleFetch(url, init) {
  const token = await accessToken();
  const headers = Object.assign({ Authorization: 'Bearer ' + token }, (init && init.headers) || {});
  if (init && init.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  return fetch(url, Object.assign({}, init, { headers }));
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
function authError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  e.errorInfo = { code, message: e.message };
  return e;
}

const AUTH_CODE_MAP = {
  EMAIL_NOT_FOUND: 'auth/user-not-found',
  USER_NOT_FOUND: 'auth/user-not-found',
  INVALID_CONTINUE_URI: 'auth/invalid-continue-uri',
  UNAUTHORIZED_DOMAIN: 'auth/unauthorized-continue-uri',
  INVALID_EMAIL: 'auth/invalid-email',
};

async function identityCall(path, body) {
  const projectId = currentApp().credential.projectId;
  const r = await googleFetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/${path}`,
    { method: 'POST', body: JSON.stringify(body) }
  );
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const raw = (j && j.error && j.error.message) || ('HTTP_' + r.status);
    const key = String(raw).split(/[ :]/)[0];
    throw authError(AUTH_CODE_MAP[key] || ('auth/' + key.toLowerCase().replace(/_/g, '-')), raw);
  }
  return j;
}

let jwks = null;
function googleJwks() {
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'));
  }
  return jwks;
}

const auth = {
  async verifyIdToken(idToken) {
    const projectId = currentApp().credential.projectId;
    try {
      const { payload } = await jwtVerify(idToken, googleJwks(), {
        issuer: 'https://securetoken.google.com/' + projectId,
        audience: projectId,
        algorithms: ['RS256'],
      });
      if (!payload.sub) throw new Error('sub yok');
      return Object.assign({}, payload, { uid: payload.sub });
    } catch (e) {
      throw authError('auth/argument-error', 'Geçersiz ID token: ' + (e && e.message));
    }
  },
  async getUserByEmail(email) {
    const j = await identityCall('accounts:lookup', { email: [email] });
    const u = j && j.users && j.users[0];
    if (!u) throw authError('auth/user-not-found', 'Kullanıcı bulunamadı');
    return { uid: u.localId, email: u.email, emailVerified: !!u.emailVerified, disabled: !!u.disabled };
  },
  async deleteUser(uid) {
    await identityCall('accounts:delete', { localId: uid });
  },
  async generatePasswordResetLink(email, settings) {
    const body = { requestType: 'PASSWORD_RESET', email, returnOobLink: true };
    if (settings && settings.url) body.continueUrl = settings.url;
    const j = await identityCall('accounts:sendOobCode', body);
    if (!j.oobLink) throw authError('auth/internal-error', 'Bağlantı üretilemedi');
    return j.oobLink;
  },
};

// ---------------------------------------------------------------------------
// Firestore — değer dönüştürme
// ---------------------------------------------------------------------------
class Sentinel {
  constructor(kind, value) { this.kind = kind; this.value = value; }
}
const FieldValue = {
  delete: () => new Sentinel('delete'),
  increment: (n) => new Sentinel('increment', n),
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Sentinel);
}

function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    if (Number.isInteger(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER) return { integerValue: String(v) };
    return { doubleValue: v };
  }
  if (typeof v === 'bigint') return { integerValue: v.toString() };
  if (typeof v === 'string') return { stringValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === 'object') return { mapValue: { fields: encodeFields(v) } };
  return { nullValue: null };
}

function encodeFields(obj) {
  const out = {};
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v === undefined || v instanceof Sentinel) continue;
    out[k] = encodeValue(v);
  }
  return out;
}

function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields((v.mapValue && v.mapValue.fields) || {});
  if ('referenceValue' in v) return v.referenceValue;
  if ('bytesValue' in v) return v.bytesValue;
  if ('geoPointValue' in v) return v.geoPointValue;
  return null;
}

function decodeFields(fields) {
  const out = {};
  for (const k of Object.keys(fields || {})) out[k] = decodeValue(fields[k]);
  return out;
}

function quoteSegment(s) {
  return /^[A-Za-z_][A-Za-z_0-9]*$/.test(s) ? s : '`' + s.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`';
}
function fieldPath(segments) { return segments.map(quoteSegment).join('.'); }

// set(..., {merge:true}) için: veri içindeki tüm "yaprak" alan yollarını topla
// (firebase-admin ile aynı davranış: iç içe nesneler birleştirilir, diziler
// ve diğer değerler bütün olarak yazılır, boş nesne {} yaprak sayılır).
function collectLeaves(obj, prefix, mask, transforms) {
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v === undefined) continue;
    const segs = prefix.concat(k);
    if (v instanceof Sentinel) {
      if (v.kind === 'delete') mask.push(fieldPath(segs));
      else if (v.kind === 'increment') transforms.push(incrementTransform(segs, v.value));
      continue;
    }
    if (isPlainObject(v) && Object.keys(v).length) collectLeaves(v, segs, mask, transforms);
    else mask.push(fieldPath(segs));
  }
}

function collectTransforms(obj, prefix, transforms) {
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    const segs = prefix.concat(k);
    if (v instanceof Sentinel) {
      if (v.kind === 'increment') transforms.push(incrementTransform(segs, v.value));
      else throw new Error('FieldValue.delete() yalnızca update() veya set(..., {merge:true}) ile kullanılabilir');
    } else if (isPlainObject(v)) collectTransforms(v, segs, transforms);
  }
}

function incrementTransform(segs, n) {
  return { fieldPath: fieldPath(segs), increment: encodeValue(n) };
}

function stripSentinels(obj) {
  if (!isPlainObject(obj)) return obj;
  const out = {};
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v instanceof Sentinel || v === undefined) continue;
    out[k] = isPlainObject(v) ? stripSentinels(v) : v;
  }
  return out;
}

// update({ 'a.b.c': x }) → iç içe nesne + maske
function splitDotted(path) { return String(path).split('.'); }

function buildUpdate(data) {
  const nested = {};
  const mask = [];
  const transforms = [];
  for (const key of Object.keys(data)) {
    const v = data[key];
    if (v === undefined) continue;
    const segs = splitDotted(key);
    if (v instanceof Sentinel) {
      if (v.kind === 'delete') mask.push(fieldPath(segs));
      else transforms.push(incrementTransform(segs, v.value));
      continue;
    }
    mask.push(fieldPath(segs));
    let cur = nested;
    for (let i = 0; i < segs.length - 1; i++) {
      if (!isPlainObject(cur[segs[i]])) cur[segs[i]] = {};
      cur = cur[segs[i]];
    }
    cur[segs[segs.length - 1]] = isPlainObject(v) ? stripSentinels(v) : v;
    if (isPlainObject(v)) collectTransforms(v, segs, transforms);
  }
  return { fields: encodeFields(nested), mask, transforms };
}

// ---------------------------------------------------------------------------
// Firestore — REST çağrıları
// ---------------------------------------------------------------------------
function dbRoot() {
  const projectId = currentApp().credential.projectId;
  return `projects/${projectId}/databases/(default)`;
}
function apiBase() { return 'https://firestore.googleapis.com/v1/' + dbRoot(); }
function docName(path) { return dbRoot() + '/documents/' + path; }

function firestoreError(status, j) {
  const err = (j && j.error) || {};
  const e = new Error('Firestore ' + status + ': ' + (err.message || err.status || 'hata'));
  const GRPC = { NOT_FOUND: 5, ALREADY_EXISTS: 6, PERMISSION_DENIED: 7, FAILED_PRECONDITION: 9, ABORTED: 10, UNAVAILABLE: 14 };
  e.code = GRPC[err.status] !== undefined ? GRPC[err.status] : (status === 404 ? 5 : status === 409 ? 10 : 2);
  e.details = err.message;
  return e;
}

class DocumentSnapshot {
  constructor(ref, doc) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = !!doc;
    this._data = doc ? decodeFields(doc.fields || {}) : undefined;
    this.updateTime = doc && doc.updateTime;
    this.createTime = doc && doc.createTime;
  }
  data() { return this._data; }
  get(field) {
    let cur = this._data;
    for (const s of String(field).split('.')) { if (cur == null) return undefined; cur = cur[s]; }
    return cur;
  }
}

async function getDoc(ref, transaction) {
  const qs = transaction ? '?transaction=' + encodeURIComponent(transaction) : '';
  const r = await googleFetch(apiBase() + '/documents/' + ref.path.split('/').map(encodeURIComponent).join('/') + qs, { method: 'GET' });
  if (r.status === 404) return new DocumentSnapshot(ref, null);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw firestoreError(r.status, j);
  return new DocumentSnapshot(ref, j);
}

function writeForSet(ref, data, options) {
  const merge = !!(options && options.merge);
  const w = { update: { name: docName(ref.path), fields: encodeFields(stripSentinels(data)) } };
  if (merge) {
    const mask = [];
    const transforms = [];
    collectLeaves(data, [], mask, transforms);
    w.updateMask = { fieldPaths: mask };
    if (transforms.length) w.updateTransforms = transforms;
  } else {
    const transforms = [];
    collectTransforms(data, [], transforms);
    if (transforms.length) w.updateTransforms = transforms;
  }
  return w;
}

function writeForUpdate(ref, data) {
  const u = buildUpdate(data);
  const w = {
    update: { name: docName(ref.path), fields: u.fields },
    updateMask: { fieldPaths: u.mask },
    currentDocument: { exists: true },
  };
  if (u.transforms.length) w.updateTransforms = u.transforms;
  return w;
}

function writeForDelete(ref) { return { delete: docName(ref.path) }; }

async function commit(writes, transaction) {
  const body = { writes };
  if (transaction) body.transaction = transaction;
  const r = await googleFetch(apiBase() + '/documents:commit', { method: 'POST', body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw firestoreError(r.status, j);
  return j;
}

class DocumentReference {
  constructor(path) {
    this.path = path;
    const parts = path.split('/');
    this.id = parts[parts.length - 1];
  }
  collection(name) { return new CollectionReference(this.path + '/' + name); }
  get() { return getDoc(this); }
  async set(data, options) { await commit([writeForSet(this, data, options)]); }
  async update(data) { await commit([writeForUpdate(this, data)]); }
  async delete() { await commit([writeForDelete(this)]); }
}

class CollectionReference {
  constructor(path) { this.path = path; this.id = path.split('/').pop(); }
  doc(id) { return new DocumentReference(this.path + '/' + id); }
}

class Transaction {
  constructor(id) { this.id = id; this.writes = []; }
  get(ref) { return getDoc(ref, this.id); }
  set(ref, data, options) { this.writes.push(writeForSet(ref, data, options)); return this; }
  update(ref, data) { this.writes.push(writeForUpdate(ref, data)); return this; }
  delete(ref) { this.writes.push(writeForDelete(ref)); return this; }
}

async function runTransaction(fn) {
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await googleFetch(apiBase() + '/documents:beginTransaction', { method: 'POST', body: JSON.stringify({}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw firestoreError(r.status, j);
    const tx = new Transaction(j.transaction);
    let result;
    try {
      result = await fn(tx);
    } catch (e) {
      await googleFetch(apiBase() + '/documents:rollback', { method: 'POST', body: JSON.stringify({ transaction: tx.id }) }).catch(() => {});
      throw e;
    }
    try {
      await commit(tx.writes, tx.id);
      return result;
    } catch (e) {
      lastErr = e;
      if (e.code !== 10) throw e; // ABORTED dışındaki hatalar tekrar denenmez
      await new Promise((res) => setTimeout(res, 100 * (attempt + 1)));
    }
  }
  throw lastErr;
}

const db = {
  collection: (name) => new CollectionReference(name),
  doc: (path) => new DocumentReference(path),
  runTransaction,
};

// ---------------------------------------------------------------------------
// Dışa açılan "admin" nesnesi
// ---------------------------------------------------------------------------
function initializeApp(opts) {
  const credential = opts && opts.credential;
  if (!credential || !credential.projectId || !credential.clientEmail || !credential.privateKey) {
    throw new Error('Firebase servis hesabı bilgileri eksik');
  }
  const app = { name: '[DEFAULT]', credential, auth: () => auth, firestore: () => db };
  apps.push(app);
  return app;
}

function firestore() { currentApp(); return db; }
firestore.FieldValue = FieldValue;

const admin = {
  apps,
  initializeApp,
  credential: { cert },
  auth: () => { currentApp(); return auth; },
  firestore,
};

module.exports = admin;
// Testler için
module.exports.__internal = { encodeValue, decodeValue, writeForSet, writeForUpdate, buildUpdate };
