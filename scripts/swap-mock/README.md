# Swap mock

A local stand-in for the services behind the app's swap providers. A local BWS
talks to it instead of the real ones, and a dev build of the app talks to that
BWS. You can then play every quote, error, action and status case on a simulator
or phone, with no real funds and no waiting on the real service.

Each provider lives in `providers/<id>/` and is served at `/<id>/api`. Today there
is one:

| Provider | Stands in for | Mock API | BWS service |
|---|---|---|---|
| `moonpay` (MoonPay Swap) | swaps.xyz | `:4010/moonpay/api` | `moonpaySwap` |

```
app (dev build) ──► local BWS :3232 ──► mock :4010/<provider>/api      control page: :4010/__mock
```

Commands that drive the mock act on one provider: `--provider <id>`, or the first
one when it is left out. `up`, `smoke` and `reset` with no `--provider` cover all of
them. [Adding a provider](#adding-a-provider) says what a new one needs.

## Quick start

You need Node 18+, git and a MongoDB on `127.0.0.1:27017` (see
[MongoDB](#mongodb) if you don't have one). From the app repo:

```sh
yarn swap-mock setup     # once: clones bitcore, installs it, builds BWS (a few minutes)
yarn swap-mock up        # starts the mock + BWS; leave it running, Ctrl-C stops both
```

In a second terminal:

```sh
yarn swap-mock app on    # points dev builds at the local BWS
yarn start --reset-cache    # then yarn ios / yarn android once, as it says
```

Open Swap in the app and pick the MoonPay offer. Every wallet on ETH, MATIC, ARB,
BASE, OP and SOL shows a balance, so a swap goes all the way through without funds.
To play a scenario:

```sh
yarn swap-mock providers           # the providers it serves
yarn swap-mock presets             # what there is (MoonPay's: the first provider)
yarn swap-mock set amount-too-low  # the next quote fails with a minimum
yarn swap-mock reset
```

or click one on http://127.0.0.1:4010/__mock (a tab per provider). When you are done, `Ctrl-C` the stack
and run `yarn swap-mock app off`.

If anything is off, `yarn swap-mock doctor` checks each prerequisite and says
what to run.

## Commands

| Command | What it does |
|---|---|
| `setup [--bitcore <dir>] [--ref <branch>\|--pr <n>] [--rebuild]` | Clones bitcore into `~/.cache/swap-mock/bitcore` (master), installs it with the Node its `.nvmrc` names (installing that through nvm if needed) and builds BWS. Run it again to update. `--bitcore` uses your own checkout instead, `--ref` / `--pr` build a branch or a bitcore PR. Warns when the BWS lacks a provider's service |
| `doctor` | Checks Node, the bitcore checkout and build, MongoDB, the ports and whether the app points at the local BWS |
| `up [--explorer mock\|offline\|real] [--step-ms 10000] [--app-fee-bps 100] [--to <chainId>=<address>] [--mock-port 4010] [--bws-port 3232] [--quiet]` | Starts the mock and BWS together and streams both logs. If either stops, the other is stopped too. Logs are also written under `~/.cache/swap-mock/logs` |
| `app on [--url <bws url>]` / `app off` / `app status` | Sets or removes `LOCAL_BWS_URL` in `.env.development.local`, adds the BWS origin to the native URL allowlists, lets Android send cleartext HTTP to `localhost`, and runs `adb reverse` on connected Android devices. `off` undoes only what `on` changed |
| `smoke [filter] [--slow] [--running] [--provider <id>]` | Starts a throwaway stack on ports 4011 / 3233 with its own database and runs every provider's smoke cases (or one provider's) against it. `--running` uses the stack `up` started instead |
| `providers`, `presets`, `set`, `custom`, `delay`, `swap`, `config`, `log`, `state`, `reset` | Drive the running mock, with `--provider <id>` (see [Playing scenarios](#playing-scenarios)) |
| `record [--provider <id>]` | Refreshes a provider's `fixtures/` from its live API. MoonPay's needs `SWAPS_XYZ_API_KEY` |

### How the app is pointed at the local BWS

`src/constants/config.ts` uses `LOCAL_BWS_URL` when it is set **and** the build is
a dev build (`__DEV__`). Release builds always use `bws.bitpay.com`, whatever the
env file says. The value is read when Metro bundles, which is why Metro needs
`--reset-cache` after `app on` / `app off`.

Native code only lets the app fetch URLs on its allowlist (`ALLOWED_URL_PREFIXES`
in the iOS project, `AllowedUrlPrefixes` in `AndroidManifest.xml`). `app on` adds
`http://localhost:3232/` to both. If they are still placeholders, it fills them from
`.env.development` first, as `yarn set-allowed-url-prefixes` does. Android also
refuses plain HTTP to `localhost` until `network_security_config.xml` allows it, so
`app on` flips that entry too. These native changes need one rebuild, and `app off`
puts them back. Don't commit any of the three files while the mock is on.

| Device | URL | What `app on` does |
|---|---|---|
| iOS simulator | `http://localhost:3232/bws/api` | Nothing more: the simulator shares the Mac's network |
| Android emulator or USB phone | the same | `adb reverse tcp:3232 tcp:3232` on every connected device. Run it again after reconnecting one |
| Phone over Wi-Fi | `app on --url http://<mac LAN IP>:3232/bws/api` | The same, with that origin in the allowlists. Android also needs cleartext HTTP allowed for that host |

### Explorer modes

BWS reads balances and sends transactions through a bitcore explorer. `up` picks
which:

| `--explorer` | What BWS talks to | Use it for |
|---|---|---|
| `mock` (default) | `explorer.js`, inside the mock, for ETH, MATIC, ARB, BASE, OP and SOL. The real explorer for the rest | Swapping in the app with no funds |
| `offline` | A closed port. BWS only logs the failed syncs | Smoke runs: their wallets never reach the real explorer |
| `real` | The real explorer | Real balances and real sends |

With `--explorer mock` (the default):

- Every wallet holds 1 ETH (or 1 of the chain's coin, 1000 MATIC, 10 SOL) and
  1000 of every token. Change them while it runs:
  `yarn swap-mock config explorer.balances.BASE 0.0001`, or for one token
  `yarn swap-mock config 'explorer.balances.BASE:0x8335…2913' 5` (the token address
  as the app sends it).
- Nothing is broadcast. `/tx/send` keeps the signed transaction and answers with
  its txid. The last 20 are in `GET /__mock/state` as `explorerSent`.
- An `approve()` sent through it sets the allowance BWS reads back, so the
  approval step of a token swap is followed by the swap itself.
- Fees, nonces, blocks and token details still come from the real explorer, so
  it needs the network.
- The app's history shows nothing: the mock keeps no transaction list. The swap
  status comes from the mock's `getStatus`, as before.

### MongoDB

BWS keeps its wallets in MongoDB: `bws-swap-mock` for `up`,
`bws-swap-mock-smoke` for `smoke` (`up --db <name>` picks another). Any MongoDB 4.4 or later works:

```sh
brew tap mongodb/brew && brew install mongodb-community && brew services start mongodb-community
# or
docker run -d --name swap-mock-mongo -p 27017:27017 mongo:4.4
```

Elsewhere, set `BWS_MONGO_URI=mongodb://host:port`.

## MoonPay (swaps.xyz)

BWS's `moonpaySwap` service calls swaps.xyz; with `bws.config.js` it calls
`/moonpay/api` on the mock instead, for both the `production` and `sandbox` envs
the app can send.

### What the mock answers

- **Quotes, actions and statuses** are built from the request. Amounts, tokens and
  decimals always match what the app asked for, and the app fee is the one BWS
  sends (`appFees`).
- **Every transaction it builds sends the funds back to the sender.** Signing one
  costs only the network fee, and with `--explorer mock` nothing is broadcast. XRP
  can't pay itself, so give it another address: `--to 999000346=r...`.
- **The chain and token lists** are real. They are recorded from swaps.xyz in
  `providers/moonpay/fixtures/`, and `record` refreshes them.
- **Statuses** go `pending → submitted → pending → success`, one step per
  `getStatus` call. With `--step-ms` they advance on a clock instead.

### Playing scenarios

Every command below takes `--provider <id>`. Left out, it means `moonpay`.

```sh
yarn swap-mock presets                              # every preset and its endpoints
yarn swap-mock set amount-too-low                   # on its first endpoint, until reset
yarn swap-mock set amount-too-low getAction --once
yarn swap-mock set paths-with-limits --min 0.01 --max 5
yarn swap-mock set http-500 getStatus --times 2
yarn swap-mock custom getQuote 418 '{"success":false}'
yarn swap-mock delay getQuote 5000
yarn swap-mock swap refunded                        # force the last swap's status
yarn swap-mock swap advance                         # move it one step on
yarn swap-mock swap restart                         # replay the status plan from its first step
yarn swap-mock config prices.BTC 100000
yarn swap-mock log 20                               # the last requests and the preset that answered them
yarn swap-mock reset            |  reset getQuote  |  reset --all   (no --provider: every provider; --all also forgets swaps and the log)
```

#### Presets

| Group | Presets | What BWS does with them |
|---|---|---|
| Catalogue | `tokenlist-fail`, `chainlist-fail`, `paths-empty`, `paths-with-limits` | Failures become a generic 400. Paths pass through |
| Business errors | `amount-too-low`, `amount-too-high`, plus `-200` variants (the same envelope on HTTP 200, which swaps.xyz also sends), `no-route`, `insufficient-liquidity`, `unsupported-pair` | 400 `MOONPAY_SWAP_ERROR`, with the swaps.xyz code and `minAmount` / `maxAmount` in `messageData` |
| Other errors | `unknown-code`, `http-500`, `empty-body`, `redirect-302`, `slow-35s` | Generic 400 ("Failed to get Moonpay Swap quote"…). BWS never follows the redirect |
| Slow | `slow-25s` | Passes BWS (30s timeout) but trips the app's 20s timeout |
| Quote content | `quote-missing-amountOut`, `fee-other-token` | Pass through: the app checks them |
| Action content | `action-no-txid`, `needs-approval`, `deposit-memo`, `deposit-memo-bad`, `mismatch-*` (amount, amountInMax, decimals, token, out-token, chainId, value, tx-shape) | Pass through: the app's action check must refuse each mismatch |
| Bridge fee | `native-bridge-fee`, `native-bridge-fee-always` | For a token source, BWS asks again without the bridges that want native value. With `-always` the first answer stands and the app refuses it |
| Registration | `register-reject`, `register-fail-twice` | 400 "Failed to register…". The second one recovers on the third call |
| Status | `status-success`, `-not-created`, `-completed`, `-refund`, `-failed`, `-expired`, `-stuck`, `-unowned`, `-no-status` | The plan is walked one `getStatus` at a time. `-unowned` puts another wallet's addresses on the status, and BWS refuses it |

### The smoke check

```sh
yarn swap-mock smoke                      # every provider, every case, a few seconds
yarn swap-mock smoke --slow               # plus the 25s / 35s timeout cases
yarn swap-mock smoke status               # only cases whose name contains "status"
yarn swap-mock smoke --provider moonpay   # one provider
```

For MoonPay it creates an ETH, a BTC and an unrelated ETH wallet in the local BWS. Then it
plays each preset and checks what BWS answers: status, error code and
`messageData`, the retry without native-fee bridges, and the ownership checks on
`getStatus` and `registerTxs`. If the BWS under test doesn't retry native-fee
bridges yet, those cases are reported as skipped rather than failed.

Requests are signed with the app's own BWC but sent with `fetch`, so the check sees
the raw BWS answer rather than what BWC makes of it.

### What the smoke run found

- **`html-body`**: a 200 with an HTML page reaches the app as a string where a
  quote should be. BWS asks `request` for JSON. When the body doesn't parse, it
  stays a string, and nothing in BWS checks for an object. swaps.xyz isn't known
  to send that, but BWS could refuse a body that isn't an object rather than
  leave the check to the app.
- **BWC and `messageData`**: the BWC in the app (11.11.3) has no
  `MOONPAY_SWAP_ERROR` error class. It turns the error into
  `Error("MOONPAY_SWAP_ERROR: <message>")` and drops `messageData`.
  `getMoonpaySwapError` then shows the generic message, without the minimum or
  maximum. `smoke.js` reads the raw BWS answer, so it checks what BWS sends, not
  what the app receives.

## Adding a provider

1. Make `providers/<id>/index.js`. `providers/index.js` lists what it exports:
   its endpoints and presets, `createHandlers` / `handle` to answer a call,
   `bws({api, appFeeBps})` for the BWS config that points its service at `api`,
   `bwsService` (the compiled BWS file it needs) and `smoke` (its cases).
   `providers/moonpay/` is the model to copy.
2. Add it to `PROVIDERS` in `providers/index.js`.
3. Write its smoke cases in `providers/<id>/smoke.js`, with the helpers in
   `smoke-kit.js` (`mockFor('<id>')`, `makeWallet`, `post`, `check`).

The server mounts it at `/<id>/api`, `bws.config.js` merges its `bws()` in,
`cli.js` and the control page reach it with `--provider <id>`, `smoke` runs its
cases and `setup` warns when the BWS lacks its service. Nothing else changes.

## Running the pieces by hand

`yarn swap-mock` only starts these; each still runs on its own:

```sh
node scripts/swap-mock/server.js [--port 4010] [--app-fee-bps 100] [--step-ms 10000] [--to <chainId>=<address>]

cd <bitcore>/packages/bitcore-wallet-service
BWS_CONFIG_PATH=<app>/scripts/swap-mock/bws.config.js BITCORE_CONFIG_PATH= \
  EXPLORER=mock node ts_build/src/bws.js        # or MOCK_OFFLINE=1, or neither for the real explorer

BWS_URL=http://127.0.0.1:3232/bws/api node scripts/swap-mock/smoke.js [--provider <id>]
```

`bws.config.js` reads `BWS_PORT`, `BWS_MONGO_URI`, `BWS_DB`, `MOCK_URL`,
`MOCK_APP_FEE_BPS`, `EXPLORER` and `MOCK_OFFLINE`. `smoke.js` reads `BWS_URL`,
`MOCK_URL` and `BWC_PATH`. `cli.js` reads `MOCK_URL` / `MOCK_PORT` and
`MOCK_PROVIDER`. The launcher reads `BITCORE_DIR` (your own checkout), `BWS_NODE`
(a Node binary for BWS) and `SWAP_MOCK_HOME` (instead of `~/.cache/swap-mock`; a
`~/.cache/moonpay-swap-mock` from before providers/ is still used if it is there).

## Files

| File | What it is |
|---|---|
| `run.js` | The launcher behind `yarn swap-mock` |
| `server.js` | The mock: every provider at `/<id>/api`, and the control routes at `/__mock` |
| `explorer.js` | The stand-in bitcore explorer for `--explorer mock` |
| `cli.js` | Controls a running mock |
| `bws.config.js` | BWS config: the shared parts, plus each provider's `bws()` |
| `smoke.js` | Runs each provider's smoke cases |
| `smoke-kit.js` | What smoke cases share: BWC wallets, signed requests, mock control |
| `providers/index.js` | The provider list, and what a provider exports |
| `providers/moonpay/` | MoonPay: `handlers.js` (swaps.xyz answers), `presets.js`, `smoke.js`, `record.js`, `fixtures/` |

The mock, CLI and smoke check have no dependencies beyond Node 18. Only BWS needs
the bitcore install.
