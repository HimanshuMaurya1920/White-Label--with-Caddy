import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import mongoose from 'mongoose';
import { Domain, Item, Tenant, ensureIndexes } from './models.js';

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '100kb' }));

const normalizeHost = (raw) => {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
};

const normalizeOrigin = (raw) => {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/\/+$/, '');
};

const parseList = (raw) =>
  (raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const OWN_HOSTS = new Set(parseList(process.env.OWN_HOSTS).map(normalizeHost));
const OWN_APP_ORIGINS = parseList(process.env.OWN_APP_ORIGIN).map(normalizeOrigin);
const OWN_APP_ORIGIN = OWN_APP_ORIGINS[0] || '';
const OWN_APP_HOSTS = new Set(
  OWN_APP_ORIGINS.map((origin) => {
    try {
      return normalizeHost(new URL(origin).host);
    } catch {
      return '';
    }
  }).filter(Boolean)
);
const PRIMARY_OWN_API_HOST = [...OWN_HOSTS][0] || '';
const PUBLIC_PROTOCOL = (process.env.PUBLIC_PROTOCOL || 'https').trim().replace(/:$/, '');
const PROXY_SECRETS = parseList(process.env.PROXY_SECRET);
const DB_NAME = (process.env.DB_NAME || 'wl_demo').trim();
const MONGODB_URI = process.env.MONGODB_URI;
const PORT = Number(process.env.PORT || 8080);

const OWN_TENANT_NAME = process.env.OWN_TENANT_NAME || 'White-Label Platform';
const OWN_TENANT_COLOR = process.env.OWN_TENANT_COLOR || '#1e3a8a';

// Local disk storage for demo image uploads (no GCS required).
// Note: Cloud Run's local filesystem is ephemeral and per-instance.
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'));
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const EXT_TO_MIME = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};
const IMAGE_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|gif)$/;
const SAFE_TENANT_RE = /^[a-z0-9-]+$/;

function isValidImageKey(key) {
  return typeof key === 'string' && IMAGE_KEY_RE.test(key);
}

function resolveTenantUploadPath(tenantSlug, imageKey = '') {
  if (!SAFE_TENANT_RE.test(tenantSlug)) {
    throw new Error('Invalid tenant slug for upload path');
  }
  const tenantDir = path.resolve(UPLOAD_DIR, tenantSlug);
  if (!tenantDir.startsWith(UPLOAD_DIR + path.sep)) {
    throw new Error('Invalid tenant upload directory');
  }
  if (!imageKey) return tenantDir;
  if (!isValidImageKey(imageKey)) {
    throw new Error('Invalid image key');
  }
  const filePath = path.resolve(tenantDir, imageKey);
  if (!filePath.startsWith(tenantDir + path.sep)) {
    throw new Error('Invalid upload file path');
  }
  return filePath;
}

