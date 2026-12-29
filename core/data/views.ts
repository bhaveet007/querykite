import type { ViewDef } from '../engine/views.ts'

/** Totals the engine keeps up to date so common questions never read single orders. */
export const VIEWS: ViewDef[] = [
  { name: 'daily_country', base: 'orders', keys: [{ col: 'ordered_on' }, { col: 'region' }, { col: 'country' }], sums: ['revenue', 'cost', 'quantity', 'refunded', 'refund_amount'] },
  { name: 'monthly_mix', base: 'orders', keys: [{ col: 'ordered_on', unit: 'month' }, { col: 'region' }, { col: 'country' }, { col: 'category' }, { col: 'channel' }], sums: ['revenue', 'cost', 'quantity', 'refunded', 'refund_amount'] },
  { name: 'monthly_product', base: 'orders', keys: [{ col: 'ordered_on', unit: 'month' }, { col: 'region' }, { col: 'product_id' }], sums: ['revenue', 'cost', 'quantity', 'refunded', 'refund_amount', 'rating'] },
]
