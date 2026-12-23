// Proof that a storefront caller owns an order, for actions such as cancelling it.
//
// Two ways to prove it:
//  1. An order access token: an HMAC-signed (orderNumber, email) pair the backend hands to the browser that placed
//     the order. Kept by that browser; never derivable from the order number and email alone.
//  2. A Supabase login (storefront account) whose email matches the order's customer email.

const enc = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function createOrderAccessToken(orderNumber: string, email: string, secret: string): Promise<string> {
  const payload = toBase64Url(enc.encode(JSON.stringify({ o: orderNumber.trim(), e: email.trim().toLowerCase() })));
  return `${payload}.${await hmacHex(secret, `order-access:${payload}`)}`;
}

/** True if `token` was issued by this backend for this order number and email. */
export async function verifyOrderAccessToken(token: unknown, orderNumber: string, email: string, secret: string): Promise<boolean> {
  if (typeof token !== 'string' || token.length > 2000) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sig) || !sameString(await hmacHex(secret, `order-access:${payload}`), sig)) return false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    return parsed?.o === orderNumber.trim() && typeof parsed?.e === 'string' && parsed.e === email.trim().toLowerCase();
  } catch {
    return false;
  }
}

// The storefront's public Supabase project (same values the storefront ships to every browser).
const DEFAULT_SUPABASE_URL = 'https://akyzyctnhskpyextkigp.supabase.co';
const DEFAULT_SUPABASE_KEY = 'sb_publishable_OrFdJy-OMX1gxlg27iVjmA_Jw9y5922';

/** Email of the signed-in storefront customer (Authorization: Bearer <Supabase access token>), or null. */
export async function storefrontUserEmail(
  request: Request,
  env: { SUPABASE_URL?: string; SUPABASE_ANON_KEY?: string; _storefrontUserEmail?: (request: Request) => Promise<string | null> },
): Promise<string | null> {
  if (typeof env._storefrontUserEmail === 'function') return env._storefrontUserEmail(request);
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || token.length > 4000) return null;
  const url = (env.SUPABASE_URL?.trim() || DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
  try {
    const res = await fetch(`${url}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: env.SUPABASE_ANON_KEY?.trim() || DEFAULT_SUPABASE_KEY },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const user = (await res.json()) as { email?: unknown };
    return typeof user?.email === 'string' && user.email ? user.email.toLowerCase() : null;
  } catch {
    return null;
  }
}
