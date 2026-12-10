#!/usr/bin/env node
// Controls a running mock. Every command acts on one provider: --provider <id>
// (or MOCK_PROVIDER), the first in providers/ when neither is given. Examples:
//   node cli.js providers
//   node cli.js presets
//   node cli.js set amount-too-low                 (on its default endpoint, until reset)
//   node cli.js set amount-too-low getAction --once
//   node cli.js set paths-with-limits --min 0.01 --max 5
//   node cli.js set http-500 getStatus --times 2
//   node cli.js custom getQuote 418 '{"success":false}'
//   node cli.js delay getQuote 5000
//   node cli.js reset [endpoint] | reset --all     (no --provider: every provider; --all also forgets swaps and the log)
//   node cli.js state | log [n]
//   node cli.js config prices.BTC 100000 | config to.999000346 rXXXX | config stepMs 10000
//   node cli.js swap refunded [txId] | swap advance [txId] | swap restart [txId] | swap clear [txId]
const BASE = process.env.MOCK_URL || `http://127.0.0.1:${process.env.MOCK_PORT || 4010}`;

const [cmd, ...rest] = process.argv.slice(2);

// Splits --name value pairs off the positional arguments
const positional = [];
const opts = {};
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a.startsWith('--')) {
    const name = a.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) {
      opts[name] = true;
    } else {
      opts[name] = next;
      i++;
    }
  } else {
    positional.push(a);
  }
}

const parseValue = v => {
  if (v === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

// The provider named, if one is
const PROVIDER = () => (typeof opts.provider === 'string' ? opts.provider : process.env.MOCK_PROVIDER || undefined);

async function call(route, body) {
  const provider = PROVIDER();
  if (provider) {
    if (body === undefined) {
      route += `${route.includes('?') ? '&' : '?'}provider=${encodeURIComponent(provider)}`;
    } else {
      body = {provider, ...body};
    }
  }
  const res = await fetch(`${BASE}/__mock/${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {'content-type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) {
    console.error(json.error || json);
    process.exit(1);
  }
  return json;
}

const print = v => console.log(JSON.stringify(v, null, 2));

function times() {
  if (opts.once) {
    return 1;
  }
  return opts.times !== undefined ? Number(opts.times) : undefined;
}

async function main() {
  switch (cmd) {
    case 'providers': {
      for (const p of await call('providers')) {
        console.log(`${p.id.padEnd(12)} ${p.title} (${p.upstream})  ${BASE}${p.api}`);
      }
      return;
    }
    case 'presets': {
      const presets = await call('presets');
      for (const [name, p] of Object.entries(presets)) {
        console.log(`${name.padEnd(26)} ${p.desc}\n${''.padEnd(26)} on: ${p.endpoints.join(', ')}`);
      }
      return;
    }
    case 'set': {
      const [preset, endpoint] = positional;
      if (!preset) {
        throw new Error('Usage: set <preset> [endpoint] [--once|--times n] [--delay ms] [--min x] [--max y] [--memo n]');
      }
      const params = {};
      for (const k of ['min', 'max', 'memo']) {
        if (opts[k] !== undefined) {
          params[k] = opts[k];
        }
      }
      print(
        await call('set', {
          preset,
          endpoint,
          times: times(),
          delayMs: opts.delay !== undefined ? Number(opts.delay) : undefined,
          params: Object.keys(params).length ? params : undefined,
        }),
      );
      return;
    }
    case 'custom': {
      // custom <endpoint> <status> [json body]
      const [endpoint, status, body] = positional;
      const parsed = parseValue(body);
      print(
        await call('set', {
          endpoint,
          status: Number(status),
          ...(typeof parsed === 'string' ? {raw: parsed} : {body: parsed}),
          times: times(),
        }),
      );
      return;
    }
    case 'delay': {
      const [endpoint, ms] = positional;
      print(await call('set', {endpoint, delayMs: Number(ms), times: times()}));
      return;
    }
    case 'reset': {
      print(await call('reset', {endpoint: positional[0], all: !!opts.all}));
      return;
    }
    case 'state':
      print(await call('state'));
      return;
    case 'log': {
      const entries = await call(`log?n=${positional[0] || 20}`);
      for (const e of entries) {
        const tag = e.preset ? ` [${e.preset}]` : '';
        const id = e.txId ? ` ${e.txId}` : '';
        console.log(`${e.at.slice(11, 19)} ${e.provider} ${e.method} ${e.endpoint} -> ${e.status} ${e.ms}ms${tag}${id}`);
      }
      return;
    }
    case 'config': {
      const [key, value] = positional;
      print(await call('config', {key, value: value === 'null' ? null : parseValue(value)}));
      return;
    }
    case 'swap': {
      // swap <status|advance|restart|clear> [txId]
      const [action, txId] = positional;
      if (action === 'restart') {
        print(await call('swap', {txId, restart: true, status: null}));
      } else if (action === 'advance') {
        print(await call('swap', {txId, advance: Number(opts.by || 1)}));
      } else if (action === 'clear') {
        print(await call('swap', {txId, status: null}));
      } else if (action) {
        print(await call('swap', {txId, status: action}));
      } else {
        throw new Error('Usage: swap <status|advance|restart|clear> [txId]');
      }
      return;
    }
    default:
      console.log(require('node:fs').readFileSync(__filename, 'utf8').split('\n').slice(1, 17).join('\n').replace(/^\/\/ ?/gm, ''));
  }
}

main().catch(err => {
  console.error(err.cause?.code === 'ECONNREFUSED' ? `No mock running at ${BASE}` : err.message);
  process.exit(1);
});
