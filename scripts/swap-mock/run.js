#!/usr/bin/env node
// One entry point for the swap mock, which stands in for every provider in
// providers/ (MoonPay is the first). From the app root:
//   yarn swap-mock setup     clone and build a BWS for it (once)
//   yarn swap-mock up        start the mock and that BWS
//   yarn swap-mock app on    point a dev build of the app at that BWS
//   yarn swap-mock smoke     check every provider's BWS routes against its presets
// `yarn swap-mock help` lists every command.
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');

const HERE = __dirname;
const APP_ROOT = path.resolve(HERE, '../..');
const providers = require('./providers');
const {PROVIDERS} = providers;

// Where the bitcore checkout, state and logs live. Before providers/ this was
// moonpay-swap-mock: a checkout already built there is used rather than built again
const CACHE = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
const HOME =
  process.env.SWAP_MOCK_HOME ||
  process.env.MOONPAY_MOCK_HOME ||
  [path.join(CACHE, 'swap-mock'), path.join(CACHE, 'moonpay-swap-mock')].find(d => fs.existsSync(d)) ||
  path.join(CACHE, 'swap-mock');
const MANAGED_BITCORE = path.join(HOME, 'bitcore');
const STATE_FILE = path.join(HOME, 'state.json');
const LOG_DIR = path.join(HOME, 'logs');
const BITCORE_REPO = 'https://github.com/bitpay/bitcore.git';

const PORTS = {mock: 4010, bws: 3232};
const SMOKE_PORTS = {mock: 4011, bws: 3233};

// ---------- small helpers ----------

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = code => s => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = {bold: paint(1), dim: paint(2), red: paint(31), green: paint(32), yellow: paint(33), cyan: paint(36), magenta: paint(35)};
const say = (...a) => console.log(...a);
const step = s => say(`\n${c.bold('›')} ${s}`);
const good = s => say(`  ${c.green('✓')} ${s}`);
const warn = s => say(`  ${c.yellow('!')} ${s}`);
const bad = s => say(`  ${c.red('✗')} ${s}`);
const hint = s => say(`    ${c.dim(s)}`);

class Stop extends Error {}
const fail = (msg, ...hints) => {
  bad(msg);
  hints.filter(Boolean).forEach(hint);
  throw new Stop(msg);
};

// The provider --provider names (the first when it names none)
function findProvider(id) {
  try {
    return providers.provider(id);
  } catch (err) {
    return fail(err.message);
  }
}

// --name value pairs; a name given twice becomes a list
function parseArgs(argv) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const name = a.slice(2);
    const next = argv[i + 1];
    const value = next === undefined || next.startsWith('--') ? true : (i++, next);
    opts[name] = name in opts ? [].concat(opts[name], value) : value;
  }
  return {positional, opts};
}

const readState = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
};
const writeState = patch => {
  fs.mkdirSync(HOME, {recursive: true});
  fs.writeFileSync(STATE_FILE, JSON.stringify({...readState(), ...patch}, null, 2));
};

const run = (cmd, args, opts = {}) => {
  say(c.dim(`  $ ${[cmd, ...args].join(' ')}${opts.cwd ? `   (in ${opts.cwd})` : ''}`));
  const r = spawnSync(cmd, args, {stdio: 'inherit', ...opts});
  if (r.error) {
    throw r.error;
  }
  return r.status === 0;
};
const capture = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, {encoding: 'utf8', ...opts});
  return r.status === 0 ? r.stdout.trim() : null;
};
const which = cmd => capture('sh', ['-c', `command -v ${cmd}`]);

// Resolves once something accepts a TCP connection on the port
const portOpen = (port, host = '127.0.0.1') =>
  new Promise(resolve => {
    const s = net.connect({port, host});
    s.setTimeout(1000);
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('timeout', () => (s.destroy(), resolve(false)));
    s.once('error', () => resolve(false));
  });

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- where things are ----------

function bitcoreDir(opts = {}) {
  return path.resolve(opts.bitcore || process.env.BITCORE_DIR || readState().bitcoreDir || MANAGED_BITCORE);
}
const bwsDir = dir => path.join(dir, 'packages/bitcore-wallet-service');
const bwsEntry = dir => path.join(bwsDir(dir), 'ts_build/src/bws.js');

