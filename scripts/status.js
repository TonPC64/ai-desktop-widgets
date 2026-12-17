#!/usr/bin/env node
// Collects Claude Code status from local session data (~/.claude/projects)
// and prints one compact status line.
//
// Usage: node status.js block   -> "5H █████░░░ 65% $42 ⏳1h47"
//        node status.js week    -> "7D $336 · 639M"
//        node status.js context -> "✳ fable-5 ▓▓▓░ 147K/200K"
//        node status.js graph   -> JSON for the Übersicht desktop widget:
//                                  48 half-hour token bins (24h) per model,
//                                  plus block/week summaries

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { buildUsageWindows, estimateRollingCost, markStale, parseOAuthUsage, splitDailyTotals, usageScanStart } = require('./claude-usage-windows');

// Resolve the .bin symlink and run it with our own node binary: desktop
// launchers can use a minimal PATH where `#!/usr/bin/env node`
// shebangs fail.
const mode = process.argv[2] || 'block';

function ccusage(args) {
  const ccusage = fs.realpathSync(
    path.join(__dirname, '..', 'node_modules', '.bin', 'ccusage')
  );
  const out = execFileSync(process.execPath, [ccusage, ...args, '--json'], {
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      NO_COLOR: '1',
      PATH: `${path.dirname(process.execPath)}:${process.env.PATH || '/usr/bin:/bin'}`,
    },
  });
  return JSON.parse(out);
}

function fmtTokens(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return Math.round(n / 1e3) + 'K';
  return String(n);
}

function fmtCost(c) {
  return '$' + (c >= 100 ? Math.round(c) : c.toFixed(2));
}

