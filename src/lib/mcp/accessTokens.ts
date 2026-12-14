/**
 * Opaque MCP access tokens (Admin SDK only).
 * Collection: mcpAccessTokens/{id} — client deny in firestore.rules.
 *
 * sha256 hash is used for lookup. AES-GCM wrapped secret is stored so the
 * signed-in owner can reveal it again from /mcp (click to show).
 */

import 'server-only';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import type { DocumentData } from 'firebase-admin/firestore';
import { requireAdminFirestore } from '@/lib/server/adminFirestore';

export const MCP_ACCESS_TOKENS_COLLECTION = 'mcpAccessTokens';

export type McpTokenScope = 'read' | 'write';

export type McpAccessTokenRecord = {
  id: string;
  uid: string;
  email?: string;
  scopes: McpTokenScope[];
  label: string;
  createdByUid: string;
  createdAt: string;
  expiresAt: string;
  revoked: boolean;
  revokedAt?: string;
  lastUsedAt?: string;
  /** True when the secret can be revealed to the owner (wrapped at mint). */
  canReveal: boolean;
};

export type MintedMcpToken = {
  token: string;
  tokenId: string;
  scopes: McpTokenScope[];
  expiresAt: string;
  label: string;
  uid: string;
};

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function wrapKey(): Buffer | null {
  const secret =
    process.env.MCP_TOKEN_WRAP_KEY?.trim() ||
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ||
    '';
  if (!secret) return null;
  return createHash('sha256').update(secret, 'utf8').digest();
}

function wrapToken(token: string): string | null {
  const key = wrapKey();
  if (!key) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64url');
}

