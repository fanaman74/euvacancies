'use strict';

require('dotenv').config();

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { initDb, query, getPool } = require('./src/db');
const { runSync, getLastSync, waitForSync } = require('./src/sync');
const { startScheduler, stopScheduler, getScheduleInfo, TIMEZONE } = require('./src/scheduler');
const europeMap = require('./src/europe-map.json');
const { isRoundupTitle, postTitleText } = require('./src/parser');
const { linkedinSearch } = require('./src/linkedin-search');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(compression());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: isProduction ? '10m' : 0,
  etag: true,
}));

const CATEGORY_CLASS = {
  'Contract Agents': 'contract',
  Assistants: 'assistant',
  Administrators: 'administrator',
};

function todayInLondon() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function parseDateOnly(value) {
  if (!value) return null;
  return new Date(`${String(value).slice(0, 10)}T00:00:00Z`);
}

function daysUntil(value, today) {
  const target = parseDateOnly(value);
  const base = parseDateOnly(today);
  if (!target || !base) return null;
  return Math.round((target - base) / 86_400_000);
}

function deadlineStatus(job, today) {
  if (!job.deadline_date) return 'rolling';
  const days = daysUntil(job.deadline_date, today);
  if (days < 0) return 'closed';
  if (days === 0) return 'today';
  if (days <= 7) return 'soon';
  return 'open';
}

function deadlineLabel(job, today) {
  if (!job.deadline_date) return 'Rolling';
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parseDateOnly(job.deadline_date));
}

function relativeDeadline(job, today) {
  if (!job.deadline_date) return 'Open until filled';
  const days = daysUntil(job.deadline_date, today);
  if (days < -1) return `${Math.abs(days)} days ago`;
  if (days === -1) return 'Closed yesterday';
  if (days === 0) return 'Last day to apply';
  if (days === 1) return 'Closes tomorrow';
  return `${days} days left`;
}

function moneyShort(value) {
  if (value === null || value === undefined) return '';
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  if (number >= 1000) {
    const compact = (number / 1000).toFixed(1).replace(/\.0$/, '');
    return `€${compact}k`;
  }
  return `€${Math.round(number)}`;
}

function salaryShort(job) {
  if (job.salary_min && job.salary_max && Number(job.salary_max) > Number(job.salary_min)) {
    return `${moneyShort(job.salary_min)}–${moneyShort(job.salary_max)}`;
  }
  if (job.salary_min) return moneyShort(job.salary_min);
  return 'Not listed';
}

function formatSyncTime(date, timezone = TIMEZONE) {
  if (!date) return 'Not yet';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(date));
}

function formatEditionDate(date) {
  if (!date) return '';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(date));
}

function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