function matchesImageMagicBytes(buf, ext) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (ext === 'jpg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (ext === 'png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (ext === 'gif') {
    return buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38;
  }
  if (ext === 'webp') {
    return (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

async function deleteLocalImageBestEffort(tenantSlug, imageKey) {
  if (!isValidImageKey(imageKey)) return;
  try {
    const filePath = resolveTenantUploadPath(tenantSlug, imageKey);
    await fs.unlink(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.error('Failed to delete local image:', err.message);
    }
  }
}

function hydrateItem(doc, apiUrl) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  obj.imageUrl =
    obj.imageKey && isValidImageKey(obj.imageKey) && apiUrl
      ? `${apiUrl.replace(/\/+$/, '')}/api/uploads/${obj.imageKey}`
      : '';
  return obj;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hasValidProxySecret(req) {
  const provided = (req.get('x-proxy-secret') || '').trim();
  if (!provided || PROXY_SECRETS.length === 0) return false;
  return PROXY_SECRETS.some((secret) => safeEqual(provided, secret));
}

function buildOwnTenantInfo(host, role = 'api') {
  const apiHost = role === 'api' ? host : PRIMARY_OWN_API_HOST;
  const appOrigin =
    OWN_APP_ORIGIN || (role === 'app' ? `${PUBLIC_PROTOCOL}://${host}` : '');
  const peerHost =
    role === 'app'
      ? PRIMARY_OWN_API_HOST
      : [...OWN_APP_HOSTS][0] || '';

  return {
    tenant: 'own',
    name: OWN_TENANT_NAME,
    color: OWN_TENANT_COLOR,
    host,
    role,
    peerHost,
    apiUrl: apiHost ? `${PUBLIC_PROTOCOL}://${apiHost}` : '',
    appOrigin,
    allowedOrigin: appOrigin,
    allowedOrigins: OWN_APP_ORIGINS.length > 0 ? OWN_APP_ORIGINS : appOrigin ? [appOrigin] : [],
    status: 'active',
  };
}

// Health check for Cloud Run & local probes (no host/secret check required)
app.get('/healthz', (_req, res) => {
  const connected = mongoose.connection.readyState === 1;
  res.status(connected ? 200 : 503).json({
    status: connected ? 'ok' : 'unhealthy',
    db: connected ? 'connected' : 'disconnected',
  });
});

// Used by Caddy's on_demand_tls `ask` endpoint (via 127.0.0.1:5555/check) AND wl-web SSR
app.get('/api/tenant', async (req, res, next) => {
  try {
    if (!hasValidProxySecret(req)) {
      return res.status(403).json({ error: 'Forbidden: bad proxy secret' });
    }

    if (Array.isArray(req.query.domain)) {
      return res.status(400).json({ error: 'only one domain query parameter is allowed' });
    }
    const domain = normalizeHost(
      String(req.query.domain || req.get('x-customer-host') || '')
    );
    if (!domain) {
      return res.status(400).json({ error: 'domain query parameter is required' });
    }

    if (OWN_APP_HOSTS.has(domain)) {
      return res.json(buildOwnTenantInfo(domain, 'app'));
    }
    if (OWN_HOSTS.has(domain)) {
      return res.json(buildOwnTenantInfo(domain, 'api'));
    }

    const domainDoc = await Domain.findOne({ host: domain, status: 'active' }).lean();
    if (!domainDoc) {
      return res.status(404).json({ error: 'domain not active' });
    }

    const tenantDoc = await Tenant.findOne({ slug: domainDoc.tenantSlug }).lean();
    if (!tenantDoc) {
      return res.status(404).json({ error: 'tenant not found' });
    }

    const appHost = domainDoc.role === 'app' ? domainDoc.host : domainDoc.peerHost;
    const apiHost = domainDoc.role === 'api' ? domainDoc.host : domainDoc.peerHost;
    const appOrigin = `${PUBLIC_PROTOCOL}://${appHost}`;

    return res.json({
      tenant: tenantDoc.slug,
      name: tenantDoc.name,
      color: tenantDoc.color,
      host: domainDoc.host,
      role: domainDoc.role,
      peerHost: domainDoc.peerHost,
      apiUrl: `${PUBLIC_PROTOCOL}://${apiHost}`,
      appOrigin,
      allowedOrigin: appOrigin,
      status: domainDoc.status,
    });
  } catch (err) {
    next(err);
  }
});

// Tenant resolution + CORS enforcement for all other routes
app.use(async (req, res, next) => {
  try {
    const rawCustomerHost = req.get('x-customer-host');
    const hostHeader = normalizeHost(req.get('host') || '');

    if (rawCustomerHost !== undefined) {
      if (!hasValidProxySecret(req)) {
        return res.status(403).json({ error: 'Forbidden: bad proxy secret' });
      }

      const customerHost = normalizeHost(rawCustomerHost);
      if (!customerHost) {
        return res.status(400).json({ error: 'Empty X-Customer-Host header' });
      }

      if (!/^api\./i.test(customerHost)) {
        return res.status(404).json({ error: 'not an API domain' });
      }

      const domainDoc = await Domain.findOne({
        host: customerHost,
        role: 'api',
        status: 'active',
      }).lean();

      if (!domainDoc) {
        return res.status(404).json({ error: 'Domain not active' });
      }

      const tenantDoc = await Tenant.findOne({ slug: domainDoc.tenantSlug }).lean();
      if (!tenantDoc) {
        return res.status(404).json({ error: 'Tenant not found' });
      }

      const appOrigin = `${PUBLIC_PROTOCOL}://${domainDoc.peerHost}`;
      req.tenant = {
        tenant: tenantDoc.slug,
        name: tenantDoc.name,
        color: tenantDoc.color,
        host: hostHeader,
        customerHost,
        apiUrl: `${PUBLIC_PROTOCOL}://${customerHost}`,
        allowedOrigin: appOrigin,
        allowedOrigins: [normalizeOrigin(appOrigin)],
      };
    } else {
      if (!OWN_HOSTS.has(hostHeader)) {
        return res.status(403).json({ error: 'Forbidden: unknown host' });
      }
      const own = buildOwnTenantInfo(hostHeader, 'api');
      req.tenant = {
        tenant: own.tenant,
        name: own.name,
        color: own.color,
        host: hostHeader,
        customerHost: null,
        apiUrl: own.apiUrl,
        allowedOrigin: own.allowedOrigin,
        allowedOrigins: own.allowedOrigins,
      };
    }

    const reqOrigin = normalizeOrigin(req.get('origin') || '');
    const allowedOrigins = req.tenant.allowedOrigins || [];
    res.setHeader('Vary', 'Origin');

    if (reqOrigin && allowedOrigins.includes(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', req.get('origin'));
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    }

    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }

    next();
  } catch (err) {
    next(err);
  }
});

// Debug endpoint (remove before real production use; kept for PDF section 9 checks)
app.get('/api/debug', (req, res) => {
  res.json({
    host: req.tenant.host,
    customerHost: req.tenant.customerHost,
    tenant: req.tenant.tenant,
    name: req.tenant.name,
    color: req.tenant.color,
    allowedOrigin: req.tenant.allowedOrigin,
    visitorIp: (req.tenant.customerHost && req.get('x-customer-ip')) || req.ip,
    storage: 'local',
  });
});

// Local disk image upload endpoint (raw binary body, tenant-isolated folder)
app.post(
  '/api/uploads',
  express.raw({
    type: Object.keys(MIME_TO_EXT),
    limit: MAX_UPLOAD_BYTES,
  }),
  async (req, res, next) => {
    try {
      const contentType = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const ext = MIME_TO_EXT[contentType];
      if (!ext) {
        return res.status(400).json({ error: 'Only JPEG, PNG, WebP, and GIF images are allowed' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'Image body is required' });
      }
      if (req.body.length > MAX_UPLOAD_BYTES) {
        return res.status(413).json({ error: 'Image must be 5 MB or smaller' });
      }
      if (!matchesImageMagicBytes(req.body, ext)) {
        return res.status(400).json({ error: 'Uploaded file contents do not match image type' });
      }

      const imageKey = `${crypto.randomUUID()}.${ext}`;
      const tenantDir = resolveTenantUploadPath(req.tenant.tenant);
      const filePath = resolveTenantUploadPath(req.tenant.tenant, imageKey);

      await fs.mkdir(tenantDir, { recursive: true });
      await fs.writeFile(filePath, req.body, { flag: 'wx' });

      res.status(201).json({
        imageKey,
        imageUrl: `${req.tenant.apiUrl.replace(/\/+$/, '')}/api/uploads/${imageKey}`,
      });
    } catch (err) {
      next(err);
    }
  }
);

// Serve uploaded images strictly scoped to the resolved tenant
app.get('/api/uploads/:imageKey', async (req, res, next) => {
  try {
    const { imageKey } = req.params;
    if (!isValidImageKey(imageKey)) {
      return res.status(400).json({ error: 'Invalid image key' });
    }
    const ext = path.extname(imageKey).slice(1).toLowerCase();
    const mime = EXT_TO_MIME[ext];
    if (!mime) {
      return res.status(400).json({ error: 'Invalid image type' });
    }

    const filePath = resolveTenantUploadPath(req.tenant.tenant, imageKey);
    const data = await fs.readFile(filePath);
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(data);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return res.status(404).json({ error: 'Image not found' });
    }
    next(err);
  }
});

// Tenant-scoped CRUD items (referencing local-storage imageKey)
app.get('/api/items', async (req, res, next) => {
  try {
    const items = await Item.find({ tenantSlug: req.tenant.tenant })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json(items.map((item) => hydrateItem(item, req.tenant.apiUrl)));
  } catch (err) {
    next(err);
  }
});

app.post('/api/items', async (req, res, next) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const value = typeof req.body?.value === 'string' ? req.body.value.trim() : '';
    const imageKey = typeof req.body?.imageKey === 'string' ? req.body.imageKey.trim() : '';

    if (!name) return res.status(400).json({ error: 'Name is required' });
    if (name.length > 120 || value.length > 500) {
      return res.status(400).json({ error: 'Input exceeds max length' });
    }
    if (imageKey && !isValidImageKey(imageKey)) {
      return res.status(400).json({ error: 'Invalid imageKey' });
    }

    const item = await Item.create({
      tenantSlug: req.tenant.tenant,
      name,
      value,
      imageKey,
    });
    res.status(201).json(hydrateItem(item, req.tenant.apiUrl));
  } catch (err) {
    next(err);
  }
});