function unwrapToken(wrapped: string): string | null {
  const key = wrapKey();
  if (!key || !wrapped) return null;
  try {
    const buf = Buffer.from(wrapped, 'base64url');
    if (buf.length < 29) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function newSecretToken(): string {
  return `hubmcp_${randomBytes(32).toString('base64url')}`;
}

function toIso(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && v !== null && 'toDate' in v) {
    try {
      return (v as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function serializeTokenMeta(
  id: string,
  data: DocumentData,
): McpAccessTokenRecord {
  return {
    id,
    uid: String(data.uid || ''),
    email: typeof data.email === 'string' ? data.email : undefined,
    scopes: Array.isArray(data.scopes)
      ? data.scopes.filter((s): s is McpTokenScope => s === 'read' || s === 'write')
      : ['read'],
    label: String(data.label || ''),
    createdByUid: String(data.createdByUid || ''),
    createdAt: toIso(data.createdAt) || '',
    expiresAt: toIso(data.expiresAt) || '',
    revoked: data.revoked === true,
    revokedAt: toIso(data.revokedAt),
    lastUsedAt: toIso(data.lastUsedAt),
    canReveal: typeof data.tokenWrapped === 'string' && data.tokenWrapped.length > 0,
  };
}

function normalizeScopes(scopes: McpTokenScope[]): McpTokenScope[] {
  const set = new Set(scopes.filter((s) => s === 'read' || s === 'write'));
  if (set.size === 0) set.add('read');
  return [...set];
}

export async function mintMcpAccessToken(opts: {
  uid: string;
  email?: string;
  scopes: McpTokenScope[];
  createdByUid: string;
  label?: string;
  ttlHours?: number;
}): Promise<MintedMcpToken> {
  const scopes = normalizeScopes(opts.scopes);
  const ttlHours = Math.min(Math.max(opts.ttlHours ?? 24 * 90, 1), 24 * 90);
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);
  const token = newSecretToken();
  const tokenHash = hashToken(token);
  const db = requireAdminFirestore();
  const ref = db.collection(MCP_ACCESS_TOKENS_COLLECTION).doc();
  const label = (opts.label || 'mcp').trim().slice(0, 80);

  const tokenWrapped = wrapToken(token);
  await ref.set({
    tokenHash,
    ...(tokenWrapped ? { tokenWrapped } : {}),
    uid: opts.uid,
    email: opts.email ?? null,
    scopes,
    label,
    createdByUid: opts.createdByUid,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromDate(expiresAt),
    revoked: false,
  });

  return {
    token,
    tokenId: ref.id,
    scopes,
    expiresAt: expiresAt.toISOString(),
    label,
    uid: opts.uid,
  };
}

export async function revokeMcpAccessToken(
  tokenId: string,
  opts?: { uid?: string },
): Promise<boolean> {
  const db = requireAdminFirestore();
  const ref = db.collection(MCP_ACCESS_TOKENS_COLLECTION).doc(tokenId);
  const snap = await ref.get();
  if (!snap.exists) return false;
  const data = snap.data()!;
  if (opts?.uid && data.uid !== opts.uid) {
    throw new Error('Forbidden');
  }
  if (data.revoked === true) return true;
  await ref.update({
    revoked: true,
    revokedAt: FieldValue.serverTimestamp(),
  });
  return true;
}

export async function listMcpAccessTokensForUid(
  uid: string,
  opts?: { includeRevoked?: boolean },
): Promise<McpAccessTokenRecord[]> {
  const db = requireAdminFirestore();
  const snap = await db.collection(MCP_ACCESS_TOKENS_COLLECTION).where('uid', '==', uid).limit(100).get();
  return snap.docs
    .map((d) => serializeTokenMeta(d.id, d.data()))
    .filter((t) => (opts?.includeRevoked ? true : !t.revoked))
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export async function revealMcpAccessToken(
  tokenId: string,
  uid: string,
): Promise<{ token: string; expired: boolean; expiresAt: string } | null> {
  const db = requireAdminFirestore();
  const snap = await db.collection(MCP_ACCESS_TOKENS_COLLECTION).doc(tokenId).get();
  if (!snap.exists) return null;
  const data = snap.data()!;
  if (data.uid !== uid) {
    throw new Error('Forbidden');
  }
  if (data.revoked === true) {
    throw new Error('MCP access token has been revoked');
  }
  const wrapped = typeof data.tokenWrapped === 'string' ? data.tokenWrapped : '';
  const token = unwrapToken(wrapped);
  if (!token) {
    throw new Error(
      'This token was created before secrets could be shown again. Revoke it and create a new one, then click the row to copy.',
    );
  }
  const expiresAt = toIso(data.expiresAt) || '';
  const expired = expiresAt ? new Date(expiresAt).getTime() < Date.now() : false;
  return { token, expired, expiresAt };
}

export async function resolveMcpAccessToken(rawToken: string): Promise<{
  uid: string;
  email?: string;
  scopes: McpTokenScope[];
  tokenId: string;
} | null> {
  const token = rawToken.trim();
  if (!token.startsWith('hubmcp_')) return null;

  const tokenHash = hashToken(token);
  const db = requireAdminFirestore();
  const snap = await db
    .collection(MCP_ACCESS_TOKENS_COLLECTION)
    .where('tokenHash', '==', tokenHash)
    .limit(1)
    .get();

  if (snap.empty) {
    throw new Error('Invalid or unknown MCP access token');
  }

  const doc = snap.docs[0];
  const data = doc.data();
  if (data.revoked === true) {
    throw new Error('MCP access token has been revoked');
  }

  const expiresAt = data.expiresAt?.toDate?.() as Date | undefined;
  if (expiresAt && expiresAt.getTime() < Date.now()) {
    throw new Error('MCP access token has expired');
  }

  const scopes = normalizeScopes(
    (Array.isArray(data.scopes) ? data.scopes : ['read']) as McpTokenScope[],
  );

  void doc.ref.update({ lastUsedAt: FieldValue.serverTimestamp() }).catch(() => {});

  return {
    uid: String(data.uid || ''),
    email: typeof data.email === 'string' ? data.email : undefined,
    scopes,
    tokenId: doc.id,
  };
}
