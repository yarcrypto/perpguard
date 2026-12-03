// PerpGuard live price feed — public mainnet prices, no key required.
// Primary: Jupiter Price API v3 (Solana-native). Fallback: CoinGecko.
// During the hackathon build week this swaps to the participant RPC
// (Helius/OrbitFlare) for per-block mark prices; the interface stays.
const MINTS = {
  SOL: "So11111111111111111111111111111111111111112",
  BTC: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", // wBTC on Solana
  ETH: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", // wETH on Solana
};
const CG_IDS = { SOL: "solana", BTC: "bitcoin", ETH: "ethereum" };

export async function fetchPrice(symbol = "SOL") {
  const mint = MINTS[symbol];
  if (!mint) throw new Error(`unsupported symbol ${symbol}`);
  try {
    const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${mint}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`jupiter ${r.status}`);
    const j = await r.json();
    const d = j[mint];
    if (!d?.usdPrice) throw new Error("jupiter: no price");
    return { symbol, price: d.usdPrice, change24hPct: d.priceChange24h ?? null, source: "jupiter", at: new Date().toISOString() };
  } catch (e) {
    const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${CG_IDS[symbol]}&vs_currencies=usd&include_24hr_change=true`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`coingecko ${r.status} (after ${e.message})`);
    const j = await r.json();
    const d = j[CG_IDS[symbol]];
    return { symbol, price: d.usd, change24hPct: d.usd_24h_change ?? null, source: "coingecko", at: new Date().toISOString() };
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const s of ["SOL", "BTC", "ETH"]) {
    const p = await fetchPrice(s);
    console.log(`${p.symbol} $${p.price.toFixed(2)} (${p.change24hPct?.toFixed(2)}% 24h) via ${p.source} @ ${p.at}`);
  }
}
