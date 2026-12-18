import { createHash } from 'node:crypto';
import { ApiError, checkBody, checkReset, compare, ecosystems, isId, packageKey, requireValid, stringify } from './validation.mjs';
import { compareVersions } from './versions.mjs';
import { plan } from './planner.mjs';
import { plan as legacyPlan } from './legacy-planner.mjs';
import { plan as ecosystemPlan } from './planner-v2.mjs';
import { plan as dependencyPlan } from './planner-v3.mjs';
import { Timeline, origins, readDay, readKnown, eventEnd } from './history.mjs';

const ok = body => ({ status: 200, body });
const created = body => ({ status: 201, body });
function conflict(code) { throw new ApiError(409, code); }
export function missing() { throw new ApiError(404, 'not_found'); }

function fixBy(day, severity) {
  const days = severity >= 90 ? 7 : severity >= 70 ? 30 : severity >= 40 ? 90 : 180;
  return day <= Number.MAX_SAFE_INTEGER - days ? day + days : BigInt(day) + BigInt(days);
}

function affected(advisory, version) {
  if (!advisory || advisory.withdrawn_day !== null) return false;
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
  ['acceptances', 'ops'], ['amendments', 'feed'], ['withdrawal', 'feed'],
  ['releases', 'feed'], ['advisories', 'feed'], ['exploited', 'feed']
]);

