const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

// Builds a WHERE-clause fragment + params filtering parcel_shipments.shipped_date,
// either by an explicit [startDate, endDate] range (inclusive of both days) or by the
// existing rolling "last N days" window — mirrors the two modes the frontend's
// date-range selector can produce (a preset day count, or Custom Range).
function buildShippedDateFilter(query) {
  if (query.startDate && query.endDate && DATE_REGEX.test(query.startDate) && DATE_REGEX.test(query.endDate)) {
    return {
      // Dates are Pacific calendar days (warehouse + team timezone); the DB session runs in UTC,
      // so a bare ::date would split days at 4pm/5pm PT. AT TIME ZONE handles DST.
      whereClause: `shipped_date >= ($1::date::timestamp AT TIME ZONE 'America/Los_Angeles')
                AND shipped_date < (($2::date + 1)::timestamp AT TIME ZONE 'America/Los_Angeles')`,
      params: [query.startDate, query.endDate]
    };
  }
  const daysBack = Math.min(parseInt(query.days) || 7, 90);
  return {
    whereClause: `shipped_date >= now() - ($1 || ' days')::interval`,
    params: [daysBack]
  };
}

const MAX_LOOKUP_TERMS = 200;

// Normalizes a UNIS order number ("DN-3315297", "dn3315297", "3315297") to 'DN-3315297',
// or returns null if it doesn't look like one.
function normalizeDnNo(raw) {
  const m = String(raw || '').trim().match(/^(?:DN-?)?(\d+)$/i);
  return m ? `DN-${m[1]}` : null;
}

// Order # / PO # lookup for the Parcel SLA, Parcel Cost and CX Ship Cost tabs. Accepts one or
// more terms separated by commas/whitespace, each matched exactly against either column:
// '#1022281' or '1022281' → po_no '#1022281'; 'DN-3315297', 'dn3315297' or '3315297' → unis_order_no
// 'DN-3315297'. A bare number is tried as both, since the API can't tell which the user meant.
// Exact matches (not ILIKE) so the po_no index and unis_order_no primary key are used.
function buildLookupFilter(search, paramOffset = 0) {
  const terms = String(search || '').split(/[\s,]+/).filter(Boolean).slice(0, MAX_LOOKUP_TERMS);
  if (!terms.length) return null;

  const poNos = new Set();
  const orderNos = new Set();
  for (const term of terms) {
    const digits = term.match(/^#?(\d+)$/);
    if (digits) {
      poNos.add(`#${digits[1]}`);
      poNos.add(digits[1]);
    } else {
      poNos.add(term);
      poNos.add(term.toUpperCase());
    }
    const dn = normalizeDnNo(term);
    if (dn) orderNos.add(dn);
  }

  return {
    whereClause: `(po_no = ANY($${paramOffset + 1}) OR unis_order_no = ANY($${paramOffset + 2}))`,
    params: [[...poNos], [...orderNos]]
  };
}

// ?search= (lookup across all history, ignoring the date range) when present, otherwise
// the date-range filter.
function buildShipmentFilter(query) {
  return buildLookupFilter(query.search) || buildShippedDateFilter(query);
}

module.exports = { buildShippedDateFilter, buildShipmentFilter, buildLookupFilter };
