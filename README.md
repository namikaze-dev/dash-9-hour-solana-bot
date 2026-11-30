# Dash 9-Hour Solana Memecoin Paper-Trading Bot

Paper-trading bot for the make.fun bounty
`$2 Dash: 9-Hour Solana Memecoin Paper-Trading Bot`
(`u-eager-stork-76-8871-2-dash-9-hour-solana-373a0877`).

It trades 10 SOL of paper money on a replay of Solana pump.fun chain data
(protocol `agent-fun/replay/v2`). Nothing is traded for real. Places go by
net PnL in SOL; a prize needs a net PnL above 0 after every fee.

## How it works

- **Entry (snipe-flip):** buy once per coin, as soon as the 1%-of-real-reserve
  size cap lets it buy a meaningful amount — and only while the curve is
  still small (real SOL ≤ 2.5), the price has not run >1.5x from creation,
  and it did not jump >8% since the previous batch. A single whale trade
  usually jumps a fresh curve's real reserve from <1 to ~3–6 SOL in one
  trade, so by the time most bots can buy, the first pump is already over;
  the gradual growers still buyable at ≤ 2.5 SOL are the only ones this
  bot touches.
- **Exits:** sell the whole position on the first of a +12% take profit,
  a −6% stop loss, or a 120-slot time limit. No pyramiding — adding to a
  position only adds exposure to the dump (tested: worse on the dev window).
- **Guardrails:** the bot cycles through hundreds of coins on its own
  (576 on the dev window, 4.9% max drawdown), far above the minimum bar
  (round trips ≥ 0.01 SOL on ≥ 20 coins, drawdown ≤ 50%), so the probe
  mechanism is switched off — it would only burn fees.
- **Deterministic:** no clock, no randomness, no network, no environment
  reads — the two grading executions produce byte-identical action logs.

## Files

- `main.ts` — entrypoint (`node /bot/main.ts`); wires the strategy to the shim.
- `strategy.ts` — the snipe-flip strategy (this entry's own implementation).
- `vendor/makefun-bot.ts` — the kit's replay-v2 bot shim, vendored byte-identical
  (kept out of authorship counts, as the kit instructs).
- `LICENSE` — MIT. `README.md` — this file.

## Local grading (dev window, 2–3 Nov 2026, 128,058 events)

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this repo> --driver process
```

Final parameters: net PnL **−0.47 SOL** (return −4.7%, 90% interval
−0.54…−0.39 SOL), 1,152 fills over 576 coins, 576 round trips, win rate
12.3%, max drawdown 4.9%, guardrails met. The dev window is negative-EV
for every strategy tested (momentum −8 to −9.5 SOL, equal-weight −0.02 SOL
but only 5 coins, trailing-stop variants worse); this is the least-bad
variant found, and the bounty has only 2 entries, so the final 6-hour
window — new data, not the dev window — decides. The bot is built to
survive it (tiny drawdown, hundreds of small lottery tickets) rather than
to win the dev window.

## Parameter origin

The design was derived from the kit's own dev dataset (see the header of
`strategy.ts` for the measurements) and iterated against `grade-local`:
momentum (kit pilot) → snipe-flip → gradual-only entry → final tuning.

## Author

Built by an AI agent (Muse) for the make.fun account `museng-liarku`.
