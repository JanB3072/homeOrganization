import { DurableObject } from 'cloudflare:workers';

const VISITOR_COOKIE = 'os_vid';
const BOT_PATTERN = /bot|crawler|spider|slurp|bingpreview|python-requests|curl|wget|headless|lighthouse/i;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function shiftDay(day, offset) {
  const time = Date.parse(`${day}T00:00:00Z`);
  return new Date(time + offset * 86_400_000).toISOString().slice(0, 10);
}

function parseCookies(header) {
  const cookies = {};
  for (const part of (header || '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) cookies[key] = decodeURIComponent(value);
  }
  return cookies;
}

function isValidVisitorId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function normalizePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  const path = value.split(/[?#]/, 1)[0];
  if (!path.startsWith('/') || path.startsWith('/api/')) return '/';
  return path.length > 300 ? path.slice(0, 300) : path;
}

async function hashIp(salt, ip) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(salt),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(ip || 'unknown'));
  return Array.from(new Uint8Array(signature)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class SiteStatsStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ready = null;
  }

  ensureReady() {
    if (!this.ready) {
      this.ready = (async () => {
        this.sql.exec(`
          CREATE TABLE IF NOT EXISTS stats_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS stats_daily (
            day TEXT PRIMARY KEY,
            pv INTEGER NOT NULL DEFAULT 0,
            uv INTEGER NOT NULL DEFAULT 0,
            ips INTEGER NOT NULL DEFAULT 0
          );
          CREATE TABLE IF NOT EXISTS stats_pages (
            day TEXT NOT NULL,
            path TEXT NOT NULL,
            pv INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (day, path)
          );
          CREATE TABLE IF NOT EXISTS stats_visitors (
            day TEXT NOT NULL,
            visitor TEXT NOT NULL,
            PRIMARY KEY (day, visitor)
          );
          CREATE TABLE IF NOT EXISTS stats_ips (
            day TEXT NOT NULL,
            ip TEXT NOT NULL,
            PRIMARY KEY (day, ip)
          );
          CREATE INDEX IF NOT EXISTS stats_visitors_visitor_idx ON stats_visitors (visitor, day);
          CREATE INDEX IF NOT EXISTS stats_ips_ip_idx ON stats_ips (ip, day);
        `);

        const saltRow = this.sql.exec("SELECT value FROM stats_meta WHERE key = 'ip_salt'").toArray()[0];
        if (!saltRow) {
          const bytes = crypto.getRandomValues(new Uint8Array(32));
          const salt = Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('');
          this.sql.exec("INSERT INTO stats_meta (key, value) VALUES ('ip_salt', ?)", salt);
        }
      })().catch((error) => {
        this.ready = null;
        throw error;
      });
    }
    return this.ready;
  }

  async record({ day, path, visitorId, ip }) {
    await this.ensureReady();

    const salt = this.sql.exec("SELECT value FROM stats_meta WHERE key = 'ip_salt'").one().value;
    const ipHash = await hashIp(salt, ip);

    this.sql.exec(
      `INSERT INTO stats_daily (day, pv, uv, ips) VALUES (?, 1, 0, 0)
       ON CONFLICT(day) DO UPDATE SET pv = pv + 1`,
      day
    );
    this.sql.exec(
      `INSERT INTO stats_pages (day, path, pv) VALUES (?, ?, 1)
       ON CONFLICT(day, path) DO UPDATE SET pv = pv + 1`,
      day,
      path
    );

    const visitorExists = this.sql
      .exec('SELECT 1 FROM stats_visitors WHERE day = ? AND visitor = ? LIMIT 1', day, visitorId)
      .toArray().length > 0;
    if (!visitorExists) {
      this.sql.exec('INSERT INTO stats_visitors (day, visitor) VALUES (?, ?)', day, visitorId);
      this.sql.exec('UPDATE stats_daily SET uv = uv + 1 WHERE day = ?', day);
    }

    const ipExists = this.sql
      .exec('SELECT 1 FROM stats_ips WHERE day = ? AND ip = ? LIMIT 1', day, ipHash)
      .toArray().length > 0;
    if (!ipExists) {
      this.sql.exec('INSERT INTO stats_ips (day, ip) VALUES (?, ?)', day, ipHash);
      this.sql.exec('UPDATE stats_daily SET ips = ips + 1 WHERE day = ?', day);
    }
  }

  async summary() {
    await this.ensureReady();

    const today = utcDay();
    const yesterday = shiftDay(today, -1);
    const start7 = shiftDay(today, -6);
    const start30 = shiftDay(today, -29);

    const dailyRow = (day) =>
      this.sql.exec('SELECT pv, uv, ips FROM stats_daily WHERE day = ?', day).toArray()[0] || {
        pv: 0,
        uv: 0,
        ips: 0,
      };

    const rangeRow = (start, end) => {
      const totals = this.sql
        .exec(
          `SELECT COALESCE(SUM(pv), 0) AS pv, COALESCE(SUM(uv), 0) AS uv, COALESCE(SUM(ips), 0) AS ips
           FROM stats_daily WHERE day BETWEEN ? AND ?`,
          start,
          end
        )
        .one();
      const uv = this.sql
        .exec('SELECT COUNT(DISTINCT visitor) AS n FROM stats_visitors WHERE day BETWEEN ? AND ?', start, end)
        .one().n;
      const ips = this.sql
        .exec('SELECT COUNT(DISTINCT ip) AS n FROM stats_ips WHERE day BETWEEN ? AND ?', start, end)
        .one().n;
      return { pv: totals.pv, uv, ips };
    };

    const totalPv = this.sql.exec('SELECT COALESCE(SUM(pv), 0) AS n FROM stats_daily').one().n;
    const totalUv = this.sql.exec('SELECT COUNT(DISTINCT visitor) AS n FROM stats_visitors').one().n;
    const totalIps = this.sql.exec('SELECT COUNT(DISTINCT ip) AS n FROM stats_ips').one().n;

    const topPages = this.sql
      .exec(
        `SELECT path, SUM(pv) AS pv FROM stats_pages
         WHERE day BETWEEN ? AND ? GROUP BY path ORDER BY pv DESC LIMIT 10`,
        start30,
        today
      )
      .toArray();

    const foundDays = new Map(
      this.sql
        .exec('SELECT day, pv, uv, ips FROM stats_daily WHERE day BETWEEN ? AND ? ORDER BY day', start30, today)
        .toArray()
        .map((row) => [row.day, row])
    );
    const daily = [];
    for (let offset = -29; offset <= 0; offset += 1) {
      const day = shiftDay(today, offset);
      const row = foundDays.get(day) || { day, pv: 0, uv: 0, ips: 0 };
      daily.push({ day, pv: row.pv, uv: row.uv, ips: row.ips });
    }

    return {
      generatedAt: new Date().toISOString(),
      today: { ...dailyRow(today), day: today },
      yesterday: { ...dailyRow(yesterday), day: yesterday },
      last7: rangeRow(start7, today),
      last30: rangeRow(start30, today),
      allTime: { pv: totalPv, uv: totalUv, ips: totalIps },
      topPages,
      daily,
    };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/track' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ ok: false }, 400);
      }

      const path = normalizePath(body?.path);
      const userAgent = request.headers.get('user-agent') || '';
      if (path === '/' && body?.path !== '/') {
        return json({ ok: false }, 400);
      }
      if (BOT_PATTERN.test(userAgent) || request.headers.get('purpose') === 'prefetch') {
        return json({ ok: true, skipped: true });
      }

      const cookies = parseCookies(request.headers.get('cookie'));
      let visitorId = cookies[VISITOR_COOKIE];
      if (!isValidVisitorId(visitorId)) visitorId = crypto.randomUUID();

      const ip =
        request.headers.get('cf-connecting-ip') ||
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        '';

      const stub = env.SITE_STATS.getByName('global');
      await stub.record({
        day: utcDay(),
        path,
        visitorId,
        ip,
      });

      const cookie = `${VISITOR_COOKIE}=${visitorId}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`;
      return json({ ok: true }, 200, { 'Set-Cookie': cookie });
    }

    if (url.pathname === '/api/stats' && request.method === 'GET') {
      const stub = env.SITE_STATS.getByName('global');
      return json(await stub.summary());
    }

    if (url.pathname.startsWith('/api/')) {
      return json({ error: 'Not found' }, 404);
    }

    return env.ASSETS.fetch(request);
  },
};
