#!/usr/bin/env node
// Refreshes fixtures/ from the live swaps.xyz API. Only the catalogue is
// recorded (chains and tokens): quotes, actions and statuses are built from the
// request by handlers.js. The token list is cut down to the chains the app
// offers MoonPay swaps on, which keeps the file small.
//   SWAPS_XYZ_API_KEY=... node record.js
const fs = require('node:fs');
const path = require('node:path');
const {APP_CHAIN_IDS} = require('./handlers');

const API = process.env.SWAPS_XYZ_API || 'https://api-v2.swaps.xyz/api';
const KEY = process.env.SWAPS_XYZ_API_KEY;
const DIR = path.join(__dirname, 'fixtures');

async function get(p) {
  const res = await fetch(`${API}${p}`, {headers: {'x-api-key': KEY, accept: 'application/json'}});
  const body = await res.json();
  if (!res.ok || body?.success === false) {
    throw new Error(`${p}: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body;
}

async function main() {
  if (!KEY) {
    throw new Error('Set SWAPS_XYZ_API_KEY');
  }
  const chainList = await get('/getChainList');
  const allTokens = await get('/getTokenList');
  const tokenList = {};
  for (const id of Object.values(APP_CHAIN_IDS)) {
    if (allTokens[String(id)]) {
      tokenList[String(id)] = allTokens[String(id)];
    } else {
      console.warn(`No tokens for chain ${id}`);
    }
  }
  fs.writeFileSync(path.join(DIR, 'chainList.json'), JSON.stringify(chainList, null, 2) + '\n');
  fs.writeFileSync(path.join(DIR, 'tokenList.json'), JSON.stringify(tokenList, null, 2) + '\n');
  const count = Object.values(tokenList).reduce((n, c) => n + (c.tokens?.length || 0), 0);
  console.log(`Recorded ${chainList.length} chains and ${count} tokens on ${Object.keys(tokenList).length} chains`);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
