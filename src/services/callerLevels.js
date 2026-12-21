/**
 * Caller level ladder (My Level). Each row's `coins` is the number of lifetime recharged
 * coins needed to complete that level; the next level starts where the previous one ends.
 * `rewardCoins` is the reward shown for reaching the level.
 */
const CALLER_LEVELS = [
  {level: 1, coins: 5000, rewardCoins: 0},
  {level: 2, coins: 10000, rewardCoins: 200},
  {level: 3, coins: 20000, rewardCoins: 400},
  {level: 4, coins: 40000, rewardCoins: 800},
  {level: 5, coins: 80000, rewardCoins: 1600},
  {level: 6, coins: 160000, rewardCoins: 3200},
  {level: 7, coins: 320000, rewardCoins: 6400},
  {level: 8, coins: 640000, rewardCoins: 12800},
  {level: 9, coins: 1280000, rewardCoins: 25600},
  {level: 10, coins: 2560000, rewardCoins: 51200},
  {level: 11, coins: 5120000, rewardCoins: 65000},
  {level: 12, coins: 10240000, rewardCoins: 75000},
  {level: 13, coins: 20480000, rewardCoins: 85000},
  {level: 14, coins: 40960000, rewardCoins: 95000},
  {level: 15, coins: 81920000, rewardCoins: 100000},
];

const CALLER_MAX_LEVEL = CALLER_LEVELS[CALLER_LEVELS.length - 1].level;

/** Lifetime coins at which `level` starts (level 1 starts at 0). */
function levelStartCoins(level) {
  return CALLER_LEVELS.filter(row => row.level < level).reduce((sum, row) => sum + row.coins, 0);
}

function getCallerLevelFromLifetime(lifetimeRechargedCoins) {
  const lifetime = Math.max(0, Number(lifetimeRechargedCoins || 0));
  let level = 1;
  for (const row of CALLER_LEVELS) {
    if (lifetime >= levelStartCoins(row.level)) level = row.level;
  }
  const isMax = level >= CALLER_MAX_LEVEL;
  const span = CALLER_LEVELS[level - 1].coins;
  const intoLevel = lifetime - levelStartCoins(level);
  const levelProgress = isMax ? 1 : intoLevel / span;
  const coinsToNext = isMax ? 0 : span - intoLevel;
  return {
    level,
    levelProgress: Math.round(Math.min(1, levelProgress) * 1000) / 1000,
    coinsToNext,
    isMax,
    lifetimeRechargedCoins: lifetime,
  };
}

module.exports = {CALLER_LEVELS, CALLER_MAX_LEVEL, levelStartCoins, getCallerLevelFromLifetime};
