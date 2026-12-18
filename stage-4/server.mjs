import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { Storage } from './storage.mjs';
import { missing, writers } from './fleet.mjs';
import { ApiError, parse, stringify } from './validation.mjs';

const store = new Storage(process.env.DATA_DIR || './data');
const decoder = new TextDecoder('utf-8', { fatal: true });
const ok = body => ({ status: 200, body });
const empty = { status: 204 };

function readBody(bytes) {
  let text;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw new ApiError(422, 'validation_failed');
  }
  return parse(text);
}

function decode(id) {
  try {
    return decodeURIComponent(id);
  } catch {
    missing();
  }
}

function authenticate(req, fleet) {
  const header = req.headers.authorization;
  const caller = /^Bearer /i.test(header) && fleet.callers.get(header.slice(7));
  if (!caller || req.headersDistinct.authorization.length !== 1) {
    throw new ApiError(401, 'unauthenticated');
  }
  return caller;
}

function allow(caller, ...roles) {
  if (!roles.includes(caller.role)) throw new ApiError(403, 'forbidden');
}

function get(fleet, caller, path, query) {
  if (path === '/summary') {
    allow(caller, 'ops');
    return ok(fleet.summary(query));
  }
  if (path === '/exposures') {
    allow(caller, 'ops', 'team');
    return ok(fleet.list(caller, query));
  }
  const route = /^\/(advisories|deployments)\/([^/]+)$/.exec(path);
  if (!route) missing();
  if (route[1] === 'advisories') {
    allow(caller, 'ops');
    return ok({ advisory: fleet.advisory(decode(route[2])) });
  }
  allow(caller, 'ops', 'team');
  return ok({ deployment: fleet.deployment(decode(route[2]), caller, query) });
}

function post(req, fleet, caller, path, bytes) {
  const route = /^\/(?:deployments\/([^/]+)\/(changes|scans)|advisories\/([^/]+)\/(exploited|amendments|withdrawal)|(tokens|releases|advisories|plans|yanks|freezes|acceptances))$/.exec(path);
  if (!route) missing();
  const action = route[2] ?? route[4] ?? route[5];
  if (action === 'freezes' || action === 'acceptances') allow(caller, 'team', 'ops');
  else allow(caller, writers.get(action));
  const id = route[1] || route[3] ? decode(route[1] ?? route[3]) : null;
  const keys = req.headersDistinct['idempotency-key'];
  return fleet.write(action, id, keys?.length === 1 ? keys[0] : null,
    () => readBody(bytes), store.append, caller.team_id);
}

// Split the raw path before decoding IDs. A literal "." or ".." is a legal ID.
function dispatch(req, bytes) {
  const [path, query] = req.url.split(/\?(.*)/s);
  if (req.method === 'GET') {
    if (path === '/health') return ok({ ready: true });
    if (path === '/dashboard') {
      return { status: 200, html: readFileSync(new URL('./dashboard.html', import.meta.url)) };
    }
    if (path === '/_test/export') return ok(store.export());
  }
  if (req.method === 'POST') {
    if (path === '/_test/reset') {
      store.reset(readBody(bytes));
      return empty;
    }
    if (path === '/_test/import') {
      store.import(readBody(bytes));
      return empty;
    }
  }
  const fleet = store.fleet;
  const caller = authenticate(req, fleet);
  if (req.method === 'GET') return get(fleet, caller, path, new URLSearchParams(query));
  if (req.method === 'POST') return post(req, fleet, caller, path, bytes);
  missing();
}

createServer(async (req, res) => {
  const chunks = [];
  try {
    for await (const chunk of req) chunks.push(chunk);
  } catch {
    return;
  }
  // No await between authorization, state selection, mutation, commit and response.
  // The event loop serializes those operations even with concurrent uploads.
  let result;
  try {
    result = dispatch(req, Buffer.concat(chunks));
  } catch (err) {
    if (!(err instanceof ApiError)) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":{"code":"internal_error","message":"internal error"}}');
      return;
    }
    result = err;
  }
  if (result.html) {
    res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
    res.end(result.html);
  } else if (result.status === 204) {
    res.writeHead(204);
    res.end();
  } else {
    res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(stringify(result.body));
  }
}).listen(Number(process.env.PORT || 8080), '0.0.0.0');
