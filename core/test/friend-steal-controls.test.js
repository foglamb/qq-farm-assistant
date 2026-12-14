const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function withIsolatedData(t) {
  // setup.cjs 已为每个测试进程独立了 FARM_DATA_DIR；这里只需在建好存储后再切到本用例账号。
  const dir = process.env.FARM_DATA_DIR;
  const oldId = process.env.FARM_ACCOUNT_ID;
  require('../src/models/store/config-storage').createConfigStorage(path.join(dir, 'store.json')).load();
  process.env.FARM_ACCOUNT_ID = 'steal-controls-account';
  t.after(() => {
    if (oldId == null) delete process.env.FARM_ACCOUNT_ID;
    else process.env.FARM_ACCOUNT_ID = oldId;
  });
  return dir;
}

test('steal quiet hours default off and persist per account with HH:mm validation', async t => {
  withIsolatedData(t);
  const store = require('../src/models/store');

  const initial = store.getFriendStealQuietHours();
  assert.equal(initial.enabled, false, 'steal quiet window must be off by default so existing behaviour is unchanged');
  assert.equal(initial.start, '23:00');
  assert.equal(initial.end, '07:00');

  const patched = store.applyConfigSnapshot(
    { friendStealQuietHours: { enabled: true, start: '22:30', end: '6:15' } },
    { accountId: process.env.FARM_ACCOUNT_ID, persist: false }
  );
  assert.deepEqual(patched.friendStealQuietHours, { enabled: true, start: '22:30', end: '06:15' });
  assert.deepEqual(store.getFriendStealQuietHours(), { enabled: true, start: '22:30', end: '06:15' });

  // 关闭只改 enabled，时间保留
  store.applyConfigSnapshot({ friendStealQuietHours: { enabled: false } }, { persist: false });
  assert.deepEqual(store.getFriendStealQuietHours(), { enabled: false, start: '22:30', end: '06:15' });

  assert.throws(
    () => store.applyConfigSnapshot({ friendStealQuietHours: { start: '25:00' } }, { persist: false }),
    /时间必须为有效 HH:mm/
  );
  assert.throws(
    () => store.applyConfigSnapshot({ friendStealQuietHours: { end: '12:99' } }, { persist: false }),
    /时间必须为有效 HH:mm/
  );
});

test('steal quiet window does not touch the general friend quiet window', async t => {
  withIsolatedData(t);
  const store = require('../src/models/store');
  const api = require('../src/services/friend-api');

  store.applyConfigSnapshot({
    friendQuietHours: { enabled: false },
    friendStealQuietHours: { enabled: true, start: '23:00', end: '07:00' },
  }, { persist: false });

  const at = hhmm => new Date(2026, 11, 14, hhmm.h, hhmm.m, 0, 0);
  assert.equal(api.inFriendQuietHours(at({ h: 2, m: 0 })), false, 'general window stays off: help/bad still run at night');
  assert.equal(api.inFriendStealQuietHours(at({ h: 2, m: 0 })), true, 'steal window is active across midnight');
  assert.equal(api.inFriendStealQuietHours(at({ h: 12, m: 0 })), false);

  // 相同起止视为全天静默
  store.applyConfigSnapshot({ friendStealQuietHours: { enabled: true, start: '08:00', end: '08:00' } }, { persist: false });
  assert.equal(api.inFriendStealQuietHours(at({ h: 15, m: 0 })), true);

  // 关闭后不再拦截
  store.applyConfigSnapshot({ friendStealQuietHours: { enabled: false } }, { persist: false });
  assert.equal(api.inFriendStealQuietHours(at({ h: 2, m: 0 })), false);
});

test('steal mature delay clamps to a sane range and defaults to no delay', async t => {
  withIsolatedData(t);
  const store = require('../src/models/store');

  assert.equal(store.getStealMatureDelayMinutes(), 0, 'default must be 0 so stealing stays immediate');

  store.applyConfigSnapshot({ stealMatureDelayMinutes: 15 }, { persist: false });
  assert.equal(store.getStealMatureDelayMinutes(), 15);
  assert.equal(store.getConfigSnapshot().stealMatureDelayMinutes, 15);

  store.applyConfigSnapshot({ stealMatureDelayMinutes: 99999 }, { persist: false });
  assert.equal(store.getStealMatureDelayMinutes(), 1440, 'clamped to one day');

  store.applyConfigSnapshot({ stealMatureDelayMinutes: -30 }, { persist: false });
  assert.equal(store.getStealMatureDelayMinutes(), 0, 'negative delay falls back to immediate');

  store.applyConfigSnapshot({ stealMatureDelayMinutes: '45' }, { persist: false });
  assert.equal(store.getStealMatureDelayMinutes(), 45, 'numeric strings accepted from HTTP payloads');
});

