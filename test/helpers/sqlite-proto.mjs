import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function encodeVarint(n) {
  if (typeof n !== 'bigint' && !Number.isSafeInteger(n)) throw new RangeError('Expected an integer or bigint');
  let value = BigInt(n);
  if (value < 0n || value > 0xffffffffffffffffn) throw new RangeError('Expected uint64');
  const bytes = [];
  while (value >= 128n) {
    bytes.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  return Buffer.from([...bytes, Number(value)]);
}

export function encodeField(fieldNo, wireType, payload) {
  if (!Number.isInteger(fieldNo) || fieldNo < 1 || fieldNo > 0x1fffffff) throw new RangeError('Invalid field number');
  const tag = encodeVarint(fieldNo * 8 + wireType);
  if (wireType === 0) return Buffer.concat([tag, encodeVarint(payload)]);
  const bytes = Buffer.from(payload);
  if (wireType === 2) return Buffer.concat([tag, encodeVarint(bytes.length), bytes]);
  if ((wireType === 1 && bytes.length === 8) || (wireType === 5 && bytes.length === 4)) {
    return Buffer.concat([tag, bytes]);
  }
  throw new RangeError('Unsupported wire type or invalid fixed width');
}

export function encodeLenField(fieldNo, bytesOrUtf8) {
  return encodeField(fieldNo, 2, bytesOrUtf8);
}

function createDb(filePath, populate) {
  if (filePath !== ':memory:') fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new DatabaseSync(filePath);
  try {
    db.exec('BEGIN');
    populate(db);
    db.exec('COMMIT');
    return filePath;
  } finally {
    db.close();
  }
}

/** Accept a steps array or { steps, genMetadata, executorMetadata, trajectoryMetadata }. */
export function createTrajectoryDb(filePath, rows = []) {
  const { steps = [], genMetadata = [], executorMetadata = [], trajectoryMetadata } =
    Array.isArray(rows) ? { steps: rows } : rows;
  return createDb(filePath, db => {
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER,
        error_details BLOB, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY DEFAULT 'main', data BLOB);
    `);
    const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)');
    for (const [i, row] of steps.entries()) {
      insert.run(row.idx ?? i, row.step_type ?? row.stepType ?? 0, row.status ?? 0,
        row.error_details ?? row.errorDetails ?? null, row.metadata ?? null, row.step_payload ?? row.stepPayload ?? null);
    }
    for (const [table, entries] of [['gen_metadata', genMetadata], ['executor_metadata', executorMetadata]]) {
      const stmt = db.prepare(`INSERT INTO ${table} VALUES (?, ?)`);
      for (const { idx, data } of entries) stmt.run(idx, data);
    }
    if (trajectoryMetadata != null) db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(trajectoryMetadata);
  });
}

/** State keys can also be conversation IDs for the shared state.vscdb reader. */
export function createStateDb(filePath, kvPairs = {}) {
  return createDb(filePath, db => {
    db.exec(`
      CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB);
      CREATE VIEW trajectory_metadata_blob AS SELECT key AS cid, value AS data FROM ItemTable;
    `);
    const insert = db.prepare('INSERT INTO ItemTable VALUES (?, ?)');
    const pairs = kvPairs[Symbol.iterator] ? kvPairs : Object.entries(kvPairs);
    for (const [key, value] of pairs) insert.run(key, value);
  });
}
