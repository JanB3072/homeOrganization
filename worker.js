import { DurableObject } from 'cloudflare:workers';

const VISITOR_COOKIE = 'os_vid';
const CATEGORIES = ['home', 'proxy', 'other', 'spider', 'suspect'];
const CATEGORY_PV_COLUMN = {
  home: 'home_pv',
  proxy: 'proxy_pv',
  other: 'other_pv',
  spider: 'spider_pv',
  suspect: 'suspect_pv',
};
const ALL_PV_COLUMNS = ['normal_pv', 'home_pv', 'proxy_pv', 'other_pv', 'spider_pv', 'suspect_pv'];
const SPIDER_PATTERN =
  /(googlebot|bingbot|baiduspider|360spider|sogou|yandexbot|duckduckbot|applebot|slurp|petalbot|bytespider|seznam|naverbot)/i;
const SUSPECT_PATTERN =
  /(ahrefsbot|semrushbot|mj12bot|dotbot|gptbot|ccbot|claudebot|pinterestbot|facebookexternalhit|twitterbot|linkedinbot|bot|crawler|spider|slurp|preview|monitor|python-requests|curl|wget|headless|lighthouse|fetch)/i;
const PROXY_PATTERN =
  /(vpn|proxy|warp|tor network|nordvpn|expressvpn|surfshark|private internet access|cyberghost|protonvpn|tunnelbear|windscribe|mullvad|hide\.me|purevpn|ipvanish|strongvpn|openvpn|ultrasurf|psiphon|v2ray|shadowsocks|anonymiz)/i;
const NON_HOME_PATTERN =
  /(amazon|aws|google cloud|microsoft|azure|digitalocean|ovh|hetzner|linode|vultr|cloudflare|oracle|ibm|alibaba|alicloud|tencent|baidu|meta platforms|facebook|fastly|akamai|leaseweb|contabo|scaleway|hostinger|namecheap|dreamhost|hostgator|bluehost|siteground|hosting|datacenter|data center|vps|colocation|cdn|server farm)/i;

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

