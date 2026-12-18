import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Fleet } from './fleet.mjs';
import { ApiError, fields, parse, requireValid, stringify } from './validation.mjs';

// Each line is one canonical request. The first line is the initial fleet.
// All subsequent decisions (including refusals and plans) are deterministic.
const format = 'exposure-4';
const thirdFormat = 'exposure-3';
const previousFormat = 'exposure-2';
const legacyFormat = 'exposure-1';
const digest = (history, version = format) => createHash('sha256')
  .update(version === legacyFormat ? '' : version + '\n').update(history).digest('hex');

// Keep the boundary between imported and native operations in the journal.
// Stage 2 itself can contain a stage-1 prefix, identified by four fields.
// The first boundary retains the stage-2 as_of floor and the second
// retains the stage-3 floor on incoming scans and knowledge dates.
const header = (source = format, count = 0, migrated = 0) => stringify([source, count, migrated]);

function upgradeHeader(lines, source) {
  if (source === format) return;
  if (source === thirdFormat) {
    const original = parse(lines[1]);
    requireValid(Array.isArray(original) && original.length === 2 && stringify(original) === lines[1]);
    const [prefix, count] = original;
    requireValid([legacyFormat, previousFormat, thirdFormat].includes(prefix));
    lines[1] = header(prefix, count, lines.length - 2);
    return;
  }
  const count = lines.length - 1;
  lines.splice(1, 0, header(source, count, count));
}

function replay(lines) {
  const reset = parse(lines[0]);
  requireValid(stringify(reset, true) === lines[0]);
  const fleet = new Fleet(reset);
  const meta = parse(lines[1]);
  requireValid(Array.isArray(meta) && meta.length === 3);
  const [source, count, migrated] = meta;
  requireValid([format, thirdFormat, previousFormat, legacyFormat].includes(source)
    && Number.isSafeInteger(count) && Number.isSafeInteger(migrated)
    && count >= 0 && count <= migrated && migrated <= lines.length - 2
    && (source !== format || migrated === 0) && (source !== thirdFormat || count === 0)
    && header(source, count, migrated) === lines[1]);
  let legacyPrefix = true;
  for (let i = 2; i < lines.length; i++) {
    const record = parse(lines[i]);
    requireValid(reset !== null && Array.isArray(record));
    const imported = i < count + 2;
    if (record.length > 4) legacyPrefix = false;
    const stage = imported ? (legacyPrefix ? 1 : 2) : (i < migrated + 2 ? 3 : 4);
    requireValid(stage === 1 ? record.length === 4 : [5, 6].includes(record.length));
    requireValid(stage !== 2 || source === previousFormat);
    let appended = false;
    const [action, id, key, body, teamId, rejectedHash] = record;
    if (record.length === 6) {
      requireValid(body === null && typeof rejectedHash === 'string' && /^[a-f0-9]{64}$/.test(rejectedHash));
    }
    fleet.write(action, id, key, () => body, event => {
      requireValid(event === lines[i]);
      appended = true;
    }, teamId, stage, rejectedHash);
    requireValid(appended);
    // Only accepted requests advance fleet.day. Freeze endpoints and future
    // refusals cannot increase the lower bound of a migrated snapshot.
    if (i === count + 1 && source === previousFormat) fleet.historyFloor = fleet.day;
    if (i === migrated + 1) fleet.knownFloor = fleet.day;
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
    if (!this.db.prepare('SELECT 1 FROM events LIMIT 1').get()) {
      this.replace(new Fleet(null), ['null', header()]);
    } else {
      this.fleet = replay(this.lines());
    }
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
    this.replace(new Fleet(body), [stringify(body, true), header()]);
  }

  export() {
    const history = this.lines().join('\n');
    return { format, history, sha256: digest(history) };
  }

  import(body) {
    fields(body, ['format', 'history', 'sha256']);
    requireValid([format, thirdFormat, previousFormat, legacyFormat].includes(body.format) && typeof body.history === 'string'
      && digest(body.history, body.format) === body.sha256);
    const lines = body.history.split('\n');
    let candidate;
    try {
      upgradeHeader(lines, body.format);
      candidate = replay(lines);
    } catch {
      throw new ApiError(422, 'validation_failed');
    }
    this.replace(candidate, lines);
  }
}
