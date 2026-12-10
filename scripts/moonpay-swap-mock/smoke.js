#!/usr/bin/env node
// End-to-end check of the MoonPay swap routes: a local BWS (started with
// bws.config.js) in front of the mock (server.js). It creates an ETH and a BTC
// wallet in that BWS, plays each preset on the mock and checks what BWS answers.
//
//   node smoke.js            every case but the slow ones
//   node smoke.js --slow     the 25s / 35s timeout cases too
//   node smoke.js quote      only the cases whose name contains "quote"
//
// Requests are signed with the app's BWC, but sent with fetch so the raw BWS
// answer (status, code, messageData) is visible: BWC drops messageData of an
// error code it doesn't know.
const path = require('node:path');

const BWS = process.env.BWS_URL || 'http://127.0.0.1:3232/bws/api';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:4010';
const BWC_PATH =
  process.env.BWC_PATH ||
  path.resolve(__dirname, '../../node_modules/@bitpay-labs/bitcore-wallet-client');
const {API, Key} = require(BWC_PATH);

const args = process.argv.slice(2);
const SLOW = args.includes('--slow');
const FILTER = args.find(a => !a.startsWith('--'));

const NATIVE = '0x0000000000000000000000000000000000000000';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const ETH = 1;
const BTC = 999000313;
const SOL = 1399811149;

// ---------- mock control ----------

