const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const lock = require('../src/services/automation-lock');

function harness(onWait, configure) {
  let clock = 0; let waits = 0;
  const events = []; const blacklist = [];
  const auto = { friend: true, friend_steal: true };
  const filename = path.resolve(__dirname, '../src/services/friend-orchestrator.js');
  const local = createRequire(filename);
  const module = { exports: {} };
  const limits = new Proxy({ getCanGetHelpExp: () => true, canOperate: () => true }, { get: (target, key) => target[key] || (() => {}) });
  const state = { stealQuiet: false, matureDelayMinutes: 0, ripe: new Map() };
  const mocks = {
    'node:perf_hooks': { performance: { now: () => clock } },
    'node:timers/promises': { setTimeout: async ms => {
      waits++; clock += ms;
      await lock.runExclusiveAutomationTask('farm_during_wait', async () => { events.push('farm'); });
      onWait?.({ auto, blacklist, api: module.exports });
    } },
    '../models/store': { isAutomationOn: key => !!auto[key], getStealDelaySeconds: () => 2,
      getStealMatureDelayMinutes: () => state.matureDelayMinutes,
      getConfigSnapshot: () => ({ automation: {} }), readFriendDogInfoCache: () => ({}),
      getFriendBlacklistDetails: () => blacklist },
    './friend-steal-ripe-cache': { observe() {}, resolve: gid => state.ripe.get(gid) || null },
    '../utils/network': { getUserState: () => ({ gid: 1, accountId: 'A' }), isConnected: () => true, getGatewayLoad: () => ({ oldestPendingAgeMs: 0 }), networkEvents: new EventEmitter() },
    '../utils/utils': { toNum: Number, getServerTimeSec: () => Math.floor(Date.now() / 1000), log() {}, logWarn() {}, randomDelay: async () => {}, isTransientNetworkError: () => false },
    './friend-operation-limits': limits,
    './friend-api': { inFriendQuietHours: () => false, inFriendStealQuietHours: () => state.stealQuiet, clearAllInvalidKnownFriendGidCooldown() {}, canScanFriend: () => true, hasDueFriendSummary: () => false,
      getAllFriends: async () => ({ friends: [2, 3].map(gid => ({ gid, plant: { steal_plant_num: 1 } })) }), extractReplyFriends: value => value.friends },
    './friend-visit': { visitFriendForSteal: async target => { events.push(`visit:${target.gid}`); } },
    './friend-pet-sync': { isPetSyncVisiting: () => false },
    './scheduler': { createScheduler: () => ({ clearAll() {} }) },
  };
  configure?.({ mocks, events });
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, process, AbortController,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : local(name) }, { filename });
  return { ...module.exports, events, auto, mocks, state, get waits() { return waits; }, get clock() { return clock; } };
}

test('steal delay releases the transaction lock so farm work runs between visits', async () => {
  const h = harness();
  await h.checkFriends({ onlySteal: true });
  assert.equal(h.events[0], 'visit:2');
  assert.equal(h.events.at(-1), 'visit:3');
  assert.ok(h.events.slice(1, -1).every(event => event === 'farm'));
  assert.equal(h.clock, 2000);
  assert.equal(h.isCheckingFriendsRunning(), false);
});

for (const change of ['disable', 'blacklist', 'stop']) test(`steal delay rechecks ${change} before the next visit`, async () => {
  const h = harness(({ auto, blacklist, api }) => {
    if (change === 'disable') auto.friend_steal = false;
    if (change === 'blacklist') blacklist.push({ gid: 3, skipSteal: true });
    if (change === 'stop') api.stopFriendCheckLoop();
  });
  await h.checkFriends({ onlySteal: true });
  assert.deepEqual(h.events.filter(e => e.startsWith('visit')), ['visit:2']);
  assert.equal(h.isCheckingFriendsRunning(), false);
});

test('empty friend results share a five-minute cache and do not spam every task tick', async () => {
  const h = harness(undefined, ({ mocks, events }) => {
    mocks['./friend-api'].getAllFriends = async () => { events.push('read'); return { friends: [] }; };
    mocks['../utils/utils'].log = (_tag, msg) => { if (String(msg).includes('没有好友')) events.push('empty-log'); };
  });
  await h.checkFriends({ onlySteal: true });
  await h.checkFriends({ onlySteal: true });
  assert.deepEqual(h.events, ['read', 'empty-log']);
});

test('startup bad patrol defines and rechecks its connection guard', async () => {
  const h = harness(undefined, ({ mocks, events }) => {
    mocks['../models/store'].getFriendBlacklist = () => [];
    mocks['../models/store'].getFriendBadRetryDate = () => '';
    mocks['./friend-api'].getAllFriends = async () => ({ friends: [{ gid: 2, level: 1 }] });
    mocks['./friend-operation-limits'].canOperateBad = () => true;
    mocks['./friend-visit'].visitFriend = async target => { events.push(`bad:${target.gid}`); return { acted: false }; };
  });
  h.auto.friend_bad = true;
  await h.runBadOnceOnStartup(true);
  assert.deepEqual(h.events, ['bad:2']);
});

