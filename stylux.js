// Unshipped Stylux tab. Stages come from api/stylux-orders.js; an order leaves the list at its
// first carrier scan.

let styluxData = null;
let styluxDays = 30;
let styluxStageFilter = new Set();
let styluxSearchQuery = '';
let styluxSortOption = 'created-desc';
let styluxPage = 1;

const STYLUX_STAGES = ['unfulfilled', 'awaiting_tracking', 'label_created'];
const STYLUX_STAGE_NAMES = {
  unfulfilled: 'Unfulfilled',
  awaiting_tracking: 'Awaiting Tracking',
  label_created: 'Label Created'
};
// Matches the "Over 7 Days Old" card: about the 90th percentile of order → first carrier scan
const STYLUX_AGED_MS = 7 * 24 * 60 * 60 * 1000;

function styluxMinutesInStage(o) {
  return Math.max(0, Math.floor((Date.now() - new Date(o.stageStartedAt)) / 60000));
}

// Same dot/bar styling as the Unshipped Orders tab, for Stylux's three stages
function renderStyluxStage(o) {
  const index = STYLUX_STAGES.indexOf(o.stage);
  const dots = STYLUX_STAGES.map((stage, i) => {
    const cls = i < index ? 'stage-dot complete' : i === index ? 'stage-dot active' : 'stage-dot';
    return `<span class="${cls}" title="${STYLUX_STAGE_NAMES[stage]}"></span>`;
  }).join('');
  const bars = STYLUX_STAGES.map((_, i) =>
    `<div class="bar${i < index ? ' filled' : i === index ? ' current' : ''}"></div>`).join('');
  const flag = o.flag ? `<div class="stylux-flag">${escapeHtml(o.flag)}</div>` : '';
  return `
    <div class="stage-indicator">${dots}<span class="stage-name">${STYLUX_STAGE_NAMES[o.stage]}</span></div>
    <div class="stage-progress">${bars}</div>
    ${flag}`;
}

// formatDate without a year reads "Sep 23" for a 2025 straggler as this September: add the year then
function formatStyluxDate(dateString) {
  const d = new Date(dateString);
  if (d.getFullYear() === new Date().getFullYear()) return formatDate(dateString);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function formatStyluxItems(items) {
  return items.map(i => `${i.sku || '(no SKU)'}${i.quantity > 1 ? ` × ${i.quantity}` : ''}`).join(', ');
}

function getFilteredStyluxOrders() {
  if (!styluxData) return [];
  const q = styluxSearchQuery.toLowerCase();
  const filtered = styluxData.orders.filter(o => {
    if (styluxStageFilter.size > 0 && !styluxStageFilter.has(o.stage)) return false;
    if (q && !(
      o.orderName.toLowerCase().includes(q) ||
      o.shopifyOrderId.includes(q) ||
      o.customerName.toLowerCase().includes(q)
    )) return false;
    return true;
  });

  filtered.sort((a, b) => {
    switch (styluxSortOption) {
      case 'stage-time-desc': return new Date(a.stageStartedAt) - new Date(b.stageStartedAt);
      case 'stage-time-asc':  return new Date(b.stageStartedAt) - new Date(a.stageStartedAt);
      case 'created-desc':    return new Date(b.orderCreatedAt) - new Date(a.orderCreatedAt);
      case 'created-asc':     return new Date(a.orderCreatedAt) - new Date(b.orderCreatedAt);
      case 'order-desc':      return b.orderName.localeCompare(a.orderName, undefined, { numeric: true });
      case 'order-asc':       return a.orderName.localeCompare(b.orderName, undefined, { numeric: true });
      default: return 0;
    }
  });
  return filtered;
}

// Cards cover the whole date range, not the stage/search filters
function renderStyluxSummary() {
  const orders = styluxData.orders;
  const count = stage => orders.filter(o => o.stage === stage).length;
  document.getElementById('stylux-summary-total').textContent = orders.length;
  document.getElementById('stylux-summary-unfulfilled').textContent = count('unfulfilled');
  document.getElementById('stylux-summary-awaiting').textContent = count('awaiting_tracking');
  document.getElementById('stylux-summary-label').textContent = count('label_created');
  document.getElementById('stylux-summary-aged').textContent =
    orders.filter(o => Date.now() - new Date(o.orderCreatedAt) > STYLUX_AGED_MS).length;
}

// Any filter/search/sort/reload starts back at page 1; only Prev/Next passes resetPage = false.
function applyStyluxFiltersAndRender(resetPage = true) {
  if (!styluxData) return;
  if (resetPage) styluxPage = 1;
  const filtered = getFilteredStyluxOrders();
  document.getElementById('stylux-filter-count').textContent = `${filtered.length} Order${filtered.length !== 1 ? 's' : ''}`;
  const tbody = document.getElementById('stylux-list');

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="loading"><p>No orders match the current filters.</p></td></tr>';
    renderPaginationControls('stylux-pagination', 1, 1, () => {});
    return;
  }

  const { pageItems, currentPage, totalPages } = paginate(filtered, styluxPage);
  styluxPage = currentPage;
  renderPaginationControls('stylux-pagination', currentPage, totalPages, page => {
    styluxPage = page;
    applyStyluxFiltersAndRender(false);
  });

  tbody.innerHTML = pageItems.map(o => {
    const tracking = o.trackingNumber
      ? (o.trackingUrl
        ? `<a href="${escapeHtml(o.trackingUrl)}" target="_blank" rel="noopener">${escapeHtml(o.trackingNumber)}</a>`
        : escapeHtml(o.trackingNumber))
      : '-';
    return `
      <tr>
        <td><span class="order-number">${escapeHtml(o.orderName)}</span></td>
        <td>${escapeHtml(o.customerName || '-')}</td>
        <td>${escapeHtml(formatStyluxItems(o.items) || '-')}</td>
        <td>${formatStyluxDate(o.orderCreatedAt)}</td>
        <td>${o.styluxFulfilledAt ? formatStyluxDate(o.styluxFulfilledAt) : '-'}</td>
        <td>${tracking}</td>
        <td>${renderStyluxStage(o)}</td>
        <td><span class="time-in-stage">${formatTime(styluxMinutesInStage(o))}</span></td>
        <td>${o.total !== null ? formatCurrency(o.total, o.currency) : '-'}</td>
      </tr>`;
  }).join('');
}