test('ripe observation starts a clock once, keeps it stable, and restarts on crop change', async t => {
  const dir = withIsolatedData(t);
  const cache = require('../src/services/friend-steal-ripe-cache');
  cache.resetMemory();

  const now = 1_800_000_000;
  const friends = [
    { gid: 11, plant: { steal_plant_num: 3, ripe_fruit_id: 500 } },
    { gid: 12, plant: { steal_plant_num: 0, ripe_fruit_id: 500 } },
    { gid: 0, plant: { steal_plant_num: 5, ripe_fruit_id: 500 } },
  ];

  cache.observe(process.env.FARM_ACCOUNT_ID, friends, now);
  assert.deepEqual(cache.resolve(11, process.env.FARM_ACCOUNT_ID), { cropKey: 500, firstRipeSeenSec: now });
  assert.equal(cache.resolve(12, process.env.FARM_ACCOUNT_ID), null, 'never-stealable friend without history is not recorded');
  assert.equal(cache.resolve(0, process.env.FARM_ACCOUNT_ID), null, 'gid 0 is rejected');

  // 同一作物持续可偷：起算点不刷新，否则延迟永远到不了点
  cache.observe(process.env.FARM_ACCOUNT_ID, [{ gid: 11, plant: { steal_plant_num: 2, ripe_fruit_id: 500 } }], now + 600);
  assert.equal(cache.resolve(11, process.env.FARM_ACCOUNT_ID).firstRipeSeenSec, now);

  // 作物变了：整条作废、重新起算
  cache.observe(process.env.FARM_ACCOUNT_ID, [{ gid: 11, plant: { steal_plant_num: 3, ripe_fruit_id: 999 } }], now + 900);
  assert.deepEqual(cache.resolve(11, process.env.FARM_ACCOUNT_ID), { cropKey: 999, firstRipeSeenSec: now + 900 });

  // 不可偷：清掉起算点，保留 cropKey
  cache.observe(process.env.FARM_ACCOUNT_ID, [{ gid: 11, plant: { steal_plant_num: 0, ripe_fruit_id: 999 } }], now + 1200);
  assert.deepEqual(cache.resolve(11, process.env.FARM_ACCOUNT_ID), { cropKey: 999, firstRipeSeenSec: 0 });

  // 再次可偷：重新建立
  cache.observe(process.env.FARM_ACCOUNT_ID, [{ gid: 11, plant: { steal_plant_num: 1, ripe_fruit_id: 999 } }], now + 1500);
  assert.equal(cache.resolve(11, process.env.FARM_ACCOUNT_ID).firstRipeSeenSec, now + 1500);

  // 缓存落在数据目录根部（不是 account-configs 内），且文件名带账号哈希，不会串号
  const cacheFiles = fs.readdirSync(dir).filter(n => n.startsWith('friend-steal-ripe-'));
  assert.equal(cacheFiles.length, 1, 'exactly one cache file for this account');
  assert.match(cacheFiles[0], /^friend-steal-ripe-[0-9a-f]{64}\.json$/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'account-configs')).filter(n => n.includes('friend-steal-ripe')), [], 'cache must not pollute account-configs');
});

test('ripe cache persists across a simulated restart and drops expired entries', async t => {
  const dir = withIsolatedData(t);
  const store = require('../src/models/store');
  const cache = require('../src/services/friend-steal-ripe-cache');
  store.applyConfigSnapshot({ stealMatureDelayMinutes: 30 }, { persist: false });
  cache.resetMemory();

  const now = Math.floor(Date.now() / 1000);
  cache.observe(process.env.FARM_ACCOUNT_ID, [{ gid: 21, plant: { steal_plant_num: 2, ripe_fruit_id: 700 } }], now);

  // 模拟进程重启：丢掉内存，从文件重新加载
  cache.resetMemory();
  assert.deepEqual(cache.resolve(21, process.env.FARM_ACCOUNT_ID), { cropKey: 700, firstRipeSeenSec: now });

  // 已到点条目在加载时被裁掉（重启后无法确认同一季作物）
  cache.resetMemory();
  const stale = now - 30 * 60 - 5;
  cache.observe(process.env.FARM_ACCOUNT_ID, [{ gid: 22, plant: { steal_plant_num: 2, ripe_fruit_id: 701 } }], stale);
  cache.resetMemory();
  assert.equal(cache.resolve(22, process.env.FARM_ACCOUNT_ID), null, 'expired observations must not authorise a steal after restart');
  cache.resetMemory();
});