test('steal quiet hours pause stealing only, help still runs', async () => {
  const h = harness(undefined, ({ mocks, events }) => {
    mocks['../models/store'].getFriendBlacklist = () => [];
    mocks['../models/store'].getFriendBadRetryDate = () => '';
    mocks['./friend-api'].getAllFriends = async () => ({ friends: [{ gid: 2, plant: { steal_plant_num: 1, dry_num: 1 } }] });
    mocks['./friend-visit'].visitFriendForHelp = async target => { events.push(`help:${target.gid}`); return { acted: true }; };
  });
  h.state.stealQuiet = true;
  h.auto.friend_help = true;
  await h.checkFriends({});
  assert.ok(h.events.includes('help:2'), 'help must keep working during the steal quiet window');
  assert.ok(!h.events.includes('visit:2'), 'steal must be skipped during its own quiet window');
});

test('steal mature delay holds a friend until the clock passes, then steals on a later round', async () => {
  let nowSec = 1_800_000_000;
  const h = harness(undefined, ({ mocks, events }) => {
    mocks['../utils/utils'].getServerTimeSec = () => nowSec;
    mocks['../models/store'].getFriendBlacklist = () => [];
    mocks['../models/store'].getFriendBadRetryDate = () => '';
    mocks['./friend-api'].getAllFriends = async () => ({ friends: [{ gid: 2, plant: { steal_plant_num: 1 } }] });
  });
  h.state.matureDelayMinutes = 15;
  h.state.ripe.set(2, { cropKey: 500, firstRipeSeenSec: nowSec });

  await h.checkFriends({ onlySteal: true });
  assert.deepEqual(h.events.filter(e => e === 'visit:2'), [], 'not ripe for delay yet');

  nowSec += 16 * 60;
  await h.checkFriends({ onlySteal: true });
  assert.equal(h.events.filter(e => e === 'visit:2').length, 1, 'steal allowed once the delay elapsed');
});

test('steal mature delay with no observation record skips instead of guessing', async () => {
  const h = harness(undefined, ({ mocks, events }) => {
    mocks['../models/store'].getFriendBlacklist = () => [];
    mocks['./friend-api'].getAllFriends = async () => ({ friends: [{ gid: 2, plant: { steal_plant_num: 1 } }] });
  });
  h.state.matureDelayMinutes = 30;
  h.state.ripe.set(2, { cropKey: 500, firstRipeSeenSec: 0 });
  await h.checkFriends({ onlySteal: true });
  assert.deepEqual(h.events.filter(e => e === 'visit:2'), []);
});

test('steal mature delay of zero keeps stealing immediate', async () => {
  const h = harness(undefined, ({ mocks }) => {
    mocks['../models/store'].getFriendBlacklist = () => [];
    mocks['./friend-api'].getAllFriends = async () => ({ friends: [{ gid: 2, plant: { steal_plant_num: 1 } }] });
  });
  h.state.matureDelayMinutes = 0;
  h.state.ripe.set(2, { cropKey: 500, firstRipeSeenSec: 1 });
  await h.checkFriends({ onlySteal: true });
  assert.equal(h.events.filter(e => e === 'visit:2').length, 1);
});

test('empty list cache yields as soon as a summary becomes due again', async () => {
  let due = false;
  const h = harness(undefined, ({ mocks, events }) => {
    mocks['./friend-api'].hasDueFriendSummary = () => due;
    mocks['./friend-api'].getAllFriends = async force => {
      events.push(force ? 'read:force' : 'read');
      return due ? { friends: [{ gid: 2, plant: { steal_plant_num: 1 } }] } : { friends: [] };
    };
  });
  await h.checkFriends({ onlySteal: true });
  await h.checkFriends({ onlySteal: true });
  assert.deepEqual(h.events.filter(e => e.startsWith('read')), ['read'], 'empty result is cached for the TTL');

  due = true;
  await h.checkFriends({ onlySteal: true });
  assert.deepEqual(h.events.filter(e => e.startsWith('read')), ['read', 'read'], 'due summary bypasses the empty cache');
  assert.equal(h.events.filter(e => e === 'visit:2').length, 1, 'friend is stealable again without waiting out the TTL');
});

test('stopping the loop clears the empty-list cache', async () => {
  const events = [];
  let now = 0;
  const h = harness(undefined, ({ mocks }) => {
    mocks['./friend-api'].getAllFriends = async () => { events.push('read'); return { friends: [] }; };
  });
  await h.checkFriends({ onlySteal: true });
  h.stopFriendCheckLoop();
  await h.checkFriends({ onlySteal: true });
  assert.deepEqual(events, ['read', 'read'], 'stop must not leave the empty-list answer cached');
});
