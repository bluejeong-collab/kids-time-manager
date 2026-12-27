import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, db } from './db.js';

const SECRETS_PATH = path.join(DATA_DIR, 'secrets.json');
export const PARENT_COOKIE_NAME = 'ktm_parent_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

function loadOrCreateSessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET;
  }
  if (fs.existsSync(SECRETS_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8'));
      if (parsed.sessionSecret) return parsed.sessionSecret;
    } catch {
      // ignore corrupted file and regenerate
    }
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SECRETS_PATH, JSON.stringify({ sessionSecret: secret }, null, 2), { mode: 0o600 });
  return secret;
}

const SESSION_SECRET = loadOrCreateSessionSecret();

export function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function signSessionToken(actorName) {
  const now = Date.now();
  const payload = {
    role: 'parent',
    actor: actorName || '부모',
    iat: now,
    exp: now + SESSION_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (payload.role !== 'parent' || !payload.exp || Date.now() > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function getParentSession(req) {
  const cookies = parseCookies(req);
  return verifySessionToken(cookies[PARENT_COOKIE_NAME]);
}

export function buildSetCookieHeader(req, token) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const isHttps = proto === 'https' || Boolean(req.socket?.encrypted);
  const parts = [
    `${PARENT_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearCookieHeader(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const isHttps = proto === 'https' || Boolean(req.socket?.encrypted);
  const parts = [`${PARENT_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

// ============================================================
// WebAuthn (Passkey - Fingerprint / Face ID) Implementation
// Pure Node.js crypto + minimal CBOR decoder (RFC 8949)
// ============================================================

const pendingChallenges = new Map();

function pruneChallenges() {
  const now = Date.now();
  for (const [key, val] of pendingChallenges.entries()) {
    if (val.expiresAt < now) pendingChallenges.delete(key);
  }
}

export function getRpInfo(req) {
  if (process.env.APP_ORIGIN) {
    const u = new URL(process.env.APP_ORIGIN);
    return { rpID: u.hostname, origin: u.origin };
  }
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwardedHost || req.headers.host || 'localhost:3000';
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || (req.socket?.encrypted ? 'https' : 'http');
  const hostname = host.split(':')[0];
  return {
    rpID: hostname,
    origin: `${proto}://${host}`,
  };
}

// Minimal deterministic CBOR decoder supporting integers, bytes, text, arrays, and maps
export function decodeCbor(buf, offset = 0) {
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let pos = offset;

  function readUint(additional) {
    if (additional < 24) return additional;
    if (additional === 24) {
      const v = view.readUInt8(pos);
      pos += 1;
      return v;
    }
    if (additional === 25) {
      const v = view.readUInt16BE(pos);
      pos += 2;
      return v;
    }
    if (additional === 26) {
      const v = view.readUInt32BE(pos);
      pos += 4;
      return v;
    }
    if (additional === 27) {
      const v = Number(view.readBigUInt64BE(pos));
      pos += 8;
      return v;
    }
    throw new Error(`Unsupported CBOR length info: ${additional}`);
  }

  function readItem() {
    if (pos >= view.length) throw new Error('Unexpected end of CBOR data');
    const initial = view.readUInt8(pos);
    pos += 1;
    const major = initial >> 5;
    const additional = initial & 0x1f;

    if (major === 0) {
      return readUint(additional);
    }
    if (major === 1) {
      return -1 - readUint(additional);
    }
    if (major === 2) {
      const len = readUint(additional);
      const out = view.subarray(pos, pos + len);
      pos += len;
      return Buffer.from(out);
    }
    if (major === 3) {
      const len = readUint(additional);
      const out = view.toString('utf8', pos, pos + len);
      pos += len;
      return out;
    }
    if (major === 4) {
      const len = readUint(additional);
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(readItem());
      return arr;
    }
    if (major === 5) {
      const len = readUint(additional);
      const map = new Map();
      for (let i = 0; i < len; i++) {
        const k = readItem();
        const v = readItem();
        map.set(k, v);
      }
      return map;
    }
    if (major === 7) {
      if (additional === 20) return false;
      if (additional === 21) return true;
      if (additional === 22) return null;
      return undefined;
    }
    throw new Error(`Unsupported CBOR major type: ${major}`);
  }

  const value = readItem();
  return { value, bytesRead: pos - offset };
}

export function coseKeyToPublicKeyPem(coseMap) {
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);

  // EC2 (P-256) - standard for Apple Face ID / Touch ID and Android Fingerprint
  if (kty === 2) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) {
      throw new Error(`Unsupported EC2 curve (${crv}) or coordinates`);
    }
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: x.toString('base64url'),
      y: y.toString('base64url'),
    };
    return crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
  }

  // RSA (RS256) fallback
  if (kty === 3) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) {
      throw new Error('Invalid RSA COSE key');
    }
    const jwk = {
      kty: 'RSA',
      n: n.toString('base64url'),
      e: e.toString('base64url'),
    };
    return crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
  }

  throw new Error(`Unsupported COSE key type kty=${kty}, alg=${alg}`);
}

