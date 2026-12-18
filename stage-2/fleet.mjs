import { createHash } from 'node:crypto';
import { ApiError, checkBody, checkReset, compare, ecosystems, isId, packageKey, requireValid, stringify } from './validation.mjs';
import { compareVersions } from './versions.mjs';
import { plan } from './planner.mjs';
import { plan as legacyPlan } from './legacy-planner.mjs';

const ok = body => ({ status: 200, body });
const created = body => ({ status: 201, body });
function conflict(code) { throw new ApiError(409, code); }
export function missing() { throw new ApiError(404, 'not_found'); }

function fixBy(day, severity) {
  const days = severity >= 90 ? 7 : severity >= 70 ? 30 : severity >= 40 ? 90 : 180;
  return day <= Number.MAX_SAFE_INTEGER - days ? day + days : BigInt(day) + BigInt(days);
}

function affected(advisory, version) {
  const { ecosystem } = advisory;
  return advisory.ranges.some(({ introduced, fixed }) =>
    (introduced === null || compareVersions(ecosystem, version, introduced) >= 0) &&
    (fixed === null || compareVersions(ecosystem, version, fixed) < 0));
}

const withEcosystem = p => ({ ecosystem: 'plain', ...p });
const namesEcosystem = body => 'ecosystem' in body || body.packages?.some(p => 'ecosystem' in p);

function fingerprint(body) {
  if (body === undefined) return null;
  try {
    return createHash('sha256').update(stringify(body, true)).digest('hex');
  } catch (err) {
    // A pathologically deep invalid object may exceed the JSON stack limit.
    if (err instanceof RangeError) return null;
    throw err;
  }
}

// Legacy reads use the new representation. Only a reply to an old key must
// retain the original stage-1 shape, even after later scans or publications.
function legacyResponse(response) {
  const { body } = response;
  const plain = ({ ecosystem, ...rest }) => rest;
  if (body.release) return created({ release: plain(body.release) });
  if (body.advisory) return { ...response, body: { advisory: plain(body.advisory) } };
  if (body.deployment) {
    const d = body.deployment;
    return ok({ deployment: { ...d, packages: d.packages.map(plain) } });
  }
  return response;
}

export const writers = new Map([
  ['tokens', 'ops'], ['plans', 'ops'], ['changes', 'ops'], ['scans', 'scanner'],
  ['freezes', 'ops'], ['yanks', 'feed'],
  ['releases', 'feed'], ['advisories', 'feed'], ['exploited', 'feed']
]);

export class Fleet {
  day = 0;
  callers = new Map();
  spent = new Set();
  teams = new Map();
  deployments = new Map();
  releases = new Map();
  freezes = new Map();
  advisories = new Map();
  byPackage = new Map();
  open = new Map();
  planned = new Set();
  replies = new Map();

  constructor(reset) {
    if (reset === null) return;
    checkReset(reset);
    for (const role of ['ops', 'feed', 'scanner']) {
      this.issue({ role }, reset[role + '_token']);
    }
    for (const { team_id, token } of reset.teams) {
      const team = { role: 'team', team_id };
      this.issue(team, token);
      this.teams.set(team_id, team);
    }
    const ordered = [...reset.deployments].sort((a, b) => compare(a.deployment_id, b.deployment_id));
    for (const d of ordered) {
      this.deployments.set(d.deployment_id, { ...d, packages: [], last_scan_day: null });
      this.open.set(d.deployment_id, new Map());
    }
  }

  issue(caller, token) {
    if (this.spent.has(token)) conflict('token_taken');
    this.callers.delete(caller.token);
    this.spent.add(token);
    caller.token = token;
    this.callers.set(token, caller);
  }

  deployment(id, caller) {
    const d = this.deployments.get(id);
    if (!d || (caller?.role === 'team' && d.team_id !== caller.team_id)) missing();
    return d;
  }

  advisory(id) {
    return this.advisories.get(id) ?? missing();
  }

