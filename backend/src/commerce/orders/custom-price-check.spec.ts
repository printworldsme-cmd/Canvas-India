import { describe, expect, it } from 'vitest';
import { checkCustomItemPrices } from './custom-price-check.js';

const prisma = {
  optionCategory: {
    findMany: async () => [
      { baseKey: 'wrap_style', materialScope: 'BOTH', items: [{ id: 'w-row', extras: { id: 'gallery-wrap' }, flatPrice: '150' }] },
      { baseKey: 'frame', materialScope: 'CANVAS', items: [{ id: 'f-row', extras: { id: 'black-floating' }, flatPrice: '899' }] },
      { baseKey: 'canvas_thickness', materialScope: 'CANVAS', items: [{ id: 't-row', extras: { id: 'custom-thickness' }, flatPrice: '100' }] },
    ],
  },
  pricingSetting: { findMany: async () => [{ key: 'canvas_shape_area_rate_per_sqin', value: '2' }] },
};
const layouts = async () => [{ id: 'layout-3', price: 2499 }];

const item = (price: number, parts: any[], quantity = 1, extra: any = {}) => ({
  productId: 'custom', price, quantity,
  customizationDetails: { productTypeId: 'canvas-single', priceCheck: { v: 1, material: 'canvas', quantity, parts }, ...extra },
});
const run = async (items: any[]) => checkCustomItemPrices(prisma, items, layouts);

describe('customized item price check', () => {
  it('passes a correctly priced item (area size + live wrap + frame + studs + material grade)', async () => {
    // 12 x 12 at Rs 2/sq in = 288; +150 wrap +899 frame +200 studs (4) +250 premium cotton = 1787
    const [r] = await run([item(1787, [
      { k: 'size_area', w: 12, h: 12, rate: 'canvas', price: 288 },
      { k: 'wrap_style', id: 'gallery-wrap', price: 150 },
      { k: 'frame', id: 'black-floating', price: 899 },
      { k: 'studs', n: 4, price: 200 },
      { k: 'material_grade', id: 'premium-cotton', price: 250 },
    ])]);
    expect(r).toMatchObject({ status: 'ok', charged: 1787, expected: 1787, issues: [] });
  });

  it('flags a charged price that does not match its own breakdown (edited cart price)', async () => {
    const [r] = await run([item(10, [{ k: 'size_area', w: 12, h: 12, rate: 'canvas', price: 288 }])]);
    expect(r?.status).toBe('mismatch');
    expect(r?.expected).toBe(288);
  });

  it('flags a part whose price differs from the admin price list (edited breakdown)', async () => {
    const [r] = await run([item(288, [
      { k: 'size_area', w: 12, h: 12, rate: 'canvas', price: 288 },
      { k: 'frame', id: 'black-floating', price: 0 },
    ])]);
    expect(r?.status).toBe('mismatch');
    expect(r?.expected).toBe(1187);
  });

  it('flags an option that is not in the price list, and checks custom thickness and style layouts', async () => {
    const [unknown, thick, layout] = await run([
      item(100, [{ k: 'frame', id: 'gold-made-up', price: 100 }]),
      item(110, [{ k: 'canvas_thickness', id: 'custom-thickness', mm: 30, price: 110 }]),
      item(2499, [{ k: 'layout', id: 'layout-3', price: 2499 }]),
    ]);
    expect(unknown?.status).toBe('mismatch');
    expect(thick?.status).toBe('ok');
    expect(layout?.status).toBe('ok');
  });

  it('applies the bulk discount and reports parts it cannot verify as partial, not ok', async () => {
    // 288 + 50 unverifiable shape addon = 338; 100 pcs tier 0.8 = 270
    const [r] = await run([item(270, [
      { k: 'size_area', w: 12, h: 12, rate: 'canvas', price: 288 },
      { k: 'shape', id: 'shape-star', price: 50 },
    ], 100)]);
    expect(r).toMatchObject({ status: 'partial', expected: 270, unchecked: ['shape (shape-star)'] });
  });

  it('ignores a cart quantity increase but flags a bulk price kept after lowering the quantity', async () => {
    const parts = [{ k: 'size_area', w: 12, h: 12, rate: 'canvas', price: 288 }];
    const more = { ...item(288, parts, 1), quantity: 3 };
    const fewer = { ...item(245, parts, 50), quantity: 2 }; // priced at 50 pcs: round(288 * 0.85) = 245
    const [a, b] = await run([more, fewer]);
    expect(a?.status).toBe('ok');
    expect(b).toMatchObject({ status: 'mismatch', expected: 288 });
  });

  it('leaves catalogue items alone and marks customized items without a breakdown as unchecked', async () => {
    const [catalogue, legacy] = await run([
      { productId: 'p1', price: 999, quantity: 1 },
      { productId: 'c', price: 500, quantity: 1, customizationDetails: { productTypeId: 'canvas-single' } },
    ]);
    expect(catalogue).toBeNull();
    expect(legacy?.status).toBe('unchecked');
  });
});
