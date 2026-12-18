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

export function readKnown(query, day, floor, latest) {
  const raw = query.get('known');
  if (raw === null) return latest;
  requireValid(query.has('as_of') && /^\d+$/.test(raw) && query.getAll('known').length === 1);
  const known = BigInt(raw);
  requireValid(known >= day && known >= floor && known <= latest);
  return known <= Number.MAX_SAFE_INTEGER ? Number(known) : known;
}

// Events are in effective-day order. Equal days retain acceptance order.
// Only scans can arrive out of order. Their seen field is the high-water
// day when received, exactly the cutoff used by a "known" query.
export function eventEnd(events, day, sequence = Infinity) {
  let lo = 0, hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const e = events[mid];
    if (e.day < day || (e.day === day && e.sequence <= sequence)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Timeline {
  days = [];
  records = [];
  transitions = new Map();
  events = [];
  scans = [];
  acceptances = new Map();
  current = { packages: [], last_scan_day: null, open: new Map() };

  constructor(coverage) {
    this.coverage = coverage;
  }

  remember(day, deployment) {
    if (this.days.at(-1) !== day) this.days.push(day);
    this.records[this.days.length - 1] = deployment;
  }

  at(day) {
    const settings = this.records[upperBound(this.days, day) - 1];
    const scan = this.scans[eventEnd(this.scans, day) - 1];
    return { ...settings, packages: scan?.packages ?? [], last_scan_day: scan?.day ?? null };
  }

  accept(acceptance) {
    const key = acceptance.advisory_id;
    if (!this.acceptances.has(key)) this.acceptances.set(key, []);
    this.acceptances.get(key).push(acceptance);
  }

  acceptedUntil(id, day) {
    let until = null;
    const records = this.acceptances.get(id);
    if (records) {
      for (const a of records) {
        if (a.from > day) break;
        if (a.until >= day && (until === null || a.until > until)) until = a.until;
      }
    }
    return until;
  }

  // Rebuild the exposure state immediately before a changed suffix. The
  // transition index is only truncated for a real correction, never a read.
  baseline(day, truncate) {
    const scan = this.scans[eventEnd(this.scans, day, -1) - 1];
    const open = new Map();
    for (const [id, dates] of this.transitions) {
      let n = dates.length;
      while (n && dates[n - 1] >= day) n--;
      if (n % 2) open.set(id, dates[n - 1]);
      if (truncate) dates.length = n;
    }
    return { packages: scan?.packages ?? [], last_scan_day: scan?.day ?? null, open };
  }

  apply(state, event, save) {
    const { day } = event;
    const set = (id, holds) => {
      if (state.open.has(id) === holds) return;
      if (holds) state.open.set(id, day);
      else state.open.delete(id);
      if (save) {
        if (!this.transitions.has(id)) this.transitions.set(id, []);
        this.transitions.get(id).push(day);
      }
    };
    if (event.packages) {
      state.packages = event.packages;
      state.last_scan_day = day;
    }
    this.coverage(state, event, set);
  }

  add(event) {
    if (event.packages) this.scans.splice(eventEnd(this.scans, event.day), 0, event);
    const index = eventEnd(this.events, event.day);
    if (index === this.events.length) {
      this.events.push(event);
      this.apply(this.current, event, true);
      return;
    }
    this.events.splice(index, 0, event);
    this.current = this.baseline(event.day, true);
    for (let i = eventEnd(this.events, event.day, -1); i < this.events.length; i++) {
      this.apply(this.current, this.events[i], true);
    }
  }

  // Unseen scans can only fall in the final 14 days before the knowledge
  // cutoff. Re-evaluate that suffix on a private state when necessary.
  asOf(day, known) {
    const end = eventEnd(this.scans, day);
    let first;
    for (let i = end - 1; i >= 0; i--) {
      const scan = this.scans[i];
      if (BigInt(scan.day) + 14n <= known) break;
      if (scan.seen > known) first = scan.day;
    }
    if (first !== undefined) {
      const state = this.baseline(first, false);
      for (let i = eventEnd(this.events, first, -1); i < this.events.length; i++) {
        const event = this.events[i];
        if (event.day > day) break;
        if (event.seen <= known) this.apply(state, event, false);
      }
      return state;
    }
    const scan = this.scans[end - 1];
    const open = new Map();
    for (const [id, dates] of this.transitions) {
      const n = upperBound(dates, day);
      if (n % 2) open.set(id, dates[n - 1]);
    }
    return { packages: scan?.packages ?? [], last_scan_day: scan?.day ?? null, open };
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
