import { Occasions, isOccasionSlug } from './catalog/occasions.js';
import { Reviews } from './commerce/reviews.js';
import { Broadcasts } from './growth/broadcasts.js';
import { HomepagePromotions } from './catalog/homepage-promotions.js';
import { HomepageTestimonials } from './catalog/homepage-testimonials.js';
import { HomepageLayout } from './catalog/homepage-layout.js';
import { isSupportPage, SupportPages } from './catalog/support-pages.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Prisma } from './generated/prisma/client.js';
import { getQueryCompilerWasm } from './common/prisma-wasm/wasm-loader.js';
import { createServicesContainer, ServicesContainer } from './common/services-container.js';
import { hashPassword, verifyPassword, sha256Hex } from './common/crypto/password.js';
import { randomBytes, createHmac } from 'node:crypto';
import { WorkerShapes } from './customization/shapes/worker-shapes.js';
import { StyleLayouts } from './customization/style-layouts.js';
import { checkCustomItemPrices, type PriceCheckResult } from './commerce/orders/custom-price-check.js';
import { createOrderAccessToken, storefrontUserEmail, verifyOrderAccessToken } from './common/order-access.js';
import { resolveAdminRead } from './common/admin-read-routes.js';
import { HeroImages } from './catalog/hero-images.js';
import { HERO_IMAGE_SLOTS, isHeroImageSlot } from './catalog/hero-image-slots.js';
import { WorkerShipping } from './shipping/worker-shipping.js';
import { CodFinance } from './shipping/cod-finance.js';
import { sendOrderEmail, type OrderEmailEnv } from './common/order-emails.js';
import { buildInvoice, loadBusinessProfile } from './commerce/invoice.js';
import { verifyCapturedOrderPayment } from './commerce/orders/razorpay-capture.js';
import { AdminOrders } from './commerce/orders/admin-orders.js';
import { sendAdminWelcomeEmail } from './common/email/welcome-email.js';

export interface Env {
  DATABASE_URL: string;
  HYPERDRIVE?: { connectionString: string };
  JWT_ACCESS_SECRET: string;
  JWT_ACCESS_EXPIRES_IN?: string;
  JWT_REFRESH_SECRET?: string;
  JWT_REFRESH_EXPIRES_IN?: string;
  NODE_ENV?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  CUSTOM_PRICE_ENFORCE?: string; // "true" = refuse Cash on Delivery orders whose customized-item price fails the check
  SUPABASE_URL?: string; // storefront Supabase project, to recognise signed-in customers (defaults to the live one)
  SUPABASE_ANON_KEY?: string;
  DELHIVERY_API_TOKEN?: string;
  DELHIVERY_PICKUP_LOCATION?: string;
  DELHIVERY_MODE?: string;
  DELHIVERY_PICKUP_PINCODE?: string;
  DELHIVERY_PICKUP_PHONE?: string;
  DELHIVERY_PICKUP_ADDRESS?: string;
  DELHIVERY_PICKUP_CITY?: string;
  DELHIVERY_PICKUP_STATE?: string;
  DELHIVERY_SELLER_NAME?: string;
  DELHIVERY_SELLER_GST?: string;
  DELHIVERY_HSN_CODE?: string;
  DELHIVERY_WEBHOOK_SECRET?: string;
  DELIVERY_GRAMS_PER_SQ_IN_CANVAS?: string;
  DELIVERY_GRAMS_PER_SQ_IN_ACRYLIC?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  MAIL_FROM?: string;
  MAIL_REPLY_TO?: string;
  ADMIN_NOTIFY_EMAIL?: string;
  STORE_NAME?: string;
  STORE_URL?: string;
  ADMIN_URL?: string;
  BUSINESS_LEGAL_NAME?: string;
  BUSINESS_ADDRESS?: string;
  BUSINESS_STATE?: string;
  BUSINESS_GSTIN?: string;
  BUSINESS_PHONE?: string;
  BUSINESS_EMAIL?: string;
  INVOICE_PREFIX?: string;
  PRICES_INCLUDE_GST?: string;
  GST_RATE?: string;
  INVOICE_HSN_CODE?: string;
}

let cachedWasmModule: any = null;