const readTrim = f => {
  try {
    return fs.readFileSync(f, 'utf8').trim();
  } catch {
    return null;
  }
};

// The Node bitcore wants, from its .nvmrc, as installed by nvm. BWS_NODE overrides it
function bitcoreNode(dir) {
  if (process.env.BWS_NODE) {
    return {bin: process.env.BWS_NODE, want: null};
  }
  const want = (readTrim(path.join(dir, '.nvmrc')) || '').replace(/^v/, '') || null;
  const nvmDir = process.env.NVM_DIR || path.join(os.homedir(), '.nvm');
  if (want) {
    const bin = path.join(nvmDir, 'versions/node', `v${want}`, 'bin/node');
    if (fs.existsSync(bin)) {
      return {bin, want};
    }
  }
  // Otherwise the node on PATH, if bitcore's engines range (>=24 <27) allows it
  const v = capture('node', ['-v']);
  const major = v ? Number(v.slice(1).split('.')[0]) : 0;
  if (major >= 24 && major < 27) {
    return {bin: which('node'), want};
  }
  return {bin: null, want, nvmDir};
}

function bwcPath(dir) {
  const inApp = path.join(APP_ROOT, 'node_modules/@bitpay-labs/bitcore-wallet-client');
  return process.env.BWC_PATH || (fs.existsSync(inApp) ? inApp : path.join(dir, 'packages/bitcore-wallet-client'));
}

function mongoTarget() {
  const uri = process.env.BWS_MONGO_URI || 'mongodb://127.0.0.1:27017';
  const m = uri.match(/^mongodb:\/\/(?:[^@/]+@)?([^:/,]+)(?::(\d+))?/);
  return {host: m ? m[1] : '127.0.0.1', port: m && m[2] ? Number(m[2]) : 27017};
}

async function requireMongo() {
  const {host, port} = mongoTarget();
  if (await portOpen(port, host === 'localhost' ? '127.0.0.1' : host)) {
    good(`MongoDB on ${host}:${port}`);
    return;
  }
  fail(
    `No MongoDB on ${host}:${port}. BWS keeps its wallets there`,
    'macOS:  brew tap mongodb/brew && brew install mongodb-community && brew services start mongodb-community',
    'Docker: docker run -d --name swap-mock-mongo -p 27017:27017 mongo:4.4',
    'Elsewhere: set BWS_MONGO_URI=mongodb://host:port',
  );
}

function requireBws(dir) {
  if (!fs.existsSync(bwsEntry(dir))) {
    fail(`No built BWS in ${dir}`, 'Run: yarn swap-mock setup');
  }
  const node = bitcoreNode(dir);
  if (!node.bin) {
    fail(`bitcore wants Node ${node.want || '>=24 <27'} and it isn't installed`, node.want ? `nvm install ${node.want}  (or set BWS_NODE=/path/to/node)` : 'Set BWS_NODE=/path/to/node');
  }
  return node;
}

// ---------- the stack: mock + BWS ----------

function prefixLines(stream, label, color, sink) {
  let buf = '';
  stream.on('data', chunk => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      sink?.write(line + '\n');
      if (label) {
        process.stdout.write(`${color(label)} ${line}\n`);
      }
    }
  });
}

async function waitFor(check, child, what, timeoutMs, logFile) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (child.exitCode !== null || child.signalCode) {
      fail(`${what} exited during start (${child.signalCode || `code ${child.exitCode}`})`, `Its log: ${logFile}`, ...tail(logFile, 8));
    }
    if (await check()) {
      return;
    }
    await sleep(300);
  }
  fail(`${what} did not answer within ${timeoutMs / 1000}s`, `Its log: ${logFile}`, ...tail(logFile, 8));
}

const tail = (file, n) => (readTrim(file) || '').split('\n').slice(-n).map(l => `  ${l}`);

