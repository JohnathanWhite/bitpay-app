// MoonPay swaps: BWS's moonpaySwap service, backed by the swaps.xyz API.
// See ../index.js for what a provider exports.
const path = require('node:path');
const {Handlers} = require('./handlers');
const {PRESETS, ENDPOINTS} = require('./presets');

module.exports = {
  id: 'moonpay',
  title: 'MoonPay Swap',
  upstream: 'swaps.xyz',
  endpoints: ENDPOINTS,
  presets: PRESETS,

  createHandlers: config => new Handlers({fixturesDir: path.join(__dirname, 'fixtures'), config}),

  // One call to the provider's API, answered from the request
  handle: (handlers, endpoint, {query, body, plan}) =>
    endpoint === 'registerTxs' ? handlers.registerTxs(query, body) : handlers[endpoint](query, {plan}),

  // What a 404 looks like on swaps.xyz
  notFound: p => ({
    success: false,
    error: {code: 'NOT_FOUND', message: `No mock route ${p}`, statusCode: 404},
  }),

  // Extra words for the mock's log line
  logExtras: query => [query.bridgeIds && `bridgeIds=${query.bridgeIds}`, query.appFees && 'appFees'],

  // BWS config that sends this provider to the mock. `api` is the mock's base URL for it
  bws: ({api, appFeeBps}) => ({
    services: {swapCrypto: {moonpay: {disabled: false, removed: false}}},
    // The app sends env production on a production build and sandbox otherwise: both go to the mock
    moonpaySwap: {
      sandbox: {api, apiKey: 'mock-sandbox-key'},
      production: {api, apiKey: 'mock-production-key'},
      sandboxWeb: {api, apiKey: 'mock-sandbox-web-key'},
      productionWeb: {api, apiKey: 'mock-production-web-key'},
      appFee: {bps: appFeeBps, receiverAddress: '0x000000000000000000000000000000000000fEe1'},
    },
  }),

  // The compiled BWS file that has to exist for this provider to work
  bwsService: 'ts_build/src/externalservices/moonpaySwap.js',

  smoke: path.join(__dirname, 'smoke.js'),
  record: path.join(__dirname, 'record.js'),
};
