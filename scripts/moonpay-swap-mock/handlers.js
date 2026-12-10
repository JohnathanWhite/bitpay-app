// Builds swaps.xyz responses from the request, so amounts, tokens and decimals
// always match what the app asked for. The catalogue (chains, tokens) comes from
// fixtures recorded against the live API with record.js.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const NATIVE = '0x0000000000000000000000000000000000000000';

// The chains the app offers MoonPay swaps on (moonpaySwapChainIds in the app)
const APP_CHAIN_IDS = {
  btc: 999000313,
  bch: 10000,
  ltc: 999000323,
  doge: 2000,
  xrp: 999000346,
  eth: 1,
  matic: 137,
  arb: 42161,
  base: 8453,
  op: 10,
  sol: 1399811149,
};

const CHAIN_KEYS = {
  999000313: 'bitcoin',
  10000: 'bitcoin-cash',
  999000323: 'litecoin',
  2000: 'dogecoin',
  999000346: 'xrp',
  1399811149: 'solana',
};

// Rough USD prices, only used to make quotes look plausible. Override with
// `cli.js config price.BTC=100000`
const DEFAULT_PRICES = {
  BTC: 90000,
  WBTC: 90000,
  CBBTC: 90000,
  BCH: 450,
  LTC: 90,
  DOGE: 0.3,
  XRP: 2,
  ETH: 3000,
  WETH: 3000,
  POL: 0.4,
  MATIC: 0.4,
  SOL: 150,
  USDC: 1,
  USDT: 1,
  DAI: 1,
  PYUSD: 1,
  EURC: 1.05,
  LINK: 20,
  UNI: 10,
  AAVE: 250,
  SHIB: 0.00002,
};

function loadFixtures(dir) {
  const read = name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  const chainList = read('chainList.json');
  const tokenList = read('tokenList.json');
  return {chainList, tokenList};
}

const randomHex = bytes => crypto.randomBytes(bytes).toString('hex');

class Handlers {
  constructor({fixturesDir, config}) {
    this.fixtures = loadFixtures(fixturesDir);
    this.config = config;
    // txId -> swap, and `${chainId}:${txHash}` -> txId
    this.swaps = new Map();
    this.hashes = new Map();
  }

  reset() {
    this.swaps.clear();
    this.hashes.clear();
  }

  chain(chainId) {
    return this.fixtures.chainList.find(c => c.chainId === Number(chainId));
  }

  vmId(chainId) {
    return this.chain(chainId)?.vmId || 'evm';
  }

  token(chainId, address) {
    const id = Number(chainId);
    const addr = String(address || NATIVE).toLowerCase();
    const tokens = this.fixtures.tokenList[String(id)]?.tokens || [];
    const found = tokens.find(t => t.address.toLowerCase() === addr);
    if (found) {
      return found;
    }
    // Unknown tokens still get an answer, with 18 decimals and no price
    return {
      chainId: id,
      address: address || NATIVE,
      name: addr === NATIVE ? 'Native' : 'Mock Token',
      symbol: addr === NATIVE ? 'NATIVE' : 'MOCK',
      decimals: 18,
      isNative: addr === NATIVE,
      logo: null,
    };
  }

  price(token) {
    const prices = {...DEFAULT_PRICES, ...(this.config.prices || {})};
    return prices[String(token.symbol).toUpperCase()] ?? 1;
  }

  payment(token, amount) {
    const amt = BigInt(amount);
    const usdAmount =
      (Number(amt) / 10 ** token.decimals) * this.price(token);
    return {
      amount: amt.toString(),
      address: token.address,
      chainId: token.chainId,
      isNative: !!token.isNative,
      name: token.name,
      symbol: token.symbol,
      decimals: token.decimals,
      usdAmount,
    };
  }

  // Converts base units of one token into base units of another at the mock prices
  convert(amount, from, to) {
    const pFrom = BigInt(Math.round(this.price(from) * 1e12));
    const pTo = BigInt(Math.round(this.price(to) * 1e12)) || 1n;
    return (
      (BigInt(amount) * pFrom * 10n ** BigInt(to.decimals)) /
      (pTo * 10n ** BigInt(from.decimals))
    );
  }

