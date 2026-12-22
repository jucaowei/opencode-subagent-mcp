import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Journal } from './upgrade/journal.js';

// Temporary directories are intentionally left in place for inspection.
function makeTempDir() {
  return fs.mkdtempSync(path.join(process.cwd(), 'lifecycle-test-'));
}

function makeRecord(base, overrides = {}) {
  return {
    id: 'ses_00000001',
    status: 'running',
    directory: path.join(base, 'work', 'default'),
    model: 'provider/model',
    description: 'lifecycle test record',
    pid: 12345,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

function walkFiles(root) {
  const files = [];
  const pending = [root];

  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }

  return files;
}

function snapshotFiles(root) {
  const snapshot = new Map();
  for (const file of walkFiles(root)) {
    snapshot.set(file, fs.readFileSync(file));
  }
  return snapshot;
}

test('save and get round-trip all fields and statuses synchronously', () => {
  const base = makeTempDir();
  const journal = new Journal(path.join(base, 'journal'));
  const statuses = ['running', 'completed', 'stopped', 'failed'];
  const records = statuses.map((status, index) =>
    makeRecord(base, {
      id: `ses_0000000${index + 1}`,
      status,
      directory: path.join(base, 'work', `project-${index + 1}`),
      model: `provider/model-${index + 1}`,
      description: `task ${index + 1}`,
      pid: 2000 + index,
      updatedAt: 1700000000000 + index * 1000,
    }),
  );

  for (const record of records) {
    journal.save(record);
  }

  for (const record of records) {
    assert.deepEqual(journal.get(record.id), record);
  }

  assert.equal(journal.get('ses_deadbeef'), undefined);
});

test('list returns only records in the exact absolute directory, newest updatedAt first', () => {
  const base = makeTempDir();
  const journal = new Journal(path.join(base, 'journal'));
  const alpha = path.join(base, 'work', 'alpha');
  const alphaSibling = path.join(base, 'work', 'alpha-other');
  const beta = path.join(base, 'work', 'beta');

  const alphaOld = makeRecord(base, {
    id: 'ses_00000001',
    directory: alpha,
    updatedAt: 300,
  });
  const alphaOldest = makeRecord(base, {
    id: 'ses_00000002',
    directory: alpha,
    updatedAt: 100,
  });
  const betaRecord = makeRecord(base, {
    id: 'ses_00000003',
    directory: beta,
    updatedAt: 500,
  });
  const alphaMiddle = makeRecord(base, {
    id: 'ses_00000004',
    directory: alpha,
    updatedAt: 200,
  });
  const alphaSiblingRecord = makeRecord(base, {
    id: 'ses_00000005',
    directory: alphaSibling,
    updatedAt: 400,
  });

  for (const record of [
    alphaOld,
    alphaOldest,
    betaRecord,
    alphaMiddle,
    alphaSiblingRecord,
  ]) {
    journal.save(record);
  }

  assert.deepEqual(journal.list(alpha), [alphaOld, alphaMiddle, alphaOldest]);
  assert.deepEqual(journal.list(beta), [betaRecord]);
  assert.deepEqual(journal.list(alphaSibling), [alphaSiblingRecord]);
  assert.deepEqual(journal.list(path.join(base, 'work', 'missing')), []);
});

test('records remain readable across Journal instances sharing a root directory', () => {
  const base = makeTempDir();
  const root = path.join(base, 'journal');
  const directory = path.join(base, 'work', 'shared');
  const writer = new Journal(root);
  const first = makeRecord(base, {
    id: 'ses_00000001',
    directory,
    updatedAt: 1000,
  });
  const second = makeRecord(base, {
    id: 'ses_00000002',
    directory,
    status: 'completed',
    updatedAt: 2000,
  });

  writer.save(first);
  writer.save(second);

  const reader = new Journal(root);
  assert.deepEqual(reader.get(first.id), first);
  assert.deepEqual(reader.get(second.id), second);
  assert.deepEqual(reader.list(directory), [second, first]);

  const updated = { ...second, status: 'failed', updatedAt: 3000 };
  reader.save(updated);

  assert.deepEqual(writer.get(second.id), updated);
  assert.deepEqual(writer.list(directory), [updated, first]);
});

test('saving an existing id overwrites the old record without duplicates', () => {
  const base = makeTempDir();
  const journal = new Journal(path.join(base, 'journal'));
  const directoryA = path.join(base, 'work', 'alpha');
  const directoryB = path.join(base, 'work', 'beta');
  const id = 'ses_0000000a';

  const original = makeRecord(base, {
    id,
    directory: directoryA,
    status: 'running',
    model: 'provider/original',
    description: 'original description',
    pid: 100,
    updatedAt: 100,
  });
  const otherInA = makeRecord(base, {
    id: 'ses_0000000b',
    directory: directoryA,
    updatedAt: 300,
  });
  const otherInB = makeRecord(base, {
    id: 'ses_0000000c',
    directory: directoryB,
    updatedAt: 400,
  });

  journal.save(original);
  journal.save(otherInA);
  journal.save(otherInB);

  const overwritten = makeRecord(base, {
    id,
    directory: directoryB,
    status: 'failed',
    model: 'provider/replacement',
    description: 'replacement description',
    pid: 200,
    updatedAt: 500,
  });
  journal.save(overwritten);

  assert.deepEqual(journal.get(id), overwritten);
  assert.deepEqual(journal.list(directoryA), [otherInA]);
  assert.deepEqual(journal.list(directoryB), [overwritten, otherInB]);

  const overwrittenAgain = {
    ...overwritten,
    status: 'stopped',
    description: 'updated in place',
    updatedAt: 200,
  };
  journal.save(overwrittenAgain);

  assert.deepEqual(journal.get(id), overwrittenAgain);
  assert.deepEqual(journal.list(directoryA), [otherInA]);
  assert.deepEqual(journal.list(directoryB), [otherInB, overwrittenAgain]);
});

test('invalid ids and path traversal attempts throw for save and get', () => {
  const base = makeTempDir();
  const journal = new Journal(path.join(base, 'journal'));
  const directory = path.join(base, 'work', 'valid');
  const invalidIds = [
    '',
    '.',
    '..',
    '../escape',
    '..\\escape',
    'ses_00000001/../../escape',
    'ses_00000001/child',
    'ses_00000001\\child',
    '/ses_00000001',
    'ses_00000001\u0000',
  ];

  for (const id of invalidIds) {
    assert.throws(
      () => journal.save(makeRecord(base, { id, directory })),
      `save should reject invalid id: ${JSON.stringify(id)}`,
    );
    assert.throws(
      () => journal.get(id),
      `get should reject invalid id: ${JSON.stringify(id)}`,
    );
  }
});

test('a corrupted record file does not affect other records', () => {
  const base = makeTempDir();
  const root = path.join(base, 'journal');
  const directory = path.join(base, 'work', 'shared');
  const journal = new Journal(root);
  const victim = makeRecord(base, {
    id: 'ses_0000bad1',
    directory,
    description: 'record whose file will be corrupted',
    updatedAt: 100,
  });
  const healthyOlder = makeRecord(base, {
    id: 'ses_0000cade',
    directory,
    updatedAt: 200,
  });
  const healthyNewer = makeRecord(base, {
    id: 'ses_0000f00d',
    directory,
    updatedAt: 300,
  });

  journal.save(victim);

  // Files already present after saving the victim and unchanged by later saves
  // belong only to that victim record (not to a shared index).
  const afterVictim = snapshotFiles(root);
  journal.save(healthyOlder);
  journal.save(healthyNewer);
  const afterHealthy = snapshotFiles(root);

  const victimFiles = [...afterVictim.keys()].filter((file) => {
    const before = afterVictim.get(file);
    const after = afterHealthy.get(file);
    if (after === undefined || !before.equals(after)) {
      return false;
    }
    const relativePath = path.relative(root, file);
    const content = before.toString('utf8');
    return relativePath.includes(victim.id) || content.includes(victim.id);
  });

  assert.ok(
    victimFiles.length > 0,
    'expected to identify at least one stored file for the victim record',
  );

  for (const file of victimFiles) {
    fs.appendFileSync(file, '\n{corrupted-metadata');
  }

  assert.deepEqual(journal.get(healthyOlder.id), healthyOlder);
  assert.deepEqual(journal.get(healthyNewer.id), healthyNewer);
  assert.deepEqual(journal.list(directory), [healthyNewer, healthyOlder]);
});

test(
  'stored metadata files grant no permissions to group or other users',
  { skip: process.platform === 'win32' },
  () => {
    const base = makeTempDir();
    const root = path.join(base, 'journal');
    const journal = new Journal(root);
    const directory = path.join(base, 'work', 'secure');

    journal.save(
      makeRecord(base, {
        id: 'ses_00000001',
        directory,
        updatedAt: 100,
      }),
    );
    journal.save(
      makeRecord(base, {
        id: 'ses_00000002',
        directory,
        status: 'completed',
        updatedAt: 200,
      }),
    );
    journal.save(
      makeRecord(base, {
        id: 'ses_00000001',
        directory,
        status: 'stopped',
        updatedAt: 300,
      }),
    );

    const files = walkFiles(root);
    assert.ok(files.length > 0, 'expected Journal to create metadata files');

    for (const file of files) {
      const mode = fs.statSync(file).mode & 0o777;
      assert.equal(
        mode & 0o077,
        0,
        `${path.relative(root, file)} has mode ${mode.toString(8)}, exposing it to group or other users`,
      );
    }
  },
);
