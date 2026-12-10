#!/usr/bin/env node
// End-to-end check of each provider's swap routes: a local BWS (started with
// bws.config.js) in front of the mock (server.js). Each provider's cases
// (providers/<id>/smoke.js) make wallets in that BWS, play the mock's presets
// and check what BWS answers.
//
//   node smoke.js                     every provider, every case but the slow ones
//   node smoke.js --slow              the 25s / 35s timeout cases too
//   node smoke.js --provider moonpay  one provider
//   node smoke.js quote               only the cases whose name contains "quote"
const {BWS, MOCK, mockCall, Fail} = require('./smoke-kit');
const {PROVIDERS, provider: findProvider} = require('./providers');

const args = process.argv.slice(2);
const SLOW = args.includes('--slow');
const providerArg = args.indexOf('--provider');
const ONLY = providerArg >= 0 ? args[providerArg + 1] : undefined;
const FILTER = args.find((a, i) => !a.startsWith('--') && i !== providerArg + 1);

async function runProvider(p, totals) {
  const {prepare, cases} = require(p.smoke);
  const reset = () => mockCall('reset', {provider: p.id});
  console.log(`\n${p.title} (${p.upstream})`);
  let setup;
  try {
    setup = await prepare();
  } catch (err) {
    console.error(`  Could not set up its wallets in BWS at ${BWS}: ${err.message}`);
    console.error('  Start BWS with BWS_CONFIG_PATH=<this folder>/bws.config.js (see README.md)');
    process.exit(2);
  }
  console.log(`  ${setup.note}`);
  for (const [need, why] of Object.entries(setup.missing || {})) {
    console.log(`  this BWS lacks "${need}" (${why}): those cases are skipped`);
  }
  console.log('');

  for (const [name, run, opts = {}] of cases) {
    if (FILTER && !name.includes(FILTER)) {
      continue;
    }
    if (opts.slow && !SLOW) {
      continue;
    }
    const why = opts.needs && setup.missing?.[opts.needs];
    if (why) {
      totals.skipped++;
      console.log(`  skip  ${name}  (${why})`);
      continue;
    }
    await reset();
    const started = Date.now();
    try {
      await run();
      totals.passed++;
      console.log(`  ok    ${name}  (${Date.now() - started}ms)`);
    } catch (err) {
      totals.failed.push(`${p.id}: ${name}`);
      console.log(`  FAIL  ${name}\n      ${err instanceof Fail ? err.message : err.stack}`);
    }
  }
  await reset();
}

async function main() {
  try {
    await mockCall('state');
  } catch (err) {
    console.error(`The mock is not running at ${MOCK}: node server.js`);
    process.exit(2);
  }
  let providers;
  try {
    providers = ONLY ? [findProvider(ONLY)] : PROVIDERS;
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  const totals = {passed: 0, skipped: 0, failed: []};
  for (const p of providers) {
    await runProvider(p, totals);
  }
  const notes = [totals.skipped && `${totals.skipped} skipped`, !SLOW && 'slow cases not run: --slow'].filter(Boolean);
  console.log(`\n${totals.passed} passed, ${totals.failed.length} failed${notes.length ? ` (${notes.join('; ')})` : ''}`);
  totals.failed.forEach(f => console.log(`  ${f}`));
  process.exit(totals.failed.length ? 1 : 0);
}

main();