  // A sorted catalog gives aliases (e.g. heron 1 and 1.0) one release while
  // preserving the submitted text for both the catalog and each scan.
  locate(p) {
    const versions = this.releases.get(packageKey(p)) ?? [];
    let low = 0, high = versions.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const order = compareVersions(p.ecosystem, versions[mid].version, p.version);
      if (!order) return { versions, index: mid, release: versions[mid] };
      if (order < 0) low = mid + 1;
      else high = mid;
    }
    return { versions, index: low };
  }

  // An exposure survives a switch between affected versions, even across disjoint ranges.
  exposure(d, a, version, day) {
    const { advisory_id, package: name, severity } = a;
    const { deployment_id } = d;
    const previous = this.open.get(deployment_id).get(advisory_id);
    return {
      deployment_id, advisory_id, ecosystem: a.ecosystem, package: name, version,
      opened_day: previous?.opened_day ?? day, fix_by: previous?.fix_by ?? fixBy(day, severity)
    };
  }

  scan(d, { day, packages: reported }) {
    const packages = reported.map(withEcosystem);
    for (const p of packages) {
      if (!this.locate(p).release) conflict('unknown_release');
    }
    const next = new Map();
    for (const p of packages) {
      for (const id of this.byPackage.get(packageKey(p)) ?? []) {
        const a = this.advisories.get(id);
        if (affected(a, p.version)) next.set(id, this.exposure(d, a, p.version, day));
      }
    }
    this.open.set(d.deployment_id, next);
    packages.sort((a, b) => compare(a.ecosystem, b.ecosystem) || compare(a.package, b.package));
    return { ...d, packages, last_scan_day: day };
  }

  publish({ day, ...data }) {
    const { advisory_id: id } = data;
    const key = packageKey(data);
    if (this.advisories.has(id)) conflict('already_exists');
    const advisory = { ...data, published_day: day, exploited_day: null };
    this.advisories.set(id, advisory);
    if (!this.byPackage.has(key)) this.byPackage.set(key, []);
    this.byPackage.get(key).push(id);
    for (const d of this.deployments.values()) {
      const p = d.packages.find(item => packageKey(item) === key);
      if (p && affected(advisory, p.version)) {
        this.open.get(d.deployment_id).set(id, this.exposure(d, advisory, p.version, day));
      }
    }
    return created({ advisory });
  }

  view(e, day) {
    const exploited = this.advisories.get(e.advisory_id).exploited_day !== null;
    return { ...e, exploited, overdue: day > e.fix_by };
  }

  list(caller, query) {
    const filter = query.get('deployment_id');
    if (filter !== null) this.deployment(filter, caller);
    const ecosystem = query.get('ecosystem');
    requireValid(ecosystem === null || ecosystems.has(ecosystem));
    const raw = query.get('limit') ?? '100';
    const limit = Number(raw);
    requireValid(/^\d+$/.test(raw) && limit >= 1 && limit <= 500);
    const after = query.get('after')?.split('/');
    if (after) requireValid(after.length === 2 && after.every(isId));
    const exposures = [];
    for (const [id, d] of this.deployments) {
      if (filter !== null && id !== filter) continue;
      if (caller.role === 'team' && d.team_id !== caller.team_id) continue;
      if (after && id < after[0]) continue;
      const group = this.open.get(id);
      for (const aid of [...group.keys()].sort()) {
        if (after && id === after[0] && aid <= after[1]) continue;
        if (ecosystem !== null && group.get(aid).ecosystem !== ecosystem) continue;
        if (exposures.length === limit) return { exposures, has_more: true };
        exposures.push(this.view(group.get(aid), this.day));
      }
    }
    return { exposures, has_more: false };
  }

  summary() {
    if (this.cachedSummary) return this.cachedSummary;
    const s = { day: this.day, open_exposures: 0, overdue: 0, exploited_open: 0, risk: 0 };
    for (const [id, group] of this.open) {
      const { criticality } = this.deployments.get(id);
      for (const e of group.values()) {
        const a = this.advisories.get(e.advisory_id);
        const exploited = a.exploited_day !== null, overdue = this.day > e.fix_by;
        s.open_exposures++;
        if (overdue) s.overdue++;
        if (exploited) s.exploited_open++;
        s.risk += criticality * a.severity * (exploited ? 10 : 1) * (overdue ? 5 : 1);
      }
    }
    this.cachedSummary = s;
    return s;
  }

  makePlan({ day, slots }, legacy) {
    if (this.planned.has(day)) conflict('already_planned');
    const exposures = [];
    if (slots) {
      for (const group of this.open.values()) {
        for (const e of group.values()) exposures.push(this.view(e, day));
      }
    }
    const deployments = Array.from(this.deployments.values(), d => ({
      ...d, frozen: this.freezes.get(d.deployment_id)?.some(f => day >= f.from && day <= f.until) ?? false
    }));
    const upgrades = (legacy ? legacyPlan : plan)({
      day, slots, deployments, releases: [...this.releases.values()].flat(),
      advisories: [...this.advisories.values()], exposures
    });
    this.planned.add(day);
    return created({ plan: { day, slots, upgrades } });
  }

  apply(action, id, body, teamId, legacy) {
    const { day, ...rest } = body;
    if (day < this.day) conflict('stale_time');
    switch (action) {
      case 'tokens': {
        const target = body.role ? { role: body.role } : { team_id: body.team_id };
        const caller = body.role ? [...this.callers.values()].find(c => c.role === body.role)
          : this.teams.get(body.team_id);
        if (!caller) missing();
        this.issue(caller, body.token);
        return ok({ token: { ...target, day } });
      }
      case 'releases': {
        const release = withEcosystem(body);
        const entry = this.locate(release);
        if (entry.release) conflict('already_released');
        entry.versions.splice(entry.index, 0, { ...release, yanked: false });
        this.releases.set(packageKey(release), entry.versions);
        return created({ release });
      }
      case 'yanks': {
        const yank = withEcosystem(body);
        const { release } = this.locate(yank);
        if (!release) conflict('unknown_release');
        if (release.yanked) conflict('already_yanked');
        release.yanked = true;
        return ok({ yank: { ...yank, version: release.version } });
      }
      case 'freezes': {
        const d = this.deployment(body.deployment_id, this.teams.get(teamId));
        if (!this.freezes.has(d.deployment_id)) this.freezes.set(d.deployment_id, []);
        this.freezes.get(d.deployment_id).push(body);
        return created({ freeze: body });
      }
      case 'advisories':
        return this.publish(withEcosystem(body));
      case 'exploited': {
        const a = this.advisory(id);
        if (a.exploited_day !== null) conflict('already_exploited');
        const advisory = { ...a, exploited_day: day };
        this.advisories.set(id, advisory);
        return ok({ advisory });
      }
      case 'scans':
      case 'changes': {
        const d = this.deployment(id);
        const deployment = action === 'scans' ? this.scan(d, body) : { ...d, ...rest };
        this.deployments.set(id, deployment);
        return ok({ deployment });
      }
      case 'plans':
        return this.makePlan(body, legacy);
    }
  }

  // Each team keeps a separate scope across token rotations. The ops caller
  // and a team named "ops" can use the same key independently.
  // Records returned by apply are replaced, never mutated, preserving past replies.
  write(action, id, key, readBody, persist, teamId = null, legacy = false, rejectedHash = null) {
    const role = writers.get(action);
    requireValid(teamId === null || (action === 'freezes' && this.teams.has(teamId)));
    requireValid(!legacy || (action !== 'freezes' && action !== 'yanks'));
    const hasPathId = ['changes', 'scans', 'exploited'].includes(action);
    requireValid(role && (hasPathId ? typeof id === 'string' : id === null));
    const collection = action === 'exploited' ? this.advisories : this.deployments;
    const unknown = hasPathId && !collection.has(id);
    // Path and body errors precede key lookup, yet the first refusal reserves
    // a valid key. A missing advisory can exist by the time the request retries.
    let refusal = unknown ? new ApiError(404, 'not_found') : null;
    let body;
    try {
      body = readBody();
      checkBody(action, body);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      refusal ??= err;
      // Preserve the identity of parseable rejections without recording
      // arbitrary invalid input. An imported stage-1 null has no fingerprint.
      if (!legacy && body !== null) rejectedHash = fingerprint(body);
      body = null;
    }
    if (typeof key !== 'string' || key.length < 1 || key.length > 200) {
      throw refusal ?? new ApiError(422, 'validation_failed');
    }
    if (legacy && body) requireValid(!namesEcosystem(body));
    const record = [action, id, key, body, teamId];
    if (rejectedHash !== null) record.push(rejectedHash);
    const event = stringify(record, true);
    const scope = (teamId === null ? role : 'team/' + teamId) + '/' + key;
    const first = this.replies.get(scope);
    if (first) {
      if (refusal) throw refusal;
      // Stage 1 exported a null sentinel for every invalid body. Only an
      // explicit ecosystem could make such a body legal under stage 2.
      // Different newly legal bodies on this same path are indistinguishable.
      if (first.legacyInvalid && first.legacyInvalid.action === action &&
          first.legacyInvalid.id === id && namesEcosystem(body)) return first.response;
      if (first.event !== event) conflict('idempotency_key_reuse');
      return first.response;
    }
    let response;
    try {
      if (refusal) throw refusal;
      response = this.apply(action, id, body, teamId, legacy);
      if (legacy) response = legacyResponse(response);
      this.day = body.day;
      this.cachedSummary = null;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      response = { status: err.status, body: err.body };
    }
    persist(legacy ? stringify([action, id, key, body], true) : event);
    const legacyInvalid = legacy && body === null ? { action, id } : null;
    this.replies.set(scope, { event, response, legacyInvalid });
    return response;
  }
}
