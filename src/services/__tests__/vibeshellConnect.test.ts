import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VIBESHELL_CONNECT_STATE_STORAGE,
  buildVibeShellTopupUrl,
  consumeVibeShellConnectCallback,
  fetchVibeShellAccount,
  isVibeShellBaseUrl,
} from '../vibeshellConnect';
import { extractErrorTopupUrl } from '../relayClient';

describe('vibeshellConnect helpers (Mawari)', () => {
  const originalWindow = globalThis.window;
  const originalSessionStorage = globalThis.sessionStorage;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
  });

  afterEach(() => {
    vi.stubGlobal('window', originalWindow);
    vi.stubGlobal('sessionStorage', originalSessionStorage);
    vi.stubGlobal('fetch', originalFetch);
    vi.restoreAllMocks();
  });

  it('recognizes VibeShell origins accurately', () => {
    expect(isVibeShellBaseUrl('https://vibeshell.ai/v1')).toBe(true);
    expect(isVibeShellBaseUrl('https://www.vibeshell.ai/v1')).toBe(true);
    expect(isVibeShellBaseUrl('http://127.0.0.1:5005/v1')).toBe(true);
    expect(isVibeShellBaseUrl('https://api.openai.com/v1')).toBe(false);
    expect(isVibeShellBaseUrl('https://vibeshell.ai.evil.com/v1')).toBe(false);
    expect(isVibeShellBaseUrl('')).toBe(false);
  });

  it('builds billing top-up URLs with from, return_to, and shortfall amount', () => {
    const u = buildVibeShellTopupUrl({
      returnTo: 'https://mawari.vibeshell.ai/',
      amount: 3.2,
    });
    expect(u).toContain('https://vibeshell.ai/billing/');
    expect(u).toContain('from=mawari');
    expect(u).toContain('return_to=https%3A%2F%2Fmawari.vibeshell.ai%2F');
    expect(u).toContain('amount=4');

    const extracted = extractErrorTopupUrl(
      'Insufficient credit for this video request (estimated $0.3600, available $0.3000).'
    );
    expect(extracted).toContain('from=mawari');
    expect(extracted).toContain('amount=1');
  });

  it('handles callback exchange, scrubs URL, and rejects mismatched state', async () => {
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: {
        href: 'https://mawari.vibeshell.ai/?code=abc123&state=goodstate&keep=1',
        origin: 'https://mawari.vibeshell.ai',
        pathname: '/',
        search: '?code=abc123&state=goodstate&keep=1',
        hash: '',
      },
      history: { replaceState },
    });
    sessionStorage.setItem(
      VIBESHELL_CONNECT_STATE_STORAGE,
      JSON.stringify({
        state: 'goodstate',
        redirectUri: 'https://mawari.vibeshell.ai/',
        origin: 'https://vibeshell.ai',
        createdAt: Date.now(),
      })
    );
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        api_key: 'sk-vs-test',
        key_prefix: 'sk-vs-te...st',
        base_url: 'https://vibeshell.ai/v1',
        user: { id: 7, name: 'Alice' },
        billing: { balance_usd: 5.0, total_available_usd: 5.0 },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await consumeVibeShellConnectCallback();
    expect(res?.status).toBe('connected');
    if (res?.status === 'connected') {
      expect(res.apiKey).toBe('sk-vs-test');
      expect(res.account.billing.balance_usd).toBe(5.0);
    }
    expect(replaceState).toHaveBeenCalledWith(null, '', '/?keep=1');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://vibeshell.ai/v1/connect/exchange',
      expect.objectContaining({ method: 'POST' })
    );

    // Mismatched state fails cleanly
    vi.stubGlobal('window', {
      location: {
        href: 'https://mawari.vibeshell.ai/?code=abc123&state=wrong',
        origin: 'https://mawari.vibeshell.ai',
        pathname: '/',
        search: '?code=abc123&state=wrong',
        hash: '',
      },
      history: { replaceState: vi.fn() },
    });
    sessionStorage.setItem(
      VIBESHELL_CONNECT_STATE_STORAGE,
      JSON.stringify({
        state: 'expected',
        redirectUri: 'https://mawari.vibeshell.ai/',
        origin: 'https://vibeshell.ai',
        createdAt: Date.now(),
      })
    );
    const bad = await consumeVibeShellConnectCallback();
    expect(bad?.status).toBe('error');
  });

  it('skips /v1/account for non-VibeShell BYOK keys and sends X-VibeShell-App header', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        user: { id: 1, name: 'Bob' },
        billing: { balance_usd: 2.5, total_available_usd: 2.5 },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const byok = await fetchVibeShellAccount({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai',
      corsProxyUrl: '',
    });
    expect(byok).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    const ok = await fetchVibeShellAccount({
      baseUrl: 'https://vibeshell.ai/v1',
      apiKey: 'sk-vs-key',
      corsProxyUrl: '',
    });
    expect(ok?.billing.balance_usd).toBe(2.5);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://vibeshell.ai/v1/account',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-VibeShell-App': 'mawari' }),
      })
    );
  });
});
