import { compareVersions } from './versions.mjs';
import { solve, indexRequirements } from './solver.mjs';

const packageKey = item => item.ecosystem + '/' + item.package;
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const grace = severity => severity >= 90 ? 7 : severity >= 70 ? 30 : severity >= 40 ? 90 : 180;

// Subtract before conversion so even a large absolute day keeps its
// exact position relative to the short maintenance interval.
function offset(date, day) {
  return typeof day === 'bigint' || typeof date === 'bigint'
    ? Number(BigInt(date) - BigInt(day)) : date - day;
}

function lowerBound(versions, text) {
  let low = 0, high = versions.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const { ecosystem, version } = versions[mid];
    if (compareVersions(ecosystem, version, text) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

// Translate the union of advisory ranges to disjoint half-open intervals
// of release indices, once per package. Count overlapping ranges only once.
function intervals(versions, ranges) {
  const rangesByIndex = ranges.map(({ introduced, fixed }) => [
    introduced === null ? 0 : lowerBound(versions, introduced),
    fixed === null ? versions.length : lowerBound(versions, fixed)
  ]).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [lo, hi] of rangesByIndex) {
    if (lo >= hi) continue;
    const last = merged.at(-1);
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  return merged;
}

function catalog(releases, advisories, day) {
  const packages = new Map();
  for (const release of releases) {
    if (release.day > day) continue;
    const key = packageKey(release);
    if (!packages.has(key)) packages.set(key, { key, versions: [], issues: [], rows: [] });
    // Keep yanked versions in the index: a running scan may name one.
    packages.get(key).versions.push(release);
  }
  for (const { versions } of packages.values()) {
    versions.sort((a, b) => compareVersions(a.ecosystem, a.version, b.version));
  }
  for (const issue of advisories) {
    const pkg = packages.get(packageKey(issue));
    if (!pkg || issue.published_day > day ||
        (issue.withdrawn_day != null && issue.withdrawn_day <= day)) continue;
    const exploited = issue.exploited_day !== null && issue.exploited_day <= day;
    pkg.issues.push({
      id: issue.advisory_id,
      graceDays: grace(issue.severity),
      weight: issue.severity * (exploited ? 10 : 1),
      spans: intervals(pkg.versions, issue.ranges)
    });
  }
  return packages;
}

// Only today's loss is certain. Also value the days before the next
// maintenance window, when a deferred patch cannot be scheduled again.
function evaluate(pkg, current, open, day, horizon, deployment, dependencies) {
  const { issues, versions } = pkg;
  const first = lowerBound(versions, current) + 1;
  if (!dependencies && first >= versions.length) return null;

  // Difference arrays avoid evaluating every advisory at every release.
  const risk = new Float64Array(versions.length + 1);
  const remaining = new Int32Array(versions.length + 1);
  let before = 0, eligible = 0;
  for (const { id, weight, graceDays, spans } of issues) {
    const exposure = open.get(id);
    // Acceptance suppresses both base and overdue weights through its
    // inclusive end. It never moves the deadline or resets the opening.
    // An acceptance belongs to a deployment/advisory pair. A target may
    // re-open an issue that has no entry in today's open exposure list.
    const until = exposure ? exposure.accepted_until : deployment.acceptedUntil?.(id);
    const acceptedDays = until != null && until >= day
      ? Math.min(horizon, offset(until, day) + 1) : 0;
    let overdueDays = 0;
    if (exposure) {
      const deadline = exposure.opened_day == null ? offset(exposure.fix_by, day)
        : offset(exposure.opened_day, day) + graceDays;
      overdueDays = Math.max(0, horizon - Math.max(acceptedDays, deadline + 1));
      if (!acceptedDays) eligible++;
    }
    // A newly introduced exposure cannot be overdue in this <=7 day window.
    const cost = weight * (horizon - acceptedDays + 4 * overdueDays);
    if (exposure) before += cost;
    for (const [lo, hi] of spans) {
      risk[lo] += cost;
      risk[hi] -= cost;
      if (exposure && !acceptedDays) {
        remaining[lo]++;
        remaining[hi]--;
      }
    }
  }

  // Reuse the arrays for the benefit and number of closures at each target.
  let after = 0, stillOpen = 0, best = -1;
  for (let i = 0; i < versions.length; i++) {
    after += risk[i];
    stillOpen += remaining[i];
    const closed = eligible - stillOpen;
    risk[i] = remaining[i] = 0;
    if (i < first || versions[i].yanked) continue;
    risk[i] = (before - after) * deployment.criticality;
    remaining[i] = closed;
    if (closed === 0) continue;
    if (best < 0 || risk[i] > risk[best] ||
        (risk[i] === risk[best] && closed >= remaining[best])) {
      best = i;
    }
  }
  if (!dependencies && best < 0) return null;
  return { id: deployment.deployment_id, gain: risk, closed: remaining, best, current: first - 1, pkg };
}

function upgrade(row, release) {
  const { ecosystem, package: name, version } = release;
  return { deployment_id: row.id, ecosystem, package: name, version };
}

// Each column represents a single slot. For a shared column, accumulate
// the gain of every deployment that can close an exposure at this version.
function updateColumns(pkg, row, sign) {
  for (let i = 0; i < pkg.versions.length; i++) {
    if (!row.closed[i]) continue;
    pkg.gain[i] += sign * row.gain[i];
    pkg.closed[i] += sign * row.closed[i];
  }
}

function nextShared(pkg) {
  let best = -1;
  for (let i = 0; i < pkg.versions.length; i++) {
    if (!pkg.closed[i]) continue;
    if (best < 0 || pkg.gain[i] > pkg.gain[best] ||
        (pkg.gain[i] === pkg.gain[best] && pkg.closed[i] >= pkg.closed[best])) best = i;
  }
  if (best < 0) return null;
  return { pkg, index: best, gain: pkg.gain[best], closed: pkg.closed[best], key: pkg.key };
}

const rank = (a, b) => b.gain - a.gain || b.closed - a.closed || lexical(a.key, b.key);

export function plan({ day, slots, deployments, releases, advisories, exposures }) {
  if (!slots || !exposures.length) return [];
  const packages = catalog(releases, advisories, day);
  const dependencies = releases.some(r => r.requires?.length);
  if (dependencies) indexRequirements(packages, lowerBound);
  const weekday = typeof day === 'bigint' ? Number(day % 7n) : day % 7;
  const byDeployment = new Map();
  for (const exposure of exposures) {
    const { deployment_id: id, advisory_id } = exposure;
    const name = packageKey(exposure);
    if (!byDeployment.has(id)) byDeployment.set(id, new Map());
    const groups = byDeployment.get(id);
    if (!groups.has(name)) groups.set(name, new Map());
    groups.get(name).set(advisory_id, exposure);
  }

  const plain = [], shared = new Map(), graphs = [];
  for (const deployment of deployments) {
    const { deployment_id, windows, frozen } = deployment;
    const groups = byDeployment.get(deployment_id);
    if (frozen || !groups || !windows.includes(weekday)) continue;
    const horizon = Math.min(...windows.map(w => (w - weekday + 7) % 7 || 7));
    const graph = new Map();
    for (const item of deployment.packages) {
      const key = packageKey(item);
      const open = groups.get(key);
      if (!open && !dependencies) continue;
      const pkg = packages.get(key);
      const row = evaluate(pkg, item.version, open ?? new Map(), day, horizon, deployment, dependencies);
      if (!row) continue;
      if (dependencies) {
        graph.set(pkg, row);
        continue;
      }
      if (item.ecosystem === 'plain') {
        plain.push({ gain: row.gain[row.best], closed: row.closed[row.best],
          key: key + '/' + row.id, upgrade: upgrade(row, pkg.versions[row.best]) });
      } else {
        if (!pkg.rows.length) {
          pkg.gain = new Float64Array(pkg.versions.length);
          pkg.closed = new Int32Array(pkg.versions.length);
        }
        pkg.rows.push(row);
        updateColumns(pkg, row, 1);
      }
    }
    if (graph.size) graphs.push(graph);
  }
  if (dependencies) return solve(graphs, slots, upgrade);
  for (const pkg of packages.values()) if (pkg.rows.length) shared.set(pkg, nextShared(pkg));
  plain.sort(rank);
  const upgrades = [];
  let cursor = 0;
  for (let used = 0; used < slots; used++) {
    let best = plain[cursor];
    for (const candidate of shared.values()) {
      if (!best || rank(candidate, best) < 0) best = candidate;
    }
    if (!best) break;
    if (best.upgrade) {
      upgrades.push(best.upgrade);
      cursor++;
      continue;
    }

    // Include all compatible deployments, even on the last slot. Remove
    // their benefits from every alternative before choosing the next slot.
    const { pkg, index } = best;
    pkg.rows = pkg.rows.filter(row => {
      if (!row.closed[index]) return true;
      upgrades.push(upgrade(row, pkg.versions[index]));
      updateColumns(pkg, row, -1);
      return false;
    });
    if (pkg.rows.length) shared.set(pkg, nextShared(pkg));
    else shared.delete(pkg);
  }
  return upgrades.sort((a, b) => lexical(a.deployment_id, b.deployment_id) ||
    lexical(a.ecosystem, b.ecosystem) || lexical(a.package, b.package));
}
