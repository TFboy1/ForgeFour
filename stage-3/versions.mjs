// Parse without normalizing the original records. Components have at most
// nine digits, so numerical comparisons of individual runs are exact.
const num = '(?:0|[1-9][0-9]{0,8})';
const core = num + '(?:\\.' + num + '){2}';
const identifiers = '[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*';
const plain = new RegExp('^' + core + '$');
const wren = new RegExp('^(' + core + ')(?:-(' + identifiers + '))?(?:\\+' + identifiers + ')?$');
const heron = new RegExp('^(?:(' + num + ')!)?(' + num + '(?:\\.' + num +
  '){0,4})(?:(a|b|rc|\\.post|\\.dev)(' + num + '))?$');
const suffixes = ['.dev', 'a', 'b', 'rc', undefined, '.post'];
const crane = new RegExp('^(?:(' + num + '):)?([0-9][0-9A-Za-z.+~]*)(?:-([0-9A-Za-z.+~]+))?$');
const numeric = new RegExp('^' + num + '$');
const numbers = text => text.split('.').map(Number);
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function craneRuns(part) {
  const result = [];
  const pattern = /([^0-9]*)([0-9]*)/y;
  while (pattern.lastIndex < part.length) {
    const [, text, digits] = pattern.exec(part);
    result.push([text, Number(digits)]);
  }
  return result;
}

function parse(ecosystem, text) {
  if (ecosystem === 'plain') return plain.test(text) ? numbers(text) : null;
  if (ecosystem === 'wren') {
    const m = wren.exec(text);
    if (!m) return null;
    const pre = m[2]?.split('.');
    if (pre?.some(id => /^[0-9]+$/.test(id) && !numeric.test(id))) return null;
    return { release: numbers(m[1]), pre: pre?.map(id => numeric.test(id) ? Number(id) : id) };
  }
  if (ecosystem === 'heron') {
    const m = heron.exec(text);
    if (!m) return null;
    const release = numbers(m[2]);
    while (release.length < 5) release.push(0);
    return [Number(m[1] ?? 0), ...release, suffixes.indexOf(m[3]), Number(m[4] ?? 0)];
  }
  if (ecosystem === 'crane') {
    const m = crane.exec(text);
    if (!m || /[0-9]{10}/.test(text)) return null;
    return { epoch: Number(m[1] ?? 0), upstream: craneRuns(m[2]), revision: craneRuns(m[3] ?? '0') };
  }
  return null;
}

// Releases and advisory bounds recur on every scan. Bound this cache even
// when many distinct spellings of the same version appear in requests.
const cache = new Map();
function parsed(ecosystem, text) {
  if (typeof ecosystem !== 'string' || typeof text !== 'string' ||
      !text.length || text.length > 64 || ecosystem.length > 5) return null;
  const key = ecosystem + '/' + text;
  if (cache.has(key)) return cache.get(key);
  const value = parse(ecosystem, text);
  if (value) {
    if (cache.size >= 32768) cache.clear();
    cache.set(key, value);
  }
  return value;
}

export function validVersion(ecosystem, text) {
  return parsed(ecosystem, text) !== null;
}

function compareNumbers(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function comparePre(a, b) {
  if (!a || !b) return Number(!a) - Number(!b);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    if (typeof a[i] !== typeof b[i]) return typeof a[i] === 'number' ? 1 : -1;
    return order(a[i], b[i]);
  }
  return a.length - b.length;
}

function rank(c) {
  if (c === '~') return -1;
  if (c === undefined) return 0;
  if (c === '.') return 123;
  if (c === '+') return 124;
  return c.charCodeAt(0);
}

function compareRuns(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, m] = a[i] ?? ['', 0];
    const [y, n] = b[i] ?? ['', 0];
    for (let j = 0; j < Math.max(x.length, y.length); j++) {
      if (x[j] !== y[j]) return rank(x[j]) - rank(y[j]);
    }
    if (m !== n) return m - n;
  }
  return 0;
}

export function compareVersions(ecosystem, a, b) {
  const x = parsed(ecosystem, a), y = parsed(ecosystem, b);
  if (!x || !y) throw new TypeError('Invalid version');
  if (ecosystem === 'wren') return compareNumbers(x.release, y.release) || comparePre(x.pre, y.pre);
  if (ecosystem === 'crane') return x.epoch - y.epoch ||
    compareRuns(x.upstream, y.upstream) || compareRuns(x.revision, y.revision);
  return compareNumbers(x, y);
}
