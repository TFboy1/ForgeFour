// Keep version components separate. A single three-component integer can
// exceed the precision of a Number even with valid version strings.
const parts = version => version.split('.').map(Number);
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function lowerBound(versions, text) {
  const key = parts(text);
  let low = 0, high = versions.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (compare(versions[mid].key, key) < 0) low = mid + 1;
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
    const name = release.package;
    if (!packages.has(name)) packages.set(name, { versions: [], issues: [] });
    packages.get(name).versions.push({ version: release.version, key: parts(release.version) });
  }
  for (const { versions } of packages.values()) versions.sort((a, b) => compare(a.key, b.key));
  for (const issue of advisories) {
    const pkg = packages.get(issue.package);
    if (!pkg || issue.published_day > day) continue;
    const exploited = issue.exploited_day !== null && issue.exploited_day <= day;
    pkg.issues.push({
      id: issue.advisory_id,
      weight: issue.severity * (exploited ? 10 : 1),
      spans: intervals(pkg.versions, issue.ranges)
    });
  }
  return packages;
}

// Only today's loss is certain. Also value the days before the next
// maintenance window, when a deferred patch cannot be scheduled again.
function bestUpgrade(pkg, current, open, day, horizon) {
  const { issues, versions } = pkg;
  const first = lowerBound(versions, current) + 1;
  if (first >= versions.length) return null;

  // Difference arrays avoid evaluating every advisory at every release.
  const risk = new Float64Array(versions.length + 1);
  const remaining = new Int32Array(versions.length + 1);
  let before = 0;
  for (const { id, weight, spans } of issues) {
    const exposure = open.get(id);
    // An exposure opened today cannot become overdue within seven days.
    let overdueDays = 0;
    if (exposure) {
      const delta = typeof day === 'bigint' || typeof exposure.fix_by === 'bigint'
        ? Number(BigInt(exposure.fix_by) - BigInt(day)) : exposure.fix_by - day;
      overdueDays = Math.max(0, horizon - Math.max(0, delta + 1));
    }
    const cost = weight * (horizon + 4 * overdueDays);
    if (exposure) before += cost;
    for (const [lo, hi] of spans) {
      risk[lo] += cost;
      risk[hi] -= cost;
      if (exposure) {
        remaining[lo]++;
        remaining[hi]--;
      }
    }
  }

  let after = 0, stillOpen = 0, best = null;
  for (let i = 0; i < versions.length; i++) {
    after += risk[i];
    stillOpen += remaining[i];
    const closed = open.size - stillOpen;
    if (i < first || closed === 0) continue;
    // Keep a legal candidate even when it has zero or negative net gain.
    // On equal risk and closure count prefer the newest released version.
    const gain = before - after;
    if (!best || gain > best.gain || (gain === best.gain && closed >= best.closed)) {
      best = { version: versions[i].version, gain, closed };
    }
  }
  return best;
}

export function plan({ day, slots, deployments, releases, advisories, exposures }) {
  if (!slots || !exposures.length) return [];
  const packages = catalog(releases, advisories, day);
  const weekday = typeof day === 'bigint' ? Number(day % 7n) : day % 7;
  const byDeployment = new Map();
  for (const exposure of exposures) {
    const { deployment_id: id, package: name, advisory_id } = exposure;
    if (!byDeployment.has(id)) byDeployment.set(id, new Map());
    const groups = byDeployment.get(id);
    if (!groups.has(name)) groups.set(name, new Map());
    groups.get(name).set(advisory_id, exposure);
  }

  const choices = [];
  for (const deployment of deployments) {
    const { deployment_id, windows, criticality } = deployment;
    const groups = byDeployment.get(deployment_id);
    if (!groups || !windows.includes(weekday)) continue;
    const horizon = Math.min(...windows.map(w => (w - weekday + 7) % 7 || 7));
    for (const { package: name, version } of deployment.packages) {
      const open = groups.get(name);
      if (!open) continue;
      const best = bestUpgrade(packages.get(name), version, open, day, horizon);
      if (best) choices.push({
        gain: criticality * best.gain,
        closed: best.closed,
        upgrade: { deployment_id, package: name, version: best.version }
      });
    }
  }
  choices.sort((a, b) => b.gain - a.gain || b.closed - a.closed ||
    lexical(a.upgrade.deployment_id, b.upgrade.deployment_id) ||
    lexical(a.upgrade.package, b.upgrade.package));
  return choices.slice(0, slots).map(choice => choice.upgrade);
}
