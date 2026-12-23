// Server-side price check for customized (customizer) cart items.
//
// The storefront sends, with each customized item, the price breakdown it used:
//   customizationDetails.priceCheck = { v: 1, material, quantity, parts: [{ k, id?, price, ... }] }
// Each part is one component of the unit price (size, wrap, frame, hardware, ...). Here we check that
//   1. the parts add up (after the bulk discount) to the unit price the customer was charged, and
//   2. each part's price is what the admin has set for that option (option categories, pricing rates,
//      style layouts) or the fixed rule for it (studs, material grade).
// Parts we have no server-side price source for are reported as unchecked, never as verified.
//
// The result is advisory: it is stored on the order item and shown in the admin. Blocking is a separate,
// opt-in decision made by the caller.

export type PriceCheckStatus = 'ok' | 'partial' | 'mismatch' | 'unchecked';

export interface PriceCheckResult {
  status: PriceCheckStatus;
  charged: number;
  expected: number | null;
  issues: string[];
  unchecked: string[];
}

const OPTION_KINDS = new Set([
  'wrap_style', 'hardware', 'display_option', 'lamination', 'frame', 'backgrounds', 'finish',
  'border_width', 'canvas_thickness', 'acrylic_thickness', 'wrap_size',
]);

const QTY_PRICE_TIERS = [
  { qty: 50, discount: 0.85 }, { qty: 100, discount: 0.8 }, { qty: 150, discount: 0.76 },
  { qty: 200, discount: 0.72 }, { qty: 300, discount: 0.67 }, { qty: 500, discount: 0.6 },
];
const MIN_BULK_QTY = 50;
const bulkUnitPriceFor = (price: number, qty: number) => {
  const tier = [...QTY_PRICE_TIERS].reverse().find((t) => qty >= t.qty) || QTY_PRICE_TIERS[0];
  return Math.round(price * tier.discount);
};

const SHAPE_AREA_RATE_FALLBACK = 1.65;
const ACRYLIC_RATE_FALLBACKS: Record<string, number> = { '3mm': 5.5, '5mm': 6.5, '6mm': 7.75, '8mm': 9.5 };
const MATERIAL_GRADE_SURCHARGE: Record<string, number> = { 'premium-cotton': 250, 'archival-cotton': 450 };

const cents = (n: number) => Math.round(n * 100);
const isCustomized = (item: any) => {
  const d = item?.customizationDetails ?? item?.customization_details;
  return !!d && typeof d === 'object' && typeof d.productTypeId === 'string';
};

interface Lookups {
  options: Map<string, Array<{ scope: string; id: string; price: number }>>; // by baseKey
  settings: Map<string, number>;
  layouts: Map<string, Map<string, number>>; // material -> layout id -> price
}

async function loadLookups(prisma: any, items: any[], listLayouts?: (material: 'CANVAS' | 'ACRYLIC') => Promise<Array<{ id: string; price: number }>>): Promise<Lookups> {
  const baseKeys = new Set<string>();
  const layoutMaterials = new Set<'CANVAS' | 'ACRYLIC'>();
  let needsSettings = false;
  for (const item of items) {
    const pc = (item.customizationDetails ?? item.customization_details)?.priceCheck;
    for (const part of Array.isArray(pc?.parts) ? pc.parts : []) {
      if (OPTION_KINDS.has(part?.k)) baseKeys.add(part.k);
      if (part?.k === 'size_area') needsSettings = true;
      if (part?.k === 'layout') layoutMaterials.add(pc.material === 'acrylic' ? 'ACRYLIC' : 'CANVAS');
    }
  }
  const options: Lookups['options'] = new Map();
  if (baseKeys.size && typeof prisma?.optionCategory?.findMany === 'function') {
    const categories = await prisma.optionCategory.findMany({
      where: { baseKey: { in: [...baseKeys] }, isActive: true },
      include: { items: { where: { isActive: true } } },
    });
    for (const cat of categories) {
      const list = options.get(cat.baseKey) ?? [];
      for (const it of cat.items ?? []) {
        const extrasId = it.extras && typeof it.extras === 'object' ? (it.extras as any).id : undefined;
        list.push({ scope: cat.materialScope, id: String(extrasId ?? it.id), price: Number(it.flatPrice) || 0 });
      }
      options.set(cat.baseKey, list);
    }
  }
  const settings: Lookups['settings'] = new Map();
  if (needsSettings && typeof prisma?.pricingSetting?.findMany === 'function') {
    for (const s of await prisma.pricingSetting.findMany({ select: { key: true, value: true } })) settings.set(s.key, Number(s.value));
  }
  const layouts: Lookups['layouts'] = new Map();
  for (const material of layoutMaterials) {
    const rows = listLayouts ? await listLayouts(material).catch(() => []) : [];
    layouts.set(material.toLowerCase(), new Map(rows.map((l) => [String(l.id), Number(l.price)])));
  }
  return { options, settings, layouts };
}

function areaRate(settings: Map<string, number>, rateKey: string): number | null {
  const nonneg = (key: string) => {
    const v = settings.get(key);
    return v !== undefined && Number.isFinite(v) && v >= 0 ? v : undefined;
  };
  if (rateKey === 'canvas' || rateKey === 'acrylic-shape') {
    const shared = nonneg('shape_area_rate_per_sqin') ?? SHAPE_AREA_RATE_FALLBACK;
    return nonneg(rateKey === 'canvas' ? 'canvas_shape_area_rate_per_sqin' : 'acrylic_shape_area_rate_per_sqin') ?? shared;
  }
  const mm = rateKey.startsWith('acrylic:') ? rateKey.slice(8) : null;
  if (!mm || !(mm in ACRYLIC_RATE_FALLBACKS)) return null;
  const live = settings.get(`acrylic_thickness_rate_${mm}`);
  return live !== undefined && Number.isFinite(live) && live > 0 ? live : ACRYLIC_RATE_FALLBACKS[mm];
}

