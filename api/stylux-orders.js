const ShopifyClient = require('../lib/shopify');

// Unshipped Stylux tab. Stylux (personalization app) marks its Shopify fulfillment order fulfilled
// ~5 seconds after the order is placed, before anything ships, and adds tracking days later. So
// "unfulfilled" alone misses the backlog: an order is unshipped here until the carrier first scans it.
//   unfulfilled        open fulfillment order at Stylux (rare; any age, whatever the date range)
//   awaiting_tracking  Stylux fulfillment with no tracking number yet
//   label_created      tracking number, but no carrier scan yet
// Checked 2026-12-16: 997 of the last 1,000 Stylux fulfillment orders closed as requestStatus
// UNSUBMITTED, i.e. Stylux skips Shopify's fulfillment-request step, so UNSUBMITTED is normal.

const ALLOWED_ORIGINS = [
  'https://sales-order-dashboard-pi.vercel.app',
  'https://sales-order-dashboard-bquqnyeu0-anthonystorwick-1458s-projects.vercel.app'
];

const ALLOWED_DAYS = [7, 14, 30, 60];

// displayStatus values that mean the carrier has the package
const SCANNED_STATUSES = new Set([
  'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'ATTEMPTED_DELIVERY', 'DELAYED',
  'FAILURE', 'NOT_DELIVERED', 'PICKED_UP', 'READY_FOR_PICKUP'
]);
const DEAD_FULFILLMENT_STATUSES = new Set(['CANCELLED', 'ERROR', 'FAILURE']);
const OPEN_FO_STATUSES = new Set(['OPEN', 'IN_PROGRESS', 'ON_HOLD', 'INCOMPLETE', 'SCHEDULED']);

function unfulfilledFlag(fo) {
  if (fo.requestStatus === 'REJECTED') return 'Declined by Stylux';
  if (fo.requestStatus === 'CANCELLATION_REQUESTED') return 'Cancellation requested';
  if (fo.status === 'ON_HOLD') return 'On hold';
  if (fo.status === 'SCHEDULED') return 'Scheduled';
  return null;
}

function toRows(fulfillmentOrders, sinceMs) {
  const rows = [];
  for (const fo of fulfillmentOrders) {
    const order = fo.order;
    if (!order || order.cancelledAt || fo.status === 'CANCELLED') continue;

    const base = {
      orderName: order.name,
      shopifyOrderId: order.id.split('/').pop(),
      customerName: order.shippingAddress?.name || '',
      shipToState: order.shippingAddress?.provinceCode || null,
      orderCreatedAt: order.createdAt,
      total: order.totalPriceSet?.shopMoney?.amount != null ? parseFloat(order.totalPriceSet.shopMoney.amount) : null,
      currency: order.totalPriceSet?.shopMoney?.currencyCode || 'USD'
    };

    // Open fulfillment order: shown at any age
    const remaining = fo.lineItems.nodes.filter(li => li.remainingQuantity > 0);
    if (OPEN_FO_STATUSES.has(fo.status) && remaining.length) {
      rows.push({
        ...base,
        stage: 'unfulfilled',
        stageStartedAt: fo.createdAt,
        styluxFulfilledAt: null,
        carrier: null, trackingNumber: null, trackingUrl: null,
        items: remaining.map(li => ({ sku: li.lineItem?.sku || '', quantity: li.remainingQuantity })),
        flag: unfulfilledFlag(fo)
      });
    }

    // Fulfilled but not yet scanned: limited to the date range
    if (new Date(fo.createdAt).getTime() < sinceMs) continue;
    for (const f of fo.fulfillments.nodes) {
      if (DEAD_FULFILLMENT_STATUSES.has(f.status)) continue;
      if (f.inTransitAt || SCANNED_STATUSES.has(f.displayStatus)) continue;
      const tracking = f.trackingInfo.find(t => t.number) || null;
      // Label time = the CONFIRMED tracking event; updatedAt if Shopify has no event for it
      const labelEvent = f.events.nodes.find(e => e.status === 'CONFIRMED');
      rows.push({
        ...base,
        stage: tracking ? 'label_created' : 'awaiting_tracking',
        stageStartedAt: tracking ? (labelEvent?.happenedAt || f.updatedAt) : f.createdAt,
        styluxFulfilledAt: f.createdAt,
        carrier: tracking?.company || null,
        trackingNumber: tracking?.number || null,
        trackingUrl: tracking?.url || null,
        items: f.fulfillmentLineItems.nodes.map(li => ({ sku: li.lineItem?.sku || '', quantity: li.quantity })),
        flag: null
      });
    }
  }
  return rows;
}

module.exports = async (req, res) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const days = ALLOWED_DAYS.includes(parseInt(req.query.days)) ? parseInt(req.query.days) : 30;
    const since = new Date(Date.now() - days * 86400000);
    const startTime = Date.now();

    const shopify = new ShopifyClient();
    const fulfillmentOrders = await shopify.getLocationFulfillmentOrders(ShopifyClient.STYLUX_LOCATION_ID, since.toISOString());
    const rows = toRows(fulfillmentOrders, since.getTime());
    console.log(`Stylux: ${fulfillmentOrders.length} fulfillment orders → ${rows.length} unshipped rows (${days}d) in ${Date.now() - startTime}ms`);

    return res.status(200).json({ success: true, days, since: since.toISOString(), orders: rows });
  } catch (error) {
    console.error('Stylux orders error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};
