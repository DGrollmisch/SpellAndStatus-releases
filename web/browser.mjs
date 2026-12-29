/**
 * WA1: a browser of its own for checks of the web version: an installed Edge or Chrome without a window, with an empty
 * profile in the temp folder. The preview pane of the desktop app loads no service workers. The profile outlives
 * `close()`, so a second `launch(profile)` is a real restart of the browser; `tab()` opens a second page beside the first.
 * `agent`, `touch` and `before` (a script run ahead of every page) let it pass for a phone; it stays the engine of Chrome.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLACES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
];
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const newProfile = () => mkdtempSync(join(tmpdir(), 'sas-web-'));
export const dropProfile = (profile) => rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

export async function launch(profile, { language = 'de-DE', width = 375, height = 812, agent, touch = false, before } = {}) {
  const program = PLACES.find((path) => existsSync(path));
  if (!program) throw new Error('Kein Chrome oder Edge gefunden');
  const portFile = join(profile, 'DevToolsActivePort');
  rmSync(portFile, { force: true });
  const child = spawn(program, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--lang=${language}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', 'about:blank',
  ], { stdio: 'ignore' });
  const gone = new Promise((done) => child.once('exit', done));
  for (let i = 0; !existsSync(portFile) || !readFileSync(portFile, 'utf8').includes('\n'); i++) {
    if (i > 100) throw new Error('Der Browser startet nicht');
    await sleep(100);
  }
  const port = readFileSync(portFile, 'utf8').split('\n')[0];
  const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((target) => target.type === 'page');
  const first = await connect(page, { language, width, height, agent, touch, before });
  return {
    ...first,
    tab: async () => connect(await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json(), { language, width, height, agent, touch, before }),
    close: async () => {
      await first.send('Browser.close').catch(() => {});
      await gone;
    },
  };
}

async function connect(page, { language, width, height, agent, touch, before }) {
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });

  let last = 0;
  const waiting = new Map();
  const errors = [];
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const { done, fail } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) fail(new Error(message.error.message)); else done(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') {
      const { text, exception } = message.params.exceptionDetails;
      errors.push(exception?.description ?? text);
    }
  };
  const send = (method, params = {}) => new Promise((done, fail) => {
    waiting.set(++last, { done, fail });
    socket.send(JSON.stringify({ id: last, method, params }));
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
  if (agent) await send('Emulation.setUserAgentOverride', { userAgent: agent, acceptLanguage: language });
  if (touch) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  if (before) await send('Page.addScriptToEvaluateOnNewDocument', { source: before });
  await send('Emulation.setLocaleOverride', { locale: language }).catch(() => {});

  const run = async (code) => {
    const answer = await send('Runtime.evaluate', { expression: `(async () => (${code}))()`, awaitPromise: true, returnByValue: true });
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
    return answer.result.value;
  };
  return {
    errors,
    send,
    run,
    go: (url) => send('Page.navigate', { url }),
    /** Until `code` is true; a page that is just being replaced counts as „not yet“. */
    until: async (code, what, ms = 20_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
        if (await run(code).catch(() => false)) return;
      }
      throw new Error(`Nicht eingetreten: ${what}. Auf der Seite: ${await run('document.body.innerText.slice(0, 300)').catch(() => '?')}`);
    },
    shot: async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'),
  };
}
