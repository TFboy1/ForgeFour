import { packageKey, requireValid } from './validation.mjs';

function upperBound(days, day) {
  let lo = 0, hi = days.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (days[mid] <= day) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function readDay(query, floor, latest) {
  const raw = query.get('as_of');
  if (raw === null) return latest;
  requireValid(/^\d+$/.test(raw) && query.getAll('as_of').length === 1);
  const value = BigInt(raw);
  requireValid(value >= floor && value <= latest);
  return value <= Number.MAX_SAFE_INTEGER ? Number(value) : value;
}

// Changes and scans replace deployment objects. Store one pointer per day,
// plus only the dates on which an exposure actually opened or closed.
export class Timeline {
  days = [];
  records = [];
  transitions = new Map();

  remember(day, deployment) {
    if (this.days.at(-1) !== day) this.days.push(day);
    this.records[this.days.length - 1] = deployment;
  }

  at(day) {
    return this.records[upperBound(this.days, day) - 1];
  }

  toggle(id, day) {
    if (!this.transitions.has(id)) this.transitions.set(id, []);
    this.transitions.get(id).push(day);
  }

  opened(id, day) {
    const dates = this.transitions.get(id);
    const count = upperBound(dates, day);
    // Taking all transitions on the requested day handles close + reopen.
    return count % 2 ? dates[count - 1] : null;
  }
}

// Edges describe what was declared, even if the running version is out of
// range. A root can enter a cycle. Visit each vertex at most once per root.
export function origins(packages, lookup) {
  const via = new Map(packages.map(p => [packageKey(p), []]));
  const edges = new Map(), children = new Set();
  for (const p of packages) {
    const targets = [];
    for (const req of lookup(p).requires) {
      const target = p.ecosystem + '/' + req.package;
      if (via.has(target)) {
        targets.push(target);
        children.add(target);
      }
    }
    edges.set(packageKey(p), targets);
  }
  // Scan results are sorted by ecosystem and package. Edges never cross ecosystems.
  for (const p of packages) {
    const root = packageKey(p);
    if (children.has(root)) continue;
    const stack = [root], seen = new Set();
    while (stack.length) {
      const key = stack.pop();
      if (seen.has(key)) continue;
      seen.add(key);
      via.get(key).push(p.package);
      stack.push(...edges.get(key));
    }
  }
  return via;
}