app.put('/api/items/:id', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const value = typeof req.body?.value === 'string' ? req.body.value.trim() : '';
    const hasImageKey = req.body?.imageKey !== undefined;
    const imageKey = typeof req.body?.imageKey === 'string' ? req.body.imageKey.trim() : '';

    if (!name) return res.status(400).json({ error: 'Name is required' });
    if (name.length > 120 || value.length > 500) {
      return res.status(400).json({ error: 'Input exceeds max length' });
    }
    if (hasImageKey && imageKey && !isValidImageKey(imageKey)) {
      return res.status(400).json({ error: 'Invalid imageKey' });
    }

    const existing = await Item.findOne({
      _id: req.params.id,
      tenantSlug: req.tenant.tenant,
    });
    if (!existing) return res.status(404).json({ error: 'Not found' });

    const oldImageKey = existing.imageKey || '';
    existing.name = name;
    if (req.body?.value !== undefined) existing.value = value;
    if (hasImageKey) existing.imageKey = imageKey;
    await existing.save();

    if (hasImageKey && oldImageKey && oldImageKey !== imageKey) {
      await deleteLocalImageBestEffort(req.tenant.tenant, oldImageKey);
    }

    res.json(hydrateItem(existing, req.tenant.apiUrl));
  } catch (err) {
    next(err);
  }
});

