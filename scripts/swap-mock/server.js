#!/usr/bin/env node
// A local stand-in for the APIs behind BWS's swap providers (providers/).
// Every provider is served at once, under /<provider>/api/<endpoint>. Point a
// local BWS at it (bws.config.js) and drive the app's swap flow without moving
// real funds: every transaction it builds sends the funds back to the sender.
// Control it at runtime with cli.js or http://127.0.0.1:4010/__mock.
const http = require('node:http');
const {PROVIDERS, provider: findProvider} = require('./providers');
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

// The bitcore explorer stand-in, for a BWS started with EXPLORER=mock
const explorer = new Explorer(config);

// Per provider: its handlers, and endpoint -> {preset, params, custom: {status, body, raw}, delayMs, times}
const mocks = Object.fromEntries(
  PROVIDERS.map(p => [p.id, {provider: p, handlers: p.createHandlers(config), overrides: {}, counters: {}}]),
);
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
const takeOverride = (m, endpoint) => {
  const ov = m.overrides[endpoint];
  if (!ov) {
    return undefined;
  }
  if (ov.times !== undefined) {
    ov.times--;
    if (ov.times <= 0) {
      delete m.overrides[endpoint];
    }
  }
  return ov;
};

async function handleApi(m, endpoint, query, body, apiKey) {
  const {provider, handlers} = m;
  const ov = takeOverride(m, endpoint);
  const preset = ov?.preset ? provider.presets[ov.preset] : undefined;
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
    counter: (m.counters[ov?.preset] = m.counters[ov?.preset] || {}),
  };
  if (preset?.respond) {
    const result = preset.respond(ctx);
    if (result) {
      return {result, ov};
    }
  }
  let result = provider.handle(handlers, endpoint, {query, body, plan: preset?.plan});
  if (preset?.mutate && result.body && (result.status ?? 200) < 300) {
    result = {...result, body: preset.mutate(result.body, ctx)};
  }
  return {result, ov};
}

