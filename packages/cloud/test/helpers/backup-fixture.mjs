import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { openAccountDeletions } from "../../src/account-deletions.mjs";
import { createBackup, restoreBackup } from "../../src/backup.mjs";
import { openControlStore } from "../../src/control-store.mjs";
import { openStatsStore } from "../../src/stats-store.mjs";

export const start = Date.UTC(2026, 0, 1);
export const day = 86_400_000;
export const minute = 60_000;
export const scheduled = (3 * 60 + 15) * minute;
export const deleted = "01HF7YAT00A000000000000001";
export const keep = "01HF7YAT00A000000000000002";
export const sample = "private sample value";

export function withDb(filename, run) {
  const db = new DatabaseSync(filename);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

export function insertAccount(control, stats, id) {
  control.prepare("INSERT INTO user VALUES (?, ?, ?)").run(id, id + "@test.invalid", start);
  stats.prepare(`INSERT INTO stat_post (user_id, platform, external_id, account_key, gone, at, device_id)
    VALUES (?, 'test', 'post', 'account', 0, ?, 'device')`).run(id, start);
}

function seed(dataDir) {
  const control = join(dataDir, "control.db");
  const stats = join(dataDir, "stats.db");
  openControlStore(control).close();
  openStatsStore(stats, { maintenance: true }).close();
  withDb(control, (controlDb) => withDb(stats, (statsDb) => {
    insertAccount(controlDb, statsDb, deleted);
    insertAccount(controlDb, statsDb, keep);
    controlDb.exec("CREATE TABLE sample (user_id TEXT REFERENCES user(id) ON DELETE CASCADE, responses_json TEXT);");
    controlDb.prepare("INSERT INTO sample VALUES (?, ?)").run(deleted, JSON.stringify([{ sample }]));
  }));
}

let templateDir;
after(() => {
  if (templateDir) rmSync(templateDir, { recursive: true, force: true });
});

function copySeed(dataDir) {
  if (!templateDir) {
    const directory = mkdtempSync(join(tmpdir(), "hifabu-backup-template-"));
    try {
      // seed closes all connections and checkpoints WAL before any copy is made.
      seed(directory);
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
    templateDir = directory;
  }
  for (const name of ["control.db", "stats.db"]) {
    copyFileSync(join(templateDir, name), join(dataDir, name));
  }
}

export function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hifabu-backup-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const backupDir = join(root, "backup");
  mkdirSync(dataDir);
  copySeed(dataDir);
  let now = start;
  return {
    dataDir, backupDir, clock: () => now, at: (days, offsetMs = 0) => { now = start + days * day + offsetMs; },
  };
}

export function rows(directory, dbName, table, column) {
  return withDb(join(directory, dbName), (db) =>
    db.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY ${column}`).all().map(({ id }) => id));
}

export function dropAccount(dataDir, deletedAt = start + day) {
  openAccountDeletions(dataDir).record(deleted, deletedAt, true);
  const stats = openStatsStore(join(dataDir, "stats.db"), { maintenance: true });
  const control = openControlStore(join(dataDir, "control.db"));
  try {
    stats.deleteUser(deleted);
    control.deleteUser(deleted, []);
  } finally {
    stats.close();
    control.close();
  }
}

function assertDeletedDataWithinDeadline(backupDir, time, deletedAt) {
  if (time <= deletedAt + 14 * day + 5 * minute) return;
  for (const id of readdirSync(backupDir).filter((id) => /^(daily|before-restore)-/.test(id))) {
    const backup = join(backupDir, id);
    assert.ok(!rows(backup, "control.db", "user", "id").includes(deleted), `${id} 仍含账号`);
    assert.ok(!rows(backup, "stats.db", "stat_post", "user_id").includes(deleted), `${id} 仍含作品`);
  }
}

export function testRetention(group, cases) {
  test(`ACC-cloud-12 逐日检查备份中的已删除账号不会超过保留上限：${group}`, async (t) => {
    for (const scenario of cases) {
      await t.test(scenario.label, (t) => {
        const options = setup(t);
        const { dataDir, backupDir, at, clock } = options;
        const captureDay = scenario.captureDay ?? 0;
        for (let days = 0; days < captureDay; days++) {
          at(days, scheduled);
          createBackup(options);
        }
        const captured = [];
        for (const time of scenario.times) {
          at(captureDay, time);
          if (scenario.saveBeforeRestore && captured.length) {
            const restored = restoreBackup({ ...options, backupId: captured[0], confirm: true });
            assert.match(restored.previousId, /^before-restore-/);
            captured.push(restored.previousId);
          } else {
            captured.push(createBackup(options).id);
          }
        }
        const deletedAt = clock() + 5_000;
        dropAccount(dataDir, deletedAt);
        for (const id of captured) {
          const backup = join(backupDir, id);
          assert.deepEqual(rows(backup, "control.db", "user", "id"), [deleted, keep]);
          assert.deepEqual(rows(backup, "stats.db", "stat_post", "user_id"), [deleted, keep]);
        }
        if (scenario.failRuns) writeFileSync(join(dataDir, "stats.db"), "bad SQLite file");

        for (let elapsed = 1; elapsed <= 15; elapsed++) {
          at(captureDay + elapsed, scheduled + 10_000);
          // Contents are unchanged between jobs. Check the end of that interval
          // before the next job gets a chance to remove any overdue data.
          assertDeletedDataWithinDeadline(backupDir, clock() - 1, deletedAt);
          if (scenario.failRuns) {
            assert.throws(() => createBackup(options), /database|SQLite/i);
          } else {
            const newest = createBackup(options);
            assert.deepEqual([newest.accounts, newest.posts], [1, 1]);
          }
          assertDeletedDataWithinDeadline(backupDir, clock(), deletedAt);
          if (elapsed === 13 && scenario.keepOnDay14) assert.ok(existsSync(join(backupDir, captured[0])));
          if (elapsed === 13 && scenario.expireOnDay14) assert.ok(!existsSync(join(backupDir, captured[0])));
          if (elapsed === 14) {
            for (const id of captured) {
              const backup = join(backupDir, id);
              if (scenario.failRuns) {
                assert.deepEqual(rows(backup, "control.db", "user", "id"), [keep]);
                assert.deepEqual(rows(backup, "stats.db", "stat_post", "user_id"), [keep]);
              } else {
                assert.ok(!existsSync(backup), id);
              }
            }
          }
        }
      });
    }
  });
}
