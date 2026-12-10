#!/usr/bin/env node
// A local stand-in for the swaps.xyz API (the service behind MoonPay swaps).
// Point a local BWS at it (bws.config.js) and drive the app's swap flow without
// moving real funds: every transaction it builds sends the funds back to the
// sender. Control it at runtime with cli.js or http://127.0.0.1:4010/__mock.
const http = require('node:http');
const path = require('node:path');
const {Handlers} = require('./handlers');
const {PRESETS, ENDPOINTS} = require('./presets');
const {Explorer} = require('./explorer');

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const flags = name =>
  args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));

const PORT = Number(flag('port', process.env.MOCK_PORT || 4010));
const HOST = flag('host', '127.0.0.1');
const LOG_SIZE = 100;

const config = {
  appFeeBps: Number(flag('app-fee-bps', 100)),
  stepMs: flag('step-ms') ? Number(flag('step-ms')) : undefined,
  // --to <chainId>=<address>: where a swap's funds go instead of back to the sender
  to: Object.fromEntries(flags('to').map(s => s.split('='))),
  prices: {},
  limits: {},
};

const handlers = new Handlers({
  fixturesDir: path.join(__dirname, 'fixtures'),
  config,
});

// The bitcore explorer stand-in, for a BWS started with EXPLORER=mock
const explorer = new Explorer(config);

// endpoint -> {preset, params, custom: {status, body, raw}, delayMs, times}
let overrides = {};
let counters = {};
let log = [];

const sleep = ms => new Promise(r => setTimeout(r, ms));

const send = (res, {status = 200, body, raw, headers = {}}) => {
  const isRaw = raw !== undefined;
  const payload = isRaw ? raw : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': isRaw ? 'text/plain' : 'application/json',
    ...headers,
  });
  res.end(payload);
};

const readBody = req =>
  new Promise(resolve => {
    let data = '';
    req.on('data', c => (data += c));
    req.on('end', () => {
      if (!data) {
        return resolve(undefined);
      }
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve(data);
      }
    });
  });

// Picks the override for this call and uses one of its `times`
const takeOverride = endpoint => {
  const ov = overrides[endpoint];
  if (!ov) {
    return undefined;
  }
  if (ov.times !== undefined) {
    ov.times--;
    if (ov.times <= 0) {
      delete overrides[endpoint];
    }
  }
  return ov;
};

async function handleApi(endpoint, query, body, apiKey) {
  const ov = takeOverride(endpoint);
  const preset = ov?.preset ? PRESETS[ov.preset] : undefined;
  const delayMs = ov?.delayMs ?? preset?.delayMs ?? 0;
  if (delayMs) {
    await sleep(delayMs);
  }

  if (ov?.custom) {
    return {result: ov.custom, ov};
  }
  const ctx = {
    query,
    body,
    apiKey,
    handlers,
    params: ov?.params || {},
    counter: (counters[ov?.preset] = counters[ov?.preset] || {}),
  };
  if (preset?.respond) {
    const result = preset.respond(ctx);
    if (result) {
      return {result, ov};
    }
  }
  let result =
    endpoint === 'registerTxs'
      ? handlers.registerTxs(query, body)
      : handlers[endpoint](query, {plan: preset?.plan});
  if (preset?.mutate && result.body && (result.status ?? 200) < 300) {
    result = {...result, body: preset.mutate(result.body, ctx)};
  }
  return {result, ov};
}

