/**
 * WA1 part 4 · plays the rehearsal package through in the Safari of an iPhone simulator. There is no flight mode and no hand that taps, so
 * the server on the same machine goes away instead, and the pages report to a second port and do what it answers (`drive` in
 * `rehearsal/app.ts`; the start page gets the few lines of `START` from this server, its own code stays as it is).
 *
 *   node run.mjs --device ios  --old alt --next neu [--shots <folder>]      on a Mac with Xcode, see `ios.yml`
 *   … --blind      in Edge: the worker cannot read a stored CryptoKey, as in Safari (WA2, 2026-12-29)
 *   node tools/web/ios/run.mjs --device edge --old dist-web-probe --next dist-web-probe-next    the same steps in Edge, to check this file
 */
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE, BLIND, serve } from '../serve.mjs';

const option = (name) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
};
const [device, OLD, NEXT, shots] = ['--device', '--old', '--next', '--shots'].map(option);
if (!['ios', 'edge'].includes(device) || !OLD || !NEXT) throw new Error('--device ios|edge --old <Ordner> --next <Ordner>');
if (shots) mkdirSync(shots, { recursive: true });
const PORT = 5210;
const PASSWORD = 'nur-zum-testen';
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** An iPhone of the newest iOS the machine has. */
function simulator() {
  const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', maxBuffer: 1e8 });
  const { devices } = JSON.parse(simctl('list', 'devices', 'available', '-j'));
  const versionOf = (runtime) => (/iOS-(\d+)-(\d+)/.exec(runtime) ?? [0, 0, 0]).slice(1).map(Number);
  const [runtime, phones] = Object.entries(devices)
    .map(([name, list]) => [name, list.filter((one) => one.name.startsWith('iPhone'))])
    .filter(([name, list]) => name.includes('iOS') && list.length > 0)
    .sort(([a], [b]) => versionOf(b)[0] - versionOf(a)[0] || versionOf(b)[1] - versionOf(a)[1])[0] ?? [];
  if (!phones) throw new Error('Kein iPhone-Simulator vorhanden');
  const { udid, name } = phones[0];
  console.log(`${name}, ${runtime.split('.').at(-1)}`);
  simctl('boot', udid);
  simctl('bootstatus', udid, '-b');
  return {
    // a Mac just started may take longer than simctl waits for Safari
    open: async (url) => {
      for (let i = 1; ; i++) {
        try { return void simctl('openurl', udid, url); } catch (error) { if (i === 4) throw error; }
        await sleep(10_000);
      }
    },
    quit: async () => {
      // Safari writes to disk a moment later
      await sleep(3000);
      try { simctl('terminate', udid, 'com.apple.mobilesafari'); } catch { /* not running */ }
      await sleep(2000);
    },
    shot: (file) => void simctl('io', udid, 'screenshot', file),
    end: () => void simctl('shutdown', udid),
  };
}

async function edge() {
  const { dropProfile, launch, newProfile } = await import('../browser.mjs');
  const profile = newProfile();
  const agent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  let page = null;
  return {
    open: async (url) => { page ??= await launch(profile, { language: 'en-US', agent, touch: true }); await page.go(url); },
    quit: async () => { await page?.close(); page = null; },
    shot: async (file) => writeFileSync(file, await page.shot()),
    end: async () => { await page?.close(); dropProfile(profile); },
  };
}

/**
 * Put before the worker's own code. With --blind a stored CryptoKey comes back empty, as Safari does it; `diag.json` tells what the
 * worker can read, for the report of a failure.
 */
const WORKER = `${process.argv.includes('--blind') ? BLIND : ''}
addEventListener('fetch', (event) => {
  if (!event.request.url.endsWith('/diag.json')) return;
  event.stopImmediatePropagation();
  const slot = (name) => new Promise((done) => {
    const r = indexedDB.open('sas-web');
    r.onerror = () => done('db: ' + r.error);
    r.onsuccess = () => {
      const g = r.result.transaction('state').objectStore('state').get(name);
      g.onerror = () => done('get: ' + g.error);
      g.onsuccess = () => { r.result.close(); const v = g.result; done(v ? Object.entries(v).map(([k, x]) => k + ':' + Object.prototype.toString.call(x)).join(' ') : String(v)); };
    };
  });
  event.respondWith((async () => new Response(JSON.stringify({ key: await slot('key'), active: await slot('active'), raw: await slot('raw') })))());
});
`;

const START = `<script>(async () => {
  const el = (id) => document.getElementById(id);
  const seen = (id) => !!el(id) && !el(id).hidden;
  for (;;) {
    const state = { page: 'start', run: location.hash, home: seen('iphone'), form: seen('form'), problem: seen('problem') ? el('problem').textContent : '', busy: el('open').disabled };
    if (state.problem) state.worker = [!!navigator.serviceWorker.controller, await fetch('diag.json').then((r) => r.json()).catch(String)];
    const told = await fetch('http://localhost:${PORT + 1}/', { method: 'POST', body: JSON.stringify(state) }).then((r) => r.json(), () => ({}));
    if (told.do === 'anyway') el('anyway').click();
    if (told.type) { el('password').value = told.type; el('open').click(); }
    await new Promise((done) => setTimeout(done, 300));
  }
})()</script>`;

