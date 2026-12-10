// A stand-in for the bitcore explorer that BWS reads balances from and broadcasts
// through (api-eth.bitcore.io and friends), so the app can run a whole swap
// without holding funds:
// - wallet routes (register, addresses, balance, history) answer here, and every
//   wallet has the balance set in `explorer.balances`
// - /tx/send keeps the transaction and answers with its txid: nothing is broadcast
// - an approve() sent here sets the allowance that /token/.../allowance answers,
//   and that the Moralis approvals stand-in (handleMoralis) lists
// - /gas answers 300000 when the real explorer can't estimate (an empty wallet)
// Everything else (fees, nonces, blocks, token info) goes to the real explorer.
// BWS uses it when started with EXPLORER=mock (bws.config.js).

const EVM = ['ETH', 'MATIC', 'ARB', 'BASE', 'OP'];
const UPSTREAM = {
  ETH: 'https://api-eth.bitcore.io',
  ARB: 'https://api-eth.bitcore.io',
  BASE: 'https://api-eth.bitcore.io',
  OP: 'https://api-eth.bitcore.io',
  MATIC: 'https://api-matic.bitcore.io',
  SOL: 'https://api-sol.bitcore.io',
  XRP: 'https://api-xrp.bitcore.io',
};
// Moralis names chains by hex id (the app's MORALIS_EVM_CHAIN) or by name
const MORALIS_CHAINS = {
  '0x1': 'ETH', eth: 'ETH',
  '0x89': 'MATIC', polygon: 'MATIC', matic: 'MATIC',
  '0xa4b1': 'ARB', arbitrum: 'ARB', arb: 'ARB',
  '0x2105': 'BASE', base: 'BASE',
  '0xa': 'OP', optimism: 'OP', op: 'OP',
};
const upstreamFor = chain => UPSTREAM[chain] || 'https://api.bitcore.io';

// Default balances, in display units. Keys: CHAIN for the coin, CHAIN:tokenAddress
// for a token, CHAIN:* for any other token of that chain
const DEFAULT_BALANCES = {
  ETH: 1,
  MATIC: 1000,
  ARB: 1,
  BASE: 1,
  OP: 1,
  SOL: 10,
  'ETH:*': 1000,
  'MATIC:*': 1000,
  'ARB:*': 1000,
  'BASE:*': 1000,
  'OP:*': 1000,
  'SOL:*': 1000,
};
const COIN_DECIMALS = {ETH: 18, MATIC: 18, ARB: 18, BASE: 18, OP: 18, SOL: 9};

// ---------- keccak-256 (Ethereum txids), no dependencies ----------
const MASK = (1n << 64n) - 1n;
const RC = [
  0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an,
  0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n,
];
const ROTC = [1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44];
const PILN = [10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1];
const rotl = (x, n) => ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK;

function keccakF(st) {
  const bc = new Array(5);
  for (let round = 0; round < 24; round++) {
    for (let i = 0; i < 5; i++) {
      bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    }
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5] ^ rotl(bc[(i + 1) % 5], 1);
      for (let j = 0; j < 25; j += 5) {
        st[j + i] ^= t;
      }
    }
    let t = st[1];
    for (let i = 0; i < 24; i++) {
      const j = PILN[i];
      const tmp = st[j];
      st[j] = rotl(t, ROTC[i]);
      t = tmp;
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) {
        bc[i] = st[j + i];
      }
      for (let i = 0; i < 5; i++) {
        st[j + i] ^= ~bc[(i + 1) % 5] & MASK & bc[(i + 2) % 5];
      }
    }
    st[0] ^= RC[round];
  }
}

function keccak256(bytes) {
  const rate = 136;
  const padded = Buffer.alloc(Math.ceil((bytes.length + 1) / rate) * rate);
  Buffer.from(bytes).copy(padded);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const st = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      st[i] ^= padded.readBigUInt64LE(off + i * 8);
    }
    keccakF(st);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) {
    out.writeBigUInt64LE(st[i], i * 8);
  }
  return out;
}

// ---------- RLP decode, enough to read a signed EVM transaction ----------
function rlpDecode(buf, pos = 0) {
  const b = buf[pos];
  if (b < 0x80) {
    return {item: buf.subarray(pos, pos + 1), end: pos + 1};
  }
  if (b < 0xb8) {
    return {item: buf.subarray(pos + 1, pos + 1 + b - 0x80), end: pos + 1 + b - 0x80};
  }
  if (b < 0xc0) {
    const ll = b - 0xb7;
    const len = buf.readUIntBE(pos + 1, ll);
    return {item: buf.subarray(pos + 1 + ll, pos + 1 + ll + len), end: pos + 1 + ll + len};
  }
  let start;
  let len;
  if (b < 0xf8) {
    start = pos + 1;
    len = b - 0xc0;
  } else {
    const ll = b - 0xf7;
    len = buf.readUIntBE(pos + 1, ll);
    start = pos + 1 + ll;
  }
  const items = [];
  let p = start;
  while (p < start + len) {
    const r = rlpDecode(buf, p);
    items.push(r.item);
    p = r.end;
  }
  return {item: items, end: start + len};
}

