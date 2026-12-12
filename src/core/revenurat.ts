import type { Fetch } from './ports';
import { str } from './rows';
import type { Entitlement, StoreName } from './types';

/** Every RevenuRat call ends in one of these; none throws. */
export type ServerAnswer =
  | { kind: 'ok'; body: Record<string, unknown> }
  /** 202: a Google pending purchase. */
  | { kind: 'pending' }
  /** A definitive refusal (finish, drop from the queue). */
  | { kind: 'refused'; status: number; code: string }
  /** No usable answer: keep the purchase and retry. */
  | { kind: 'none'; reason: string };

const TIMEOUT_MS = 10_000;

/** Contract §9: everything else (401, 429, 5xx, `503 product_not_configured`) is fixed server-side and then succeeds. */
const REFUSALS: Record<number, string[]> = {
  400: ['invalid_signed_transaction', 'invalid_purchase_token'],
  403: ['app_account_token_mismatch'],
  409: ['owned_by_other_user'],
};

export interface Proof {
  store: StoreName;
  productId: string;
  proof: string;
}

export function createTransport(opts: { fetch: Fetch; apiKey: string; baseUrl: string }) {
  const base = opts.baseUrl.replace(/\/+$/, '');

  async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<ServerAnswer> {
    // Hermes has no AbortSignal.timeout.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await opts.fetch(base + path, {
        method,
        headers: { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' },
        credentials: 'omit',
        signal: controller.signal,
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      let json: Record<string, unknown> = {};
      try {
        json = (await res.json()) as Record<string, unknown>;
      } catch {
        if (res.status === 200) return { kind: 'none', reason: 'http_200' };
      }
      if (res.status === 200) return { kind: 'ok', body: json };
      if (res.status === 202 && json.status === 'pending') return { kind: 'pending' };
      const code = str(json.code);
      if (code && REFUSALS[res.status]?.includes(code)) return { kind: 'refused', status: res.status, code };
      return { kind: 'none', reason: `http_${res.status}` };
    } catch {
      return { kind: 'none', reason: controller.signal.aborted ? 'timeout' : 'network' };
    } finally {
      clearTimeout(timer);
    }
  }

  const subscriber = (account: string) => `/v1/subscribers/${encodeURIComponent(account)}`;

  return {
    receipt(account: string, p: Proof): Promise<ServerAnswer> {
      return call(
        'POST',
        '/v1/receipts',
        p.store === 'app_store'
          ? { app_user_id: account, signed_transaction: p.proof }
          : { app_user_id: account, store: 'play_store', product_id: p.productId, purchase_token: p.proof }
      );
    },
    restore(account: string, mode: 'auto' | 'explicit', proofs: Proof[]): Promise<ServerAnswer> {
      return call('POST', `${subscriber(account)}/restore`, {
        mode,
        signed_transactions: proofs.filter((p) => p.store === 'app_store').map((p) => p.proof),
        play_purchases: proofs
          .filter((p) => p.store === 'play_store')
          .map((p) => ({ product_id: p.productId, purchase_token: p.proof })),
      });
    },
    subscriber(account: string): Promise<ServerAnswer> {
      return call('GET', subscriber(account));
    },
  };
}

export type Transport = ReturnType<typeof createTransport>;

/** RevenuRat's `entitlements` map in the kit's spelling; fields it doesn't name are ignored. */
export function readEntitlements(body: Record<string, unknown>): Record<string, Entitlement> {
  const out: Record<string, Entitlement> = {};
  const map = body.entitlements;
  if (!map || typeof map !== 'object') return out;
  for (const [name, raw] of Object.entries(map as Record<string, Record<string, unknown>>)) {
    if (!raw || typeof raw !== 'object') continue;
    const store = raw.store;
    const env = raw.environment;
    out[name] = {
      active: raw.active === true,
      expiresAt: str(raw.expires_at),
      productId: str(raw.product_id) ?? '',
      store: store === 'play_store' || store === 'manual' ? store : 'app_store',
      environment: env === 'Sandbox' || env === 'Production' ? env : null,
      willRenew: typeof raw.will_renew === 'boolean' ? raw.will_renew : null,
      grace: raw.grace === true,
    };
  }
  return out;
}