function loadStylux() {
  const startTime = Date.now();
  const tbody = document.getElementById('stylux-list');
  tbody.innerHTML = '<tr><td colspan="9" class="loading"><div class="loading-spinner"></div><p>Loading Stylux orders...</p></td></tr>';
  renderPaginationControls('stylux-pagination', 1, 1, () => {});
  ['total', 'unfulfilled', 'awaiting', 'label', 'aged'].forEach(id => {
    document.getElementById(`stylux-summary-${id}`).textContent = '-';
  });

  fetch(`${API_BASE}/stylux-orders?days=${styluxDays}`)
    .then(r => r.json())
    .then(data => {
      if (!data.success) throw new Error(data.error || 'Unknown error');
      styluxData = data;
      renderStyluxSummary();
      applyStyluxFiltersAndRender();
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      tabLastUpdated['#/stylux'] = `Last updated: ${new Date().toLocaleTimeString()} (${elapsed}s) · live from Shopify`;
      if (currentTab === '#/stylux') showTabLastUpdated();
    })
    .catch(err => {
      renderPaginationControls('stylux-pagination', 1, 1, () => {});
      tbody.innerHTML = `<tr><td colspan="9" class="loading"><p>Error loading data: ${escapeHtml(err.message)}</p></td></tr>`;
    });
}

function exportStyluxCSV() {
  const filtered = getFilteredStyluxOrders();
  if (!filtered.length) return;
  const headers = ['Order #', 'Customer', 'SKU(s)', 'Created', 'Stylux Fulfilled', 'Carrier', 'Tracking #',
    'Current Stage', 'Flag', 'Stage Started', 'Time in Stage', 'Ship To State', 'Total'];
  const rows = filtered.map(o => [
    csvEscape(o.orderName),
    csvEscape(o.customerName),
    csvEscape(formatStyluxItems(o.items)),
    csvEscape(new Date(o.orderCreatedAt).toLocaleString()),
    csvEscape(o.styluxFulfilledAt ? new Date(o.styluxFulfilledAt).toLocaleString() : ''),
    csvEscape(o.carrier || ''),
    csvEscape(o.trackingNumber || ''),
    csvEscape(STYLUX_STAGE_NAMES[o.stage]),
    csvEscape(o.flag || ''),
    csvEscape(new Date(o.stageStartedAt).toLocaleString()),
    csvEscape(formatTime(styluxMinutesInStage(o))),
    csvEscape(o.shipToState || ''),
    o.total !== null ? o.total.toFixed(2) : ''
  ].join(','));
  const csv = [headers.join(','), ...rows].join('\n');
  downloadCSV(`unshipped-stylux-${new Date().toISOString().slice(0, 10)}.csv`, csv);
}

function setupStyluxStageMultiSelect() {
  const container = document.getElementById('stylux-stage-dropdown');
  const btn = container.querySelector('.multi-select-btn');
  const selectAllCb = container.querySelector('.select-all-cb');
  const optionCbs = [...container.querySelectorAll('input[type="checkbox"]:not(.select-all-cb)')];

  optionCbs.forEach(cb => { cb.checked = true; });
  selectAllCb.checked = true;

  function syncFilterAndLabel() {
    const checked = optionCbs.filter(cb => cb.checked);
    const allChecked = checked.length === optionCbs.length;
    styluxStageFilter = (checked.length === 0 || allChecked) ? new Set() : new Set(checked.map(c => c.value));
    if (checked.length === 0 || allChecked) {
      btn.textContent = 'All Stages';
    } else if (checked.length === 1) {
      btn.textContent = checked[0].closest('.multi-select-option').textContent.trim();
    } else {
      btn.textContent = `${checked.length} selected`;
    }
    applyStyluxFiltersAndRender();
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

  btn.addEventListener('click', e => {
    e.stopPropagation();
    document.querySelectorAll('.multi-select.open').forEach(ms => { if (ms !== container) ms.classList.remove('open'); });
    container.classList.toggle('open');
  });
}

function initStylux() {
  document.getElementById('stylux-days').addEventListener('change', e => {
    styluxDays = parseInt(e.target.value);
    loadStylux();
  });
  document.getElementById('stylux-search').addEventListener('input', e => {
    styluxSearchQuery = e.target.value.trim();
    applyStyluxFiltersAndRender();
  });
  document.getElementById('stylux-sort').addEventListener('change', e => {
    styluxSortOption = e.target.value;
    applyStyluxFiltersAndRender();
  });
  setupStyluxStageMultiSelect();
  document.getElementById('export-stylux-btn').addEventListener('click', exportStyluxCSV);
}
