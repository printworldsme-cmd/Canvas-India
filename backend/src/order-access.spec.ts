import { describe, expect, it, vi } from 'vitest';
import worker from './worker.js';
import { createOrderAccessToken, verifyOrderAccessToken } from './common/order-access.js';

const SECRET = 'test-secret';
const ORDER = { id: 'o1', orderNumber: 'CI-20261223-1234', customerId: 'c1', orderStatus: 'CONFIRMED', shippingStatus: 'NOT_SHIPPED' };

function setup(signedInEmail: string | null = null) {
  const cancelByCustomer = vi.fn();
  const prisma = {
    order: {
      findFirst: vi.fn().mockResolvedValue(ORDER),
      findUnique: vi.fn().mockResolvedValue({
        id: 'o1', orderNumber: ORDER.orderNumber, total: 1180,
        customer: { email: 'buyer@example.test' }, payments: [{ providerRef: 'pay_real' }],
      }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    customer: { findFirst: vi.fn().mockResolvedValue({ id: 'c9' }), findUnique: vi.fn().mockResolvedValue(null) },
  };
  const env = {
    _prisma: prisma, JWT_ACCESS_SECRET: SECRET,
    _services: { orders: { cancelByCustomer, isCustomerCancellable: () => true } },
    _storefrontUserEmail: async () => signedInEmail,
  };
  const call = (path: string, init?: RequestInit) => worker.fetch(new Request('https://test.invalid/api/v1' + path, init), env as never);
  const post = (path: string, body: unknown) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { call, post, prisma, cancelByCustomer };
}

describe('order access tokens', () => {
  it('only verify for the order number and email they were issued for', async () => {
    const token = await createOrderAccessToken('CI-20261223-1234', 'Buyer@Example.test', SECRET);
    expect(await verifyOrderAccessToken(token, 'CI-20261223-1234', 'buyer@example.test', SECRET)).toBe(true);
    expect(await verifyOrderAccessToken(token, 'CI-20261223-9999', 'buyer@example.test', SECRET)).toBe(false);
    expect(await verifyOrderAccessToken(token, 'CI-20261223-1234', 'other@example.test', SECRET)).toBe(false);
    expect(await verifyOrderAccessToken(token, 'CI-20261223-1234', 'buyer@example.test', 'wrong-secret')).toBe(false);
    expect(await verifyOrderAccessToken(token.slice(0, -2) + '00', 'CI-20261223-1234', 'buyer@example.test', SECRET)).toBe(false);
  });
});

describe('customer order cancellation', () => {
  const target = { orderNumber: 'CI-20261223-1234', email: 'buyer@example.test' };

  it('refuses a caller who only knows the order number and email', async () => {
    const { post, cancelByCustomer } = setup();
    const res = await post('/storefront/orders/status', target);
    expect(res.status).toBe(401);
    expect(cancelByCustomer).not.toHaveBeenCalled();
    expect((await post('/storefront/orders/status', { ...target, accessToken: 'forged.' + 'a'.repeat(64) })).status).toBe(401);
  });

  it('cancels for the browser holding the access token, or a customer signed in with the order email', async () => {
    const token = await createOrderAccessToken(target.orderNumber, target.email, SECRET);
    const a = setup();
    expect((await a.post('/storefront/orders/status', { ...target, accessToken: token })).status).toBe(200);
    expect(a.cancelByCustomer).toHaveBeenCalledWith('o1');

    const b = setup('buyer@example.test');
    expect((await b.post('/storefront/orders/status', target)).status).toBe(200);

    const c = setup('someone-else@example.test');
    expect((await c.post('/storefront/orders/status', target)).status).toBe(401);
  });

  it('keeps the read-only status lookup working without a login', async () => {
    const { call } = setup();
    const res = await call(`/storefront/orders/status?orderNumber=${target.orderNumber}&email=${target.email}`);
    expect(await res.json()).toMatchObject({ found: true, cancellable: true });
  });
});

describe('order privacy', () => {
  it('lists orders only for a signed-in customer, ignoring any email in the URL', async () => {
    const anon = setup();
    expect((await anon.call('/storefront/orders?email=buyer@example.test')).status).toBe(401);
    expect(anon.prisma.order.findMany).not.toHaveBeenCalled();

    const signedIn = setup('me@example.test');
    expect((await signedIn.call('/storefront/orders?email=buyer@example.test')).status).toBe(200);
    expect(signedIn.prisma.order.findMany.mock.calls[0][0].where).toEqual({ customer: { email: 'me@example.test' } });
  });

  it('does not return order details or a token to someone resending an existing order number', async () => {
    const { post } = setup();
    const base = { orderNumber: 'CI-20261223-1234', customerEmail: 'x@example.test', items: [{ productId: 'p', title: 't', price: 1, quantity: 1 }], total: 1 };
    const stranger = await (await post('/storefront/orders', { ...base, payment: { razorpayPaymentId: 'pay_guess' } })).json();
    expect(stranger).toEqual({ id: 'o1', orderNumber: 'CI-20261223-1234', total: 1180 });

    const owner = await (await post('/storefront/orders', { ...base, payment: { razorpayPaymentId: 'pay_real' } })).json();
    expect(await verifyOrderAccessToken(owner.accessToken, 'CI-20261223-1234', 'buyer@example.test', SECRET)).toBe(true);
  });
});
