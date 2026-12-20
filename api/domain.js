import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import { Domain, Tenant, ensureIndexes } from './src/models.js';

const MONGODB_URI = process.env.MONGODB_URI;
const DB_NAME = (process.env.DB_NAME || 'wl_demo').trim();
const TARGET_DOMAIN = (
  process.env.TARGET_DOMAIN ||
  (process.env.ORIGIN_DOMAIN ? `caddy.${process.env.ORIGIN_DOMAIN}` : 'caddy.localhost')
)
  .trim()
  .toLowerCase()
  .replace(/\.$/, '');

const normalizeHost = (raw) =>
  String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');

const usage = () => {
  console.log(`Usage:
  node domain.js list
  node domain.js tenant <slug> <name> <color>
  node domain.js add <slug> <appHost> <apiHost>
  node domain.js verify <slug> <appHost> [--skip-dns]
  node domain.js suspend <slug> <appHost>
  node domain.js remove <slug> <appHost>`);
};

async function checkHostOwnership(doc) {
  const cnameMatches = async () => {
    try {
      const records = await dns.resolveCname(doc.host);
      return records.some((r) => normalizeHost(r) === doc.cnameTarget);
    } catch {
      return false;
    }
  };

  const txtMatches = async () => {
    try {
      const records = await dns.resolveTxt(doc.host);
      return records.some((chunks) => chunks.join('').trim() === doc.txtToken);
    } catch {
      return false;
    }
  };

  const [cnameOk, txtOk] = await Promise.all([cnameMatches(), txtMatches()]);
  return { ok: cnameOk || txtOk, cnameOk, txtOk };
}

async function cmdList() {
  const rows = await Domain.find().sort({ tenantSlug: 1, role: -1, host: 1 }).lean();
  if (rows.length === 0) {
    console.log('No domains configured yet.');
    return;
  }
  console.table(
    rows.map((r) => ({
      tenant: r.tenantSlug,
      role: r.role,
      host: r.host,
      status: r.status,
      peer: r.peerHost,
      cnameTarget: r.cnameTarget,
    }))
  );
}

async function cmdTenant(slugRaw, name, color) {
  const slug = String(slugRaw || '').trim().toLowerCase();
  if (!slug || !name || !color) {
    throw new Error('tenant requires <slug> <name> <color>');
  }
  if (!/^#[0-9a-fA-F]{3,8}$/.test(color)) {
    throw new Error(`Color must be a hex value like #b91c1c (got "${color}")`);
  }

  const existing = await Tenant.findOne({ slug });
  if (existing) {
    existing.name = name;
    existing.color = color;
    await existing.save();
    console.log(`Updated tenant ${existing.slug} (kept code ${existing.code})`);
    return;
  }

  const code = `t-${crypto.randomBytes(4).toString('hex')}`;
  const created = await Tenant.create({ slug, name, color, code });
  console.log(`Created tenant ${created.slug} (code ${created.code}, target ${created.code}.${TARGET_DOMAIN})`);
}

async function cmdAdd(slugRaw, appRaw, apiRaw) {
  const slug = String(slugRaw || '').trim().toLowerCase();
  const appHost = normalizeHost(appRaw);
  const apiHost = normalizeHost(apiRaw);

  if (!slug || !appHost || !apiHost) {
    throw new Error('add requires <slug> <appHost> <apiHost>');
  }
  if (/^api\./i.test(appHost)) {
    throw new Error(`App domain must NOT start with "api.": ${appHost}`);
  }
  if (!/^api\./i.test(apiHost)) {
    throw new Error(`API domain MUST start with "api.": ${apiHost}`);
  }
  if (appHost === apiHost) {
    throw new Error('App and API domains must be different');
  }

  const tenant = await Tenant.findOne({ slug }).lean();
  if (!tenant) {
    throw new Error(`Unknown tenant "${slug}". Create it first with: node domain.js tenant ${slug} "<name>" "<color>"`);
  }

  const cnameTarget = `${tenant.code}.${TARGET_DOMAIN}`;
  // Never mutate an already-active domain's peerHost/CORS origin on an unverified add
  const activeExisting = await Domain.find({
    tenantSlug: slug,
    host: { $in: [appHost, apiHost] },
    status: 'active',
  }).lean();
  for (const doc of activeExisting) {
    const expectedPeer = doc.host === appHost ? apiHost : appHost;
    if (doc.peerHost !== expectedPeer) {
      throw new Error(
        `Domain ${doc.host} is already active paired with ${doc.peerHost}. Remove it before re-pairing.`
      );
    }
  }

  const upsertPair = async (host, role, peerHost) => {
    const existing = await Domain.findOne({ tenantSlug: slug, host });
    const txtToken = existing?.txtToken || `wl-verify=${crypto.randomBytes(12).toString('hex')}`;
    const doc = await Domain.findOneAndUpdate(
      { tenantSlug: slug, host },
      {
        $set: { role, peerHost, cnameTarget, txtToken },
        $setOnInsert: { status: 'pending', verifiedAt: null },
      },
      { upsert: true, new: true }
    );
    return doc;
  };

  const appDoc = await upsertPair(appHost, 'app', apiHost);
  const apiDoc = await upsertPair(apiHost, 'api', appHost);

  console.log(`\nAdded domains for tenant "${slug}" (${tenant.name}):\n`);
  console.log(`CNAME records (both point to the SAME target):`);
  console.log(`  ${appDoc.host}  CNAME  ${cnameTarget}`);
  console.log(`  ${apiDoc.host}  CNAME  ${cnameTarget}`);
  console.log(`\nAlternative TXT records (use while migrating a live domain before switching CNAME):`);
  console.log(`  ${appDoc.host}  TXT    "${appDoc.txtToken}"`);
  console.log(`  ${apiDoc.host}  TXT    "${apiDoc.txtToken}"`);
  console.log(`\nNext step: node domain.js verify ${slug} ${appDoc.host}\n`);
}

