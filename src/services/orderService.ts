import { buildApiUrl } from '../api/productsApi';
import { saveOrderAccessToken } from '../api/returnsApi';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { Order, OrderItem, PaymentRecord } from '../types/auth';

const LOCAL_STORAGE_ORDERS_KEY = 'ci_guest_orders';

// Thrown when the backend was reachable and explicitly rejected the order (bad address,
// price/total mismatch, PIN not serviceable, below the minimum order value, etc.). Must
// propagate to the customer, never be swallowed into a fallback that bypasses the rejection.
class OrderRejectedError extends Error {}

export interface CreateOrderParams {
  userId?: string | null;
  guestEmail?: string | null;
  guestPhone?: string | null;
  items: Array<{
    productId: string;
    // Used to let a customer review this item once delivered. Optional: not every catalog
    // entry has one (see Product.slug), and older code paths may omit it.
    productSlug?: string;
    title: string;
    price: number;
    quantity: number;
    imageUrl?: string;
    customizationDetails?: any;
  }>;
  subtotal: number;
  discount: number;
  shippingFee: number;
  tax: number;
  total: number;
  shippingAddress: any;
  shippingMethod: 'standard' | 'express';
  paymentMethod?: 'COD';
  /** The coupon the customer applied, so the server can re-check the discount on Cash on Delivery orders. */
  couponCode?: string | null;
  notes?: string;
}

