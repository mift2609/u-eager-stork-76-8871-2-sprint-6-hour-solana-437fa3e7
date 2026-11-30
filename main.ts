// Sprint Sniper: a 6-hour Solana memecoin paper-trading bot for make.fun.
//
// The grader runs `node /bot/main.ts` (Node 22.23.4; Node 22.6+ strips the types
// as-is). The bot speaks agent-fun/replay/v2 over stdin/stdout: it answers a
// `hello` once, then one `batch` per slot, replying with the `orders` decided on
// that batch's slot. Orders fill two slots later (the latency), so every decision
// is made on prices that are already two slots old by the time they land —
// entries must therefore be cheap to be wrong about, which is why the strategy
// stakes the same small amount on every coin and exits fast.
//
// The strategy lives in strategy.ts; the wire shim is vendored at
// vendor/makefun-bot.ts (a byte-identical copy of the kit's sdk/ts/makefun-bot.ts).
//
// In short: buy a coin very young, but only once its first seconds show real
// demand (several distinct buyers, net buying, price not yet run away, latest
// trade a buy); stake 0.05 SOL, once, never add; exit on a +10% take-profit, a
// −10% stop-loss, a trailing stop, a time limit, or a creator sell. See
// strategy.ts for the full reasoning, and README.md for the dev result.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