app.delete('/api/items/:id', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }
    const deleted = await Item.findOneAndDelete({
      _id: req.params.id,
      tenantSlug: req.tenant.tenant,
    });
    if (!deleted) return res.status(404).json({ error: 'Not found' });
    if (deleted.imageKey) {
      await deleteLocalImageBestEffort(req.tenant.tenant, deleted.imageKey);
    }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large (max 5 MB for images)' });
  }
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

if (!MONGODB_URI) {
  console.error('MONGODB_URI environment variable is required');
  process.exit(1);
}

const server = app.listen(PORT, async () => {
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  console.log(`wl-api listening on :${PORT} (db=${DB_NAME}, protocol=${PUBLIC_PROTOCOL}, uploads=${UPLOAD_DIR})`);
});

const shutdown = (signal) => {
  console.log(`${signal} received; shutting down wl-api`);
  server.close(async () => {
    await mongoose.connection.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

mongoose
  .connect(MONGODB_URI, { dbName: DB_NAME, serverSelectionTimeoutMS: 10_000 })
  .then(async () => {
    await ensureIndexes();
    console.log('wl-api connected to MongoDB and ensured indexes');
  })
  .catch((err) => {
    console.error('MongoDB connection failed:', err.message);
    server.close(() => process.exit(1));
  });
