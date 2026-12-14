'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import { useAuth } from '@/lib/auth';
import { UserHeader } from '@/components/UserHeader';

type TokenMeta = {
  id: string;
  scopes: string[];
  label: string;
  createdAt: string;
  expiresAt: string;
  revoked: boolean;
  lastUsedAt?: string;
  canReveal?: boolean;
};

type Minted = {
  token: string;
  tokenId: string;
  scopes: string[];
  expiresAt: string;
  label: string;
  warning?: string;
};

const MCP_HTTP_URL =
  process.env.NEXT_PUBLIC_MCP_HTTP_URL?.trim() ||
  (typeof window !== 'undefined' ? `${window.location.origin}/api/mcp` : '/api/mcp');

export default function McpTokensPage() {
  const { user, getFirebaseIdToken } = useAuth();
  const [tokens, setTokens] = useState<TokenMeta[]>([]);
  const [busy, setBusy] = useState(false);
  const [minted, setMinted] = useState<Minted | null>(null);
  const [label, setLabel] = useState('claude-desktop');
  const [readOnly, setReadOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealedId, setRevealedId] = useState<string | null>(null);
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const authHeader = useCallback(async () => {
    const token = await getFirebaseIdToken();
    if (!token) throw new Error('Sign in required');
    return { Authorization: `Bearer ${token}` };
  }, [getFirebaseIdToken]);

  const load = useCallback(async () => {
    if (!user) return;
    try {
      const headers = await authHeader();
      const res = await fetch('/api/mcp/tokens', { headers });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Failed to load');
      setTokens(json.tokens || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load tokens');
    }
  }, [user, authHeader]);

  useEffect(() => {
    void load();
  }, [load]);

  async function mint() {
    setBusy(true);
    setMinted(null);
    setError(null);
    try {
      const headers = await authHeader();
      const scopes = readOnly ? ['read'] : (['read', 'write'] as const);
      const res = await fetch('/api/mcp/tokens', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label, scopes }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Mint failed');
      setMinted(json);
      if (json.token && json.tokenId) {
        try {
          sessionStorage.setItem(`mcpToken:${json.tokenId}`, json.token);
        } catch {
          /* ignore */
        }
      }
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Mint failed');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setBusy(true);
    setError(null);
    try {
      const headers = await authHeader();
      const res = await fetch(`/api/mcp/tokens/${id}`, { method: 'DELETE', headers });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Revoke failed');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Revoke failed');
    } finally {
      setBusy(false);
    }
  }

  async function copy(text: string, id?: string) {
    try {
      await navigator.clipboard.writeText(text);
      if (id) {
        setCopiedId(id);
        window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
      }
    } catch {
      /* ignore */
    }
  }

  async function toggleReveal(id: string) {
    if (revealedId === id) {
      setRevealedId(null);
      setRevealedSecret(null);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      let secret: string | null = null;
      try {
        secret = sessionStorage.getItem(`mcpToken:${id}`);
      } catch {
        secret = null;
      }
      if (!secret) {
        const headers = await authHeader();
        const res = await fetch(`/api/mcp/tokens/${id}`, { headers });
        const json = await res.json();
        if (!json.success || typeof json.token !== 'string' || !json.token) {
          throw new Error(json.error || 'Could not show token');
        }
        const token: string = json.token;
        secret = token;
        try {
          sessionStorage.setItem(`mcpToken:${id}`, token);
        } catch {
          /* ignore */
        }
      }
      if (!secret) throw new Error('Could not show token');
      setRevealedId(id);
      setRevealedSecret(secret);
    } catch (e) {
      setRevealedId(null);
      setRevealedSecret(null);
      setError(e instanceof Error ? e.message : 'Could not show token');
    } finally {
      setBusy(false);
    }
  }

  const connectorJson = minted
    ? JSON.stringify(
        {
          mcpServers: {
            'customer-engagement-hub': {
              url: MCP_HTTP_URL,
              headers: { Authorization: `Bearer ${minted.token}` },
            },
          },
        },
        null,
        2,
      )
    : '';

  return (
    <div className="min-h-screen bg-gray-50">
      <UserHeader />
      <main className="max-w-3xl mx-auto px-4 py-8 space-y-8">
        <div>
          <Link href="/" className="text-sm text-blue-600 hover:underline">
            ← Back to hub
          </Link>
          <h1 className="text-2xl font-semibold text-gray-900 mt-2">Connect an LLM (MCP)</h1>
          <p className="text-gray-600 mt-2 text-sm leading-relaxed">
            Use Claude, ChatGPT, Cursor, or Copilot as a client against this hub. Tokens are scoped to
            your Firebase user — same data rules as the web app. Gemini runs only on the server; never
            put hub or Firebase secrets into the LLM client config.
          </p>
        </div>

        <section className="bg-white border border-gray-200 rounded-lg p-5 space-y-4">
          <h2 className="font-medium text-gray-900">Hosted MCP URL</h2>
          <code className="block text-sm bg-gray-100 p-3 rounded break-all">{MCP_HTTP_URL}</code>
          <p className="text-xs text-gray-500">
            Set <code className="text-gray-700">NEXT_PUBLIC_MCP_HTTP_URL</code> in Vercel if you use a
            custom domain.
          </p>
        </section>

        <section className="bg-white border border-gray-200 rounded-lg p-5 space-y-4">
          <h2 className="font-medium text-gray-900">Mint access token</h2>
          <label className="block text-sm">
            <span className="text-gray-700">Label</span>
            <input
              className="mt-1 w-full border border-gray-300 rounded px-3 py-2 text-sm"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
            Read-only token (no add note / create task tools)
          </label>
          <button
            type="button"
            disabled={busy || !user}
            onClick={() => void mint()}
            className="px-4 py-2 bg-blue-600 text-white text-sm rounded hover:bg-blue-700 disabled:opacity-50"
          >
            {busy ? 'Working…' : 'Create token'}
          </button>
          {error && <p className="text-sm text-red-600">{error}</p>}
          {minted && (
            <div className="space-y-2 border-t pt-4">
              <p className="text-sm text-amber-800 bg-amber-50 p-2 rounded">{minted.warning}</p>
              <p className="text-xs text-gray-500">Token — also shown if you click it under Your tokens</p>
              <code className="block text-xs bg-gray-100 p-2 rounded break-all">{minted.token}</code>
              <button
                type="button"
                className="text-sm text-blue-600"
                onClick={() => void copy(minted.token)}
              >
                Copy token
              </button>
              <p className="text-xs text-gray-500 mt-4">Example connector config</p>
              <pre className="text-xs bg-gray-900 text-green-200 p-3 rounded overflow-x-auto">
                {connectorJson}
              </pre>
              <button
                type="button"
                className="text-sm text-blue-600"
                onClick={() => void copy(connectorJson)}
              >
                Copy JSON
              </button>
            </div>
          )}
        </section>

        <section className="bg-white border border-gray-200 rounded-lg p-5 space-y-3">
          <h2 className="font-medium text-gray-900">Your tokens</h2>
          <p className="text-xs text-gray-500">
            Click a token to show and copy the <code className="text-gray-700">hubmcp_…</code> secret.
            Claude.ai connectors: choose <strong>No sign-in</strong>, then add request header{' '}
            <code className="text-gray-700">Authorization: Bearer …</code> (not “Sign in required”).
          </p>
          {tokens.length === 0 ? (
            <p className="text-sm text-gray-500">No active tokens.</p>
          ) : (
            <ul className="divide-y divide-gray-100">
              {tokens.map((t) => {
                const expired = t.expiresAt ? new Date(t.expiresAt).getTime() < Date.now() : false;
                const open = revealedId === t.id && revealedSecret;
                return (
                  <li key={t.id} className="py-3 text-sm">
                    <div className="flex justify-between gap-4">
                      <button
                        type="button"
                        className="text-left min-w-0 flex-1"
                        onClick={() => void toggleReveal(t.id)}
                      >
                        <p className="font-medium text-gray-900">{t.label}</p>
                        <p className={expired ? 'text-red-600' : 'text-gray-500'}>
                          {t.scopes.join(', ')} · {expired ? 'expired' : 'expires'}{' '}
                          {new Date(t.expiresAt).toLocaleDateString()}
                          {expired ? ' — mint a new token for Claude' : ''}
                        </p>
                      </button>
                      <div className="flex items-center gap-3 shrink-0">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void toggleReveal(t.id)}
                          className="text-blue-600 hover:underline inline-flex items-center gap-1"
                        >
                          {open ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                          {open ? 'Hide' : 'Show'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void revoke(t.id)}
                          className="text-red-600 hover:underline"
                        >
                          Revoke
                        </button>
                      </div>
                    </div>
                    {open && revealedSecret && (
                      <div className="mt-2 space-y-2">
                        {expired && (
                          <p className="text-xs text-red-700 bg-red-50 p-2 rounded">
                            This secret is expired. Claude will keep failing until you create a new
                            token and paste it into the connector.
                          </p>
                        )}
                        <code className="block text-xs bg-gray-100 p-2 rounded break-all">
                          {revealedSecret}
                        </code>
                        <button
                          type="button"
                          className="text-sm text-blue-600 inline-flex items-center gap-1"
                          onClick={() => void copy(revealedSecret, t.id)}
                        >
                          {copiedId === t.id ? (
                            <Check className="h-4 w-4 text-green-600" />
                          ) : (
                            <Copy className="h-4 w-4" />
                          )}
                          {copiedId === t.id ? 'Copied' : 'Copy token'}
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <p className="text-xs text-gray-500">
          Guides: <code className="text-gray-700">docs/MCP.md</code>,{' '}
          <code className="text-gray-700">docs/MCP_CLAUDE.md</code> (Claude Desktop + project prompt).
          In-app chat uses <code className="text-gray-700">POST /api/ai-chat</code>.
        </p>
      </main>
    </div>
  );
}
