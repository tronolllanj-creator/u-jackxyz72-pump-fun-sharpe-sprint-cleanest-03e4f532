import { runBot, LAMPORTS_PER_SOL, BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';
// Dev-window check (kit engine port, full 24h window): mean fail-key Sharpe 0.1365, net +0.9942 SOL, 64 round trips, max drawdown 0.079. Round 2 final: maxAge 2.

export interface Params {
  maxAge: number;
  minBuyers: number;
  maxBuyers: number;
  minDevBuy: number;
  maxDevBuy: number;
  minRealSol: number;
  maxRealSol: number;
  minRunupBps: number;
  maxRunupBps: number;
  flowWindow: number;
  minRecentBuyers: number;
  maxSellRatioBps: number;
  maxBigSellBps: number;
  skipDevSold: boolean;
  buySlippageBps: number;
  stakeLamports: number;
  maxAdds: number;
  addStepBps: number;
  addDelay: number;
  addLamports: number;
  addMinFlowLamports: number;
  tpBps: number;
  slBps: number;
  trailArmBps: number;
  trailBps: number;
  maxHold: number;
  exitOnDevSell: boolean;
  staleSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 2,
  minBuyers: 6,
  maxBuyers: 100,
  minDevBuy: 0,
  maxDevBuy: 500000000,
  minRealSol: 3000000000,
  maxRealSol: 30000000000,
  minRunupBps: 15000,
  maxRunupBps: 100000,
  flowWindow: 10,
  minRecentBuyers: 3,
  maxSellRatioBps: 10000,
  maxBigSellBps: 10000,
  skipDevSold: true,
  buySlippageBps: 10000,
  stakeLamports: 30000000,
  maxAdds: 3,
  addStepBps: 5000,
  addDelay: 5,
  addLamports: 200000000,
  addMinFlowLamports: 0,
  tpBps: 1000000,
  slBps: 2000,
  trailArmBps: 1500,
  trailBps: 2500,
  maxHold: 1000,
  exitOnDevSell: true,
  staleSlots: 1000000,
};

export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (vt + tokens === 0n) return 0n;
  return (tokens * vq) / (vt + tokens);
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface BookEntry {
  mint: Pubkey;
  createSlot: number;
  creator: string;
  createVq: bigint;
  createVt: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: number;
  devSold: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
  done: boolean;
  complete: boolean;
  buysSent: number;
  lastBuyVq: bigint | null;
  lastBuyVt: bigint | null;
  lastBuySlot: number;
}

interface HeldTracker {
  openedSlot: number;
  cost: bigint;
  bestValue: bigint;
  armed: boolean;
}

interface PendingBuy {
  vq: bigint;
  vt: bigint;
  slot: number;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, BookEntry>();
  const held = new Map<Pubkey, HeldTracker>();
  const pendingBuys = new Map<Pubkey, PendingBuy>();
  const pendingSells = new Set<Pubkey>();

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;

      // 1. Ingest batch.events
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          if (!books.has(ev.mint)) {
            const vq = BigInt(ev.virtual_quote_reserves);
            const vt = BigInt(ev.virtual_token_reserves);
            books.set(ev.mint, {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: ev.creator,
              createVq: vq,
              createVt: vt,
              devBuy: 0n,
              trades: 0,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              done: false,
              complete: false,
              buysSent: 0,
              lastBuyVq: null,
              lastBuyVt: null,
              lastBuySlot: -1,
            });
          }
        } else if (ev.event === 'TradeEvent') {
          let b = books.get(ev.mint);
          if (!b) {
            b = {
              mint: ev.mint,
              createSlot: ev.slot,
              creator: ev.user,
              createVq: BigInt(ev.virtual_quote_reserves),
              createVt: BigInt(ev.virtual_token_reserves),
              devBuy: 0n,
              trades: 0,
              buyers: new Set<string>(),
              bought: 0n,
              soldByOthers: 0n,
              bigSellBps: 0,
              devSold: false,
              lastTradeSlot: ev.slot,
              ticks: [],
              done: false,
              complete: false,
              buysSent: 0,
              lastBuyVq: null,
              lastBuyVt: null,
              lastBuySlot: -1,
            };
            books.set(ev.mint, b);
          }
          b.trades++;
          b.lastTradeSlot = Math.max(b.lastTradeSlot, ev.slot);
          const solAmount = BigInt(ev.sol_amount);
          const isCreator = ev.user === b.creator;
          const isBuy = ev.is_buy;

          if (isBuy) {
            b.bought += solAmount;
            if (!isCreator) {
              b.buyers.add(ev.user);
            }
            if (isCreator && ev.slot === b.createSlot) {
              b.devBuy += solAmount;
            }
          } else {
            if (isCreator) {
              b.devSold = true;
            } else {
              b.soldByOthers += solAmount;
              const realQuoteBefore = BigInt(ev.real_quote_reserves) - solAmount;
              if (realQuoteBefore > 0n) {
                const bps = Number((solAmount * 10000n) / realQuoteBefore);
                if (bps > b.bigSellBps) {
                  b.bigSellBps = bps;
                }
              }
            }
          }

          b.ticks.push({
            slot: ev.slot,
            isBuy: isBuy,
            sol: solAmount,
            user: ev.user,
          });
        } else if (ev.event === 'CompleteEvent') {
          const b = books.get(ev.mint);
          if (b) {
            b.complete = true;
            b.done = true;
          }
        }
      }

      // 2. Process batch.fills
      for (const fill of batch.fills) {
        if (fill.client_id && fill.client_id.startsWith('_')) {
          held.delete(fill.mint);
          continue;
        }

        if (fill.side === 'buy') {
          const pb = pendingBuys.get(fill.mint);
          pendingBuys.delete(fill.mint);

          if (fill.status === 'filled') {
            const b = books.get(fill.mint);
            if (b) {
              b.buysSent += 1;
              b.done = true;
              if (pb) {
                b.lastBuyVq = pb.vq;
                b.lastBuyVt = pb.vt;
                b.lastBuySlot = pb.slot;
              }
            }
            const quoteLamports = BigInt(fill.quote_lamports);
            const txFee = BigInt(fill.tx_fee_lamports);
            const totalCost = quoteLamports + txFee;

            let h = held.get(fill.mint);
            if (!h) {
              h = {
                openedSlot: fill.slot,
                cost: 0n,
                bestValue: 0n,
                armed: false,
              };
              held.set(fill.mint, h);
            }
            h.cost += totalCost;
          }
        } else if (fill.side === 'sell') {
          pendingSells.delete(fill.mint);
          if (fill.status === 'filled') {
            const txFee = BigInt(fill.tx_fee_lamports);
            const h = held.get(fill.mint);
            if (h) {
              h.cost += txFee;
            }
          }
        }
      }

      // Cleanup positions no longer in state
      const statePositions = new Map<Pubkey, bigint>();
      for (const p of state.account.positions) {
        statePositions.set(p.mint, BigInt(p.token_amount));
      }
      for (const [mint] of held) {
        if (!statePositions.has(mint) && !pendingBuys.has(mint) && !pendingSells.has(mint)) {
          held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const txFeeBase = state.txFeeLamports();

      // 3. Exits first
      for (const [mint, pos] of state.positions) {
        if (pendingSells.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve) continue;

        const tokens = pos.token_amount;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        const value = sellValue(tokens, vq, vt);

        let h = held.get(mint);
        if (!h) {
          h = {
            openedSlot: curve.created_slot ?? slot,
            cost: pos.cost_lamports,
            bestValue: value,
            armed: false,
          };
          held.set(mint, h);
        }

        if (value > h.bestValue) {
          h.bestValue = value;
        }

        if (params.trailArmBps > 0 && !h.armed && h.cost > 0n) {
          const armThreshold = h.cost + (h.cost * BigInt(params.trailArmBps)) / 10000n;
          if (value >= armThreshold) {
            h.armed = true;
          }
        }

        const b = books.get(mint);
        const devSoldWhileHeld = b ? b.devSold : false;

        const tpThreshold = h.cost + (h.cost * BigInt(params.tpBps)) / 10000n;
        const slThreshold = h.cost - (h.cost * BigInt(params.slBps)) / 10000n;
        const trailThreshold = h.armed && params.trailBps > 0 ? h.bestValue - (h.bestValue * BigInt(params.trailBps)) / 10000n : 0n;

        let shouldExit = false;
        if (h.cost > 0n) {
          if (value >= tpThreshold) shouldExit = true;
          if (value <= slThreshold) shouldExit = true;
          if (h.armed && params.trailBps > 0 && value <= trailThreshold) shouldExit = true;
        }
        if (slot - h.openedSlot >= params.maxHold) shouldExit = true;
        if (b && slot - b.lastTradeSlot >= params.staleSlots) shouldExit = true;
        if (params.exitOnDevSell && devSoldWhileHeld) shouldExit = true;

        if (shouldExit) {
          if (orders.length < 16) {
            pendingSells.add(mint);
            orders.push({
              side: 'sell',
              mint: mint,
              token_amount: tokens,
              max_slippage_bps: 10000,
            });
          }
        }
      }

      // 4. Pyramiding
      for (const [mint, h] of held) {
        if (orders.length >= 16) break;
        if (pendingSells.has(mint) || pendingBuys.has(mint)) continue;

        const b = books.get(mint);
        if (!b) continue;

        if (b.buysSent - 1 >= params.maxAdds) continue;
        if (slot - b.lastBuySlot < params.addDelay) continue;
        if (b.lastBuyVq === null || b.lastBuyVt === null) continue;

        const curve = state.curves.get(mint);
        if (!curve) continue;

        // price ratio >= 10000 + addStepBps
        // price = vq/vt. ratio = (vq * lastBuyVt * 10000) / (vt * lastBuyVq)
        const currentVq = curve.virtual_quote_reserves;
        const currentVt = curve.virtual_token_reserves;
        const ratio = (currentVq * b.lastBuyVt * 10000n) / (currentVt * b.lastBuyVq);
        if (ratio < 10000n + BigInt(params.addStepBps)) continue;

        // recent net flow check
        const flowCutoff = slot - params.flowWindow;
        let recentFlow = 0n;
        for (const t of b.ticks) {
          if (t.slot >= flowCutoff) {
            if (t.isBuy) recentFlow += t.sol;
            else recentFlow -= t.sol;
          }
        }
        if (recentFlow < BigInt(params.addMinFlowLamports)) continue;

        const maxBuy = state.maxBuyLamports(mint);
        let stake = params.addLamports < Number(maxBuy) ? params.addLamports : Number(maxBuy);
        if (stake < 5000000) continue;
        const freeCash = state.freeCashLamports();
        if (BigInt(stake) > freeCash) continue;

        b.lastBuyVq = currentVq;
        b.lastBuyVt = currentVt;
        b.lastBuySlot = slot;
        pendingBuys.set(mint, { vq: currentVq, vt: currentVt, slot: slot });

        orders.push({
          side: 'buy',
          mint: mint,
          quote_lamports: BigInt(stake),
          max_slippage_bps: params.buySlippageBps,
        });
      }

      // 5. Entries
      if (state.committedPositionCount() < 5) {
        for (const [mint, b] of books) {
          if (orders.length >= 16) break;
          if (b.done || b.complete) continue;
          if (held.has(mint) || pendingBuys.has(mint)) continue;
          if (slot - b.createSlot > params.maxAge) continue;

          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;

          const realSol = curve.real_quote_reserves;
          if (realSol < BigInt(params.minRealSol) || realSol > BigInt(params.maxRealSol)) continue;

          const buyerCount = b.buyers.size;
          if (buyerCount < params.minBuyers || buyerCount > params.maxBuyers) continue;

          if (b.devBuy < BigInt(params.minDevBuy) || b.devBuy > BigInt(params.maxDevBuy)) continue;
          if (params.skipDevSold && b.devSold) continue;

          // runup = (vq * createVt * 10000) / (vt * createVq)
          const runup = (curve.virtual_quote_reserves * b.createVt * 10000n) / (curve.virtual_token_reserves * b.createVq);
          if (runup < BigInt(params.minRunupBps) || runup > BigInt(params.maxRunupBps)) continue;

          if (b.bought > 0n && (b.soldByOthers * 10000n) > (b.bought * BigInt(params.maxSellRatioBps))) continue;
          if (b.bigSellBps > params.maxBigSellBps) continue;

          const flowCutoff = slot - params.flowWindow;
          const recentBuyersSet = new Set<string>();
          for (const t of b.ticks) {
            if (t.slot >= flowCutoff && t.isBuy && t.user !== b.creator) {
              recentBuyersSet.add(t.user);
            }
          }
          if (recentBuyersSet.size < params.minRecentBuyers) continue;

          const maxBuy = state.maxBuyLamports(mint);
          let stake = params.stakeLamports < Number(maxBuy) ? params.stakeLamports : Number(maxBuy);
          if (stake < 5000000) continue;
          const freeCash = state.freeCashLamports();
          if (BigInt(stake) > freeCash) continue;

          b.done = true;
          b.lastBuyVq = curve.virtual_quote_reserves;
          b.lastBuyVt = curve.virtual_token_reserves;
          b.lastBuySlot = slot;

          pendingBuys.set(mint, {
            vq: curve.virtual_quote_reserves,
            vt: curve.virtual_token_reserves,
            slot: slot,
          });

          orders.push({
            side: 'buy',
            mint: mint,
            quote_lamports: BigInt(stake),
            max_slippage_bps: params.buySlippageBps,
          });
        }
      }

      return orders;
    },
  };
}
