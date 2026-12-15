// USPS Tracker tab

let uspsTrackerData = null;
let uspsTrackerDays = 7;
let uspsCarrierFilter = new Set();
let uspsStatusFilter = new Set();
let uspsSearchQuery = '';
let uspsSortOption = 'time-desc';
let uspsServiceFilter = new Set();
let uspsPage = 1;
let uspsDeliveries = []; // delivered in the date range (by delivery date), for the carrier cards' transit stats

const PRE_SHIPMENT_STATUSES = new Set([
  'CONFIRMED', 'LABEL_PURCHASED', 'LABEL_PRINTED', 'LABEL_VOIDED', 'MARKED_AS_FULFILLED', 'SUBMITTED'
]);

function formatShipmentStatus(status) {
  const labels = {
    CONFIRMED: 'Pre-Shipment',
    LABEL_PURCHASED: 'Label Created',
    LABEL_PRINTED: 'Label Created',
    LABEL_VOIDED: 'Label Voided',
    MARKED_AS_FULFILLED: 'Label Created',
    SUBMITTED: 'Submitted',
    IN_TRANSIT: 'In Transit',
    DELAYED: 'Delayed',
    OUT_FOR_DELIVERY: 'Out for Delivery',
    ATTEMPTED_DELIVERY: 'Attempted Delivery',
    DELIVERED: 'Delivered',
    FAILURE: 'Failure',
    NOT_DELIVERED: 'Not Delivered',
    PICKED_UP: 'Picked Up',
    READY_FOR_PICKUP: 'Ready for Pickup',
    FULFILLED: 'Fulfilled',
    NOT_AVAILABLE: 'Not Available'
  };
  return labels[status] || status;
}

