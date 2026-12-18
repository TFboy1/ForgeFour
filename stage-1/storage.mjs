import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Fleet } from './fleet.mjs';
import { ApiError, fields, parse, requireValid, stringify } from './validation.mjs';

// Each line is one canonical request. The first line is the initial fleet.
// All subsequent decisions (including refusals and plans) are deterministic.
const format = 'exposure-1';
const digest = history => createHash('sha256').update(history).digest('hex');

function replay(lines) {
  const reset = parse(lines[0]);
  requireValid(stringify(reset, true) === lines[0]);
  const fleet = new Fleet(reset);
  for (let i = 1; i < lines.length; i++) {
    const record = parse(lines[i]);
    requireValid(Array.isArray(record) && record.length === 4);
    let appended = false;
    const [action, id, key, body] = record;
    fleet.write(action, id, key, () => body, event => {
      requireValid(event === lines[i]);
      appended = true;
    });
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
    requireValid(body.format === format && typeof body.history === 'string' && digest(body.history) === body.sha256);
    const lines = body.history.split('\n');
    let candidate;
    try {
      candidate = replay(lines);
    } catch {
      throw new ApiError(422, 'validation_failed');
    }
    this.replace(candidate, lines);
  }
}
