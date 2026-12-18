// Resolve endpoints to release indices. For a given package, no incoming
// requirement can distinguish two versions between consecutive endpoints.
export function indexRequirements(packages, lowerBound) {
  for (const pkg of packages.values()) {
    pkg.boundaries = new Set();
    pkg.shared = pkg.versions[0].ecosystem !== 'plain';
  }
  for (const pkg of packages.values()) {
    pkg.edges = pkg.versions.map(release => (release.requires ?? []).map(req => {
      const target = packages.get(release.ecosystem + '/' + req.package);
      if (!target) return { target: null };
      const { introduced, fixed } = req.range;
      const lo = introduced === null ? 0 : lowerBound(target.versions, introduced);
      const hi = fixed === null ? target.versions.length : lowerBound(target.versions, fixed);
      target.boundaries.add(lo);
      target.boundaries.add(hi);
      return { target, lo, hi };
    }));
  }
  for (const pkg of packages.values()) {
    let band = 0;
    pkg.signature = pkg.edges.map((edges, i) => {
      if (pkg.boundaries.has(i)) band++;
      const out = edges.map(e => e.target ? e.target.key + ':' + e.lo + ':' + e.hi : '?');
      return band + '|' + out.sort().join('|');
    });
  }
}

const inside = (i, edge) => i >= edge.lo && i < edge.hi;
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const free = (row, i, paid) => row.pkg.shared && paid.has(row.pkg.versions[i]);

function prepare(graph) {
  for (const row of graph.values()) {
    row.incoming = [];
    row.lockedEdges = [];
    row.options = [];
    row.selected = null;
    for (let i = row.current + 1; i < row.pkg.versions.length; i++) {
      if (row.pkg.versions[i].yanked) continue;
      // A scan cannot acquire a missing package through an upgrade.
      if (row.pkg.edges[i].some(edge => !graph.has(edge.target) || edge.lo >= edge.hi ||
          graph.get(edge.target).current >= edge.hi)) continue;
      row.options.push(i);
    }
    row.options.sort((i, j) => row.gain[j] - row.gain[i] ||
      row.closed[j] - row.closed[i] || j - i);
  }
  for (const row of graph.values()) {
    for (const edge of row.pkg.edges[row.current]) {
      graph.get(edge.target)?.incoming.push({ source: row, edge });
    }
  }
}

// Search only packages forced to change by a chosen release. If a
// requirement fails and one endpoint is fixed, the other endpoint must
// change in every extension. Never disturb unrelated old inconsistencies.
function extension(graph, root, paid, budget) {
  const chosen = new Map();
  let best = null;
  // Both permanent and tentative incoming constraints are kept on the
  // target. Reject a branch as soon as any mandatory package has no support.
  function possible(row, i) {
    if (row === root && !row.closed[i]) return false;
    for (const edge of row.lockedEdges) if (!inside(i, edge)) return false;
    for (const edge of row.pkg.edges[i]) {
      const target = graph.get(edge.target);
      const fixed = target.selected ?? chosen.get(target);
      if (fixed !== undefined && !inside(fixed, edge)) return false;
    }
    return true;
  }
  function search(pending, left) {
    if (!pending.size) return true;
    let next, fewest = Infinity, minimumCost = 0;
    for (const row of pending) {
      let count = row.options.length, canReuse = false;
      if (pending.size > 1) {
        count = 0;
        for (const i of row.options) {
          if (!possible(row, i)) continue;
          count++;
          if (free(row, i, paid)) canReuse = true;
        }
      } else if (row.pkg.shared && paid.size) {
        canReuse = row.options.some(i => free(row, i, paid));
      }
      if (!count) return false;
      if (count < fewest || (count === fewest && row.pkg.key < next.pkg.key)) {
        next = row;
        fewest = count;
      }
      if (!canReuse) minimumCost++;
    }
    if (minimumCost > left || !fewest) return false;
    const tried = new Set();
    // Already paid targets can unlock a repair even with no slots left.
    const passes = next.pkg.shared && paid.size ? [true, false] : [false];
    for (const reuse of passes) {
      if (!reuse && !left) continue;
      if (next === root) tried.clear();
      for (const i of next.options) {
        if (free(next, i, paid) !== reuse || !possible(next, i)) continue;
        // Same outgoing constraints and incoming range memberships. A paid
        // representative leaves at least as many slots as an unpaid one.
        const signature = next.pkg.signature[i];
        if (tried.has(signature)) continue;
        tried.add(signature);
        const forced = new Set(pending);
        forced.delete(next);
        for (const edge of next.pkg.edges[i]) {
          const target = graph.get(edge.target);
          target.lockedEdges.push(edge);
          if (target.selected === null && !chosen.has(target) && !inside(target.current, edge)) forced.add(target);
        }
        for (const { source, edge } of next.incoming) {
          if (source.selected === null && !chosen.has(source) && !inside(i, edge)) forced.add(source);
        }
        chosen.set(next, i);
        const solved = search(forced, left - Number(!reuse));
        for (const edge of next.pkg.edges[i]) graph.get(edge.target).lockedEdges.pop();
        if (solved && next !== root) return true;
        if (solved) {
          // A good fix on the root may force a much riskier dependency.
          // Compare feasible alternatives by the effect of the entire set.
          let gain = 0, cost = 0;
          for (const [row, index] of chosen) {
            gain += row.gain[index];
            if (!free(row, index, paid)) cost++;
          }
          if (!best || gain > best.gain || (gain === best.gain && cost < best.cost)) {
            best = { gain, cost, moves: [...chosen] };
          }
          chosen.clear();
          // Targets are ordered by standalone gain. Once an unforced
          // top-ranked repair fits, no support cost needs to be avoided.
          if (!forced.size && i === root.best && gain >= 0) return true;
          continue;
        }
        chosen.delete(next);
      }
    }
    return false;
  }
  search(new Set([root]), budget);
  return best?.moves.sort(([a], [b]) => lexical(a.pkg.key, b.pkg.key));
}