async function buildSiteData() {
  const today = todayInLondon();
  const [jobsResult, lastSyncResult, lastSuccessResult] = await Promise.all([
    query(
      `SELECT id, fingerprint, title, agency, agency_short, location_city, location_country, country_code,
              flag, contract_type, grade, category, salary_summary, salary_min, salary_max,
              deadline_date, deadline_text, indefinite_contract, apply_url, source_post_id,
              source_post_title, source_post_url, source_published_at, first_seen_at, last_seen_at, times_seen
       FROM jobs
       ORDER BY (deadline_date IS NOT NULL AND deadline_date < $1::date),
                source_published_at DESC NULLS LAST,
                title ASC`,
      [today],
    ),
    getLastSync(),
    query(
      `SELECT id, finished_at, duration_ms, posts_scanned, jobs_found, inserted, updated, duplicates_skipped
       FROM sync_runs WHERE status = 'success'
       ORDER BY finished_at DESC NULLS LAST LIMIT 1`,
    ),
  ]);

  const jobs = jobsResult.rows.filter((job) => !isRoundupTitle(job.title)).map((storedJob) => {
    const job = { ...storedJob, title: postTitleText(storedJob.title), source_post_title: postTitleText(storedJob.source_post_title) };
    const status = deadlineStatus(job, today);
    return {
      ...job,
      status,
      statusLabel: status === 'closed'
        ? 'Closed'
        : status === 'today'
          ? 'Closes today'
          : status === 'soon'
            ? 'Closing soon'
            : status === 'rolling'
              ? 'Rolling'
              : 'Open',
      categoryClass: CATEGORY_CLASS[job.category] || 'other',
      deadlineLabel: deadlineLabel(job, today),
      deadlineRelative: relativeDeadline(job, today),
      salaryShort: salaryShort(job),
      searchText: [
        job.title,
        job.agency,
        job.agency_short,
        job.location_city,
        job.location_country,
        job.grade,
        job.contract_type,
        job.category,
      ].join(' ').toLowerCase(),
    };
  });

  const stats = {
    total: jobs.length,
    open: jobs.filter((job) => job.status !== 'closed').length,
    closing: jobs.filter((job) => job.status === 'today' || job.status === 'soon').length,
    closed: jobs.filter((job) => job.status === 'closed').length,
    countries: new Set(jobs.map((job) => job.country_code).filter(Boolean)).size,
    editions: new Set(jobs.map((job) => job.source_post_id).filter((id) => id != null).map(String)).size,
  };
  const editions = new Map();
  for (const job of jobs) {
    if (job.source_post_id == null) continue;
    const key = String(job.source_post_id);
    if (!editions.has(key)) editions.set(key, { source_post_id: job.source_post_id, source_post_title: job.source_post_title, source_post_url: job.source_post_url, source_published_at: job.source_published_at, jobs: 0 });
    editions.get(key).jobs += 1;
  }
  const latestEdition = [...editions.values()].sort((a, b) => new Date(b.source_published_at || 0) - new Date(a.source_published_at || 0))[0] || null;
  const lastSync = lastSyncResult;
  const lastSuccess = lastSuccessResult.rows[0] || null;
  const schedule = getScheduleInfo();

  const categoryCounts = {
    all: jobs.length,
    contract: jobs.filter((job) => job.category === 'Contract Agents').length,
    assistant: jobs.filter((job) => job.category === 'Assistants').length,
    administrator: jobs.filter((job) => job.category === 'Administrators').length,
  };

  const locations = [...new Map(
    jobs
      .filter((job) => job.location_country)
      .map((job) => [job.location_country, { country: job.location_country, code: job.country_code, flag: job.flag }]),
  ).values()].sort((a, b) => a.country.localeCompare(b.country));

  const liveJobs = jobs.filter((job) => job.status !== 'closed');

  const mapCityKey = (value) => String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\s-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

  const mapGroups = new Map();
  for (const job of jobs) {
    if (!job.country_code) continue;
    if (!mapGroups.has(job.country_code)) {
      mapGroups.set(job.country_code, {
        code: job.country_code,
        country: job.location_country,
        flag: job.flag,
        total: 0,
        open: 0,
        cities: new Map(),
        weights: new Map(),
      });
    }
    const group = mapGroups.get(job.country_code);
    group.total += 1;
    if (job.status !== 'closed') group.open += 1;

    const city = (job.location_city || '').trim();
    if (city) {
      group.cities.set(city, (group.cities.get(city) || 0) + 1);
      const coordinate = europeMap.cityPoints[mapCityKey(city)];
      if (coordinate) {
        const key = `${coordinate.x},${coordinate.y}`;
        const weight = group.weights.get(key) || { ...coordinate, count: 0 };
        weight.count += 1;
        group.weights.set(key, weight);
      }
    }
  }

  const mapPoints = [...mapGroups.values()]
    .map((group) => {
      let point = null;
      if (group.weights.size) {
        const coordinates = [...group.weights.values()];
        const weightTotal = coordinates.reduce((sum, item) => sum + item.count, 0);
        point = {
          x: coordinates.reduce((sum, item) => sum + item.x * item.count, 0) / weightTotal,
          y: coordinates.reduce((sum, item) => sum + item.y * item.count, 0) / weightTotal,
        };
      } else {
        point = europeMap.countryPoints[group.code] || null;
      }
      if (!point) return null;
      return {
        code: group.code,
        country: group.country,
        flag: group.flag,
        total: group.total,
        open: group.open,
        x: Math.round(point.x * 10) / 10,
        y: Math.round(point.y * 10) / 10,
        cities: [...group.cities.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name),
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.total - a.total || a.country.localeCompare(b.country));

  const mapCountryCodes = new Set(mapPoints.map((point) => point.code));
  const latestId = latestEdition ? String(latestEdition.source_post_id) : '';
  const featuredJobs = liveJobs
    .filter((job) => latestId && String(job.source_post_id) === latestId)
    .slice(0, 3);
  for (const job of liveJobs) {
    if (featuredJobs.length >= 3) break;
    if (!featuredJobs.includes(job)) featuredJobs.push(job);
  }

  const checkDate = lastSuccess?.finished_at ? new Date(lastSuccess.finished_at) : null;
  const lastCheckDay = checkDate
    ? new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, day: '2-digit' }).format(checkDate)
    : '—';
  const lastCheckMonth = checkDate
    ? new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, month: 'short', year: 'numeric' }).format(checkDate)
    : 'not yet';

  return {
    today,
    jobs,
    featuredJobs: featuredJobs.slice(0, 3),
    lastCheckDay,
    lastCheckMonth,
    stats,
    latestEdition,
    lastSync,
    lastSuccess,
    schedule,
    categoryCounts,
    locations,
    europeMap,
    mapPoints,
    mapCountryCodes,
    formatSyncTime,
    formatEditionDate,
    safeJson,
    categoryClass: CATEGORY_CLASS,
  };
}

// Rendering reads every stored job, so share one result across requests for a short time.
const SITE_DATA_TTL_MS = 60_000;
let siteDataCache = null;