/** Server price for one part: a number, 'unchecked' (no server source), or 'unknown' (option not found). */
function serverPartPrice(part: any, material: string, lk: Lookups): number | 'unchecked' | 'unknown' {
  const k = String(part?.k ?? '');
  if (OPTION_KINDS.has(k)) {
    const list = lk.options.get(k);
    if (!list || list.length === 0) return 'unchecked'; // storefront used its built-in default list
    const wanted = material === 'acrylic' ? 'ACRYLIC' : 'CANVAS';
    // Several lists are loaded by the storefront without a material filter, so fall back to any material's row.
    const sameId = list.filter((o) => o.id === String(part.id));
    const scoped = sameId.filter((o) => o.scope === wanted || o.scope === 'BOTH');
    const candidates = scoped.length ? scoped : sameId;
    if (!candidates.length) return 'unknown';
    const claimed = Number(part.price);
    const prices = candidates.map((o) => k === 'canvas_thickness' && o.id === 'custom-thickness'
      ? Math.round((o.price + Math.max(0, (Number(part.mm) || 25) - 25) * 2) * 100) / 100
      : o.price);
    return prices.find((p) => cents(p) === cents(claimed)) ?? prices[0];
  }
  if (k === 'size_area') {
    const w = Number(part.w), h = Number(part.h);
    const rate = areaRate(lk.settings, String(part.rate ?? ''));
    if (!(w > 0 && h > 0 && w <= 1000 && h <= 1000) || rate === null) return 'unchecked';
    return Math.round(w * h * rate);
  }
  if (k === 'layout') {
    const price = lk.layouts.get(material === 'acrylic' ? 'acrylic' : 'canvas')?.get(String(part.id));
    return price === undefined ? 'unknown' : price;
  }
  if (k === 'studs') return Math.max(4, Math.floor(Number(part.n) || 0)) * 50;
  if (k === 'material_grade') return MATERIAL_GRADE_SURCHARGE[String(part.id)] ?? 0;
  return 'unchecked';
}

function checkOne(item: any, lk: Lookups): PriceCheckResult {
  const charged = Number(item.price) || 0;
  const pc = (item.customizationDetails ?? item.customization_details)?.priceCheck;
  const parts: any[] = Array.isArray(pc?.parts) ? pc.parts.slice(0, 40) : [];
  if (pc?.v !== 1 || parts.length === 0) {
    return { status: 'unchecked', charged, expected: null, issues: [], unchecked: ['no price breakdown sent'] };
  }
  const material = pc.material === 'acrylic' ? 'acrylic' : 'canvas';
  const qty = Number(item.quantity) || 1;
  const issues: string[] = [];
  const unchecked: string[] = [];
  let claimedSum = 0;
  let serverSum = 0;
  for (const part of parts) {
    const claimed = Number(part?.price);
    if (!Number.isFinite(claimed) || claimed < 0) {
      issues.push(`${part?.k ?? 'part'}: invalid price`);
      continue;
    }
    claimedSum += claimed;
    const server = serverPartPrice(part, material, lk);
    const label = `${part.k}${part.id ? ` (${part.id})` : ''}`;
    if (server === 'unchecked') {
      unchecked.push(label);
      serverSum += claimed;
    } else if (server === 'unknown') {
      issues.push(`${label}: option not found in the admin's current price list`);
      serverSum += claimed;
    } else {
      serverSum += server;
      if (cents(server) !== cents(claimed)) issues.push(`${label}: charged ₹${claimed}, price list says ₹${server}`);
    }
  }
  // The unit price was worked out at the quantity in the customizer. A later change in the cart only matters if it
  // leaves the customer with a bigger bulk discount than the quantity they are actually ordering earns.
  const pricedQty = Math.max(1, Math.floor(Number(pc.quantity) || qty));
  const factor = (q: number) => (q >= MIN_BULK_QTY ? ([...QTY_PRICE_TIERS].reverse().find((t) => q >= t.qty) || QTY_PRICE_TIERS[0]).discount : 1);
  const lostDiscount = factor(qty) > factor(pricedQty);
  const applyBulk = (sum: number, q: number) => (q >= MIN_BULK_QTY ? bulkUnitPriceFor(sum, q) : sum);
  if (lostDiscount) issues.push(`bulk price for ${pricedQty} pcs kept after the quantity was lowered to ${qty}`);
  if (cents(applyBulk(claimedSum, pricedQty)) !== cents(charged)) {
    issues.push(`breakdown adds up to ₹${applyBulk(claimedSum, pricedQty)} per item but ₹${charged} was charged`);
  }
  const expected = Math.round(applyBulk(serverSum, lostDiscount ? qty : pricedQty) * 100) / 100;
  const status: PriceCheckStatus = issues.length ? 'mismatch' : unchecked.length ? 'partial' : 'ok';
  return { status, charged, expected, issues, unchecked };
}

/** Price-check every customized item. Returns results aligned with `items` (null for catalogue items). */
export async function checkCustomItemPrices(
  prisma: any,
  items: any[],
  listLayouts?: (material: 'CANVAS' | 'ACRYLIC') => Promise<Array<{ id: string; price: number }>>,
): Promise<Array<PriceCheckResult | null>> {
  const custom = items.filter(isCustomized);
  if (!custom.length) return items.map(() => null);
  const lk = await loadLookups(prisma, custom, listLayouts);
  return items.map((item) => (isCustomized(item) ? checkOne(item, lk) : null));
}
