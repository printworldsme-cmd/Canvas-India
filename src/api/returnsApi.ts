import { buildApiUrl } from './productsApi';
import type { Order } from '../types/auth';
import { supabase } from '../lib/supabase';

// Proof of ownership the store backend hands to the browser that placed an order; needed to cancel it or ask for a
// return from this device without logging in. Kept per order number.
const ORDER_TOKENS_KEY = 'ci_order_access_tokens';

export function saveOrderAccessToken(orderNumber: string | undefined, token: unknown): void {
  if (!orderNumber || typeof token !== 'string' || !token) return;
  try {
    const all = JSON.parse(localStorage.getItem(ORDER_TOKENS_KEY) ?? '{}');
    all[orderNumber] = token;
    localStorage.setItem(ORDER_TOKENS_KEY, JSON.stringify(all));
  } catch {
    // Storage full or disabled: the customer can still cancel by logging in.
  }
}

function orderAccessToken(orderNumber: string): string | undefined {
  try {
    return JSON.parse(localStorage.getItem(ORDER_TOKENS_KEY) ?? '{}')[orderNumber] || undefined;
  } catch {
    return undefined;
  }
}

/** Headers proving who is asking: the signed-in customer's session, if any. */
async function ownerHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  try {
    const token = (await supabase.auth.getSession()).data.session?.access_token;
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch {
    // Not signed in.
  }
  return headers;
}

export interface ReturnInfo {
  found: boolean;
  orderId?: string;
  /** Returns can only be requested once the store has marked the order delivered. */
  delivered?: boolean;
  items?: { id: string; productNameSnapshot: string; quantity: number }[];
  returns?: { id: string; orderItemId: string; reason: string; status: string; createdAt: string }[];
}

/**
 * Copies a paid storefront order into the store backend so the admin can see it and
 * customers can file returns against it. Best effort: never blocks checkout.
 */
export async function mirrorOrderToBackend(
  order: Order,
  email: string | null,
  payment: { razorpayPaymentId?: string } = {},
  couponCode?: string | null,
): Promise<boolean> {
  const customerEmail = email || (order as any).guest_email || (order as any).customerEmail || 'customer@canvassindia.com';
  const isCod = order.payment_method === 'COD';
  if (!isCod && !payment.razorpayPaymentId && !(couponCode && Number(order.total) === 0)) {
    return false;
  }
  // Retried on network/server errors only. Safe to repeat: the backend dedupes on the order number.
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    try {
      const response = await sendMirror();
      if (response.ok) {
        saveOrderAccessToken(order.order_number, (await response.json().catch(() => ({})))?.accessToken);
        return true;
      }
      if (response.status < 500) return false;
    } catch (err) {
      console.warn('Could not sync order to the store backend:', err);
    }
  }
  return false;

  function sendMirror() {
    return fetch(buildApiUrl('storefront/orders'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: order.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(order.id) ? order.id : undefined,
        orderNumber: order.order_number,
        customerEmail,
        customerPhone: order.shipping_address?.phone ?? order.guest_phone ?? undefined,
        customerName: order.shipping_address?.name,
        paymentMethod: isCod ? 'COD' : undefined,
        items: (order.items ?? []).map((item) => ({
          productId: item.product_id,
          title: item.title,
          price: item.price,
          quantity: item.quantity,
          imageUrl: item.image_url,
          customizationDetails: item.customization_details,
        })),
        subtotal: order.subtotal,
        discount: order.discount,
        shippingFee: order.shipping_fee,
        tax: order.tax,
        total: order.total,
        shippingAddress: order.shipping_address,
        couponCode: couponCode || undefined,
        payment: payment.razorpayPaymentId
          ? { razorpayPaymentId: payment.razorpayPaymentId, status: 'captured' }
          : (isCod ? { provider: 'COD', status: 'pending' } : undefined),
      }),
    });
  }
}

export async function getReturnInfo(orderNumber: string, email: string, kind: 'returns' | 'replacements' = 'returns'): Promise<ReturnInfo> {
  const url = `${buildApiUrl(`storefront/${kind}`)}?orderNumber=${encodeURIComponent(orderNumber)}&email=${encodeURIComponent(email)}`;
  const res = await fetch(url);
  if (!res.ok) return { found: false };
  return res.json();
}

export async function requestReturn(
  orderNumber: string,
  email: string,
  orderItemId: string,
  reason: string,
  kind: 'returns' | 'replacements' = 'returns',
): Promise<void> {
  const res = await fetch(buildApiUrl(`storefront/${kind}`), {
    method: 'POST',
    headers: await ownerHeaders(),
    body: JSON.stringify({ orderNumber, email, orderItemId, reason, accessToken: orderAccessToken(orderNumber) }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.message || 'Could not submit your return request.');
  }
}

export interface LiveOrderStatus {
  found: boolean;
  orderStatus?: string;
  shippingStatus?: string;
  /** True only until the store starts production. */
  cancellable?: boolean;
}

export async function getLiveOrderStatus(orderNumber: string, email: string): Promise<LiveOrderStatus> {
  const url = `${buildApiUrl('storefront/orders/status')}?orderNumber=${encodeURIComponent(orderNumber)}&email=${encodeURIComponent(email)}`;
  const res = await fetch(url);
  if (!res.ok) return { found: false };
  return res.json();
}

export async function cancelOrder(orderNumber: string, email: string): Promise<void> {
  const res = await fetch(buildApiUrl('storefront/orders/status'), {
    method: 'POST',
    headers: await ownerHeaders(),
    body: JSON.stringify({ orderNumber, email, accessToken: orderAccessToken(orderNumber) }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.message || 'Could not cancel this order.');
  }
}
