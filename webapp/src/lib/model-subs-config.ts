/**
 * Coins ModelSubscriptions on Polygon can accept. The API only offers the ones the contract
 * currently has active (a coin added later goes through the contract's 7-day timelock first).
 */
export const MODEL_SUBS_CHAIN_ID = 137;
export const MODEL_SUBS_COINS = [
  { symbol: 'USDC', address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6, native: false },
  { symbol: 'USDT', address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6, native: false },
  { symbol: 'DAI', address: '0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063', decimals: 18, native: false },
  { symbol: 'POL', address: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270', decimals: 18, native: true },   // paid native, held as WPOL
  { symbol: 'ETH', address: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619', decimals: 18, native: false },  // WETH on Polygon
  { symbol: 'wGHOST', address: '0xb5e0CFe1B4dB501aC003B740665bf43192cC7853', decimals: 8, native: false }, // Ghost's official Polygon bridge token
] as const;
