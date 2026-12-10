// The swap providers the mock stands in for. The mock serves every one at once,
// each under /<id>/api/<endpoint>, and bws.config.js points BWS at each of them.
//
// To add one, make providers/<id>/index.js exporting:
//   id, title, upstream          names: 'moonpay', 'MoonPay Swap', 'swaps.xyz'
//   endpoints                    the API endpoints BWS calls, e.g. ['getQuote', ...]
//   presets                      {name: {endpoints, desc, respond?(ctx), mutate?(body, ctx), plan?, delayMs?}}
//   createHandlers(config)       an object with reset() and swaps (a Map of txId ->
//                                {txId, calls, forced, createdAt, srcTxHash, request}),
//                                which the mock's swap and state routes read and move on
//   handle(handlers, endpoint, {query, body, plan})   -> {status?, body?, raw?, headers?}
//   bws({api, appFeeBps})        the BWS config that points this provider at `api`
//   bwsService                   the compiled BWS file the provider needs (setup warns without it)
//   smoke                        path to its smoke cases (see moonpay/smoke.js)
// and optionally notFound(path), logExtras(query) and record (path to a fixture recorder).
// Then add it to the list below.
const PROVIDERS = [require('./moonpay')];

const byId = Object.fromEntries(PROVIDERS.map(p => [p.id, p]));

// The provider named, or the first one when none is
function provider(id) {
  if (!id) {
    return PROVIDERS[0];
  }
  const p = byId[id];
  if (!p) {
    throw new Error(`Unknown provider ${id}. Known: ${PROVIDERS.map(x => x.id).join(', ')}`);
  }
  return p;
}

module.exports = {PROVIDERS, provider};