function fmtBar(frac, width) {
  const filled = Math.max(0, Math.min(width, Math.round(frac * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

// --- Real plan quota, from the same OAuth usage API /usage uses ---

function readOAuthToken() {
  // Linux / older installs keep a credentials file; macOS uses the Keychain.
  try {
    const j = JSON.parse(
      fs.readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8')
    );
    const t = (j.claudeAiOauth || j).accessToken;
    if (t) return t;
  } catch {}
  // The CLI stores its live login under the OS username; an older entry with
  // account "unknown" can linger and holds a dead token, so ask for ours first.
  const base = ['find-generic-password', '-s', 'Claude Code-credentials'];
  for (const acct of [[ '-a', os.userInfo().username ], []]) {
    try {
      const out = execFileSync('/usr/bin/security', [...base, ...acct, '-w'], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
      });
      const t = (JSON.parse(out).claudeAiOauth || JSON.parse(out)).accessToken;
      if (t) return t;
    } catch {}
  }
  return null;
}

function saveQuota(cacheFile, quota) {
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(quota));
  appendQuotaHistory(quota);
  return quota;
}

function cliQuota() {
  const candidates = [
    process.env.CLAUDE_PATH,
    path.join(os.homedir(), '.local', 'bin', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ].filter(Boolean);
  const cli = candidates.find((candidate) => {
    try { return fs.statSync(candidate).isFile(); } catch { return false; }
  });
  if (!cli) return null;
  try {
    const result = JSON.parse(execFileSync(cli, ['-p', '/usage', '--output-format', 'json'], {
      encoding: 'utf8', timeout: 15000,
    })).result;
    const current = result.match(/Current session:\s*([\d.]+)% used\s*·\s*resets\s+(.+)/i);
    const weekly = result.match(/Current week.*?:\s*([\d.]+)% used\s*·\s*resets\s+(.+)/i);
    const parseReset = (text) => {
      const match = text.match(/^([A-Za-z]{3,9})\s+(\d{1,2})\s+at\s+(\d{1,2}:\d{2})(am|pm)/i);
      if (!match) return null;
      const date = new Date(`${match[1]} ${match[2]}, ${new Date().getFullYear()} ${match[3]} ${match[4].toUpperCase()}`);
      if (Number.isNaN(date.getTime())) return null;
      if (date.getTime() < Date.now() - 12 * 60 * 60 * 1000) date.setFullYear(date.getFullYear() + 1);
      return date.toISOString();
    };
    if (!current) return null;
    return {
      fiveHour: { pct: Number(current[1]), resetsAt: parseReset(current[2]) },
      sevenDay: weekly ? { pct: Number(weekly[1]), resetsAt: parseReset(weekly[2]) } : null,
      scoped: [],
    };
  } catch {
    return null;
  }
}

// Fetches 5h/7d utilization + reset times. Cached 60s; the token is only
// ever sent to api.anthropic.com and never written to disk. When that token
// cannot be read, falls back to Claude CLI's built-in /usage command.
function fetchQuota() {
  const cacheFile = path.join(os.homedir(), '.cache', 'claude-touchbar', 'quota.json');
  try {
    if (Date.now() - fs.statSync(cacheFile).mtimeMs < 60000) {
      return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    }
  } catch {}
  const token = readOAuthToken();
  if (token) {
    try {
      const out = execFileSync(
        '/usr/bin/curl',
        [
          '-s', '-m', '10',
          'https://api.anthropic.com/api/oauth/usage',
          '-H', `Authorization: Bearer ${token}`,
          '-H', 'anthropic-beta: oauth-2025-04-20',
        ],
        { encoding: 'utf8', timeout: 15000 }
      );
      const quota = parseOAuthUsage(JSON.parse(out));
      if (!quota) throw new Error('unexpected response');
      return saveQuota(cacheFile, quota);
    } catch {}
  }
  const quota = cliQuota();
  if (quota) return saveQuota(cacheFile, quota);
  try {
    return markStale(JSON.parse(fs.readFileSync(cacheFile, 'utf8')), Date.now() - fs.statSync(cacheFile).mtimeMs);
  } catch {}
  return null;
}

// Rolling quota history (percentages only) so the desktop widget can draw
// utilization as a line chart. One sample per fresh API fetch (~1/min while
// any widget is refreshing); pruned to 7 days once the file grows.
const HISTORY_FILE = path.join(
  os.homedir(), '.cache', 'claude-touchbar', 'quota-history.jsonl'
);

function appendQuotaHistory(quota) {
  try {
    const sample = { t: Date.now(), five: quota.fiveHour.pct, seven: quota.sevenDay && quota.sevenDay.pct };
    if (quota.scoped && quota.scoped.length) {
      sample.sc = {};
      for (const s of quota.scoped) sample.sc[s.model] = s.pct;
    }
    fs.appendFileSync(HISTORY_FILE, JSON.stringify(sample) + '\n');
    if (fs.statSync(HISTORY_FILE).size > 512 * 1024) {
      const cutoff = Date.now() - 7 * 86400000;
      const kept = fs
        .readFileSync(HISTORY_FILE, 'utf8')
        .split('\n')
        .filter((l) => {
          try { return JSON.parse(l).t >= cutoff; } catch { return false; }
        });
      fs.writeFileSync(HISTORY_FILE, kept.join('\n') + '\n');
    }
  } catch {}
}

// Samples since `since`, averaged into `bucketMs` buckets to keep the
// widget payload small.
function readQuotaHistory(since, bucketMs) {
  let samples = [];
  try {
    samples = fs
      .readFileSync(HISTORY_FILE, 'utf8')
      .split('\n')
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((s) => s && s.t >= since && s.five != null && s.seven != null);
  } catch { return []; }
  const buckets = new Map();
  for (const s of samples) {
    const k = Math.floor(s.t / bucketMs);
    const b = buckets.get(k) || { t: 0, five: 0, seven: 0, sc: {}, scN: {}, n: 0 };
    b.t += s.t; b.five += s.five; b.seven += s.seven; b.n++;
    for (const [m, v] of Object.entries(s.sc || {})) {
      b.sc[m] = (b.sc[m] || 0) + v;
      b.scN[m] = (b.scN[m] || 0) + 1;
    }
    buckets.set(k, b);
  }
  return [...buckets.values()]
    .map((b) => {
      const out = { t: Math.round(b.t / b.n), five: b.five / b.n, seven: b.seven / b.n };
      const sc = {};
      for (const m of Object.keys(b.sc)) sc[m] = b.sc[m] / b.scN[m];
      if (Object.keys(sc).length) out.sc = sc;
      return out;
    })
    .sort((a, b) => a.t - b.t);
}

function minsUntil(iso) {
  return Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60000));
}
function fmtMins(mins) {
  return `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}`;
}

// Tail of the most recently modified session log (sessions can be large).
function latestSessionTail() {
  try {
    const projects = path.join(os.homedir(), '.claude', 'projects');
    let newest = null;
    for (const dir of fs.readdirSync(projects)) {
      const full = path.join(projects, dir);
      let files;
      try { files = fs.readdirSync(full); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const p = path.join(full, f);
        const m = fs.statSync(p).mtimeMs;
        if (!newest || m > newest.m) newest = { p, m };
      }
    }
    if (!newest) return '';
    const size = fs.statSync(newest.p).size;
    const fd = fs.openSync(newest.p, 'r');
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

// Current model = last "model" seen in the newest session log.
function currentModel(shorten = true) {
  const matches = latestSessionTail().match(/"model"\s*:\s*"(claude-[^"]+)"/g);
  if (!matches) return '';
  const last = matches[matches.length - 1].match(/"(claude-[^"]+)"/)[1];
  const name = last.replace(/^claude-/, '').replace(/-\d{8}$/, '');
  return shorten ? name.split('-')[0] : name;
}

// Current conversation's context usage from the newest session log's last
// usage entry: input + cache read + cache creation ≈ tokens in the window.
function contextUsage() {
  const lines = latestSessionTail().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue;
    try {
      const j = JSON.parse(lines[i]); // first line of the tail may be truncated
      const u = j.message && j.message.usage;
      if (!u) continue;
      const used =
        (u.input_tokens || 0) +
        (u.cache_read_input_tokens || 0) +
        (u.cache_creation_input_tokens || 0);
      if (used > 0) return used;
    } catch {}
  }
  return null;
}

