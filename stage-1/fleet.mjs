import { ApiError, checkBody, checkReset, compare, compareVersions, isId, requireValid, stringify } from './validation.mjs';
import { plan } from './planner.mjs';

const ok = body => ({ status: 200, body });
const created = body => ({ status: 201, body });
function conflict(code) { throw new ApiError(409, code); }
export function missing() { throw new ApiError(404, 'not_found'); }

function fixBy(day, severity) {
  const days = severity >= 90 ? 7 : severity >= 70 ? 30 : severity >= 40 ? 90 : 180;
  return day <= Number.MAX_SAFE_INTEGER - days ? day + days : BigInt(day) + BigInt(days);
}

function affected(advisory, version) {
  return advisory.ranges.some(({ introduced, fixed }) =>
    (introduced === null || compareVersions(version, introduced) >= 0) &&
    (fixed === null || compareVersions(version, fixed) < 0));
}

export const writers = new Map([
  ['tokens', 'ops'], ['plans', 'ops'], ['changes', 'ops'], ['scans', 'scanner'],
  ['releases', 'feed'], ['advisories', 'feed'], ['exploited', 'feed']
]);

export class Fleet {
  day = 0;
  callers = new Map();
  spent = new Set();
  teams = new Map();
  deployments = new Map();
  releases = new Map();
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

  // An exposure survives a switch between affected versions, even across disjoint ranges.
  exposure(d, a, version, day) {
    const { advisory_id, package: name, severity } = a;
    const { deployment_id } = d;
    const previous = this.open.get(deployment_id).get(advisory_id);
    return {
      deployment_id, advisory_id, package: name, version,
      opened_day: previous?.opened_day ?? day, fix_by: previous?.fix_by ?? fixBy(day, severity)
    };
  }

  scan(d, { day, packages }) {
    for (const p of packages) {
      if (!this.releases.has(p.package + '/' + p.version)) conflict('unknown_release');
    }
    const next = new Map();
    for (const p of packages) {
      for (const id of this.byPackage.get(p.package) ?? []) {
        const a = this.advisories.get(id);
        if (affected(a, p.version)) next.set(id, this.exposure(d, a, p.version, day));
      }
    }
    this.open.set(d.deployment_id, next);
    return { ...d, packages: [...packages].sort((a, b) => compare(a.package, b.package)), last_scan_day: day };
  }

  publish({ day, ...data }) {
    const { advisory_id: id, package: name } = data;
    if (this.advisories.has(id)) conflict('already_exists');
    const advisory = { ...data, published_day: day, exploited_day: null };
    this.advisories.set(id, advisory);
    if (!this.byPackage.has(name)) this.byPackage.set(name, []);
    this.byPackage.get(name).push(id);
    for (const d of this.deployments.values()) {
      const p = d.packages.find(item => item.package === name);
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

  makePlan({ day, slots }) {
    if (this.planned.has(day)) conflict('already_planned');
    const exposures = [];
    if (slots) {
      for (const group of this.open.values()) {
        for (const e of group.values()) exposures.push(this.view(e, day));
      }
    }
    const upgrades = plan({
      day, slots, deployments: [...this.deployments.values()], releases: [...this.releases.values()],
      advisories: [...this.advisories.values()], exposures
    });
    this.planned.add(day);
    return created({ plan: { day, slots, upgrades } });
  }

  apply(action, id, body) {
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
        const key = body.package + '/' + body.version;
        if (this.releases.has(key)) conflict('already_released');
        this.releases.set(key, body);
        return created({ release: body });
      }
      case 'advisories':
        return this.publish(body);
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
        return this.makePlan(body);
    }
  }

  // Every writer has one permanent identity. Token rotations leave this scope intact.
  // Records returned by apply are replaced, never mutated, preserving past replies.
  write(action, id, key, readBody, persist) {
    const role = writers.get(action);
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
      // Invalid bodies can never pass validation on a retry. Store a sentinel
      // instead of retaining arbitrary malformed input in the journal.
      body = null;
    }
    if (typeof key !== 'string' || key.length < 1 || key.length > 200) {
      throw refusal ?? new ApiError(422, 'validation_failed');
    }
    const event = stringify([action, id, key, body], true);
    const scope = role + '/' + key;
    const first = this.replies.get(scope);
    if (first) {
      if (refusal) throw refusal;
      if (first.event !== event) conflict('idempotency_key_reuse');
      return first.response;
    }
    let response;
    try {
      if (refusal) throw refusal;
      response = this.apply(action, id, body);
      this.day = body.day;
      this.cachedSummary = null;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      response = { status: err.status, body: err.body };
    }
    persist(event);
    this.replies.set(scope, { event, response });
    return response;
  }
}