function classifyRequest(request) {
  if (request.headers.get('purpose') === 'prefetch') return 'suspect';
  const userAgent = request.headers.get('user-agent') || '';
  if (SPIDER_PATTERN.test(userAgent)) return 'spider';
  if (SUSPECT_PATTERN.test(userAgent)) return 'suspect';
  return 'home';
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
    this.env = env;
    this.sql = ctx.storage.sql;
    this.ready = null;
  }

  columns(table) {
    return this.sql.exec(`PRAGMA table_info(${table})`).toArray().map((row) => row.name);
  }

  rebuildWithCategory(table, keyColumn, hasPv) {
    const temporary = `${table}_v2`;
    const pvDefinition = hasPv ? 'pv INTEGER NOT NULL DEFAULT 0,\n' : '';
    const pvColumns = hasPv ? `${keyColumn}, pv, category` : `${keyColumn}, category`;
    const pvSelect = hasPv ? `${keyColumn}, pv, 'normal'` : `${keyColumn}, 'normal'`;
    this.sql.exec(`
      DROP TABLE IF EXISTS ${temporary};
      CREATE TABLE ${temporary} (
        day TEXT NOT NULL,
        ${keyColumn} TEXT NOT NULL,
        ${pvDefinition}category TEXT NOT NULL DEFAULT 'normal',
        PRIMARY KEY (day, ${keyColumn}, category)
      );
      INSERT INTO ${temporary} (day, ${pvColumns})
      SELECT day, ${pvSelect} FROM ${table};
      DROP TABLE ${table};
      ALTER TABLE ${temporary} RENAME TO ${table};
    `);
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
          CREATE TABLE IF NOT EXISTS stats_ip_classes (
            ip_hash TEXT PRIMARY KEY,
            category TEXT NOT NULL,
            expires_at INTEGER NOT NULL
          );
        `);

        const dailyColumns = this.columns('stats_daily');
        for (const column of ALL_PV_COLUMNS) {
          if (!dailyColumns.includes(column)) {
            this.sql.exec(`ALTER TABLE stats_daily ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
          }
        }

        if (!this.columns('stats_pages').includes('category')) this.rebuildWithCategory('stats_pages', 'path', true);
        if (!this.columns('stats_visitors').includes('category')) this.rebuildWithCategory('stats_visitors', 'visitor', false);
        if (!this.columns('stats_ips').includes('category')) this.rebuildWithCategory('stats_ips', 'ip', false);

        this.sql.exec(`
          CREATE INDEX IF NOT EXISTS stats_pages_category_idx ON stats_pages (category, day);
          CREATE INDEX IF NOT EXISTS stats_visitors_category_idx ON stats_visitors (category, visitor, day);
          CREATE INDEX IF NOT EXISTS stats_ips_category_idx ON stats_ips (category, ip, day);
        `);

        const saltRow = this.sql.exec("SELECT value FROM stats_meta WHERE key = 'ip_salt'").toArray()[0];
        if (!saltRow) {
          const bytes = crypto.getRandomValues(new Uint8Array(32));
          const salt = Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join('');
          this.sql.exec("INSERT INTO stats_meta (key, value) VALUES ('ip_salt', ?)", salt);
        }

        // 第一版分类之前的数据没有类别，统一归为正常访客。
        const backfilled = this.sql.exec("SELECT value FROM stats_meta WHERE key = 'category_backfill_v1'").toArray()[0];
        if (!backfilled) {
          this.sql.exec('UPDATE stats_daily SET normal_pv = pv WHERE normal_pv = 0 AND pv > 0');
          this.sql.exec(
            "INSERT INTO stats_meta (key, value) VALUES ('category_backfill_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
          );
        }

        // 第二版把正常访客拆成家庭网络与其他网络，旧 normal 数据归入家庭网络。
        const homeBackfilled = this.sql.exec("SELECT value FROM stats_meta WHERE key = 'home_category_backfill_v1'").toArray()[0];
        if (!homeBackfilled) {
          this.sql.exec('UPDATE stats_daily SET home_pv = normal_pv WHERE home_pv = 0 AND normal_pv > 0');
          this.sql.exec("UPDATE stats_pages SET category = 'home' WHERE category = 'normal'");
          this.sql.exec("UPDATE stats_visitors SET category = 'home' WHERE category = 'normal'");
          this.sql.exec("UPDATE stats_ips SET category = 'home' WHERE category = 'normal'");
          this.sql.exec(
            "INSERT INTO stats_meta (key, value) VALUES ('home_category_backfill_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
          );
        }
      })().catch((error) => {
        this.ready = null;
        throw error;
      });
    }
    return this.ready;
  }

  async classifyNetwork(ip, organization, asn) {
    await this.ensureReady();

    const heuristic = () => {
      const network = `${organization || ''} ${asn || ''}`;
      if (asn === '13335' || PROXY_PATTERN.test(network)) return 'proxy';
      return NON_HOME_PATTERN.test(network) ? 'other' : 'home';
    };

    if (!ip) return heuristic();

    const salt = this.sql.exec("SELECT value FROM stats_meta WHERE key = 'ip_salt'").one().value;
    const ipHash = await hashIp(salt, ip);
    const now = Date.now();
    const cached = this.sql
      .exec('SELECT category, expires_at FROM stats_ip_classes WHERE ip_hash = ?', ipHash)
      .toArray()[0];
    if (cached && cached.expires_at > now) return cached.category;

    try {
      const key = this.env.PROXYCHECK_KEY ? `?key=${encodeURIComponent(this.env.PROXYCHECK_KEY)}` : '';
      const response = await fetch(`https://proxycheck.io/v3/${encodeURIComponent(ip)}${key}`, {
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return heuristic();

      const payload = await response.json();
      if (payload.status !== 'ok') return heuristic();

      const entry = payload[ip] || Object.values(payload).find((item) => item && typeof item === 'object' && item.detections);
      const detections = entry?.detections || {};
      const networkType = entry?.network?.type || '';

      let category = 'home';
      if (detections.vpn || detections.proxy || detections.tor || detections.anonymous) category = 'proxy';
      else if (detections.scraper) category = 'suspect';
      else if (detections.hosting || /hosting|data center|datacenter/i.test(networkType)) category = 'other';

      const ttl = category === 'proxy' || category === 'suspect' ? 60 * 60 * 1000 : 6 * 60 * 60 * 1000;
      this.sql.exec(
        `INSERT INTO stats_ip_classes (ip_hash, category, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(ip_hash) DO UPDATE SET category = excluded.category, expires_at = excluded.expires_at`,
        ipHash,
        category,
        now + ttl
      );
      return category;
    } catch {
      return heuristic();
    }
  }

  async record({ day, path, visitorId, ip, category }) {
    await this.ensureReady();

    const safeCategory = CATEGORIES.includes(category) ? category : 'home';
    const pvColumn = CATEGORY_PV_COLUMN[safeCategory];
    const salt = this.sql.exec("SELECT value FROM stats_meta WHERE key = 'ip_salt'").one().value;
    const ipHash = await hashIp(salt, ip);

    this.sql.exec(
      `INSERT INTO stats_daily (day, pv, uv, ips, ${pvColumn}) VALUES (?, 1, 0, 0, 1)
       ON CONFLICT(day) DO UPDATE SET pv = pv + 1, ${pvColumn} = ${pvColumn} + 1`,
      day
    );
    this.sql.exec(
      `INSERT INTO stats_pages (day, path, pv, category) VALUES (?, ?, 1, ?)
       ON CONFLICT(day, path, category) DO UPDATE SET pv = pv + 1`,
      day,
      path,
      safeCategory
    );

    const visitorExists = this.sql
      .exec('SELECT 1 FROM stats_visitors WHERE day = ? AND visitor = ? AND category = ? LIMIT 1', day, visitorId, safeCategory)
      .toArray().length > 0;
    if (!visitorExists) {
      this.sql.exec('INSERT INTO stats_visitors (day, visitor, category) VALUES (?, ?, ?)', day, visitorId, safeCategory);
      this.sql.exec('UPDATE stats_daily SET uv = uv + 1 WHERE day = ?', day);
    }

    const ipExists = this.sql
      .exec('SELECT 1 FROM stats_ips WHERE day = ? AND ip = ? AND category = ? LIMIT 1', day, ipHash, safeCategory)
      .toArray().length > 0;
    if (!ipExists) {
      this.sql.exec('INSERT INTO stats_ips (day, ip, category) VALUES (?, ?, ?)', day, ipHash, safeCategory);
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

    const dayCategoryStats = (category, day) => {
      const pvColumn = CATEGORY_PV_COLUMN[category];
      const row = this.sql.exec(`SELECT ${pvColumn} AS n FROM stats_daily WHERE day = ?`, day).toArray()[0];
      const uv = this.sql
        .exec('SELECT COUNT(DISTINCT visitor) AS n FROM stats_visitors WHERE category = ? AND day = ?', category, day)
        .one().n;
      const ips = this.sql
        .exec('SELECT COUNT(DISTINCT ip) AS n FROM stats_ips WHERE category = ? AND day = ?', category, day)
        .one().n;
      return { pv: row?.n ?? 0, uv, ips, day };
    };

    const rangeCategoryStats = (category, start, end) => {
      const pvColumn = CATEGORY_PV_COLUMN[category];
      const pv = this.sql
        .exec(`SELECT COALESCE(SUM(${pvColumn}), 0) AS n FROM stats_daily WHERE day BETWEEN ? AND ?`, start, end)
        .one().n;
      const uv = this.sql
        .exec(
          'SELECT COUNT(DISTINCT visitor) AS n FROM stats_visitors WHERE category = ? AND day BETWEEN ? AND ?',
          category,
          start,
          end
        )
        .one().n;
      const ips = this.sql
        .exec(
          'SELECT COUNT(DISTINCT ip) AS n FROM stats_ips WHERE category = ? AND day BETWEEN ? AND ?',
          category,
          start,
          end
        )
        .one().n;
      return { pv, uv, ips };
    };

    const allCategoryStats = (category) => {
      const pvColumn = CATEGORY_PV_COLUMN[category];
      const pv = this.sql.exec(`SELECT COALESCE(SUM(${pvColumn}), 0) AS n FROM stats_daily`).one().n;
      const uv = this.sql
        .exec('SELECT COUNT(DISTINCT visitor) AS n FROM stats_visitors WHERE category = ?', category)
        .one().n;
      const ips = this.sql
        .exec('SELECT COUNT(DISTINCT ip) AS n FROM stats_ips WHERE category = ?', category)
        .one().n;
      return { pv, uv, ips };
    };

    const categories = {};
    for (const category of CATEGORIES) {
      categories[category] = {
        today: dayCategoryStats(category, today),
        yesterday: dayCategoryStats(category, yesterday),
        last7: rangeCategoryStats(category, start7, today),
        last30: rangeCategoryStats(category, start30, today),
        allTime: allCategoryStats(category),
      };
    }

    const topPages = (category) =>
      this.sql
        .exec(
          `SELECT path, SUM(pv) AS pv FROM stats_pages
           WHERE category = ? AND day BETWEEN ? AND ?
           GROUP BY path ORDER BY pv DESC LIMIT 10`,
          category,
          start30,
          today
        )
        .toArray();

    const foundDays = new Map(
      this.sql
        .exec(
          `SELECT day, pv, home_pv, proxy_pv, other_pv, spider_pv, suspect_pv, uv, ips
           FROM stats_daily WHERE day BETWEEN ? AND ? ORDER BY day`,
          start30,
          today
        )
        .toArray()
        .map((row) => [row.day, row])
    );
    const daily = [];
    for (let offset = -29; offset <= 0; offset += 1) {
      const day = shiftDay(today, offset);
      const row = foundDays.get(day) || {};
      daily.push({
        day,
        pv: row.home_pv ?? 0,
        proxyPv: row.proxy_pv ?? 0,
        otherPv: row.other_pv ?? 0,
        spiderPv: row.spider_pv ?? 0,
        suspectPv: row.suspect_pv ?? 0,
        uv: row.uv ?? 0,
        ips: row.ips ?? 0,
      });
    }

    const totalPv = this.sql.exec('SELECT COALESCE(SUM(pv), 0) AS n FROM stats_daily').one().n;
    const totalUv = this.sql.exec('SELECT COUNT(DISTINCT visitor) AS n FROM stats_visitors').one().n;
    const totalIps = this.sql.exec('SELECT COUNT(DISTINCT ip) AS n FROM stats_ips').one().n;

    return {
      generatedAt: new Date().toISOString(),
      today: categories.home.today,
      yesterday: categories.home.yesterday,
      last7: categories.home.last7,
      last30: categories.home.last30,
      allTime: categories.home.allTime,
      totals: {
        today: dailyRow(today),
        yesterday: dailyRow(yesterday),
        last7: rangeRow(start7, today),
        last30: rangeRow(start30, today),
        allTime: { pv: totalPv, uv: totalUv, ips: totalIps },
      },
      categories,
      topPages: topPages('home'),
      topSpiderPages: topPages('spider'),
      topSuspectPages: topPages('suspect'),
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
      if (path === '/' && body?.path !== '/') {
        return json({ ok: false }, 400);
      }

      const uaCategory = classifyRequest(request);
      const cookies = parseCookies(request.headers.get('cookie'));
      let visitorId = cookies[VISITOR_COOKIE];
      if (!isValidVisitorId(visitorId)) visitorId = crypto.randomUUID();

      const ip =
        request.headers.get('cf-connecting-ip') ||
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        '';

      const stub = env.SITE_STATS.getByName('global');
      let category = uaCategory;
      if (category === 'home' || category === 'other' || category === 'proxy') {
        category = await stub.classifyNetwork(
          ip,
          request.cf?.asOrganization || '',
          request.cf?.asn ? String(request.cf.asn) : ''
        );
      }

      await stub.record({
        day: utcDay(),
        path,
        visitorId,
        ip,
        category,
      });

      const headers =
        category === 'home' || category === 'proxy' || category === 'other'
          ? { 'Set-Cookie': `${VISITOR_COOKIE}=${visitorId}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax` }
          : {};
      return json({ ok: true, category }, 200, headers);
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
