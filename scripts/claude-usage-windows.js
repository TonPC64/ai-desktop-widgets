const hour = 60 * 60 * 1000;

function makeWindow(events, start, end, bucketMs, cost = null) {
  const bins = Array.from({ length: Math.ceil((end - start) / bucketMs) }, (_, i) => ({
    t: start + i * bucketMs,
    models: {},
  }));
  let tokens = 0;
  for (const event of events) {
    if (event.timestamp < start || event.timestamp >= end) continue;
    const bin = bins[Math.floor((event.timestamp - start) / bucketMs)];
    bin.models[event.model] = (bin.models[event.model] || 0) + event.tokens;
    tokens += event.tokens;
  }
  return { start, end, bucketMs, cost, tokens, bins };
}

function buildUsageWindows(events, now, starts, costs = {}) {
  return {
    today: makeWindow(events, starts.today, now, 30 * 60 * 1000, costs.today ?? null),
    sevenDay: makeWindow(events, starts.sevenDay, now, 4 * hour, costs.sevenDay ?? null),
    month: makeWindow(events, starts.month, now, 24 * hour, costs.month ?? null),
  };
}

function usageScanStart(starts) {
  return Math.min(starts.sevenDay, starts.month);
}

function claudeTotals(report) {
  const totals = { totalCost: 0, totalTokens: 0 };
  let found = false;
  for (const day of report.daily || []) {
    for (const agent of day.agents || []) {
      if (agent.agent !== 'claude') continue;
      found = true;
      totals.totalCost += agent.totalCost || 0;
      totals.totalTokens += agent.totalTokens || 0;
    }
  }
  return found ? totals : null;
}

function splitDailyTotals(report) {
  return { legacy: report.totals || null, window: claudeTotals(report) };
}

function localDate(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function estimateRollingCost(events, start, end, daily) {
  const tokensByDate = {};
  for (const event of events) {
    if (event.timestamp < start || event.timestamp >= end) continue;
    const date = localDate(event.timestamp);
    tokensByDate[date] = (tokensByDate[date] || 0) + event.tokens;
  }
  const dates = Object.keys(tokensByDate);
  if (!dates.length) return null;
  let cost = 0;
  for (const date of dates) {
    const total = daily[date];
    if (!total || !total.tokens) return null;
    cost += total.cost * tokensByDate[date] / total.tokens;
  }
  return cost;
}

// Maps the OAuth usage API response to the widget's quota shape. Enterprise
// seats have null 5h/7d windows; their limit is the monthly spend cap in
// extra_usage (minor units, e.g. cents). Returns null for unusable responses.
function parseOAuthUsage(j, now = new Date()) {
  const eu = j.extra_usage && j.extra_usage.is_enabled ? j.extra_usage : null;
  if (!j.five_hour && !eu) return null;
  const div = 10 ** (eu ? eu.decimal_places : 2);
  return {
    fiveHour: j.five_hour && { pct: j.five_hour.utilization, resetsAt: j.five_hour.resets_at },
    sevenDay: j.seven_day && { pct: j.seven_day.utilization, resetsAt: j.seven_day.resets_at },
    spend: eu && {
      used: eu.used_credits / div,
      limit: eu.monthly_limit / div,
      pct: eu.utilization,
      resetsAt: new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString(),
    },
    scoped: (j.limits || [])
      .filter((l) => l.kind === 'weekly_scoped' && l.scope && l.scope.model)
      .map((l) => ({ model: l.scope.model.display_name, pct: l.percent })),
  };
}

// Old cached quota must never pass as live: flagged stale, dropped after 24h.
function markStale(cached, ageMs, now = Date.now()) {
  if (ageMs > 24 * hour) return null;
  return { ...cached, stale: true, cachedAt: now - ageMs };
}

module.exports = { buildUsageWindows, claudeTotals, estimateRollingCost, markStale, parseOAuthUsage, splitDailyTotals, usageScanStart };