export function createRegistrationOptions(req, actorName, deviceLabel = '') {
  pruneChallenges();
  const { rpID } = getRpInfo(req);
  const challenge = crypto.randomBytes(32).toString('base64url');
  pendingChallenges.set(challenge, {
    type: 'register',
    actorName,
    deviceLabel,
    rpID,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
  });

  const existingCreds = db.prepare('SELECT id, transports FROM webauthn_credentials').all();

  return {
    challenge,
    rp: {
      name: '우리 아이 약속 수첩 (부모)',
      id: rpID,
    },
    user: {
      id: Buffer.from(`parent:${actorName}`, 'utf8').toString('base64url'),
      name: `parent-${actorName === '엄마' ? 'mom' : 'dad'}`,
      displayName: `${actorName} (관리자)`,
    },
    pubKeyCredParams: [
      { type: 'public-key', alg: -7 }, // ES256
      { type: 'public-key', alg: -257 }, // RS256
    ],
    timeout: 60000,
    attestation: 'none',
    authenticatorSelection: {
      authenticatorAttachment: 'platform',
      residentKey: 'preferred',
      userVerification: 'required',
    },
    excludeCredentials: existingCreds.map((c) => ({
      type: 'public-key',
      id: c.id,
      transports: JSON.parse(c.transports || '[]'),
    })),
  };
}