// Starts the mock and a BWS in front of it. stream: print their logs here too
async function startStack({dir, ports, explorer, db, stream, mockArgs = [], appFeeBps}) {
  const node = requireBws(dir);
  await requireMongo();
  for (const [name, port] of Object.entries(ports)) {
    if (await portOpen(port)) {
      fail(`Port ${port} (${name}) is already in use`, `Is the stack already up? Stop it, or pick another: --${name}-port <n>`);
    }
  }

  fs.mkdirSync(LOG_DIR, {recursive: true});
  const tag = ports.mock === PORTS.mock ? '' : `-${ports.mock}`;
  const logs = {mock: path.join(LOG_DIR, `mock${tag}.log`), bws: path.join(LOG_DIR, `bws${tag}.log`)};
  const children = [];
  const stop = () => children.forEach(ch => ch.exitCode === null && ch.kill('SIGTERM'));

  const launch = (name, cmd, args, opts, color) => {
    const sink = fs.createWriteStream(logs[name]);
    const ch = spawn(cmd, args, {...opts, stdio: ['ignore', 'pipe', 'pipe']});
    prefixLines(ch.stdout, stream && name.padEnd(4), color, sink);
    prefixLines(ch.stderr, stream && name.padEnd(4), color, sink);
    children.push(ch);
    return ch;
  };

  const mockUrl = `http://127.0.0.1:${ports.mock}`;
  try {
    const mock = launch(
      'mock',
      process.execPath,
      [path.join(HERE, 'server.js'), '--port', String(ports.mock), '--app-fee-bps', String(appFeeBps), ...mockArgs],
      {cwd: HERE},
      c.magenta,
    );
    await waitFor(() => portOpen(ports.mock), mock, 'The mock', 10000, logs.mock);

    const bws = launch(
      'bws',
      node.bin,
      [bwsEntry(dir)],
      {
        cwd: bwsDir(dir),
        env: {
          ...process.env,
          BWS_CONFIG_PATH: path.join(HERE, 'bws.config.js'),
          // An empty value stops BWS reading a bitcore.config.json over ours
          BITCORE_CONFIG_PATH: '',
          BWS_PORT: String(ports.bws),
          BWS_DB: db,
          MOCK_URL: mockUrl,
          MOCK_APP_FEE_BPS: String(appFeeBps),
          EXPLORER: explorer === 'mock' ? 'mock' : '',
          MOCK_OFFLINE: explorer === 'offline' ? '1' : '',
        },
      },
      c.cyan,
    );
    await waitFor(() => portOpen(ports.bws), bws, 'BWS', 90000, logs.bws);
  } catch (err) {
    stop();
    throw err;
  }
  const exited = Promise.race(children.map(ch => new Promise(r => ch.once('exit', code => r({name: ch === children[0] ? 'mock' : 'bws', code})))));
  return {stop, exited, logs, mockUrl, bwsUrl: `http://localhost:${ports.bws}/bws/api`};
}

// ---------- commands ----------