export const orderService = {
  generateOrderNumber(): string {
    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const randomPart = Math.floor(1000 + Math.random() * 9000);
    return `CI-${datePart}-${randomPart}`;
  },

  // Prepaid orders are written straight to Supabase and only mirrored to the backend after
  // payment succeeds, so by then it's too late to reject a bad order (price mismatch, below the
  // minimum order value, etc.) - this checks before Razorpay even opens. Network/server errors
  // here fail open (resolve, don't throw): if the backend is unreachable, checkout shouldn't be
  // blocked by a check that can't run - the mirror step and COD's own route still enforce this.
  async validateOrder(params: Pick<CreateOrderParams, 'items' | 'subtotal'>): Promise<void> {
    try {
      const response = await fetch(buildApiUrl('/storefront/orders/validate'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: params.items.map((item) => ({
            productId: item.productId,
            price: item.price,
            quantity: item.quantity,
            customizationDetails: item.customizationDetails,
          })),
          subtotal: params.subtotal,
        }),
      });
      if (response.status >= 400 && response.status < 500) {
        const body = await response.json().catch(() => ({}));
        throw new OrderRejectedError(body.message || 'Your order could not be placed. Please review your cart and try again.');
      }
    } catch (err) {
      if (err instanceof OrderRejectedError) throw err;
      console.warn('Could not validate order before payment, proceeding:', err);
    }
  },

  async createCodOrder(params: CreateOrderParams, requestId: string): Promise<Order> {
    const orderNumber = this.generateOrderNumber();
    try {
      const response = await fetch(buildApiUrl('/storefront/orders'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...params,
          orderNumber,
          customerEmail: params.guestEmail,
          customerPhone: params.shippingAddress.phone,
          customerName: params.shippingAddress.name,
          paymentMethod: 'COD',
          requestId,
        }),
      });
      if (response.ok) {
        const receipt = await response.json();
        saveOrderAccessToken(receipt.orderNumber || orderNumber, receipt.accessToken);
        const now = new Date().toISOString();
        const order: Order = {
          id: receipt.id || requestId,
          order_number: receipt.orderNumber || orderNumber,
          status: 'confirmed',
          payment_method: 'COD',
          subtotal: params.subtotal,
          discount: params.discount,
          shipping_fee: params.shippingFee,
          tax: params.tax,
          total: Number(receipt.total ?? params.total),
          shipping_address: params.shippingAddress,
          shipping_method: 'standard',
          created_at: now,
          updated_at: now,
          items: params.items.map((item, index) => ({
            id: `${receipt.id || requestId}-${index}`,
            order_id: receipt.id || requestId,
            product_id: item.productId,
            title: item.title,
            price: item.price,
            quantity: item.quantity,
            image_url: item.imageUrl,
            customization_details: item.customizationDetails,
            created_at: now,
          })),
        };

        // Mirror to Supabase for customer order history
        if (isSupabaseConfigured) {
          try {
            await supabase.from('orders').insert([{
              id: order.id,
              order_number: order.order_number,
              user_id: params.userId || null,
              guest_email: params.guestEmail || null,
              guest_phone: params.guestPhone || null,
              status: 'confirmed',
              subtotal: params.subtotal,
              discount: params.discount,
              shipping_fee: params.shippingFee,
              tax: params.tax,
              total: order.total,
              shipping_address: params.shippingAddress,
              shipping_method: 'standard',
              notes: 'Payment Method: Cash on Delivery (COD)',
            }]);
            const itemsToInsert = params.items.map((item) => ({
              order_id: order.id,
              product_id: item.productId,
              title: item.title,
              price: item.price,
              quantity: item.quantity,
              image_url: item.imageUrl || null,
              customization_details: item.customizationDetails || null,
            }));
            await supabase.from('order_items').insert(itemsToInsert);
          } catch (supErr) {
            console.warn('Could not mirror COD order to Supabase:', supErr);
          }
        }

        try {
          const orders: Order[] = JSON.parse(localStorage.getItem(LOCAL_STORAGE_ORDERS_KEY) ?? '[]');
          localStorage.setItem(LOCAL_STORAGE_ORDERS_KEY, JSON.stringify([order, ...orders.filter(existing => existing.id !== order.id)]));
        } catch {
          // The server has already confirmed the order.
        }
        return order;
      }
      if (response.status >= 400 && response.status < 500) {
        const body = await response.json().catch(() => ({}));
        throw new OrderRejectedError(body.message || 'Your order could not be placed. Please review your cart and try again.');
      }
    } catch (err) {
      if (err instanceof OrderRejectedError) throw err;
      console.warn('Backend COD order attempt failed, falling back to direct order creation:', err);
    }

    // The store backend was unreachable or had a server error. Saving the order anywhere else (Supabase or this
    // browser) would show the customer "Order confirmed" for an order the store never sees, so ask them to retry.
    // Retrying is safe: the same requestId is reused and the backend dedupes on it.
    throw new OrderRejectedError('We could not reach the store to place your order. Please check your connection and tap Place Order again.');
  },

  async createOrder(params: CreateOrderParams): Promise<Order> {
    const orderNumber = this.generateOrderNumber();
    const now = new Date().toISOString();

    if (isSupabaseConfigured) {
      try {
        // 1. Insert order
        const { data: orderData, error: orderError } = await supabase
          .from('orders')
          .insert([{
            order_number: orderNumber,
            user_id: params.userId || null,
            guest_email: params.guestEmail || null,
            guest_phone: params.guestPhone || null,
            status: 'confirmed',
            subtotal: params.subtotal,
            discount: params.discount,
            shipping_fee: params.shippingFee,
            tax: params.tax,
            total: params.total,
            shipping_address: params.shippingAddress,
            shipping_method: params.shippingMethod,
            notes: params.notes || null,
          }])
          .select()
          .single();

        if (orderError) throw orderError;

        // 2. Insert items
        const itemsToInsert = params.items.map((item) => ({
          order_id: orderData.id,
          product_id: item.productId,
          title: item.title,
          price: item.price,
          quantity: item.quantity,
          image_url: item.imageUrl || null,
          customization_details: item.customizationDetails || null,
        }));

        const { data: itemsData, error: itemsError } = await supabase
          .from('order_items')
          .insert(itemsToInsert)
          .select();

        if (itemsError) throw itemsError;

        const completeOrder: Order = {
          ...orderData,
          payment_method: params.paymentMethod,
          items: itemsData as OrderItem[],
        };

        return completeOrder;
      } catch (err) {
        console.error('Failed to create order in Supabase:', err);
      }
    }

    // Local storage fallback for guests or development
    const localId = `ord-${Date.now()}`;
    const completeOrder: Order = {
      id: localId,
      order_number: orderNumber,
      user_id: params.userId,
      guest_email: params.guestEmail,
      guest_phone: params.guestPhone,
      status: 'confirmed',
      payment_method: params.paymentMethod,
      subtotal: params.subtotal,
      discount: params.discount,
      shipping_fee: params.shippingFee,
      tax: params.tax,
      total: params.total,
      shipping_address: params.shippingAddress,
      shipping_method: params.shippingMethod,
      notes: params.notes,
      created_at: now,
      updated_at: now,
      items: params.items.map((item, idx) => ({
        id: `item-${Date.now()}-${idx}`,
        order_id: localId,
        product_id: item.productId,
        title: item.title,
        price: item.price,
        quantity: item.quantity,
        image_url: item.imageUrl,
        customization_details: item.customizationDetails,
        created_at: now,
      })),
    };

    try {
      const stored = localStorage.getItem(LOCAL_STORAGE_ORDERS_KEY);
      const orders: Order[] = stored ? JSON.parse(stored) : [];
      orders.unshift(completeOrder);
      localStorage.setItem(LOCAL_STORAGE_ORDERS_KEY, JSON.stringify(orders));
    } catch (e) {
      console.warn('Could not save order locally:', e);
    }

    return completeOrder;
  },

  async recordPayment(
    orderId: string,
    payment: {
      userId?: string | null;
      amount: number;
      currency?: string;
      status: 'captured' | 'failed' | 'pending';
      razorpayOrderId?: string;
      razorpayPaymentId?: string;
      razorpaySignature?: string;
      errorMessage?: string;
    }
  ): Promise<PaymentRecord> {
    const paymentRecord: PaymentRecord = {
      order_id: orderId,
      user_id: payment.userId || null,
      amount: payment.amount,
      currency: payment.currency || 'INR',
      status: payment.status,
      razorpay_order_id: payment.razorpayOrderId,
      razorpay_payment_id: payment.razorpayPaymentId,
      razorpay_signature: payment.razorpaySignature,
      payment_method: 'Razorpay',
      error_message: payment.errorMessage,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    if (isSupabaseConfigured) {
      try {
        const { data, error } = await supabase
          .from('payments')
          .insert([{
            order_id: paymentRecord.order_id,
            user_id: paymentRecord.user_id,
            amount: paymentRecord.amount,
            currency: paymentRecord.currency,
            status: paymentRecord.status,
            razorpay_order_id: paymentRecord.razorpay_order_id || null,
            razorpay_payment_id: paymentRecord.razorpay_payment_id || null,
            razorpay_signature: paymentRecord.razorpay_signature || null,
            payment_method: paymentRecord.payment_method,
            error_message: paymentRecord.error_message || null,
          }])
          .select()
          .single();

        if (error) throw error;
        return data as PaymentRecord;
      } catch (err) {
        console.error('Failed to record payment in Supabase:', err);
      }
    }

    return paymentRecord;
  },

  async getUserOrders(userId?: string): Promise<Order[]> {
    if (isSupabaseConfigured && userId) {
      try {
        const { data, error } = await supabase
          .from('orders')
          .select(`
            *,
            items:order_items(*),
            payment:payments(*)
          `)
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        if (error) throw error;
        return (data || []) as Order[];
      } catch (err) {
        console.error('Failed to fetch user orders from Supabase:', err);
      }
    }

    // Local storage fallback
    try {
      const stored = localStorage.getItem(LOCAL_STORAGE_ORDERS_KEY);
      const orders: Order[] = stored ? JSON.parse(stored) : [];
      if (userId) {
        return orders.filter((o) => o.user_id === userId);
      }
      return orders;
    } catch {
      return [];
    }
  },

  async getOrderById(orderIdOrNumber: string): Promise<Order | null> {
    if (isSupabaseConfigured) {
      try {
        const query = supabase
          .from('orders')
          .select(`
            *,
            items:order_items(*),
            payment:payments(*)
          `);

        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderIdOrNumber);
        const { data, error } = isUuid
          ? await query.eq('id', orderIdOrNumber).single()
          : await query.eq('order_number', orderIdOrNumber).single();

        if (error && error.code !== 'PGRST116') {
          console.error('Error fetching order:', error);
        }
        if (data) return data as Order;
      } catch (err) {
        console.error('Failed to query order by ID in Supabase:', err);
      }
    }

    // Local storage fallback
    try {
      const stored = localStorage.getItem(LOCAL_STORAGE_ORDERS_KEY);
      const orders: Order[] = stored ? JSON.parse(stored) : [];
      const found = orders.find(
        (o) => o.id === orderIdOrNumber || o.order_number === orderIdOrNumber
      );
      return found || null;
    } catch {
      return null;
    }
  },
};