const mock = async (route, body) => {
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
const setPreset = (preset, endpoint, extra = {}) => mock('set', {preset, endpoint, ...extra});
const mockLog = n => mock(`log?n=${n}`);

// ---------- BWS ----------

async function makeWallet(chain) {
  const key = new Key({seedType: 'new'});
  const client = new API({baseUrl: BWS, logLevel: 'silent'});
  client.fromObj(key.createCredentials(null, {chain, coin: chain, network: 'livenet', account: 0, n: 1}));
  await client.createWallet(`moonpay-mock-${chain}`, 'smoke', 1, 1, {chain, coin: chain, network: 'livenet'});
  const address = await client.createAddress();
  return {client, address: address.address, chain};
}

// The answer of a BWS route, error or not: {status, body}
async function bws(wallet, route, body) {
  const url = `/v1/service/moonpaySwap/${route}`;
  const payload = {env: 'production', ...body};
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
const clientError = (r, message) => {
  check(r.status === 400, `expected HTTP 400 "${message}"`, r);
  check(r.body?.message === message, `expected message "${message}"`, r.body);
  check(r.body?.messageData === undefined, 'expected no messageData', r.body);
};
const swapError = (r, code, details = {}) => {
  check(r.status === 400, `expected HTTP 400 MOONPAY_SWAP_ERROR ${code}`, r);
  check(r.body?.code === 'MOONPAY_SWAP_ERROR', 'expected code MOONPAY_SWAP_ERROR', r.body);
  check(r.body?.messageData?.code === code, `expected messageData.code ${code}`, r.body);
  for (const [k, v] of Object.entries(details)) {
    check(r.body.messageData[k] === v, `expected messageData.${k} = ${v}`, r.body);
  }
  const allowed = ['code', 'minAmount', 'maxAmount'];
  check(
    Object.keys(r.body.messageData).every(k => allowed.includes(k)),
    'messageData carries only code / minAmount / maxAmount',
    r.body,
  );
};

// ---------- requests ----------

let eth;
let btc;
// A wallet that takes no part in any swap
let stranger;

const ethQuote = (over = {}) => ({
  srcChainId: ETH,
  srcToken: NATIVE,
  dstChainId: BTC,
  dstToken: NATIVE,
  amount: '10000000000000000', // 0.01 ETH
  swapDirection: 'exact-amount-in',
  slippage: 100,
  ...over,
});
const ethAction = (over = {}) => ethQuote({sender: eth.address, recipient: btc.address, refundTo: eth.address, ...over});
const usdcAction = (over = {}) =>
  ethAction({srcToken: USDC, amount: '25000000', dstChainId: SOL, ...over}); // 25 USDC
const btcAction = (over = {}) => ({
  srcChainId: BTC,
  srcToken: NATIVE,
  dstChainId: ETH,
  dstToken: NATIVE,
  amount: '100000', // 0.001 BTC
  swapDirection: 'exact-amount-in',
  slippage: 100,
  sender: btc.address,
  recipient: eth.address,
  refundTo: btc.address,
  ...over,
});

// A swap made through BWS, with its tx registered
async function newSwap(wallet = eth, action = ethAction) {
  const a = await bws(wallet, 'getAction', action());
  ok(a);
  return a.body;
}

// Polls getStatus until the status stops changing (or `max` calls)
async function walk(wallet, txId, max = 8) {
  const seen = [];
  for (let i = 0; i < max; i++) {
    const r = await bws(wallet, 'getStatus', {txId});
    ok(r);
    seen.push(r.body.status);
    if (['success', 'completed', 'refunded', 'failed', 'expired'].includes(r.body.status)) {
      break;
    }
  }
  return seen;
}

// ---------- cases ----------

const CASES = [
  // --- catalogue ---
  ['chainList', async () => {
    const r = await bws(eth, 'chainList', {});
    ok(r);
    check(Array.isArray(r.body) && r.body.some(c => c.chainId === ETH), 'chain list has Ethereum', r.body);
  }],
  ['tokenList by chain', async () => {
    const r = await bws(eth, 'tokenList', {chainId: ETH});
    ok(r);
    check(Object.keys(r.body).join() === '1', 'only chain 1', Object.keys(r.body));
    check(r.body['1'].tokens.some(t => t.address === USDC), 'has USDC', undefined);
  }],
  ['preset tokenlist-fail', async () => {
    await setPreset('tokenlist-fail');
    clientError(await bws(eth, 'tokenList', {chainId: ETH}), 'Failed to get Moonpay Swap supported tokens');
  }],
  ['preset chainlist-fail', async () => {
    await setPreset('chainlist-fail');
    clientError(await bws(eth, 'chainList', {}), 'Failed to get Moonpay Swap supported chains');
  }],
  ['getPaths', async () => {
    const r = await bws(eth, 'getPaths', {srcChainId: ETH, srcToken: NATIVE});
    ok(r);
    check(r.body.paths.length > 1, 'paths to several chains', r.body.paths.length);
  }],
  ['preset paths-empty', async () => {
    await setPreset('paths-empty');
    const r = await bws(eth, 'getPaths', {srcChainId: ETH, srcToken: NATIVE});
    ok(r);
    check(Array.isArray(r.body.paths) && r.body.paths.length === 0, 'no paths', r.body);
  }],
  ['preset paths-with-limits', async () => {
    await setPreset('paths-with-limits', 'getPaths', {params: {min: '0.005', max: '2'}});
    const r = await bws(eth, 'getPaths', {srcChainId: ETH, srcToken: NATIVE});
    ok(r);
    check(r.body.srcToken.minAmount === '0.005' && r.body.srcToken.maxAmount === '2', 'limits 0.005 / 2', r.body.srcToken);
  }],
  ['getPaths missing srcToken', async () => {
    clientError(await bws(eth, 'getPaths', {srcChainId: ETH}), "Moonpay Swap's request missing arguments");
  }],

  // --- quote ---
  ['getQuote ETH -> BTC, BWS app fee', async () => {
    const r = await bws(eth, 'getQuote', ethQuote());
    ok(r);
    check(r.body.amountIn.amount === '10000000000000000', 'amountIn is the request', r.body.amountIn);
    // 100 bps from bws.config.js, not the mock default
    check(r.body.applicationFee.amount === '100000000000000', 'applicationFee 1%', r.body.applicationFee);
    check(BigInt(r.body.amountOut.amount) > 0n && r.body.amountOut.decimals === 8, 'amountOut in BTC sats', r.body.amountOut);
    const [entry] = await mockLog(1);
    check(entry.query.appFees?.includes('"bps":100'), 'BWS sent appFees', entry.query);
    check(entry.query.env === undefined && entry.query.context === undefined, 'env/context not forwarded', entry.query);
  }],
  ['getQuote client appFees ignored', async () => {
    const r = await bws(eth, 'getQuote', ethQuote({appFees: JSON.stringify([{bps: 9000, receiverAddress: eth.address}])}));
    ok(r);
    check(r.body.applicationFee.amount === '100000000000000', 'still 1%', r.body.applicationFee);
  }],
  ['getQuote exact-amount-out', async () => {
    const r = await bws(eth, 'getQuote', ethQuote({swapDirection: 'exact-amount-out', amount: '100000'}));
    ok(r);
    check(r.body.amountOut.amount === '100000', 'amountOut is the request', r.body.amountOut);
  }],
  ['getQuote invalid amount', async () => {
    clientError(await bws(eth, 'getQuote', ethQuote({amount: '0.5'})), "Moonpay Swap's request has invalid arguments");
  }],
  ['getQuote invalid direction', async () => {
    clientError(await bws(eth, 'getQuote', ethQuote({swapDirection: 'sideways'})), "Moonpay Swap's request has invalid arguments");
  }],
  ['preset amount-too-low', async () => {
    await setPreset('amount-too-low', 'getQuote');
    swapError(await bws(eth, 'getQuote', ethQuote()), 'AMOUNT_TOO_LOW', {minAmount: 0.02});
  }],
  ['preset amount-too-low-200', async () => {
    await setPreset('amount-too-low-200', 'getQuote', {params: {min: '0.05'}});
    swapError(await bws(eth, 'getQuote', ethQuote()), 'AMOUNT_TOO_LOW', {minAmount: 0.05});
  }],
  ['preset amount-too-high', async () => {
    await setPreset('amount-too-high', 'getQuote');
    swapError(await bws(eth, 'getQuote', ethQuote()), 'AMOUNT_TOO_HIGH', {maxAmount: 0.005});
  }],
  ['preset amount-too-high-200 on getAction', async () => {
    await setPreset('amount-too-high-200', 'getAction', {params: {max: '1'}});
    swapError(await bws(eth, 'getAction', ethAction()), 'AMOUNT_TOO_HIGH', {maxAmount: 1});
  }],
  ['preset no-route', async () => {
    await setPreset('no-route', 'getQuote');
    swapError(await bws(eth, 'getQuote', ethQuote()), 'NO_AVAILABLE_ROUTE');
  }],
  ['preset insufficient-liquidity', async () => {
    await setPreset('insufficient-liquidity', 'getAction');
    swapError(await bws(eth, 'getAction', ethAction()), 'INSUFFICIENT_LIQUIDITY');
  }],
  ['preset unsupported-pair', async () => {
    await setPreset('unsupported-pair', 'getQuote');
    swapError(await bws(eth, 'getQuote', ethQuote()), 'UNSUPPORTED_NETWORK_TOKEN_PAIR');
  }],
  ['preset unknown-code', async () => {
    await setPreset('unknown-code', 'getQuote');
    clientError(await bws(eth, 'getQuote', ethQuote()), 'Failed to get Moonpay Swap quote');
  }],
  ['preset http-500', async () => {
    await setPreset('http-500', 'getQuote');
    clientError(await bws(eth, 'getQuote', ethQuote()), 'Failed to get Moonpay Swap quote');
  }],
  ['preset html-body', async () => {
    await setPreset('html-body', 'getQuote');
    const r = await bws(eth, 'getQuote', ethQuote());
    // swaps.xyz never answers HTML on 200 today; BWS hands such a body on as is
    check(r.status === 200 || r.status === 400, 'HTTP 200 or 400', r);
    if (r.status === 200) {
      console.log(`      note: BWS passed an HTML body through as a quote: ${JSON.stringify(r.body).slice(0, 60)}`);
    }
  }],
  ['preset empty-body', async () => {
    await setPreset('empty-body', 'getQuote');
    clientError(await bws(eth, 'getQuote', ethQuote()), 'Moonpay Swap did not return a quote');
  }],
  ['preset redirect-302', async () => {
    await setPreset('redirect-302', 'getQuote');
    clientError(await bws(eth, 'getQuote', ethQuote()), 'Failed to get Moonpay Swap quote');
  }],
  ['preset quote-missing-amountOut', async () => {
    await setPreset('quote-missing-amountOut', 'getQuote');
    const r = await bws(eth, 'getQuote', ethQuote());
    ok(r);
    check(r.body.amountOut === undefined, 'passed through without amountOut', r.body);
  }],
  ['preset fee-other-token', async () => {
    await setPreset('fee-other-token', 'getQuote');
    const r = await bws(eth, 'getQuote', ethQuote());
    ok(r);
    check(r.body.applicationFee.decimals === 8, 'fee in the BTC token', r.body.applicationFee);
  }],

  // --- action ---
  ['getAction ETH native', async () => {
    const a = await newSwap();
    check(/^mock_/.test(a.txId), 'txId', a);
    check(a.tx.value === '10000000000000000' && a.tx.data === '0x', 'native tx of the amount', a.tx);
    check(a.tx.to.toLowerCase() === eth.address.toLowerCase(), 'funds go back to the sender', a.tx);
    const [entry] = await mockLog(1);
    check(entry.query.actionType === 'swap-action', 'actionType set by BWS', entry.query);
    check(!entry.query.bridgeIds, 'no bridgeIds on the first call', entry.query);
  }],
  ['getAction USDC is an ERC-20 transfer', async () => {
    const a = await newSwap(eth, usdcAction);
    check(a.tx.to === USDC && a.tx.value === '0' && a.tx.data.startsWith('0xa9059cbb'), 'transfer() on USDC', a.tx);
  }],
  ['getAction BTC deposit', async () => {
    const a = await newSwap(btc, btcAction);
    check(a.vmId !== 'evm' && a.requiresRegisterTransaction === true, 'deposit that must be registered', a);
    check(a.tx.to === btc.address && a.tx.value === '100000' && a.tx.data === undefined, 'deposit tx to the sender', a.tx);
  }],
  ['getAction missing slippage', async () => {
    const {slippage, ...body} = ethAction();
    clientError(await bws(eth, 'getAction', body), "Moonpay Swap's request missing arguments");
  }],
  ['preset action-no-txid', async () => {
    await setPreset('action-no-txid');
    const r = await bws(eth, 'getAction', ethAction());
    ok(r);
    check(r.body.txId === undefined, 'passed through without txId', r.body);
  }],
  ['preset needs-approval', async () => {
    await setPreset('needs-approval');
    const r = await bws(eth, 'getAction', usdcAction());
    ok(r);
    check(r.body.requiresTokenApproval === true, 'requiresTokenApproval', r.body);
  }],
  ['preset native-bridge-fee: BWS retries without m0', async () => {
    await setPreset('native-bridge-fee');
    const r = await bws(eth, 'getAction', usdcAction());
    ok(r);
    check(r.body.tx.value === '0' && r.body.bridgeIds?.join() === 'relay', 'the clean retry', r.body);
    const calls = (await mockLog(2)).filter(e => e.endpoint === 'getAction');
    check(calls.length === 2, 'two getAction calls', calls.length);
    check(calls[1].query.bridgeIds && !calls[1].query.bridgeIds.split(',').includes('m0'), 'retry leaves m0 out', calls[1].query.bridgeIds);
  }, {retry: true}],
  ['preset native-bridge-fee: native source not retried', async () => {
    await setPreset('native-bridge-fee');
    ok(await bws(eth, 'getAction', ethAction()));
    const [entry] = await mockLog(1);
    check(!entry.query.bridgeIds, 'one call, no bridgeIds', entry.query);
  }],
  ['preset native-bridge-fee-always: first answer stands', async () => {
    await setPreset('native-bridge-fee-always');
    const r = await bws(eth, 'getAction', usdcAction());
    ok(r);
    check(r.body.bridgeIds?.join() === 'm0' && r.body.tx.value !== '0', 'the m0 answer, for the app to refuse', r.body);
    const calls = (await mockLog(3)).filter(e => e.endpoint === 'getAction');
    check(calls.length === 3, 'first call + 2 retries', calls.length);
  }, {retry: true}],
  ['preset deposit-memo', async () => {
    await setPreset('deposit-memo', 'getAction', {params: {memo: '42'}});
    const r = await bws(btc, 'getAction', btcAction());
    ok(r);
    check(r.body.tx.toExtra === '42', 'toExtra passed through', r.body.tx);
  }],
  ...[
    ['mismatch-amount', b => b.amountIn.amount === '10000000000000001'],
    ['mismatch-amountInMax', b => b.amountInMax.amount === '10000000000000001'],
    ['mismatch-decimals', b => b.amountIn.decimals === 19],
    ['mismatch-token', b => b.amountIn.address !== NATIVE],
    ['mismatch-out-token', b => b.amountOut.address !== NATIVE],
    ['mismatch-chainId', b => b.tx.chainId === 2],
    ['mismatch-value', b => b.tx.value === '10000000000000001'],
    ['mismatch-tx-shape', b => b.tx.data === undefined],
  ].map(([preset, test]) => [`preset ${preset} reaches the app`, async () => {
    await setPreset(preset);
    const r = await bws(eth, 'getAction', ethAction());
    ok(r);
    check(test(r.body), `${preset} applied`, r.body);
  }]),

  // --- status / registration ---
  ['status default plan', async () => {
    const a = await newSwap();
    const seen = await walk(eth, a.txId);
    check(seen.join() === 'pending,submitted,pending,success', 'pending -> success', seen);
    const r = await bws(eth, 'getStatus', {txId: a.txId});
    check(/^0x[0-9a-f]{64}$/.test(r.body.dstTxHash), 'dstTxHash on success', r.body);
    const fields = ['txId', 'status', 'srcChainId', 'dstChainId', 'srcTxHash', 'dstTxHash', 'refundTxHash', 'estimatedSecondsRemaining'];
    check(Object.keys(r.body).every(k => fields.includes(k)), 'only the status fields', Object.keys(r.body));
  }],
  ...[
    ['status-not-created', 'not yet created,submitted,pending,success'],
    ['status-completed', 'pending,completed'],
    ['status-refund', 'pending,requires refund,refunded'],
    ['status-failed', 'pending,failed'],
    ['status-expired', 'pending,expired'],
    ['status-stuck', 'pending,pending,pending,pending'],
  ].map(([preset, expected]) => [`preset ${preset}`, async () => {
    const a = await newSwap();
    await setPreset(preset);
    const seen = await walk(eth, a.txId, 4);
    check(seen.join() === expected, expected, seen);
  }]),
  ['preset status-unowned', async () => {
    const a = await newSwap();
    await setPreset('status-unowned');
    clientError(await bws(eth, 'getStatus', {txId: a.txId}), 'Failed to get Moonpay Swap status');
  }],
  ['preset status-no-status', async () => {
    const a = await newSwap();
    await setPreset('status-no-status');
    clientError(await bws(eth, 'getStatus', {txId: a.txId}), 'Moonpay Swap did not return a status');
  }],
  ['status from a wallet of the swap (the recipient)', async () => {
    const a = await newSwap();
    ok(await bws(btc, 'getStatus', {txId: a.txId}));
  }],
  ['status from a wallet outside the swap is refused', async () => {
    const a = await newSwap();
    clientError(await bws(stranger, 'getStatus', {txId: a.txId}), 'Failed to get Moonpay Swap status');
  }],
  ['status of an unknown txId', async () => {
    clientError(await bws(eth, 'getStatus', {txId: 'mock_nope'}), 'Failed to get Moonpay Swap status');
  }],
  ['registerTxs then status by txHash', async () => {
    const a = await newSwap(btc, btcAction);
    const txHash = 'ab'.repeat(32);
    const reg = await bws(btc, 'registerTxs', {txId: a.txId, txHash});
    ok(reg);
    check(reg.body[0]?.success === true, 'registered', reg.body);
    const r = await bws(btc, 'getStatus', {txHash, chainId: BTC});
    ok(r);
    check(r.body.txId === a.txId && r.body.srcTxHash === txHash, 'found by hash', r.body);
  }],
  ['registerTxs from a wallet outside the swap is refused', async () => {
    const a = await newSwap(btc, btcAction);
    clientError(await bws(stranger, 'registerTxs', {txId: a.txId, txHash: 'cd'.repeat(32)}), 'Failed to register Moonpay Swap transaction');
    const [entry] = await mockLog(1);
    check(entry.endpoint === 'getStatus', 'registerTxs never reached the mock', entry.endpoint);
  }],
  ['preset register-reject', async () => {
    const a = await newSwap(btc, btcAction);
    await setPreset('register-reject');
    clientError(await bws(btc, 'registerTxs', {txId: a.txId, txHash: 'ef'.repeat(32)}), 'Failed to register Moonpay Swap transaction');
  }],
  ['preset register-fail-twice', async () => {
    const a = await newSwap(btc, btcAction);
    await setPreset('register-fail-twice');
    const body = {txId: a.txId, txHash: '12'.repeat(32)};
    const msg = 'Failed to register Moonpay Swap transaction';
    clientError(await bws(btc, 'registerTxs', body), msg);
    clientError(await bws(btc, 'registerTxs', body), msg);
    ok(await bws(btc, 'registerTxs', body));
  }],

  // --- timeouts ---
  ['slow-25s: inside the BWS timeout', async () => {
    await setPreset('slow-25s', 'getQuote');
    ok(await bws(eth, 'getQuote', ethQuote()));
  }, {slow: true}],
  ['slow-35s: past the BWS timeout', async () => {
    await setPreset('slow-35s', 'getQuote');
    clientError(await bws(eth, 'getQuote', ethQuote()), 'Failed to get Moonpay Swap quote');
  }, {slow: true}],
];

// Whether this BWS retries a getAction whose route charges the bridge fee in the
// native coin (the bitcore change that added it may not be in the BWS under test).
async function bwsRetriesBridgeFee() {
  await mock('reset', {});
  await setPreset('native-bridge-fee');
  await bws(eth, 'getAction', usdcAction());
  const calls = (await mockLog(5)).filter(e => e.endpoint === 'getAction');
  await mock('reset', {});
  return calls.length > 1;
}

async function main() {
  try {
    await mock('state');
  } catch (err) {
    console.error(`The mock is not running at ${MOCK}: node server.js`);
    process.exit(2);
  }
  try {
    eth = await makeWallet('eth');
    btc = await makeWallet('btc');
    stranger = await makeWallet('eth');
  } catch (err) {
    console.error(`Could not create wallets in BWS at ${BWS}: ${err.message}`);
    console.error('Start it with BWS_CONFIG_PATH=<this folder>/bws.config.js (see README.md)');
    process.exit(2);
  }
  console.log(`wallets: eth ${eth.address}  btc ${btc.address}`);
  const retries = await bwsRetriesBridgeFee();
  if (!retries) {
    console.log('this BWS does not retry native-bridge-fee routes: those cases are skipped');
  }
  console.log('');

  let passed = 0;
  let skipped = 0;
  const failed = [];
  for (const [name, run, opts = {}] of CASES) {
    if (FILTER && !name.includes(FILTER)) {
      continue;
    }
    if (opts.slow && !SLOW) {
      continue;
    }
    if (opts.retry && !retries) {
      skipped++;
      console.log(`  skip  ${name}  (no bridge-fee retry in this BWS)`);
      continue;
    }
    await mock('reset', {});
    const started = Date.now();
    try {
      await run();
      passed++;
      console.log(`  ok    ${name}  (${Date.now() - started}ms)`);
    } catch (err) {
      failed.push(name);
      console.log(`  FAIL  ${name}\n      ${err instanceof Fail ? err.message : err.stack}`);
    }
  }
  await mock('reset', {});
  const notes = [skipped && `${skipped} skipped`, !SLOW && 'slow cases not run: --slow'].filter(Boolean);
  console.log(`\n${passed} passed, ${failed.length} failed${notes.length ? ` (${notes.join('; ')})` : ''}`);
  process.exit(failed.length ? 1 : 0);
}

main();
