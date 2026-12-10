// BWS config for a local BWS that sends MoonPay swaps to the mock instead of swaps.xyz.
// `yarn moonpay-mock up` starts BWS with it. By hand, from packages/bitcore-wallet-service:
//   BWS_CONFIG_PATH=<this file> BITCORE_CONFIG_PATH= node ts_build/src/bws.js
// (an empty BITCORE_CONFIG_PATH stops a bitcore.config.json taking precedence).
// It is merged over the BWS defaults, so only what differs is here.
// Environment: BWS_PORT, BWS_MONGO_URI, BWS_DB, MOCK_URL, MOCK_APP_FEE_BPS, EXPLORER, MOCK_OFFLINE
const MOCK = process.env.MOCK_URL || `http://127.0.0.1:${process.env.MOCK_PORT || 4010}`;

// Where BWS finds the block explorer:
// - EXPLORER=mock: the mock's explorer (explorer.js) for the EVM chains and
//   Solana. Every wallet then has a balance and sends are kept, not broadcast,
//   so the app can swap without funds. Other chains use the real explorer
// - MOCK_OFFLINE=1: a closed port for every chain, so wallets made by smoke.js
//   are never registered with the real explorer. BWS only logs the failed sync
// - neither: the real explorer, for real balances and sends
const OFFLINE_CHAINS = ['btc', 'bch', 'doge', 'ltc', 'xrp', 'eth', 'matic', 'arb', 'base', 'op', 'sol'];
const MOCK_EXPLORER_CHAINS = ['eth', 'matic', 'arb', 'base', 'op', 'sol'];
const explorerUrl = process.env.MOCK_OFFLINE
  ? () => 'http://127.0.0.1:9'
  : process.env.EXPLORER === 'mock'
  ? c => (MOCK_EXPLORER_CHAINS.includes(c) ? `${MOCK}/explorer` : undefined)
  : () => undefined;
const explorers = {
  blockchainExplorerOpts: Object.fromEntries(
    OFFLINE_CHAINS.filter(c => explorerUrl(c)).map(c => [c, {livenet: {url: explorerUrl(c)}}]),
  ),
};

// With EXPLORER=mock, BWS's Moralis requests (a hard-coded deep-index.moralis.io URL)
// go to the mock too, which answers the approvals route from the allowances its
// explorer saw approved. This patches BWS's `request` module, in the BWS process only
const MORALIS_HOST = 'https://deep-index.moralis.io';
if (process.env.EXPLORER === 'mock') {
  const request = require(require.resolve('request', {paths: [process.cwd()]}));
  if (!request.__moralisToMock) {
    const toMock = u => (typeof u === 'string' && u.startsWith(MORALIS_HOST) ? `${MOCK}/moralis${u.slice(MORALIS_HOST.length)}` : u);
    for (const method of ['get', 'post']) {
      const original = request[method];
      request[method] = (uri, ...rest) =>
        original.call(
          request,
          typeof uri === 'object' && uri ? {...uri, ...(uri.url ? {url: toMock(uri.url)} : {}), ...(uri.uri ? {uri: toMock(uri.uri)} : {})} : toMock(uri),
          ...rest,
        );
    }
    request.__moralisToMock = true;
  }
}
const moralis =
  process.env.EXPLORER === 'mock'
    ? // The whitelist's first entry stands in for the app's missing Origin header
      {moralis: {apiKey: 'mock-moralis-key', whitelist: ['http://localhost']}}
    : {};

module.exports = {
  ...explorers,
  ...moralis,
  port: Number(process.env.BWS_PORT || 3232),
  storageOpts: {
    mongoDb: {
      uri: process.env.BWS_MONGO_URI || 'mongodb://127.0.0.1:27017',
      dbname: process.env.BWS_DB || 'bws-moonpay-mock',
    },
  },
  services: {
    swapCrypto: {
      moonpay: {disabled: false, removed: false},
    },
  },
  // The app sends env production on a production build and sandbox otherwise: both go to the mock
  moonpaySwap: {
    sandbox: {api: `${MOCK}/api`, apiKey: 'mock-sandbox-key'},
    production: {api: `${MOCK}/api`, apiKey: 'mock-production-key'},
    sandboxWeb: {api: `${MOCK}/api`, apiKey: 'mock-sandbox-web-key'},
    productionWeb: {api: `${MOCK}/api`, apiKey: 'mock-production-web-key'},
    appFee: {
      bps: Number(process.env.MOCK_APP_FEE_BPS || 100),
      receiverAddress: '0x000000000000000000000000000000000000fEe1',
    },
  },
};
