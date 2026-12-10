// What a provider's smoke cases (providers/<id>/smoke.js) are written with:
// wallets in the local BWS, raw BWS calls, control of the mock, and assertions.
const path = require('node:path');

const BWS = process.env.BWS_URL || 'http://127.0.0.1:3232/bws/api';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:4010';
const BWC_PATH =
  process.env.BWC_PATH ||
  path.resolve(__dirname, '../../node_modules/@bitpay-labs/bitcore-wallet-client');
const {API, Key} = require(BWC_PATH);

// ---------- mock control ----------

const mockCall = async (route, body) => {
  const res = await fetch(`${MOCK}/__mock/${route}`, {
    method: body ? 'POST' : 'GET',
    headers: {'content-type': 'application/json'},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`mock ${route}: ${JSON.stringify(json)}`);
  }
  return json;
};

// The control routes, acting on one provider
const mockFor = provider => {
  const mock = (route, body) =>
    body ? mockCall(route, {provider, ...body}) : mockCall(`${route}${route.includes('?') ? '&' : '?'}provider=${provider}`);
  return {
    mock,
    setPreset: (preset, endpoint, extra = {}) => mock('set', {preset, endpoint, ...extra}),
    // The last n calls to this provider, oldest first
    mockLog: n => mock(`log?n=${n}`),
  };
};

// ---------- BWS ----------

// A new 1-of-1 wallet on the chain, registered in BWS, with its first address
async function makeWallet(chain) {
  const key = new Key({seedType: 'new'});
  const client = new API({baseUrl: BWS, logLevel: 'silent'});
  client.fromObj(key.createCredentials(null, {chain, coin: chain, network: 'livenet', account: 0, n: 1}));
  await client.createWallet(`swap-mock-${chain}`, 'smoke', 1, 1, {chain, coin: chain, network: 'livenet'});
  const address = await client.createAddress();
  return {client, address: address.address, chain};
}

// The answer of a BWS route, error or not: {status, body}. Signed with the app's
// BWC but sent with fetch, so the raw answer (status, code, messageData) is
// visible: BWC drops messageData of an error code it doesn't know.
async function post(wallet, url, payload) {
  const headers = wallet.client.request.getHeaders('post', url, payload);
  const res = await fetch(BWS + url, {
    method: 'POST',
    headers: {...headers, 'content-type': 'application/json', accept: 'application/json'},
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return {status: res.status, body: parsed};
}

// ---------- assertions ----------

class Fail extends Error {}
const check = (cond, msg, got) => {
  if (!cond) {
    throw new Fail(`${msg}${got !== undefined ? `\n      got: ${JSON.stringify(got).slice(0, 400)}` : ''}`);
  }
};
const ok = r => check(r.status === 200, 'expected HTTP 200', r);
// A generic BWS ClientError: HTTP 400 with only a message
const clientError = (r, message) => {
  check(r.status === 400, `expected HTTP 400 "${message}"`, r);
  check(r.body?.message === message, `expected message "${message}"`, r.body);
  check(r.body?.messageData === undefined, 'expected no messageData', r.body);
};

module.exports = {BWS, MOCK, mockCall, mockFor, makeWallet, post, Fail, check, ok, clientError};