function shipmentStatusClass(status) {
  if (PRE_SHIPMENT_STATUSES.has(status)) return 'missing_tracking';
  if (['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'PICKED_UP', 'SUBMITTED'].includes(status)) return 'warning';
  if (status === 'DELIVERED') return 'complete';
  if (['FAILURE', 'NOT_DELIVERED', 'ATTEMPTED_DELIVERY', 'DELAYED'].includes(status)) return 'stuck';
  return 'ok';
}

const DAY_MS = 86400000;

// Transit times in days for a delivered shipment. fulDays is null when the Shopify fulfillment was
// created after the carrier's first scan (or after delivery): a batch of fulfillments created on
// 12/4 and 12/7/2026 for packages already moving, whose fulfilledAt is not the real label time.
function getTransitDays(s) {
  if (!s.deliveredAt) return { fulDays: null, scanDays: null, fulUnreliable: false };
  const delivered = new Date(s.deliveredAt).getTime();
  const fulfilled = s.fulfilledAt ? new Date(s.fulfilledAt).getTime() : null;
  const scanned = s.inTransitAt ? new Date(s.inTransitAt).getTime() : null;
  const fulUnreliable = fulfilled !== null && (delivered < fulfilled || (scanned !== null && scanned < fulfilled));
  return {
    fulDays: fulfilled !== null && !fulUnreliable ? (delivered - fulfilled) / DAY_MS : null,
    scanDays: scanned !== null && delivered >= scanned ? (delivered - scanned) / DAY_MS : null,
    fulUnreliable
  };
}

function formatDays(days) {
  return days === null ? '—' : `${days.toFixed(1)}d`;
}

function average(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

// Linear-interpolated percentile (q from 0 to 1), the same method as Postgres percentile_cont
function percentile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// Carrier name (after the API's UPS MI relabel) → card id suffix in index.html
const USPS_CARRIER_CARDS = { 'UPS': 'ups', 'UPS MI': 'upsmi', 'USPS': 'usps', 'FedEx': 'fedex', 'Amazon Logistics': 'amazon' };

// Count and Pre-Ship come from the shipments (order-date window). Transit stats come from the
// deliveries (delivery-date window): every package delivered in the range, measured over its full trip.
// An order-date window can't show slow deliveries, since only young, fast packages have arrived.
function getUSPSCarrierStats(shipments, deliveries) {
  const ful = [], scan = [];
  deliveries.forEach(s => {
    const t = getTransitDays(s);
    if (t.fulDays !== null) ful.push(t.fulDays);
    if (t.scanDays !== null) scan.push(t.scanDays);
  });
  return {
    count: shipments.length,
    pre: shipments.filter(s => s.isPreShipment).length,
    fulAvg: average(ful), scanAvg: average(scan),
    p90: percentile(ful, 0.9), p95: percentile(ful, 0.95)
  };
}

// Carrier cards follow the current filters, so e.g. a service-level filter compares carriers on it
function renderUSPSCarrierCards(shipments, deliveries) {
  const byCarrier = {}, delivByCarrier = {};
  shipments.forEach(s => { (byCarrier[s.carrier] = byCarrier[s.carrier] || []).push(s); });
  deliveries.forEach(s => { (delivByCarrier[s.carrier] = delivByCarrier[s.carrier] || []).push(s); });
  const total = shipments.length;
  Object.entries(USPS_CARRIER_CARDS).forEach(([carrier, key]) => {
    const st = getUSPSCarrierStats(byCarrier[carrier] || [], delivByCarrier[carrier] || []);
    const pct = total > 0 ? ` (${((st.count / total) * 100).toFixed(1)}%)` : '';
    document.getElementById(`usps-carrier-${key}`).textContent = st.count + pct;
    document.getElementById(`usps-carrier-${key}-pre`).textContent = st.pre;
    document.getElementById(`usps-carrier-${key}-ful-avg`).textContent = formatDays(st.fulAvg);
    document.getElementById(`usps-carrier-${key}-scan-avg`).textContent = formatDays(st.scanAvg);
    document.getElementById(`usps-carrier-${key}-p90`).textContent = formatDays(st.p90);
    document.getElementById(`usps-carrier-${key}-p95`).textContent = formatDays(st.p95);
  });
}

function resetUSPSCarrierCards() {
  Object.values(USPS_CARRIER_CARDS).forEach(key => {
    ['', '-pre', '-ful-avg', '-scan-avg', '-p90', '-p95'].forEach(suffix => {
      document.getElementById(`usps-carrier-${key}${suffix}`).textContent = '-';
    });
  });
}

// Sort by fulfilled → delivered; shipments without a value always go last
function compareDeliverDays(a, b, desc) {
  const da = getTransitDays(a).fulDays, db = getTransitDays(b).fulDays;
  if (da === null && db === null) return 0;
  if (da === null) return 1;
  if (db === null) return -1;
  return desc ? db - da : da - db;
}

function passesUSPSFilters(s) {
  if (uspsCarrierFilter.size > 0 && !uspsCarrierFilter.has(s.carrier)) return false;
  if (uspsStatusFilter.size > 0) {
    const passes = (uspsStatusFilter.has('pre-shipment') && s.isPreShipment) || uspsStatusFilter.has(s.shipmentStatus);
    if (!passes) return false;
  }
  if (uspsSearchQuery && !s.orderName.toLowerCase().includes(uspsSearchQuery.toLowerCase())) return false;
  if (uspsServiceFilter.size > 0 && !uspsServiceFilter.has(s.serviceLevel)) return false;
  return true;
}

// Delivered since the API's cutoff: the loaded shipments that qualify, plus the API's compact
// olderDeliveries (delivered in range but ordered before it)
function buildUSPSDeliveries(data) {
  const since = new Date(data.deliveredSince).getTime();
  const fromShipments = data.shipments.filter(s => s.deliveredAt && new Date(s.deliveredAt).getTime() >= since);
  const older = (data.olderDeliveries || []).map(([orderName, carrier, serviceLevel, shipmentStatus, fulfilledAt, inTransitAt, deliveredAt]) => ({
    orderName, carrier, serviceLevel, shipmentStatus, fulfilledAt, inTransitAt, deliveredAt, isPreShipment: false
  }));
  return fromShipments.concat(older);
}

function getFilteredUSPSShipments() {
  if (!uspsTrackerData) return [];
  const filtered = uspsTrackerData.shipments.filter(passesUSPSFilters);

  filtered.sort((a, b) => {
    switch (uspsSortOption) {
      case 'time-desc': return new Date(a.fulfilledAt) - new Date(b.fulfilledAt);
      case 'time-asc':  return new Date(b.fulfilledAt) - new Date(a.fulfilledAt);
      case 'deliver-desc': return compareDeliverDays(a, b, true);
      case 'deliver-asc':  return compareDeliverDays(a, b, false);
      case 'fulfilled-asc': return new Date(a.fulfilledAt) - new Date(b.fulfilledAt);
      case 'fulfilled-desc': return new Date(b.fulfilledAt) - new Date(a.fulfilledAt);
      case 'order-asc':  return a.orderName.localeCompare(b.orderName);
      case 'order-desc': return b.orderName.localeCompare(a.orderName);
      default: return 0;
    }
  });

  return filtered;
}

function loadUSPSTracker() {
  const startTime = Date.now();
  const tbody = document.getElementById('usps-tracker-list');
  tbody.innerHTML = '<tr><td colspan="10" class="loading"><div class="loading-spinner"></div><p>Loading shipments...</p></td></tr>';
  renderPaginationControls('usps-pagination', 1, 1, () => {});
  document.getElementById('usps-tracker-summary-total').textContent = '-';
  document.getElementById('usps-tracker-summary-pre').textContent = '-';
  resetUSPSCarrierCards();
  fetch(`${API_BASE}/usps-tracker?days=${uspsTrackerDays}`)
    .then(r => r.json())
    .then(data => {
      if (!data.success) throw new Error(data.error || 'Unknown error');
      uspsTrackerData = data;
      uspsDeliveries = buildUSPSDeliveries(data);
      renderUSPSTracker();
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      // Rows come from a 15-minute Shopify sync, so show how fresh the data itself is
      const asOf = data.dataAsOf ? new Date(data.dataAsOf).toLocaleString() : 'never';
      const syncNote = data.lastSyncStatus === 'error' ? ' — last sync failed' : '';
      tabLastUpdated['#/usps-tracker'] = `Last updated: ${new Date().toLocaleTimeString()} (${elapsed}s) · Shopify data as of ${asOf}${syncNote}`;
      showTabLastUpdated();
    })
    .catch(err => {
      renderPaginationControls('usps-pagination', 1, 1, () => {});
      tbody.innerHTML = `<tr><td colspan="10" class="loading"><p>Error loading data: ${escapeHtml(err.message)}</p></td></tr>`;
    });
}

function buildUSPSCarrierOptions(carriers) {
  const container = document.getElementById('usps-carrier-dropdown');
  const btn = container.querySelector('.multi-select-btn');
  const dropdown = container.querySelector('.multi-select-dropdown');

  dropdown.innerHTML = [
    '<label class="multi-select-option multi-select-all"><input type="checkbox" class="select-all-cb"> Select All</label>',
    '<div class="multi-select-divider"></div>',
    ...carriers.map(c => `<label class="multi-select-option"><input type="checkbox" value="${escapeHtml(c)}"> ${escapeHtml(c)}</label>`)
  ].join('');

  const selectAllCb = dropdown.querySelector('.select-all-cb');
  const optionCbs = [...dropdown.querySelectorAll('input[type="checkbox"]:not(.select-all-cb)')];

  if (uspsCarrierFilter.size === 0) {
    optionCbs.forEach(cb => { cb.checked = true; });
    selectAllCb.checked = true;
  } else {
    optionCbs.forEach(cb => { cb.checked = uspsCarrierFilter.has(cb.value); });
    const n = optionCbs.filter(cb => cb.checked).length;
    selectAllCb.checked = n === optionCbs.length;
    selectAllCb.indeterminate = n > 0 && n < optionCbs.length;
  }

  function syncFilterAndLabel() {
    const checked = optionCbs.filter(cb => cb.checked);
    const allChecked = checked.length === optionCbs.length;
    uspsCarrierFilter = (checked.length === 0 || allChecked) ? new Set() : new Set(checked.map(c => c.value));
    if (checked.length === 0 || allChecked) {
      btn.textContent = 'All Carriers';
    } else if (checked.length === 1) {
      btn.textContent = checked[0].value;
    } else {
      btn.textContent = `${checked.length} selected`;
    }
    applyUSPSFiltersAndRender();
  }

  selectAllCb.addEventListener('change', () => {
    optionCbs.forEach(cb => { cb.checked = selectAllCb.checked; });
    selectAllCb.indeterminate = false;
    syncFilterAndLabel();
  });

  optionCbs.forEach(cb => {
    cb.addEventListener('change', () => {
      const n = optionCbs.filter(c => c.checked).length;
      selectAllCb.checked = n === optionCbs.length;
      selectAllCb.indeterminate = n > 0 && n < optionCbs.length;
      syncFilterAndLabel();
    });
  });
}

function setupUSPSStatusMultiSelect() {
  const container = document.getElementById('usps-status-dropdown');
  const btn = container.querySelector('.multi-select-btn');
  const selectAllCb = container.querySelector('.select-all-cb');
  const optionCbs = [...container.querySelectorAll('input[type="checkbox"]:not(.select-all-cb)')];

  optionCbs.forEach(cb => { cb.checked = true; });
  selectAllCb.checked = true;

  function syncFilterAndLabel() {
    const checked = optionCbs.filter(cb => cb.checked);
    const allChecked = checked.length === optionCbs.length;
    uspsStatusFilter = (checked.length === 0 || allChecked) ? new Set() : new Set(checked.map(c => c.value));
    if (checked.length === 0 || allChecked) {
      btn.textContent = 'All Statuses';
    } else if (checked.length === 1) {
      btn.textContent = checked[0].closest('.multi-select-option').textContent.trim();
    } else {
      btn.textContent = `${checked.length} selected`;
    }
    applyUSPSFiltersAndRender();
  }

  selectAllCb.addEventListener('change', () => {
    optionCbs.forEach(cb => { cb.checked = selectAllCb.checked; });
    selectAllCb.indeterminate = false;
    syncFilterAndLabel();
  });

  optionCbs.forEach(cb => {
    cb.addEventListener('change', () => {
      const n = optionCbs.filter(c => c.checked).length;
      selectAllCb.checked = n === optionCbs.length;
      selectAllCb.indeterminate = n > 0 && n < optionCbs.length;
      syncFilterAndLabel();
    });
  });
}

function buildUSPSServiceOptions(serviceLevels) {
  const container = document.getElementById('usps-service-dropdown');
  const btn = container.querySelector('.multi-select-btn');
  const dropdown = container.querySelector('.multi-select-dropdown');

  dropdown.innerHTML = [
    '<label class="multi-select-option multi-select-all"><input type="checkbox" class="select-all-cb"> Select All</label>',
    '<div class="multi-select-divider"></div>',
    ...serviceLevels.map(sl => `<label class="multi-select-option"><input type="checkbox" value="${escapeHtml(sl)}"> ${escapeHtml(sl)}</label>`)
  ].join('');

  const selectAllCb = dropdown.querySelector('.select-all-cb');
  const optionCbs = [...dropdown.querySelectorAll('input[type="checkbox"]:not(.select-all-cb)')];

  if (uspsServiceFilter.size === 0) {
    optionCbs.forEach(cb => { cb.checked = true; });
    selectAllCb.checked = true;
  } else {
    optionCbs.forEach(cb => { cb.checked = uspsServiceFilter.has(cb.value); });
    const n = optionCbs.filter(cb => cb.checked).length;
    selectAllCb.checked = n === optionCbs.length;
    selectAllCb.indeterminate = n > 0 && n < optionCbs.length;
  }

  function syncFilterAndLabel() {
    const checked = optionCbs.filter(cb => cb.checked);
    const allChecked = checked.length === optionCbs.length;
    uspsServiceFilter = (checked.length === 0 || allChecked) ? new Set() : new Set(checked.map(c => c.value));
    if (checked.length === 0 || allChecked) {
      btn.textContent = 'All Service Levels';
    } else if (checked.length === 1) {
      btn.textContent = checked[0].value;
    } else {
      btn.textContent = `${checked.length} selected`;
    }
    applyUSPSFiltersAndRender();
  }

  selectAllCb.addEventListener('change', () => {
    optionCbs.forEach(cb => { cb.checked = selectAllCb.checked; });
    selectAllCb.indeterminate = false;
    syncFilterAndLabel();
  });

  optionCbs.forEach(cb => {
    cb.addEventListener('change', () => {
      const n = optionCbs.filter(c => c.checked).length;
      selectAllCb.checked = n === optionCbs.length;
      selectAllCb.indeterminate = n > 0 && n < optionCbs.length;
      syncFilterAndLabel();
    });
  });
}

// Any filter/search/sort/reload starts back at page 1; only Prev/Next passes resetPage = false.
// Paging is display-only: counts, summary and transit cards and the CSV use every filtered row.
function applyUSPSFiltersAndRender(resetPage = true) {
  if (!uspsTrackerData) return;
  if (resetPage) uspsPage = 1;
  const filtered = getFilteredUSPSShipments();
  document.getElementById('usps-filter-count').textContent = `${filtered.length} Order${filtered.length !== 1 ? 's' : ''}`;
  const tbody = document.getElementById('usps-tracker-list');
  renderUSPSCarrierCards(filtered, uspsDeliveries.filter(passesUSPSFilters));

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="10" class="loading"><p>No shipments match the current filters.</p></td></tr>';
    renderPaginationControls('usps-pagination', 1, 1, () => {});
    return;
  }

  const { pageItems, currentPage, totalPages } = paginate(filtered, uspsPage);
  uspsPage = currentPage;
  renderPaginationControls('usps-pagination', currentPage, totalPages, page => {
    uspsPage = page;
    applyUSPSFiltersAndRender(false);
  });

  tbody.innerHTML = pageItems.map(s => {
    const statusClass = shipmentStatusClass(s.shipmentStatus);
    const trackingDisplay = s.trackingUrl
      ? `<a href="${escapeHtml(s.trackingUrl)}" target="_blank" rel="noopener">${escapeHtml(s.trackingNumber || '—')}</a>`
      : escapeHtml(s.trackingNumber || '—');
    const transit = getTransitDays(s);
    const fulCell = transit.fulUnreliable
      ? '<span title="Shopify fulfillment was created after the carrier first scanned this package, so its fulfilled time isn\'t the real label time">n/a</span>'
      : formatDays(transit.fulDays);
    return `
      <tr>
        <td><span class="order-number">${escapeHtml(s.orderName)}</span></td>
        <td>${s.fulfilledAt ? formatDate(s.fulfilledAt) : '—'}</td>
        <td>${s.fulfilledAt ? formatTime(Math.floor((Date.now() - new Date(s.fulfilledAt)) / 60000)) : '—'}</td>
        <td>${escapeHtml(s.carrier || '—')}</td>
        <td>${escapeHtml(s.serviceLevel || '—')}</td>
        <td>${escapeHtml(s.shipToState || '—')}</td>
        <td>${trackingDisplay}</td>
        <td><span class="status-badge ${statusClass}">${escapeHtml(formatShipmentStatus(s.shipmentStatus))}</span></td>
        <td>${fulCell}</td>
        <td>${formatDays(transit.scanDays)}</td>
      </tr>
    `;
  }).join('');
}

function renderUSPSTracker() {
  if (!uspsTrackerData) return;
  const carriers = [...new Set(uspsTrackerData.shipments.map(s => s.carrier).filter(Boolean))].sort();
  buildUSPSCarrierOptions(carriers);

  const serviceLevels = [...new Set(uspsTrackerData.shipments.map(s => s.serviceLevel).filter(Boolean))].sort();
  buildUSPSServiceOptions(serviceLevels);

  const by = uspsTrackerData.summary.byStatus;
  document.getElementById('usps-tracker-summary-total').textContent = uspsTrackerData.summary.total;
  document.getElementById('usps-tracker-summary-pre').textContent = uspsTrackerData.summary.preShipment;
  document.getElementById('usps-tracker-summary-in-transit').textContent = by['IN_TRANSIT'] || 0;
  document.getElementById('usps-tracker-summary-out-for-delivery').textContent = by['OUT_FOR_DELIVERY'] || 0;
  document.getElementById('usps-tracker-summary-attempted').textContent = by['ATTEMPTED_DELIVERY'] || 0;
  document.getElementById('usps-tracker-summary-delivered').textContent = by['DELIVERED'] || 0;
  document.getElementById('usps-tracker-summary-failure').textContent = (by['FAILURE'] || 0) + (by['NOT_DELIVERED'] || 0);

  applyUSPSFiltersAndRender();
}

function exportUSPSTrackerCSV() {
  const filtered = getFilteredUSPSShipments();
  if (!filtered.length) return;

  const headers = ['Order #', 'Fulfilled', 'Time Since Fulfilled', 'Carrier', 'Service Level', 'State', 'Tracking #', 'Shipment Status', 'Delivered', 'Fulfilled to Delivered (days)', 'First Scan to Delivered (days)'];
  const rows = filtered.map(s => {
    const transit = getTransitDays(s);
    return [
    csvEscape(s.orderName),
    csvEscape(s.fulfilledAt ? new Date(s.fulfilledAt).toLocaleString() : ''),
    csvEscape(s.fulfilledAt ? formatTime(Math.floor((Date.now() - new Date(s.fulfilledAt)) / 60000)) : ''),
    csvEscape(s.carrier || ''),
    csvEscape(s.serviceLevel || ''),
    csvEscape(s.shipToState || ''),
    csvEscape(s.trackingNumber || ''),
    csvEscape(formatShipmentStatus(s.shipmentStatus)),
    csvEscape(s.deliveredAt ? new Date(s.deliveredAt).toLocaleString() : ''),
    transit.fulDays !== null ? transit.fulDays.toFixed(2) : '',
    transit.scanDays !== null ? transit.scanDays.toFixed(2) : ''
  ].join(',');
  });

  const csv = [headers.join(','), ...rows].join('\n');
  const date = new Date().toISOString().slice(0, 10);
  downloadCSV(`usps-tracker-${date}.csv`, csv);
}

function initUSPSTracker() {
  document.getElementById('usps-tracker-days').addEventListener('change', e => {
    uspsTrackerDays = parseInt(e.target.value);
    loadUSPSTracker();
  });

  document.getElementById('usps-search').addEventListener('input', e => {
    uspsSearchQuery = e.target.value.trim();
    applyUSPSFiltersAndRender();
  });

  document.getElementById('usps-sort').addEventListener('change', e => {
    uspsSortOption = e.target.value;
    applyUSPSFiltersAndRender();
  });

  ['usps-carrier-dropdown', 'usps-status-dropdown', 'usps-service-dropdown'].forEach(id => {
    const el = document.getElementById(id);
    el.querySelector('.multi-select-btn').addEventListener('click', e => {
      e.stopPropagation();
      document.querySelectorAll('.multi-select.open').forEach(ms => {
        if (ms !== el) ms.classList.remove('open');
      });
      el.classList.toggle('open');
    });
  });

  setupUSPSStatusMultiSelect();

  document.getElementById('export-usps-btn').addEventListener('click', exportUSPSTrackerCSV);
}
