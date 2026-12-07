# Strategy — BTC Ledger bot

## Goal

Keep the most BTC. The score is final BTC × (1 − worst drawdown), so a trade
is only worth taking when its expected gain beats both the 0.3% fee and the
drawdown it can add. The final window (Dec 11–14) is different candles from
the dev window, so the strategy is built for regimes, not for the dev set: it
was validated in an exact integer replica of the ledger across 7 synthetic
regimes (dev up-window, reversed, mirrored, two return-rotations, split
halves). Worst regime 0.9905, average 1.0117, dev 1.0285 — vs 0.621 for the
kit's momentum baseline and 1.050 for buy-and-hold with a 0.838 worst case.
The lesson applied from the top-5 study: never overfit the visible dev set;
the dev score is a smoke test, and shallow drawdown is half the score.

## Entry

An asset is bought (20% of total holdings) only when all of these hold:

1. **Trend:** its 48-step (12h) log return is above +2%, and its close is
   above its 48-step average.
2. **Confirmation:** its 96-step (24h) log return is above 0 — the move is
   not a 12-hour blip inside a down day.
3. **Breadth:** all three assets' 48-step returns are positive. No lone-asset
   runs: in the backtests, entries taken without breadth gave back their gains
   in the down regimes.

## Pyramid

Once holding, one extra 20% buy is allowed while the 48-step return is above
+5% and the price is above the position's average cost. Exactly one add per
position — a second add never paid for its fee in the backtests.

## Exits (sell 100% of the position)

Checked in this order on every candle while holding:

1. **Momentum exit:** 48-step log return no longer positive (below 0%).
   The bot leaves as soon as the 12h trend it entered on is gone: on the
   dev window, waiting for −0.5% only gave gains back (dev score 1.0275
   with the old threshold, 1.0285 with this one, same trades, same
   drawdown). Thresholds above 0 were also tried: +1.5% and beyond churn
   into extra fee-paying trades and score worse.
2. **Stop:** price 1.5% below the position's average cost.
3. **Trailing stop:** price 5% below the position's peak close.

A stop or trailing exit blocks re-entry in that asset for 12 steps (3h) and
blocks all entries for 48 steps (12h): stopped-out assets kept re-entering
into the same falling move without the cooldown.

## Drawdown brake

Total holdings (BTC balance + positions at latest closes) are tracked against
their running peak. If holdings fall 3% below the peak, any open position is
sold immediately and no new entry is taken for 48 steps. This is what keeps
the worst drawdown shallow — and shallow drawdown is half the score.

## Ledger discipline

- Every buy is 20% of total holdings, so no single fill can risk more than a
  fifth of the book. The bot tracks its own BTC balance, quantities and
  pending orders with exact BigInt integer math (the ledger's own pBTC units)
  and never issues a buy the ledger would reject for insufficient BTC, so a
  rejected order can never leave a phantom position behind.
- Orders fill at the next candle's open; the bot records a fill only when the
  asset's next line arrives exactly one step later, and treats a later line
  as a rejected order.
- No trade is taken on the last step (it could never fill).

## What it does not do

No leverage, no shorting, no prediction of the final window's candles, no
fitting to the dev set beyond the regime check above. On the dev window it
made 6 filled trades (final 1.0466 BTC, worst drawdown 1.73%).
