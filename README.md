# Solana 1H Bar Paper Sprint — Concentrated Momentum

Paper-money bot for hourly Solana bars, scored on net PnL.
Concentrated variant: top 3 by multi-horizon log momentum minus
volatility, 8-bar rotation, soft EMA9/EMA18 gate, gross exposure
0.58 + 0.38 x breadth. Deterministic; reads only the bars the
harness sends. Local grade-local (process driver): compliant,
31 trades, net PnL -411.43 USDC on the dev window.