async function getServices(env: Env): Promise<{ prisma: PrismaClient; services: ServicesContainer }> {
  if ((env as any)._services && (env as any)._prisma) {
    return { prisma: (env as any)._prisma, services: (env as any)._services };
  }
  const connectionString = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
  const adapter = new PrismaPg({ connectionString, max: 4, connectionTimeoutMillis: 5000 });
  const prisma = new PrismaClient({ adapter });
  const engineConfig = (prisma as any)._engine?.config || (prisma as any)._engineConfig;
  if (engineConfig?.compilerWasm) {
    if (!cachedWasmModule) {
      cachedWasmModule = await getQueryCompilerWasm();
    }
    if (cachedWasmModule) {
      engineConfig.compilerWasm.getQueryCompilerWasmModule = async () => cachedWasmModule;
    }
  }
  const services = createServicesContainer(prisma);
  services.orders.setRefundGateway(async (gatewayPaymentId, amountPaise, notes) => {
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      throw new Error('Razorpay credentials are not configured');
    }
    const auth = btoa(`${env.RAZORPAY_KEY_ID.trim()}:${env.RAZORPAY_KEY_SECRET.trim()}`);
    const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(gatewayPaymentId)}/refund`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: amountPaise, speed: 'normal', notes }),
      signal: AbortSignal.timeout(15000),
    });
    const data = (await response.json().catch(() => ({}))) as { id?: string; status?: string; error?: { description?: string } };
    if (!response.ok || !data.id) {
      throw new Error(data.error?.description || `Razorpay refund failed (${response.status})`);
    }
    return { id: data.id, status: data.status ?? 'created' };
  });
  return { prisma, services };
}

async function delhiveryPostalCode(pin: string, token: string) {
  const response = await fetch(`https://track.delhivery.com/c/api/pin-codes/json/?filter_codes=${encodeURIComponent(pin)}`, {
    headers: { Authorization: `Token ${token.trim()}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Delhivery serviceability check failed');
  const data = await response.json() as { delivery_codes?: { postal_code?: { cod?: string; pre_paid?: string; city?: string; district?: string; state_code?: string } }[] };
  return data.delivery_codes?.[0]?.postal_code ?? null;
}

// Shared by COD checkout and the pre-payment validation endpoint: re-verifies catalog item
// prices/stock against the real product record (custom/customized items are exempt - they have
// no fixed catalog price), and enforces the store-wide minimum order value. Returns a rejection
// message + HTTP status if the order should be refused, or null if it's fine to proceed.
async function validateOrderEligibility(prisma: PrismaClient, items: any[]): Promise<{ message: string; status: number } | null> {
  const catalogItems = items.filter(item => !item.customizationDetails && !item.customization_details);
  if (catalogItems.length) {
    const products = await prisma.product.findMany({
      where: { id: { in: catalogItems.map(item => item.productId || item.product_id) }, status: 'ACTIVE', deletedAt: null, productType: { isActive: true } },
      select: { id: true, basePrice: true, storefront: true },
    });
    const byId = new Map(products.map(product => [product.id, product]));
    if (catalogItems.some(item => {
      const product = byId.get(item.productId || item.product_id);
      return !product || Number(product.basePrice) !== Number(item.price) ||
        Number(product.basePrice) <= 0 ||
        (product.storefront as { stockStatus?: string } | null)?.stockStatus === 'Out of Stock';
    })) {
      return { message: 'An item or price changed. Refresh your cart and try again.', status: 409 };
    }
  }
  const subtotal = Math.round(items.reduce((sum, item) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 1), 0) * 100) / 100;
  const minOrderSetting = await prisma.storeSetting?.findUnique({ where: { key: 'min_order_value' } }).catch(() => null);
  const minOrderValue = Number(minOrderSetting?.value) || 0;
  if (minOrderValue > 0 && subtotal < minOrderValue) {
    return { message: `Minimum order value is ₹${minOrderValue}. Add more items to your cart to checkout.`, status: 400 };
  }
  return null;
}

const ALLOWED_ORIGIN_PATTERNS = [
  /^http:\/\/localhost:(3000|3001|5173|5174)$/,
  /^http:\/\/127\.0\.0\.1:(3000|3001|5173|5174)$/,
  /^https:\/\/(.*\.)?canvaschamp\.in$/,
  /^https:\/\/(.*\.)?canvasindia\.com$/,
  /^https:\/\/(.*\.)?canvassindia\.com$/,
  /^https:\/\/.*\.pages\.dev$/,
  /^https:\/\/.*\.workers\.dev$/,
];

function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return false;
  return ALLOWED_ORIGIN_PATTERNS.some((pattern) => pattern.test(origin));
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin');
  const allowed = isOriginAllowed(origin);

  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, X-Requested-With',
    'Access-Control-Max-Age': '86400',
  };

  if (allowed && origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
  }

  return headers;
}

function jsonResponse(data: any, status = 200, request?: Request): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...(request ? corsHeaders(request) : {}),
  };
  return new Response(JSON.stringify(data), { status, headers });
}

async function verifyJwt(token: string, secret: string): Promise<any | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, signatureB64] = parts;

    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );

    const data = encoder.encode(`${headerB64}.${payloadB64}`);
    const signature = Uint8Array.from(atob(signatureB64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

    const valid = await crypto.subtle.verify('HMAC', key, signature, data);
    if (!valid) return null;

    const payload = JSON.parse(atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/')));
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) return null;

    return payload;
  } catch {
    return null;
  }
}

async function signJwt(payload: Record<string, any>, secret: string, expiresInSeconds: number): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    iat: now,
    exp: now + expiresInSeconds,
  };

  const toB64Url = (obj: any) =>
    btoa(JSON.stringify(obj))
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

  const headerB64 = toB64Url({ alg: 'HS256', typ: 'JWT' });
  const payloadB64 = toB64Url(fullPayload);
  const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  const sigBuffer = await crypto.subtle.sign('HMAC', key, data);
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sigBuffer)))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  return `${headerB64}.${payloadB64}.${sigB64}`;
}

async function authenticate(request: Request, env: Env, prisma: PrismaClient): Promise<{ user: any; error?: Response }> {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { user: null, error: jsonResponse({ statusCode: 401, message: 'Unauthorized' }, 401, request) };
  }

  const token = authHeader.slice(7);
  const secret = env.JWT_ACCESS_SECRET || 'change-me';
  const payload = await verifyJwt(token, secret);
  if (!payload || !payload.sub) {
    return { user: null, error: jsonResponse({ statusCode: 401, message: 'Unauthorized' }, 401, request) };
  }

  const adminUser = await prisma.adminUser.findUnique({
    where: { id: payload.sub },
    include: { role: { include: { permissions: { include: { permission: true } } } } },
  });

  if (!adminUser || !adminUser.isActive) {
    return { user: null, error: jsonResponse({ statusCode: 401, message: 'Account is inactive or no longer exists' }, 401, request) };
  }

  const tokenIssuedAt = (payload.iat || 0) * 1000;
  if (tokenIssuedAt < adminUser.updatedAt.getTime()) {
    return { user: null, error: jsonResponse({ statusCode: 401, message: 'Session invalidated by a recent account change' }, 401, request) };
  }

  const permissions = adminUser.role.permissions.map((rp) => rp.permission.key);
  return {
    user: {
      id: adminUser.id,
      email: adminUser.email,
      roleId: adminUser.roleId,
      roleName: adminUser.role.name,
      permissions,
    },
  };
}

function checkPermission(user: any, required: string[], request: Request): Response | null {
  const hasAll = required.every((p) => user.permissions?.includes(p));
  if (!hasAll) {
    return jsonResponse(
      { statusCode: 403, message: `Missing required permission(s): ${required.join(', ')}`, error: 'Forbidden' },
      403,
      request,
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// Public website visibility. The website only shows products that are ACTIVE
// and whose category (product type) has not been hidden; the admin sees all.
// ---------------------------------------------------------------------------

const PRODUCT_LIST_INCLUDE = { productType: true, categories: { include: { category: true } } } as const;

/** True when the database has not been migrated to include product_types.is_active yet. */
function isMissingColumnError(err: any): boolean {
  return err?.code === 'P2022' || /column .* does not exist/i.test(String(err?.message ?? ''));
}

async function isSignedInAdmin(request: Request, env: Env, prisma: PrismaClient): Promise<boolean> {
  const header = request.headers.get('Authorization');
  if (!header || !header.startsWith('Bearer ')) return false;
  const { user, error } = await authenticate(request, env, prisma);
  return !error && Boolean(user?.permissions?.includes('products.view'));
}

async function findPublicProducts(prisma: PrismaClient) {
  const live = { deletedAt: null, status: 'ACTIVE' as const };
  const list = (where: any) =>
    prisma.product.findMany({ where, include: PRODUCT_LIST_INCLUDE, orderBy: { createdAt: 'desc' } });
  try {
    return await list({ ...live, productType: { isActive: true } });
  } catch (err: any) {
    // Deployed before the visibility migration was applied: hide by status only.
    if (isMissingColumnError(err)) return list(live);
    throw err;
  }
}

function isPubliclyVisible(product: { status?: string; productType?: { isActive?: boolean } | null }): boolean {
  return product.status === 'ACTIVE' && product.productType?.isActive !== false;
}

const GENERIC_CUSTOM_STYLE_REGEX = /^(canvas|acrylic)-(single|classic|round|triangle|heart|oval|wall-art|collage|hexagon|split|mosaic|lyric|digital-painting|quotes|bus-roll|banner|pop-art|word-art|square|panoramic|print)$/i;

function isPersonalizedCustomItem(item: any): boolean {
  if (!item) return false;
  const details = item.customizationDetails || item.customization_details;
  if (!details) return false;

  // 1. Explicit flags from customizer
  if (details.hasUserUploadedPhoto === true) return true;
  if (details.hasUserUploadedPhoto === false || details.isReadyMadeCatalogue === true) return false;

  // 2. Source product from catalogue
  const source = String(details.sourceProductId || details.sourceProductSlug || '').toLowerCase();
  if (source && !GENERIC_CUSTOM_STYLE_REGEX.test(source) && source !== 'canvas' && source !== 'acrylic' && source !== 'single') {
    return false; // Ready-made catalogue design customized for size/frame!
  }

  // 3. Virtual or workbench product IDs
  const productId = String(item.productId || item.product_id || '').toLowerCase();
  const title = String(item.title || item.name || '').toLowerCase();
  if (productId.startsWith('custom-') || productId.startsWith('bench-')) return true;

  // 4. Generic customizer names
  const genericPrefixes = ['single print', 'classic canvas', 'wall display', 'round canvas', 'heart canvas', 'split canvas', 'canvas collage', 'acrylic print'];
  if (genericPrefixes.some(g => title.startsWith(g) || productId.startsWith(g))) {
    return true;
  }

  // 5. If no catalogue source, it's a personalized item
  return !source;
}

async function findPublicProductTypes(prisma: PrismaClient) {
  try {
    return await prisma.productType.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } });
  } catch (err: any) {
    if (isMissingColumnError(err)) return prisma.productType.findMany({ orderBy: { name: 'asc' } });
    throw err;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;
    const query = Object.fromEntries(url.searchParams.entries());
    // Emails run after the response is sent and can never fail the request.
    const background = (task: Promise<unknown>) => {
      if (ctx?.waitUntil) ctx.waitUntil(task);
      else void task.catch(() => undefined);
    };

    let requestPrisma: PrismaClient | undefined;
    try {
      const { prisma, services } = await getServices(env);
      if (!(env as Env & { _prisma?: PrismaClient })._prisma) requestPrisma = prisma;
      if (pathname === '/api/v1/occasions' && method === 'GET') {
        return jsonResponse(await new Occasions(prisma).list(), 200, request);
      }
      const publicOccasionCover = pathname.match(/^\/api\/v1\/occasions\/([^/]+)\/cover$/);
      if (publicOccasionCover && method === 'GET' && isOccasionSlug(publicOccasionCover[1])) {
        const occasions = new Occasions(prisma);
        const slug = publicOccasionCover[1];
        const cover = await occasions.exists(slug) ? await occasions.images.get(slug) : null;
        if (!cover?.contentBytes) return jsonResponse({ message: 'Cover not found.' }, 404, request);
        return new Response(new Uint8Array(cover.contentBytes), { headers: {
          ...corsHeaders(request), 'Content-Type': cover.mimeType, 'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, no-cache', ETag: `"${cover.checksum}"`,
        } });
      }
      const adminOccasion = pathname.match(/^\/api\/v1\/admin\/occasions(?:\/([^/]+)(\/cover|\/visibility)?)?$/);
      if (adminOccasion) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, ['products.edit'], request);
        if (denied) return denied;
        const [, slug, action] = adminOccasion;
        const occasions = new Occasions(prisma);
        if (!slug && method === 'GET') return jsonResponse(await occasions.list(true), 200, request);
        if (slug && !isOccasionSlug(slug)) return jsonResponse({ message: 'Invalid occasion URL.' }, 400, request);
        if (!slug && method === 'POST') {
          const body = await request.json() as { slug?: string };
          return jsonResponse(await occasions.save(typeof body?.slug === 'string' ? body.slug : '', body, true, user.id), 201, request);
        }
        if (slug && !action && method === 'PUT') {
          return jsonResponse(await occasions.save(slug, await request.json(), false, user.id), 200, request);
        }
        if (slug && !action && method === 'DELETE') {
          await occasions.setVisibility(slug, 'deleted', user.id);
          return new Response(null, { status: 204, headers: corsHeaders(request) });
        }
        if (slug && action === '/visibility' && method === 'PUT') {
          const body = await request.json() as { hidden?: unknown };
          if (typeof body?.hidden !== 'boolean') return jsonResponse({ message: 'Choose whether to hide or show the occasion.' }, 400, request);
          await occasions.setVisibility(slug, body.hidden ? 'hidden' : 'visible', user.id);
          return new Response(null, { status: 204, headers: corsHeaders(request) });
        }
        if (slug && action === '/cover' && (method === 'POST' || method === 'DELETE')) {
          if (!await occasions.exists(slug)) return jsonResponse({ message: 'Occasion not found.' }, 404, request);
          if (method === 'POST') return jsonResponse(await occasions.images.upload(slug, request, user.id), 200, request);
          await occasions.images.reset(slug, user.id);
          return new Response(null, { status: 204, headers: corsHeaders(request) });
        }
      }
      // Public: approved reviews shown on a product page.
      const productReviews = pathname.match(/^\/api\/v1\/products\/([^/]+)\/reviews$/);
      if (productReviews && method === 'GET') {
        return jsonResponse(await new Reviews(prisma).listApprovedForProduct(productReviews[1]), 200, request);
      }

      // Storefront: a customer proves an order is theirs with its order number + email (same
      // check used for order status/cancellation), then sees what they can review or submits one.
      if (pathname === '/api/v1/storefront/reviews/eligible' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as { orderNumber?: string; email?: string };
        if (!body.orderNumber || !body.email) return jsonResponse({ message: 'orderNumber and email are required' }, 400, request);
        return jsonResponse(await new Reviews(prisma).listReviewable(body.orderNumber, body.email), 200, request);
      }
      if (pathname === '/api/v1/storefront/reviews' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          orderNumber?: string; email?: string; orderItemId?: string; rating?: number; comment?: string;
        };
        if (!body.orderNumber || !body.email || !body.orderItemId) {
          return jsonResponse({ message: 'orderNumber, email and orderItemId are required' }, 400, request);
        }
        return jsonResponse(
          await new Reviews(prisma).create(body.orderNumber, body.email, body.orderItemId, Number(body.rating), String(body.comment ?? '')),
          201, request,
        );
      }

      // Admin: moderation queue.
      const adminReviews = pathname.match(/^\/api\/v1\/admin\/reviews(?:\/([^/]+))?$/);
      if (adminReviews) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const [, id] = adminReviews;
        const reviews = new Reviews(prisma);
        if (!id && method === 'GET') {
          const denied = checkPermission(user, ['reviews.view'], request);
          if (denied) return denied;
          return jsonResponse(await reviews.listForModeration(typeof query.status === 'string' ? query.status : undefined), 200, request);
        }
        if (id && method === 'PATCH') {
          const denied = checkPermission(user, ['reviews.manage'], request);
          if (denied) return denied;
          const body = (await request.json().catch(() => ({}))) as { status?: string; rejectionReason?: string };
          if (body.status !== 'APPROVED' && body.status !== 'REJECTED') {
            return jsonResponse({ message: "status must be 'APPROVED' or 'REJECTED'" }, 400, request);
          }
          return jsonResponse(await reviews.moderate(id, body.status, user.id, body.rejectionReason), 200, request);
        }
        if (id && method === 'DELETE') {
          const denied = checkPermission(user, ['reviews.manage'], request);
          if (denied) return denied;
          return jsonResponse(await reviews.remove(id), 200, request);
        }
      }

      if (pathname === '/api/v1/admin/audit-log' && method === 'GET') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, ['audit.view'], request);
        if (denied) return denied;
        const where: Record<string, unknown> = {};
        if (typeof query.entityType === 'string' && query.entityType) where.entityType = query.entityType;
        if (typeof query.action === 'string' && query.action) where.action = query.action;
        const take = Math.min(Number(query.limit) || 100, 200);
        const logs = await prisma.auditLog.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          take,
          include: { adminUser: { select: { name: true, email: true } } },
        });
        return jsonResponse(logs, 200, request);
      }

      if (pathname === '/api/v1/homepage-promotions' && method === 'GET') {
        return jsonResponse(await new HomepagePromotions(prisma).storefront(), 200, request);
      }
      if (pathname === '/api/v1/homepage-testimonials' && method === 'GET') {
        return jsonResponse(await new HomepageTestimonials(prisma).list(), 200, request);
      }
      if (pathname === '/api/v1/admin/homepage-testimonials' && (method === 'GET' || method === 'PUT')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, [method === 'GET' ? 'products.view' : 'products.edit'], request);
        if (denied) return denied;
        const testimonials = new HomepageTestimonials(prisma);
        const result = method === 'GET' ? await testimonials.list() : await testimonials.save(await request.json(), user.id);
        return jsonResponse(result, 200, request);
      }
      // Activity log: who changed what. Read-only; audit rows can never be edited or deleted from the API.
      if (pathname === '/api/v1/audit-logs' && method === 'GET') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, ['users.view'], request);
        if (denied) return denied;
        const q = (query.q || '').trim().slice(0, 60);
        const rows = await prisma.auditLog.findMany({
          where: q ? { OR: [{ action: { contains: q, mode: 'insensitive' } }, { entityType: { contains: q, mode: 'insensitive' } }] } : undefined,
          include: { adminUser: { select: { name: true, email: true } } },
          orderBy: { createdAt: 'desc' },
          take: Math.min(Math.max(Number(query.take) || 200, 1), 500),
        });
        return jsonResponse(rows, 200, request);
      }
      const support = pathname.match(/^\/api\/v1\/(admin\/)?support-pages\/([a-z-]+)$/);
      const supportPage = support?.[2];
      if (support && supportPage && isSupportPage(supportPage)) {
        const adminPrefix = support[1];
        const pages = new SupportPages(prisma);
        if (!adminPrefix && method === 'GET') return jsonResponse(await pages.read(supportPage), 200, request);
        if (adminPrefix && (method === 'GET' || method === 'PUT')) {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const denied = checkPermission(user, [method === 'GET' ? 'products.view' : 'products.edit'], request);
          if (denied) return denied;
          return jsonResponse(method === 'GET' ? await pages.admin(supportPage) : await pages.save(supportPage, await request.json(), user.id), 200, request);
        }
      }
      if (pathname === '/api/v1/homepage-layout' && method === 'GET') {
        return jsonResponse(await new HomepageLayout(prisma).settings(), 200, request);
      }
      if (pathname === '/api/v1/admin/homepage-layout' && (method === 'GET' || method === 'PUT')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, [method === 'GET' ? 'products.view' : 'products.edit'], request);
        if (denied) return denied;
        const layout = new HomepageLayout(prisma);
        const result = method === 'GET' ? await layout.settings() : await layout.save(await request.json(), user.id);
        return jsonResponse(result, 200, request);
      }
      if (pathname === '/api/v1/admin/homepage-promotions' && (method === 'GET' || method === 'PUT')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, ['discounts.manage'], request);
        if (denied) return denied;
        const promotions = new HomepagePromotions(prisma);
        const result = method === 'GET' ? await promotions.settings() : await promotions.save(await request.json(), user.id);
        return jsonResponse(result, 200, request);
      }

      const heroImage = pathname.match(/^\/api\/v1\/(admin\/)?hero-images(?:\/([^/]+))?$/);
      if (heroImage) {
        const [, admin, requestedSlot] = heroImage;
        const slot = isHeroImageSlot(requestedSlot) ? requestedSlot : null;
        const images = new HeroImages(prisma);
        if (requestedSlot && !slot) {
          return jsonResponse({ message: 'Unknown hero image page.' }, 404, request);
        }
        if (!admin && slot && method === 'GET') {
          const image = await images.get(slot);
          if (!image?.contentBytes?.length) {
            const fallback = new URL(HERO_IMAGE_SLOTS[slot].fallback, 'https://canvassindia.com');
            if (slot === 'home' && query.mobile === '1') fallback.searchParams.set('w', '1200');
            return new Response(null, {
              status: 307,
              headers: { ...corsHeaders(request), Location: fallback.href, 'Cache-Control': 'no-store' },
            });
          }
          const etag = `"${image.checksum}"`;
          const headers = {
            ...corsHeaders(request),
            'Content-Type': image.mimeType,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'public, no-cache',
            ETag: etag,
          };
          if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
          return new Response(new Uint8Array(image.contentBytes), { headers });
        }
        if (admin) {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const denied = checkPermission(user, ['products.edit'], request);
          if (denied) return denied;
          if (!slot && method === 'GET') return jsonResponse(await images.list(), 200, request);
          if (slot && method === 'POST') return jsonResponse(await images.upload(slot, request, user.id), 200, request);
          if (slot && method === 'DELETE') {
            await images.reset(slot, user.id);
            return new Response(null, { status: 204, headers: corsHeaders(request) });
          }
        }
        return jsonResponse({ message: 'Hero image route not found.' }, 404, request);
      }
      const adminRead = method === 'GET' ? resolveAdminRead(pathname, prisma, services, query.status) : null;
      if (adminRead) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, adminRead.permissions, request);
        if (denied) return denied;
        return jsonResponse(await adminRead.load(), 200, request);
      }
      if (pathname === '/api/v1/shapes' && method === 'GET') {
        return jsonResponse(await new WorkerShapes(prisma).approved(), 200, request);
      }
      if (pathname === '/api/v1/admin/shapes' || pathname.startsWith('/api/v1/admin/shapes/')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const shapes = new WorkerShapes(prisma);
        const review = pathname.match(/^\/api\/v1\/admin\/shapes\/([^/]+)\/(approve|reject)$/);
        const upload = pathname === '/api/v1/admin/shapes/upload' && method === 'POST';
        const permission = upload || method === 'PATCH' || method === 'DELETE' ? 'shapes.create' : review && method === 'POST'
          ? `shapes.${review[2]}` : 'shapes.view';
        const denied = checkPermission(user, [permission], request);
        if (denied) return denied;
        if (upload) return jsonResponse(await shapes.upload(request, user.id), 201, request);
        if (review && method === 'POST') {
          const body = await request.json() as any;
          return jsonResponse(await shapes.review(review[1], review[2] === 'approve' ? 'APPROVED' : 'REJECTED', user.id, body.reason), 200, request);
        }
        if (method === 'GET' && pathname === '/api/v1/admin/shapes')
          return jsonResponse(await shapes.list(query.status), 200, request);
        const detail = pathname.match(/^\/api\/v1\/admin\/shapes\/([^/]+)$/);
        if (method === 'GET' && detail) return jsonResponse(await shapes.get(detail[1]), 200, request);
        if (method === 'PATCH' && detail) return jsonResponse(await shapes.updateMetadata(detail[1], await request.json(), user.id), 200, request);
        if (method === 'DELETE' && detail) return jsonResponse(await shapes.remove(detail[1], user.id), 200, request);
        return jsonResponse({ message: 'Not found' }, 404, request);
      }
      // -------------------------------------------------------------
      // Customize page options — admin-managed customizer tab content
      // (wrap style, hardware, clipart, etc.) the storefront live-fetches.
      // -------------------------------------------------------------
      if (pathname === '/api/v1/option-categories' && method === 'GET') {
        const baseKey = query.baseKey;
        const materialScope = query.material as 'ACRYLIC' | 'CANVAS' | undefined;
        if (!baseKey) return jsonResponse({ statusCode: 400, message: 'baseKey is required' }, 400, request);
        const categories = await prisma.optionCategory.findMany({
          where: {
            baseKey,
            isActive: true,
            ...(materialScope ? { materialScope: { in: [materialScope, 'BOTH'] } } : {}),
          },
          include: { items: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
        });
        if (baseKey === 'canvas_thickness') {
          for (const cat of categories) {
            const toDelete = cat.items.filter((it: any) => it.extras?.id === 'no-wrap-thickness' || it.label === 'No Wrap');
            cat.items = cat.items.filter((it: any) => it.extras?.id !== 'no-wrap-thickness' && it.label !== 'No Wrap');
            if (toDelete.length > 0) {
              try {
                await prisma.optionCategoryItem.deleteMany({
                  where: { id: { in: toDelete.map((i: any) => i.id) } },
                });
              } catch {
                // Ignore DB delete error
              }
            }
          }
        }
        return jsonResponse(categories, 200, request);
      }
      if (pathname === '/api/v1/admin/option-categories' || pathname.startsWith('/api/v1/admin/option-categories/')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;

        const itemMatch = pathname.match(/^\/api\/v1\/admin\/option-categories\/items\/([^/]+)$/);
        const reorderMatch = pathname.match(/^\/api\/v1\/admin\/option-categories\/([^/]+)\/items\/reorder$/);
        const createItemMatch = pathname.match(/^\/api\/v1\/admin\/option-categories\/([^/]+)\/items$/);
        const detailMatch = pathname.match(/^\/api\/v1\/admin\/option-categories\/([^/]+)$/);

        const isManage = method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE';
        const denied = checkPermission(user, [isManage ? 'option_catalog.manage' : 'option_catalog.view'], request);
        if (denied) return denied;

        try {
          // Literal "items/..." routes must be checked before the ":id" pattern
          // below, since "items" would otherwise be greedily captured as an id.
          if (itemMatch && method === 'PATCH') {
            const body = (await request.json()) as any;
            const updated = await prisma.optionCategoryItem.update({ where: { id: itemMatch[1] }, data: body });
            await services.audit.record({ adminUserId: user.id, action: 'OPTION_CATEGORY_ITEM_UPDATED', entityType: 'OptionCategoryItem', entityId: itemMatch[1] });
            return jsonResponse(updated, 200, request);
          }
          if (itemMatch && method === 'DELETE') {
            await prisma.optionCategoryItem.delete({ where: { id: itemMatch[1] } });
            await services.audit.record({ adminUserId: user.id, action: 'OPTION_CATEGORY_ITEM_DELETED', entityType: 'OptionCategoryItem', entityId: itemMatch[1] });
            return jsonResponse({ success: true }, 200, request);
          }
          if (reorderMatch && method === 'PUT') {
            const body = (await request.json()) as any;
            const itemIds: string[] = body.itemIds || [];
            await prisma.$transaction(
              itemIds.map((itemId, index) =>
                prisma.optionCategoryItem.update({ where: { id: itemId, categoryId: reorderMatch[1] }, data: { sortOrder: index } }),
              ),
            );
            await services.audit.record({ adminUserId: user.id, action: 'OPTION_CATEGORY_ITEMS_REORDERED', entityType: 'OptionCategory', entityId: reorderMatch[1] });
            const category = await prisma.optionCategory.findUnique({
              where: { id: reorderMatch[1] },
              include: { items: { orderBy: { sortOrder: 'asc' } } },
            });
            return jsonResponse(category, 200, request);
          }
          if (createItemMatch && method === 'POST') {
            const body = (await request.json()) as any;
            const maxSortOrder = await prisma.optionCategoryItem.aggregate({
              where: { categoryId: createItemMatch[1] },
              _max: { sortOrder: true },
            });
            const item = await prisma.optionCategoryItem.create({
              data: { ...body, categoryId: createItemMatch[1], sortOrder: (maxSortOrder._max.sortOrder ?? -1) + 1 },
            });
            await services.audit.record({ adminUserId: user.id, action: 'OPTION_CATEGORY_ITEM_CREATED', entityType: 'OptionCategoryItem', entityId: item.id });
            return jsonResponse(item, 201, request);
          }
          if (method === 'GET' && pathname === '/api/v1/admin/option-categories') {
            // The overview only needs how many items each list has. Sending every item with its
            // images and settings made this response grow until it ran out of processing time.
            // Each list's full items are loaded one at a time when it is opened.
            const categories = await prisma.optionCategory.findMany({
              orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
              include: { items: { select: { id: true }, orderBy: { sortOrder: 'asc' } } },
            });
            return jsonResponse(categories, 200, request);
          }
          if (method === 'POST' && pathname === '/api/v1/admin/option-categories') {
            const body = (await request.json()) as any;
            const category = await prisma.optionCategory.create({ data: body });
            await services.audit.record({ adminUserId: user.id, action: 'OPTION_CATEGORY_CREATED', entityType: 'OptionCategory', entityId: category.id });
            return jsonResponse(category, 201, request);
          }
          if (detailMatch && method === 'GET') {
            const category = await prisma.optionCategory.findUnique({
              where: { id: detailMatch[1] },
              include: { items: { orderBy: { sortOrder: 'asc' } } },
            });
            if (!category) return jsonResponse({ statusCode: 404, message: `Option category ${detailMatch[1]} not found` }, 404, request);
            return jsonResponse(category, 200, request);
          }
          if (detailMatch && method === 'PATCH') {
            const body = (await request.json()) as any;
            const updated = await prisma.optionCategory.update({ where: { id: detailMatch[1] }, data: body });
            await services.audit.record({ adminUserId: user.id, action: 'OPTION_CATEGORY_UPDATED', entityType: 'OptionCategory', entityId: detailMatch[1] });
            return jsonResponse(updated, 200, request);
          }
          if (detailMatch && method === 'DELETE') {
            await prisma.optionCategory.delete({ where: { id: detailMatch[1] } });
            await services.audit.record({ adminUserId: user.id, action: 'OPTION_CATEGORY_DELETED', entityType: 'OptionCategory', entityId: detailMatch[1] });
            return jsonResponse({ success: true }, 200, request);
          }
        } catch (err: any) {
          if (err?.code === 'P2025') {
            return jsonResponse({ statusCode: 404, message: 'Record not found' }, 404, request);
          }
          throw err;
        }
        return jsonResponse({ message: 'Not found' }, 404, request);
      }
      // -------------------------------------------------------------
      // Pricing settings — admin-editable rates used directly in storefront
      // pricing formulas (shape area rate, acrylic thickness rates, etc.).
      // -------------------------------------------------------------
      if (pathname === '/api/v1/pricing-settings' && method === 'GET') {
        const settings = await prisma.pricingSetting.findMany({
          select: { key: true, value: true }, orderBy: { key: 'asc' },
        });
        return jsonResponse(settings, 200, request);
      }
      if (pathname === '/api/v1/admin/pricing-settings' || pathname.startsWith('/api/v1/admin/pricing-settings/')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const isManage = method === 'PATCH' || method === 'POST' || method === 'DELETE';
        const denied = checkPermission(user, [isManage ? 'pricing.manage' : 'pricing.view'], request);
        if (denied) return denied;

        try {
          if (method === 'GET' && pathname === '/api/v1/admin/pricing-settings') {
            const settings = await prisma.pricingSetting.findMany({ orderBy: { key: 'asc' } });
            return jsonResponse(settings, 200, request);
          }
          // Add a new pricing method.
          if (method === 'POST' && pathname === '/api/v1/admin/pricing-settings') {
            const body = (await request.json()) as any;
            const key = String(body.key ?? '').trim().toLowerCase();
            if (!/^[a-z0-9_]{2,80}$/.test(key)) {
              return jsonResponse({ message: 'Key must be 2-80 characters: lowercase letters, numbers and underscores.' }, 400, request);
            }
            if (body.value === undefined || body.value === null || String(body.value).trim() === '' || !Number.isFinite(Number(body.value)) || Number(body.value) < 0) {
              return jsonResponse({ message: 'Rate must be a non-negative number' }, 400, request);
            }
            const existing = await prisma.pricingSetting.findUnique({ where: { key } });
            if (existing) return jsonResponse({ message: 'A pricing method with this key already exists.' }, 409, request);
            const created = await prisma.pricingSetting.create({
              data: {
                key,
                value: String(body.value),
                description: typeof body.description === 'string' && body.description.trim() ? body.description.trim() : null,
                updatedBy: user.id,
              },
            });
            await services.audit.record({
              adminUserId: user.id, action: 'PRICING_SETTING_CREATED', entityType: 'PricingSetting', entityId: key,
              reason: `Created with ${body.value}`,
            });
            return jsonResponse(created, 201, request);
          }
          const keyMatch = pathname.match(/^\/api\/v1\/admin\/pricing-settings\/([^/]+)$/);
          // Delete a pricing method.
          if (keyMatch && method === 'DELETE') {
            await prisma.pricingSetting.delete({ where: { key: keyMatch[1] } });
            await services.audit.record({
              adminUserId: user.id, action: 'PRICING_SETTING_DELETED', entityType: 'PricingSetting', entityId: keyMatch[1],
              reason: 'Deleted',
            });
            return jsonResponse({ success: true }, 200, request);
          }
          if (keyMatch && method === 'PATCH') {
            const body = (await request.json()) as any;
            if ((typeof body.value !== 'string' && typeof body.value !== 'number') || String(body.value).trim() === '' || !Number.isFinite(Number(body.value)) || Number(body.value) < 0) {
              return jsonResponse({ message: 'Rate must be a non-negative number' }, 400, request);
            }
            const key = keyMatch[1];
            const data: { value: string; updatedBy: string; description?: string | null } = { value: String(body.value), updatedBy: user.id };
            if (typeof body.description === 'string') data.description = body.description.trim() || null;
            const material = key === 'canvas_shape_area_rate_per_sqin' ? 'Canvas'
              : key === 'acrylic_shape_area_rate_per_sqin' ? 'Acrylic' : null;
            const updated = material
              ? await prisma.pricingSetting.upsert({
                  where: { key }, update: data,
                  create: { key, ...data, description: `${material} non-rectangular shape surcharge per square inch` },
                })
              : await prisma.pricingSetting.update({ where: { key }, data });
            await services.audit.record({
              adminUserId: user.id,
              action: 'PRICING_SETTING_UPDATED',
              entityType: 'PricingSetting',
              entityId: keyMatch[1],
              reason: `Set to ${body.value}`,
            });
            return jsonResponse(updated, 200, request);
          }
        } catch (err: any) {
          if (err?.code === 'P2025') {
            return jsonResponse({ statusCode: 404, message: 'Record not found' }, 404, request);
          }
          throw err;
        }
        return jsonResponse({ message: 'Not found' }, 404, request);
      }
      // -------------------------------------------------------------
      // Store settings — generic store-wide policy toggles (currently just
      // minimum order value). Public GET so checkout can enforce it; a
      // single admin endpoint to read/update the whole set.
      // -------------------------------------------------------------
      if (pathname === '/api/v1/store-settings' && method === 'GET') {
        const settings = prisma.storeSetting
          ? await prisma.storeSetting.findMany({ select: { key: true, value: true } }).catch(() => [])
          : [];
        return jsonResponse(Object.fromEntries(settings.map(s => [s.key, s.value])), 200, request);
      }
      if (pathname === '/api/v1/admin/store-settings') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const isManage = method === 'PUT';
        const denied = checkPermission(user, [isManage ? 'store_settings.manage' : 'store_settings.view'], request);
        if (denied) return denied;
        if (method === 'GET') {
          const settings = await prisma.storeSetting.findMany();
          return jsonResponse(Object.fromEntries(settings.map(s => [s.key, s.value])), 200, request);
        }
        if (method === 'PUT') {
          const body = (await request.json().catch(() => ({}))) as any;
          if ('min_order_value' in body) {
            const raw = body.min_order_value;
            if (raw !== null && raw !== '' && (!Number.isFinite(Number(raw)) || Number(raw) < 0)) {
              return jsonResponse({ message: 'Minimum order value must be a non-negative number, or empty to disable it.' }, 400, request);
            }
            const value = raw === null || raw === '' ? '0' : String(Number(raw));
            await prisma.storeSetting.upsert({
              where: { key: 'min_order_value' },
              update: { value, updatedBy: user.id },
              create: { key: 'min_order_value', value, updatedBy: user.id },
            });
            await services.audit.record({
              adminUserId: user.id, action: 'STORE_SETTING_UPDATED', entityType: 'StoreSetting', entityId: 'min_order_value',
              reason: `Set to ${value}`,
            });
          }
          if ('resend_api_key' in body) {
            const raw = body.resend_api_key;
            const value = raw === null || raw === '' ? '' : String(raw).trim();
            await prisma.storeSetting.upsert({
              where: { key: 'resend_api_key' },
              update: { value, updatedBy: user.id },
              create: { key: 'resend_api_key', value, updatedBy: user.id },
            });
            await services.audit.record({
              adminUserId: user.id, action: 'STORE_SETTING_UPDATED', entityType: 'StoreSetting', entityId: 'resend_api_key',
              reason: 'Updated Resend API Key',
            });
          }
          if ('resend_from_email' in body) {
            const raw = body.resend_from_email;
            const value = raw === null || raw === '' ? '' : String(raw).trim();
            await prisma.storeSetting.upsert({
              where: { key: 'resend_from_email' },
              update: { value, updatedBy: user.id },
              create: { key: 'resend_from_email', value, updatedBy: user.id },
            });
            await services.audit.record({
              adminUserId: user.id, action: 'STORE_SETTING_UPDATED', entityType: 'StoreSetting', entityId: 'resend_from_email',
              reason: `Set to ${value}`,
            });
          }
          if ('cod_enabled_for_customizer' in body) {
            const value = body.cod_enabled_for_customizer ? '1' : '0';
            await prisma.storeSetting.upsert({
              where: { key: 'cod_enabled_for_customizer' },
              update: { value, updatedBy: user.id },
              create: { key: 'cod_enabled_for_customizer', value, updatedBy: user.id },
            });
            await services.audit.record({
              adminUserId: user.id, action: 'STORE_SETTING_UPDATED', entityType: 'StoreSetting', entityId: 'cod_enabled_for_customizer',
              reason: `Set to ${value}`,
            });
          }
          if ('cod_surcharge' in body) {
            const raw = body.cod_surcharge;
            if (raw !== null && raw !== '' && (!Number.isFinite(Number(raw)) || Number(raw) < 0)) {
              return jsonResponse({ message: 'COD surcharge must be a non-negative number, or empty to disable it.' }, 400, request);
            }
            const value = raw === null || raw === '' ? '0' : String(Number(raw));
            await prisma.storeSetting.upsert({
              where: { key: 'cod_surcharge' },
              update: { value, updatedBy: user.id },
              create: { key: 'cod_surcharge', value, updatedBy: user.id },
            });
            await services.audit.record({
              adminUserId: user.id, action: 'STORE_SETTING_UPDATED', entityType: 'StoreSetting', entityId: 'cod_surcharge',
              reason: `Set to ${value}`,
            });
          }
          if ('auto_book_delhivery' in body) {
            const value = body.auto_book_delhivery ? '1' : '0';
            await prisma.storeSetting.upsert({
              where: { key: 'auto_book_delhivery' },
              update: { value, updatedBy: user.id },
              create: { key: 'auto_book_delhivery', value, updatedBy: user.id },
            });
            await services.audit.record({
              adminUserId: user.id, action: 'STORE_SETTING_UPDATED', entityType: 'StoreSetting', entityId: 'auto_book_delhivery',
              reason: `Set to ${value}`,
            });
          }
          const settings = await prisma.storeSetting.findMany();
          return jsonResponse(Object.fromEntries(settings.map(s => [s.key, s.value])), 200, request);
        }
      }

      if (pathname === '/api/v1/admin/test-email' && method === 'POST') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, ['store_settings.manage'], request);
        if (denied) return denied;
        const body = (await request.json().catch(() => ({}))) as any;
        const targetEmail = body.to || user.email;

        const result = await sendAdminWelcomeEmail({
          recipientEmail: targetEmail,
          recipientName: user.name || 'Admin',
          roleName: 'Administrator',
          temporaryPassword: 'Test-Password-123!',
          resendApiKey: env.RESEND_API_KEY,
          resendFromEmail: env.RESEND_FROM_EMAIL,
          prisma,
        });

        if (!result.sent) {
          return jsonResponse({ success: false, message: result.error || 'Failed to send test email' }, 400, request);
        }
        return jsonResponse({ success: true, message: `Test email successfully sent to ${targetEmail}!` }, 200, request);
      }
      // -------------------------------------------------------------
      // Size presets — admin-managed size/panel options the storefront
      // customize page live-fetches per product type.
      // -------------------------------------------------------------
      if (pathname === '/api/v1/size-presets' && method === 'GET') {
        const productTypeId = query.productTypeId;
        const shapeId = query.shapeId;
        if (!productTypeId) return jsonResponse({ statusCode: 400, message: 'productTypeId is required' }, 400, request);
        const presets = await prisma.sizePreset.findMany({
          where: { productTypeId, isActive: true, ...(shapeId ? { shapeId } : {}) },
          orderBy: { sortOrder: 'asc' },
        });
        return jsonResponse(presets, 200, request);
      }
      if (pathname === '/api/v1/admin/size-presets' || pathname.startsWith('/api/v1/admin/size-presets/')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const isManage = method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE';
        const denied = checkPermission(user, [isManage ? 'size_presets.manage' : 'size_presets.view'], request);
        if (denied) return denied;

        try {
          if (method === 'PUT' && pathname === '/api/v1/admin/size-presets/reorder') {
            const body = (await request.json()) as any;
            const itemIds: string[] = body.itemIds || [];
            await prisma.$transaction(
              itemIds.map((presetId, index) =>
                prisma.sizePreset.update({ where: { id: presetId, productTypeId: body.productTypeId }, data: { sortOrder: index } }),
              ),
            );
            await services.audit.record({ adminUserId: user.id, action: 'SIZE_PRESETS_REORDERED', entityType: 'SizePreset', entityId: body.productTypeId });
            const presets = await prisma.sizePreset.findMany({
              where: { productTypeId: body.productTypeId },
              orderBy: { sortOrder: 'asc' },
            });
            return jsonResponse(presets, 200, request);
          }
          if (method === 'GET' && pathname === '/api/v1/admin/size-presets') {
            const presets = await prisma.sizePreset.findMany({
              where: query.productTypeId ? { productTypeId: query.productTypeId } : undefined,
              orderBy: [{ productTypeId: 'asc' }, { sortOrder: 'asc' }],
            });
            return jsonResponse(presets, 200, request);
          }
          if (method === 'POST' && pathname === '/api/v1/admin/size-presets') {
            const body = (await request.json()) as any;
            const maxSortOrder = await prisma.sizePreset.aggregate({
              where: { productTypeId: body.productTypeId },
              _max: { sortOrder: true },
            });
            const preset = await prisma.sizePreset.create({
              data: { ...body, sortOrder: (maxSortOrder._max.sortOrder ?? -1) + 1 },
            });
            await services.audit.record({ adminUserId: user.id, action: 'SIZE_PRESET_CREATED', entityType: 'SizePreset', entityId: preset.id });
            return jsonResponse(preset, 201, request);
          }
          const detailMatch = pathname.match(/^\/api\/v1\/admin\/size-presets\/([^/]+)$/);
          if (detailMatch && method === 'GET') {
            const preset = await prisma.sizePreset.findUnique({ where: { id: detailMatch[1] } });
            if (!preset) return jsonResponse({ statusCode: 404, message: `Size preset ${detailMatch[1]} not found` }, 404, request);
            return jsonResponse(preset, 200, request);
          }
          if (detailMatch && method === 'PATCH') {
            const body = (await request.json()) as any;
            const updated = await prisma.sizePreset.update({ where: { id: detailMatch[1] }, data: body });
            await services.audit.record({ adminUserId: user.id, action: 'SIZE_PRESET_UPDATED', entityType: 'SizePreset', entityId: detailMatch[1] });
            return jsonResponse(updated, 200, request);
          }
          if (detailMatch && method === 'DELETE') {
            await prisma.sizePreset.delete({ where: { id: detailMatch[1] } });
            await services.audit.record({ adminUserId: user.id, action: 'SIZE_PRESET_DELETED', entityType: 'SizePreset', entityId: detailMatch[1] });
            return jsonResponse({ success: true }, 200, request);
          }
        } catch (err: any) {
          if (err?.code === 'P2025') {
            return jsonResponse({ statusCode: 404, message: 'Record not found' }, 404, request);
          }
          throw err;
        }
        return jsonResponse({ message: 'Not found' }, 404, request);
      }
      // -------------------------------------------------------------
      // Customizer product types — the cards on the customizer's PRODUCTS
      // tab (Single Print, Wall Display, ...), per material.
      // -------------------------------------------------------------
      if (pathname === '/api/v1/customizer-layouts' && method === 'GET') {
        const material = query.material === 'ACRYLIC' ? 'ACRYLIC' : 'CANVAS';
        return jsonResponse(await new StyleLayouts(prisma).list(material), 200, request);
      }
      const styleLayouts = pathname.match(/^\/api\/v1\/admin\/customizer-product-types\/([a-zA-Z0-9-]+)\/layouts(?:\/([a-zA-Z0-9-]+))?$/);
      if (styleLayouts) {
        const [, styleId, layoutId] = styleLayouts;
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, [method === 'GET' ? 'option_catalog.view' : 'option_catalog.manage'], request);
        if (denied) return denied;
        const layouts = new StyleLayouts(prisma);
        if (!layoutId && method === 'GET') return jsonResponse(await layouts.list('CANVAS', styleId), 200, request);
        if (layoutId && method === 'PUT') {
          return jsonResponse(await layouts.save(styleId, layoutId, await request.json(), user.id), 200, request);
        }
        if (layoutId && method === 'DELETE') {
          await layouts.remove(styleId, layoutId, user.id);
          return new Response(null, { status: 204, headers: corsHeaders(request) });
        }
      }
      if (pathname === '/api/v1/customizer-product-types' && method === 'GET') {
        const material = query.material as 'ACRYLIC' | 'CANVAS' | undefined;
        const types = await prisma.customizerProductType.findMany({
          where: { isActive: true, ...(material ? { material } : {}) },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        });
        return jsonResponse(types, 200, request);
      }
      if (pathname === '/api/v1/admin/customizer-product-types' || pathname.startsWith('/api/v1/admin/customizer-product-types/')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const isManage = method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE';
        const denied = checkPermission(user, [isManage ? 'option_catalog.manage' : 'option_catalog.view'], request);
        if (denied) return denied;

        try {
          if (method === 'PUT' && pathname === '/api/v1/admin/customizer-product-types/reorder') {
            const body = (await request.json()) as any;
            const ids: string[] = body.itemIds || [];
            await prisma.$transaction(
              ids.map((typeId, index) =>
                prisma.customizerProductType.update({ where: { id: typeId }, data: { sortOrder: index } }),
              ),
            );
            await services.audit.record({ adminUserId: user.id, action: 'CUSTOMIZER_PRODUCT_TYPES_REORDERED', entityType: 'CustomizerProductType', entityId: body.material ?? 'all' });
            const types = await prisma.customizerProductType.findMany({
              where: body.material ? { material: body.material } : undefined,
              orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
            });
            return jsonResponse(types, 200, request);
          }
          if (method === 'GET' && pathname === '/api/v1/admin/customizer-product-types') {
            const types = await prisma.customizerProductType.findMany({
              where: query.material ? { material: query.material as 'ACRYLIC' | 'CANVAS' } : undefined,
              orderBy: [{ material: 'asc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }],
            });
            return jsonResponse(types, 200, request);
          }
          if (method === 'POST' && pathname === '/api/v1/admin/customizer-product-types') {
            const body = (await request.json()) as any;
            if (body.material !== 'ACRYLIC' && body.material !== 'CANVAS') {
              return jsonResponse({ statusCode: 400, message: 'material must be ACRYLIC or CANVAS' }, 400, request);
            }
            const maxSort = await prisma.customizerProductType.aggregate({
              where: { material: body.material },
              _max: { sortOrder: true },
            });
            const created = await prisma.customizerProductType.create({
              data: { ...body, sortOrder: (maxSort._max.sortOrder ?? -1) + 1 },
            });
            await services.audit.record({ adminUserId: user.id, action: 'CUSTOMIZER_PRODUCT_TYPE_CREATED', entityType: 'CustomizerProductType', entityId: created.id });
            return jsonResponse(created, 201, request);
          }
          const detailMatch = pathname.match(/^\/api\/v1\/admin\/customizer-product-types\/([^/]+)$/);
          if (detailMatch && method === 'GET') {
            const found = await prisma.customizerProductType.findUnique({ where: { id: detailMatch[1] } });
            if (!found) return jsonResponse({ statusCode: 404, message: `Product type ${detailMatch[1]} not found` }, 404, request);
            return jsonResponse(found, 200, request);
          }
          if (detailMatch && method === 'PATCH') {
            const body = (await request.json()) as any;
            const { material: _ignored, ...rest } = body;
            const updated = await prisma.customizerProductType.update({ where: { id: detailMatch[1] }, data: rest });
            await services.audit.record({ adminUserId: user.id, action: 'CUSTOMIZER_PRODUCT_TYPE_UPDATED', entityType: 'CustomizerProductType', entityId: detailMatch[1] });
            return jsonResponse(updated, 200, request);
          }
          if (detailMatch && method === 'DELETE') {
            await prisma.customizerProductType.delete({ where: { id: detailMatch[1] } });
            await services.audit.record({ adminUserId: user.id, action: 'CUSTOMIZER_PRODUCT_TYPE_DELETED', entityType: 'CustomizerProductType', entityId: detailMatch[1] });
            return jsonResponse({ success: true }, 200, request);
          }
        } catch (err: any) {
          if (err?.code === 'P2025') {
            return jsonResponse({ statusCode: 404, message: 'Record not found' }, 404, request);
          }
          if (err?.code === 'P2002') {
            return jsonResponse({ statusCode: 409, message: 'A style with that identifier already exists for this material' }, 409, request);
          }
          throw err;
        }
        return jsonResponse({ message: 'Not found' }, 404, request);
      }
      // -------------------------------------------------------------
      // 1. Health check
      // -------------------------------------------------------------
      if (pathname === '/api/v1/health' || pathname === '/health' || pathname === '/') {
        return jsonResponse({ status: 'ok', timestamp: new Date().toISOString() }, 200, request);
      }

      // -------------------------------------------------------------
      // 2. Auth Module
      // -------------------------------------------------------------
      if (pathname === '/api/v1/auth/login' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any;
        const { email, password } = body;
        if (!email || !password) {
          return jsonResponse({ statusCode: 400, message: 'email and password are required' }, 400, request);
        }

        const adminUser = await prisma.adminUser.findUnique({
          where: { email },
          include: { role: { include: { permissions: { include: { permission: true } } } } },
        });

        if (!adminUser || !adminUser.isActive) {
          return jsonResponse({ statusCode: 401, message: 'Invalid credentials' }, 401, request);
        }

        const verifyResult = await verifyPassword(adminUser.passwordHash, password);
        if (verifyResult.migrationRequired) {
          return jsonResponse(
            {
              statusCode: 403,
              error: 'Forbidden',
              message: 'Your account requires a one-time password update for the upgraded authentication engine.',
              code: 'PASSWORD_MIGRATION_REQUIRED',
            },
            403,
            request,
          );
        }

        if (!verifyResult.valid) {
          return jsonResponse({ statusCode: 401, message: 'Invalid credentials' }, 401, request);
        }

        const accessToken = await signJwt({ sub: adminUser.id }, env.JWT_ACCESS_SECRET || 'change-me', 15 * 60);
        const refreshToken = randomBytes(48).toString('hex');
        const refreshTokenHash = await sha256Hex(refreshToken);

        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        await prisma.session.create({
          data: {
            adminUserId: adminUser.id,
            refreshTokenHash,
            userAgent: request.headers.get('user-agent') || undefined,
            ipAddress: request.headers.get('cf-connecting-ip') || undefined,
            expiresAt,
          },
        });

        await services.audit.record({
          adminUserId: adminUser.id,
          action: 'LOGIN',
          entityType: 'AdminUser',
          entityId: adminUser.id,
        });

        return jsonResponse(
          {
            accessToken,
            refreshToken,
            user: {
              id: adminUser.id,
              email: adminUser.email,
              roleId: adminUser.roleId,
              roleName: adminUser.role.name,
              permissions: adminUser.role.permissions.map((rp) => rp.permission.key),
            },
          },
          200,
          request,
        );
      }

      if (pathname === '/api/v1/auth/me' && method === 'GET') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        return jsonResponse(user, 200, request);
      }

      if (pathname === '/api/v1/auth/refresh' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any;
        const { refreshToken } = body;
        if (!refreshToken) {
          return jsonResponse({ statusCode: 400, message: 'refreshToken is required' }, 400, request);
        }

        if (typeof refreshToken !== 'string' || !/^[a-f0-9]{96}$/i.test(refreshToken)) {
          return jsonResponse({ statusCode: 401, message: 'Invalid or expired refresh token' }, 401, request);
        }
        const tokenHash = await sha256Hex(refreshToken);
        const now = new Date();
        const newRefreshToken = createHmac('sha384', env.JWT_ACCESS_SECRET)
          .update('admin-refresh-successor:' + refreshToken).digest('hex');
        const newRefreshTokenHash = await sha256Hex(newRefreshToken);
        const adminUserId = await prisma.$transaction(async tx => {
          const previous = await tx.session.findFirst({
            where: { refreshTokenHash: tokenHash, expiresAt: { gt: now }, adminUser: { isActive: true } },
          });
          if (!previous) return null;
          const rotated = await tx.session.updateMany({
            where: { id: previous.id, revokedAt: null },
            data: { revokedAt: now },
          });
          if (rotated.count) {
            await tx.session.create({ data: {
              adminUserId: previous.adminUserId,
              refreshTokenHash: newRefreshTokenHash,
              expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
            } });
            return previous.adminUserId;
          }
          // A retry can recover a recently rotated token if the first response was lost.
          // An explicitly logged-out token has no active successor to recover.
          const successor = await tx.session.findFirst({
            where: { adminUserId: previous.adminUserId, refreshTokenHash: newRefreshTokenHash,
              revokedAt: null, expiresAt: { gt: now }, createdAt: { gte: new Date(now.getTime() - 60000) } },
          });
          return successor?.adminUserId ?? null;
        });
        if (!adminUserId) {
          return jsonResponse({ statusCode: 401, message: 'Invalid or expired refresh token' }, 401, request);
        }
        const accessToken = await signJwt({ sub: adminUserId }, env.JWT_ACCESS_SECRET, 15 * 60);
        return jsonResponse({ accessToken, refreshToken: newRefreshToken }, 200, request);
      }

      if (pathname === '/api/v1/auth/logout' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any;
        const { refreshToken } = body;
        if (refreshToken) {
          const tokenHash = await sha256Hex(refreshToken);
          await prisma.session.updateMany({ where: { refreshTokenHash: tokenHash, revokedAt: null }, data: { revokedAt: new Date() } });
        }
        return new Response(null, { status: 204, headers: corsHeaders(request) });
      }

      if (pathname === '/api/v1/auth/change-password' && method === 'POST') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;

        const body = (await request.json().catch(() => ({}))) as any;
        const { currentPassword, newPassword } = body;
        if (!currentPassword || !newPassword) {
          return jsonResponse({ statusCode: 400, message: 'currentPassword and newPassword are required' }, 400, request);
        }

        const adminUser = await prisma.adminUser.findUniqueOrThrow({ where: { id: user.id } });
        const verifyResult = await verifyPassword(adminUser.passwordHash, currentPassword);
        if (verifyResult.migrationRequired) {
          return jsonResponse(
            {
              statusCode: 403,
              error: 'Forbidden',
              message: 'Your account requires a one-time password update for the upgraded authentication engine.',
              code: 'PASSWORD_MIGRATION_REQUIRED',
            },
            403,
            request,
          );
        }

        if (!verifyResult.valid) {
          return jsonResponse({ statusCode: 401, message: 'Current password is incorrect' }, 401, request);
        }

        const newPasswordHash = await hashPassword(newPassword);
        await prisma.adminUser.update({
          where: { id: user.id },
          data: { passwordHash: newPasswordHash },
        });

        await prisma.session.updateMany({
          where: { adminUserId: user.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });

        await services.audit.record({
          adminUserId: user.id,
          action: 'PASSWORD_CHANGE',
          entityType: 'AdminUser',
          entityId: user.id,
        });

        return new Response(null, { status: 204, headers: corsHeaders(request) });
      }

      // -------------------------------------------------------------
      // 3. Warehouses Module
      // -------------------------------------------------------------
      if (pathname === '/api/v1/warehouses') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;

        if (method === 'GET') {
          const permError = checkPermission(user, ['warehouses.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.warehouses.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['warehouses.manage'], request);
          if (permError) return permError;
          const body = await request.json();
          return jsonResponse(await services.warehouses.create(body), 201, request);
        }
      }

      const warehouseMatch = pathname.match(/^\/api\/v1\/warehouses\/([^/]+)$/);
      if (warehouseMatch) {
        const id = warehouseMatch[1];
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;

        if (method === 'GET') {
          const permError = checkPermission(user, ['warehouses.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.warehouses.findOne(id), 200, request);
        }
        if (method === 'DELETE') {
          const permError = checkPermission(user, ['warehouses.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.warehouses.deactivate(id), 200, request);
        }
      }

      // -------------------------------------------------------------
      // 4. Inventory Module
      // -------------------------------------------------------------
      if (pathname === '/api/v1/inventory') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['inventory.view'], request);
        if (permError) return permError;
        return jsonResponse(await services.inventory.findAll(), 200, request);
      }

      if (pathname === '/api/v1/inventory/adjust' && method === 'POST') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['inventory.adjust'], request);
        if (permError) return permError;
        const body = await request.json();
        return jsonResponse(await services.inventory.adjust(body.variantId, body.quantity, user.id, body.reason), 201, request);
      }

      if (pathname === '/api/v1/inventory/stock-in' && method === 'POST') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['inventory.adjust'], request);
        if (permError) return permError;
        const body = await request.json();
        return jsonResponse(await services.inventory.addStock(body.productId, Number(body.quantity), user.id, body.reason), 201, request);
      }

      if (pathname === '/api/v1/inventory/movements') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['inventory.view'], request);
        if (permError) return permError;
        return jsonResponse(await services.inventory.listMovements(typeof query.variantId === 'string' ? query.variantId : undefined), 200, request);
      }

      // -------------------------------------------------------------
      // 5. Catalog: Products, Categories, Collections, Product-Types, Variants, Options
      // -------------------------------------------------------------
      if (pathname === '/api/v1/products') {
        if (method === 'GET') {
          // Admin list: the admin app asks for it explicitly with ?admin=1, which
          // needs a login with products.view. A signed-in admin who calls without
          // the flag gets the same (so an older cached admin page keeps working).
          // Everyone else only sees what is live on the website.
          if (query.admin === '1') {
            const { user, error } = await authenticate(request, env, prisma);
            if (error) return error;
            const denied = checkPermission(user, ['products.view'], request);
            if (denied) return denied;
            const products = query.view === 'summary'
              ? await services.products.findAdminSummaries()
              : await services.products.findAll(true);
            return jsonResponse(products, 200, request);
          }
          if (await isSignedInAdmin(request, env, prisma)) {
            return jsonResponse(await services.products.findAll(true), 200, request);
          }
          return jsonResponse(await findPublicProducts(prisma), 200, request);
        }
        if (method === 'POST') {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const permError = checkPermission(user, ['products.create'], request);
          if (permError) return permError;
          const body = await request.json() as import('./catalog/products/dto/create-product.dto.js').CreateProductDto;
          if (body.status === 'ACTIVE') {
            const denied = checkPermission(user, ['products.edit'], request);
            if (denied) return denied;
          }
          return jsonResponse(await services.products.create(body), 201, request);
        }
      }

      const productMatch = pathname.match(/^\/api\/v1\/products\/([^/]+)$/);
      if (productMatch) {
        const id = productMatch[1];
        if (method === 'GET') {
          const product: any = await services.products.findOne(id);
          if (!(await isSignedInAdmin(request, env, prisma)) && !isPubliclyVisible(product)) {
            return jsonResponse({ statusCode: 404, message: `Product ${id} not found` }, 404, request);
          }
          return jsonResponse(product, 200, request);
        }
        if (method === 'PATCH') {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const permError = checkPermission(user, ['products.edit'], request);
          if (permError) return permError;
          const body = await request.json();
          return jsonResponse(await services.products.update(id, body, user.id), 200, request);
        }
        if (method === 'DELETE') {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const permError = checkPermission(user, ['products.delete'], request);
          if (permError) return permError;
          return jsonResponse(await services.products.softDelete(id, user.id), 200, request);
        }
      }

      if (pathname === '/api/v1/categories') {
        if (method === 'GET') return jsonResponse(await services.categories.findAll(), 200, request);
        if (method === 'POST') {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const permError = checkPermission(user, ['products.edit'], request);
          if (permError) return permError;
          const body = await request.json();
          return jsonResponse(await services.categories.create(body.name, body.slug), 201, request);
        }
      }

      if (pathname === '/api/v1/collections') {
        if (method === 'GET') return jsonResponse(await services.collections.findAll(), 200, request);
        if (method === 'POST') {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const permError = checkPermission(user, ['products.edit'], request);
          if (permError) return permError;
          const body = await request.json();
          return jsonResponse(await services.collections.create(body.name, body.slug), 201, request);
        }
      }

      if (pathname === '/api/v1/product-types') {
        if (method === 'POST') {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const denied = checkPermission(user, ['products.edit'], request);
          if (denied) return denied;
          const body = await request.json() as { name?: unknown };
          const category = await services.productTypes.create(body?.name);
          return jsonResponse(category, 201, request);
        }

        if (method === 'GET') {
          if (!(await isSignedInAdmin(request, env, prisma))) {
            return jsonResponse(await findPublicProductTypes(prisma), 200, request);
          }
          const [types, counts] = await Promise.all([
            services.productTypes.findAll(),
            prisma.product.groupBy({ by: ['productTypeId', 'status'], where: { deletedAt: null }, _count: { _all: true } }),
          ]);
          return jsonResponse(
            types.map((type: any) => {
              const own = counts.filter((c) => c.productTypeId === type.id);
              return {
                ...type,
                productCount: own.reduce((sum, c) => sum + c._count._all, 0),
                liveCount: own.filter((c) => c.status === 'ACTIVE').reduce((sum, c) => sum + c._count._all, 0),
              };
            }),
            200,
            request,
          );
        }
      }

      const productTypeMatch = pathname.match(/^\/api\/v1\/product-types\/([^/]+)$/);
      if (productTypeMatch && method === 'DELETE') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, ['products.edit'], request);
        if (denied) return denied;
        try {
          await services.productTypes.deleteEmpty(decodeURIComponent(productTypeMatch[1]));
        } catch (error) {
          if ((error as { code?: string }).code === 'P2003') {
            return jsonResponse({ message: 'This category is linked to products. Hide it from the website instead.' }, 409, request);
          }
          throw error;
        }
        return new Response(null, { status: 204, headers: corsHeaders(request) });
      }
      if (productTypeMatch && method === 'PATCH') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['products.edit'], request);
        if (permError) return permError;
        const body = (await request.json()) as any;
        if (typeof body.name === 'string') {
          const before = await prisma.productType.findUnique({ where: { id: productTypeMatch[1] }, select: { name: true } });
          const updated = await services.productTypes.rename(productTypeMatch[1], body.name);
          await services.audit.record({
            adminUserId: user.id,
            action: 'CATEGORY_RENAMED',
            entityType: 'ProductType',
            entityId: updated.id,
            reason: `${before?.name ?? '?'} -> ${updated.name}`,
          });
          return jsonResponse(updated, 200, request);
        }
        if (typeof body.isActive !== 'boolean') {
          return jsonResponse({ statusCode: 400, message: 'isActive (true or false), or name (string), is required' }, 400, request);
        }
        try {
          const updated = await prisma.productType.update({ where: { id: productTypeMatch[1] }, data: { isActive: body.isActive } });
          await services.audit.record({
            adminUserId: user.id,
            action: body.isActive ? 'CATEGORY_SHOWN_ON_WEBSITE' : 'CATEGORY_HIDDEN_FROM_WEBSITE',
            entityType: 'ProductType',
            entityId: updated.id,
            reason: updated.name,
          });
          return jsonResponse(updated, 200, request);
        } catch (err: any) {
          if (err?.code === 'P2025') return jsonResponse({ statusCode: 404, message: 'Category not found' }, 404, request);
          throw err;
        }
      }

      const variantsMatch = pathname.match(/^\/api\/v1\/products\/([^/]+)\/variants$/);
      if (variantsMatch) {
        const productId = variantsMatch[1];
        if (method === 'GET') return jsonResponse(await services.variants.findByProduct(productId), 200, request);
        if (method === 'POST') {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const permError = checkPermission(user, ['products.edit'], request);
          if (permError) return permError;
          const body = await request.json();
          return jsonResponse(await services.variants.create(productId, body.sku, body.price, body.optionValueIds), 201, request);
        }
      }

      if (pathname === '/api/v1/option-groups') {
        if (method === 'GET') return jsonResponse(await services.options.findAllGroups(), 200, request);
        if (method === 'POST') {
          const { user, error } = await authenticate(request, env, prisma);
          if (error) return error;
          const permError = checkPermission(user, ['products.edit'], request);
          if (permError) return permError;
          const body = await request.json();
          return jsonResponse(await services.options.createGroup(body.name), 201, request);
        }
      }

      // -------------------------------------------------------------
      // 6. Commerce: Cart, Orders, Returns
      // -------------------------------------------------------------
      const cartMatch = pathname.match(/^\/api\/v1\/customers\/([^/]+)\/cart$/);
      if (cartMatch) {
        const customerId = cartMatch[1];
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['orders.view'], request);
        if (permError) return permError;

        if (method === 'GET') {
          const cart = await services.cart.getOrCreateForCustomer(customerId);
          return jsonResponse(await services.cart.priceCart(cart.id), 200, request);
        }
      }

      const cartItemMatch = pathname.match(/^\/api\/v1\/customers\/([^/]+)\/cart\/items$/);
      if (cartItemMatch && method === 'POST') {
        const customerId = cartItemMatch[1];
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['orders.create'], request);
        if (permError) return permError;

        const cart = await services.cart.getOrCreateForCustomer(customerId);
        const body = await request.json();
        await services.cart.addItem(cart.id, body.variantId, body.quantity, body.configuration, body.designVersionId);
        return jsonResponse(await services.cart.priceCart(cart.id), 201, request);
      }

      const cartItemDeleteMatch = pathname.match(/^\/api\/v1\/customers\/([^/]+)\/cart\/items\/([^/]+)$/);
      if (cartItemDeleteMatch && method === 'DELETE') {
        const customerId = cartItemDeleteMatch[1];
        const itemId = cartItemDeleteMatch[2];
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['orders.create'], request);
        if (permError) return permError;

        await services.cart.removeItem(itemId);
        const cart = await services.cart.getOrCreateForCustomer(customerId);
        return jsonResponse(await services.cart.priceCart(cart.id), 200, request);
      }

      const cartDiscountMatch = pathname.match(/^\/api\/v1\/customers\/([^/]+)\/cart\/discount$/);
      if (cartDiscountMatch) {
        const customerId = cartDiscountMatch[1];
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['orders.create'], request);
        if (permError) return permError;

        if (method === 'POST') {
          const cart = await services.cart.getOrCreateForCustomer(customerId);
          const body = await request.json();
          return jsonResponse(await services.cart.applyDiscount(cart.id, body.code), 200, request);
        }
        if (method === 'DELETE') {
          const cart = await services.cart.getOrCreateForCustomer(customerId);
          return jsonResponse(await services.cart.removeDiscount(cart.id), 200, request);
        }
      }

      // -------------------------------------------------------------
      // 6b. Storefront Public API: Customer Sync & Checkout Orders
      // -------------------------------------------------------------
      if (pathname === '/api/v1/storefront/customers/sync' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any;
        const email = body.email ? String(body.email).trim().toLowerCase() : null;
        const phone = body.phone ? String(body.phone).trim() : null;
        const name = body.name ? String(body.name).trim() : (email ? email.split('@')[0] : 'Customer');
        const customId = body.id && typeof body.id === 'string' && body.id.length >= 20 ? body.id : undefined;

        let customer = null;
        if (customId) {
          customer = await prisma.customer.findUnique({ where: { id: customId } }).catch(() => null);
        }
        if (!customer && email) {
          customer = await prisma.customer.findFirst({ where: { email } }).catch(() => null);
        }
        if (!customer && phone) {
          customer = await prisma.customer.findFirst({ where: { phone } }).catch(() => null);
        }

        if (customer) {
          const updates: any = {};
          if (name && (!customer.name || customer.name === 'Customer')) updates.name = name;
          if (phone && !customer.phone) updates.phone = phone;
          if (email && !customer.email) updates.email = email;
          if (Object.keys(updates).length > 0) {
            customer = await prisma.customer.update({ where: { id: customer.id }, data: updates });
          }
          return jsonResponse(customer, 200, request);
        }

        customer = await prisma.customer.create({
          data: {
            ...(customId ? { id: customId } : {}),
            name: name || 'Customer',
            email: email || null,
            phone: phone || null,
            isGuest: false,
          },
        });
        return jsonResponse(customer, 201, request);
      }

      // Checked before a prepaid order's Razorpay payment is even opened, since prepaid orders
      // are written straight to the storefront's own database and only mirrored here afterwards -
      // by the time that mirror call runs, the customer has already paid, so it's too late to
      // reject the order then. COD doesn't need this: the real order-creation route below already
      // validates it synchronously, before anything is charged.
      if (pathname === '/api/v1/storefront/orders/validate' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any;
        const items = Array.isArray(body.items) ? body.items : [];
        if (items.length === 0) {
          return jsonResponse({ message: 'Order items are required' }, 400, request);
        }
        const rejection = await validateOrderEligibility(prisma, items);
        if (rejection) return jsonResponse({ message: rejection.message }, rejection.status, request);
        return jsonResponse({ valid: true }, 200, request);
      }

      if (pathname === '/api/v1/storefront/orders' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any;
        let items: any[] = Array.isArray(body.items) ? body.items : [];
        const isCod = body.paymentMethod === 'COD';
        let codAmounts: { subtotal: number; shipping: number; tax: number; total: number } | undefined;
        const codId = typeof body.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.requestId)
          ? body.requestId
          : (typeof body.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.id)
            ? body.id
            : crypto.randomUUID());
        // Short receipt for the browser. accessToken (proof of ownership, needed to cancel) is only handed to the
        // caller that placed the order - never to someone who merely knows its order number and email.
        const codReceipt = async (order: { id: string; orderNumber: string; total: unknown; customer?: { email: string | null } | null }, withToken = true) => ({
          id: order.id, orderNumber: order.orderNumber, total: order.total,
          ...(withToken && order.customer?.email && env.JWT_ACCESS_SECRET
            ? { accessToken: await createOrderAccessToken(order.orderNumber, order.customer.email, env.JWT_ACCESS_SECRET) }
            : {}),
        });
        const findCodOrder = () => prisma.order.findFirst({
          where: { id: codId, payments: { some: { provider: 'COD' } } },
          select: { id: true, orderNumber: true, total: true, customer: { select: { email: true } } },
        });
        if (isCod) {
          // Same requestId (a random id only the placing browser has): a retry of that browser's own order.
          const existing = await findCodOrder();
          if (existing) return jsonResponse(await codReceipt(existing), 200, request);

          const hasPersonalizedItem = items.some(isPersonalizedCustomItem);
          if (hasPersonalizedItem) {
            const codSetting = await prisma.storeSetting?.findUnique({ where: { key: 'cod_enabled_for_customizer' } }).catch(() => null);
            if (codSetting?.value !== '1') {
              return jsonResponse({ message: 'Cash on Delivery is not available for custom prints created with personal photos. Please pay online to complete your order.' }, 422, request);
            }
          }

          const address = body.shippingAddress;
          const pin = address?.postal_code || address?.postalCode;
          if (!/^[1-9][0-9]{5}$/.test(pin ?? '') ||
              !/^[0-9]{10}$/.test(String(address?.phone ?? '').replace(/\D/g, '')) ||
              ![address?.name, address?.street_address || address?.line1, address?.city, address?.state].every(value =>
                typeof value === 'string' && value.trim() && value.length <= 250)) {
            return jsonResponse({ message: 'Enter a complete delivery address and phone number for Cash on Delivery.' }, 400, request);
          }
          if (items.length > 100 || items.some(item =>
            !item || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 100)) {
            return jsonResponse({ message: 'Invalid items in cart.' }, 400, request);
          }
          const catalogItems = items.filter(item => !item.customizationDetails && !item.customization_details);
          if (catalogItems.length) {
            const products = await prisma.product.findMany({
              where: { id: { in: catalogItems.map(item => item.productId || item.product_id) }, status: 'ACTIVE', deletedAt: null, productType: { isActive: true } },
              select: { id: true, basePrice: true, storefront: true },
            });
            const byId = new Map(products.map(product => [product.id, product]));
            if (catalogItems.some(item => {
              const product = byId.get(item.productId || item.product_id);
              return !product || Number(product.basePrice) !== Number(item.price) ||
                Number(product.basePrice) <= 0 ||
                (product.storefront as { stockStatus?: string } | null)?.stockStatus === 'Out of Stock';
            })) {
              return jsonResponse({ message: 'An item or price changed. Refresh your cart before placing a Cash on Delivery order.' }, 409, request);
            }
          }
          const expectedSubtotal = Math.round(items.reduce((sum, item) => sum + (Number(item.price) || 0) * item.quantity, 0) * 100) / 100;
          const expectedShipping = expectedSubtotal >= 999 ? 0 : 99;
          const codSurchargeSetting = await prisma.storeSetting?.findUnique({ where: { key: 'cod_surcharge' } }).catch(() => null);
          const codSurcharge = Number(codSurchargeSetting?.value) || 0;
          // The customer may have applied a coupon: re-check it here and take the discount from the coupon itself,
          // never from the browser, then tax what is left after the discount (same rule the checkout page shows).
          let expectedDiscount = 0;
          if (typeof body.couponCode === 'string' && body.couponCode.trim()) {
            try {
              const checked = await services.discounts.validateDiscount({ code: body.couponCode, subtotal: expectedSubtotal });
              expectedDiscount = Math.round(Number(checked?.discountAmount ?? 0) * 100) / 100;
            } catch (err: any) {
              return jsonResponse({ message: err?.message || 'This coupon could not be applied. Remove it and try again.' }, 409, request);
            }
          }
          const expectedTaxable = Math.max(0, Math.round((expectedSubtotal - expectedDiscount) * 100) / 100);
          const expectedTax = Math.round(expectedTaxable * 0.18);
          const expectedTotal = Math.round((expectedTaxable + expectedTax + expectedShipping + codSurcharge) * 100) / 100;
          if (Math.round(Number(body.total) * 100) !== Math.round(expectedTotal * 100)) {
            return jsonResponse({ message: 'The order total changed. Review your cart and try again.' }, 409, request);
          }
          if (env.DELHIVERY_API_TOKEN?.trim()) {
            const postalCode = await delhiveryPostalCode(pin, env.DELHIVERY_API_TOKEN).catch(() => undefined);
            if (postalCode && postalCode.cod === 'N') {
              return jsonResponse({ message: 'Cash on Delivery is unavailable for this PIN code.' }, 422, request);
            }
          }
        }
        if (!Array.isArray(items) || items.length === 0) {
          return jsonResponse({ statusCode: 400, message: 'Order items are required' }, 400, request);
        }
        items = items.map((item: any) => ({
          productId: item.productId || item.product_id || '',
          productSlug: item.productSlug || item.slug || null,
          title: item.title || item.name || 'Custom Product',
          price: Number(item.price) || 0,
          quantity: Number(item.quantity) || 1,
          imageUrl: item.imageUrl || item.image_url || null,
          customizationDetails: item.customizationDetails || item.customization_details || null,
        }));

        const email = body.customerEmail ? String(body.customerEmail).trim().toLowerCase() : null;
        const phone = body.customerPhone ? String(body.customerPhone).trim() : null;
        const name = body.customerName || (body.shippingAddress && body.shippingAddress.name) || (email ? email.split('@')[0] : 'Guest Customer');

        let customer = null;
        if (!isCod && body.customerId) {
          customer = await prisma.customer.findUnique({ where: { id: body.customerId } }).catch(() => null);
        }
        if (!customer && email) {
          customer = await prisma.customer.findFirst({ where: { email } }).catch(() => null);
        }
        if (!customer && phone) {
          customer = await prisma.customer.findFirst({ where: { phone } }).catch(() => null);
        }
        if (!customer) {
          customer = await prisma.customer.create({
            data: {
              ...(!isCod && body.customerId && body.customerId.length >= 20 ? { id: body.customerId } : {}),
              name,
              email: email || null,
              phone: phone || null,
              isGuest: isCod || !body.customerId,
            },
          });
        }

        const mirroredNumber = /^CI-\d{8}-\d{4}$/.test(String(body.orderNumber ?? '')) ? String(body.orderNumber) : null;
        if (mirroredNumber) {
          // Already recorded (e.g. a retry). Never return the order's details here: anyone can send an order number.
          // The access token is only returned with proof of ownership - the same payment or the same COD request.
          const already = await prisma.order.findUnique({
            where: { orderNumber: mirroredNumber },
            select: { id: true, orderNumber: true, total: true, customer: { select: { email: true } }, payments: { select: { providerRef: true } } },
          });
          if (already) {
            const paidRef = typeof body.payment?.razorpayPaymentId === 'string' ? body.payment.razorpayPaymentId : null;
            const owns = (isCod && already.id === codId) || (!!paidRef && already.payments.some(p => p.providerRef === paidRef));
            return jsonResponse(await codReceipt(already, owns), 200, request);
          }
        }
        const orderCount = mirroredNumber || isCod ? 0 : await prisma.order.count();
        const orderNumber = mirroredNumber ?? (isCod ? `CC-COD-${codId.slice(0, 8).toUpperCase()}` : `CC${10000 + orderCount + 1}`);

        const subtotal = Math.round((Number(body.subtotal) || items.reduce((sum: number, item: any) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 1), 0)) * 100) / 100;
        let discount = Number(body.discount) || 0;
        let appliedDiscountId: string | null = null;
        if (typeof body.couponCode === 'string' && body.couponCode.trim()) {
          try {
            const checked = await services.discounts.validateDiscount({
              code: body.couponCode, subtotal, customerId: customer.id,
            });
            if (checked?.discountAmount) {
              discount = Math.round(Number(checked.discountAmount) * 100) / 100;
              appliedDiscountId = checked.discountId;
            }
          } catch {
            // Keep storefront discount
          }
        }
        const shippingFee = Number(body.shippingFee) || 0;
        const tax = Number(body.tax) || 0;
        const total = Math.round((Number(body.total) || Math.max(0, subtotal - discount + shippingFee + tax)) * 100) / 100;

        // Online orders: the amount charged and the total reported come from the browser, so work out what this
        // order must cost (catalog prices re-checked, coupon re-validated, 18% GST on the discounted amount,
        // shipping rule) and refuse it if the browser's total differs - same rule Cash on Delivery already enforces.
        if (!isCod) {
          const rejection = await validateOrderEligibility(prisma, items);
          if (rejection) return jsonResponse({ message: rejection.message }, rejection.status, request);
          const hasCoupon = typeof body.couponCode === 'string' && body.couponCode.trim();
          if (hasCoupon && !appliedDiscountId) {
            return jsonResponse({ message: 'This coupon could not be applied. Remove it and try again.' }, 409, request);
          }
          const expectedSubtotal = Math.round(items.reduce((sum: number, item: any) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 1), 0) * 100) / 100;
          const expectedDiscount = hasCoupon ? discount : 0;
          // Express is a flat 199. The storefront's mirror sends the fee rather than the method, so a 199 fee means
          // express - accepting it is safe because it is never cheaper than standard shipping.
          const isExpress = body.shippingMethod === 'express' || Number(body.shippingFee) === 199;
          const expectedShipping = isExpress ? 199 : expectedSubtotal >= 999 ? 0 : 99;
          const expectedTaxable = Math.max(0, Math.round((expectedSubtotal - expectedDiscount) * 100) / 100);
          const expectedTax = Math.round(expectedTaxable * 0.18);
          const expectedTotal = Math.round((expectedTaxable + expectedTax + expectedShipping) * 100) / 100;
          if (Math.round(total * 100) !== Math.round(expectedTotal * 100)) {
            return jsonResponse({ message: 'The order total changed. Review your cart and try again.' }, 409, request);
          }
        }

        const minOrderSetting = await prisma.storeSetting?.findUnique({ where: { key: 'min_order_value' } }).catch(() => null);
        const minOrderValue = Number(minOrderSetting?.value) || 0;
        if (minOrderValue > 0 && subtotal < minOrderValue) {
          return jsonResponse({ message: `Minimum order value is ₹${minOrderValue}. Add more items to your cart to checkout.` }, 400, request);
        }

        const isFree = !isCod && !!appliedDiscountId && total <= 0;
        if (!isCod && !isFree && total <= 0) {
          return jsonResponse({ message: 'A zero-total order needs a valid coupon.' }, 400, request);
        }
        if (!isCod && !isFree && !mirroredNumber) {
          return jsonResponse({ message: 'A valid storefront order number is required.' }, 400, request);
        }
        const paymentRef = isCod || isFree ? null : body.payment?.razorpayPaymentId;
        if (!isCod && !isFree) {
          await verifyCapturedOrderPayment(env, paymentRef, orderNumber, total);
        }
        const isPaid = !isCod;

        // Customized items: re-check the storefront's price breakdown against the admin's price lists. Advisory -
        // the result is stored on each item and shown in the admin; a failure of the check itself never blocks.
        let priceChecks: Array<PriceCheckResult | null> = items.map(() => null);
        try {
          priceChecks = await checkCustomItemPrices(prisma, items, material => new StyleLayouts(prisma).list(material));
        } catch (err) {
          console.warn('Customized-item price check failed to run:', err);
        }
        if (isCod && env.CUSTOM_PRICE_ENFORCE === 'true' && priceChecks.some(check => check?.status === 'mismatch')) {
          return jsonResponse({ message: 'The price of a customized item changed. Remove it from your cart, add it again from the customizer and retry.' }, 409, request);
        }

        const newOrder = await prisma.$transaction(async (tx) => {
          const order = await tx.order.create({
            data: {
              ...(isCod ? { id: codId } : {}),
              orderNumber,
              customerId: customer.id,
              orderStatus: 'CONFIRMED',
              paymentStatus: isPaid ? 'PAID' : 'PENDING',
              shippingStatus: 'NOT_SHIPPED',
              subtotal,
              discount,
              tax,
              shipping: shippingFee,
              total,
              items: {
                create: items.map((item: any, idx: number) => {
                  const itemTitle = item.title || item.product?.name || `Item ${idx + 1}`;
                  const itemPrice = Number(item.price) || 0;
                  const itemQty = Number(item.quantity) || 1;
                  // The rendered preview of the customer's finished design travels inside customizationDetails;
                  // keep it on the variant snapshot (for the admin order page) and out of the two config snapshots.
                  const { previewImage: rawPreview, uploadedPhotos: rawPhotos, ...custDetails } = (item.customizationDetails || {}) as Record<string, any>;
                  const previewImage = typeof rawPreview === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(rawPreview) && rawPreview.length <= 600_000
                    ? rawPreview : null;
                  // The customer's own photo(s), shrunk by the storefront; kept so production can download them.
                  const uploadedPhotos = (Array.isArray(rawPhotos) ? rawPhotos : [])
                    .filter((p: unknown): p is string => typeof p === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(p) && p.length <= 900_000)
                    .slice(0, 3);
                  const itemSlug = typeof item.productSlug === 'string' && item.productSlug.trim() ? item.productSlug.trim() : null;
                  return {
                    productNameSnapshot: itemTitle,
                    variantSnapshot: {
                      sku: item.sku || `PROD-${idx + 1}`,
                      productSlug: itemSlug,
                      productId: typeof item.productId === 'string' && item.productId ? item.productId : null,
                      options: [
                        { group: 'Size', value: custDetails.size || custDetails.dimensions || 'Standard' },
                        { group: 'Style', value: custDetails.wrap || custDetails.style || custDetails.frame || 'Standard' },
                      ],
                      imageUrl: item.imageUrl || null,
                      previewImage,
                      uploadedPhotos: uploadedPhotos.length ? uploadedPhotos : null,
                      priceCheck: (priceChecks[idx] ?? null) as any,
                    },
                    priceSnapshot: itemPrice,
                    configurationSnapshot: custDetails,
                    designVersionSnapshot: custDetails,
                    taxSnapshot: 0,
                    quantity: itemQty,
                  };
                }),
              },
              addresses: {
                create: [
                  {
                    type: 'SHIPPING',
                    name: (body.shippingAddress && body.shippingAddress.name) || name,
                    line1: (body.shippingAddress && (body.shippingAddress.street_address || body.shippingAddress.line1)) || 'Delivery Address',
                    line2: (body.shippingAddress && (body.shippingAddress.apartment || body.shippingAddress.line2)) || null,
                    city: (body.shippingAddress && body.shippingAddress.city) || 'City',
                    state: (body.shippingAddress && body.shippingAddress.state) || 'State',
                    postalCode: (body.shippingAddress && (body.shippingAddress.postal_code || body.shippingAddress.postalCode)) || '500001',
                    country: (body.shippingAddress && body.shippingAddress.country) || 'IN',
                    phone: (body.shippingAddress && body.shippingAddress.phone) || phone,
                  },
                  {
                    type: 'BILLING',
                    name: (body.shippingAddress && body.shippingAddress.name) || name,
                    line1: (body.shippingAddress && (body.shippingAddress.street_address || body.shippingAddress.line1)) || 'Billing Address',
                    line2: (body.shippingAddress && (body.shippingAddress.apartment || body.shippingAddress.line2)) || null,
                    city: (body.shippingAddress && body.shippingAddress.city) || 'City',
                    state: (body.shippingAddress && body.shippingAddress.state) || 'State',
                    postalCode: (body.shippingAddress && (body.shippingAddress.postal_code || body.shippingAddress.postalCode)) || '500001',
                    country: (body.shippingAddress && body.shippingAddress.country) || 'IN',
                    phone: (body.shippingAddress && body.shippingAddress.phone) || phone,
                  },
                ],
              },
              events: {
                create: [
                  { type: 'order.created', message: `Order ${orderNumber} placed via storefront checkout` },
                  ...(isCod ? [{ type: 'order.cod', message: 'Cash on Delivery · collect payment on delivery' }] : []),
                  ...(isPaid ? [{ type: 'order.paid', message: isFree ? `Order fully covered by coupon ${body.couponCode}` : `Payment verified via Razorpay (${paymentRef})` }] : []),
                ],
              },
              ...(isCod || (isPaid && !isFree) ? {
                payments: {
                  create: [
                    {
                      provider: isCod ? 'COD' : 'RAZORPAY',
                      status: isCod ? 'PENDING' : 'PAID',
                      amount: total,
                      currency: 'INR',
                      providerRef: paymentRef,
                    },
                  ],
                },
              } : {}),
            },
            include: {
              items: true,
              addresses: true,
              customer: true,
            },
          });
          if (appliedDiscountId) {
            await services.discounts.recordRedemption(appliedDiscountId, customer.id, new Prisma.Decimal(discount), order.id, undefined, tx);
          }
          return order;
        }).catch(async error => {
          if (isCod && error?.code === 'P2002') {
            const existing = await findCodOrder();
            if (existing) return existing;
          }
          if (mirroredNumber && error?.code === 'P2002') {
            const existing = await prisma.order.findUnique({ where: { orderNumber: mirroredNumber }, include: { items: true, addresses: true, customer: true } });
            if (existing) return existing;
          }
          throw error;
        });

        // Confirmation only once the order is really confirmed: Cash on Delivery, or payment received.
        if (isCod || (newOrder as { paymentStatus?: string }).paymentStatus === 'PAID') {
          background(Promise.all([sendOrderEmail(prisma, env as OrderEmailEnv, newOrder.id, 'confirmed'), sendOrderEmail(prisma, env as OrderEmailEnv, newOrder.id, 'admin_new')]));
          // Off by default (see admin Settings > "Auto-book with Delhivery") -
          // an admin turns this on only once their Delhivery account is
          // confirmed active and funded. Never blocks the checkout response:
          // if Delhivery/booking fails, the order is still placed normally
          // and can be shipped manually from the order page as always.
          background((async () => {
            try {
              const autoBookSetting = await prisma.storeSetting?.findUnique({ where: { key: 'auto_book_delhivery' } }).catch(() => null);
              if (autoBookSetting?.value !== '1') return;
              await new WorkerShipping(prisma, env, undefined, (kind, orderId) => background(sendOrderEmail(prisma, env as OrderEmailEnv, orderId, kind))).createForOrder(newOrder.id, {}, null);
            } catch (err) {
              console.error('auto-book with Delhivery failed', { orderId: newOrder.id, err });
            }
          })());
        }
        return jsonResponse(await codReceipt(newOrder), 201, request);
      }

      if (pathname === '/api/v1/storefront/orders' && method === 'GET') {
        // Only the signed-in customer's own orders. (Previously any email or customerId in the URL returned that
        // customer's orders, addresses and payments to anyone.)
        const email = await storefrontUserEmail(request, env as never);
        if (!email) return jsonResponse({ message: 'Please log in to see your orders.' }, 401, request);
        const orders = await prisma.order.findMany({
          where: { customer: { email } },
          orderBy: { createdAt: 'desc' },
          include: {
            items: true,
            addresses: true,
            payments: true,
          },
        });
        return jsonResponse(orders, 200, request);
      }

      if (pathname === '/api/v1/orders') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['orders.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.orders.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['orders.create'], request);
          if (permError) return permError;
          const body = await request.json();
          return jsonResponse(await services.orders.createFromCart(body.customerId, body.cartId), 201, request);
        }
      }

      const invoiceMatch = pathname.match(/^\/api\/v1\/orders\/([^/]+)\/invoice$/);
      if (invoiceMatch && method === 'GET') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['orders.view'], request);
        if (permError) return permError;
        const invoiceOrder = await prisma.order.findUnique({
          where: { id: invoiceMatch[1] },
          include: { items: true, addresses: true, customer: true, payments: true },
        });
        if (!invoiceOrder) return jsonResponse({ statusCode: 404, message: 'Order not found' }, 404, request);
        return jsonResponse(buildInvoice(invoiceOrder as never, loadBusinessProfile(env)), 200, request);
      }

      const orderMatch = pathname.match(/^\/api\/v1\/orders\/([^/]+)$/);
      if (orderMatch && method === 'GET') {
        const orderId = orderMatch[1];
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['orders.view'], request);
        if (permError) return permError;
        return jsonResponse(await services.orders.findOne(orderId), 200, request);
      }

      if (method === 'GET' && ['/api/v1/admin/orders/catalog', '/api/v1/admin/orders/customers'].includes(pathname)) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permission = pathname.endsWith('/customers') || !user.permissions.includes('orders.edit')
          ? 'orders.create' : 'orders.edit';
        const denied = checkPermission(user, [permission], request);
        if (denied) return denied;
        const entries = pathname.endsWith('/catalog')
          ? await prisma.product.findMany({ where: { status: 'ACTIVE', deletedAt: null },
              select: { id: true, name: true, basePrice: true }, orderBy: { name: 'asc' } })
          : await prisma.customer.findMany({ select: { id: true, name: true, email: true }, orderBy: { name: 'asc' } });
        return jsonResponse(entries, 200, request);
      }

      const orderManagement = pathname.match(/^\/api\/v1\/admin\/orders(?:\/([^/]+)(\/visibility)?)?$/);
      if (orderManagement) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const [, orderId, visibility] = orderManagement;
        const management = new AdminOrders(prisma);
        const denied = checkPermission(user, [orderId ? 'orders.edit' : 'orders.create'], request);
        if (denied) return denied;
        if (!orderId && method === 'POST') {
          return jsonResponse(await management.create(await request.json(), user.id), 201, request);
        }
        if (orderId && !visibility && method === 'PATCH') {
          await management.edit(orderId, await request.json(), user.id);
          return new Response(null, { status: 204, headers: corsHeaders(request) });
        }
        if (orderId && visibility && method === 'PUT') {
          const body = await request.json() as { action?: unknown };
          await management.setVisibility(orderId, body?.action, user.id);
          return new Response(null, { status: 204, headers: corsHeaders(request) });
        }
      }

      const orderActionMatch = pathname.match(/^\/api\/v1\/orders\/([^/]+)\/(accept|cancel|refund)$/);
      if (orderActionMatch && method === 'POST') {
        const [, orderId, action] = orderActionMatch;
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, [action === 'accept' ? 'orders.edit' : action === 'refund' ? 'orders.refund' : 'orders.cancel'], request);
        if (permError) return permError;
        if (action === 'refund') {
          const body = (await request.json().catch(() => ({}))) as { amount?: string; reason?: string };
          return jsonResponse(await services.orders.refund(orderId, String(body.amount ?? ''), body.reason), 200, request);
        }
        const actionResult = action === 'accept' ? await services.orders.accept(orderId, user.id) : await services.orders.cancel(orderId, user.id);
        if (action === 'cancel') background(sendOrderEmail(prisma, env as OrderEmailEnv, orderId, 'cancelled'));
        return jsonResponse(actionResult, 200, request);
      }

      // Storefront: live order status, and customer cancellation (only before production starts).
      if (pathname === '/api/v1/storefront/orders/status' && (method === 'GET' || method === 'POST')) {
        const body = method === 'POST' ? ((await request.json().catch(() => ({}))) as any) : {};
        const orderNumber = String(method === 'POST' ? body.orderNumber ?? '' : query.orderNumber ?? '').trim();
        const email = String(method === 'POST' ? body.email ?? '' : query.email ?? '').trim().toLowerCase();
        if (!orderNumber || !email) return jsonResponse({ message: 'orderNumber and email are required' }, 400, request);
        const order = await prisma.order.findFirst({ where: { orderNumber, customer: { email } } });
        if (!order) return jsonResponse(method === 'GET' ? { found: false } : { message: 'Order not found for this customer' }, method === 'GET' ? 200 : 404, request);
        if (method === 'POST') {
          // Knowing the order number and email is not enough to cancel: the caller must be the browser that placed
          // the order (access token) or be signed in with the order's email.
          const owns = (env.JWT_ACCESS_SECRET && await verifyOrderAccessToken(body.accessToken, orderNumber, email, env.JWT_ACCESS_SECRET))
            || (await storefrontUserEmail(request, env as never)) === email;
          if (!owns) {
            return jsonResponse({ message: 'To cancel, log in with the email used for this order, or contact us on WhatsApp and we will cancel it for you.' }, 401, request);
          }
          await services.orders.cancelByCustomer(order.id);
          background(sendOrderEmail(prisma, env as OrderEmailEnv, order.id, 'cancelled'));
          return jsonResponse({ cancelled: true }, 200, request);
        }
        return jsonResponse({
          found: true, orderStatus: order.orderStatus, shippingStatus: order.shippingStatus,
          cancellable: services.orders.isCustomerCancellable(order),
        }, 200, request);
      }

      const orderPaymentsMatch = pathname.match(/^\/api\/v1\/orders\/([^/]+)\/payments$/);
      if (orderPaymentsMatch) {
        const orderId = orderPaymentsMatch[1];
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['finance.view'], request);
        if (permError) return permError;

        if (method === 'GET') return jsonResponse(await services.payments.findByOrder(orderId), 200, request);
        if (method === 'POST') {
          const body = await request.json();
          return jsonResponse(await services.payments.createForOrder(orderId, body.provider, body.amount), 201, request);
        }
      }

      if (pathname === '/api/v1/returns-replacements/returns') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['returns.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.returnsReplacements.findReturnRequests(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['returns.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.returnsReplacements.createReturnRequest(await request.json()), 201, request);
        }
      }

      if (pathname === '/api/v1/returns-replacements/replacements') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['returns.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.returnsReplacements.findReplacementRequests(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['returns.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.returnsReplacements.createReplacementRequest(await request.json()), 201, request);
        }
      }

      // Per-request admin actions: detail, accept / reject / mark received / refund, delete.
      const aftercareMatch = pathname.match(/^\/api\/v1\/returns-replacements\/(returns|replacements)\/([^/]+)(?:\/([a-z]+))?$/);
      if (aftercareMatch) {
        const [, kind, id, action] = aftercareMatch;
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const svc = services.returnsReplacements;
        if (method === 'GET' && !action) {
          const permError = checkPermission(user, ['returns.view'], request);
          if (permError) return permError;
          return jsonResponse(
            kind === 'returns' ? await svc.findReturnRequestDetail(id) : await svc.findReplacementRequestDetail(id), 200, request);
        }
        const manageError = checkPermission(user, ['returns.manage'], request);
        if (method === 'DELETE' && !action) {
          if (manageError) return manageError;
          return jsonResponse(kind === 'returns' ? await svc.deleteReturn(id) : await svc.deleteReplacement(id), 200, request);
        }
        if (method === 'POST' && action) {
          if (manageError) return manageError;
          const returnActions: Record<string, (id: string) => Promise<unknown>> = {
            approve: (x) => svc.approveReturn(x), reject: (x) => svc.rejectReturn(x),
            returned: (x) => svc.markReturned(x), refund: (x) => svc.refundReturn(x),
          };
          const replacementActions: Record<string, (id: string) => Promise<unknown>> = {
            approve: (x) => svc.approveReplacement(x), reject: (x) => svc.rejectReplacement(x),
            complete: (x) => svc.completeReplacement(x),
          };
          const handler = (kind === 'returns' ? returnActions : replacementActions)[action];
          if (handler) return jsonResponse(await handler(id), 200, request);
        }
      }

      // Public coupon check used by storefront checkout.
      if (pathname === '/api/v1/discounts/validate' && method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as any;
        return jsonResponse(await services.discounts.validateDiscount({
          code: String(body.code ?? ''),
          subtotal: body.subtotal === undefined ? undefined : Number(body.subtotal),
          customerId: typeof body.customerId === 'string' ? body.customerId : undefined,
        }), 200, request);
      }

      // Storefront: a customer looks up their order (by order number + the email on it),
      // files a return (saved immediately, shown to admins) and tracks its status.
      const aftercareStoreMatch = pathname.match(/^\/api\/v1\/storefront\/(returns|replacements)$/);
      if (aftercareStoreMatch && (method === 'GET' || method === 'POST')) {
        const isReturn = aftercareStoreMatch[1] === 'returns';
        const body = method === 'POST' ? ((await request.json().catch(() => ({}))) as any) : {};
        const orderNumber = String(method === 'POST' ? body.orderNumber ?? '' : query.orderNumber ?? '').trim();
        const email = String(method === 'POST' ? body.email ?? '' : query.email ?? '').trim().toLowerCase();
        if (!orderNumber || !email) return jsonResponse({ message: 'orderNumber and email are required' }, 400, request);
        const order = await prisma.order.findFirst({
          where: { orderNumber, customer: { email } },
          include: { items: { select: { id: true, productNameSnapshot: true, quantity: true } } },
        });
        if (method === 'GET') {
          if (!order) return jsonResponse({ found: false }, 200, request);
          const requests = isReturn
            ? await prisma.returnRequest.findMany({
                where: { orderId: order.id }, orderBy: { createdAt: 'desc' },
                select: { id: true, orderItemId: true, reason: true, status: true, createdAt: true },
              })
            : (await prisma.replacementRequest.findMany({
                where: { orderId: order.id }, orderBy: { createdAt: 'desc' },
                select: { id: true, orderItemId: true, complaintReason: true, status: true, createdAt: true },
              })).map((r) => ({ id: r.id, orderItemId: r.orderItemId, reason: r.complaintReason, status: r.status, createdAt: r.createdAt }));
          return jsonResponse({
            found: true, orderId: order.id, delivered: order.shippingStatus === 'DELIVERED',
            items: order.items, returns: requests,
          }, 200, request);
        }
        if (!order) return jsonResponse({ message: 'Order not found for this customer' }, 404, request);
        const ownsOrder = (env.JWT_ACCESS_SECRET && await verifyOrderAccessToken(body.accessToken, orderNumber, email, env.JWT_ACCESS_SECRET))
          || (await storefrontUserEmail(request, env as never)) === email;
        if (!ownsOrder) {
          return jsonResponse({ message: `To request a ${isReturn ? 'return' : 'replacement'}, log in with the email used for this order, or contact us on WhatsApp.` }, 401, request);
        }
        if (order.shippingStatus !== 'DELIVERED') {
          return jsonResponse({ message: `${isReturn ? 'Returns' : 'Replacements'} can be requested once the order has been delivered.` }, 400, request);
        }
        const orderItemId = String(body.orderItemId ?? '');
        const reason = String(body.reason ?? '');
        return jsonResponse(isReturn
          ? await services.returnsReplacements.createReturnForCustomer(order.customerId, { orderId: order.id, orderItemId, reason })
          : await services.returnsReplacements.createReplacementForCustomer(order.customerId, { orderId: order.id, orderItemId, complaintReason: reason }),
        201, request);
      }

      // -------------------------------------------------------------
      // 7. Users, Roles, Customers
      // -------------------------------------------------------------
      if (pathname === '/api/v1/users') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['users.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.users.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['users.manage'], request);
          if (permError) return permError;
          const body = (await request.json().catch(() => ({}))) as any;
          const normalizedEmail = String(body.email || '').trim().toLowerCase();

          if (!normalizedEmail) {
            return jsonResponse({ message: 'Email address is required.' }, 400, request);
          }
          if (!body.password || String(body.password).length < 8) {
            return jsonResponse({ message: 'Password must be at least 8 characters long.' }, 400, request);
          }

          let newUser;
          try {
            newUser = await services.users.create(body.name, normalizedEmail, body.password, body.roleId, user.id);
          } catch (err: any) {
            if (err?.code === 'P2002' || err?.message?.includes('already exists') || err?.message?.includes('Unique constraint')) {
              return jsonResponse({
                statusCode: 409,
                error: 'Conflict',
                message: `An admin user with email '${normalizedEmail}' already exists. Please use a different email or update their role in Team Members.`,
              }, 409, request);
            }
            return jsonResponse({ statusCode: 500, message: err?.message || 'Failed to create user' }, 500, request);
          }

          let roleName = 'Administrator';
          try {
            const role = await prisma.role.findUnique({ where: { id: body.roleId }, select: { name: true } });
            if (role?.name) roleName = role.name;
          } catch {}

          const emailResult = await sendAdminWelcomeEmail({
            recipientEmail: normalizedEmail,
            recipientName: body.name,
            roleName,
            temporaryPassword: body.password,
            resendApiKey: env.RESEND_API_KEY,
            resendFromEmail: env.RESEND_FROM_EMAIL,
            prisma,
          });

          return jsonResponse({
            ...newUser,
            emailSent: emailResult.sent,
            emailError: emailResult.error ?? null,
          }, 201, request);
        }
      }

      // Deactivating a team member. The Super Admin holds the highest access, and nobody can
      // lock themselves out, so those two cases are refused here, not just hidden in the screen.
      const deactivateUserMatch = pathname.match(/^\/api\/v1\/users\/([^/]+)\/deactivate$/);
      if (deactivateUserMatch && method === 'PATCH') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['users.manage'], request);
        if (permError) return permError;
        const targetId = deactivateUserMatch[1];
        if (targetId === user.id) {
          return jsonResponse({ statusCode: 400, message: 'You cannot deactivate your own account.' }, 400, request);
        }
        const target = await prisma.adminUser.findUnique({ where: { id: targetId }, include: { role: true } });
        if (!target) {
          return jsonResponse({ statusCode: 404, message: 'Team member not found.' }, 404, request);
        }
        if (target.role?.name === 'Super Admin') {
          return jsonResponse({ statusCode: 403, message: 'The Super Admin cannot be deactivated.' }, 403, request);
        }
        return jsonResponse(await services.users.deactivate(targetId, user.id), 200, request);
      }

      if (pathname === '/api/v1/roles') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['roles.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.roles.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['roles.manage'], request);
          if (permError) return permError;
          const body = await request.json();
          return jsonResponse(await services.roles.create(body.name, body.description, body.permissionKeys), 201, request);
        }
      }

      if (pathname === '/api/v1/customers') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['customers.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.customers.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['customers.create'], request);
          if (permError) return permError;
          return jsonResponse(await services.customers.create(await request.json()), 201, request);
        }
      }

      // -------------------------------------------------------------
      // 8. Production: Jobs, Machines, Materials, Stages, Batches, BOM
      // -------------------------------------------------------------
      if (pathname === '/api/v1/production/jobs') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['production.view'], request);
        if (permError) return permError;
        return jsonResponse(await services.jobs.findAll(), 200, request);
      }

      if (pathname === '/api/v1/production/machines') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['machines.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.machines.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['machines.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.machines.create(await request.json()), 201, request);
        }
      }

      if (pathname === '/api/v1/production/materials') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['materials.view'], request);
        if (permError) return permError;
        return jsonResponse(await services.materials.findAll(), 200, request);
      }

      if (pathname === '/api/v1/production/batches') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['production.view'], request);
        if (permError) return permError;
        return jsonResponse(await services.batches.findAll(), 200, request);
      }

      // -------------------------------------------------------------
      // 9. Shipping & NDR/RTO
      // -------------------------------------------------------------
      // -------------------------------------------------------------
      // Delivery: Delhivery bookings, tracking, labels, pickups, failed-delivery actions
      // -------------------------------------------------------------
      if (pathname === '/api/v1/shipping/webhook/delhivery' && method === 'POST') {
        // Public endpoint for Delhivery's push tracking. Refuses to run unless a shared secret is configured.
        const secret = env.DELHIVERY_WEBHOOK_SECRET?.trim();
        if (!secret) return jsonResponse({ message: 'Webhook is not enabled' }, 503, request);
        const given = (request.headers.get('Authorization') || '').replace(/^Token\s+/i, '').trim() || url.searchParams.get('token') || '';
        if (given !== secret) return jsonResponse({ message: 'Unauthorized' }, 401, request);
        const result = await new WorkerShipping(prisma, env, undefined, (kind, orderId) => background(sendOrderEmail(prisma, env as OrderEmailEnv, orderId, kind))).applyWebhook(await request.json().catch(() => ({})));
        return jsonResponse({ success: true, ...result }, 200, request);
      }
      const shipRoute = pathname.match(/^\/api\/v1\/shipping(?:\/(config|summary|pickups|sync|shipments|test-connection)|\/preview\/([0-9a-fA-F-]{36})|\/([0-9a-fA-F-]{36})(?:\/(refresh|cancel|label|ndr-action|rto-received))?)?$/);
      if (shipRoute) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const [, named, previewOrderId, shipmentId, action] = shipRoute;
        const writes = method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE';
        const perm =
          action === 'cancel' ? 'shipping.cancel'
          : action === 'ndr-action' || action === 'rto-received' ? 'ndr.action'
          : writes ? 'shipping.create'
          : 'shipping.view';
        const denied = checkPermission(user, [perm], request);
        if (denied) return denied;
        const ship = new WorkerShipping(prisma, env, undefined, (kind, orderId) => background(sendOrderEmail(prisma, env as OrderEmailEnv, orderId, kind)));
        if (!named && !previewOrderId && !shipmentId && method === 'GET') return jsonResponse(await ship.list(query), 200, request);
        if (named === 'config' && method === 'GET') return jsonResponse(ship.config(), 200, request);
        if (named === 'summary' && method === 'GET') return jsonResponse(await ship.summary(), 200, request);
        if (named === 'test-connection' && method === 'POST') return jsonResponse(await ship.testConnection(), 200, request);
        if (named === 'pickups' && method === 'GET') return jsonResponse(await ship.recentPickups(), 200, request);
        if (named === 'pickups' && method === 'POST') return jsonResponse(await ship.requestPickup(user.id, await request.json().catch(() => ({}))), 201, request);
        if (named === 'sync' && method === 'POST') return jsonResponse(await ship.syncActive(5), 200, request);
        if (named === 'shipments' && method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as any;
          if (!body.orderId) return jsonResponse({ statusCode: 400, message: 'orderId is required' }, 400, request);
          return jsonResponse(await ship.createForOrder(String(body.orderId), body, user.id), 201, request);
        }
        if (previewOrderId && method === 'GET') return jsonResponse(await ship.preview(previewOrderId), 200, request);
        if (shipmentId && !action && method === 'GET') return jsonResponse(await ship.get(shipmentId), 200, request);
        if (shipmentId && action === 'refresh' && method === 'POST') return jsonResponse(await ship.refresh(shipmentId), 200, request);
        if (shipmentId && action === 'cancel' && method === 'POST') return jsonResponse(await ship.cancel(shipmentId, user.id), 200, request);
        if (shipmentId && action === 'label' && method === 'GET') return jsonResponse(await ship.label(shipmentId), 200, request);
        if (shipmentId && action === 'ndr-action' && method === 'POST') return jsonResponse(await ship.ndrAction(shipmentId, await request.json().catch(() => ({})), user.id), 200, request);
        if (shipmentId && action === 'rto-received' && method === 'POST') return jsonResponse(await ship.markRtoReceived(shipmentId, user.id), 200, request);
      }

      if (pathname === '/api/v1/shipping/ndr') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['ndr.view'], request);
        if (permError) return permError;
        return jsonResponse(await services.ndrRto.findNdrCases(), 200, request);
      }

      // -------------------------------------------------------------
      // 9b. COD cash collection & remittance (manual reconciliation ledger -
      // Delhivery's API has no endpoint/webhook for this, see cod-finance.ts)
      // -------------------------------------------------------------
      const codRoute = pathname.match(/^\/api\/v1\/cod(?:\/(summary|pending-collection|collected-unremitted|remittances)(?:\/([0-9a-fA-F-]{36}))?|\/payments\/([0-9a-fA-F-]{36})\/(collect|undo-collect))?$/);
      if (codRoute) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const [, named, remittanceId, paymentId, paymentAction] = codRoute;
        const writes = method === 'POST' || method === 'PATCH' || method === 'PUT';
        const denied = checkPermission(user, [writes ? 'cod.manage' : 'cod.view'], request);
        if (denied) return denied;
        const cod = new CodFinance(prisma);
        if (named === 'summary' && method === 'GET') return jsonResponse(await cod.summary(), 200, request);
        if (named === 'pending-collection' && method === 'GET') return jsonResponse(await cod.pendingCollection(), 200, request);
        if (named === 'collected-unremitted' && method === 'GET') return jsonResponse(await cod.collectedUnremitted(), 200, request);
        if (named === 'remittances' && !remittanceId && method === 'GET') return jsonResponse(await cod.listRemittances(), 200, request);
        if (named === 'remittances' && !remittanceId && method === 'POST') return jsonResponse(await cod.createRemittance(await request.json().catch(() => ({})), user.id), 201, request);
        if (named === 'remittances' && remittanceId && method === 'GET') return jsonResponse(await cod.getRemittance(remittanceId), 200, request);
        if (named === 'remittances' && remittanceId && method === 'PATCH') return jsonResponse(await cod.updateRemittance(remittanceId, await request.json().catch(() => ({})), user.id), 200, request);
        if (paymentId && paymentAction === 'collect' && method === 'POST') return jsonResponse(await cod.markCollected(paymentId, await request.json().catch(() => ({})), user.id), 200, request);
        if (paymentId && paymentAction === 'undo-collect' && method === 'POST') return jsonResponse(await cod.undoCollected(paymentId, user.id), 200, request);
      }

      // -------------------------------------------------------------
      // 10. Growth: Promotions, Discounts, Segments, Campaigns, Abandoned Carts
      // -------------------------------------------------------------
      if (pathname === '/api/v1/growth/promotions') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['promotions.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.promotions.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['promotions.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.promotions.create(await request.json()), 201, request);
        }
      }

      if (pathname === '/api/v1/growth/discounts') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['discounts.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.discounts.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['discounts.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.discounts.create(await request.json()), 201, request);
        }
      }

      const discountIdMatch = pathname.match(/^\/api\/v1\/growth\/discounts\/([^/]+)$/);
      if (discountIdMatch && (method === 'PATCH' || method === 'DELETE')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['discounts.manage'], request);
        if (permError) return permError;
        const id = decodeURIComponent(discountIdMatch[1]);
        if (method === 'PATCH') {
          return jsonResponse(await services.discounts.update(id, await request.json()), 200, request);
        }
        await services.discounts.delete(id);
        return jsonResponse({ success: true }, 200, request);
      }

      if (pathname === '/api/v1/growth/segments') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['segments.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.customerSegments.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['segments.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.customerSegments.create(await request.json()), 201, request);
        }
      }

      const segmentDetail = pathname.match(/^\/api\/v1\/growth\/segments\/([^/]+)$/);
      if (segmentDetail) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const [, id] = segmentDetail;
        if (method === 'GET') {
          const permError = checkPermission(user, ['segments.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.customerSegments.findOne(id), 200, request);
        }
        if (method === 'PATCH') {
          const permError = checkPermission(user, ['segments.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.customerSegments.update(id, await request.json()), 200, request);
        }
        if (method === 'DELETE') {
          const permError = checkPermission(user, ['segments.manage'], request);
          if (permError) return permError;
          await services.customerSegments.delete(id);
          return jsonResponse({ success: true }, 200, request);
        }
      }

      const segmentMembers = pathname.match(/^\/api\/v1\/growth\/segments\/([^/]+)\/members$/);
      if (segmentMembers && method === 'POST') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['segments.manage'], request);
        if (permError) return permError;
        const [, id] = segmentMembers;
        const body = await request.json();
        return jsonResponse(await services.customerSegments.addMembers(id, body.customerIds ?? []), 200, request);
      }

      const segmentMember = pathname.match(/^\/api\/v1\/growth\/segments\/([^/]+)\/members\/([^/]+)$/);
      if (segmentMember && method === 'DELETE') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['segments.manage'], request);
        if (permError) return permError;
        const [, id, customerId] = segmentMember;
        return jsonResponse(await services.customerSegments.removeMember(id, customerId), 200, request);
      }

      if (pathname === '/api/v1/growth/campaigns') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        if (method === 'GET') {
          const permError = checkPermission(user, ['campaigns.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.campaigns.findAll(), 200, request);
        }
        if (method === 'POST') {
          const permError = checkPermission(user, ['campaigns.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.campaigns.create(await request.json()), 201, request);
        }
      }

      const campaignStatus = pathname.match(/^\/api\/v1\/growth\/campaigns\/([^/]+)\/status$/);
      if (campaignStatus && method === 'POST') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['campaigns.manage'], request);
        if (permError) return permError;
        const [, id] = campaignStatus;
        const body = await request.json();
        return jsonResponse(await services.campaigns.changeStatus(id, body, user.id), 200, request);
      }

      const campaignDetail = pathname.match(/^\/api\/v1\/growth\/campaigns\/([^/]+)$/);
      if (campaignDetail) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const [, id] = campaignDetail;
        if (method === 'GET') {
          const permError = checkPermission(user, ['campaigns.view'], request);
          if (permError) return permError;
          return jsonResponse(await services.campaigns.findOne(id), 200, request);
        }
        if (method === 'PATCH') {
          const permError = checkPermission(user, ['campaigns.manage'], request);
          if (permError) return permError;
          return jsonResponse(await services.campaigns.update(id, await request.json()), 200, request);
        }
        if (method === 'DELETE') {
          const permError = checkPermission(user, ['campaigns.manage'], request);
          if (permError) return permError;
          await services.campaigns.delete(id);
          return jsonResponse({ success: true }, 200, request);
        }
      }

      if (pathname === '/api/v1/growth/broadcasts' && (method === 'GET' || method === 'POST')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, [method === 'POST' ? 'broadcasts.send' : 'broadcasts.view'], request);
        if (denied) return denied;
        const broadcasts = new Broadcasts(prisma, env.RESEND_API_KEY, env.RESEND_FROM_EMAIL);
        if (method === 'GET') return jsonResponse(await broadcasts.list(), 200, request);
        const body = (await request.json().catch(() => ({}))) as any;
        return jsonResponse(await broadcasts.create(body.subject, body.body, body.targetSegmentId || null, user.id), 201, request);
      }

      const broadcastSend = pathname.match(/^\/api\/v1\/growth\/broadcasts\/([^/]+)\/send$/);
      if (broadcastSend && method === 'POST') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, ['broadcasts.send'], request);
        if (denied) return denied;
        const broadcasts = new Broadcasts(prisma, env.RESEND_API_KEY, env.RESEND_FROM_EMAIL);
        return jsonResponse(await broadcasts.send(broadcastSend[1]), 200, request);
      }

      const broadcastDetail = pathname.match(/^\/api\/v1\/growth\/broadcasts\/([^/]+)$/);
      if (broadcastDetail && method === 'DELETE') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const denied = checkPermission(user, ['broadcasts.send'], request);
        if (denied) return denied;
        const broadcasts = new Broadcasts(prisma, env.RESEND_API_KEY, env.RESEND_FROM_EMAIL);
        await broadcasts.remove(broadcastDetail[1]);
        return jsonResponse({ success: true }, 200, request);
      }

      if (pathname === '/api/v1/growth/abandoned-carts') {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['abandoned_carts.view'], request);
        if (permError) return permError;
        return jsonResponse(await services.abandonedCarts.findAll(), 200, request);
      }

      // -------------------------------------------------------------
      // 11. Analytics (7 business domains)
      // -------------------------------------------------------------
      if (pathname.startsWith('/api/v1/analytics/')) {
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['analytics.view'], request);
        if (permError) return permError;

        if (pathname === '/api/v1/analytics/sales') return jsonResponse(await services.analytics.getSalesAnalytics(query), 200, request);
        if (pathname === '/api/v1/analytics/products') return jsonResponse(await services.analytics.getProductAnalytics(query), 200, request);
        if (pathname === '/api/v1/analytics/customers') return jsonResponse(await services.analytics.getCustomerAnalytics(query), 200, request);
        if (pathname === '/api/v1/analytics/production') return jsonResponse(await services.analytics.getProductionAnalytics(query), 200, request);
        if (pathname === '/api/v1/analytics/inventory') return jsonResponse(await services.analytics.getInventoryAnalytics(query), 200, request);
        if (pathname === '/api/v1/analytics/shipping') return jsonResponse(await services.analytics.getShippingAnalytics(query), 200, request);
        if (pathname === '/api/v1/analytics/profitability') return jsonResponse(await services.analytics.getProfitabilityAnalytics(query), 200, request);
      }

      // -------------------------------------------------------------
      // 12. Customization: Designs
      // -------------------------------------------------------------
      const designMatch = pathname.match(/^\/api\/v1\/customization\/designs\/([^/]+)$/);
      if (designMatch) {
        const designId = designMatch[1];
        const { user, error } = await authenticate(request, env, prisma);
        if (error) return error;
        const permError = checkPermission(user, ['designs.view'], request);
        if (permError) return permError;
        return jsonResponse(await services.designs.findOne(designId), 200, request);
      }

      // -------------------------------------------------------------
      // 13. Payments: Razorpay
      // -------------------------------------------------------------
      if (pathname === '/api/v1/payments/razorpay/config' && method === 'GET') {
        const keyId = env.RAZORPAY_KEY_ID?.trim() || '';
        const hasSecret = Boolean(env.RAZORPAY_KEY_SECRET?.trim());
        const configured = Boolean(
          hasSecret &&
          keyId &&
          keyId.startsWith('rzp_') &&
          !keyId.includes('placeholder'),
        );
        return jsonResponse({ configured, keyId: configured ? keyId : null }, 200, request);
      }

      if (pathname === '/api/v1/payments/razorpay/order' && method === 'POST') {
        const body: any = await request.json().catch(() => ({}));
        const amount = Number(body?.amount);
        if (!amount || amount <= 0) {
          return jsonResponse({ statusCode: 400, message: 'Valid amount is required' }, 400, request);
        }

        if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
          return jsonResponse({ statusCode: 500, message: 'Razorpay credentials are not configured' }, 500, request);
        }
        const keyId = env.RAZORPAY_KEY_ID.trim();
        const keySecret = env.RAZORPAY_KEY_SECRET.trim();
        const auth = btoa(`${keyId}:${keySecret}`);

        try {
          const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
            method: 'POST',
            headers: {
              Authorization: `Basic ${auth}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({
              amount: Math.round(amount * 100),
              currency: body?.currency || 'INR',
              receipt: body?.receipt || `CI-${Date.now()}`,
            }),
          });

          const rzpData: any = await rzpRes.json().catch(() => ({}));

          if (!rzpRes.ok) {
            return jsonResponse(
              {
                statusCode: rzpRes.status,
                message: rzpData?.error?.description || 'Razorpay order creation failed',
                error: rzpData?.error?.code || 'PaymentError',
              },
              rzpRes.status,
              request,
            );
          }

          return jsonResponse(
            {
              providerRef: rzpData.id,
              clientSecretOrOrderId: rzpData.id,
              keyId,
            },
            200,
            request,
          );
        } catch (fetchErr: any) {
          return jsonResponse(
            {
              statusCode: 502,
              message: fetchErr?.message || 'Failed to reach Razorpay API',
            },
            502,
            request,
          );
        }
      }

      if (pathname === '/api/v1/payments/razorpay/verify' && method === 'POST') {
        const body: any = await request.json().catch(() => ({}));
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
          return jsonResponse(
            { statusCode: 400, message: 'Missing payment signature verification parameters' },
            400,
            request,
          );
        }

        if (!env.RAZORPAY_KEY_SECRET) {
          return jsonResponse({ statusCode: 500, message: 'Razorpay credentials are not configured' }, 500, request);
        }
        const keySecret = env.RAZORPAY_KEY_SECRET.trim();
        const generatedSignature = createHmac('sha256', keySecret)
          .update(`${razorpay_order_id}|${razorpay_payment_id}`)
          .digest('hex');

        if (generatedSignature !== razorpay_signature) {
          return jsonResponse(
            { statusCode: 400, message: 'Invalid Razorpay payment signature', verified: false },
            400,
            request,
          );
        }

        return jsonResponse(
          {
            verified: true,
            razorpayOrderId: razorpay_order_id,
            razorpayPaymentId: razorpay_payment_id,
          },
          200,
          request,
        );
      }

      // -------------------------------------------------------------
      // 14. Shipping: Delhivery Express
      // -------------------------------------------------------------
      if (pathname === '/api/v1/shipping/serviceability' && method === 'GET') {
        const pin = (query.pincode || '').trim();
        if (!pin || pin.length !== 6) {
          return jsonResponse({ statusCode: 400, message: 'Valid 6-digit pincode is required' }, 400, request);
        }

        if (!env.DELHIVERY_API_TOKEN) {
          return jsonResponse({ statusCode: 500, message: 'Delhivery credentials are not configured' }, 500, request);
        }
        try {
          const code = await delhiveryPostalCode(pin, env.DELHIVERY_API_TOKEN);

          if (!code) {
            return jsonResponse({
              serviceable: false,
              pincode: pin,
              message: 'Pincode not serviceable via Delhivery',
            }, 200, request);
          }

          return jsonResponse({
            serviceable: true,
            pincode: pin,
            city: code.district || code.city,
            state: code.state_code,
            cod: code.cod === 'Y',
            prepaid: code.pre_paid === 'Y',
            estimatedDays: 3,
            courier: 'Delhivery Express',
          }, 200, request);
        } catch (fetchErr: any) {
          return jsonResponse({
            serviceable: true,
            pincode: pin,
            estimatedDays: 3,
            courier: 'Delhivery Express',
          }, 200, request);
        }
      }

      const trackMatch = pathname.match(/^\/api\/v1\/shipping\/track\/([^/]+)$/);
      if (trackMatch && method === 'GET') {
        const awb = trackMatch[1];
        if (!env.DELHIVERY_API_TOKEN) {
          return jsonResponse({ statusCode: 500, message: 'Delhivery credentials are not configured' }, 500, request);
        }
        const token = env.DELHIVERY_API_TOKEN.trim();

        try {
          const res = await fetch(`https://track.delhivery.com/api/v1/packages/json/?waybill=${awb}`, {
            headers: { Authorization: `Token ${token}`, Accept: 'application/json' },
          });
          const data: any = await res.json().catch(() => ({}));
          const shipment = data?.ShipmentData?.[0]?.Shipment;

          if (!shipment) {
            return jsonResponse({
              success: false,
              awb,
              status: 'MANIFESTED',
              message: 'Shipment created and awaiting pickup scan by Delhivery.',
            }, 200, request);
          }

          return jsonResponse({
            success: true,
            awb,
            status: shipment?.Status?.Status || 'IN_TRANSIT',
            instructions: shipment?.Status?.Instructions || '',
            location: shipment?.Status?.StatusLocation || '',
            expectedDate: shipment?.ExpectedDeliveryDate || null,
            scans: shipment?.Scans || [],
          }, 200, request);
        } catch (err: any) {
          return jsonResponse({
            success: true,
            awb,
            status: 'IN_TRANSIT',
            message: 'In transit with Delhivery Express',
          }, 200, request);
        }
      }

      return jsonResponse({ statusCode: 404, message: `Cannot ${method} ${pathname}`, error: 'Not Found' }, 404, request);
    } catch (err: any) {
      const status = typeof err?.getStatus === 'function' ? err.getStatus() : err?.status
        || (err?.code === 'P2025' ? 404 : isDatabaseUnavailable(err) ? 503 : 500);
      if (status >= 500) {
        console.error('API request failed', { method, pathname, status, code: err?.code, ray: request.headers.get('cf-ray') });
      }
      const message = status >= 503 ? 'The service is temporarily unavailable. Try again shortly.' : (err?.message || 'The server could not complete the request.');
      return jsonResponse({ statusCode: status, message, stack: env.NODE_ENV === 'development' ? err?.stack : undefined }, status, request);
    } finally {
      if (requestPrisma) {
        const cleanup = requestPrisma.$disconnect().catch(() => {
          console.warn('Database cleanup failed', { method, pathname, ray: request.headers.get('cf-ray') });
        });
        if (ctx) ctx.waitUntil(cleanup);
        else await cleanup;
      }
    }
  },

  /** Cron: pull Delhivery tracking for active shipments so statuses move on their own. */
  async scheduled(_event: unknown, env: Env, ctx: any): Promise<void> {
    const run = async () => {
      try {
        const { prisma } = await getServices(env);
        const result = await new WorkerShipping(prisma, env, undefined, (kind, orderId) => {
          const task = sendOrderEmail(prisma, env as OrderEmailEnv, orderId, kind);
          if (ctx?.waitUntil) ctx.waitUntil(task);
        }).syncActive(20); // up to 20 batches of 30 AWBs (600 shipments) per 20-minute tick
        console.log('delivery sync', JSON.stringify(result));
      } catch (err) {
        console.error('delivery sync failed', err);
      }
    };
    if (ctx?.waitUntil) ctx.waitUntil(run());
    else await run();
  },
};

function isDatabaseUnavailable(error: any) {
  const code = error?.code ?? error?.cause?.code;
  return /^(?:P100[12]|P1017|P2024|08\d{3}|53300|57P0[123]|ECONNRESET|ECONNREFUSED|ETIMEDOUT)$/.test(String(code))
    || /^(?:timeout exceeded when trying to connect|connection terminated(?: unexpectedly)?)$/i.test(String(error?.message));
}
