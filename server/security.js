import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { fail } from './rag/core.js';

const hash = s => createHash('sha256').update(s).digest();
export function createAuthentication({ raw = process.env.REVIEWER_API_KEYS,
  production = process.env.NODE_ENV === 'production' } = {}) {
  let credentials = [];
  if (raw) {
    try { credentials = JSON.parse(raw); } catch { throw new Error('Invalid REVIEWER_API_KEYS JSON.'); }
    if (!Array.isArray(credentials) || !credentials.length || credentials.length > 200 || credentials.some(c =>
      typeof c.token !== 'string' || c.token.length < 32 || c.token.length > 500 ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(c.tenantId ?? '') ||
      typeof c.subject !== 'string' || !c.subject.length || c.subject.length > 200 ||
      !Array.isArray(c.roles) || !c.roles.length || c.roles.some(r => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(r)))) {
      throw new Error('Invalid reviewer credential configuration.');
    }
    if (new Set(credentials.map(c => c.token)).size !== credentials.length) throw new Error('Duplicate reviewer credentials.');
  } else if (production) throw new Error('REVIEWER_API_KEYS is required in production.');
  const trusted = credentials.map(({ token, ...identity }) => ({ ...identity, tokenHash: hash(token) }));
  return (req, res, next) => {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    let identity;
    if (token && token.length <= 500) {
      const supplied = hash(token);
      identity = trusted.find(c => timingSafeEqual(c.tokenHash, supplied));
    } else if (!trusted.length && !production) identity = { tenantId: 'demo', subject: 'local-developer', roles: ['reviewer'] };
    if (!identity) return next(fail('UNAUTHENTICATED', 'Authentication required.', 401));
    if (!identity.roles.includes('reviewer')) return next(fail('FORBIDDEN', 'Reviewer role required.', 403));
    req.identity = { tenantId: identity.tenantId, subject: identity.subject, roles: [...identity.roles], requestId: req.requestId };
    next();
  };
}

export function requestMetadata(req, res, next) {
  req.requestId = randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  next();
}

export function createRateLimit({ limit = 60, now = Date.now } = {}) {
  const clients = new Map();
  return (req, res, next) => {
    const key = `${req.identity.tenantId}:${req.identity.subject}`;
    const current = now();
    let bucket = clients.get(key);
    if (!bucket || bucket.reset <= current) {
      bucket = { count: 0, reset: current + 60000 };
      clients.set(key, bucket);
      if (clients.size > 10000) for (const [key, value] of clients) if (value.reset <= current) clients.delete(key);
    }
    if (++bucket.count > limit) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.reset - current) / 1000)));
      return next(fail('RATE_LIMITED', 'Request limit exceeded. Try again later.', 429));
    }
    next();
  };
}
