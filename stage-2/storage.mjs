import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Fleet } from './fleet.mjs';
import { ApiError, fields, parse, requireValid, stringify } from './validation.mjs';

// Each line is one canonical request. The first line is the initial fleet.
// All subsequent decisions (including refusals and plans) are deterministic.
const format = 'exposure-2';
const legacyFormat = 'exposure-1';
const digest = (history, version = format) => createHash('sha256')
  .update(version === legacyFormat ? '' : version + '\n').update(history).digest('hex');

// A legacy prefix is immutable. Four-field records replay under stage 1;
// newer writes append the team identity (null for non-team writers) and
// optionally a digest of a rejected request.
function replay(lines, version = format) {
  const reset = parse(lines[0]);
  requireValid(stringify(reset, true) === lines[0]);
  const fleet = new Fleet(reset);
  let legacyPrefix = true;
  for (let i = 1; i < lines.length; i++) {
    const record = parse(lines[i]);
    requireValid(reset !== null && Array.isArray(record));
    if (record.length > 4) legacyPrefix = false;
    requireValid(legacyPrefix ? record.length === 4 : [5, 6].includes(record.length) && version === format);
    let appended = false;
    const [action, id, key, body, teamId, rejectedHash] = record;
    if (record.length === 6) {
      requireValid(body === null && typeof rejectedHash === 'string' && /^[a-f0-9]{64}$/.test(rejectedHash));
    }
    fleet.write(action, id, key, () => body, event => {
      requireValid(event === lines[i]);
      appended = true;
    }, teamId, legacyPrefix, rejectedHash);
    requireValid(appended);
  }
  return fleet;
}

export class Storage {
  constructor(directory) {
    mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(join(directory, 'fleet.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;' +
      'CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, line TEXT NOT NULL)');
    this.select = this.db.prepare('SELECT line FROM events ORDER BY seq');
    this.insert = this.db.prepare('INSERT INTO events(line) VALUES (?)');
    if (!this.db.prepare('SELECT 1 FROM events LIMIT 1').get()) this.insert.run('null');
    this.fleet = replay(this.lines());
  }

  lines() {
    return Array.from(this.select.iterate(), row => row.line);
  }

  append = event => {
    // Never serve another request from a dirty in-memory state after a disk failure.
    try {
      this.insert.run(event);
    } catch {
      process.exit(1);
    }
  };

  replace(fleet, lines) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM events');
      for (const line of lines) this.insert.run(line);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.fleet = fleet;
  }

  reset(body) {
    requireValid(body !== null);
    this.replace(new Fleet(body), [stringify(body, true)]);
  }

  export() {
    const history = this.lines().join('\n');
    return { format, history, sha256: digest(history) };
  }

  import(body) {
    fields(body, ['format', 'history', 'sha256']);
    requireValid([format, legacyFormat].includes(body.format) && typeof body.history === 'string'
      && digest(body.history, body.format) === body.sha256);
    const lines = body.history.split('\n');
    let candidate;
    try {
      candidate = replay(lines, body.format);
    } catch {
      throw new ApiError(422, 'validation_failed');
    }
    this.replace(candidate, lines);
  }
}