  isDeposit(q) {
    return this.vmId(q.srcChainId) !== 'evm' || q.returnDepositAddress === 'true';
  }

  appFeeBps(q) {
    // BWS forwards appFees from its config. Honour it so a fee change is visible
    if (q.appFees) {
      try {
        const fees = JSON.parse(q.appFees);
        return fees.reduce((sum, f) => sum + Number(f.bps || 0), 0);
      } catch {
        // fall through to the default
      }
    }
    return this.config.appFeeBps ?? 100;
  }

  getChainList() {
    return {body: this.fixtures.chainList};
  }

  getTokenList(q) {
    if (q.chainId) {
      const entry = this.fixtures.tokenList[String(q.chainId)];
      return {body: entry ? {[String(q.chainId)]: entry} : {}};
    }
    return {body: this.fixtures.tokenList};
  }

  getPaths(q) {
    const src = this.token(q.srcChainId, q.srcToken);
    const limits = this.config.limits?.[String(q.srcChainId)] || {};
    const srcToken = {
      ...src,
      minAmount: limits.min ?? null,
      maxAmount: limits.max ?? null,
    };
    const dstChains = q.dstChainId
      ? [Number(q.dstChainId)]
      : Object.values(APP_CHAIN_IDS);
    const paths = dstChains.map(chainId => ({
      chainId,
      tokens: q.dstToken
        ? [this.token(chainId, q.dstToken)]
        : this.fixtures.tokenList[String(chainId)]?.tokens || [],
      supportsExactAmountIn: true,
      supportsExactAmountOut: this.vmId(q.srcChainId) === 'evm',
    }));
    return {body: {srcChainId: Number(q.srcChainId), srcToken, paths}};
  }

  getQuote(q) {
    const src = this.token(q.srcChainId, q.srcToken);
    const dst = this.token(q.dstChainId, q.dstToken);
    const bps = BigInt(this.appFeeBps(q));
    const slippage = BigInt(q.slippage ?? 100);
    const amount = BigInt(q.amount);

    let amountIn;
    let amountOut;
    let fee;
    if (q.swapDirection === 'exact-amount-out') {
      amountOut = amount;
      const net = this.convert(amount, dst, src);
      amountIn = (net * 10000n) / (10000n - bps);
      fee = amountIn - net;
    } else {
      amountIn = amount;
      fee = (amount * bps) / 10000n;
      amountOut = this.convert(amount - fee, src, dst);
    }
    const amountOutMin = (amountOut * (10000n - slippage)) / 10000n;
    const inUnits = Number(amountIn) / 10 ** src.decimals;
    const outUnits = Number(amountOut) / 10 ** dst.decimals;

    return {
      body: {
        amountIn: this.payment(src, amountIn),
        amountInMax: this.payment(src, amountIn),
        amountOutMin: this.payment(dst, amountOutMin),
        amountOut: this.payment(dst, amountOut),
        protocolFee: this.payment(src, 0),
        applicationFee: this.payment(src, fee),
        bridgeFee: this.payment(src, 0),
        exchangeRate: inUnits ? outUnits / inUnits : 0,
        estimatedTxTime: this.isDeposit(q) ? 600 : 30,
        estimatedPriceImpact: 0.001,
        vmId: this.vmId(q.srcChainId),
        requiresTokenApproval: false,
        requiresRegisterTransaction: this.isDeposit(q),
      },
    };
  }

  // The default transaction moves the funds back to the sender, so signing it
  // costs only the network fee. config.to[chainId] sends it somewhere else
  // (XRP needs that: the ledger refuses a payment to yourself)
  buildTx(q, amountIn) {
    const chainId = Number(q.srcChainId);
    const to = this.config.to?.[String(chainId)] || q.sender;
    if (this.isDeposit(q)) {
      return {
        to,
        value: amountIn.toString(),
        toExtra: null,
        chainId,
        chainKey: CHAIN_KEYS[chainId] || this.chain(chainId)?.name || '',
      };
    }
    const src = this.token(q.srcChainId, q.srcToken);
    if (src.isNative || String(q.srcToken).toLowerCase() === NATIVE) {
      return {to, data: '0x', value: amountIn.toString(), chainId};
    }
    // ERC-20 transfer(to, amount)
    const data =
      '0xa9059cbb' +
      to.toLowerCase().replace(/^0x/, '').padStart(64, '0') +
      amountIn.toString(16).padStart(64, '0');
    return {to: q.srcToken, data, value: '0', chainId};
  }