export function verifyRegistration(req, body) {
  pruneChallenges();
  const { rpID, origin } = getRpInfo(req);

  const clientDataBuf = Buffer.from(body.response.clientDataJSON, 'base64url');
  const clientData = JSON.parse(clientDataBuf.toString('utf8'));
  if (clientData.type !== 'webauthn.create') {
    throw new Error('Invalid WebAuthn ceremony type');
  }

  const pending = pendingChallenges.get(clientData.challenge);
  if (!pending || pending.type !== 'register' || pending.expiresAt < Date.now()) {
    throw new Error('인증 요청이 만료되었거나 유효하지 않습니다.');
  }
  pendingChallenges.delete(clientData.challenge);

  if (clientData.origin !== origin) {
    throw new Error(`Origin mismatch: ${clientData.origin} !== ${origin}`);
  }

  const attestationBuf = Buffer.from(body.response.attestationObject, 'base64url');
  const { value: attObj } = decodeCbor(attestationBuf);
  const authData = attObj.get('authData');
  if (!Buffer.isBuffer(authData) || authData.length < 55) {
    throw new Error('Invalid authenticatorData');
  }

  const rpIdHash = authData.subarray(0, 32);
  const expectedRpIdHash = crypto.createHash('sha256').update(rpID).digest();
  if (!crypto.timingSafeEqual(rpIdHash, expectedRpIdHash)) {
    throw new Error('RP ID hash mismatch');
  }

  const flags = authData.readUInt8(32);
  const up = Boolean(flags & 0x01);
  const at = Boolean(flags & 0x40);
  if (!up || !at) {
    throw new Error('Missing User Present or Attested Credential Data flag');
  }

  const counter = authData.readUInt32BE(33);
  // 37..53 = AAGUID (16 bytes)
  const credIdLen = authData.readUInt16BE(53);
  const credIdStart = 55;
  const credIdEnd = credIdStart + credIdLen;
  const credIdBuf = authData.subarray(credIdStart, credIdEnd);
  const coseKeyBytes = authData.subarray(credIdEnd);
  const { value: coseMap } = decodeCbor(coseKeyBytes);
  const publicKeyPem = coseKeyToPublicKeyPem(coseMap);

  const credId = credIdBuf.toString('base64url');
  const transports = Array.isArray(body.response.transports) ? body.response.transports : ['internal'];
  const now = Date.now();

  db.prepare(
    `INSERT OR REPLACE INTO webauthn_credentials (id, actor_name, device_label, public_key, counter, transports, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    credId,
    pending.actorName,
    body.device_label || pending.deviceLabel || `${pending.actorName} 기기`,
    publicKeyPem,
    counter,
    JSON.stringify(transports),
    now,
    now
  );

  return {
    id: credId,
    actor_name: pending.actorName,
    device_label: body.device_label || pending.deviceLabel || `${pending.actorName} 기기`,
  };
}

export function createAuthenticationOptions(req) {
  pruneChallenges();
  const { rpID } = getRpInfo(req);
  const creds = db.prepare('SELECT id, transports, actor_name, device_label FROM webauthn_credentials').all();
  if (creds.length === 0) {
    throw new Error('등록된 지문/Face ID 인증이 없습니다. 먼저 PIN으로 로그인한 뒤 설정에서 생체 인증을 등록해 주세요.');
  }

  const challenge = crypto.randomBytes(32).toString('base64url');
  pendingChallenges.set(challenge, {
    type: 'authenticate',
    rpID,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
  });

  return {
    challenge,
    rpId: rpID,
    timeout: 60000,
    userVerification: 'required',
    allowCredentials: creds.map((c) => ({
      type: 'public-key',
      id: c.id,
      transports: JSON.parse(c.transports || '[]'),
    })),
  };
}

export function verifyAuthentication(req, body) {
  pruneChallenges();
  const { rpID, origin } = getRpInfo(req);

  const clientDataBuf = Buffer.from(body.response.clientDataJSON, 'base64url');
  const clientData = JSON.parse(clientDataBuf.toString('utf8'));
  if (clientData.type !== 'webauthn.get') {
    throw new Error('Invalid WebAuthn ceremony type');
  }

  const pending = pendingChallenges.get(clientData.challenge);
  if (!pending || pending.type !== 'authenticate' || pending.expiresAt < Date.now()) {
    throw new Error('인증 요청이 만료되었거나 유효하지 않습니다.');
  }
  pendingChallenges.delete(clientData.challenge);

  if (clientData.origin !== origin) {
    throw new Error(`Origin mismatch: ${clientData.origin} !== ${origin}`);
  }

  const cred = db.prepare('SELECT * FROM webauthn_credentials WHERE id = ?').get(body.id);
  if (!cred) {
    throw new Error('등록되지 않은 기기 인증입니다.');
  }

  const authData = Buffer.from(body.response.authenticatorData, 'base64url');
  if (authData.length < 37) {
    throw new Error('Invalid authenticatorData');
  }

  const rpIdHash = authData.subarray(0, 32);
  const expectedRpIdHash = crypto.createHash('sha256').update(rpID).digest();
  if (!crypto.timingSafeEqual(rpIdHash, expectedRpIdHash)) {
    throw new Error('RP ID hash mismatch');
  }

  const flags = authData.readUInt8(32);
  if (!(flags & 0x01)) {
    throw new Error('User Present flag missing');
  }

  const newCounter = authData.readUInt32BE(33);
  if (cred.counter > 0 && newCounter > 0 && newCounter <= cred.counter) {
    throw new Error('Authenticator counter anomaly');
  }

  const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
  const signedData = Buffer.concat([authData, clientDataHash]);
  const signature = Buffer.from(body.response.signature, 'base64url');

  const ok = crypto.createVerify('SHA256').update(signedData).verify(cred.public_key, signature);
  if (!ok) {
    throw new Error('생체 인증 서명 검증에 실패했습니다.');
  }

  const now = Date.now();
  db.prepare('UPDATE webauthn_credentials SET counter = ?, last_used_at = ? WHERE id = ?').run(
    newCounter,
    now,
    cred.id
  );

  return {
    actor_name: cred.actor_name,
    device_label: cred.device_label,
  };
}
