const express = require('express');

process.on('uncaughtException', (err) => console.error('Uncaught Exception:', err));
process.on('unhandledRejection', (reason) => console.error('Unhandled Rejection:', reason));

const app = express();
const port = Number(process.env.PORT) || 6958;

app.set('trust proxy', 1);
app.disable('x-powered-by');

const coords = process.env.CHALLS_JSON
    ? JSON.parse(process.env.CHALLS_JSON)
    : require('./secret_challs.json');

const toLegacyUrlName = (name) => name.replace(/\s/g, '-');
const toFallbackId = (name) => name.toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
const validId = (id) => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);

const challengeRoutes = new Map();
const legacyRoutes = new Map();
const publicData = {};
for (const [comp, challs] of Object.entries(coords)) {
    publicData[comp] = {};
    for (const [name, config] of Object.entries(challs)) {
        if (config.hidden) continue;
        const id = config.id || toFallbackId(name);
        if (!validId(id)) throw new Error(`Invalid challenge id: ${id}`);
        if (challengeRoutes.has(id)) throw new Error(`Duplicate challenge id: ${id}`);
        challengeRoutes.set(id, config);
        legacyRoutes.set(`${comp}-${toLegacyUrlName(name)}`, id);
        publicData[comp][name] = {
            id,
            panoType: config.panoType || 'equirectangular',
            pano: config.pano,
            multiRes: config.multiRes,
            haov: config.haov,
            vaov: config.vaov,
            vOffset: config.vOffset,
            northOffset: config.northOffset,
            radius: config.radius,
        };
    }
}

const resolveChallengeId = (id) => (challengeRoutes.has(id) ? id : legacyRoutes.get(id));

const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self' https://unpkg.com https://cdn.jsdelivr.net https://cdn.pannellum.org",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com https://cdn.pannellum.org",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://tiles.openfreemap.org https://*.openfreemap.org",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
].join('; ');

app.use((req, res, next) => {
    res.set({
        'Content-Security-Policy': CONTENT_SECURITY_POLICY,
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        'Referrer-Policy': 'same-origin',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
    });
    next();
});

app.use('/img/challs', blockDirectDownload);

app.use(express.static(__dirname + '/public/', {
    setHeaders: (res, path) => {
        if (/[\\/]img[\\/]challs[\\/]/.test(path)) {
            res.set('Cache-Control', 'private, max-age=31536000, immutable');
            res.set('Cross-Origin-Resource-Policy', 'same-origin');
        }
    },
}));

app.get('/', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.sendFile(__dirname + '/index.html');
});

app.get('/challs.json', blockDirectDownload, (req, res) => {
    res.set('Cache-Control', 'private, max-age=300');
    res.json(publicData);
});

app.get('/:challengeId', (req, res, next) => {
    const stableId = resolveChallengeId(req.params.challengeId);
    if (!stableId) return next();
    if (stableId !== req.params.challengeId) {
        const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
        return res.redirect(308, `/${stableId}${query}`);
    }
    res.set('Cache-Control', 'private, max-age=300');
    res.sendFile(__dirname + '/chall.html');
});

const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_TIERS = [
    { maxHits: 5, cooldownMs: 15_000 },
    { maxHits: 10, cooldownMs: 30_000 },
    { maxHits: 20, cooldownMs: 60_000 },
];
const RATE_LIMIT_MAX_MS = 120_000;

function cooldownForHits(count) {
    for (const tier of RATE_TIERS) {
        if (count <= tier.maxHits) return tier.cooldownMs;
    }
    return RATE_LIMIT_MAX_MS;
}

const rateLimits = new Map();
const redisUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const redisEnabled = Boolean(redisUrl && redisToken);
let redisWarningLogged = false;
setInterval(() => {
    const cutoff = Date.now() - RATE_WINDOW_MS;
    for (const [ip, entry] of rateLimits) if (entry.last < cutoff) rateLimits.delete(ip);
}, 60_000).unref();

function acquireLocalRateLimit(ip) {
    const now = Date.now();
    let entry = rateLimits.get(ip);
    if (!entry) {
        entry = { last: 0, hits: [] };
        rateLimits.set(ip, entry);
    }

    const windowStart = now - RATE_WINDOW_MS;
    while (entry.hits.length > 0 && entry.hits[0] <= windowStart) entry.hits.shift();

    const cooldown = cooldownForHits(entry.hits.length);

    if (entry.last > 0 && now - entry.last < cooldown) {
        return { allowed: false, retryAfter: Math.ceil((cooldown - (now - entry.last)) / 1000) };
    }

    entry.last = now;
    entry.hits.push(now);
    return { allowed: true, retryAfter: Math.ceil(cooldownForHits(entry.hits.length) / 1000) };
}