async function handleControl(req, res, url) {
  const body = (await readBody(req)) || {};
  const route = url.pathname.replace(/^\/__mock\/?/, '');

  if (req.method === 'GET' && route === '') {
    res.writeHead(200, {'content-type': 'text/html'});
    return res.end(controlPage());
  }
  if (route === 'state') {
    return send(res, {
      body: {
        overrides,
        config,
        swaps: [...handlers.swaps.values()].map(s => ({
          txId: s.txId,
          calls: s.calls,
          forced: s.forced,
          srcTxHash: s.srcTxHash,
          request: s.request,
        })),
        explorerSent: explorer.sent.slice(-20),
      },
    });
  }
  if (route === 'log') {
    const n = Number(url.searchParams.get('n') || 50);
    return send(res, {body: log.slice(-n)});
  }
  if (route === 'presets') {
    return send(res, {
      body: Object.fromEntries(
        Object.entries(PRESETS).map(([name, p]) => [name, {endpoints: p.endpoints, desc: p.desc}]),
      ),
    });
  }
  if (route === 'set' && req.method === 'POST') {
    let {endpoint, preset, status, body: customBody, raw, delayMs, times, params} = body;
    if (preset && !PRESETS[preset]) {
      return send(res, {status: 400, body: {error: `Unknown preset ${preset}`}});
    }
    endpoint = endpoint || PRESETS[preset]?.endpoints[0];
    if (!ENDPOINTS.includes(endpoint)) {
      return send(res, {status: 400, body: {error: `Unknown endpoint ${endpoint}`}});
    }
    if (preset && !PRESETS[preset].endpoints.includes(endpoint)) {
      return send(res, {
        status: 400,
        body: {error: `${preset} works on ${PRESETS[preset].endpoints.join(', ')}`},
      });
    }
    const custom =
      status !== undefined || customBody !== undefined || raw !== undefined
        ? {status: status ?? 200, body: customBody, raw}
        : undefined;
    overrides[endpoint] = {
      preset,
      params,
      custom,
      delayMs,
      times: times === undefined ? undefined : Number(times),
    };
    delete counters[preset];
    return send(res, {body: {ok: true, [endpoint]: overrides[endpoint]}});
  }
  if (route === 'reset' && req.method === 'POST') {
    if (body.endpoint) {
      delete overrides[body.endpoint];
    } else {
      overrides = {};
      counters = {};
      if (body.all) {
        handlers.reset();
        explorer.reset();
        log = [];
      }
    }
    return send(res, {body: {ok: true, overrides}});
  }
  if (route === 'config' && req.method === 'POST') {
    // {"key": "prices.BTC", "value": 100000} or {"key": "to.999000346", "value": "r..."}
    const [head, ...rest] = String(body.key || '').split('.');
    if (!(head in config)) {
      return send(res, {status: 400, body: {error: `Unknown config ${head}`}});
    }
    if (rest.length) {
      config[head] = config[head] || {};
      let target = config[head];
      rest.slice(0, -1).forEach(k => (target = target[k] = target[k] || {}));
      const last = rest[rest.length - 1];
      if (body.value === null) {
        delete target[last];
      } else {
        target[last] = body.value;
      }
    } else {
      config[head] = body.value;
    }
    return send(res, {body: {ok: true, config}});
  }
  if (route === 'swap' && req.method === 'POST') {
    // {"txId": "...", "status": "refunded"} forces a status; status null lets the plan run again.
    // {"txId": "...", "advance": 1} moves it on one step; {"restart": true} replays the plan from its first step
    const swap = handlers.swaps.get(body.txId) || [...handlers.swaps.values()].pop();
    if (!swap) {
      return send(res, {status: 404, body: {error: 'No swap yet'}});
    }
    if (body.status !== undefined) {
      swap.forced = body.status || undefined;
    }
    if (body.restart) {
      swap.calls = 0;
      swap.createdAt = Date.now();
    }
    if (body.advance) {
      swap.calls += Number(body.advance);
    }
    return send(res, {body: {ok: true, txId: swap.txId, calls: swap.calls, forced: swap.forced}});
  }
  return send(res, {status: 404, body: {error: `No control route ${route}`}});
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/__mock')) {
      return await handleControl(req, res, url);
    }
    if (url.pathname.startsWith('/explorer/')) {
      if ((await explorer.handle(req, res, url, readBody, send)) === false) {
        send(res, {status: 404, body: {error: `No explorer route ${url.pathname}`}});
      }
      return;
    }
    if (url.pathname.startsWith('/moralis/')) {
      return explorer.handleMoralis(req, res, url, send);
    }
    const match = url.pathname.match(/^\/api\/([A-Za-z]+)$/);
    const endpoint = match?.[1];
    if (!endpoint || !ENDPOINTS.includes(endpoint)) {
      return send(res, {status: 404, body: envelope404(url.pathname)});
    }
    const query = Object.fromEntries(url.searchParams);
    const body = await readBody(req);
    const started = Date.now();
    const {result, ov} = await handleApi(endpoint, query, body, req.headers['x-api-key']);
    send(res, result);

    const entry = {
      at: new Date(started).toISOString(),
      method: req.method,
      endpoint,
      query,
      body,
      status: result.status ?? 200,
      preset: ov?.preset || (ov?.custom ? 'custom' : undefined),
      ms: Date.now() - started,
      txId: result.body?.txId,
    };
    log.push(entry);
    if (log.length > LOG_SIZE) {
      log = log.slice(-LOG_SIZE);
    }
    const extra = [
      entry.preset && `preset=${entry.preset}`,
      entry.txId && `txId=${entry.txId}`,
      query.bridgeIds && `bridgeIds=${query.bridgeIds}`,
      query.appFees && 'appFees',
    ].filter(Boolean);
    console.log(
      `${entry.at.slice(11, 19)} ${req.method} ${endpoint} -> ${entry.status} ${entry.ms}ms ${extra.join(' ')}`,
    );
  } catch (err) {
    console.error(err);
    send(res, {status: 500, body: {error: String(err?.message || err)}});
  }
});

