// 好友成熟观测缓存：记录每位好友「首次观测到可偷」的时刻，供「成熟后延迟 N 分钟才偷」判定。
//
// 数据来源只有好友列表回包（friend.plant.steal_plant_num / friend.plant.ripe_fruit_id），零额外 RPC。
// 每条记录只有 cropKey 与 firstRipeSeenSec 两个字段（gid 是键）：
//   cropKey          —— 作物标识，取回包 plant.ripe_fruit_id；与记录不同即整条作废、重新起算
//   firstRipeSeenSec —— 首次观测到可偷的服务器 epoch 秒；0 表示起算点已被清除（本轮不可偷）
//
// 与 friend-pet-cache 的刻意差异：
//   - 记录不带日键、跨日不失效 —— 延迟上限等于一天，按日清除会让长延迟永远到不了点
//   - 不建防抖、不建自己的定时器 —— 每轮至多一次原子落盘（有变化、或上一轮写失败需重试时）
//
// 幂等：observe() 是唯一写入点，resolve() 只读不改，两侧不会各写一份结论。
'use strict';

const crypto = require('node:crypto');
const { getDataFile } = require('../config/runtime-paths');
const { readJsonFile, writeJsonFileAtomic } = require('./json-db');
const { toNum, getServerTimeSec, logWarn } = require('../utils/utils');

const CACHE_VERSION = 1;

// accountId -> Map<gid, { cropKey, firstRipeSeenSec }>
const entriesByAccount = new Map();
// accountId -> bool：上一轮落盘失败，下一轮即使没有新变化也要重试
const pendingFlushByAccount = new Map();

function normalizeId(value) {
    const num = Number(toNum(value));
    return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function accountKey(accountId = process.env.FARM_ACCOUNT_ID || '') {
    return String(accountId || '');
}

function cacheFileFor(accountId) {
    const key = accountKey(accountId);
    return getDataFile(`friend-steal-ripe-${crypto.createHash('sha256').update(key, 'utf8').digest('hex')}.json`);
}

/** 当前账号的成熟后延迟秒数；读配置失败按 0 处理，退回「成熟即偷」的保守侧。 */
function getDelaySec(accountId) {
    try {
        const { getStealMatureDelayMinutes } = require('../models/store');
        const minutes = Number(getStealMatureDelayMinutes(accountKey(accountId)));
        return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) * 60 : 0;
    }
    catch {
        return 0;
    }
}

function loadCache(accountId) {
    const key = accountKey(accountId);
    const cached = entriesByAccount.get(key);
    if (cached) return cached;

    const loaded = new Map();
    const delaySec = getDelaySec(key);
    const nowSec = getServerTimeSec();
    try {
        const state = readJsonFile(cacheFileFor(key), () => ({}));
        if (Number(state && state.version) === CACHE_VERSION) {
            const raw = state && state.entries;
            if (raw && typeof raw === 'object') {
                for (const [rawGid, rawEntry] of Object.entries(raw)) {
                    const gid = normalizeId(rawGid);
                    if (gid <= 0) continue;
                    const firstRipeSeenSec = toNum(rawEntry && rawEntry.firstRipeSeenSec);
                    const cropKey = toNum(rawEntry && rawEntry.cropKey);
                    // 加载时裁到点条目：重启后无法确认还是不是同一季作物，不让陈旧记录授权一次偷取。
                    if (firstRipeSeenSec > 0 && nowSec - firstRipeSeenSec >= delaySec) continue;
                    loaded.set(gid, { cropKey, firstRipeSeenSec: firstRipeSeenSec > 0 ? firstRipeSeenSec : 0 });
                }
            }
        }
    }
    catch (err) {
        logWarn('好友', `读取好友成熟观测缓存失败，按空状态处理: ${err.message}`);
    }
    entriesByAccount.set(key, loaded);
    return loaded;
}

function flushCache(accountId) {
    const key = accountKey(accountId);
    const store = loadCache(key);
    const entries = {};
    for (const [gid, entry] of store) entries[String(gid)] = entry;
    try {
        writeJsonFileAtomic(cacheFileFor(key), { version: CACHE_VERSION, entries });
        pendingFlushByAccount.set(key, false);
    }
    catch (err) {
        pendingFlushByAccount.set(key, true);
        logWarn('好友', `保存好友成熟观测缓存失败: ${err.message}`);
    }
}

/**
 * 观测本轮好友回包，维护每位好友的 cropKey 与 firstRipeSeenSec：
 *   - 可偷：无起算点时建立 firstRipeSeenSec = nowSec，有则保留（不刷新）；cropKey 变化则整条作废、重新起算
 *   - 不可偷：清掉起算点、更新 cropKey（无历史记录时不新增，避免无意义增长）
 *
 * 观测与延迟取值无关：延迟为 0 时只是判定不读它。每轮至多落盘一次。
 */
function observe(accountId, friends, nowSec = getServerTimeSec()) {
    const key = accountKey(accountId);
    const store = loadCache(key);
    const now = toNum(nowSec);
    const list = Array.isArray(friends) ? friends : [];
    let changed = false;

    for (const friend of list) {
        const gid = normalizeId(friend && friend.gid);
        if (gid <= 0) continue;
        const plant = friend && friend.plant;
        const stealNum = plant ? toNum(plant.steal_plant_num) : 0;
        const cropKey = plant ? toNum(plant.ripe_fruit_id) : 0;
        const prev = store.get(gid);

        if (stealNum > 0) {
            if (!prev) {
                store.set(gid, { cropKey, firstRipeSeenSec: now });
                changed = true;
            }
            else if (prev.cropKey !== cropKey) {
                // 换种 / 换季：整条作废、重新起算
                store.set(gid, { cropKey, firstRipeSeenSec: now });
                changed = true;
            }
            else if (prev.firstRipeSeenSec <= 0) {
                // 之前因不可偷清掉了起算点，这次重新建立
                store.set(gid, { cropKey, firstRipeSeenSec: now });
                changed = true;
            }
            // 已有起算点、cropKey 未变：保留，不刷新（每轮刷新会让延迟永不届满）
        }
        else if (prev && (prev.firstRipeSeenSec !== 0 || prev.cropKey !== cropKey)) {
            store.set(gid, { cropKey, firstRipeSeenSec: 0 });
            changed = true;
        }
    }

    if (changed || pendingFlushByAccount.get(key)) flushCache(key);
}

/**
 * 读取该好友的成熟观测记录；查不到返回 null，不改状态。
 * 返回 firstRipeSeenSec === 0 表示起算点已清除，调用方按「没有起算点」处理。
 */
function resolve(gid, accountId) {
    const id = normalizeId(gid);
    if (id <= 0) return null;
    const entry = loadCache(accountId).get(id);
    if (!entry) return null;
    return { cropKey: entry.cropKey, firstRipeSeenSec: entry.firstRipeSeenSec };
}

/** 停机与测试用：丢掉内存态，下次访问重新从文件加载。 */
function resetMemory(accountId) {
    if (accountId === undefined) {
        entriesByAccount.clear();
        pendingFlushByAccount.clear();
        return;
    }
    const key = accountKey(accountId);
    entriesByAccount.delete(key);
    pendingFlushByAccount.delete(key);
}

module.exports = {
    observe,
    resolve,
    resetMemory,
    cacheFileFor,
};
