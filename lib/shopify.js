const fetch = require('node-fetch');
const { withRetry, httpRetryDecision } = require('./retry');

// Ember's only active Shopify location ("On Hand Inventory (SEKO Global)") — confirmed via a
// live `locations` query. Shared here so the fulfillment-location and inventory-availability
// checks stay in sync with a single source of truth.
const FULFILLMENT_LOCATION_ID = 'gid://shopify/Location/44073998';

// The CA store's only location — also named "On Hand Inventory (SEKO Global)", but a
// separate location from the US store's (confirmed via a live `locations` query on ember-ca).
const CA_FULFILLMENT_LOCATION_ID = 'gid://shopify/Location/67787489441';

// Stylux (personalization app) — a third-party fulfillment-service location, so a plain
// `locations` query hides it; found with includeLegacy: true (2026-12-16).
const STYLUX_LOCATION_ID = 'gid://shopify/Location/71175602361';

// Matches 'PO Box 12', 'P.O. Box 12', 'POB 12' and 'Post Office Box 12' in a ship-to street address
const PO_BOX_PATTERN = /\b(p\.?\s*o\.?\s*b(ox)?|post\s+office\s+box)\b\.?\s*#?\s*\d/i;

// Renew client-credentials tokens when they have less than this long left.
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

// Client-credentials tokens by store, module-level so warm serverless invocations reuse them.
const cachedTokens = new Map(); // storeUrl -> { accessToken, expiresAt }

class ShopifyClient {
  // No options = the US store, with its permanent SHOPIFY_ACCESS_TOKEN. Stores on a Dev
  // Dashboard app pass { storeUrl, clientId, clientSecret, locationId } instead and get a
  // 24h token through the client credentials grant (see ShopifyClient.forCA).
  constructor({ storeUrl, accessToken, clientId, clientSecret, locationId } = {}) {
    const useDefaults = !storeUrl;
    this.storeUrl = storeUrl || process.env.SHOPIFY_STORE_URL;
    this.accessToken = accessToken || (useDefaults ? process.env.SHOPIFY_ACCESS_TOKEN : null);
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.locationId = locationId || FULFILLMENT_LOCATION_ID;
    this.apiVersion = '2024-01';
  }

  static forCA() {
    return new ShopifyClient({
      storeUrl: process.env.SHOPIFY_CA_STORE_URL,
      clientId: process.env.SHOPIFY_CA_CLIENT_ID,
      clientSecret: process.env.SHOPIFY_CA_CLIENT_SECRET,
      locationId: CA_FULFILLMENT_LOCATION_ID
    });
  }

  async getAccessToken() {
    if (this.accessToken) return this.accessToken;

    const cached = cachedTokens.get(this.storeUrl);
    if (cached && cached.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
      return cached.accessToken;
    }

    const response = await fetch(`https://${this.storeUrl}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.clientId,
        client_secret: this.clientSecret
      })
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Shopify token error (${this.storeUrl}): ${response.status} ${body.slice(0, 200)}`);
    }