async function redisCommand(command) {
    const response = await fetch(redisUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(1500),
        headers: {
            Authorization: `Bearer ${redisToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(command),
    });
    if (!response.ok) throw new Error(`Redis returned HTTP ${response.status}`);
    const payload = await response.json();
    if (payload.error) throw new Error(payload.error);
    return payload.result;
}

function warnRedisFallback(err) {
    if (redisWarningLogged) return;
    console.error('Redis unavailable; using local fallback:', err.message);
    redisWarningLogged = true;
}

async function acquireRateLimit(ip) {
    if (!redisEnabled) return acquireLocalRateLimit(ip);

    try {
        const countKey = `geosint:rate:count:${ip}`;
        const lockKey = `geosint:rate:${ip}`;

        const hitCount = Number(await redisCommand(['GET', countKey])) || 0;
        const cooldown = cooldownForHits(hitCount);

        const acquired = await redisCommand(['SET', lockKey, '1', 'PX', String(cooldown), 'NX']) === 'OK';
        if (!acquired) {
            const ttl = Number(await redisCommand(['PTTL', lockKey]));
            return { allowed: false, retryAfter: Math.ceil((ttl > 0 ? ttl : cooldown) / 1000) };
        }

        const newCount = Number(await redisCommand(['INCR', countKey]));
        await redisCommand(['PEXPIRE', countKey, String(RATE_WINDOW_MS)]);

        return { allowed: true, retryAfter: Math.ceil(cooldownForHits(newCount) / 1000) };
    } catch (err) {
        warnRedisFallback(err);
        return acquireLocalRateLimit(ip);
    }
}

const AUTOMATED_UA = /curl|python|wget|httpie|postman|scrapy|node-fetch|axios|got\/|java\/|libwww|mechanize|phantom|selenium|puppeteer|playwright|headless|aiohttp|urllib|requests\/|http\.client|ruby|perl|go-http|okhttp/i;

function isAutomated(req) {
    const ua = req.get('User-Agent');
    return !ua || AUTOMATED_UA.test(ua);
}

function blockDirectDownload(req, res, next) {
    if (isAutomated(req)) {
        return res.status(403).send('Forbidden');
    }

    const fetchSite = req.get('Sec-Fetch-Site');
    if (fetchSite) {
        if (fetchSite !== 'same-origin') return res.status(403).send('Forbidden');
        return next();
    }

    const referer = req.get('Referer');
    if (!referer) return res.status(403).send('Forbidden');
    try {
        const refOrigin = new URL(referer).origin;
        const ourOrigin = `${req.protocol}://${req.get('Host')}`;
        if (refOrigin !== ourOrigin) return res.status(403).send('Forbidden');
    } catch {
        return res.status(403).send('Forbidden');
    }
    next();
}

function antiAutomation(req, res, next) {
    if (isAutomated(req)) {
        return res.status(403).send('Automated tools are not allowed.');
    }
    if (req.get('X-Requested-With') !== 'XMLHttpRequest') {
        return res.status(403).send('Forbidden');
    }
    next();
}

const isLat = (v) => typeof v === 'number' && Number.isFinite(v) && v >= -90 && v <= 90;
const isLng = (v) => typeof v === 'number' && Number.isFinite(v);

app.post('/:challengeId/submit', express.json({ limit: '1kb' }), antiAutomation, async (req, res, next) => {
    const stableId = resolveChallengeId(req.params.challengeId);
    const config = challengeRoutes.get(stableId);
    if (!config) return next();

    const rateResult = await acquireRateLimit(req.ip);
    if (!rateResult.allowed) {
        res.set('Retry-After', String(rateResult.retryAfter));
        return res.status(429).send(`Too Many Requests. Please wait ${rateResult.retryAfter} seconds.`);
    }

    const body = req.body;
    if (!Array.isArray(body) || body.length !== 2 || !isLat(body[0]) || !isLng(body[1])) {
        return res.status(400).send('Place a marker on the map before submitting.');
    }
    const [guessLat, guessLng] = body;

    if (!verifyToken(guessLat, guessLng, req.get('X-Token'))) {
        return res.status(403).send('Forbidden: Invalid Token');
    }

    const distKm = haversineDistance(guessLat, guessLng, config.lat, config.lng);
    const maxDistKm = (config.radius || 2500) / 1000;

    res.set('Cache-Control', 'no-store');
    if (distKm <= maxDistKm) {
        res.send("Congratulations, you found the location. Here's the flag: " + config.flag);
    } else {
        res.send("Uh oh! That's not the right location.");
    }
});

app.use((req, res) => res.status(404).send('Not found'));

app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
        return res.status(400).send('Bad request');
    }
    console.error(err);
    res.status(500).send('Internal server error');
});

function verifyToken(lat, lng, token) {
    if (!token) return false;
    const expected = Buffer.from('nite-' + (lat + lng) * 1337).toString('base64');
    return token === expected;
}

function haversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = deg2rad(lat2 - lat1);
    const dLon = deg2rad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function deg2rad(deg) {
    return deg * (Math.PI / 180);
}

app.listen(port, () => console.log(`App is listening on port ${port}.`));