const hex = b => '0x' + Buffer.from(b).toString('hex');
const big = b => (b.length ? BigInt(hex(b)) : 0n);

function decodeEvmTx(raw) {
  const buf = Buffer.from(raw.replace(/^0x/, ''), 'hex');
  const typed = buf[0] < 0x7f;
  const fields = rlpDecode(buf, typed ? 1 : 0).item;
  // legacy: nonce, gasPrice, gas, to, value, data; 1559/2930: chainId, nonce, ..., to, value, data
  const [nonce, to, value, data] = typed
    ? buf[0] === 2
      ? [fields[1], fields[5], fields[6], fields[7]]
      : [fields[1], fields[4], fields[5], fields[6]]
    : [fields[0], fields[3], fields[4], fields[5]];
  return {
    txid: hex(keccak256(buf)),
    nonce: Number(big(nonce)),
    to: hex(to).toLowerCase(),
    value: big(value).toString(),
    data: hex(data),
  };
}

// ---------- Solana: the txid is the first signature, in base58 ----------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let n = BigInt(hex(bytes));
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) {
      break;
    }
    s = '1' + s;
  }
  return s;
}
function base58Decode(s) {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) {
      throw new Error('not base58');
    }
    n = n * 58n + BigInt(i);
  }
  let h = n.toString(16);
  if (h.length % 2) {
    h = '0' + h;
  }
  const lead = s.match(/^1*/)[0].length;
  return Buffer.concat([Buffer.alloc(lead), n ? Buffer.from(h, 'hex') : Buffer.alloc(0)]);
}

function decodeSolTx(raw) {
  // BWS sends the serialized transaction in base64 or base58: try both
  const tries = [() => Buffer.from(raw, 'base64'), () => base58Decode(raw)];
  for (const t of tries) {
    try {
      const buf = t();
      const nsig = buf[0];
      if (nsig >= 1 && nsig < 0x80 && buf.length > 1 + 64 * nsig) {
        return {txid: base58(buf.subarray(1, 65))};
      }
    } catch {}
  }
  throw new Error('Could not read the Solana transaction');
}

// ---------- the explorer ----------
class Explorer {
  constructor(config) {
    this.config = config;
    config.explorer = config.explorer || {};
    config.explorer.balances = {...DEFAULT_BALANCES, ...(config.explorer.balances || {})};
    this.reset();
  }

  reset() {
    this.sent = []; // every transaction sent here
    this.allowances = new Map(); // `${chain}:${token}:${spender}` -> amount
    this.wallets = new Map(); // pubKey -> Set of addresses
    this.decimals = new Map(); // `${chain}:${token}` -> decimals
  }

