// The MoonPay swap smoke cases: the moonpaySwap routes of a local BWS in front
// of the mock. Run by ../../smoke.js, which resets the mock before each case.
const {mockFor, makeWallet, post, check, ok, clientError} = require('../../smoke-kit');

const {mock, setPreset, mockLog} = mockFor('moonpay');

const NATIVE = '0x0000000000000000000000000000000000000000';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const ETH = 1;
const BTC = 999000313;
const SOL = 1399811149;

// A moonpaySwap route, as a production build of the app calls it
const bws = (wallet, route, body) => post(wallet, `/v1/service/moonpaySwap/${route}`, {env: 'production', ...body});

// A swaps.xyz business error, as BWS hands it on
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
  }, {needs: 'retry'}],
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
  }, {needs: 'retry'}],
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

// Makes the wallets the cases use. `missing` names what this BWS lacks: cases
// that need it are skipped, with the reason
async function prepare() {
  eth = await makeWallet('eth');
  btc = await makeWallet('btc');
  stranger = await makeWallet('eth');
  const retries = await bwsRetriesBridgeFee();
  return {
    note: `wallets: eth ${eth.address}  btc ${btc.address}`,
    missing: retries ? {} : {retry: 'no bridge-fee retry in this BWS'},
  };
}

module.exports = {prepare, cases: CASES};
