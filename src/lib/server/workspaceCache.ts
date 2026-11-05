/**
 * In-process cache for Admin workspace snapshots.
 * Firestore bills one read per document; MCP/tools and React Strict Mode
 * were re-loading the full graph (customers + notes + opps + tasks + catalogs)
 * on every call and exhausting the Blaze no-cost 50k/day cap at $0 spend.
 */
const WORKSPACE_TTL_MS = 45_000;

type Box = { at: number; value: unknown };

const workspaceByKey = new Map<string, Box>();

export function workspaceCacheKey(uid: string, includeCustomerId?: string | null): string {
  return `${uid}::${includeCustomerId?.trim() || ''}`;
}

export function getCachedWorkspace<T>(key: string): T | null {
  const hit = workspaceByKey.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > WORKSPACE_TTL_MS) {
    workspaceByKey.delete(key);
    return null;
  }
  return hit.value as T;
}

export function setCachedWorkspace(key: string, value: unknown): void {
  workspaceByKey.set(key, { at: Date.now(), value });
}

/** Drop cached snapshots after any hub write so the next read is fresh. */
export function invalidateWorkspaceCache(uid?: string): void {
  if (!uid) {
    workspaceByKey.clear();
    return;
  }
  const prefix = `${uid}::`;
  for (const k of [...workspaceByKey.keys()]) {
    if (k.startsWith(prefix)) workspaceByKey.delete(k);
  }
}
