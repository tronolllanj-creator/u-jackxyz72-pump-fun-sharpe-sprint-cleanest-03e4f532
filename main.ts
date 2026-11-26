/*
// Dev-window check: mean fail-key Sharpe 0.1334, net +0.9587 SOL.
 * Bot: STEADY HAND
 * Bounty: u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532
 * Design: small first buy, pyramid adds into strength, trailing-stop ride, hourly Sharpe first
 */

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