  async upstream(req, chain, path, search, body) {
    const url = upstreamFor(chain) + path + search;
    const headers = {'content-type': 'application/json'};
    if (req.headers['x-signature']) {
      headers['x-signature'] = req.headers['x-signature'];
    }
    const r = await fetch(url, {
      method: req.method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return {status: r.status, raw: await r.text(), headers: {'content-type': r.headers.get('content-type') || 'application/json'}};
  }

  async tokenDecimals(req, chain, token) {
    const key = `${chain}:${token}`;
    if (!this.decimals.has(key)) {
      let d = 18;
      try {
        const r = await this.upstream({method: 'GET', headers: {}}, chain, `/api/${chain}/mainnet/token/${token}`, '');
        d = Number(JSON.parse(r.raw).decimals ?? 18);
      } catch {}
      this.decimals.set(key, d);
    }
    return this.decimals.get(key);
  }

  async balanceFor(req, chain, token) {
    const b = this.config.explorer.balances;
    const amount = token ? b[`${chain}:${token}`] ?? b[`${chain}:${token.toLowerCase()}`] ?? b[`${chain}:*`] : b[chain];
    if (amount === undefined) {
      return 0;
    }
    const decimals = token ? await this.tokenDecimals(req, chain, token) : COIN_DECIMALS[chain] ?? 8;
    const [whole, frac = ''] = String(amount).split('.');
    const units = BigInt(whole + frac.padEnd(decimals, '0').slice(0, decimals));
    // bitcore answers numbers: precise enough for a display balance
    return Number(units);
  }

  // Answers the request, or returns false to let the caller send a 404
  async handle(req, res, url, readBody, send) {
    const m = url.pathname.match(/^\/explorer(\/api\/([A-Z]+)\/([a-z0-9]+)(\/.*)?)$/);
    if (!m) {
      return false;
    }
    const [, path, chain, , rest = ''] = m;
    const body = await readBody(req);
    const q = url.searchParams;
    let w;

    if (req.method === 'POST' && rest === '/wallet') {
      return send(res, {body: {ok: true}});
    }
    if ((w = rest.match(/^\/wallet\/([^/]+)$/)) && req.method === 'POST') {
      // addresses arrive as JSON or as newline-separated JSON
      const list = Array.isArray(body)
        ? body
        : String(body || '')
            .split('\n')
            .filter(Boolean)
            .flatMap(l => {
              try {
                return JSON.parse(l);
              } catch {
                return [];
              }
            });
      const addrs = this.wallets.get(w[1]) || new Set();
      list.forEach(a => a.address && addrs.add(a.address));
      this.wallets.set(w[1], addrs);
      return send(res, {body: {ok: true}});
    }
    if ((w = rest.match(/^\/wallet\/([^/]+)\/balance$/))) {
      const amount = await this.balanceFor(req, chain, q.get('tokenAddress'));
      return send(res, {body: {confirmed: amount, unconfirmed: 0, balance: amount}});
    }
    if (rest.match(/^\/wallet\/[^/]+\/transactions$/)) {
      res.writeHead(200, {'content-type': 'application/json'});
      return res.end('');
    }
    if ((w = rest.match(/^\/wallet\/([^/]+)\/check$/))) {
      // The same sum BWS keeps (storage.walletCheck), over the addresses sent here
      const addrs = [...(this.wallets.get(w[1]) || [])];
      const MAX = Number.MAX_SAFE_INTEGER;
      const sum = addrs.reduce((tot, a) => (tot + Buffer.from(a).reduce((t, c) => (t + c) % MAX)) % MAX, 0);
      return send(res, {body: {lastAddress: addrs[addrs.length - 1], sum}});
    }
    if (rest.match(/^\/wallet\/[^/]+\/utxos$/)) {
      // UTXO chains stay on the real explorer: this only answers if one is pointed here
      return send(res, {body: []});
    }
    if (rest === '/tx/send' && req.method === 'POST') {
      const rawTx = body?.rawTx;
      const raws = Array.isArray(rawTx) ? rawTx : [rawTx];
      const txids = raws.map(r => this.keep(chain, r));
      console.log(`explorer ${chain} send -> ${txids.join(', ')} (not broadcast)`);
      return send(res, {body: {txid: Array.isArray(rawTx) ? txids : txids[0]}});
    }
    if ((w = rest.match(/^\/tx\/([^/]+)$/)) && req.method === 'GET') {
      const kept = this.sent.find(s => s.txid === w[1]);
      if (kept) {
        return send(res, {
          body: {txid: kept.txid, chain, network: 'mainnet', blockHeight: -1, value: Number(kept.value || 0), fee: 0},
        });
      }
    }
    if ((w = rest.match(/^\/token\/([^/]+)\/allowance\/([^/]+)\/for\/([^/]+)$/))) {
      const key = `${chain}:${w[1].toLowerCase()}:${w[3].toLowerCase()}`;
      if (this.allowances.has(key)) {
        return send(res, {raw: JSON.stringify(this.allowances.get(key)), headers: {}});
      }
    }
    if (rest === '/gas' && req.method === 'POST') {
      const r = await this.upstream(req, chain, path, url.search, body);
      if (r.status < 300) {
        return send(res, r);
      }
      return send(res, {body: 300000});
    }
    const r = await this.upstream(req, chain, path, url.search, body);
    return send(res, r);
  }

  // BWS sends Moralis requests here when started with EXPLORER=mock (bws.config.js).
  // Only the wallet approvals route is answered: the app checks a swap's allowance
  // with it. Anything else answers 503, as a BWS without Moralis credentials would fail
  handleMoralis(req, res, url, send) {
    const w = url.pathname.match(/^\/moralis\/api\/v2\.2\/wallets\/([^/]+)\/approvals$/);
    if (!w) {
      return send(res, {status: 503, body: {message: `Moralis is not mocked: ${url.pathname}`}});
    }
    const chain = MORALIS_CHAINS[(url.searchParams.get('chain') || '').toLowerCase()];
    const result = [];
    for (const [key, value] of this.allowances) {
      const [c, token, spender] = key.split(':');
      if ((!chain || c === chain) && value !== '0') {
        result.push({
          chain: c.toLowerCase(),
          value,
          token: {address: token},
          spender: {address: spender},
          owner: {address: w[1].toLowerCase()},
        });
      }
    }
    return send(res, {body: {cursor: null, page: 0, page_size: 100, result}});
  }

  keep(chain, rawTx) {
    if (EVM.includes(chain)) {
      const tx = decodeEvmTx(rawTx);
      // approve(spender, amount)
      if (tx.data.startsWith('0x095ea7b3') && tx.data.length >= 138) {
        const spender = '0x' + tx.data.slice(34, 74);
        const amount = BigInt('0x' + tx.data.slice(74, 138)).toString();
        this.allowances.set(`${chain}:${tx.to}:${spender.toLowerCase()}`, amount);
      }
      this.sent.push({chain, ...tx, at: new Date().toISOString()});
      return tx.txid;
    }
    if (chain === 'SOL') {
      const tx = decodeSolTx(rawTx);
      this.sent.push({chain, ...tx, at: new Date().toISOString()});
      return tx.txid;
    }
    throw new Error(`The mock explorer can't send ${chain} transactions`);
  }
}

module.exports = {Explorer, keccak256, decodeEvmTx, decodeSolTx, base58};
