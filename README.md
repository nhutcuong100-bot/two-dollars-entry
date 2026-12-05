# Two Dollars, One Replay — launch sniper

Fresh-launch sniper for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`, Node 22, stdlib only).

Buys a curve only in its first few slots, when the launch looks organic:
creator buy bounded at creation, at most two distinct buyers before entry,
little selling by others, no single big sell, price not already run up, and
recent net flow not negative. One small buy per coin (0.1 SOL), never a
re-entry. Exits are mechanical: +50% take-profit, -8% stop-loss, 5-slot max
hold, or the creator selling while held.

Dev window (kit offline sim): net -0.0859 SOL, 230 fills, 115 coins,
116 round trips, max drawdown 0.015. The dev window is slightly negative
for this whole strategy family; this setting is the least-losing of 240+
swept combinations while keeping 115 distinct coins and a 1.5% drawdown.