  getAction(q) {
    const {body: quote} = this.getQuote(q);
    const txId = `mock_${randomHex(16)}`;
    const tx = this.buildTx(q, BigInt(quote.amountIn.amount));
    this.swaps.set(txId, {
      txId,
      createdAt: Date.now(),
      calls: 0,
      forced: undefined,
      srcTxHash: null,
      dstTxHash: null,
      refundTxHash: null,
      request: {
        sender: q.sender,
        recipient: q.recipient || q.sender,
        refundTo: q.refundTo || q.sender,
        srcChainId: Number(q.srcChainId),
        dstChainId: Number(q.dstChainId),
        srcToken: q.srcToken,
        dstToken: q.dstToken,
        amount: q.amount,
      },
      usd: quote.amountIn.usdAmount,
    });
    return {body: {...quote, tx, txId, bridgeIds: ['relay']}};
  }

  findSwap(q) {
    if (q.txId) {
      return this.swaps.get(q.txId);
    }
    if (q.txHash) {
      const txId =
        this.hashes.get(`${q.chainId}:${q.txHash}`) ||
        this.hashes.get(`*:${q.txHash}`);
      return txId ? this.swaps.get(txId) : undefined;
    }
    return undefined;
  }

  // plan is the list of statuses a swap goes through, one per getStatus call
  // (or one per config.stepMs if that is set). The last one sticks
  currentStatus(swap, plan) {
    if (swap.forced) {
      return swap.forced;
    }
    const steps = plan || ['pending', 'submitted', 'pending', 'success'];
    const step = this.config.stepMs
      ? Math.floor((Date.now() - swap.createdAt) / this.config.stepMs)
      : swap.calls;
    return steps[Math.min(step, steps.length - 1)];
  }

  getStatus(q, {plan} = {}) {
    const swap = this.findSwap(q);
    if (!swap) {
      return {
        status: 404,
        body: {
          success: false,
          error: {code: 'NOT_FOUND', message: 'Transaction not found', statusCode: 404},
        },
      };
    }
    const status = this.currentStatus(swap, plan);
    swap.calls++;
    const done = ['success', 'completed'].includes(status);
    if (done && !swap.dstTxHash) {
      swap.dstTxHash = `0x${randomHex(32)}`;
    }
    if (status === 'refunded' && !swap.refundTxHash) {
      swap.refundTxHash = `0x${randomHex(32)}`;
    }
    const r = swap.request;
    return {
      body: {
        txId: swap.txId,
        status,
        sender: r.sender,
        srcChainId: r.srcChainId,
        dstChainId: r.dstChainId,
        srcTxHash: swap.srcTxHash,
        dstTxHash: done ? swap.dstTxHash : null,
        refundTxHash: status === 'refunded' ? swap.refundTxHash : null,
        estimatedSecondsRemaining: done || status === 'refunded' ? 0 : 120,
        usdValue: swap.usd,
        actionRequest: {
          sender: r.sender,
          recipient: r.recipient,
          refundTo: r.refundTo,
          srcChainId: r.srcChainId,
          dstChainId: r.dstChainId,
          srcToken: r.srcToken,
          dstToken: r.dstToken,
          amount: r.amount,
        },
      },
    };
  }

  registerTxs(_q, body) {
    const items = Array.isArray(body) ? body : [];
    return {
      body: items.map(({txId, txHash}) => {
        const swap = this.swaps.get(txId);
        if (!swap) {
          return {txId, txHash, success: false, error: 'Transaction not found'};
        }
        swap.srcTxHash = txHash;
        this.hashes.set(`${swap.request.srcChainId}:${txHash}`, txId);
        this.hashes.set(`*:${txHash}`, txId);
        // BWS reads the status to check ownership just before it registers;
        // don't let that read move the swap along
        swap.calls = Math.max(0, swap.calls - 1);
        return {txId, txHash, success: true};
      }),
    };
  }
}

module.exports = {Handlers, NATIVE, APP_CHAIN_IDS, randomHex};