    const json = await response.json();
    cachedTokens.set(this.storeUrl, {
      accessToken: json.access_token,
      expiresAt: Date.now() + (json.expires_in || 86399) * 1000
    });
    return json.access_token;
  }

  // Open, unfulfilled orders created in the last `daysBack` days (Unshipped Orders tabs).
  // Cursor paging is inherently one-page-at-a-time, so the range is split into one-day
  // created_at slices fetched SLICE_CONCURRENCY at a time, each paged on its own. Page size
  // is 200: Shopify estimated this query at 952 for 150–240 rows (vs 857 at 100, 1047 at 250)
  // against a 1000 single-query limit (measured 2026-11-10), so if a cost-limit error ever
  // comes back we drop to 100 for the rest of the run. Actual cost is only ~116/page against a
  // 20,000-point bucket restoring 1,000/s, so the concurrency isn't close to throttling.
  async getOrders(daysBack = 7) {
    const SLICE_CONCURRENCY = 8;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const sinceDate = new Date();
    sinceDate.setDate(sinceDate.getDate() - daysBack);
    const sinceDateStr = sinceDate.toISOString();

    // [from, to) slices; the newest has no upper bound so orders created mid-fetch aren't lost
    const slices = [];
    for (let start = sinceDate.getTime(); start < Date.now(); start += DAY_MS) {
      const end = start + DAY_MS;
      slices.push({ from: new Date(start).toISOString(), to: end < Date.now() ? new Date(end).toISOString() : null });
    }

    let pageSize = 200;
    const startTime = Date.now();
    console.log(`Shopify: Fetching orders since ${sinceDateStr} (${slices.length} daily slices, ${SLICE_CONCURRENCY} at a time)...`);

    const fetchSlice = async ({ from, to }) => {
      const sliceOrders = [];
      let cursor = null;
      let hasNextPage = true;
      const createdFilter = `created_at:>='${from}'` + (to ? ` AND created_at:<'${to}'` : '');

      // Use GraphQL to get displayFulfillmentStatus which properly shows ON_HOLD
      while (hasNextPage) {
        const afterClause = cursor ? `, after: "${cursor}"` : '';
        const first = pageSize;
        const query = `
          {
            orders(first: ${first}, query: "${createdFilter} AND NOT fulfillment_status:fulfilled AND status:open"${afterClause}) {
              pageInfo {
                hasNextPage
                endCursor
              }
              edges {
                node {
                  id
                  name
                  email
                  createdAt
                  updatedAt
                  displayFulfillmentStatus
                  displayFinancialStatus
                  cancelledAt
                  cancelReason
                  totalPriceSet {
                    shopMoney {
                      amount
                      currencyCode
                    }
                  }
                  shippingAddress {
                    name
                    company
                    address1
                    address2
                    city
                    province
                    country
                    zip
                  }
                  billingAddress {
                    name
                    company
                    address1
                    address2
                    city
                    province
                    country
                    zip
                  }
                  lineItems(first: 50) {
                    edges {
                      node {
                        name
                        quantity
                        sku
                        vendor
                        variant {
                          id
                        }
                      }
                    }
                  }
                  fulfillmentOrders(first: 10) {
                    edges {
                      node {
                        assignedLocation {
                          name
                        }
                        lineItems(first: 50) {
                          edges {
                            node {
                              lineItem {
                                sku
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                  fulfillments {
                    createdAt
                    trackingInfo {
                      number
                      url
                      company
                    }
                  }
                }
              }
            }
          }
        `;

        const data = await withRetry(async () => {
          const response = await fetch(`https://${this.storeUrl}/admin/api/${this.apiVersion}/graphql.json`, {
            method: 'POST',
            headers: {
              'X-Shopify-Access-Token': await this.getAccessToken(),
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ query })
          });

          const retryDecision = httpRetryDecision(response);
          if (retryDecision) return retryDecision;

          if (!response.ok) {
            throw new Error(`Shopify GraphQL API error: ${response.status} ${response.statusText}`);
          }

          const json = await response.json();

          if (json.errors) {
            const throttled = json.errors.some(e => e.extensions?.code === 'THROTTLED');
            if (throttled) {
              const restoreRate = json.extensions?.cost?.throttleStatus?.restoreRate || 50;
              return { retry: true, delayMs: Math.ceil(1000 / restoreRate * 1000) };
            }
            console.error('Shopify GraphQL errors:', json.errors);
            throw new Error(`Shopify GraphQL error: ${json.errors[0].message}`);
          }

          return { retry: false, value: json };
        }).catch(error => {
          if (first > 100 && /max cost limit/i.test(error.message)) return null; // retried below at 100
          throw error;
        });

        if (!data) {
          console.warn(`Shopify: page size ${first} exceeded the query cost limit; falling back to 100`);
          pageSize = 100;
          continue; // same cursor, smaller page
        }

        sliceOrders.push(...data.data.orders.edges.map(edge => edge.node));

        hasNextPage = data.data.orders.pageInfo.hasNextPage;
        cursor = data.data.orders.pageInfo.endCursor;
      }

      return sliceOrders;
    };

    const allOrders = [];
    const seenIds = new Set();
    let nextSlice = 0;
    const worker = async () => {
      while (nextSlice < slices.length) {
        for (const order of await fetchSlice(slices[nextSlice++])) {
          if (seenIds.has(order.id)) continue; // slices don't overlap, but be safe
          seenIds.add(order.id);
          allOrders.push(order);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SLICE_CONCURRENCY, slices.length) }, worker));

    console.log(`Shopify: Total ${allOrders.length} orders in ${((Date.now() - startTime) / 1000).toFixed(1)}s`);

    return allOrders.map(order => {
      // Extract unique vendors from line items
      const lineItems = order.lineItems.edges.map(e => e.node);
      const vendors = [...new Set(
        lineItems
          .map(item => item.vendor)
          .filter(Boolean)
      )];

      // Extract tracking info from fulfillments
      const fulfillments = order.fulfillments || [];
      const trackingNumbers = fulfillments
        .flatMap(f => f.trackingInfo || [])
        .map(t => t.number)
        .filter(Boolean);
      const trackingUrls = fulfillments
        .flatMap(f => f.trackingInfo || [])
        .map(t => t.url)
        .filter(Boolean);
      const carriers = [...new Set(
        fulfillments
          .flatMap(f => f.trackingInfo || [])
          .map(t => t.company)
          .filter(Boolean)
      )];

      const latestFulfillment = fulfillments.length > 0
        ? fulfillments[fulfillments.length - 1]
        : null;

      // Check fulfillment status using displayFulfillmentStatus from GraphQL
      // Possible values: UNFULFILLED, PARTIALLY_FULFILLED, FULFILLED, RESTOCKED, PENDING_FULFILLMENT, OPEN, IN_PROGRESS, ON_HOLD, SCHEDULED
      const fulfillmentStatus = order.displayFulfillmentStatus;
      const isFulfilled = fulfillmentStatus === 'FULFILLED';
      const isOnHold = fulfillmentStatus === 'ON_HOLD';
      const isCanceled = order.cancelledAt !== null;

      // Check for long address fields (>40 characters) in shipping or billing address
      const shippingAddress = order.shippingAddress || {};
      const billingAddress = order.billingAddress || {};
      const addressFields = [
        shippingAddress.name, shippingAddress.company,
        shippingAddress.address1, shippingAddress.address2,
        shippingAddress.city, shippingAddress.province, shippingAddress.country,
        billingAddress.name, billingAddress.company,
        billingAddress.address1, billingAddress.address2,
        billingAddress.city, billingAddress.province, billingAddress.country
      ].filter(Boolean);
      const hasLongAddress = addressFields.some(field => field.length > 40);
      const longAddressFields = addressFields.filter(field => field.length > 40);

      // Build SKU → location map from fulfillment orders
      const skuLocationMap = {};
      (order.fulfillmentOrders?.edges || []).forEach(foEdge => {
        const fo = foEdge.node;
        const locationName = fo.assignedLocation?.name || '';
        (fo.lineItems?.edges || []).forEach(liEdge => {
          const sku = liEdge.node.lineItem?.sku || '';
          if (sku) {
            skuLocationMap[sku] = locationName;
          }
        });
      });

      // Extract order number from name (e.g., "#123456" -> 123456)
      const orderNumber = parseInt(order.name.replace('#', '')) || 0;

      // Use shipping address name as customer name (avoids needing read_customers permission)
      const customerName = shippingAddress.name || order.email || 'Guest';

      return {
        id: order.id,
        orderNumber: orderNumber,
        name: order.name,
        email: order.email,
        customerName: customerName,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        totalPrice: order.totalPriceSet?.shopMoney?.amount || '0',
        currency: order.totalPriceSet?.shopMoney?.currencyCode || 'USD',
        financialStatus: order.displayFinancialStatus,
        fulfillmentStatus: fulfillmentStatus,
        vendors: vendors,
        // Status flags
        isFulfilled: isFulfilled,
        isOnHold: isOnHold,
        isCanceled: isCanceled,
        hasLongAddress: hasLongAddress,
        longAddressFields: longAddressFields,
        // Tracking info from Shopify
        trackingNumbers: trackingNumbers,
        trackingNumber: trackingNumbers[0] || null,
        trackingUrls: trackingUrls,
        carriers: carriers,
        carrier: carriers[0] || null,
        fulfilledAt: latestFulfillment?.createdAt || null,
        lineItems: lineItems.map(item => ({
          name: item.name,
          quantity: item.quantity,
          sku: item.sku,
          vendor: item.vendor || null,
          location: skuLocationMap[item.sku] || null,
          variantId: item.variant?.id || null
        }))
      };
    });
  }

  // Every order created since createdSince and updated since updatedSince, flattened to one row
  // per tracking number at our fulfillment location. Feeds the parcel_tracking table
  // (sync-service/sync-tracking.js). A carrier scan bumps the order's updatedAt (confirmed live),
  // so an updatedSince watermark catches status changes. Canceled and unfulfilled orders are
  // still returned in orderNames (with no rows) so the sync can clear any rows they left behind.
  async getTrackingFulfillments({ createdSince, updatedSince }) {
    const searchQuery = `created_at:>='${createdSince.toISOString()}' AND updated_at:>='${updatedSince.toISOString()}'`;

    let allOrders = [];
    let cursor = null;
    let hasNextPage = true;

    while (hasNextPage) {
      const afterClause = cursor ? `, after: "${cursor}"` : '';
      const query = `
        {
          orders(first: 250, query: "${searchQuery}"${afterClause}) {
            pageInfo { hasNextPage endCursor }
            edges {
              node {
                name
                createdAt
                updatedAt
                cancelledAt
                shippingAddress { address1 address2 city provinceCode zip countryCodeV2 company }
                shippingLines(first: 1) {
                  edges {
                    node {
                      title
                    }
                  }
                }
                fulfillments {
                  displayStatus
                  createdAt
                  inTransitAt
                  deliveredAt
                  location { id }
                  trackingInfo {
                    company
                    number
                    url
                  }
                  fulfillmentLineItems(first: 50) {
                    edges { node { quantity } }
                  }
                  events(first: 1, sortKey: HAPPENED_AT, reverse: true) {
                    edges { node { status happenedAt message city province } }
                  }
                }
              }
            }
          }
        }
      `;

      const response = await fetch(`https://${this.storeUrl}/admin/api/${this.apiVersion}/graphql.json`, {
        method: 'POST',
        headers: { 'X-Shopify-Access-Token': await this.getAccessToken(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ query })
      });

      if (!response.ok) throw new Error(`Shopify API error: ${response.status}`);
      const data = await response.json();
      if (data.errors) throw new Error(data.errors[0].message);

      allOrders = allOrders.concat(data.data.orders.edges.map(e => e.node));
      hasNextPage = data.data.orders.pageInfo.hasNextPage;
      cursor = data.data.orders.pageInfo.endCursor;
    }

    const rows = [];
    for (const order of allOrders) {
      if (order.cancelledAt) continue;
      const serviceLevel = order.shippingLines?.edges?.[0]?.node?.title || null;
      const addr = order.shippingAddress || {};
      const street = [addr.address1, addr.address2].filter(Boolean).join(' ');
      const seen = new Set();

      for (const fulfillment of (order.fulfillments || [])) {
        if (fulfillment.location?.id !== this.locationId) continue;
        // Pieces are per fulfillment; no live fulfillment had more than one tracking number
        const pieces = (fulfillment.fulfillmentLineItems?.edges || []).reduce((sum, e) => sum + (e.node.quantity || 0), 0);
        const lastEvent = fulfillment.events?.edges?.[0]?.node || {};

        for (const tracking of (fulfillment.trackingInfo || [])) {
          const trackingNumber = tracking.number || '';
          if (seen.has(trackingNumber)) continue; // (order, tracking #) is the table's key
          seen.add(trackingNumber);

          const carrier = tracking.company || null;
          const isAmazon = carrier && /amazon/i.test(carrier);
          const shipmentStatus = (!fulfillment.displayStatus || (isAmazon && fulfillment.displayStatus === 'FULFILLED'))
            ? 'NOT_AVAILABLE'
            : fulfillment.displayStatus;
          rows.push({
            orderName: order.name,
            trackingNumber,
            orderCreatedAt: order.createdAt,
            orderUpdatedAt: order.updatedAt,
            fulfilledAt: fulfillment.createdAt,
            carrier,
            serviceLevel,
            trackingUrl: tracking.url || null,
            shipmentStatus,
            pieces,
            inTransitAt: fulfillment.inTransitAt || null,
            deliveredAt: fulfillment.deliveredAt || null,
            lastEventStatus: lastEvent.status || null,
            lastEventAt: lastEvent.happenedAt || null,
            lastEventCity: lastEvent.city || null,
            lastEventProvince: lastEvent.province || null,
            lastEventMessage: lastEvent.message || null,
            shipToState: addr.provinceCode || null,
            shipToCity: addr.city || null,
            shipToZip: addr.zip || null,
            shipToCountry: addr.countryCodeV2 || null,
            isPoBox: PO_BOX_PATTERN.test(street),
            isBusiness: !!(addr.company && addr.company.trim())
          });
        }
      }
    }

    return { orderNames: allOrders.map(o => o.name), rows };
  }

  async getFulfilledOrders(daysBack = 7, options = {}) {
    const sinceDate = new Date();
    sinceDate.setDate(sinceDate.getDate() - daysBack);
    const sinceDateStr = sinceDate.toISOString();
    const sourceNameFilter = options.sourceName ? ` AND source_name:${options.sourceName}` : '';

    let allOrders = [];
    let cursor = null;
    let hasNextPage = true;

    console.log(`Shopify: Fetching fulfilled/partial orders since ${sinceDateStr}${options.sourceName ? ` (source_name:${options.sourceName})` : ''}...`);

    while (hasNextPage) {
      const afterClause = cursor ? `, after: "${cursor}"` : '';
      const query = `
        {
          orders(first: 250, query: "created_at:>='${sinceDateStr}' AND NOT fulfillment_status:unshipped AND NOT status:cancelled${sourceNameFilter}"${afterClause}) {
            pageInfo {
              hasNextPage
              endCursor
            }
            edges {
              node {
                name
                createdAt
                displayFulfillmentStatus
                shippingLines(first: 5) {
                  edges {
                    node {
                      title
                    }
                  }
                }
                fulfillmentOrders(first: 10) {
                  edges {
                    node {
                      assignedLocation {
                        name
                      }
                    }
                  }
                }
              }
            }
          }
        }
      `;

      const response = await fetch(`https://${this.storeUrl}/admin/api/${this.apiVersion}/graphql.json`, {
        method: 'POST',
        headers: {
          'X-Shopify-Access-Token': await this.getAccessToken(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ query })
      });

      if (!response.ok) {
        throw new Error(`Shopify GraphQL API error: ${response.status} ${response.statusText}`);
      }

      const data = await response.json();

      if (data.errors) {
        console.error('Shopify GraphQL errors:', data.errors);
        throw new Error(`Shopify GraphQL error: ${data.errors[0].message}`);
      }

      const orders = data.data.orders.edges.map(edge => edge.node);
      allOrders = allOrders.concat(orders);

      hasNextPage = data.data.orders.pageInfo.hasNextPage;
      cursor = data.data.orders.pageInfo.endCursor;

      console.log(`Shopify (fulfilled): Fetched ${allOrders.length} orders so far...`);
    }

    console.log(`Shopify (fulfilled): Total ${allOrders.length} raw orders`);

    // Filter for FULFILLED/PARTIALLY_FULFILLED shipping from SEKO Global
    const filtered = allOrders
      .filter(order => {
        const status = order.displayFulfillmentStatus;
        return status === 'FULFILLED' || status === 'PARTIALLY_FULFILLED';
      })
      .filter(order => {
        return (order.fulfillmentOrders?.edges || []).some(foEdge => {
          const locationName = foEdge.node.assignedLocation?.name || '';
          return locationName === 'On Hand Inventory (SEKO Global)';
        });
      })
      .map(order => ({
        name: order.name,
        createdAt: order.createdAt,
        serviceLevel: order.shippingLines?.edges?.[0]?.node?.title || null
      }));

    console.log(`Shopify (fulfilled): ${filtered.length} orders from SEKO Global`);
    return filtered;
  }

  // Bulk enrichment source for the backfill: Shopify orders placed in an explicit
  // [sinceISO, untilISO) window. UNIS is what decides "this shipped" — this just supplies
  // createdAt/serviceLevel/sourceName for whatever po_no UNIS already told us about. Filtered
  // to non-unshipped/non-cancelled orders (same filter the live routes already use) since
  // anything UNIS confirms shipped will already be in that state on the Shopify side — this
  // cuts pull volume dramatically (unfiltered pulls ~5-10x more orders than are ever usable).
  async getFulfilledOrdersInRange(sinceISO, untilISO) {
    let allOrders = [];
    let cursor = null;
    let hasNextPage = true;

    console.log(`Shopify: Fetching orders from ${sinceISO} to ${untilISO}...`);

    while (hasNextPage) {
      const afterClause = cursor ? `, after: "${cursor}"` : '';
      const query = `
        {
          orders(first: 250, query: "created_at:>='${sinceISO}' AND created_at:<'${untilISO}' AND NOT fulfillment_status:unshipped AND NOT status:cancelled"${afterClause}) {
            pageInfo {
              hasNextPage
              endCursor
            }
            edges {
              node {
                name
                createdAt
                sourceName
                shippingLines(first: 5) {
                  edges {
                    node {
                      title
                    }
                  }
                }
                totalShippingPriceSet {
                  shopMoney {
                    amount
                  }
                }
              }
            }
          }
        }
      `;

      const data = await withRetry(async () => {
        const response = await fetch(`https://${this.storeUrl}/admin/api/${this.apiVersion}/graphql.json`, {
          method: 'POST',
          headers: {
            'X-Shopify-Access-Token': await this.getAccessToken(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ query })
        });

        const retryDecision = httpRetryDecision(response);
        if (retryDecision) return retryDecision;

        if (!response.ok) {
          throw new Error(`Shopify GraphQL API error: ${response.status} ${response.statusText}`);
        }

        const json = await response.json();

        if (json.errors) {
          const throttled = json.errors.some(e => e.extensions?.code === 'THROTTLED');
          if (throttled) {
            const restoreRate = json.extensions?.cost?.throttleStatus?.restoreRate || 50;
            return { retry: true, delayMs: Math.ceil(1000 / restoreRate * 1000) };
          }
          throw new Error(`Shopify GraphQL error: ${json.errors[0].message}`);
        }

        return { retry: false, value: json };
      });

      const orders = data.data.orders.edges.map(edge => edge.node);
      allOrders = allOrders.concat(orders);

      hasNextPage = data.data.orders.pageInfo.hasNextPage;
      cursor = data.data.orders.pageInfo.endCursor;
    }

    console.log(`Shopify: ${allOrders.length} orders from ${sinceISO} to ${untilISO}`);

    return allOrders.map(order => ({
      name: order.name,
      createdAt: order.createdAt,
      serviceLevel: order.shippingLines?.edges?.[0]?.node?.title || null,
      sourceName: order.sourceName || null,
      freightPaid: order.totalShippingPriceSet?.shopMoney?.amount != null
        ? Number(order.totalShippingPriceSet.shopMoney.amount)
        : null
    }));
  }

  // Targeted enrichment for the ongoing sync: look up a small, specific batch of order
  // names directly rather than guessing a date window (the recurring sync only just
  // discovered these po_nos from a fresh UNIS shipment, so a name-based lookup sidesteps
  // any assumption about how far back the order might have been placed).
  async getOrdersByNames(names) {
    if (!names || names.length === 0) return [];

    const CHUNK_SIZE = 50;
    const results = [];

    for (let i = 0; i < names.length; i += CHUNK_SIZE) {
      const chunk = names.slice(i, i + CHUNK_SIZE);
      const nameQuery = chunk.map(n => `name:${n}`).join(' OR ');

      const query = `
        {
          orders(first: ${chunk.length}, query: "${nameQuery}") {
            edges {
              node {
                name
                createdAt
                sourceName
                shippingLines(first: 5) {
                  edges {
                    node {
                      title
                    }
                  }
                }
                totalShippingPriceSet {
                  shopMoney {
                    amount
                  }
                }
              }
            }
          }
        }
      `;

      const data = await withRetry(async () => {
        const response = await fetch(`https://${this.storeUrl}/admin/api/${this.apiVersion}/graphql.json`, {
          method: 'POST',
          headers: {
            'X-Shopify-Access-Token': await this.getAccessToken(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ query })
        });

        const retryDecision = httpRetryDecision(response);
        if (retryDecision) return retryDecision;

        if (!response.ok) {
          throw new Error(`Shopify GraphQL API error: ${response.status} ${response.statusText}`);
        }

        const json = await response.json();

        if (json.errors) {
          const throttled = json.errors.some(e => e.extensions?.code === 'THROTTLED');
          if (throttled) {
            const restoreRate = json.extensions?.cost?.throttleStatus?.restoreRate || 50;
            return { retry: true, delayMs: Math.ceil(1000 / restoreRate * 1000) };
          }
          throw new Error(`Shopify GraphQL error: ${json.errors[0].message}`);
        }

        return { retry: false, value: json };
      });

      const orders = data.data.orders.edges.map(edge => edge.node);
      results.push(...orders.map(order => ({
        name: order.name,
        createdAt: order.createdAt,
        serviceLevel: order.shippingLines?.edges?.[0]?.node?.title || null,
        sourceName: order.sourceName || null,
        freightPaid: order.totalShippingPriceSet?.shopMoney?.amount != null
          ? Number(order.totalShippingPriceSet.shopMoney.amount)
          : null
      })));
    }

    return results;
  }

  // Batch inventory lookup for the Unshipped Orders tab's "OOS" possible-cause check.
  // Keyed by exact ProductVariant id (via Shopify's `nodes` root field), not SKU — some SKUs
  // in this store resolve to multiple distinct variants (confirmed live, e.g. legacy/duplicate
  // product listings), so a SKU-based search query would be ambiguous about which variant's
  // stock to report. `nodes(ids: [...])` fetches each variant unambiguously in one batch call.
  async getAvailableInventoryForVariantIds(variantIds) {
    const uniqueIds = [...new Set((variantIds || []).filter(Boolean))];
    if (uniqueIds.length === 0) return new Map();

    const CHUNK_SIZE = 100;
    const result = new Map();

    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);

      const query = `
        {
          nodes(ids: ${JSON.stringify(chunk)}) {
            ... on ProductVariant {
              id
              inventoryItem {
                inventoryLevel(locationId: "${this.locationId}") {
                  quantities(names: ["available"]) {
                    name
                    quantity
                  }
                }
              }
            }
          }
        }
      `;

      const data = await withRetry(async () => {
        const response = await fetch(`https://${this.storeUrl}/admin/api/${this.apiVersion}/graphql.json`, {
          method: 'POST',
          headers: {
            'X-Shopify-Access-Token': await this.getAccessToken(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ query })
        });

        const retryDecision = httpRetryDecision(response);
        if (retryDecision) return retryDecision;

        if (!response.ok) {
          throw new Error(`Shopify GraphQL API error: ${response.status} ${response.statusText}`);
        }

        const json = await response.json();

        if (json.errors) {
          const throttled = json.errors.some(e => e.extensions?.code === 'THROTTLED');
          if (throttled) {
            const restoreRate = json.extensions?.cost?.throttleStatus?.restoreRate || 50;
            return { retry: true, delayMs: Math.ceil(1000 / restoreRate * 1000) };
          }
          throw new Error(`Shopify GraphQL error: ${json.errors[0].message}`);
        }

        return { retry: false, value: json };
      });

      for (const node of data.data.nodes) {
        if (!node) continue; // deleted/inaccessible variant
        const available = node.inventoryItem?.inventoryLevel?.quantities?.find(q => q.name === 'available')?.quantity;
        // No InventoryLevel row for this location (e.g. item not stocked/tracked there) —
        // leave it unset rather than assuming 0, so it's not misreported as OOS.
        if (available !== undefined) result.set(node.id, available);
      }
    }

    return result;
  }

  async getOrdersByDateRange(daysBack = 30) {
    const sinceDate = new Date();
    sinceDate.setDate(sinceDate.getDate() - daysBack);
    const sinceDateStr = sinceDate.toISOString();

    let allOrders = [];
    let cursor = null;
    let hasNextPage = true;

    console.log(`Shopify: Fetching ALL orders (including fulfilled) since ${sinceDateStr}...`);

    while (hasNextPage) {
      const afterClause = cursor ? `, after: "${cursor}"` : '';
      const query = `
        {
          orders(first: 250, query: "created_at:>='${sinceDateStr}' AND NOT status:cancelled"${afterClause}) {
            pageInfo {
              hasNextPage
              endCursor
            }
            edges {
              node {
                id
                name
                createdAt
                lineItems(first: 50) {
                  edges {
                    node {
                      quantity
                      sku
                    }
                  }
                }
              }
            }
          }
        }
      `;

      const response = await fetch(`https://${this.storeUrl}/admin/api/${this.apiVersion}/graphql.json`, {
        method: 'POST',
        headers: {
          'X-Shopify-Access-Token': await this.getAccessToken(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ query })
      });

      if (!response.ok) {
        throw new Error(`Shopify GraphQL API error: ${response.status} ${response.statusText}`);
      }

      const data = await response.json();

      if (data.errors) {
        console.error('Shopify GraphQL errors:', data.errors);
        throw new Error(`Shopify GraphQL error: ${data.errors[0].message}`);
      }

      const orders = data.data.orders.edges.map(edge => edge.node);
      allOrders = allOrders.concat(orders);

      hasNextPage = data.data.orders.pageInfo.hasNextPage;
      cursor = data.data.orders.pageInfo.endCursor;

      console.log(`Shopify (all orders): Fetched ${allOrders.length} orders so far...`);
    }

    console.log(`Shopify (all orders): Total ${allOrders.length} orders`);

    // Flatten into {sku, quantity, orderDate} for aggregation
    const lineItems = [];
    allOrders.forEach(order => {
      const orderDate = new Date(order.createdAt);
      (order.lineItems?.edges || []).forEach(edge => {
        const item = edge.node;
        if (item.sku) {
          lineItems.push({
            sku: item.sku,
            quantity: item.quantity,
            orderDate: orderDate
          });
        }
      });
    });

    return lineItems;
  }

  getNextPageUrl(linkHeader) {
    if (!linkHeader) return null;

    // Parse Link header: <url>; rel="next", <url>; rel="previous"
    const links = linkHeader.split(',');
    for (const link of links) {
      const match = link.match(/<([^>]+)>;\s*rel="next"/);
      if (match) {
        return match[1];
      }
    }
    return null;
  }

  async getOrder(orderId) {
    const url = `https://${this.storeUrl}/admin/api/${this.apiVersion}/orders/${orderId}.json`;

    const response = await fetch(url, {
      headers: {
        'X-Shopify-Access-Token': await this.getAccessToken(),
        'Content-Type': 'application/json'
      }
    });

    if (!response.ok) {
      throw new Error(`Shopify API error: ${response.status}`);
    }

    const data = await response.json();
    return data.order;
  }

  // One GraphQL call with the same retry/throttle handling as getOrders
  async graphqlWithRetry(query) {
    return withRetry(async () => {
      const response = await fetch(`https://${this.storeUrl}/admin/api/${this.apiVersion}/graphql.json`, {
        method: 'POST',
        headers: { 'X-Shopify-Access-Token': await this.getAccessToken(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ query })
      });
      const retryDecision = httpRetryDecision(response);
      if (retryDecision) return retryDecision;
      if (!response.ok) throw new Error(`Shopify GraphQL API error: ${response.status} ${response.statusText}`);
      const json = await response.json();
      if (json.errors) {
        if (json.errors.some(e => e.extensions?.code === 'THROTTLED')) {
          const restoreRate = json.extensions?.cost?.throttleStatus?.restoreRate || 50;
          return { retry: true, delayMs: Math.ceil(1000 / restoreRate * 1000) };
        }
        throw new Error(`Shopify GraphQL error: ${json.errors[0].message}`);
      }
      return { retry: false, value: json.data };
    });
  }

  // Fulfillment orders assigned to a location: every one (open or closed) created since sinceISO,
  // plus every still-open one regardless of age. Fetched in parallel created_at slices, since a
  // single cursor walk over ~1.5K Stylux fulfillment orders took ~20s.
  async getLocationFulfillmentOrders(locationId, sinceISO) {
    const SLICE_DAYS = 3;
    const SLICE_CONCURRENCY = 6;
    const locationNum = locationId.split('/').pop();
    const FIELDS = `
      id status requestStatus createdAt
      order {
        id name createdAt cancelledAt
        totalPriceSet { shopMoney { amount currencyCode } }
        shippingAddress { name provinceCode }
      }
      lineItems(first: 20) { nodes { remainingQuantity totalQuantity lineItem { sku } } }
      fulfillments(first: 5) {
        nodes {
          createdAt updatedAt status displayStatus inTransitAt
          trackingInfo { company number url }
          fulfillmentLineItems(first: 20) { nodes { quantity lineItem { sku } } }
          events(first: 5, sortKey: HAPPENED_AT) { nodes { status happenedAt } }
        }
      }`;

    const fetchAll = async (queryFilter, includeClosed) => {
      const nodes = [];
      let cursor = null, hasNextPage = true;
      while (hasNextPage) {
        const after = cursor ? `, after: "${cursor}"` : '';
        const data = await this.graphqlWithRetry(`{
          fulfillmentOrders(first: 250${after}, includeClosed: ${includeClosed}, query: "assigned_location_id:${locationNum}${queryFilter}") {
            pageInfo { hasNextPage endCursor }
            nodes { ${FIELDS} }
          }
        }`);
        nodes.push(...data.fulfillmentOrders.nodes);
        hasNextPage = data.fulfillmentOrders.pageInfo.hasNextPage;
        cursor = data.fulfillmentOrders.pageInfo.endCursor;
      }
      return nodes;
    };

    // [from, to) slices; the newest has no upper bound so ones created mid-fetch aren't lost
    const tasks = [];
    const since = new Date(sinceISO).getTime();
    const sliceMs = SLICE_DAYS * 24 * 60 * 60 * 1000;
    for (let start = since; start < Date.now(); start += sliceMs) {
      const end = start + sliceMs;
      const to = end < Date.now() ? ` AND created_at:<'${new Date(end).toISOString()}'` : '';
      tasks.push(() => fetchAll(` AND created_at:>='${new Date(start).toISOString()}'${to}`, true));
    }
    tasks.push(() => fetchAll('', false)); // open ones of any age

    const results = [];
    let next = 0;
    const worker = async () => { while (next < tasks.length) results.push(...await tasks[next++]()); };
    await Promise.all(Array.from({ length: Math.min(SLICE_CONCURRENCY, tasks.length) }, worker));

    const byId = new Map();
    results.forEach(fo => byId.set(fo.id, fo));
    return [...byId.values()];
  }
}

ShopifyClient.STYLUX_LOCATION_ID = STYLUX_LOCATION_ID;
module.exports = ShopifyClient;
