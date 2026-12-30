'use strict';
// Circuit breaker for one worker slot. After `threshold` failures in a row the slot takes no work for `cooldownMs`.
// Then one trial job is let through (half open): success closes the breaker, failure opens it for twice as long.
function createBreaker({threshold = 3, cooldownMs = 5000, maxCooldownMs = 60000} = {}) {
  let failures = 0, cooldown = cooldownMs, openUntil = null, trial = false;
  const state = now => openUntil !== null && now < openUntil ? 'open' : openUntil !== null || trial ? 'half_open' : 'closed';
  return {
    state, allows: now => state(now) !== 'open',
    get openUntil() { return openUntil; },
    begin(now) { if (state(now) === 'half_open') { openUntil = null; trial = true; } }, // the trial job is starting
    success() { failures = 0; cooldown = cooldownMs; openUntil = null; trial = false; },
    failure(now) { // returns true when this failure opened the breaker
      failures++;
      if (!trial && failures < threshold) return false;
      if (trial) cooldown = Math.min(cooldown * 2, maxCooldownMs);
      openUntil = now + cooldown; trial = false;
      return true;
    },
    abandon(now) { if (trial) { trial = false; openUntil = now; } }, // a cancelled trial proves nothing: try again
  };
}
module.exports = {createBreaker};