async function cmdVerify(slugRaw, appRaw, flags) {
  const slug = String(slugRaw || '').trim().toLowerCase();
  const appHost = normalizeHost(appRaw);
  const skipDns = flags.includes('--skip-dns');

  if (!slug || !appHost) {
    throw new Error('verify requires <slug> <appHost> [--skip-dns]');
  }

  const appDoc = await Domain.findOne({ tenantSlug: slug, host: appHost, role: 'app' });
  if (!appDoc) {
    throw new Error(`No app domain "${appHost}" found for tenant "${slug}"`);
  }
  const apiDoc = await Domain.findOne({ tenantSlug: slug, host: appDoc.peerHost, role: 'api' });
  if (!apiDoc) {
    throw new Error(`Paired API domain "${appDoc.peerHost}" not found for tenant "${slug}"`);
  }

  // Prevent stealing an already-active domain owned by a different tenant
  const conflict = await Domain.findOne({
    host: { $in: [appDoc.host, apiDoc.host] },
    status: 'active',
    tenantSlug: { $ne: slug },
  }).lean();
  if (conflict) {
    throw new Error(`ownership check failed: ${conflict.host} is already active for another tenant`);
  }

  if (!skipDns) {
    const [appCheck, apiCheck] = await Promise.all([
      checkHostOwnership(appDoc),
      checkHostOwnership(apiDoc),
    ]);
    if (!appCheck.ok) {
      throw new Error(
        `ownership check failed for ${appDoc.host} (expected CNAME ${appDoc.cnameTarget} or TXT "${appDoc.txtToken}")`
      );
    }
    if (!apiCheck.ok) {
      throw new Error(
        `ownership check failed for ${apiDoc.host} (expected CNAME ${apiDoc.cnameTarget} or TXT "${apiDoc.txtToken}")`
      );
    }
  } else {
    console.warn('WARNING: --skip-dns used (local testing only)');
  }

  const now = new Date();
  const prevApp = { status: appDoc.status, verifiedAt: appDoc.verifiedAt };

  // Activate one by one with explicit rollback so standalone MongoDB (no replica set) stays consistent
  await Domain.updateOne({ _id: appDoc._id }, { $set: { status: 'active', verifiedAt: now } });
  try {
    await Domain.updateOne({ _id: apiDoc._id }, { $set: { status: 'active', verifiedAt: now } });
  } catch (err) {
    await Domain.updateOne({ _id: appDoc._id }, { $set: prevApp });
    if (err?.code === 11000) {
      throw new Error(`ownership check failed: ${apiDoc.host} is already active for another tenant`);
    }
    throw err;
  }
  console.log(`Activated both domains for ${slug}: ${appDoc.host} and ${apiDoc.host}`);
}

async function cmdSuspend(slugRaw, appRaw) {
  const slug = String(slugRaw || '').trim().toLowerCase();
  const appHost = normalizeHost(appRaw);
  if (!slug || !appHost) {
    throw new Error('suspend requires <slug> <appHost>');
  }

  const appDoc = await Domain.findOne({ tenantSlug: slug, host: appHost, role: 'app' }).lean();
  if (!appDoc) {
    throw new Error(`No app domain "${appHost}" found for tenant "${slug}"`);
  }

  await Domain.updateMany(
    { tenantSlug: slug, host: { $in: [appDoc.host, appDoc.peerHost] } },
    { $set: { status: 'suspended' } }
  );
  console.log(`Suspended both domains for ${slug}: ${appDoc.host} and ${appDoc.peerHost}`);
}

async function cmdRemove(slugRaw, appRaw) {
  const slug = String(slugRaw || '').trim().toLowerCase();
  const appHost = normalizeHost(appRaw);
  if (!slug || !appHost) {
    throw new Error('remove requires <slug> <appHost>');
  }

  const appDoc = await Domain.findOne({ tenantSlug: slug, host: appHost, role: 'app' }).lean();
  if (!appDoc) {
    throw new Error(`No app domain "${appHost}" found for tenant "${slug}"`);
  }

  await Domain.deleteMany({
    tenantSlug: slug,
    host: { $in: [appDoc.host, appDoc.peerHost] },
  });
  console.log(`Removed both domains for ${slug}: ${appDoc.host} and ${appDoc.peerHost}`);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  if (!command || command === '-h' || command === '--help') {
    usage();
    return;
  }

  if (!MONGODB_URI) {
    throw new Error('MONGODB_URI environment variable is not set');
  }

  await mongoose.connect(MONGODB_URI, { dbName: DB_NAME, serverSelectionTimeoutMS: 10_000 });
  await ensureIndexes();

  try {
    switch (command) {
      case 'list':
        await cmdList();
        break;
      case 'tenant':
        await cmdTenant(args[1], args[2], args[3]);
        break;
      case 'add':
        await cmdAdd(args[1], args[2], args[3]);
        break;
      case 'verify':
        await cmdVerify(args[1], args[2], args.slice(3));
        break;
      case 'suspend':
        await cmdSuspend(args[1], args[2]);
        break;
      case 'remove':
        await cmdRemove(args[1], args[2]);
        break;
      default:
        usage();
        process.exitCode = 1;
    }
  } finally {
    await mongoose.connection.close();
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});

