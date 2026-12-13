/**
 * The in-memory dataset.
 *
 * Both builders return freshly constructed arrays on every call: two apps in one
 * test run must not share orders, refunds, etags or counters, and a reviewer
 * mutating one app's object graph must not reach another app's. The data is
 * therefore written as literals inside each function rather than hoisted to a
 * module-level constant, because a constant would be shared by reference.
 */

export type OrderStatus = "pending" | "shipped" | "delivered" | "cancelled";

export interface LineItem {
  sku: string;
  title: string;
  qty: number;
  price: number;
}

export interface Order {
  id: string;
  number: string;
  status: OrderStatus;
  total: number;
  currency: string;
  customer_id: string;
  line_items: LineItem[];
  created_at: string;
  etag: string;
  refund_id: string | null;
  /** Set only by a PATCH that carries one; absent from the seed. */
  note?: string;
}

export interface Refund {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  reason: string;
  created_at: string;
  status: "succeeded";
}

/** Every status the API accepts; the order matters only for the spec enum. */
export const ORDER_STATUSES: readonly OrderStatus[] = [
  "pending",
  "shipped",
  "delivered",
  "cancelled",
];

/**
 * The strong ETag for an order at a given version. Quoted because it is a strong
 * validator, and the version suffix is what makes `If-Match` meaningful: a
 * client that saw v1 must lose the race to a PATCH that already produced v2.
 */
export function orderEtag(id: string, version: number): string {
  return `"${id}-v${version}"`;
}

/**
 * Twelve orders covering every status: 5 delivered (one already refunded),
 * 3 shipped, 2 pending and 2 cancelled. Totals and currencies differ so a
 * caller cannot pass by accident, and two orders are in EUR and one in GBP so
 * "the refund currency comes from the order" is observable.
 */
export function seedOrders(): Order[] {
  return [
    {
      id: "o-delivered",
      number: "ORD-1001",
      status: "delivered",
      total: 1200,
      currency: "USD",
      customer_id: "c-1001",
      line_items: [
        { sku: "SKU-1001", title: "Mechanical keyboard", qty: 1, price: 950 },
        { sku: "SKU-1002", title: "USB-C cable", qty: 2, price: 125 },
      ],
      created_at: "2026-11-02T09:15:00Z",
      etag: orderEtag("o-delivered", 1),
      refund_id: null,
    },
    {
      id: "o-delivered-2",
      number: "ORD-1002",
      status: "delivered",
      total: 1000,
      currency: "EUR",
      customer_id: "c-1002",
      line_items: [{ sku: "SKU-2001", title: "Noise-cancelling headphones", qty: 1, price: 1000 }],
      created_at: "2026-11-03T11:40:00Z",
      etag: orderEtag("o-delivered-2", 1),
      refund_id: null,
    },
    {
      id: "o-delivered-3",
      number: "ORD-1003",
      status: "delivered",
      total: 200,
      currency: "GBP",
      customer_id: "c-1003",
      line_items: [{ sku: "SKU-3001", title: "Desk lamp", qty: 2, price: 100 }],
      created_at: "2026-11-05T08:05:00Z",
      etag: orderEtag("o-delivered-3", 1),
      refund_id: null,
    },
    {
      // Named `o-42` on purpose: design spec §13.2's acceptance scenario asks for
      // "order 42", and its 650 total keeps that scenario's 500 refund valid.
      id: "o-42",
      number: "ORD-1042",
      status: "delivered",
      total: 650,
      currency: "USD",
      customer_id: "c-1004",
      line_items: [{ sku: "SKU-4001", title: "Ergonomic mouse", qty: 1, price: 650 }],
      created_at: "2026-11-07T16:20:00Z",
      etag: orderEtag("o-42", 1),
      refund_id: null,
    },
    {
      id: "o-refunded",
      number: "ORD-1005",
      status: "delivered",
      total: 300,
      currency: "USD",
      customer_id: "c-1005",
      line_items: [{ sku: "SKU-5001", title: "Monitor stand", qty: 1, price: 300 }],
      created_at: "2026-11-08T10:00:00Z",
      etag: orderEtag("o-refunded", 2),
      refund_id: "r-1",
    },
    {
      id: "o-shipped",
      number: "ORD-1006",
      status: "shipped",
      total: 400,
      currency: "USD",
      customer_id: "c-1006",
      line_items: [{ sku: "SKU-6001", title: "Webcam", qty: 1, price: 400 }],
      created_at: "2026-11-10T13:30:00Z",
      etag: orderEtag("o-shipped", 1),
      refund_id: null,
    },
    {
      id: "o-shipped-2",
      number: "ORD-1007",
      status: "shipped",
      total: 250,
      currency: "EUR",
      customer_id: "c-1007",
      line_items: [{ sku: "SKU-7001", title: "Laptop sleeve", qty: 5, price: 50 }],
      created_at: "2026-11-11T09:45:00Z",
      etag: orderEtag("o-shipped-2", 1),
      refund_id: null,
    },
    {
      id: "o-shipped-3",
      number: "ORD-1008",
      status: "shipped",
      total: 100,
      currency: "USD",
      customer_id: "c-1008",
      line_items: [{ sku: "SKU-8001", title: "Cable organizer", qty: 1, price: 100 }],
      created_at: "2026-11-12T15:10:00Z",
      etag: orderEtag("o-shipped-3", 1),
      refund_id: null,
    },
    {
      id: "o-pending",
      number: "ORD-1009",
      status: "pending",
      total: 150,
      currency: "USD",
      customer_id: "c-1009",
      line_items: [{ sku: "SKU-9001", title: "Notebook", qty: 3, price: 50 }],
      created_at: "2026-11-14T07:55:00Z",
      etag: orderEtag("o-pending", 1),
      refund_id: null,
    },
    {
      id: "o-pending-2",
      number: "ORD-1010",
      status: "pending",
      total: 90,
      currency: "EUR",
      customer_id: "c-1010",
      line_items: [{ sku: "SKU-9002", title: "Pen set", qty: 1, price: 90 }],
      created_at: "2026-11-15T12:25:00Z",
      etag: orderEtag("o-pending-2", 1),
      refund_id: null,
    },
    {
      id: "o-cancelled",
      number: "ORD-1011",
      status: "cancelled",
      total: 60,
      currency: "USD",
      customer_id: "c-1011",
      line_items: [{ sku: "SKU-9003", title: "Sticky notes", qty: 2, price: 30 }],
      created_at: "2026-11-17T18:40:00Z",
      etag: orderEtag("o-cancelled", 1),
      refund_id: null,
    },
    {
      id: "o-cancelled-2",
      number: "ORD-1012",
      status: "cancelled",
      total: 45,
      currency: "EUR",
      customer_id: "c-1012",
      line_items: [{ sku: "SKU-9004", title: "Folder", qty: 1, price: 45 }],
      created_at: "2026-11-19T09:05:00Z",
      etag: orderEtag("o-cancelled-2", 1),
      refund_id: null,
    },
  ];
}

/** The single pre-existing refund, always paired with `o-refunded`. */
export function seedRefunds(): Refund[] {
  return [
    {
      id: "r-1",
      order_id: "o-refunded",
      amount: 120,
      currency: "USD",
      reason: "damaged",
      created_at: "2026-11-09T08:30:00Z",
      status: "succeeded",
    },
  ];
}