try {
  if (mode === 'block') {
    const q = fetchQuota();
    const { blocks } = ccusage(['blocks']);
    const b = (blocks || []).find((x) => x.isActive);
    if (q && q.fiveHour && q.fiveHour.pct != null) {
      // Real plan quota from the OAuth usage API.
      const frac = q.fiveHour.pct / 100;
      const parts = [`5H ${fmtBar(frac, 8)} ${Math.round(q.fiveHour.pct)}%`];
      if (b) parts.push(fmtCost(b.costUSD));
      parts.push(`⏳${fmtMins(minsUntil(q.fiveHour.resetsAt))}`);
      console.log(parts.join(' '));
      process.exit(0);
    }
    // Fallback: % of the largest-ever block, a self-calibrating limit proxy.
    if (!b) {
      console.log('5H ░░░░░░░░ idle');
      process.exit(0);
    }
    const maxTokens = Math.max(
      ...(blocks || []).filter((x) => !x.isGap).map((x) => x.totalTokens || 0)
    );
    const frac = maxTokens ? Math.min(1, b.totalTokens / maxTokens) : 0;
    const mins = Math.max(0, Math.round((new Date(b.endTime) - Date.now()) / 60000));
    console.log(
      `5H ${fmtBar(frac, 8)} ~${Math.round(frac * 100)}% ${fmtCost(b.costUSD)} ⏳${fmtMins(mins)}`
    );
  } else if (mode === 'context') {
    const model = currentModel(false);
    const used = contextUsage();
    if (!model && used == null) {
      console.log('✳ no session');
      process.exit(0);
    }
    // Window size: env override, else the smallest known tier that fits the
    // observed usage (200k default; long-context sessions bump to 500k/1M).
    const TIERS = [200000, 500000, 1000000];
    let win = Number(process.env.CLAUDE_CONTEXT_WINDOW || 0);
    if (!win) win = TIERS.find((t) => (used || 0) <= t) || TIERS[TIERS.length - 1];
    const parts = ['✳', model || '?'];
    if (used != null) {
      parts.push(fmtBar(used / win, 4), `${fmtTokens(used)}/${fmtTokens(win)}`);
    }
    console.log(parts.join(' '));
  } else if (mode === 'week') {
    const q = fetchQuota();
    const since = new Date(Date.now() - 7 * 86400000);
    const ymd =
      since.getFullYear() * 10000 + (since.getMonth() + 1) * 100 + since.getDate();
    const { totals } = ccusage(['daily', '--since', String(ymd)]);
    if (q && q.sevenDay && q.sevenDay.pct != null) {
      console.log(
        `7D ${fmtBar(q.sevenDay.pct / 100, 5)} ${Math.round(q.sevenDay.pct)}% ${fmtCost(totals.totalCost)}`
      );
    } else {
      console.log(`7D ${fmtCost(totals.totalCost)} · ${fmtTokens(totals.totalTokens)}`);
    }
  } else if (mode === 'menu') {
    let block = null;
    let totals = null;
    try {
      block = (ccusage(['blocks', '--active']).blocks || [])[0] || null;
    } catch {}
    try {
      const since = new Date(Date.now() - 7 * 86400000);
      const ymd =
        since.getFullYear() * 10000 + (since.getMonth() + 1) * 100 + since.getDate();
      totals = ccusage(['daily', '--since', String(ymd)]).totals || null;
    } catch {}

    const q = fetchQuota();
    const L = [];
    if (block) {
      // Prefer the API's reset time; ccusage's block boundary can drift a
      // few minutes from the real quota window.
      const resetIso =
        q && q.fiveHour && q.fiveHour.resetsAt ? q.fiveHour.resetsAt : block.endTime;
      const reset = fmtMins(minsUntil(resetIso));
      const pct =
        q && q.fiveHour && q.fiveHour.pct != null
          ? `${Math.round(q.fiveHour.pct)}% · `
          : '';
      L.push(`✳ ${pct}${fmtCost(block.costUSD)} ⏳${reset}`);
      L.push('---');
      const end = new Date(resetIso);
      const hhmm = `${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`;
      L.push(`5-hour block — resets ${hhmm} (in ${reset})`);
      L.push(`${fmtCost(block.costUSD)} · ${fmtTokens(block.totalTokens)} tokens`);
      if (block.burnRate && block.projection) {
        L.push(
          `Burn ${fmtCost(block.burnRate.costPerHour)}/h → projected ` +
            `${fmtCost(block.projection.totalCost)} · ${fmtTokens(block.projection.totalTokens)}`
        );
      }
      const models = (block.models || []).map((m) => m.replace(/^claude-/, ''));
      if (models.length) L.push(`Models: ${models.join(', ')}`);
    } else {
      L.push('✳ idle');
      L.push('---');
      L.push('No active 5-hour block');
    }
    if (q) {
      L.push('---');
      const scoped = (q.scoped || [])
        .map((s) => ` · ${s.model} ${Math.round(s.pct)}%`)
        .join('');
      L.push(
        `Plan quota: 5H ${Math.round(q.fiveHour.pct)}% · 7D ${Math.round(q.sevenDay.pct)}%${scoped}`
      );
      L.push(`Weekly resets ${new Date(q.sevenDay.resetsAt).toLocaleString()}`);
    }
    L.push('---');
    L.push(
      totals
        ? `Last 7 days: ${fmtCost(totals.totalCost)} · ${fmtTokens(totals.totalTokens)} tokens`
        : 'Last 7 days: —'
    );
    L.push('---');
    L.push(
      `Open live dashboard | bash="${path.join(__dirname, 'live.sh')}" terminal=true`
    );
    L.push('Refresh | refresh=true');
    console.log(L.join('\n'));
  } else if (mode === 'graph') {
    const BIN_MS = 30 * 60 * 1000;
    const now = Date.now();
    const end = Math.ceil(now / BIN_MS) * BIN_MS;
    const start = end - 48 * BIN_MS;
    const nowDate = new Date(now);
    const sevenDayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 6);
    const monthStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1);
    const starts = {
      today: start,
      sevenDay: sevenDayStart.getTime(),
      month: monthStart.getTime(),
    };
    const scanStart = usageScanStart(starts);
    const bins = Array.from({ length: 48 }, (_, i) => ({
      t: start + i * BIN_MS,
      models: {},
    }));

    const projects = path.join(os.homedir(), '.claude', 'projects');
    const seen = new Set();
    const events = [];
    let dirs = [];
    try { dirs = fs.readdirSync(projects); } catch {}
    for (const dir of dirs) {
      const full = path.join(projects, dir);
      let files = [];
      try { files = fs.readdirSync(full); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const p = path.join(full, f);
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.mtimeMs < scanStart) continue; // no entries in our windows
        let lines;
        try { lines = fs.readFileSync(p, 'utf8').split('\n'); } catch { continue; }
        for (const line of lines) {
          if (!line.includes('"usage"')) continue;
          let j;
          try { j = JSON.parse(line); } catch { continue; }
          const ts = Date.parse(j.timestamp);
          if (!(ts >= scanStart && ts < end)) continue;
          const u = j.message && j.message.usage;
          if (!u) continue;
          const id = `${(j.message && j.message.id) || ''}:${j.requestId || ''}`;
          if (id !== ':' && seen.has(id)) continue;
          seen.add(id);
          const tokens =
            (u.input_tokens || 0) +
            (u.output_tokens || 0) +
            (u.cache_creation_input_tokens || 0) +
            (u.cache_read_input_tokens || 0);
          if (!tokens) continue;
          const model = ((j.message && j.message.model) || 'other')
            .replace(/^claude-/, '')
            .replace(/-\d{8}$/, '');
          events.push({ timestamp: ts, model, tokens });
          if (ts >= start) {
            const bin = bins[Math.floor((ts - start) / BIN_MS)];
            bin.models[model] = (bin.models[model] || 0) + tokens;
          }
        }
      }
    }

    let block = null;
    try { block = (ccusage(['blocks', '--active']).blocks || [])[0] || null; } catch {}
    function dailyTotalsSince(date) {
      const ymd = date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
      try { return splitDailyTotals(ccusage(['daily', '--since', String(ymd), '--by-agent'])); }
      catch { return { legacy: null, window: null }; }
    }
    function claudeDailyTotalsSince(date) {
      const ymd = date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
      try {
        return Object.fromEntries((ccusage(['claude', 'daily', '--since', String(ymd)]).daily || [])
          .map((day) => [day.date, { cost: day.totalCost, tokens: day.totalTokens }]));
      } catch { return {}; }
    }
    const totals = dailyTotalsSince(sevenDayStart);
    const monthTotals = dailyTotalsSince(monthStart);
    const todayCost = estimateRollingCost(events, start, now, claudeDailyTotalsSince(new Date(start)));
    const windows = buildUsageWindows(events, now, starts, {
      today: todayCost,
      sevenDay: totals.window?.totalCost,
      month: monthTotals.window?.totalCost,
    });

    console.log(
      JSON.stringify({
        generatedAt: now,
        quota: fetchQuota(),
        quotaHistory: readQuotaHistory(start, 5 * 60 * 1000),
        bins,
        usageWindows: windows,
        block: block && {
          cost: block.costUSD,
          tokens: block.totalTokens,
          startTime: block.startTime,
          endTime: block.endTime,
          projectedCost: block.projection ? block.projection.totalCost : null,
          models: (block.models || []).map((m) => m.replace(/^claude-/, '')),
        },
        week: totals.legacy && { cost: totals.legacy.totalCost, tokens: totals.legacy.totalTokens },
        month: monthTotals.legacy && { cost: monthTotals.legacy.totalCost, tokens: monthTotals.legacy.totalTokens },
      })
    );
  } else {
    console.error(`unknown mode: ${mode}`);
    process.exit(1);
  }
} catch (e) {
  if (mode === 'graph') console.log('{}');
  else console.log(mode === 'week' ? '7D —' : '✳ —');
}
