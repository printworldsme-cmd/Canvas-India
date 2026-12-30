import { afterEach, expect, it, vi } from 'vitest';
import worker from './worker.js';

afterEach(() => vi.unstubAllGlobals());

it('requires a matching Razorpay capture or verified zero-total coupon before marking orders paid', async () => {
  const create = vi.fn(async ({ data }) => ({ id: 'test-order', ...data }));
  const prisma = {
    order: { findUnique: vi.fn().mockResolvedValue(null) },
    product: { findMany: async () => [{ id: 'p1', basePrice: 1000, storefront: {} }] },
    customer: { findFirst: vi.fn().mockResolvedValue({ id: 'customer' }) },
    $transaction: async (run: (tx: unknown) => unknown) => run({ order: { create } }),
  };
  const services = { discounts: {
    validateDiscount: vi.fn().mockResolvedValue({ discountId: 'coupon', discountAmount: 1000 }),
    recordRedemption: vi.fn(),
  } };
  const base = {
    items: [{ productId: 'p1', title: 'Test print', price: 1000, quantity: 1 }],
    orderNumber: 'CI-20261114-9999', customerEmail: 'test@example.test', subtotal: 1000, total: 1180,
  };
  const place = (input: unknown, path = '') => worker.fetch(new Request('https://test.invalid/api/v1/storefront/orders' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  }), { _prisma: prisma, _services: services, RAZORPAY_KEY_ID: 'test', RAZORPAY_KEY_SECRET: 'test' } as never);
  const payment = { id: 'pay_test', status: 'captured', captured: true, amount: 118000, amount_refunded: 0, currency: 'INR', order_id: 'order_test' };
  const gateway = vi.fn().mockImplementation(async (url: string) => Response.json(url.includes('/payments/')
    ? payment : { receipt: base.orderNumber, amount_paid: 118000, currency: 'INR' }));
  vi.stubGlobal('fetch', gateway);

  expect((await place({ ...base, payment: { status: 'captured' } })).status).toBe(400);
  expect((await place({ status: 'captured' }, '/test-order/payment')).status).toBe(404);
  expect(gateway).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();

  const online = { ...base, payment: { razorpayPaymentId: payment.id } };
  gateway.mockResolvedValueOnce(Response.json({ ...payment, captured: false }));
  expect((await place(online)).status).toBe(409);
  gateway.mockResolvedValueOnce(Response.json(payment)).mockResolvedValueOnce(Response.json({ receipt: 'other-order', amount_paid: 118000, currency: 'INR' }));
  expect((await place(online)).status).toBe(409);
  expect(create).not.toHaveBeenCalled();
  expect((await place(online)).status).toBe(201);
  expect(create.mock.calls[0][0].data.payments.create[0]).toMatchObject({ providerRef: payment.id, amount: 1180, status: 'PAID' });

  gateway.mockClear();
  expect((await place({ ...base, total: 0, couponCode: 'FREE' })).status).toBe(201);
  expect(create.mock.calls[1][0].data).toMatchObject({ total: 0, discount: 1000, paymentStatus: 'PAID' });
  expect(create.mock.calls[1][0].data.payments).toBeUndefined();
  expect(services.discounts.recordRedemption).toHaveBeenCalled();
  expect(gateway).not.toHaveBeenCalled();

  // A browser that reports a tampered total (e.g. Rs 1 for a Rs 1,000 order) is refused before payment is even checked.
  gateway.mockClear();
  const createdBefore = create.mock.calls.length;
  expect((await place({ ...base, total: 1, payment: { razorpayPaymentId: payment.id } })).status).toBe(409);
  expect(gateway).not.toHaveBeenCalled();
  expect(create.mock.calls.length).toBe(createdBefore);
});

