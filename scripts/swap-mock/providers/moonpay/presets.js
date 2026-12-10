// Scenarios the mock can play. Each preset either answers on its own
// (respond), or changes the answer the mock built from the request (mutate).
// `endpoints` are the swaps.xyz endpoints it makes sense on; the first is the
// default when `cli.js set <preset>` names no endpoint.
const {NATIVE, randomHex} = require('./handlers');

const ALL = [
  'getChainList',
  'getTokenList',
  'getPaths',
  'getQuote',
  'getAction',
  'getStatus',
  'registerTxs',
];

const envelope = (code, extra = {}, statusCode = 400) => ({
  success: false,
  error: {
    code,
    name: `${code}Error`,
    message: `Mock ${code}`,
    statusCode,
    ...extra,
    timestamp: new Date().toISOString(),
  },
});

// The limit in whole units of the source token, as swaps.xyz sends it
const unitsOf = (ctx, factor) => {
  const token = ctx.handlers.token(ctx.query.srcChainId, ctx.query.srcToken);
  return Number(ctx.query.amount || 0) * factor / 10 ** token.decimals;
};

const limitError = (code, key, factor, status) => ctx => ({
  status,
  body: envelope(code, {
    details: {
      srcToken: ctx.query.srcToken,
      dstToken: ctx.query.dstToken,
      srcChainId: Number(ctx.query.srcChainId),
      dstChainId: Number(ctx.query.dstChainId),
      [key]: ctx.params[key === 'minAmount' ? 'min' : 'max'] !== undefined
        ? Number(ctx.params[key === 'minAmount' ? 'min' : 'max'])
        : unitsOf(ctx, factor),
    },
  }),
});

const businessError = (code, status = 400) => () => ({status, body: envelope(code)});

const OTHER_ADDRESS = '0x1111111111111111111111111111111111111111';
const isEvmTx = tx => !!tx?.data;
const isNativeSource = q => String(q.srcToken || NATIVE).toLowerCase() === NATIVE;