/** The page of the present run, as it last told; an old tab the browser opens again carries another number. */
let seen = null;
let order = null;
let run = '';
const control = createServer((request, response) => {
  let body = '';
  request.on('data', (part) => { body += part; });
  request.on('end', () => {
    let answer = {};
    try {
      const told = JSON.parse(body);
      if (told.run === run) {
        seen = told;
        if (order) [answer, order] = [order, null];
      }
    } catch { /* a preflight or a broken request */ }
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
  });
});
await new Promise((done) => control.listen(PORT + 1, 'localhost', done));

let failed = 0;
const check = (what, ok, more = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok    ' : 'FEHLER'} ${what}${more === '' ? '' : ` · ${more}`}`);
};
async function until(what, test, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (seen && test(seen)) return seen;
  throw new Error(`Nicht eingetreten: ${what}. Zuletzt gemeldet: ${JSON.stringify(seen)}`);
}
const tell = async (what) => {
  order = what;
  for (let i = 0; order; i++) {
    if (i > 300) throw new Error(`Die Seite holt sich den Auftrag nicht ab: ${JSON.stringify(what)}`);
    await sleep(100);
  }
  // what it reports from here on is after the order
  seen = null;
};

let server = null;
let left = Infinity;
const online = async (folder) => {
  await offline();
  server = await serve(folder, PORT, (path) => !path.startsWith('p/') || left-- > 0, (path, body) =>
    path === 'index.html' ? String(body).replace('</body>', () => `${START}</body>`) : path === 'sw.js' ? `${WORKER}${body}` : body);
};
const offline = async () => {
  if (!server) return;
  await new Promise((done) => { server.close(done); server.closeAllConnections(); });
  server = null;
};
const phone = device === 'ios' ? simulator() : await edge();
let picture = 0;
const shot = async (name) => { if (shots) await phone.shot(join(shots, `${++picture}-${name}.png`)); };
let runs = 0;
const open = async () => {
  seen = null;
  run = `#lauf-${++runs}`;
  await phone.open(`http://localhost:${PORT}${BASE}${run}`);
};
const app = (what) => until(what, (page) => page.page === 'app' && page.checked, 180_000);
const whole = (page) => page.total === 200 && page.good === page.total;

try {
  await online(OLD);
  await open();
  await until('die Startseite', (page) => page.home || page.form, 120_000);
  check('Startseite: zuerst die Schritte zum Home-Bildschirm', seen.home && !seen.form);
  await shot('start');
  await tell({ do: 'anyway' });
  await until('das Passwortfeld', (page) => page.form);
  await tell({ type: 'falsch' });
  const wrong = await until('falsches Passwort wird erklärt', (page) => page.problem && !page.busy);
  check('falsches Passwort wird erklärt', /password|Passwort/.test(wrong.problem), wrong.problem);
  const begun = Date.now();
  await tell({ type: PASSWORD });
  const first = await app('die App öffnet sich');
  check('richtiges Passwort: App offen, alles lesbar', whole(first) && first.version === '1', `${first.good} von ${first.total}, ${Math.round((Date.now() - begun) / 1000)} s`);
  check('Gerät erkannt', first.device === 'iphone', first.device);
  await shot('app');
  for (const points of [1, 2, 3]) {
    await tell({ do: 'point' });
    await until(`${points} Punkte`, (page) => page.points === points);
  }

  await phone.quit();
  await offline();
  await open();
  const alone = await app('Neustart ohne Netz');
  check('Neustart ohne Netz: App da, alles lesbar, Figur da', whole(alone) && alone.points === 3, `${alone.good} von ${alone.total}, ${alone.points} Punkte`);
  await shot('ohne-netz');

  await phone.quit();
  left = 5;
  await online(NEXT);
  await open();
  await app('Start mit Netz');
  await tell({ do: 'update' });
  const broken = await until('der Abbruch wird erklärt', (page) => page.says.startsWith('Keine Verbindung'));
  check('Update abgebrochen: erklärt, alte Fassung gilt weiter', broken.version === '1', broken.says);
  left = Infinity;
  await tell({ do: 'update' });
  await until('die neue Fassung', (page) => page.version === '2', 180_000);
  const next = await app('die neue Fassung ist geprüft');
  check('Update: neue Fassung, alles lesbar, Figur da', whole(next) && next.points === 3, `${next.good} von ${next.total}, ${next.points} Punkte`);
  await shot('update');

  await phone.quit();
  await offline();
  await open();
  const last = await app('Neustart der neuen Fassung ohne Netz');
  check('danach Neustart ohne Netz: neue Fassung, Figur da', whole(last) && last.version === '2' && last.points === 3);
} catch (error) {
  check('Ablauf', false, String(error));
  try { await shot('fehler'); } catch { /* the check has failed anyway */ }
} finally {
  await phone.end();
  await offline();
  control.close();
  control.closeAllConnections();
}
console.log(failed ? `${failed} Fehler` : 'alles in Ordnung');
process.exitCode = failed ? 1 : 0;
