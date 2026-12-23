// Mirrors backend/src/commerce/orders — statuses are deliberately separate
// fields (scope §9), never merged into one.
export type OrderStatus =
  | 'DRAFT'
  | 'PENDING_PAYMENT'
  | 'PAID'
  | 'CONFIRMED'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'REFUNDED';

export type PaymentStatus = 'PENDING' | 'AUTHORIZED' | 'PAID' | 'FAILED' | 'PARTIALLY_REFUNDED' | 'REFUNDED';

export type ShippingStatus =
  | 'NOT_SHIPPED'
  | 'READY'
  | 'PICKED_UP'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'NDR'
  | 'RTO';

export interface OrderListItem {
  id: string;
  orderNumber: string;
  orderStatus: OrderStatus;
  adminVisibility?: 'VISIBLE' | 'HIDDEN' | 'ARCHIVED';
  paymentStatus: PaymentStatus;
  paymentLabel?: PaymentStatus | 'NO_PAYMENT_REQUIRED' | 'UNVERIFIED';
  shippingStatus: ShippingStatus;
  // Only set for COD orders (null otherwise) - whether cash has actually been
  // confirmed collected, kept separate from paymentStatus (see Payment type).
  codCollectionStatus?: 'PENDING' | 'COLLECTED' | null;
  subtotal: string;
  discount: string;
  tax: string;
  shipping: string;
  total: string;
  createdAt: string;
  customer: { id: string; name: string };
}

export interface OrderItem {
  id: string;
  orderId: string;
  variantId: string | null;
  // Immutable snapshots (scope §89/§114) — always render these, never re-fetch
  // live product/variant data for a historical order.
  productNameSnapshot: string;
  variantSnapshot: {
    sku: string;
    options: { group: string; value: string }[];
    // The customer's own uploaded photo / the listing image, and (orders placed after previews were
    // captured) a render of their finished customized design.
    imageUrl?: string | null;
    // Used to link an order line back to its page on the live storefront.
    productSlug?: string | null;
    productId?: string | null;
    previewImage?: string | null;
    uploadedPhotos?: string[] | null;
    // Server re-check of a customized item's price against the admin price lists (backend custom-price-check.ts).
    priceCheck?: {
      status: "ok" | "partial" | "mismatch" | "unchecked";
      charged: number;
      expected: number | null;
      issues: string[];
      unchecked: string[];
    } | null;
  };
  priceSnapshot: string;
  configurationSnapshot: Record<string, unknown> | null;
  designVersionSnapshot: Record<string, unknown> | null;
  taxSnapshot: string;
  quantity: number;
  createdAt: string;
}

export interface OrderAddress {
  id: string;
  type: 'BILLING' | 'SHIPPING';
  name: string;
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  phone: string | null;
}

export interface OrderEvent {
  id: string;
  type: string;
  message: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface OrderNote {
  id: string;
  note: string;
  adminUserId: string | null;
  createdAt: string;
}

export interface PaymentTransaction {
  id: string;
  type: string;
  status: string;
  createdAt: string;
}

export type CodCollectionStatus = 'PENDING' | 'COLLECTED';
export type CodRemittanceStatus = 'PENDING' | 'INITIATED' | 'CREDITED';

export interface RemittanceItemRef {
  remittance: { id: string; status: CodRemittanceStatus; remittanceDate: string; bankReference: string | null; bankCreditedAt: string | null };
}

export interface Payment {
  id: string;
  provider: 'RAZORPAY' | 'UPI' | 'COD';
  status: PaymentStatus;
  amount: string;
  currency: string;
  providerRef: string | null;
  transactions: PaymentTransaction[];
  // COD cash lifecycle - only meaningful when provider === 'COD'. Tracked
  // separately from `status`, which stays PENDING for COD until an admin
  // confirms collection: Delhivery's API has no endpoint that confirms cash
  // was actually collected, so this is never set automatically.
  codCollectionStatus?: CodCollectionStatus;
  codCollectedAmount?: string | null;
  codCollectedAt?: string | null;
  codCollectedBy?: string | null;
  codCollectionNote?: string | null;
  remittanceItems?: RemittanceItemRef[];
}

export interface OrderCustomerDetail {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
}

// findOne includes the full customer record, unlike the list endpoint's
// {id, name} projection — so this intentionally does not extend OrderListItem.
export interface OrderDetail
  extends Omit<OrderListItem, 'customer'> {
  customer: OrderCustomerDetail;
  items: OrderItem[];
  addresses: OrderAddress[];
  events: OrderEvent[];
  notes: OrderNote[];
  payments: Payment[];
}