const PRESETS = {
  // --- catalogue ---
  'tokenlist-fail': {
    endpoints: ['getTokenList'],
    desc: 'HTTP 500: the app hides the MoonPay offer',
    respond: () => ({status: 500, body: envelope('INTERNAL_ERROR', {}, 500)}),
  },
  'chainlist-fail': {
    endpoints: ['getChainList'],
    desc: 'HTTP 500 on the chain list',
    respond: () => ({status: 500, body: envelope('INTERNAL_ERROR', {}, 500)}),
  },
  'paths-empty': {
    endpoints: ['getPaths'],
    desc: 'No paths: moonpayGetLimits rejects',
    mutate: body => ({...body, paths: []}),
  },
  'paths-with-limits': {
    endpoints: ['getPaths'],
    desc: 'srcToken min/max (--min, --max, in whole units; default 0.001 / 10)',
    mutate: (body, ctx) => ({
      ...body,
      srcToken: {
        ...body.srcToken,
        minAmount: String(ctx.params.min ?? '0.001'),
        maxAmount: String(ctx.params.max ?? '10'),
      },
    }),
  },

  // --- quote / action business errors (BWS passes these through) ---
  'amount-too-low': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'AMOUNT_TOO_LOW, HTTP 400, minAmount = 2x the request (or --min)',
    respond: limitError('AMOUNT_TOO_LOW', 'minAmount', 2, 400),
  },
  'amount-too-low-200': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'AMOUNT_TOO_LOW envelope on HTTP 200 (swaps.xyz does this too)',
    respond: limitError('AMOUNT_TOO_LOW', 'minAmount', 2, 200),
  },
  'amount-too-high': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'AMOUNT_TOO_HIGH, HTTP 400, maxAmount = half the request (or --max)',
    respond: limitError('AMOUNT_TOO_HIGH', 'maxAmount', 0.5, 400),
  },
  'amount-too-high-200': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'AMOUNT_TOO_HIGH envelope on HTTP 200',
    respond: limitError('AMOUNT_TOO_HIGH', 'maxAmount', 0.5, 200),
  },
  'no-route': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'NO_AVAILABLE_ROUTE',
    respond: businessError('NO_AVAILABLE_ROUTE'),
  },
  'insufficient-liquidity': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'INSUFFICIENT_LIQUIDITY',
    respond: businessError('INSUFFICIENT_LIQUIDITY'),
  },
  'unsupported-pair': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'UNSUPPORTED_NETWORK_TOKEN_PAIR',
    respond: businessError('UNSUPPORTED_NETWORK_TOKEN_PAIR'),
  },
  'unknown-code': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'INVALID_PARAMETER: not a business error, BWS answers its generic message',
    respond: businessError('INVALID_PARAMETER'),
  },

  // --- transport failures, any endpoint ---
  'http-500': {
    endpoints: ALL,
    desc: 'HTTP 500 with an error envelope',
    respond: () => ({status: 500, body: envelope('INTERNAL_ERROR', {}, 500)}),
  },
  'html-body': {
    endpoints: ALL,
    desc: 'HTTP 200 with an HTML page',
    respond: () => ({
      status: 200,
      raw: '<html><body>Bad gateway</body></html>',
      headers: {'content-type': 'text/html'},
    }),
  },
  'empty-body': {
    endpoints: ALL,
    desc: 'HTTP 200 with no body',
    respond: () => ({status: 200, raw: ''}),
  },
  'redirect-302': {
    endpoints: ALL,
    desc: 'HTTP 302 to another host: BWS must not follow it',
    respond: () => ({
      status: 302,
      raw: '',
      headers: {location: 'http://example.invalid/api'},
    }),
  },
  'slow-25s': {
    endpoints: ['getQuote', 'getAction', 'getPaths', 'getStatus'],
    desc: 'Answers after 25s: past the app 20s timeout, inside BWS 30s',
    delayMs: 25000,
  },
  'slow-35s': {
    endpoints: ['getQuote', 'getAction', 'getPaths', 'getStatus'],
    desc: 'Answers after 35s: past the BWS 30s timeout',
    delayMs: 35000,
  },

  // --- quote content ---
  'quote-missing-amountOut': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'No amountOut: "Necessary data not included"',
    mutate: body => {
      const {amountOut, ...rest} = body;
      return rest;
    },
  },
  'fee-other-token': {
    endpoints: ['getQuote', 'getAction'],
    desc: 'applicationFee charged in the destination token: the app hides the fee',
    mutate: body => ({
      ...body,
      applicationFee: {...body.amountOut, amount: '1000'},
    }),
  },

  // --- action content ---
  'action-no-txid': {
    endpoints: ['getAction'],
    desc: 'No txId: "Necessary data not included"',
    mutate: body => {
      const {txId, ...rest} = body;
      return rest;
    },
  },
  'needs-approval': {
    endpoints: ['getAction', 'getQuote'],
    desc: 'requiresTokenApproval: an ERC-20 source asks for approval (cancel it)',
    mutate: body => ({...body, requiresTokenApproval: true}),
  },
  'native-bridge-fee': {
    endpoints: ['getAction'],
    desc: 'Token source: first answer wants native value (m0); the BWS retry with bridgeIds gets a clean one',
    mutate: (body, ctx) => {
      if (isNativeSource(ctx.query) || !isEvmTx(body.tx)) {
        return body;
      }
      if (ctx.query.bridgeIds) {
        return {...body, bridgeIds: ['relay']};
      }
      return {...body, tx: {...body.tx, value: '100000000000000'}, bridgeIds: ['m0']};
    },
  },
  'native-bridge-fee-always': {
    endpoints: ['getAction'],
    desc: 'Token source: every route wants native value; the app refuses with mismatch "value"',
    mutate: (body, ctx) => {
      if (isNativeSource(ctx.query) || !isEvmTx(body.tx)) {
        return body;
      }
      const allowed = ctx.query.bridgeIds ? ctx.query.bridgeIds.split(',') : ['m0'];
      return {...body, tx: {...body.tx, value: '100000000000000'}, bridgeIds: [allowed[0]]};
    },
  },
  'deposit-memo': {
    endpoints: ['getAction'],
    desc: 'Deposit tx with a numeric toExtra (XRP destination tag)',
    mutate: (body, ctx) => ({
      ...body,
      tx: {...body.tx, toExtra: String(ctx.params.memo ?? '123456789')},
    }),
  },
  'deposit-memo-bad': {
    endpoints: ['getAction'],
    desc: 'Deposit tx with a memo the app cannot carry',
    mutate: body => ({...body, tx: {...body.tx, toExtra: 'not-a-number'}}),
  },
  'mismatch-amount': {
    endpoints: ['getAction'],
    desc: 'amountIn differs from the request by 1',
    mutate: body => ({
      ...body,
      amountIn: {...body.amountIn, amount: (BigInt(body.amountIn.amount) + 1n).toString()},
    }),
  },
  'mismatch-amountInMax': {
    endpoints: ['getAction'],
    desc: 'amountInMax differs from the request by 1',
    mutate: body => ({
      ...body,
      amountInMax: {...body.amountInMax, amount: (BigInt(body.amountInMax.amount) + 1n).toString()},
    }),
  },
  'mismatch-decimals': {
    endpoints: ['getAction'],
    desc: 'amountIn decimals off by one',
    mutate: body => ({...body, amountIn: {...body.amountIn, decimals: body.amountIn.decimals + 1}}),
  },
  'mismatch-token': {
    endpoints: ['getAction'],
    desc: 'amountIn is another token',
    mutate: body => ({...body, amountIn: {...body.amountIn, address: OTHER_ADDRESS}}),
  },
  'mismatch-out-token': {
    endpoints: ['getAction'],
    desc: 'amountOut is another token',
    mutate: body => ({...body, amountOut: {...body.amountOut, address: OTHER_ADDRESS}}),
  },
  'mismatch-chainId': {
    endpoints: ['getAction'],
    desc: 'tx.chainId is another chain',
    mutate: body => ({...body, tx: {...body.tx, chainId: Number(body.tx.chainId) + 1}}),
  },
  'mismatch-value': {
    endpoints: ['getAction'],
    desc: 'tx.value wrong (native/deposit +1, ERC-20 non-zero)',
    mutate: body => ({
      ...body,
      tx: {...body.tx, value: (BigInt(body.tx.value || '0') + 1n).toString()},
    }),
  },
  'mismatch-tx-shape': {
    endpoints: ['getAction'],
    desc: 'EVM tx without data, or deposit tx with data',
    mutate: body => {
      if (isEvmTx(body.tx)) {
        const {data, ...tx} = body.tx;
        return {...body, tx};
      }
      return {...body, tx: {...body.tx, data: '0xdeadbeef'}};
    },
  },

  // --- registration ---
  'register-reject': {
    endpoints: ['registerTxs'],
    desc: 'HTTP 200 with success: false for the transaction',
    respond: ctx => ({
      status: 200,
      body: (Array.isArray(ctx.body) ? ctx.body : []).map(({txId, txHash}) => ({
        txId,
        txHash,
        success: false,
        error: 'Mock rejection',
      })),
    }),
  },
  'register-fail-twice': {
    endpoints: ['registerTxs'],
    desc: 'HTTP 500 twice, then the normal answer (the app retries)',
    respond: ctx => {
      ctx.counter.n = (ctx.counter.n || 0) + 1;
      return ctx.counter.n <= 2
        ? {status: 500, body: envelope('INTERNAL_ERROR', {}, 500)}
        : null;
    },
  },

  // --- status ---
  'status-success': {
    endpoints: ['getStatus'],
    desc: 'pending -> submitted -> pending -> success (the default)',
    plan: ['pending', 'submitted', 'pending', 'success'],
  },
  'status-not-created': {
    endpoints: ['getStatus'],
    desc: 'not yet created -> submitted -> pending -> success',
    plan: ['not yet created', 'submitted', 'pending', 'success'],
  },
  'status-completed': {
    endpoints: ['getStatus'],
    desc: 'pending -> completed',
    plan: ['pending', 'completed'],
  },
  'status-refund': {
    endpoints: ['getStatus'],
    desc: 'pending -> requires refund -> refunded',
    plan: ['pending', 'requires refund', 'refunded'],
  },
  'status-failed': {
    endpoints: ['getStatus'],
    desc: 'pending -> failed',
    plan: ['pending', 'failed'],
  },
  'status-expired': {
    endpoints: ['getStatus'],
    desc: 'pending -> expired',
    plan: ['pending', 'expired'],
  },
  'status-stuck': {
    endpoints: ['getStatus'],
    desc: 'pending forever',
    plan: ['pending'],
  },
  'status-unowned': {
    endpoints: ['getStatus'],
    desc: 'Addresses of another wallet: BWS refuses the status',
    mutate: body => {
      const other = `0x${randomHex(20)}`;
      return {
        ...body,
        sender: other,
        actionRequest: {...body.actionRequest, sender: other, recipient: other, refundTo: other},
      };
    },
  },
  'status-no-status': {
    endpoints: ['getStatus'],
    desc: 'No status field: BWS answers "did not return a status"',
    mutate: body => {
      const {status, ...rest} = body;
      return rest;
    },
  },
};

module.exports = {PRESETS, ENDPOINTS: ALL};