async function handleControl(req, res, url) {
  const body = (await readBody(req)) || {};
  const route = url.pathname.replace(/^\/__mock\/?/, '');
  // Every route acts on one provider: ?provider=<id> or {"provider": "<id>"}, the first by default
  const named = body.provider || url.searchParams.get('provider') || undefined;
  let m;
  try {
    m = mocks[findProvider(named).id];
  } catch (err) {
    return send(res, {status: 400, body: {error: err.message}});
  }
  const {provider, handlers} = m;
  const PRESETS = provider.presets;

  if (req.method === 'GET' && route === '') {
    res.writeHead(200, {'content-type': 'text/html'});
    return res.end(controlPage(provider));
  }
  if (route === 'providers') {
    return send(res, {body: PROVIDERS.map(p => ({id: p.id, title: p.title, upstream: p.upstream, api: `/${p.id}/api`}))});
  }
  if (route === 'state') {
    return send(res, {
      body: {
        provider: provider.id,
        overrides: m.overrides,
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
    // Only the named provider's calls when one is named
    const n = Number(url.searchParams.get('n') || 50);
    return send(res, {body: log.filter(e => !named || e.provider === named).slice(-n)});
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
    if (!provider.endpoints.includes(endpoint)) {
      return send(res, {status: 400, body: {error: `Unknown ${provider.id} endpoint ${endpoint}`}});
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
    m.overrides[endpoint] = {
      preset,
      params,
      custom,
      delayMs,
      times: times === undefined ? undefined : Number(times),
    };
    delete m.counters[preset];
    return send(res, {body: {ok: true, provider: provider.id, [endpoint]: m.overrides[endpoint]}});
  }
  if (route === 'reset' && req.method === 'POST') {
    // The named provider, or every one when none is named. all: also forget swaps, sends and the log
    if (body.endpoint) {
      delete m.overrides[body.endpoint];
    } else {
      for (const each of named ? [m] : Object.values(mocks)) {
        each.overrides = {};
        each.counters = {};
        if (body.all) {
          each.handlers.reset();
        }
      }
      if (body.all) {
        explorer.reset();
        log = named ? log.filter(e => e.provider !== named) : [];
      }
    }
    return send(res, {body: {ok: true, provider: provider.id, overrides: m.overrides}});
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
    const [, id, endpoint] = url.pathname.match(/^\/([a-z0-9-]+)\/api\/([A-Za-z]+)$/) || [];
    const m = mocks[id];
    if (!m || !m.provider.endpoints.includes(endpoint)) {
      const notFound = m?.provider.notFound || (p => ({error: `No mock route ${p}`}));
      return send(res, {status: 404, body: notFound(url.pathname)});
    }
    const query = Object.fromEntries(url.searchParams);
    const body = await readBody(req);
    const started = Date.now();
    const {result, ov} = await handleApi(m, endpoint, query, body, req.headers['x-api-key']);
    send(res, result);

    const entry = {
      at: new Date(started).toISOString(),
      provider: id,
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
      ...(m.provider.logExtras?.(query) || []),
    ].filter(Boolean);
    console.log(
      `${entry.at.slice(11, 19)} ${id} ${req.method} ${endpoint} -> ${entry.status} ${entry.ms}ms ${extra.join(' ')}`,
    );
  } catch (err) {
    console.error(err);
    send(res, {status: 500, body: {error: String(err?.message || err)}});
  }
});

function controlPage(provider) {
  const rows = Object.entries(provider.presets)
    .map(
      ([name, p]) =>
        `<tr><td><code>${name}</code></td><td>${p.desc}</td><td>${p.endpoints
          .map(e => `<button onclick="set('${e}','${name}')">${e}</button>`)
          .join(' ')}</td></tr>`,
    )
    .join('');
  const tabs = PROVIDERS.map(p =>
    p === provider ? `<b>${p.title}</b>` : `<a href="/__mock?provider=${p.id}">${p.title}</a>`,
  ).join(' · ');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${provider.title} mock</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;color:#111}table{border-collapse:collapse;width:100%}
td{border-bottom:1px solid #e5e5e5;padding:6px 8px;vertical-align:top}code{font-size:13px}
button{font:12px system-ui;border:1px solid #d4d4d4;background:#fff;border-radius:6px;padding:3px 8px;margin:2px;cursor:pointer}
button:hover{background:#f5f5f5}pre{background:#fafafa;border:1px solid #e5e5e5;border-radius:6px;padding:12px;max-height:320px;overflow:auto}
label{margin-right:12px}</style></head><body>
<h2>${provider.title} mock <small style="font-weight:normal;color:#666">(${provider.upstream})</small></h2>
<p>${tabs}</p>
<p><label><input type="checkbox" id="once"> one call only</label>
<button onclick="reset()">Reset overrides</button> <button onclick="refresh()">Refresh state</button></p>
<pre id="state"></pre>
<table>${rows}</table>
<script>
const provider=${JSON.stringify(provider.id)};
async function post(p,b){const r=await fetch('/__mock/'+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({provider,...b})});return r.json()}
async function set(endpoint,preset){await post('set',{endpoint,preset,times:document.getElementById('once').checked?1:undefined});refresh()}
async function reset(){await post('reset',{});refresh()}
async function refresh(){const s=await (await fetch('/__mock/state?provider='+provider)).json();const l=await (await fetch('/__mock/log?n=15&provider='+provider)).json();
document.getElementById('state').textContent=JSON.stringify({overrides:s.overrides,swaps:s.swaps.slice(-5)},null,2)+'\\n\\nlast calls:\\n'+l.map(e=>e.at.slice(11,19)+' '+e.endpoint+' -> '+e.status+(e.preset?' ['+e.preset+']':'')).join('\\n')}
refresh();setInterval(refresh,3000)
</script></body></html>`;
}

server.listen(PORT, HOST, () => {
  for (const p of PROVIDERS) {
    console.log(`${p.title} (${p.upstream}) mock on http://${HOST}:${PORT}/${p.id}/api`);
  }
  console.log(`Control: http://${HOST}:${PORT}/__mock`);
  const to = Object.entries(config.to);
  console.log(
    to.length
      ? `Swap funds go to: ${to.map(([c, a]) => `${c}=${a}`).join(', ')}; every other chain sends them back to the sender`
      : 'Every swap transaction sends the funds back to the sender: you pay only the network fee',
  );
});
