const db = require('../lib/db');

const ALLOWED_ORIGINS = [
  'https://sales-order-dashboard-pi.vercel.app',
  'https://sales-order-dashboard-bquqnyeu0-anthonystorwick-1458s-projects.vercel.app'
];

const PRE_SHIPMENT_STATUSES = new Set([
  'CONFIRMED', 'LABEL_PURCHASED', 'LABEL_PRINTED', 'LABEL_VOIDED', 'MARKED_AS_FULFILLED', 'SUBMITTED'
]);

// Shopify reports UPS Mail Innovations as carrier 'UPS'; its labels carry USPS-format 9-prefixed
// tracking numbers (regular UPS uses 1Z...). Split it out so it can be tracked on its own.
function displayCarrier(carrier, trackingNumber) {
  if (carrier === 'UPS' && trackingNumber && trackingNumber.startsWith('9')) return 'UPS MI';
  return carrier;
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
    const daysBack = req.query.days === '14' ? 14 : req.query.days === '30' ? 30 : 7;

    // One cutoff for both queries: shipments are windowed on order date, transit stats on delivery date
    const cutoff = new Date(Date.now() - daysBack * 86400000);

    // Filled every 15 min by sync-service/sync-tracking.js (source 'shopify_tracking')
    const [{ rows }, { rows: olderDeliveredRows }, { rows: stateRows }] = await Promise.all([
      db.query(`
        SELECT order_name, order_created_at, fulfilled_at, carrier, service_level, ship_to_state,
               tracking_number, tracking_url, shipment_status, in_transit_at, delivered_at
        FROM parcel_tracking
        WHERE order_created_at >= $1
      `, [cutoff]),
      // Delivered in the window but ordered before it, so not in the rows above. The carrier cards'
      // transit stats need these: an order-date window only holds packages young enough to have
      // arrived fast. The sync keeps ~35 days of orders, so a 30-day window can miss the rare
      // package ordered before that.
      db.query(`
        SELECT order_name, carrier, tracking_number, service_level, shipment_status,
               fulfilled_at, in_transit_at, delivered_at
        FROM parcel_tracking
        WHERE delivered_at >= $1 AND order_created_at < $1
      `, [cutoff]),
      db.query(`SELECT last_synced_through, last_run_status FROM sync_state WHERE source = 'shopify_tracking'`)
    ]);
    console.log(`USPS Tracker: ${rows.length} tracking rows + ${olderDeliveredRows.length} older-order deliveries for last ${daysBack} days`);

    // Compact tuples (epoch ms) to keep the response small: [order, carrier, service, status, fulfilled, scanned, delivered]
    const ms = d => (d ? d.getTime() : null);
    const olderDeliveries = olderDeliveredRows.map(r => [
      r.order_name, displayCarrier(r.carrier, r.tracking_number), r.service_level, r.shipment_status,
      ms(r.fulfilled_at), ms(r.in_transit_at), ms(r.delivered_at)
    ]);

    const results = rows.map(r => ({
      orderName: r.order_name,
      orderCreatedAt: r.order_created_at,
      fulfilledAt: r.fulfilled_at,
      inTransitAt: r.in_transit_at,
      deliveredAt: r.delivered_at,
      carrier: displayCarrier(r.carrier, r.tracking_number),
      trackingNumber: r.tracking_number || null,
      trackingUrl: r.tracking_url,
      shipmentStatus: r.shipment_status,
      serviceLevel: r.service_level,
      shipToState: r.ship_to_state,
      isPreShipment: PRE_SHIPMENT_STATUSES.has(r.shipment_status)
    }));

    // Pre-shipment first, then oldest fulfilled date first within each group
    results.sort((a, b) => {
      if (a.isPreShipment !== b.isPreShipment) return a.isPreShipment ? -1 : 1;
      return new Date(a.fulfilledAt) - new Date(b.fulfilledAt);
    });

    const byStatus = {};
    results.forEach(r => {
      byStatus[r.shipmentStatus] = (byStatus[r.shipmentStatus] || 0) + 1;
    });

    return res.status(200).json({
      success: true,
      shipments: results,
      deliveredSince: cutoff.toISOString(),
      olderDeliveries,
      summary: {
        total: results.length,
        preShipment: results.filter(r => r.isPreShipment).length,
        byStatus
      },
      dataAsOf: stateRows[0]?.last_synced_through || null,
      lastSyncStatus: stateRows[0]?.last_run_status || null
    });
  } catch (error) {
    console.error('USPS Tracker error:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};
