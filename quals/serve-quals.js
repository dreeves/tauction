// Quals for serve.py: it must mimic GitHub Pages, i.e., serve real files
// normally and answer any miss with 404.html (status 404) so the reload
// journey covered in frontend-quals.js works locally.
//
// Replicata of the original bug: `python3 -m http.server`, load /, app.js
// rewrites the URL to /tau, reload. Expectata: the app again. Resultata:
// a bare "Error code: 404" page, because the stock server has no /tau.
//
// Run: node quals/serve-quals.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const PORT = 8377;
const BASE = 'http://localhost:' + PORT;

let passed = 0;
function ok(cond, label) {
  if (!cond) { console.error('FAIL: ' + label); process.exit(1); }
  passed++;
}

(async () => {
  // (The old index/404 parity rule retired 2026-08-12 with the tracked
  // mirror itself: there is no sync-404 script to keep out of the qual
  // command, because there is nothing left to sync. Pages derives its
  // 404 file at publish time; serve.py answers misses from index.html
  // directly. What used to be a thing to remember is now unreachable.)
  const pkg = JSON.parse(
    fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  ok(pkg.scripts['sync-404'] === undefined,
     'no sync-404 script survives: the mirror it maintained is gone,'
     + ' so the step cannot be forgotten');
  ok(!fs.existsSync(path.join(REPO, '404.html')),
     'and no tracked 404.html either — a derived artifact does not'
     + ' live in the repo waiting to drift');

  /* THE ERA GUARD (dreev-ratified 2026-08-06). Replicata: npm run
     deploy with the schema refactor committed but never pushed —
     clasp shipped the new Code.gs while Pages kept serving the old
     page, and every visitor ate ERROR2157 until the push, hint
     pointing backwards. Expectata: the deploy refuses up front
     unless the tree it ships is the era the site serves — no dirty
     tracked files, nothing untracked under apps-script/ (clasp
     would ship bytes no commit pins), HEAD contained in
     origin/main. Push-then-deploy is the enforced order; the
     transient window that leaves is the one the ERROR2157 hint
     names. eraGuard is the pure verdict over git's own facts
     (porcelain text + ancestry bit), so these scenes need no repo. */
  const { eraGuard, serverHash, alreadyShipped } =
    require(path.join(REPO, 'deploy.js'));

  /* THE DEPLOY STAMP (dreev-ratified 2026-08-06): npm run deploy
     short-circuits when apps-script/ is byte-identical to the last
     successfully smoked deploy — the habit-deploy after a
     frontend-only change was spending the whole quals+clasp+smoke
     cycle re-shipping unchanged server bytes. A missing or
     mismatched stamp always deploys (the safe direction): the stamp
     can only suppress re-shipping bytes it just shipped, never a
     real change. */
  const mapA = { 'Code.gs': 'alpha', 'appsscript.json': '{}' };
  ok(serverHash(mapA)
       === serverHash({ 'appsscript.json': '{}', 'Code.gs': 'alpha' }),
     'the server hash is content-addressed: file order cannot move'
     + ' it');
  ok(serverHash(mapA)
       !== serverHash({ 'Code.gs': 'alpha!', 'appsscript.json': '{}' })
     && serverHash(mapA) !== serverHash({ 'Code.gs': 'alpha' }),
     'any changed byte — or a whole missing file — moves the hash');
  ok(alreadyShipped(serverHash(mapA),
       serverHash(mapA) + '\n2026-08-06T00:00:00.000Z\n'),
     'a matching stamp short-circuits: those exact bytes are already'
     + ' live');
  ok(!alreadyShipped(serverHash(mapA), 'deadbeef\nwhenever\n')
     && !alreadyShipped(serverHash(mapA), null),
     'a mismatched or missing stamp deploys — skipping only ever'
     + ' suppresses a re-ship, never a change');
  ok(eraGuard('', true) === null,
     'a clean, pushed tree deploys: the guard stands aside');
  ok(typeof eraGuard(' M app.js\n', true) === 'string'
     && eraGuard(' M app.js\n', true).includes('app.js'),
     'a dirty tracked file refuses the deploy, naming the file');
  ok(typeof eraGuard('?? apps-script/scratch.js\n', true) === 'string'
     && eraGuard('?? apps-script/scratch.js\n', true)
          .includes('apps-script/scratch.js'),
     'an untracked file under apps-script/ refuses: clasp would ship'
     + ' bytes no commit pins');
  ok(eraGuard('?? notes.txt\n', true) === null,
     'an untracked file elsewhere ships nowhere: no refusal');
  ok(typeof eraGuard('', false) === 'string'
     && eraGuard('', false).includes('ush'),
     'a clean tree ahead of origin/main refuses: push, THEN deploy');
  ok(typeof eraGuard(' M app.js\n', false) === 'string',
     'dirty and unpushed refuses too');

  // fail LOUD if a stale server squats the port: the spawn below
  // would die silently on EADDRINUSE and we'd interrogate a zombie
  // (it happened: a crashed run's leftover served pre-fix bytes)
  try {
    await fetch(BASE + '/', { method: 'HEAD' });
    console.error('FAIL: port ' + PORT + ' is already serving —'
      + ' kill the stale server (lsof -i :' + PORT + ') and rerun');
    process.exit(1);
  } catch (e) { /* connection refused = port free, good */ }
  const server = spawn('python3', [path.join(REPO, 'serve.py'), String(PORT)],
                       { stdio: 'ignore' });
  // a FAILING run exits via process.exit, which skips finally — the
  // orphaned server then squats the port for every later run (the
  // pre-flight guard catches it; this prevents it)
  process.on('exit', () => { try { server.kill(); } catch (e) {} });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { await fetch(BASE + '/', { method: 'HEAD' }); up = true; }
      catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    ok(up, 'serve.py came up on port ' + PORT);

    const index = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
    for (const url of ['/', '/index.html']) {
      const r = await fetch(BASE + url);
      ok(r.status === 200 && (await r.text()) === index, 'GET ' + url + ' serves index.html');
    }

    let r = await fetch(BASE + '/style.css');
    ok(r.status === 200, 'real files still served');
    // Replicata: GET the stylesheet and continue after checking its headers.
    // Expectata: the file arrives in full. Resultata: an unread body could
    // stall undici's parser until the dev server closed the connection.
    ok(await r.text() === fs.readFileSync(path.join(REPO, 'style.css'), 'utf8'),
       'GET /style.css serves the complete source stylesheet');
    ok(r.headers.get('cache-control') === 'no-store',
       'a dev server never lies about freshness: no-store on every'
       + " response (Chrome's heuristic caching served dreev"
       + ' hour-stale CSS)');

    r = await fetch(BASE + '/tau');
    ok(r.status === 404, 'GET /tau is 404 (same status as GitHub Pages)');
    ok((await r.text()) === index,
       'GET /tau serves index.html verbatim — the miss IS the app, with'
       + ' no mirror in between to fall out of date');

    r = await fetch(BASE + '/no/such/file.png');
    ok(r.status === 404 && (await r.text()).includes('id="slug"'),
       'arbitrary misses serve the app too');

    /* THE BURST (2026-12-01). Replicata: Chrome 158 loads the app
       from serve.py — index.html, style.css, four vendor scripts,
       stringles.js, app.js, font, icons — over a burst of parallel
       connections, several browser contexts at once in the story
       suite. Expectata: every file arrives. Resultata: socketserver's
       default listen backlog is 5; macOS refuses or resets the
       overflow, so a page now and then lost stringles.js or app.js
       (ERR_CONNECTION_RESET / ERR_SOCKET_NOT_CONNECTED), died on
       "needNameTip is not defined", and the story suite went red at
       a different scene every run (6 of 30 reload loops). Fresh
       sockets on purpose (agent: false): a pooled client would
       queue politely and never exercise the backlog. */
    const http = require('http');
    const get = (p) => new Promise((res) => {
      const req = http.get({ host: 'localhost', port: PORT, path: p,
                             agent: false }, (rs) => {
        rs.resume();
        rs.on('end', () => res(rs.statusCode));
        rs.on('error', (e) => res(e.code));
      });
      req.on('error', (e) => res(e.code));
    });
    const burst = [];
    for (let round = 0; round < 3; round++) {
      burst.push(...await Promise.all(Array.from({ length: 64 },
        (_, i) => get(i % 2 ? '/style.css' : '/app.js'))));
    }
    const dropped = burst.filter((s) => s !== 200);
    ok(dropped.length === 0,
       'a burst of 64 simultaneous connections is answered in full,'
       + ' three rounds running (dropped: ' + dropped.length + ' — '
       + [...new Set(dropped)].join(', ') + ')');

    console.log('serve-quals: all ' + passed + ' assertions passed');
  } finally {
    server.kill();
  }
})().catch((e) => { console.error(e); process.exit(1); });