function loadSiteData() {
  const today = todayInLondon();
  if (siteDataCache && siteDataCache.today === today && Date.now() - siteDataCache.at < SITE_DATA_TTL_MS) {
    return siteDataCache.promise;
  }
  const promise = buildSiteData();
  siteDataCache = { at: Date.now(), today, promise };
  promise.catch(() => {
    if (siteDataCache?.promise === promise) siteDataCache = null;
  });
  return promise;
}

function clearSiteDataCache() {
  siteDataCache = null;
}

function secretMatches(provided, expected) {
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

app.get('/', async (req, res, next) => {
  try {
    const data = await loadSiteData();
    res.render('index', {
      ...data,
      pageTitle: 'EU EMPLOYMENT — The Vacancy Register',
      pageDescription: 'A source-linked, deduplicated register of EU institution and agency vacancies, checked every morning at 09:00 Europe/London.',
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/linkedin/search', linkedinSearch);

app.get('/healthz', async (req, res) => {
  try {
    await query('SELECT 1');
    res.json({ ok: true, time: new Date().toISOString() });
  } catch (error) {
    console.error('[healthz]', error);
    res.status(503).json({ ok: false, error: isProduction ? 'Database unavailable' : error.message });
  }
});

app.get('/api/jobs', async (req, res, next) => {
  try {
    const data = await loadSiteData();
    res.json({
      updatedAt: new Date().toISOString(),
      stats: data.stats,
      latestEdition: data.latestEdition,
      lastSync: data.lastSync,
      nextSync: data.schedule.nextRun,
      count: data.jobs.length,
      jobs: data.jobs,
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/sync', async (req, res, next) => {
  try {
    const [lastSync, lastSuccessResult] = await Promise.all([
      getLastSync(),
      query(
        `SELECT id, finished_at, duration_ms, posts_scanned, jobs_found, inserted, updated, duplicates_skipped
         FROM sync_runs WHERE status = 'success'
         ORDER BY finished_at DESC NULLS LAST LIMIT 1`,
      ),
    ]);
    const schedule = getScheduleInfo();
    res.json({
      lastSync,
      lastSuccess: lastSuccessResult.rows[0] || null,
      nextRun: schedule.nextRun,
      schedule: { expression: schedule.expression, timezone: schedule.timezone },
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/sync', async (req, res, next) => {
  const secret = process.env.SYNC_SECRET;
  if (!secret) {
    res.status(404).json({ error: 'Manual sync endpoint is disabled. Set SYNC_SECRET to enable it.' });
    return;
  }
  const authorization = req.get('authorization') || '';
  if (!secretMatches(authorization, `Bearer ${secret}`)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const result = await runSync({ trigger: 'manual' });
    clearSiteDataCache();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

app.use((req, res) => {
  res.status(404).render('404', { pageTitle: 'Page not found — EU EMPLOYMENT' });
});

app.use((error, req, res, next) => {
  console.error('[server]', error);
  if (req.path.startsWith('/api/')) {
    res.status(500).json({ error: isProduction ? 'Internal server error' : error.message });
    return;
  }
  res.status(500).render('error', {
    pageTitle: 'Wire interrupted — EU EMPLOYMENT',
    message: isProduction ? 'The vacancy desk could not reach its database. Please try again shortly.' : error.message,
  });
});

async function boot() {
  await initDb();
  const { rows } = await query('SELECT COUNT(*)::int AS count FROM jobs');
  const lastSuccess = await query(
    "SELECT finished_at FROM sync_runs WHERE status = 'success' ORDER BY finished_at DESC NULLS LAST LIMIT 1",
  );
  const lastFinished = lastSuccess.rows[0]?.finished_at ? new Date(lastSuccess.rows[0].finished_at).getTime() : 0;
  const stale = !lastFinished || Date.now() - lastFinished > 20 * 60 * 60 * 1000;

  startScheduler({ onComplete: clearSiteDataCache });

  if (rows[0].count === 0 || stale) {
    console.log('[boot] vacancy ledger is empty or stale; starting a sync');
    runSync({ trigger: 'startup' }).then(clearSiteDataCache).catch((error) => console.error('[boot] initial sync failed', error));
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[server] The Vacancy Desk listening on http://0.0.0.0:${PORT}`);
    console.log(`[server] daily sync ${getScheduleInfo().expression} ${getScheduleInfo().timezone}`);
  });

  const shutdown = async (signal) => {
    console.log(`[server] ${signal} received; shutting down`);
    stopScheduler();
    setTimeout(() => process.exit(1), 25_000).unref();
    server.close(async () => {
      // Let a running sync finish so its run is recorded and the advisory lock released.
      await waitForSync();
      const { closeDb } = require('./src/db');
      await closeDb().catch(() => {});
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

boot().catch(async (error) => {
  console.error('[boot] fatal', error);
  await getPool().end().catch(() => {});
  process.exit(1);
});