// A proposal may have been generated before another proposal for the same
// deployment won. Re-evaluate all incident edges against the final versions.
function compatible(graph, moves) {
  const changes = new Map(moves);
  for (const [row, i] of moves) {
    if (row.selected !== null) return false;
    for (const edge of row.lockedEdges) if (!inside(i, edge)) return false;
    for (const edge of row.pkg.edges[i]) {
      const target = graph.get(edge.target);
      if (!inside(changes.get(target) ?? target.selected ?? target.current, edge)) return false;
    }
    for (const { source, edge } of row.incoming) {
      if (source.selected === null && !changes.has(source) && !inside(i, edge)) return false;
    }
  }
  return true;
}

function proposals(graphs, paid, budget) {
  const groups = new Map();
  for (const graph of graphs) {
    for (const row of graph.values()) {
      if (row.best < 0 || row.selected !== null) continue;
      const moves = extension(graph, row, paid, budget);
      if (!moves) continue;
      // All edges stay in the same ecosystem. A plain bundle pays once
      // per deployment, other bundles can be shared across deployments.
      const key = (row.pkg.shared ? '' : row.id) + '|' +
        moves.map(([r, i]) => r.pkg.key + ':' + i).join('|');
      let group = groups.get(key);
      if (!group) {
        const cost = moves.filter(([r, i]) => !free(r, i, paid)).length;
        group = { key, cost, gain: 0, closed: 0, proposals: new Map() };
        groups.set(key, group);
      }
      if (group.proposals.has(graph)) continue;
      group.proposals.set(graph, moves);
      for (const [r, i] of moves) {
        group.gain += r.gain[i];
        group.closed += r.closed[i];
      }
    }
  }
  return [...groups.values()].sort((a, b) =>
    Number(b.cost === 0) - Number(a.cost === 0) ||
    b.gain * (a.cost || 1) - a.gain * (b.cost || 1) ||
    b.closed - a.closed || a.cost - b.cost || lexical(a.key, b.key));
}

export function solve(graphs, slots, upgrade) {
  const paid = new Set(), upgrades = [];
  for (const graph of graphs) prepare(graph);
  // Each productive round fixes at least one additional deployment/package.
  // A new shared target may make a previously unaffordable bundle fit.
  for (;;) {
    const before = upgrades.length;
    for (const group of proposals(graphs, paid, slots)) {
      for (const [graph, moves] of group.proposals) {
        const cost = moves.filter(([row, i]) => !free(row, i, paid)).length;
        if (cost > slots || !compatible(graph, moves)) continue;
        slots -= cost;
        for (const [row, i] of moves) {
          row.selected = i;
          const release = row.pkg.versions[i];
          if (row.pkg.shared) paid.add(release);
          for (const edge of row.pkg.edges[i]) graph.get(edge.target).lockedEdges.push(edge);
          upgrades.push(upgrade(row, release));
        }
      }
    }
    if (upgrades.length === before) break;
  }
  return upgrades.sort((a, b) => lexical(a.deployment_id, b.deployment_id) ||
    lexical(a.ecosystem, b.ecosystem) || lexical(a.package, b.package));
}
