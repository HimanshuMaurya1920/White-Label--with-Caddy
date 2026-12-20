import mongoose from 'mongoose';

const tenantSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, trim: true, lowercase: true, maxlength: 64 },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    color: {
      type: String,
      required: true,
      trim: true,
      default: '#1e3a8a',
      match: /^#[0-9a-fA-F]{3,8}$/,
      maxlength: 32,
    },
    code: { type: String, required: true, unique: true, trim: true, lowercase: true },
  },
  { timestamps: true }
);

const domainSchema = new mongoose.Schema(
  {
    tenantSlug: { type: String, required: true, trim: true, lowercase: true, index: true },
    host: { type: String, required: true, trim: true, lowercase: true },
    role: { type: String, required: true, enum: ['app', 'api'] },
    peerHost: { type: String, required: true, trim: true, lowercase: true },
    status: { type: String, required: true, enum: ['pending', 'active', 'suspended'], default: 'pending' },
    cnameTarget: { type: String, required: true, trim: true, lowercase: true },
    txtToken: { type: String, required: true, trim: true },
    verifiedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// One record per (tenant, host) so another tenant can submit a pending claim without overwriting an active owner
domainSchema.index({ tenantSlug: 1, host: 1 }, { unique: true });
// Only ONE tenant may hold an active record for any given hostname
domainSchema.index(
  { host: 1 },
  { unique: true, partialFilterExpression: { status: 'active' } }
);

const itemSchema = new mongoose.Schema(
  {
    tenantSlug: { type: String, required: true, trim: true, lowercase: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    value: { type: String, trim: true, maxlength: 500, default: '' },
    imageKey: { type: String, trim: true, default: '', maxlength: 100 },
  },
  { timestamps: true }
);

itemSchema.index({ tenantSlug: 1, createdAt: -1 });

export const Tenant = mongoose.models.Tenant || mongoose.model('Tenant', tenantSchema);
export const Domain = mongoose.models.Domain || mongoose.model('Domain', domainSchema);
export const Item = mongoose.models.Item || mongoose.model('Item', itemSchema);

export async function ensureIndexes() {
  await Promise.all([Tenant.init(), Domain.init(), Item.init()]);
}

