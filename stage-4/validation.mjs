import { compareVersions, validVersion } from './versions.mjs';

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
const integer = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const day = v => (Number.isSafeInteger(v) || typeof v === 'bigint') && v >= 0;
export const ecosystems = new Set(['plain', 'wren', 'heron', 'crane']);
export const packageKey = p => (p.ecosystem ?? 'plain') + '/' + p.package;

function checkPackage(p) {
  const { ecosystem = 'plain' } = p;
  requireValid(name(p.package) && ecosystems.has(ecosystem));
  if ('version' in p) requireValid(validVersion(ecosystem, p.version));
  return ecosystem;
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

function checkRange(ecosystem, range) {
  fields(range, ['introduced', 'fixed']);
  const { introduced, fixed } = range;
  requireValid((introduced === null || validVersion(ecosystem, introduced))
    && (fixed === null || validVersion(ecosystem, fixed)));
  requireValid(!introduced || !fixed || compareVersions(ecosystem, introduced, fixed) < 0);
}

export function checkBody(action, body, advisory) {
  requireValid(body && day(body.day));
  switch (action) {
    case 'tokens':
      fields(body, ['day', 'token'], ['role', 'team_id']);
      requireValid(token(body.token) && ('role' in body) !== ('team_id' in body));
      requireValid('role' in body ? ['scanner', 'feed'].includes(body.role) : isId(body.team_id));
      break;
    case 'freezes':
      fields(body, ['day', 'deployment_id', 'from', 'until']);
      requireValid(isId(body.deployment_id) && day(body.from) && day(body.until)
        && body.from >= body.day && body.until >= body.from);
      break;
    case 'yanks':
      fields(body, ['package', 'version', 'day'], ['ecosystem']);
      checkPackage(body);
      break;
    case 'releases': {
      fields(body, ['package', 'version', 'day'], ['ecosystem', 'requires']);
      const ecosystem = checkPackage(body);
      if (!('requires' in body)) break;
      requireValid(Array.isArray(body.requires) && body.requires.length <= 10);
      const seen = new Set([body.package]);
      for (const item of body.requires) {
        fields(item, ['package', 'range']);
        requireValid(name(item.package) && !seen.has(item.package));
        seen.add(item.package);
        checkRange(ecosystem, item.range);
      }
      break;
    }
    case 'advisories': {
      fields(body, ['advisory_id', 'package', 'ranges', 'severity', 'likelihood', 'day'], ['ecosystem']);
      const ecosystem = checkPackage(body);
      requireValid(isId(body.advisory_id) && integer(body.severity, 0, 100)
        && integer(body.likelihood, 0, 1000));
      requireValid(Array.isArray(body.ranges) && integer(body.ranges.length, 1, 10));
      for (const r of body.ranges) checkRange(ecosystem, r);
      break;
    }
    case 'acceptances':
      fields(body, ['day', 'deployment_id', 'advisory_id', 'until']);
      requireValid(isId(body.deployment_id) && isId(body.advisory_id)
        && day(body.until) && body.until >= body.day);
      break;
    case 'amendments':
      fields(body, ['day'], ['ranges', 'severity']);
      requireValid('ranges' in body || 'severity' in body);
      if ('severity' in body) requireValid(integer(body.severity, 0, 100));
      if ('ranges' in body) {
        requireValid(Array.isArray(body.ranges) && integer(body.ranges.length, 1, 10));
        // An unknown path is rejected before validation. Keep the body for
        // replay since the advisory's ecosystem may not be known yet.
        if (advisory) for (const r of body.ranges) checkRange(advisory.ecosystem, r);
      }
      break;
    case 'exploited':
      fields(body, ['day'], ['since']);
      if ('since' in body) requireValid(day(body.since) && body.since <= body.day);
      break;
    case 'withdrawal':
      fields(body, ['day']);
      break;
    case 'scans': {
      fields(body, ['packages', 'day']);
      requireValid(Array.isArray(body.packages));
      const seen = new Set();
      for (const p of body.packages) {
        fields(p, ['package', 'version'], ['ecosystem']);
        checkPackage(p);
        requireValid(!seen.has(packageKey(p)));
        seen.add(packageKey(p));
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