async function setup({opts}) {
  const dir = bitcoreDir(opts);
  const managed = dir === MANAGED_BITCORE;
  const ref = opts.pr ? `pull/${opts.pr}/head` : opts.ref || (managed ? 'master' : null);

  step(`bitcore: ${dir}`);
  if (!which('git')) {
    fail('git is not installed');
  }
  if (!fs.existsSync(path.join(dir, '.git'))) {
    if (!managed && !opts.clone) {
      fail(`${dir} is not a git checkout`, `Leave --bitcore out to let setup clone one into ${MANAGED_BITCORE}`);
    }
    fs.mkdirSync(path.dirname(dir), {recursive: true});
    if (!run('git', ['clone', '--depth', '1', '--no-single-branch', BITCORE_REPO, dir])) {
      fail('git clone failed');
    }
  }
  if (ref) {
    // A managed checkout follows the ref it was given; someone's own checkout is only moved when asked
    if (!run('git', ['fetch', '--depth', '1', 'origin', ref], {cwd: dir}) || !run('git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], {cwd: dir})) {
      fail(`Could not check out ${ref}`, managed ? '' : 'Commit or stash your changes there first');
    }
  }
  const head = capture('git', ['log', '-1', '--format=%h %s'], {cwd: dir});
  good(`at ${head}`);
  writeState({bitcoreDir: dir});

  step('Node for bitcore');
  let node = bitcoreNode(dir);
  if (!node.bin && node.want) {
    const nvmSh = path.join(node.nvmDir, 'nvm.sh');
    if (!fs.existsSync(nvmSh)) {
      fail(`bitcore wants Node ${node.want}`, `Install it (nvm, fnm, n…) and run again, or set BWS_NODE=/path/to/node`);
    }
    run('bash', ['-c', `. "${nvmSh}" && nvm install ${node.want}`]);
    node = bitcoreNode(dir);
  }
  if (!node.bin) {
    fail(`bitcore wants Node ${node.want || '>=24 <27'}`, 'Set BWS_NODE=/path/to/node');
  }
  good(`${node.bin} (${capture(node.bin, ['-v'])})`);

  step('Install and build');
  const sha = capture('git', ['rev-parse', 'HEAD'], {cwd: dir});
  const built = fs.existsSync(bwsEntry(dir)) && fs.existsSync(path.join(dir, 'node_modules'));
  if (built && !opts.rebuild && readState().builtSha === sha) {
    good('already built at this commit (--rebuild to build again)');
  } else {
    // bitcore pins an exact npm (packageManager + devEngines), so run that one through npx
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const npm = pkg.packageManager?.startsWith('npm@') ? pkg.packageManager : 'npm';
    const binDir = path.dirname(node.bin);
    const env = {...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`};
    const npx = fs.existsSync(path.join(binDir, 'npx')) ? path.join(binDir, 'npx') : 'npx';
    say(c.dim('  npm ci installs every bitcore package and compiles them: a few minutes the first time'));
    if (!run(npx, ['-y', npm, 'ci'], {cwd: dir, env})) {
      fail('npm ci failed in bitcore', 'Scroll up for the first error. --rebuild retries from scratch');
    }
    if (!fs.existsSync(bwsEntry(dir))) {
      fail(`npm ci finished but ${bwsEntry(dir)} is missing`);
    }
    writeState({builtSha: sha});
    good('built');
  }

  for (const p of PROVIDERS) {
    if (p.bwsService && !fs.existsSync(path.join(bwsDir(dir), p.bwsService))) {
      warn(`This BWS has no ${p.title} service (${p.bwsService}): use a bitcore that has it`);
    }
  }

  step('MongoDB');
  try {
    await requireMongo();
  } catch (err) {
    if (!(err instanceof Stop)) {
      throw err;
    }
    hint('Start it before `yarn swap-mock up`');
  }

  say(`\n${c.green('Ready.')} Next: ${c.bold('yarn swap-mock up')}`);
}

async function up({opts}) {
  const explorer = opts.explorer || 'mock';
  if (!['mock', 'offline', 'real'].includes(explorer)) {
    fail(`--explorer ${explorer}: use mock, offline or real`);
  }
  const ports = {mock: Number(opts['mock-port'] || PORTS.mock), bws: Number(opts['bws-port'] || PORTS.bws)};
  const appFeeBps = Number(opts['app-fee-bps'] ?? 100);
  const mockArgs = [
    ...(opts['step-ms'] ? ['--step-ms', String(opts['step-ms'])] : []),
    ...[].concat(opts.to || []).flatMap(t => ['--to', t]),
  ];
  const dir = bitcoreDir(opts);

  step('Starting the mock and BWS');
  const stack = await startStack({dir, ports, explorer, db: opts.db || 'bws-swap-mock', stream: !opts.quiet, mockArgs, appFeeBps});
  writeState({up: {ports, explorer, pid: process.pid}});

  const explorerNote = {
    mock: 'mock: every wallet on ETH, MATIC, ARB, BASE, OP and SOL is funded; sends are kept, not broadcast',
    offline: 'offline: no explorer, for smoke runs',
    real: 'real: real balances, real broadcasts',
  }[explorer];
  say(`
${c.green(c.bold('Swap mock is up'))}
  Control page   ${c.bold(`${stack.mockUrl}/__mock`)}
  BWS            ${c.bold(stack.bwsUrl)}
${PROVIDERS.map(p => `  ${p.title.padEnd(14)} ${stack.mockUrl}/${p.id}/api  (stands in for ${p.upstream})`).join('\n')}
  Explorer       ${explorerNote}
  Logs           ${LOG_DIR}

  Point the app at it:   ${c.bold('yarn swap-mock app on')}
  Play a scenario:       ${c.bold('yarn swap-mock set amount-too-low')}   (list: yarn swap-mock presets; --provider <id> for others)
  Stop:                  Ctrl-C
`);

  const shutdown = () => {
    stack.stop();
    writeState({up: null});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  const {name, code} = await stack.exited;
  stack.stop();
  writeState({up: null});
  fail(`${name} stopped (code ${code}). Stopping the other one`, `Log: ${stack.logs[name]}`);
}

// ----- app on / off -----

const ENV_LOCAL = path.join(APP_ROOT, '.env.development.local');
const ENV_DEV = path.join(APP_ROOT, '.env.development');
const NATIVE = [
  {file: path.join(APP_ROOT, 'ios/BitPayApp.xcodeproj/project.pbxproj'), re: /(ALLOWED_URL_PREFIXES = ")([^"]*)(")/g},
  {file: path.join(APP_ROOT, 'android/app/src/main/AndroidManifest.xml'), re: /(android:name="AllowedUrlPrefixes"\s*android:value=")([^"]*)(")/g},
];
const PLACEHOLDER = 'ALLOWED-URL-PREFIXES-REPLACE-ME';
// Android refuses cleartext HTTP to localhost unless its domain-config allows it (debug builds too)
const NSC = path.join(APP_ROOT, 'android/app/src/main/res/xml/network_security_config.xml');
const NSC_LOCALHOST = /(<domain-config cleartextTrafficPermitted=")(true|false)("\s*>\s*<domain[^>]*>localhost<\/domain>)/;

const localhostCleartext = () => NSC_LOCALHOST.exec(fs.readFileSync(NSC, 'utf8'))?.[2] === 'true';
function setLocalhostCleartext(on) {
  const before = fs.readFileSync(NSC, 'utf8');
  if (!NSC_LOCALHOST.test(before)) {
    return false;
  }
  const after = before.replace(NSC_LOCALHOST, (_, open, __, close) => open + String(on) + close);
  if (after !== before) {
    fs.writeFileSync(NSC, after);
  }
  return after !== before;
}

function readEnvLocal() {
  return fs.existsSync(ENV_LOCAL) ? fs.readFileSync(ENV_LOCAL, 'utf8').split('\n') : [];
}
function setEnvLocal(key, value) {
  const lines = readEnvLocal().filter(l => !l.startsWith(`${key}=`));
  if (value !== undefined) {
    lines.push(`${key}=${value}`);
  }
  const text = lines.filter((l, i, a) => l !== '' || i < a.length - 1).join('\n').trim();
  if (text) {
    fs.writeFileSync(ENV_LOCAL, text + '\n');
  } else if (fs.existsSync(ENV_LOCAL)) {
    fs.unlinkSync(ENV_LOCAL);
  }
}
const envLocalValue = key => readEnvLocal().find(l => l.startsWith(`${key}=`))?.slice(key.length + 1);

// Adds or removes one prefix in the native URL allowlists. Returns true when a file changed
function editAllowlists(prefix, add) {
  let changed = false;
  for (const {file, re} of NATIVE) {
    const before = fs.readFileSync(file, 'utf8');
    const after = before.replace(re, (_, open, list, close) => {
      const items = list.split(',').filter(Boolean);
      const next = add ? (items.includes(prefix) ? items : [...items, prefix]) : items.filter(i => i !== prefix);
      return open + next.join(',') + close;
    });
    if (after !== before) {
      fs.writeFileSync(file, after);
      changed = true;
    }
  }
  return changed;
}
const allowlistsHave = prefix => NATIVE.every(({file, re}) => [...fs.readFileSync(file, 'utf8').matchAll(re)].every(m => m[2].split(',').includes(prefix)));

function adbDevices() {
  if (!which('adb')) {
    return null;
  }
  const out = capture('adb', ['devices']) || '';
  return out.split('\n').slice(1).map(l => l.split('\t')).filter(([, s]) => s === 'device').map(([id]) => id);
}

async function app({positional, opts}) {
  const action = positional[0] || 'status';
  const port = Number(opts['bws-port'] || readState().up?.ports?.bws || PORTS.bws);
  const url = opts.url || `http://localhost:${port}/bws/api`;
  const prefix = `${new URL(url).origin}/`;
  const state = readState().app || {};

  if (action === 'on') {
    step(`Pointing dev builds at ${url}`);
    if (NATIVE.some(({file}) => fs.readFileSync(file, 'utf8').includes(PLACEHOLDER))) {
      if (!fs.existsSync(ENV_DEV)) {
        fail('The native URL allowlists are not set up and there is no .env.development', 'Set up the app first (see the main README), then run this again');
      }
      say(c.dim('  The native URL allowlists are still placeholders: filling them in first'));
      if (!run(process.execPath, ['scripts/allowed-url-prefixes.js'], {cwd: APP_ROOT, env: {...process.env, NODE_ENV: 'development'}})) {
        fail('yarn set-allowed-url-prefixes failed');
      }
    }
    setEnvLocal('LOCAL_BWS_URL', url);
    good(`.env.development.local: LOCAL_BWS_URL=${url}`);
    const hadIt = allowlistsHave(prefix);
    let nativeChanged = editAllowlists(prefix, true);
    good(hadIt ? `native allowlists already allow ${prefix}` : `native allowlists now allow ${prefix} (iOS project + AndroidManifest)`);
    let flippedCleartext = state.flippedCleartext || false;
    if (new URL(url).hostname === 'localhost') {
      if (setLocalhostCleartext(true)) {
        flippedCleartext = nativeChanged = true;
        good('Android allows cleartext HTTP to localhost (network_security_config.xml)');
      } else if (localhostCleartext()) {
        good('Android already allows cleartext HTTP to localhost');
      } else {
        warn(`Could not find the localhost entry in ${path.relative(APP_ROOT, NSC)}: allow cleartext there by hand`);
      }
    } else {
      hint(`Android: allow cleartext HTTP to ${new URL(url).hostname} in ${path.relative(APP_ROOT, NSC)}`);
    }
    writeState({app: {url, prefix, addedPrefix: state.addedPrefix || !hadIt, flippedCleartext, port}});

    const devices = adbDevices();
    for (const id of devices || []) {
      run('adb', ['-s', id, 'reverse', `tcp:${port}`, `tcp:${port}`], {stdio: 'ignore'}) && good(`adb reverse tcp:${port} on ${id}`);
    }
    if (devices && !devices.length) {
      hint(`No Android device connected. Once one is: adb reverse tcp:${port} tcp:${port}`);
    }

    say(`\n${c.bold('Then:')}`);
    say(`  1. Restart Metro with its cache cleared: ${c.bold('yarn start --reset-cache')}  (the URL is read at bundle time)`);
    if (nativeChanged) {
      say(`  2. Rebuild the native app once, for the native changes: ${c.bold('yarn ios')} / ${c.bold('yarn android')}`);
    } else {
      say('  2. No native rebuild needed: the allowlist already had it');
    }
    say(`\nUndo with ${c.bold('yarn swap-mock app off')}. Release builds ignore LOCAL_BWS_URL.`);
    return;
  }

  if (action === 'off') {
    step('Pointing dev builds back at the real BWS');
    setEnvLocal('LOCAL_BWS_URL', undefined);
    good('LOCAL_BWS_URL removed from .env.development.local');
    let nativeChanged = false;
    if (state.addedPrefix && state.prefix) {
      nativeChanged = editAllowlists(state.prefix, false);
      good(`${state.prefix} taken back out of the native allowlists`);
    }
    if (state.flippedCleartext && setLocalhostCleartext(false)) {
      nativeChanged = true;
      good('Android cleartext to localhost turned back off');
    }
    for (const id of adbDevices() || []) {
      run('adb', ['-s', id, 'reverse', '--remove', `tcp:${state.port || port}`], {stdio: 'ignore'});
    }
    writeState({app: null});
    say(`\nRestart Metro with ${c.bold('yarn start --reset-cache')}${nativeChanged ? ', and rebuild the native app to drop the native changes' : ''}.`);
    return;
  }

  // status
  const current = envLocalValue('LOCAL_BWS_URL');
  step('App');
  current ? good(`LOCAL_BWS_URL=${current}`) : warn('LOCAL_BWS_URL not set: dev builds use bws.bitpay.com');
  if (current) {
    const p = `${new URL(current).origin}/`;
    allowlistsHave(p) ? good(`native allowlists allow ${p}`) : bad(`native allowlists don't allow ${p}: yarn swap-mock app on`);
    if (new URL(current).hostname === 'localhost') {
      localhostCleartext() ? good('Android allows cleartext HTTP to localhost') : bad('Android blocks cleartext HTTP to localhost: yarn swap-mock app on');
    }
  }
}

// ----- doctor -----

async function doctor({opts}) {
  let problems = 0;
  const check = (ok, okMsg, badMsg, ...hints) => {
    if (ok) {
      good(okMsg);
    } else {
      problems++;
      bad(badMsg);
      hints.forEach(hint);
    }
  };
  const dir = bitcoreDir(opts);

  step('Tools');
  const major = Number(process.versions.node.split('.')[0]);
  check(major >= 18, `Node ${process.version} for the mock`, `Node ${process.version}: the mock needs 18 or later`);
  check(!!which('git'), 'git', 'git is missing');

  step('BWS');
  check(fs.existsSync(path.join(dir, '.git')), `bitcore checkout: ${dir}`, `no bitcore checkout at ${dir}`, 'yarn swap-mock setup');
  check(fs.existsSync(bwsEntry(dir)), 'BWS is built', 'BWS is not built', 'yarn swap-mock setup');
  if (fs.existsSync(dir)) {
    // The Node BWS runs on comes from the checkout's .nvmrc, so it can only be checked once there is one
    const node = bitcoreNode(dir);
    const want = node.want ? `Node ${node.want}` : 'Node 24-26';
    check(!!node.bin, `Node for BWS: ${node.bin}`, `${want} for BWS is not installed`, `nvm install ${node.want || 24}  (or BWS_NODE=/path/to/node)`);
  }
  const {host, port} = mongoTarget();
  check(await portOpen(port, host === 'localhost' ? '127.0.0.1' : host), `MongoDB on ${host}:${port}`, `no MongoDB on ${host}:${port}`, 'brew services start mongodb-community, or see README');

  step('Ports');
  for (const [name, p] of Object.entries(PORTS)) {
    (await portOpen(p)) ? say(`  ${c.cyan('•')} ${p} (${name}) is in use${readState().up ? ': the stack is probably up' : ''}`) : good(`${p} (${name}) is free`);
  }

  await app({positional: ['status'], opts});

  say(problems ? `\n${c.red(`${problems} problem(s).`)}` : `\n${c.green('All good.')}`);
  if (problems) {
    throw new Stop('doctor');
  }
}

// ----- smoke -----

async function smoke({positional, opts}) {
  const dir = bitcoreDir(opts);
  if (typeof opts.provider === 'string') {
    findProvider(opts.provider);
  }
  const args = [...positional, ...(opts.slow ? ['--slow'] : []), ...(typeof opts.provider === 'string' ? ['--provider', opts.provider] : [])];
  let stack = null;
  let ports = SMOKE_PORTS;
  if (opts.running) {
    ports = readState().up?.ports || PORTS;
    step(`Using the running stack (BWS ${ports.bws}, mock ${ports.mock})`);
  } else {
    step(`Starting a throwaway stack (BWS ${ports.bws}, mock ${ports.mock}, no explorer)`);
    stack = await startStack({dir, ports, explorer: 'offline', db: 'bws-swap-mock-smoke', stream: false, appFeeBps: 100});
    good('up');
  }
  const r = spawnSync(process.execPath, [path.join(HERE, 'smoke.js'), ...args], {
    stdio: 'inherit',
    env: {
      ...process.env,
      BWS_URL: `http://127.0.0.1:${ports.bws}/bws/api`,
      MOCK_URL: `http://127.0.0.1:${ports.mock}`,
      BWC_PATH: bwcPath(dir),
    },
  });
  stack?.stop();
  if (r.status !== 0) {
    if (stack) {
      hint(`BWS log: ${stack.logs.bws}`);
    }
    throw new Stop('smoke');
  }
}

// ----- record: a provider's fixture recorder -----

function record({opts}, argv) {
  const p = findProvider(typeof opts.provider === 'string' ? opts.provider : undefined);
  if (!p.record) {
    fail(`${p.title} has no fixture recorder`);
  }
  step(`Recording ${p.title} fixtures from ${p.upstream}`);
  forward(p.record, argv.filter((a, i) => a !== '--provider' && argv[i - 1] !== '--provider'));
}

// ----- the rest go to cli.js -----

function forward(script, argv) {
  const port = readState().up?.ports?.mock;
  const r = spawnSync(process.execPath, [path.resolve(HERE, script), ...argv], {
    stdio: 'inherit',
    env: {...process.env, ...(port && !process.env.MOCK_URL ? {MOCK_PORT: String(port)} : {})},
  });
  process.exitCode = r.status ?? 1;
}

const HELP = `
${c.bold('yarn swap-mock <command>')}

${c.bold('Get going')}
  setup [--bitcore <dir>] [--ref <branch>|--pr <n>] [--rebuild]
                     Clone bitcore into ${MANAGED_BITCORE.replace(os.homedir(), '~')} (or use --bitcore),
                     install it and build BWS. Run again to update it
  doctor             Check every prerequisite and say what to fix
  up [--explorer mock|offline|real] [--step-ms 10000] [--app-fee-bps 100]
     [--to <chainId>=<address>] [--mock-port 4010] [--bws-port 3232] [--quiet]
                     Start the mock and BWS together. Ctrl-C stops both
  app on|off|status  Point dev builds of the app at the local BWS, or back
  smoke [filter] [--slow] [--running] [--provider <id>]
                     Check every provider's BWS routes against its presets, on a
                     throwaway stack (or the running one with --running)

${c.bold('While it is up')} (sent to cli.js; each acts on --provider <id>, default ${PROVIDERS[0].id})
  providers                      every provider the mock serves
  presets                        every scenario
  set <preset> [endpoint] [--once|--times n] [--min x --max y]
  custom <endpoint> <status> [json]   delay <endpoint> <ms>
  swap <status|advance|restart|clear> [txId]
  config <key> <value>           e.g. config explorer.balances.BASE 0.0001
  log [n] | state | reset [endpoint] | reset --all

${c.bold('Other')}
  record [--provider <id>]
                     Refresh a provider's fixtures from its live API
                     (moonpay: swaps.xyz, needs SWAPS_XYZ_API_KEY)

Providers: ${PROVIDERS.map(p => `${p.id} (${p.title})`).join(', ')}
Docs: scripts/swap-mock/README.md
`;

const CLI_COMMANDS = ['providers', 'presets', 'set', 'custom', 'delay', 'reset', 'state', 'log', 'config', 'swap'];

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const parsed = parseArgs(rest);
  switch (cmd) {
    case 'setup':
      return setup(parsed);
    case 'doctor':
      return doctor(parsed);
    case 'up':
    case 'start':
      return up(parsed);
    case 'app':
      return app(parsed);
    case 'smoke':
      return smoke(parsed);
    case 'record':
      return record(parsed, rest);
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      say(HELP);
      return;
    default:
      if (CLI_COMMANDS.includes(cmd)) {
        return forward('cli.js', [cmd, ...rest]);
      }
      say(`Unknown command: ${cmd}`);
      say(HELP);
      process.exitCode = 1;
  }
}

main().catch(err => {
  if (!(err instanceof Stop)) {
    console.error(err);
  }
  process.exitCode = 1;
});