const envelope404 = p => ({
  success: false,
  error: {code: 'NOT_FOUND', message: `No mock route ${p}`, statusCode: 404},
});

function controlPage() {
  const rows = Object.entries(PRESETS)
    .map(
      ([name, p]) =>
        `<tr><td><code>${name}</code></td><td>${p.desc}</td><td>${p.endpoints
          .map(e => `<button onclick="set('${e}','${name}')">${e}</button>`)
          .join(' ')}</td></tr>`,
    )
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>swaps.xyz mock</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;color:#111}table{border-collapse:collapse;width:100%}
td{border-bottom:1px solid #e5e5e5;padding:6px 8px;vertical-align:top}code{font-size:13px}
button{font:12px system-ui;border:1px solid #d4d4d4;background:#fff;border-radius:6px;padding:3px 8px;margin:2px;cursor:pointer}
button:hover{background:#f5f5f5}pre{background:#fafafa;border:1px solid #e5e5e5;border-radius:6px;padding:12px;max-height:320px;overflow:auto}
label{margin-right:12px}</style></head><body>
<h2>swaps.xyz mock</h2>
<p><label><input type="checkbox" id="once"> one call only</label>
<button onclick="reset()">Reset overrides</button> <button onclick="refresh()">Refresh state</button></p>
<pre id="state"></pre>
<table>${rows}</table>
<script>
async function post(p,b){const r=await fetch('/__mock/'+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});return r.json()}
async function set(endpoint,preset){await post('set',{endpoint,preset,times:document.getElementById('once').checked?1:undefined});refresh()}
async function reset(){await post('reset',{});refresh()}
async function refresh(){const s=await (await fetch('/__mock/state')).json();const l=await (await fetch('/__mock/log?n=15')).json();
document.getElementById('state').textContent=JSON.stringify({overrides:s.overrides,swaps:s.swaps.slice(-5)},null,2)+'\\n\\nlast calls:\\n'+l.map(e=>e.at.slice(11,19)+' '+e.endpoint+' -> '+e.status+(e.preset?' ['+e.preset+']':'')).join('\\n')}
refresh();setInterval(refresh,3000)
</script></body></html>`;
}

server.listen(PORT, HOST, () => {
  console.log(`swaps.xyz mock on http://${HOST}:${PORT}/api  (control: http://${HOST}:${PORT}/__mock)`);
  const to = Object.entries(config.to);
  console.log(
    to.length
      ? `Swap funds go to: ${to.map(([c, a]) => `${c}=${a}`).join(', ')}; every other chain sends them back to the sender`
      : 'Every swap transaction sends the funds back to the sender: you pay only the network fee',
  );
});