it('accepts express shipping (flat 199) on online orders, whether the browser sends the method or only the fee', async () => {
  const create = vi.fn(async ({ data }) => ({ id: 'test-order', ...data }));
  const prisma = {
    order: { findUnique: vi.fn().mockResolvedValue(null) },
    product: { findMany: async () => [{ id: 'p1', basePrice: 1000, storefront: {} }] },
    customer: { findFirst: vi.fn().mockResolvedValue({ id: 'customer' }) },
    $transaction: async (run: (tx: unknown) => unknown) => run({ order: { create } }),
  };
  const place = (input: unknown) => worker.fetch(new Request('https://test.invalid/api/v1/storefront/orders', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  }), { _prisma: prisma, _services: { discounts: { validateDiscount: vi.fn(), recordRedemption: vi.fn() } }, RAZORPAY_KEY_ID: 'test', RAZORPAY_KEY_SECRET: 'test' } as never);
  // Rs 1,000 print: 180 GST + 199 express = 1,379 (standard shipping would be free).
  const payment = { id: 'pay_x', status: 'captured', captured: true, amount: 137900, amount_refunded: 0, currency: 'INR', order_id: 'order_x' };
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) => Response.json(url.includes('/payments/')
    ? payment : { receipt: 'CI-20261223-0001', amount_paid: 137900, currency: 'INR' })));
  const base = {
    items: [{ productId: 'p1', title: 'Test print', price: 1000, quantity: 1 }],
    orderNumber: 'CI-20261223-0001', customerEmail: 'test@example.test', subtotal: 1000, tax: 180, total: 1379,
    payment: { razorpayPaymentId: payment.id },
  };

  // Today's storefront sends only the fee.
  expect((await place({ ...base, shippingFee: 199 })).status).toBe(201);
  // A storefront that sends the method is accepted too.
  prisma.order.findUnique.mockResolvedValue(null);
  expect((await place({ ...base, orderNumber: 'CI-20261223-0001', shippingMethod: 'express', shippingFee: 199 })).status).toBe(201);
  // Claiming express-level total without paying the express fee still fails: total must match the fee charged.
  expect((await place({ ...base, shippingFee: 0, total: 1180 + 50 })).status).toBe(409);
});

it('exposes public Razorpay keyId from config and order endpoints without leaking the secret', async () => {
  const baseEnv = { _prisma: {}, _services: {} };
  const getConfig = (env: Record<string, unknown>) =>
    worker.fetch(new Request('https://test.invalid/api/v1/payments/razorpay/config'), env as never);

  const missingRes = await getConfig({ ...baseEnv, RAZORPAY_KEY_ID: 'rzp_test_123' });
  expect(missingRes.status).toBe(200);
  expect(await missingRes.json()).toEqual({ configured: false, keyId: null });

  const placeholderRes = await getConfig({
    ...baseEnv,
    RAZORPAY_KEY_ID: 'rzp_test_placeholder',
    RAZORPAY_KEY_SECRET: 'super_secret_value',
  });
  expect(placeholderRes.status).toBe(200);
  expect(await placeholderRes.json()).toEqual({ configured: false, keyId: null });

  const okRes = await getConfig({
    ...baseEnv,
    RAZORPAY_KEY_ID: ' rzp_live_public123 ',
    RAZORPAY_KEY_SECRET: 'super_secret_value',
  });
  expect(okRes.status).toBe(200);
  const okBody = await okRes.text();
  expect(okBody).not.toContain('super_secret_value');
  expect(JSON.parse(okBody)).toEqual({ configured: true, keyId: 'rzp_live_public123' });

  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ id: 'order_abc123' })));
  const orderRes = await worker.fetch(
    new Request('https://test.invalid/api/v1/payments/razorpay/order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 500, currency: 'INR', receipt: 'CI-TEST-1' }),
    }),
    { ...baseEnv, RAZORPAY_KEY_ID: ' rzp_live_public123 ', RAZORPAY_KEY_SECRET: 'super_secret_value' } as never,
  );
  expect(orderRes.status).toBe(200);
  const orderBody = await orderRes.text();
  expect(orderBody).not.toContain('super_secret_value');
  expect(JSON.parse(orderBody)).toEqual({
    providerRef: 'order_abc123',
    clientSecretOrOrderId: 'order_abc123',
    keyId: 'rzp_live_public123',
  });
});
