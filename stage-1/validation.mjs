export class ApiError extends Error {
  constructor(status, code) {
    super(code.replaceAll('_', ' '));
    this.status = status;
    this.body = { error: { code, message: this.message } };
  }
}

export function requireValid(ok) {
  if (!ok) throw new ApiError(422, 'validation_failed');
}

export function fields(obj, required, optional = []) {
  requireValid(obj && typeof obj === 'object' && !Array.isArray(obj));
  requireValid(required.every(k => Object.hasOwn(obj, k)));
  requireValid(Object.keys(obj).every(k => required.includes(k) || optional.includes(k)));
}

export const isId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value);
export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const name = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const token = value => typeof value === 'string' && value.length > 0;
const version = value => typeof value === 'string' &&
  /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(value);
const integer = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

export function compareVersions(a, b) {
  const x = a.split('.'), y = b.split('.');
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

function checkSettings(obj) {
  if ('criticality' in obj) requireValid(integer(obj.criticality, 1, 5));
  if ('windows' in obj) {
    const w = obj.windows;
    requireValid(Array.isArray(w) && w.length > 0 && w.every(n => integer(n, 0, 6))
      && new Set(w).size === w.length);
  }
}

export function checkReset(body) {
  fields(body, ['teams', 'deployments', 'feed_token', 'scanner_token', 'ops_token']);
  const { teams, deployments, feed_token, scanner_token, ops_token } = body;
  requireValid(Array.isArray(teams) && Array.isArray(deployments));
  const tokens = new Set([feed_token, scanner_token, ops_token]);
  requireValid(tokens.size === 3 && [...tokens].every(token));
  const teamIds = new Set(), deploymentIds = new Set();
  for (const t of teams) {
    fields(t, ['team_id', 'token']);
    requireValid(isId(t.team_id) && !teamIds.has(t.team_id) && token(t.token) && !tokens.has(t.token));
    teamIds.add(t.team_id);
    tokens.add(t.token);
  }
  for (const d of deployments) {
    fields(d, ['deployment_id', 'team_id', 'criticality', 'windows']);
    requireValid(isId(d.deployment_id) && !deploymentIds.has(d.deployment_id) && teamIds.has(d.team_id));
    deploymentIds.add(d.deployment_id);
    checkSettings(d);
  }
}

export function checkBody(action, body) {
  requireValid(body && (Number.isSafeInteger(body.day) || typeof body.day === 'bigint') && body.day >= 0);
  switch (action) {
    case 'tokens':
      fields(body, ['day', 'token'], ['role', 'team_id']);
      requireValid(token(body.token) && ('role' in body) !== ('team_id' in body));
      requireValid('role' in body ? ['scanner', 'feed'].includes(body.role) : isId(body.team_id));
      break;
    case 'releases':
      fields(body, ['package', 'version', 'day']);
      requireValid(name(body.package) && version(body.version));
      break;
    case 'advisories':
      fields(body, ['advisory_id', 'package', 'ranges', 'severity', 'likelihood', 'day']);
      requireValid(isId(body.advisory_id) && name(body.package) && integer(body.severity, 0, 100)
        && integer(body.likelihood, 0, 1000));
      requireValid(Array.isArray(body.ranges) && integer(body.ranges.length, 1, 10));
      for (const r of body.ranges) {
        fields(r, ['introduced', 'fixed']);
        const { introduced, fixed } = r;
        requireValid((introduced === null || version(introduced)) && (fixed === null || version(fixed)));
        requireValid(!introduced || !fixed || compareVersions(introduced, fixed) < 0);
      }
      break;
    case 'exploited':
      fields(body, ['day']);
      break;
    case 'scans': {
      fields(body, ['packages', 'day']);
      requireValid(Array.isArray(body.packages));
      const seen = new Set();
      for (const p of body.packages) {
        fields(p, ['package', 'version']);
        requireValid(name(p.package) && version(p.version) && !seen.has(p.package));
        seen.add(p.package);
      }
      break;
    }
    case 'changes':
      fields(body, ['day'], ['criticality', 'windows']);
      requireValid('criticality' in body || 'windows' in body);
      checkSettings(body);
      break;
    case 'plans':
      fields(body, ['day', 'slots']);
      requireValid(integer(body.slots, 0, 1000));
      break;
    default:
      requireValid(false);
  }
}

// JSON numbers representing days can exceed Number.MAX_SAFE_INTEGER.
export function parse(text) {
  try {
    // Keep ordinary histories on the native fast path during recovery.
    if (!/\d{16}/.test(text)) return JSON.parse(text);
    return JSON.parse(text, (_, value, context) => {
      if (typeof value !== 'number') return value;
      if (!Number.isSafeInteger(value) && /^-?\d+$/.test(context.source)) return BigInt(context.source);
      return value;
    });
  } catch {
    throw new ApiError(422, 'validation_failed');
  }
}

export function stringify(obj, canonical = false) {
  return JSON.stringify(obj, (_, v) => {
    if (typeof v === 'bigint') return JSON.rawJSON(v.toString());
    if (canonical && v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
    }
    return v;
  });
}