export class Fleet {
  day = 0;
  historyFloor = 0;
  knownFloor = 0;
  revisions = new Map();
  flagged = new Map();
  timelines = new Map();
  pastSummaries = new Map();
  callers = new Map();
  spent = new Set();
  teams = new Map();
  deployments = new Map();
  releases = new Map();
  freezes = new Map();
  advisories = new Map();
  byPackage = new Map();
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
      const timeline = new Timeline((state, event, set) => this.coverage(state, event, set));
      timeline.remember(0, this.deployments.get(d.deployment_id));
      this.timelines.set(d.deployment_id, timeline);
    }
  }

  issue(caller, token) {
    if (this.spent.has(token)) conflict('token_taken');
    this.callers.delete(caller.token);
    this.spent.add(token);
    caller.token = token;
    this.callers.set(token, caller);
  }

  deployment(id, caller, query) {
    const d = this.deployments.get(id);
    if (!d || (caller?.role === 'team' && d.team_id !== caller.team_id)) missing();
    if (!query) return d;
    return this.timelines.get(id).at(readDay(query, this.historyFloor, this.day));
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

  edition(id, day, sequence = Infinity) {
    const events = this.revisions.get(id);
    return events[eventEnd(events, day, sequence) - 1]?.advisory;
  }

  // A revision changes a single edge in each deployment's exposure set.
  // A scan replaces the package list and must consider all matching edges.
  coverage(state, event, set) {
    if (event.advisory) {
      const a = event.advisory;
      const p = state.packages.find(p => p.ecosystem === a.ecosystem && p.package === a.package);
      set(a.advisory_id, !!p && affected(a, p.version));
      return;
    }
    const holds = new Set();
    for (const p of state.packages) {
      for (const id of this.byPackage.get(packageKey(p)) ?? []) {
        if (affected(this.edition(id, event.day, event.sequence), p.version)) holds.add(id);
      }
    }
    for (const id of state.open.keys()) if (!holds.has(id)) set(id, false);
    for (const id of holds) set(id, true);
  }

  scan(d, { day, packages: reported }) {
    const packages = reported.map(withEcosystem);
    for (const p of packages) {
      if (!this.locate(p).release) conflict('unknown_release');
    }
    packages.sort((a, b) => compare(a.ecosystem, b.ecosystem) || compare(a.package, b.package));
    const timeline = this.timelines.get(d.deployment_id);
    timeline.add({ day, seen: day < this.day ? this.day : day, sequence: this.replies.size, packages });
    const current = timeline.current;
    return { ...d, packages: current.packages, last_scan_day: current.last_scan_day };
  }

  revise(advisory, day) {
    const { advisory_id: id } = advisory;
    this.advisories.set(id, advisory);
    const event = { day, seen: day, sequence: this.replies.size, advisory };
    this.revisions.get(id).push(event);
    for (const timeline of this.timelines.values()) timeline.add(event);
  }

  publish({ day, ...data }) {
    const { advisory_id: id } = data;
    const key = packageKey(data);
    if (this.advisories.has(id)) conflict('already_exists');
    const advisory = { ...data, published_day: day, exploited_day: null, amended_day: null, withdrawn_day: null };
    if (!this.byPackage.has(key)) this.byPackage.set(key, []);
    this.byPackage.get(key).push(id);
    this.revisions.set(id, []);
    this.revise(advisory, day);
    return created({ advisory });
  }

  exploited(id, day, known) {
    const since = this.advisories.get(id).exploited_day;
    return since !== null && since <= day && this.flagged.get(id) <= known;
  }

  roots(packages) {
    return origins(packages, p => this.locate(p).release);
  }

  view(id, aid, opened_day, day, known, versions, roots) {
    const a = this.edition(aid, day);
    const fix_by = fixBy(opened_day, a.severity);
    const accepted_until = this.timelines.get(id).acceptedUntil(aid, day);
    return {
      deployment_id: id, advisory_id: aid, ecosystem: a.ecosystem, package: a.package,
      version: versions.get(packageKey(a)), via: roots.get(packageKey(a)), opened_day, fix_by,
      exploited: this.exploited(aid, day, known), overdue: accepted_until === null && day > fix_by,
      accepted_until
    };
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
    const day = readDay(query, this.historyFloor, this.day);
    const known = readKnown(query, day, this.knownFloor, this.day);
    const exposures = [];
    for (const [id, d] of this.deployments) {
      if (filter !== null && id !== filter) continue;
      if (caller.role === 'team' && d.team_id !== caller.team_id) continue;
      if (after && id < after[0]) continue;
      const timeline = this.timelines.get(id);
      const { packages, open } = day === this.day ? timeline.current : timeline.asOf(day, known);
      let roots, versions;
      for (const aid of [...open.keys()].sort()) {
        if (after && id === after[0] && aid <= after[1]) continue;
        if (ecosystem !== null && this.advisories.get(aid).ecosystem !== ecosystem) continue;
        if (exposures.length === limit) return { exposures, has_more: true };
        if (!roots) {
          roots = this.roots(packages);
          versions = new Map(packages.map(p => [packageKey(p), p.version]));
        }
        exposures.push(this.view(id, aid, open.get(aid), day, known, versions, roots));
      }
    }
    return { exposures, has_more: false };
  }

  summary(query) {
    const day = readDay(query, this.historyFloor, this.day);
    const known = readKnown(query, day, this.knownFloor, this.day);
    const key = day + '/' + known;
    if (this.pastSummaries.has(key)) return this.pastSummaries.get(key);
    const s = { day, open_exposures: 0, overdue: 0, exploited_open: 0, risk: 0 };
    const weights = new Map();
    for (const timeline of this.timelines.values()) {
      const { criticality } = timeline.at(day);
      const { open } = day === this.day ? timeline.current : timeline.asOf(day, known);
      for (const [aid, opened] of open) {
        let info = weights.get(aid);
        if (!info) {
          info = { severity: this.edition(aid, day).severity, exploited: this.exploited(aid, day, known) };
          weights.set(aid, info);
        }
        s.open_exposures++;
        if (info.exploited) s.exploited_open++;
        if (timeline.acceptedUntil(aid, day) !== null) continue;
        const overdue = day > fixBy(opened, info.severity);
        if (overdue) s.overdue++;
        s.risk += criticality * info.severity * (info.exploited ? 10 : 1) * (overdue ? 5 : 1);
      }
    }
    if (this.pastSummaries.size >= 256) this.pastSummaries.clear();
    this.pastSummaries.set(key, s);
    return s;
  }

  planningDeployment(d, day, stage) {
    const frozen = this.freezes.get(d.deployment_id)?.some(f => day >= f.from && day <= f.until) ?? false;
    const record = { ...d, frozen };
    if (stage === 4) {
      // An upgrade can reopen a previously accepted exposure. Keep the
      // lookup local to this plan so it never enters a scan or HTTP record.
      const timeline = this.timelines.get(d.deployment_id);
      record.acceptedUntil = advisoryId => timeline.acceptedUntil(advisoryId, day);
    }
    return record;
  }

  makePlan({ day, slots }, stage) {
    if (this.planned.has(day)) conflict('already_planned');
    const exposures = [];
    if (slots) {
      for (const [id, timeline] of this.timelines) {
        const { packages, open } = timeline.current;
        if (!open.size) continue;
        const roots = this.roots(packages);
        const versions = new Map(packages.map(p => [packageKey(p), p.version]));
        for (const [aid, opened] of open) {
          exposures.push(this.view(id, aid, opened, day, day, versions, roots));
        }
      }
    }
    const deployments = Array.from(this.deployments.values(), d => this.planningDeployment(d, day, stage));
    const planner = [null, legacyPlan, ecosystemPlan, dependencyPlan, plan][stage];
    const upgrades = planner({
      day, slots, deployments, releases: [...this.releases.values()].flat(),
      advisories: [...this.advisories.values()], exposures
    });
    this.planned.add(day);
    return created({ plan: { day, slots, upgrades } });
  }

  apply(action, id, body, teamId, stage) {
    const { day, ...rest } = body;
    const lateAllowed = action === 'scans' && stage === 4 && day >= this.knownFloor
      && BigInt(day) + 14n >= this.day;
    if (day < this.day && !lateAllowed) conflict('stale_time');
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
        const release = { requires: [], ...withEcosystem(body) };
        const entry = this.locate(release);
        if (entry.release) conflict('already_released');
        entry.versions.splice(entry.index, 0, { ...release, yanked: false });
        this.releases.set(packageKey(release), entry.versions);
        return created({ release: stage < 3 ? withEcosystem(body) : release });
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
      case 'acceptances': {
        const { deployment_id, advisory_id, until } = body;
        this.deployment(deployment_id, this.teams.get(teamId));
        const timeline = this.timelines.get(deployment_id);
        if (!timeline.current.open.has(advisory_id)) conflict('not_exposed');
        const acceptance = { deployment_id, advisory_id, from: day, until };
        timeline.accept(acceptance);
        return created({ acceptance });
      }
      case 'amendments':
      case 'withdrawal': {
        const a = this.advisory(id);
        if (a.withdrawn_day !== null) conflict('withdrawn');
        const advisory = action === 'amendments' ? { ...a, ...rest, amended_day: day }
          : { ...a, withdrawn_day: day };
        this.revise(advisory, day);
        return ok({ advisory });
      }
      case 'exploited': {
        const a = this.advisory(id);
        if (a.withdrawn_day !== null) conflict('withdrawn');
        if (a.exploited_day !== null) conflict('already_exploited');
        const since = body.since ?? day;
        if (since < a.published_day) conflict('before_publication');
        const advisory = { ...a, exploited_day: since };
        this.flagged.set(id, day);
        this.advisories.set(id, advisory);
        return ok({ advisory });
      }
      case 'scans':
      case 'changes': {
        const d = this.deployment(id);
        const deployment = action === 'scans' ? this.scan(d, body) : { ...d, ...rest };
        this.deployments.set(id, deployment);
        if (action === 'changes') this.timelines.get(id).remember(day, deployment);
        return ok({ deployment });
      }
      case 'plans':
        return this.makePlan(body, stage);
    }
  }

  // Each team keeps a separate scope across token rotations. The ops caller
  // and a team named "ops" can use the same key independently.
  // Records returned by apply are replaced, never mutated, preserving past replies.
  write(action, id, key, readBody, persist, teamId = null, stage = 4, rejectedHash = null) {
    const legacy = stage === 1;
    const role = writers.get(action);
    requireValid(teamId === null || (['freezes', 'acceptances'].includes(action) && this.teams.has(teamId)));
    requireValid(!legacy || (action !== 'freezes' && action !== 'yanks'));
    const advisoryPath = ['exploited', 'amendments', 'withdrawal'].includes(action);
    requireValid(stage === 4 || !['amendments', 'withdrawal', 'acceptances'].includes(action));
    const hasPathId = advisoryPath || ['changes', 'scans'].includes(action);
    requireValid(role && (hasPathId ? typeof id === 'string' : id === null));
    const collection = advisoryPath ? this.advisories : this.deployments;
    const unknown = hasPathId && !collection.has(id);
    // Path and body errors precede key lookup, yet the first refusal reserves
    // a valid key. A missing advisory can exist by the time the request retries.
    let refusal = unknown ? new ApiError(404, 'not_found') : null;
    let body;
    try {
      body = readBody();
      checkBody(action, body, this.advisories.get(id));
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
    if (stage < 3 && body) requireValid(!('requires' in body));
    if (stage < 4 && body) requireValid(!('since' in body));
    const record = [action, id, key, body, teamId];
    if (rejectedHash !== null) record.push(rejectedHash);
    const event = stringify(record, true);
    const scope = (teamId === null ? role : 'team/' + teamId) + '/' + key;
    const first = this.replies.get(scope);
    if (first) {
      if (refusal) throw refusal;
      // Stage 2 fingerprinted rejected JSON. Stage 1 recorded only null,
      // so different newly legal bodies on one path remain indistinguishable.
      const old = first.rejection;
      if (old && old.action === action && old.id === id) {
        if (old.hash && old.hash === fingerprint(body)) return first.response;
        if (old.stage === 1 && (namesEcosystem(body) || 'requires' in body || 'since' in body)) return first.response;
      }
      if (first.event !== event) conflict('idempotency_key_reuse');
      return first.response;
    }
    let response;
    try {
      if (refusal) throw refusal;
      response = this.apply(action, id, body, teamId, stage);
      if (stage < 4 && response.body.advisory) {
        const { amended_day, withdrawn_day, ...advisory } = response.body.advisory;
        response = { ...response, body: { advisory } };
      }
      if (legacy) response = legacyResponse(response);
      if (body.day > this.day) this.day = body.day;
      this.pastSummaries.clear();
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      response = { status: err.status, body: err.body };
    }
    persist(legacy ? stringify([action, id, key, body], true) : event);
    const rejection = body === null ? { action, id, stage, hash: rejectedHash } : null;
    this.replies.set(scope, { event, response, rejection });
    return response;
  }
}
