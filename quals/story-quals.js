// Story quals: complete user journeys in REAL headless Chrome, served by the
// real serve.py, backed by the real Code.gs logic (network calls to the API
// are intercepted and answered by fake-gas in-process). jsdom does no layout
// and no navigation, so this suite is what catches "human clicks around and
// it's broken" bugs: dead-end 404s, clipped tooltips, horizontal overflow,
// and enter-to-submit in the row editor (the editor's real keydown wiring).
//
// Screenshots land in quals/screenshots/ (gitignored) for eyeballing.
//
// Run: node quals/story-quals.js   (needs Chrome or Chromium installed)
'use strict';
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');
const jsQR = require('jsqr');
const makeGas = require('./fake-gas');

const REPO = path.join(__dirname, '..');
const PORT = 8379;
const BASE = 'http://localhost:' + PORT;
const SHOTS = path.join(__dirname, 'screenshots');

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));

const BASE_URL_FOR_QUAL = BASE;  // the QR/share URL is origin-based

// hasTouch (dreev's 8b go, 2026-08-10): the phone viewport now
// EMULATES TOUCH, so (pointer: coarse) matches and the touch-
// ergonomics block — 44px targets, 16px inputs, the whole layer —
// finally renders in phone captures and geometry asserts. (NARROW
// stays fine-pointer on purpose: it probes the narrow-desktop
// case, whose layout ruling is dreev's pending 320px call.)
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2,
                hasTouch: true };
const NARROW = { width: 320, height: 844, deviceScaleFactor: 2 };
const DESKTOP = { width: 1200, height: 800 };


let passed = 0;
function ok(cond, label) {
  if (!cond) { console.error('FAIL: ' + label); process.exit(1); }
  passed++;
}

const gas = makeGas();
// Copy derived from stringles.js, same as the frontend suite does
// (the server refuses in CODES; stringles renders every refusal's
// words — and the one refusal pinned here is the client's own
// pre-wire objection anyway)
const STR = new Function(
  fs.readFileSync(path.join(REPO, 'stringles.js'), 'utf8')
  + '; return { bidTooLongBanner, submitCopy, missedGavelBanner,'
  + ' revealCopy, staleVersionBanner };')();

// Answer any request to the deployed API URL with the local Code.gs
// logic; write ops can be artificially delayed for in-flight-race
// quals, and reads too (readDelay) — the live API takes 2-3s a call,
// and the fresh-URL dead-screen regression hid in exactly that gap
let opDelay = 0;
let readDelay = 0;
// Cold-load scenes release scripts one at a time to inspect each paint.
const hold = (until) => (req) => until.then(() => req.continue());
async function bridge(page, routes) {
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.url().includes('ipwho.is')) {  // geo fixture: no network
      return req.respond({ status: 200, contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ city: 'Portland', region_code: 'OR' }) });
    }
    // the CSV pulse (2026-08-06): the sheet's gviz face, served from
    // the fake's pulse tab in the gviz headers=1 shape
    if (req.url().includes('/gviz/tq')) {
      const rows = gas.__ss.sheets.pulse ? gas.__ss.sheets.pulse.data : [];
      const line = rows[1] ? '\n"' + rows[1][0] + '"' : '';
      return req.respond({ status: 200, contentType: 'text/csv',
        headers: { 'access-control-allow-origin': '*' },
        body: '"wver"' + line });
    }
    if (!req.url().startsWith('https://script.google.com/')) {
      const intercept = routes[new URL(req.url()).pathname];
      return intercept ? intercept(req) : req.continue();
    }
    const q = req.method() === 'POST'
      ? JSON.parse(req.postData())
      : Object.fromEntries(new URL(req.url()).searchParams);
    const wait = ['add', 'remove', 'claim', 'release', 'bid', 'reveal',
                  'describe', 'archive'].includes(q.action) ? opDelay
                                                            : readDelay;
    const body = JSON.stringify(gas.handle(q));
    setTimeout(() => req.respond({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: body,
    }), wait);
  });
}

async function makePage(browser, viewport, routes = {}) {
  const context = await browser.createBrowserContext();  // fresh localStorage
  // puppeteer's overridePermissions can't grant clipboard access in
  // headless; CDP can — and it must target this page's own context
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Browser.grantPermissions', {
    origin: BASE,
    browserContextId: context.id,
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
  });
  const page = await context.newPage();
  await page.setViewport(viewport);
  // the zero-page-errors NET: any uncaught exception in any story
  // flow — even one no assert happens to notice — fails the suite
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await bridge(page, routes);
  return page;
}
const pageErrors = [];

const text = (page, sel) =>
  page.$eval(sel, (e) => e.textContent).catch(() => null);

async function shoot(page, name) {
  await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true });
}

// Add a person via the ledger's + row
async function addName(page, snym) {
  await page.type('#roster-input', snym);
  await page.keyboard.press('Enter');
}

// No waiting for pending ops here, deliberately: keyed node reuse means
// a render can never destroy the element mid-gesture, so clicking and
// typing straight through in-flight op acks must just work.

// Claim a row as yourself via its star, then wait for the editor
async function claimRow(page, snym) {
  await page.click('.tile[data-snym="' + snym + '"] .tu');
  await page.waitForSelector('.tile.mine .rebid textarea');
}

// Type a bid into your row and submit it the way a human does: Enter.
// (The editor's Enter keydown — a wrapping textarea gets no implicit
// form submission — exercised in a real browser.)
async function bid(page, bidText) {
  await page.type('.tile.mine .rebid textarea', bidText);
  await page.keyboard.press('Enter');
}


(async () => {
  ok(CHROME, 'found a Chrome/Chromium binary');
  fs.mkdirSync(SHOTS, { recursive: true });
  // fail LOUD if a stale server squats the port (see serve-quals:
  // a silent EADDRINUSE means testing a zombie's stale bytes)
  try {
    await fetch(BASE + '/');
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
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  try {
    // Edit only the caption and withhold app.js. The first visible caption
    // should show those exact characters, including CSS punctuation.
    // A copy embedded in the HTML kept showing the previous words.
    {
      const edited = 'A & B < C "D" </style> \\ Ω';
      const copy = fs.readFileSync(path.join(REPO, 'stringles.js'), 'utf8')
        .replace(/\bneedNameTip\b/g, 'previousNeedNameTip')
        + '\nconst needNameTip = ' + JSON.stringify(edited) + ';';
      const page = await makePage(browser, DESKTOP, {
        '/stringles.js': req => req.respond({ contentType: 'text/javascript', body: copy }),
        '/app.js': req => req.abort(),
      });
      await page.goto(BASE + '/', { waitUntil: 'load' });
      const cdp = await page.createCDPSession();
      const { documents, strings } = await cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
      ok(documents[0].layout.text.some(i => strings[i] === edited),
         'a stringles-only edit paints its exact caption before app.js arrives');
      await page.close();
    }
    // Replicata: load pre-nameplate HTML with the current script, or remove
    // the required heading from the current page. Expectata: stop before
    // wiring controls and tell the visitor to refresh. Resultata: both
    // silently used the old name field and let the auction continue.
    {
      const old = (rev, file) => execFileSync('git', ['show', rev + ':' + file], { cwd: REPO });
      const october = 'e639345', december = '5b84883';
      const oldPage = old(october, 'index.html');
      const broken = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8')
        .replace(/<h1 id="nameplate"[^>]*><\/h1>/, '');
      for (const [label, markup, rev, oldCopy] of [
        ['old page', oldPage], ['old page and copy', oldPage, october, october],
        ['previous page with a heading', old(december, 'index.html'), december],
        ['damaged current page', broken],
      ]) {
        let stale, api;
        const hits = new Set();
        // The stale page gets today's app. On refresh, unversioned assets
        // can still come from the browser's cache.
        const html = req => stale ? req.respond({ contentType: 'text/html', body: markup }) : req.continue();
        const cached = (file, contentType, initial) => req => {
          const version = stale ? initial : rev;
          if (!version || new URL(req.url()).search) return req.continue();
          hits.add(file);
          return req.respond({ contentType, body: old(version, file) });
        };
        const page = await makePage(browser, PHONE, { '/': html, '/cachemix': html,
          '/stringles.js': cached('stringles.js', 'text/javascript', oldCopy),
          '/style.css': cached('style.css', 'text/css', oldCopy), '/app.js': cached('app.js', 'text/javascript'),
        });
        page.on('request', req => { if (req.url().startsWith('https://script.google.com/')) api++; });
        const message = () => page.$eval('#banner-msg', el => el.checkVisibility() && el.innerText);
        for (const route of ['/', '/cachemix']) {
          stale = true;
          api = 0;
          const url = BASE + route + '?cachequal=1';
          await page.goto(url, { waitUntil: 'networkidle0' });
          ok(await message() === STR.staleVersionBanner
             && await page.$$eval('#banner :is(button, a[href])', els => els.every(el => !el.checkVisibility())),
             label + ' shows the exact refresh instruction as a plain, persistent notice on ' + route);
          await page.$eval('#help', el => el.click());
          ok(!await page.$eval('#help-dlg', el => el.open) && api === 0
             && await message() === STR.staleVersionBanner,
             label + ' keeps the notice visible and refuses before wiring controls or contacting the auction');
          stale = false;
          hits.clear();
          await page.reload();
          await page.click('#help');
          ok(!hits.has('app.js') && page.url() === url && await page.$eval('#help-dlg', el => el.open)
             && !await page.$eval('#banner', el => el.checkVisibility()),
             label + ' recovers on the same URL when the visitor refreshes in the browser');
          await page.keyboard.press('Escape');
          if (route === '/') {
            await page.type('#slug', 'cachemix');
            await page.click('#namego');
            await page.waitForFunction(() => location.pathname === '/cachemix');
          }
          const names = await page.$$eval('#slug, #nameplate', els =>
            els.filter(el => el.checkVisibility()).map(el => el.value ?? el.textContent));
          ok(names.length === 1 && names[0] === 'cachemix', label + ' shows its name once after refresh on ' + route);
        }
        await page.close();
      }
    }
    /* ================= Story 1: Alice starts an auction ================
       On her phone, Alice hits the bare domain, gets a fresh auction,
       reloads (no dead end!), names the participants on the ledger,
       claims her row, bids in place, reloads again, and everything is
       still there. */
    const alice = await makePage(browser, PHONE);
    await alice.goto(BASE + '/', { waitUntil: 'networkidle0' });
    await alice.waitForSelector('#tiles');
    ok(await alice.evaluate(() => location.pathname === '/'
       && document.getElementById('slug').value === ''
       && document.activeElement === document.getElementById('slug')),
       'a bare visit invents nothing: the empty auction field holds'
       + ' the caret');
    ok(await alice.evaluate(() =>
      getComputedStyle(document.querySelector('#status > .gavel'))
        .opacity === '0'),
       'the unnamed ledger IDLES — no eternal gavel (the busy sign'
       + ' means busy, and nothing is happening)');
    ok(await alice.evaluate(() =>
      getComputedStyle(document.querySelector('#status .addrow')).opacity
        === '0.4'),
       'the disabled + row dims its marker and field together');
    /* THE BUSY VEIL (dreev 2026-08-06: the gavel hammering over
       dimmed-but-still-chunky arcade chrome read janky — opacity
       dims, it doesn't dissolve 2px navy outlines): ONE busy
       mechanism, a frosted pane (backdrop blur + paper tint on
       #status::before) under the gavel, replacing the tiles-dim
       outright; the gavel itself wears the sprite treatment — ink
       outline + hard ground shadow, no soft blur left. The .stale
       class is the app's own signal; it is flipped by hand here
       purely to read the CSS truths. */
    ok(await alice.evaluate(() => {
      const v = getComputedStyle(
        document.getElementById('status'), '::before');
      return v.position === 'absolute'
        && (v.backdropFilter || '').includes('blur')
        && v.opacity === '0' && v.pointerEvents === 'none';
    }), 'the veil rests invisible: backdrop blur armed, opacity 0,'
       + ' stealing no pointer');
    ok(await alice.evaluate(() => {
      const f = getComputedStyle(
        document.querySelector('#status > .gavel')).filter;
      return f.split('drop-shadow').length - 1 >= 5
        && !f.includes('1px 5px');
    }), 'the gavel is a SPRITE: four ink-outline drop-shadows plus'
       + ' a hard ground shadow, the soft halo gone');
    ok(await alice.evaluate(async () => {
      const s = document.getElementById('status');
      s.classList.add('stale');
      await new Promise((r) => setTimeout(r, 600));  // outwait the
                                       // 0.3s no-flash delay
      const veil = getComputedStyle(s, '::before').opacity;
      const tiles = getComputedStyle(s.querySelector('.tiles')).opacity;
      s.classList.remove('stale');
      return veil === '1' && tiles === '1';
    }), 'stale raises the veil past the no-flash delay while the'
       + ' tiles keep full ink: one busy mechanism, not two');
    await alice.type('#slug', 'brunch');
    await alice.keyboard.press('Enter');  // names commit on deliberate
                                          // gestures only, never a timer
    await alice.waitForFunction(() => location.pathname === '/brunch');
    ok(true, 'naming the auction navigates: /brunch');
    const slug = 'brunch';
    ok((await alice.$$('#status .tile:not(.addrow)')).length === 0,
       'no roster yet: the ledger is just the + row');
    /* A FENCE (the 2026-12-01 designer round, item R). Replicata: a
       named auction with nobody on it, then its first adds.
       Expectata: the virgin ledger's + row sits exactly where the
       first row will land, measured down from the head rule, so the
       first add never nudges the rhythm. The hazard it fences: an
       empty #tiles renders nothing, so a gap kept as the + row's own
       margin-top collapses into the head rule's margin on a virgin
       ledger — the two cases agree only while the two gaps happen to
       be equal (both 0.4rem until the round moved the + row's gap
       onto #tiles' own margin). Here the virgin half; the first row
       is measured once the roster lands below. */
    const virginPlus = await alice.evaluate(() =>
      document.querySelector('#status .addrow').getBoundingClientRect().top
      - document.querySelector('#status .thead').getBoundingClientRect()
          .bottom);
    // the description block: RESTS RENDERED with its pencil (README
    // blub spec item 1, 2026-07-29 — reversing the edit-at-rest
    // arrival for blank anyms); the pencil opens the editing mode
    // with textarea, live preview, and its SAVE/DISCARD row
    ok(await alice.evaluate(() => {
      const t = document.getElementById('descedit');
      return getComputedStyle(t).display === 'none'
        && document.getElementById('desc').classList
             .contains('viewing')
        && getComputedStyle(document.getElementById('desctoggle'))
             .display !== 'none'
        && !document.getElementById('descgo')
             .checkVisibility({ visibilityProperty: true });
    }), 'the description rests RENDERED, pencil standing: the way in'
       + ' is one click, blank blub or not');
    /* Replicata (the 2026-12-01 designer round): a fresh auction on
       a touch phone, nothing described yet. Expectata: the empty
       state's invitation ("Describe this auction...") starts where
       the prose will land — its own card's text rail — and wears
       the 44px thumb law every other coarse control wears.
       Resultata: the empty-state rule zeroes the pencil's padding,
       but the coarse block's hit-box hand-back (margin -0.7rem
       -1rem) survives it, so the words hung 16px left of the rail
       in a 24px-tall target. */
    ok(await alice.evaluate(() => {
      const hint = document.getElementById('desctoggle');
      const cs = getComputedStyle(hint);
      const inkLeft = hint.getBoundingClientRect().left
        + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      const rail = document.getElementById('descview')
        .getBoundingClientRect().left;
      return Math.abs(inkLeft - rail) < 1;
    }), "the empty blub's invitation sits on its card's text rail,"
       + ' where the prose will land');
    ok(await alice.evaluate(() =>
         document.getElementById('desctoggle').getBoundingClientRect()
           .height >= 43.5),
       "...in a 44px thumb target, the coarse pointer's law");
    await alice.click('#desctoggle');
    ok(await alice.evaluate(() => {
      const t = document.getElementById('descedit');
      const p = document.getElementById('desctoggle');
      return getComputedStyle(t).display !== 'none'
        && t.placeholder.length > 0
        && document.activeElement === t
        && !p.checkVisibility({ visibilityProperty: true })
        && document.getElementById('descdiscard')
             .checkVisibility({ visibilityProperty: true });
    }), 'the pencil opens the mode and LEAVES (dreev 2026-07-30,'
       + ' overriding gray-never-suppress here: SAVE/DISCARD are the'
       + " mode's exits): textarea focused, placeholder explaining,"
       + ' DISCARD already reachable as the way out');
    // ...and with no pencil to dodge, the field owns the card's full
    // width: symmetric insets, left and right
    ok(await alice.evaluate(() => {
      const c = document.getElementById('desc').getBoundingClientRect();
      const e = document.getElementById('descedit')
        .getBoundingClientRect();
      return Math.abs((c.right - e.right) - (e.left - c.left)) < 1;
    }), 'the editing field runs the full card width: its left and'
       + ' right insets match');
    await alice.type('#descedit', '# Rules\n\nLoser buys **coffee**');
    ok(await alice.evaluate(() =>
      document.querySelector('#descview h1')
      && document.querySelector('#descview h1').textContent === 'Rules'
      && document.querySelector('#descview strong')
           .textContent === 'coffee'),
       'the pane previews the keystrokes LIVE, rendered (spec item 5)');
    ok(await alice.evaluate(() =>
      document.getElementById('descgo')
        .checkVisibility({ visibilityProperty: true })
      && document.getElementById('descgo').textContent === saveCopy),
       "typing wakes SAVE on the desc card, wearing dreev's copy");
    // the one editing layout, here at phone width: the textarea sits
    // ABOVE the live preview, stacked, with daylight between
    ok(await alice.evaluate(() => {
      const e = document.getElementById('descedit')
        .getBoundingClientRect();
      const v = document.getElementById('descview')
        .getBoundingClientRect();
      return e.bottom <= v.top - 2
        && Math.abs(e.left - v.left) < 1;
    }), 'phone editing mode stacks: source above, rendered preview'
       + ' below, flush left (spec item 4)');
    await shoot(alice, 'story1-blub-editing-phone');
    await alice.click('#nameplate');  // clicking away... (on the name
        // itself, dreev's 07-18 glitch click) [amended for the
        // 2026-12-01 designer round, item T, dreev-approved: was
        // #slug, whose naming card retires once the page is named;
        // the name stands as the nameplate, still not a field]
    await new Promise((r) => setTimeout(r, 150));
    ok(await alice.evaluate(() =>
      document.getElementById('descedit').value
        === '# Rules\n\nLoser buys **coffee**'
      && getComputedStyle(document.getElementById('descedit')).display
           !== 'none'
      && document.getElementById('descgo')
           .checkVisibility({ visibilityProperty: true })),
       'clicking away saves NOTHING (dreev 2026-07-27): the draft'
       + ' sits in the open editor, SAVE still standing');
    opDelay = 900;  // hold the describe in flight: writes are
                    // signless (dreev 2026-07-28, the no-spinners
                    // ruling) — CARVE-OUT, dreev's option A pick
                    // 2026-08-10: the desc save alone wears its
                    // pending mini gavel (the optimistic pane is an
                    // untrusted PICTURE until the ack — so the
                    // gavel's own meaning, not a spinner); the
                    // TABLE stays signless
    await alice.click('#descgo');  // SAVE
    ok(await alice.evaluate(() =>
      !document.getElementById('desc').classList.contains('stale')
      && !document.getElementById('status').classList.contains('stale')
      && getComputedStyle(document.querySelector('#status > .gavel'))
           .opacity === '0'),
       'the in-flight blub save leaves the TABLE signless: no big'
       + " gavel, no gray — the pending sign is the desc card's"
       + ' own (option A)');
    // ...but it does wear the away-tint, held until the settle (the
    // wait rides out the tint's own 0.45s fade-in, safely inside the
    // 900ms flight) [amended for the 2026-12-01 designer round, item
    // D, dreev-approved: the tint is judged against the card's own
    // resting paper — the ledger card's, since the blub rests in a
    // card of its own; against transparent it passed before any tint
    // existed]
    await alice.waitForFunction(() =>
      document.getElementById('desc').classList.contains('committed')
      && getComputedStyle(document.getElementById('desc'))
           .backgroundColor !== getComputedStyle(
             document.getElementById('status')).backgroundColor,
      { timeout: 800 });
    ok(true, 'the in-flight save holds the commit tint: yours is'
       + ' away, not yet confirmed');
    /* Replicata (the 2026-12-01 designer round, item D): SAVE a blub
       over a slow wire and look at its card while the words are
       away. Expectata: the away-tint is a SOLID wash on the card's
       own paper, start to finish — the blub rests in a papered card
       now, and a see-through tint would let the page's dot grid show
       through the card for the whole flight. Resultata: the card
       took the fields' --shimmer straight, a 22%-alpha green that
       REPLACES the card's background, so mid-save the card turned
       78% transparent. Sampled across the flight (the tint fades
       in), each sample read back through a canvas, which speaks
       every serialization the cascade produces — rgb(), color(),
       and oklab() mid-transition. */
    const awayTint = await alice.evaluate(async () => {
      const desc = document.getElementById('desc');
      const pen = document.createElement('canvas')
        .getContext('2d', { willReadFrequently: true });
      const rgba = (c) => {
        pen.fillStyle = '#010203';  // a sentinel: a color the canvas
        pen.fillStyle = c;          // cannot read leaves it standing
        if (pen.fillStyle === '#010203') {
          throw new Error('the canvas cannot read ' + c);
        }
        pen.clearRect(0, 0, 1, 1);
        pen.fillRect(0, 0, 1, 1);
        return [...pen.getImageData(0, 0, 1, 1).data];
      };
      const paper = rgba(getComputedStyle(
        document.getElementById('status')).backgroundColor);
      const seen = [];
      const t0 = performance.now();
      while (desc.classList.contains('committed')
             && performance.now() - t0 < 600) {
        seen.push(rgba(getComputedStyle(desc).backgroundColor));
        await new Promise((r) => setTimeout(r, 30));
      }
      return { alphas: seen.map((c) => c[3]),
               tinted: seen.some((c) =>
                 [0, 1, 2].some((i) => Math.abs(c[i] - paper[i]) >= 8)) };
    });
    ok(awayTint.alphas.length > 0
       && awayTint.alphas.every((a) => a === 255) && awayTint.tinted,
       'the in-flight tint is OPAQUE on the blub card: a solid wash'
       + " over the card's own paper, never a see-through one — "
       + JSON.stringify(awayTint));
    opDelay = 0;
    await alice.waitForFunction(() =>
      document.querySelector('#descview h1'));
    ok(await alice.evaluate(() =>
      getComputedStyle(document.getElementById('descedit')).display
        === 'none'
      && document.querySelector('#descview strong').textContent
           === 'coffee'
      && getComputedStyle(document.getElementById('desctoggle'))
           .display !== 'none'
      && document.getElementById('desctoggle').querySelector('svg')
           !== null),
       'SAVE commits and renders rich (h1 + bold); the'
       + ' pencil appears, the only way back to the source');
    ok(await alice.evaluate(() => {
      const p = document.getElementById('desctoggle');
      return getComputedStyle(p).position === 'absolute'
        && getComputedStyle(p, '::before').content === 'none';
    }), 'with words on the record the pencil returns to its corner,'
       + ' invitation shed');
    // the commit tint (your words are away) cleared at the settle
    // above; the resting look this pin is about is what remains
    // [amended for the 2026-12-01 designer round, item D, dreev-
    // approved: was "boxless and untinted" — transparent paper and
    // border; the blub rests in a card of its own now, so untinted
    // means the ledger card's own paper, and its outline the ledger
    // card's ink]
    await alice.waitForFunction(() =>
      getComputedStyle(document.getElementById('desc')).backgroundColor
        === getComputedStyle(document.getElementById('status'))
              .backgroundColor);
    ok(await alice.evaluate(() => {
      const box = getComputedStyle(document.getElementById('desc'));
      const card = getComputedStyle(document.getElementById('status'));
      return box.borderTopColor === card.borderTopColor
        && box.backgroundColor === card.backgroundColor
        && !document.getElementById('desc').classList
             .contains('committed');
    }), 'and the settled blub rests untinted in its own card, the'
       + " ledger card's twin in paper and ink outline — the source"
       + ' field\'s box still says "editable here" (dreev)');

    await alice.reload({ waitUntil: 'networkidle0' });
    await alice.waitForSelector('#tiles');
    ok(await alice.evaluate(() => location.pathname.slice(1)) === slug,
       'reload before doing anything: same auction, no 404 dead end');
    /* ===== THE NAMEPLATE (item T, the 2026-12-01 designer round,
       dreev-approved, the h1 variant). Replicata: a named auction
       whose blub opens with its own "# Rules" heading. Expectata: the
       page's name is its biggest lettered text — above the blub's h1
       and every other lettered element in main — its ink starts on
       the cards' text rail, the line the blub's prose and the ledger
       start on, and its box hugs that ink (the tip zone is the name,
       not the whole line). Resultata pre-fix: no nameplate — the name
       sat in a disabled input at body size (16px), 11.6px right of
       that rail, and the user's 18.4px "# Rules" outranked the page's
       own subject.
       [amended for the 2026-12-01 review, dreev-approved round: the
       rank law dropped its "at least 1.5x body" leg — never in the
       spec, and false at 320px under the approved clamp, whose floor
       is 23.04px = 1.44x body. The law that stands is the spec's: the
       name outranks every other lettered text in main, the blub's own
       # heading included — now checked at 320 too (story 1's narrow
       leg), where the clamp bottoms out.]
       The 1.5x minimum is restored at its original widths of 390 and 1200px. */
    const nameplateRanks = () => {
      const t = document.getElementById('nameplate');
      if (t === null || !t.checkVisibility()) {
        return ['no visible #nameplate'];
      }
      if (document.querySelector('#descview h1') === null) {
        return ["the fixture's blub lost its # heading"];
      }
      const px = (e) => parseFloat(getComputedStyle(e).fontSize);
      const bad = [];
      const scale = px(t) / px(document.body);
      if (innerWidth >= 390 && scale < 1.5) bad.push('nameplate at ' + scale + 'x body size');
      // glyph controls (the coarse 2rem ×, the deck's arcs) are not
      // text: only elements with letters of their own compete
      for (const e of document.querySelectorAll('main *')) {
        if (e === t || !e.checkVisibility()) continue;
        const lettered = [...e.childNodes].some((n) =>
          n.nodeType === 3 && /[a-zA-Z]/.test(n.textContent));
        if (lettered && px(e) >= px(t)) {
          bad.push(e.tagName + '.' + e.className + ' at ' + px(e) + 'px');
        }
      }
      return bad;
    };
    const nameplateRail = () => {
      const t = document.getElementById('nameplate');
      if (t === null || !t.checkVisibility()) {
        return 'no visible #nameplate';
      }
      const textLeft = (e) => {
        const r = document.createRange();
        r.selectNode(e.firstChild);
        return r.getBoundingClientRect().left;
      };
      const s = document.getElementById('status');
      const cs = getComputedStyle(s);
      const rails = [textLeft(document.querySelector('#descview h1')),
        s.getBoundingClientRect().left + parseFloat(cs.borderLeftWidth)
          + parseFloat(cs.paddingLeft)];
      return rails.every((x) => Math.abs(textLeft(t) - x) < 1)
        || 'nameplate at ' + textLeft(t) + ', rails at ' + rails.join(', ');
    };
    // the nameplate's box against its own ink: the hover/tap zone that
    // summons its tip is the name itself, never the empty rest of the
    // line
    const nameplateHug = () => {
      const t = document.getElementById('nameplate');
      if (t === null || !t.checkVisibility()) {
        return 'no visible #nameplate';
      }
      const r = document.createRange();
      r.selectNodeContents(t);
      const ink = r.getBoundingClientRect().width;
      const box = t.getBoundingClientRect().width;
      return Math.abs(box - ink) < 1
        || 'nameplate box ' + box + 'px around ' + ink + 'px of ink';
    };
    await alice.waitForSelector('#descview h1');
    {
      const bad = await alice.evaluate(nameplateRanks);
      // [amended for the 2026-12-01 review, dreev-approved round: the
      // label lost ">= 1.5x body" with the helper's dropped leg]
      ok(bad.length === 0, "on a phone the page's name is its biggest"
         + " lettered text, over the blub's own # heading: "
         + bad.join('; '));
      const rail = await alice.evaluate(nameplateRail);
      ok(rail === true, "on a phone the nameplate's ink starts on the"
         + " cards' text rail: " + rail);
      const hug = await alice.evaluate(nameplateHug);
      ok(hug === true, "on a phone the nameplate's box hugs its ink,"
         + ' so its tip zone is the name, not the line: ' + hug);
    }
    /* ...and the naming card's words leave with it (dreev dropped the
       "AUCTION" eyebrow, 2026-12-01). Replicata: the same named page.
       Expectata: no chrome reads as the naming label — the word
       DERIVED from the label itself, never hardcoded; user words (the
       name, the blub, the ledger) may say anything. Resultata
       pre-fix: the label stood visible over the committed name. */
    const eyebrows = await alice.evaluate(() => {
      const word = document.querySelector('label[for="slug"]')
        .textContent.trim().toLowerCase();
      const says = [...document.querySelectorAll('main *')]
        .filter((e) => e.checkVisibility()
          && !e.closest('#nameplate, #descview, #tiles')
          && [...e.childNodes].some((n) => n.nodeType === 3
               && n.textContent.trim().toLowerCase() === word))
        .map((e) => e.tagName + '#' + e.id + '.' + e.className);
      const t = document.getElementById('nameplate');
      for (const pseudo of t === null ? [] : ['::before', '::after']) {
        if (getComputedStyle(t, pseudo).content.toLowerCase()
              .includes(word)) says.push('#nameplate' + pseudo);
      }
      return says;
    });
    ok(eyebrows.length === 0,
       'a named page wears no eyebrow: nothing outside user words reads'
       + ' as the naming label once the name stands as the nameplate — '
       + JSON.stringify(eyebrows));

    await addName(alice, 'alice');
    await addName(alice, 'bob');
    await alice.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile').length === 2);
    ok(true, 'named rows appear as the roster is typed');
    // the fence's second half (item R, above): the first row lands
    // where the virgin + row sat
    {
      const firstRow = await alice.evaluate(() =>
        document.querySelector('#tiles .tile').getBoundingClientRect().top
        - document.querySelector('#status .thead').getBoundingClientRect()
            .bottom);
      ok(Math.abs(firstRow - virginPlus) < 0.5, "a virgin ledger's +"
         + ' row sits exactly where its first row lands, measured from'
         + ' the head rule (+ row ' + virginPlus + 'px, first row '
         + firstRow + 'px)');
    }
    ok(await alice.evaluate(() =>
      getComputedStyle(document.querySelector(
        '#tiles .tile:not(.has-bid):not(.mine) .tile-name'))
        .animationName === 'breathe-ink'),
       'awaiting names breathe in ink (no box left to breathe in)');
    ok(await alice.evaluate(() => {
      const slot = document.querySelector(
        '#tiles .tile:not(.has-bid) .bid-card.slot');
      return slot && getComputedStyle(slot).borderTopStyle === 'dashed'
        && getComputedStyle(slot).animationName === 'breathe'
        && slot.getBoundingClientRect().height > 10;
    }), 'an empty dashed card breathes where the awaited bid will go');
    ok(await alice.evaluate(() => {
      const name = getComputedStyle(
        document.querySelector('#tiles .tile-name'));
      const wrap = getComputedStyle(
        document.querySelector('#status .addrow .at-wrap'));
      return name.borderTopStyle === 'solid'
        && name.backgroundColor === 'rgba(0, 0, 0, 0)'
        && name.boxShadow === 'none'
        && wrap.borderTopStyle === 'solid'
        && name.borderTopColor === wrap.borderTopColor;
    }), 'person cells are normal one-line fields — solid quiet border,'
       + ' no fill, no shadow — twins of the + row that mints them');
    // fastidious alignment: field and card share border+padding
    // geometry, so their first lines sit level and a one-line row's
    // two pieces are equal heights
    ok(await alice.evaluate(() => {
      const t = document.querySelector(
        '#tiles .tile:not(.mine):not(.has-bid)');
      const name = t.querySelector('.tile-name').getBoundingClientRect();
      const slot = t.querySelector('.bid-card.slot').getBoundingClientRect();
      return Math.abs(name.top - slot.top) < 1
        && Math.abs(name.height - slot.height) < 1;
    }), 'field and awaiting card sit level: same top, same height');
    ok(await alice.evaluate(() => {
      const m = document.querySelector('#tiles .tile.mine');
      const name = m.querySelector('.tile-name').getBoundingClientRect();
      const ed = m.querySelector('.rebid textarea').getBoundingClientRect();
      return Math.abs(name.top - ed.top) < 1
        && Math.abs(name.height - ed.height) < 1;
    }), 'your field and your editor sit level too');
    // (subs superscript shelved 2026-07-15 for clutter; restore with the
    // commented code in app.js/style.css)
    // ok(await alice.evaluate(() =>
    //   parseFloat(getComputedStyle(document.querySelector(
    //     '.check .tile-subs')).marginLeft) > 0),
    //    'the superscript count keeps a little air from the checkmark');
    ok(await alice.evaluate(() =>
      getComputedStyle(document.querySelector('#status .addrow .at-wrap'))
        .animationName === 'none'), 'the + row does not breathe (a fixture)');
    ok(await alice.evaluate(() =>
      getComputedStyle(document.querySelector(
        '#tiles .tile:not(.has-bid) .tile-name'),
        '::before').content === 'none'
      && document.querySelector('#tiles .tile')
           .firstElementChild.classList.contains('tu')
      && !document.querySelector('#tiles .tile-name .tu')),
       'each row leads with its star; the hollow dot is retired');
    ok(await alice.evaluate(() =>
      document.querySelector('#status .addrow .addmark')
        .firstChild.nodeValue === '+'), 'the + row marked with a +');
    ok(await alice.evaluate(() => {
      const rows = document.querySelectorAll('#tiles .tile');
      const last = rows[rows.length - 1].getBoundingClientRect();
      const add = document.querySelector('.addrow').getBoundingClientRect();
      return add.top - last.bottom >= 4;
    }), 'the + row keeps the same breathing room as the rows above it');
    ok(await alice.evaluate(() => {
      const name = document.querySelector('#tiles .tile-name')
        .getBoundingClientRect();
      const wrap = document.querySelector('#status .addrow .at-wrap')
        .getBoundingClientRect();
      return Math.abs(name.left - wrap.left) < 1
        && Math.abs(name.right - wrap.right) < 1;
    }), 'the + row is a true twin of the person fields: both edges on'
       + ' the column');
    /* Replicata: put two names on the ledger and inspect the column
       headings, the identity star, the participant text, the + row,
       and the bid card. Expectata: headings align with data text;
       star/+ are a control gutter outside the participant fields.
       Resultata: PARTICIPANTS aligns with the star inside the field,
       + is boxed with the name, and BIDS aligns with the card edge. */
    ok(await alice.evaluate(() => {
      const near = (a, b) => Math.abs(a - b) < 1;
      const textLeft = (e) => {
        const r = document.createRange();
        r.selectNode(e.firstChild);
        return r.getBoundingClientRect().left;
      };
      const row = document.querySelector('#tiles .tile');
      const starEl = row.querySelector('.tu');
      const star = starEl.getBoundingClientRect();
      // re-derived for touch emulation (dreev's 8b go, 2026-08-10):
      // coarse pointers inflate the star's HIT BOX with negative
      // margins that deliberately overlap neighbors — the coarse
      // block's own promise is that the INK stays put, so the ink
      // (the glyph's own rect) is what alignment is measured on
      const inkR = document.createRange();
      inkR.selectNode(starEl.firstChild);
      const ink = inkR.getBoundingClientRect();
      const name = row.querySelector('.tile-name').getBoundingClientRect();
      const nameStyle = getComputedStyle(row.querySelector('.tile-name'));
      // the box's own text edge (the .rename form is the whole
      // column now, box + button row, since 2026-07-28)
      const whoText = name.left + parseFloat(nameStyle.borderLeftWidth)
        + parseFloat(nameStyle.paddingLeft);
      const mark = document.querySelector('.addrow .addmark');
      const plus = mark && mark.getBoundingClientRect();
      const addBox = document.querySelector('.addrow .at-wrap')
        .getBoundingClientRect();
      const addAt = document.querySelector('.addrow .at')
        .getBoundingClientRect();
      const bid = row.querySelector('.bid-card, .rebid textarea');
      const bidBox = bid.getBoundingClientRect();
      const bidStyle = getComputedStyle(bid);
      const bidText = bidBox.left + parseFloat(bidStyle.borderLeftWidth)
        + parseFloat(bidStyle.paddingLeft);
      return row.firstElementChild.classList.contains('tu')
        && ink.right < name.left
        && name.left - ink.right < 24  // the ink keeps a modest
                                 // gutter; the box may reach further
        && near(textLeft(document.querySelector('.th-person')), whoText)
        && near(addBox.left, name.left)
        && near(addBox.right, name.right)
        && plus && Math.abs((plus.left + plus.right) / 2
                        - (ink.left + ink.right) / 2) < 4
        && near(addAt.left, whoText)
        && Math.abs((ink.top + ink.bottom) / 2
                    - (name.top + name.bottom) / 2) < 4
        && star.width >= 24 && star.height >= 24
        && near(textLeft(document.querySelector('.th-bid')), bidText);
    }), 'headings align with participant and bid text; star and + sit'
       + ' in the control gutter outside equal-height participant fields');
    ok(await alice.evaluate(() => {
      const alpha = (c) => {
        const m = c.match(/(?:rgba\([^)]+,\s*|\/\s*)([\d.]+)\)\s*$/);
        return m ? parseFloat(m[1]) : 1;
      };
      const lamp = document.querySelector('#status .seal');
      return alpha(getComputedStyle(lamp).color) === 1
        && getComputedStyle(lamp.querySelector('.shackle')).transform
             === 'none'
        && !!lamp.querySelector('.lockbody')
        && !!lamp.querySelector('.keyhole');
    }), 'the drawn padlock lamp reads full-ink while sealed, its'
       + ' shackle seated on the body');
    ok(await alice.evaluate(() =>
      document.querySelectorAll('#tiles .tu').length === 2
      && document.querySelector('.tile[data-snym="alice"] .tu.selected')
      && !document.querySelector('.tile[data-snym="bob"] .tu.selected')),
       'her first add lit her own star (2j); bob waits hollow');
    ok(await alice.evaluate(() => {
      const alpha = (c) => {
        const m = c.match(/(?:rgba\([^)]+,\s*|\/\s*)([\d.]+)\)\s*$/);
        return m ? parseFloat(m[1]) : 1;
      };
      const cs = getComputedStyle(
        document.querySelector('.tile:not(.mine) .tu'));
      return alpha(cs.color) === 0
        && parseFloat(cs.webkitTextStrokeWidth) >= 1
        && alpha(cs.webkitTextStrokeColor) > 0.5
        && parseFloat(cs.fontSize) > 16;
    }), 'a claimable star is a true radio hollow: same glyph, outline'
       + ' only, big enough to want to press');
    await alice.hover('.tile[data-snym="bob"] .x');
    ok(await alice.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--err-fg)';
      document.body.append(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(
        document.querySelector('.tile[data-snym="bob"] .x')).color === danger;
    }), 'the trailing × reddens on hover: reads as "remove this row"');

    ok(await alice.evaluate(() =>
      document.querySelector('#status .th-person').textContent
        .includes('PARTICIPANTS')
      && !!document.querySelector('#status .th-bid #seal')
      && !document.querySelector('#status .th-person [data-tip]')),
       'column headings lead the section; padlock with BIDS, tip with'
       + ' PARTICIPANTS');

    // each ledger line is a FIELD and a CARD, the line itself
    // borderless; flex-start (not stretch) so a wrapped bid grows its
    // own card while the one-line field holds its height
    // [amended for the 2026-12-02 decisions, dreev-approved: the
    // flex-start leg compares against THIS browser's own spelling of
    // align-items: flex-start, read off a probe (the --err-fg probe's
    // idiom above), because Chrome 158 serializes it 'flow-start' — the
    // same accepted CSS, so the qual accepts exactly the stylesheets it
    // accepted before; was the literal 'flex-start']
    ok(await alice.evaluate(() => {
      const t = document.querySelector('#tiles .tile');
      const name = getComputedStyle(t.querySelector('.tile-name'));
      const bid = getComputedStyle(t.querySelector('.tile-bid'));
      const probe = document.createElement('div');
      probe.style.alignItems = 'flex-start';
      document.body.append(probe);
      const flexStart = getComputedStyle(probe).alignItems;
      probe.remove();
      return getComputedStyle(t).borderBottomWidth === '0px'
        && getComputedStyle(t).alignItems === flexStart
        && name.borderTopWidth === '2px' && bid.borderTopWidth === '0px';
    }), 'a field for the person, a card for the bid, and a tall bid'
       + ' cannot inflate its neighbor');

    /* [FLIPPED twice: 2026-07-17 to blur-commits per frictionless-
       add; 2026-07-27 back — blur commits NOTHING (cletus's clobber).
       A typed name now WAITS with its SAVE, and the star click lands
       trivially: no hidden write, no rebuild mid-gesture.] */
    await alice.type('#roster-input', 'carol');
    await alice.click('.tile[data-snym="bob"] .tu');  // a radio switch
    await alice.waitForSelector('.tile[data-snym="bob"].mine',
                                { timeout: 2000 });
    ok(true, 'clicking a star works even mid-add: no hidden write, no'
       + ' rebuild, nothing to swallow the click');
    await new Promise((r) => setTimeout(r, 150));
    ok(await alice.evaluate(() =>
      !document.querySelector('.tile[data-snym="carol"]')
      && document.getElementById('roster-input').value === 'carol'
      && getComputedStyle(document.getElementById('roster-go'))
           .display !== 'none'),
       'and the tapped-away name is NOT committed: it waits in the'
       + ' + row, SAVE standing (the finger taps the button now)');
    await alice.click('#roster-go');
    await alice.waitForSelector('.tile[data-snym="carol"]');
    ok(await alice.$eval('#roster-input', (e) => e.value) === '',
       'SAVE lands carol and clears the row for the next name');
    await alice.click('.tile[data-snym="carol"] .x');  // tidy the scene
    await alice.waitForFunction(() =>
      !document.querySelector('.tile[data-snym="carol"]'));
    await alice.click('.tile[data-snym="alice"] .tu');  // and back
    await alice.waitForSelector('.tile[data-snym="alice"].mine');

    ok(await alice.evaluate(() =>
      document.activeElement === document.querySelector('.tile.mine .rebid textarea')),
       'claiming your row drops you straight into the bid editor');
    ok(await alice.evaluate(() => {
      const mine = document.querySelector('.tile.mine .tile-name');
      const other = document.querySelector(
        '.tile:not(.mine):not(.has-bid) .tile-name');
      return getComputedStyle(mine).animationName === 'none'
        && getComputedStyle(mine).boxShadow === 'none'
        && getComputedStyle(other).animationName === 'breathe-ink';
    }), 'others pulse (awaited); your row sits still');
    ok(await alice.evaluate(() =>
      getComputedStyle(document.querySelector('.tile.mine .rebid textarea'))
        .boxShadow !== 'none'),
       'the pop rides your bid editor (the person field stays flat)');
    // the empty editor invites with the caret, not words: no
    // placeholder, a normal solid field, focus already in it — and
    // never a pulse (pulsing means "waiting on THEM")
    ok(await alice.$eval('.tile.mine .rebid textarea',
        (e) => e.placeholder === ''), 'the editor holds no placeholder');
    ok(await alice.evaluate(() => {
      const e = document.querySelector('.tile.mine .rebid textarea');
      return getComputedStyle(e).animationName === 'none'
        && getComputedStyle(e).borderTopStyle === 'solid'
        && document.activeElement === e;
    }), 'your empty editor: a normal solid field, focused, not pulsing');
    // Editing a name highlights the FIELD: the person cell wears the
    // + row's ring recipe — the underline special case is retired
    // (dreev 2026-07-27: "shouldn't the field just highlight
    // itself?"). No SAVE exists here at all: snyms blur-commit
    // (dreev 2026-07-28, the commit taxonomy).
    await alice.click('.tile[data-snym="bob"] .rename input');
    ok(await alice.evaluate(() => {
      const cell = document.querySelector(
        '.tile[data-snym="bob"] .tile-name');
      const inp = cell.querySelector('.rename input');
      return getComputedStyle(cell).outlineWidth === '2px'
        && getComputedStyle(cell).outlineStyle === 'solid'
        && getComputedStyle(inp).boxShadow === 'none'
        && !document.querySelector(
               '.tile[data-snym="bob"] .rename .go');
    }), 'editing a name rings the person cell itself, star lassoed'
       + ' like the + row rings its @ — no underline, and no SAVE:'
       + ' a name field commits by leaving');
    await alice.keyboard.type('by');
    await alice.click('.legend');  // wander off mid-edit: THE commit
    await alice.waitForSelector('.tile[data-snym="bobby"]');
    ok(true, 'wandering off an edited name COMMITS it: cheap label'
       + ' edits are frictionless (dreev 2026-07-28)');
    await alice.click('.tile[data-snym="bobby"] .rename input');
    await alice.keyboard.press('End');
    await alice.keyboard.type('xx');
    await alice.keyboard.press('Escape');  // never mind, pre-blur
    await new Promise((r) => setTimeout(r, 300));
    ok(await alice.evaluate(() =>
      document.querySelector('.tile[data-snym="bobby"] .rename input')
        .value === 'bobby'),
       "Escape still means never-mind: its revert lands before the"
       + ' blur, which then finds a clean field and commits nothing');
    // bob is bobby now; put him back for the legs below
    await alice.click('.tile[data-snym="bobby"] .rename input');
    await alice.$eval('.tile[data-snym="bobby"] .rename input',
      (e) => { e.value = ''; });
    await alice.keyboard.type('bob');
    await alice.keyboard.press('Enter');
    await alice.waitForSelector('.tile[data-snym="bob"]');
    /* Replicata (dreev 2026-07-28: "red outline on snym doesn't
       match the field at all"): rename bob onto a taken name; the
       refusal reddens. Expectata: the ring wraps the person CELL —
       the visible box, where the focus ring lives — not the
       borderless input inside it. */
    await alice.click('.tile[data-snym="bob"] .rename input');
    await alice.$eval('.tile[data-snym="bob"] .rename input',
      (e) => { e.value = ''; });
    await alice.keyboard.type('alice');  // taken: the guard refuses
    await alice.click('.legend');        // the blur-commit
    await alice.waitForFunction(() =>
      !document.getElementById('banner').hidden);
    ok(await alice.evaluate(() => {
      const cell = document.querySelector(
        '.tile[data-snym="bob"] .tile-name');
      const inp = cell.querySelector('input');
      return getComputedStyle(cell).outlineStyle === 'solid'
        && getComputedStyle(cell).filter.includes('drop-shadow')
        && getComputedStyle(inp).outlineStyle === 'none';
    }), 'the name objection rings the person CELL, the visible box —'
       + ' never the borderless input inside it');
    await alice.click('.tile[data-snym="bob"] .rename input');
    await alice.keyboard.press('Escape');  // never mind; tidy the scene
    await alice.evaluate(() =>
      document.getElementById('banner-x').click());
    await bid(alice, 'three tacos');
    await alice.waitForSelector('#tiles .tile.has-bid');
    ok(await alice.$eval('.tile.mine .rebid textarea', (e) => e.value)
       === 'three tacos', 'her bid lives in her row, editable in place');
    ok(await alice.evaluate(() =>
      getComputedStyle(document.querySelector('.tile.mine .rebid textarea'))
        .animationName === 'none'),
       'no pulse with the bid in either: only not-you rows ever pulse');
    ok(await alice.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--ok-fg)';
      document.body.append(probe);
      const green = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(document.querySelector(
        '.tile.has-bid .tile-name')).color === green;
    }), 'the bid-in signal speaks in ink: the name text itself goes'
       + ' green');
    ok(await alice.evaluate(() => {
      const f = getComputedStyle(document.querySelector('footer'));
      const a = getComputedStyle(document.querySelector('footer a'));
      return f.borderTopWidth === '0px'
        && a.borderBottomStyle === 'none'
        && parseFloat(f.fontSize) < 12;
    }), 'the footer whispers: no rule above, no resting underline, tiny');
    // (green ✅ scrapped 2026-07-16; the green card is the signal)
    // await alice.waitForFunction(() =>  // 0.3s fade: wait, don't sample
    //   getComputedStyle(document.querySelector(
    //     '#tiles .tile.has-bid .check')).filter === 'none');
    // ok(await alice.evaluate(() =>
    //   getComputedStyle(document.querySelector(
    //     '#tiles .tile:not(.has-bid) .check')).filter.includes('grayscale')),
    //    'checkmark green once a bid is in, gray while the count is 0');
    // (subs superscript shelved 2026-07-15)
    // ok(await alice.evaluate(() =>
    //   document.querySelector('#tiles .tile.has-bid .check sup.tile-subs')
    //     .textContent === '1'),
    //    'the submission count rides the checkmark as a superscript');
    ok(await alice.evaluate(() => {
      const cell = document.querySelector('#tiles .tile.has-bid .tile-bid');
      cell.dispatchEvent(new Event('mouseover', { bubbles: true }));
      return /^your bid submitted \d+s ago$/.test(cell.dataset.tip);
    }), 'hovering her bid cell tells her when she submitted');
    ok(await alice.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--star)';
      document.body.append(probe);
      const gold = getComputedStyle(probe).color;
      probe.style.color = 'var(--star-rim)';
      const rim = getComputedStyle(probe).color;
      probe.remove();
      const star = document.querySelector('.tile.mine .tu');
      const other = document.querySelector('.tile:not(.mine) .tu');
      return star.classList.contains('selected')
        && getComputedStyle(star).color === gold
        // the rim is its own gold (arcade 2026-08-06: fill-gold
        // stroke vanished into white cards), same silhouette width
        && getComputedStyle(star).webkitTextStrokeColor === rim
        && getComputedStyle(star).webkitTextStrokeWidth
           === getComputedStyle(other).webkitTextStrokeWidth
        && getComputedStyle(star).textShadow !== 'none';
    }), 'her star glows gold — the exact hollow shape, filled: same'
       + ' stroke width, rim-gold stroke plus gold fill');
    await alice.hover('.tile.mine .tu');
    await alice.waitForFunction(() =>
      !document.getElementById('tip').hidden);
    ok(await alice.evaluate(() => {
      const cs = getComputedStyle(document.getElementById('tip'));
      return cs.textShadow === 'none'
        && parseFloat(cs.webkitTextStrokeWidth || '0') === 0;
    }), "the star's glow stays OUT of its tooltip: the singleton"
       + ' lives at body level and inherits nothing from any host');
    ok(await alice.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--star)';
      document.body.append(probe);
      const gold = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(document.querySelector('#status .legend'),
        '::first-letter').color === gold;
    }), "the legend's star is the same gold as a lit one");
    ok(await alice.evaluate(() => {
      const r = document.createRange();
      const legend = document.querySelector('#status .legend');
      r.setStart(legend.firstChild, 0);
      r.setEnd(legend.firstChild, 1);
      const key = r.getBoundingClientRect();
      const star = document.querySelector('.tile.mine .tu')
        .getBoundingClientRect();
      return Math.abs((key.left + key.right) / 2
        - (star.left + star.right) / 2) < 2;
    }), "the legend's star sits on the identity-control axis");
    ok(await alice.evaluate(() =>
      ['#tiles .tile.has-bid .x', '#reveal'].every((sel) => {
        // dreev's bug: opacity on a grayed control dimmed its tooltip
        // AND opened a stacking context that painted it behind the
        // rows below; graying must never touch the tooltip's host
        const el = document.querySelector(sel);
        const cs = getComputedStyle(el);
        return el.disabled && cs.opacity === '1' && cs.filter === 'none'
          && cs.transform === 'none';
      })), 'grayed controls stay full-strength tooltip hosts');
    await alice.hover('#tiles .tile.has-bid .x');
    await alice.waitForFunction(() =>
      !document.getElementById('tip').hidden);
    ok(true, "the disabled ×'s tooltip shows at full strength");
    ok(await alice.evaluate(() => {
      const edges = [...document.querySelectorAll('#tiles .tile')].map((t) =>
        t.querySelector('.bid-card, .rebid textarea')
          .getBoundingClientRect().right);
      return edges.every((e) => Math.abs(e - edges[0]) < 1);
    }), 'every bid box matches length: one right edge down the column');

    await alice.reload({ waitUntil: 'networkidle0' });
    await alice.waitForSelector('.tile.mine .rebid textarea');
    ok(await alice.$eval('.tile.mine .rebid textarea', (e) => e.value)
       === 'three tacos', 'identity and bid survive reload');

    // phone ergonomics: every tooltip in the app fits on screen, nothing
    // scrolls sideways [amended for the 2026-12-01 designer round,
    // item T, dreev-approved: every host that RENDERS is swept; the
    // naming label keeps its tip for life but retires with its card
    // once the page is named, and a host that renders no box can
    // summon nothing (showTip's hidden-host guard) — so that one
    // label, and only it, may be boxless]
    ok(await alice.evaluate(() => [...document.querySelectorAll(
      '[data-tip]')].filter((h) => !h.checkVisibility())
      .every((h) => h.matches('label[for="slug"]'))),
       'the only boxless tooltip host is the retired naming label');
    const tipCount = await alice.$$eval('[data-tip]',
      (l) => l.length);
    ok(tipCount >= 5, 'tooltips present on tips, buttons, and rows');
    for (let i = 0; i < tipCount; i++) {
      const b = await alice.evaluate(async (idx) => {
        const host = document.querySelectorAll('[data-tip]')[idx];
        if (!host.checkVisibility()) return null;
        host.scrollIntoView({ block: 'center' });
        const r0 = host.getBoundingClientRect();
        // aim at the CENTER: a corner probe misses hosts with big
        // border radii (the arcade pill's +3,+3 point is outside
        // the shape, so elementFromPoint saw the card behind)
        document.dispatchEvent(new MouseEvent('mousemove',
          { clientX: r0.left + r0.width / 2,
            clientY: r0.top + r0.height / 2 }));
        await new Promise((r) => setTimeout(r, 80));  // async positioning
        const t = document.getElementById('tip').getBoundingClientRect();
        return { host: host.className || host.tagName, top: t.top,
                 left: t.left, w: t.width, h: t.height,
                 vw: innerWidth, vh: innerHeight,
                 hid: document.getElementById('tip').hidden };
      }, i);
      if (b === null) continue;
      ok(!b.hid && b.top >= 0 && b.left >= 0 && b.left + b.w <= b.vw
         && b.top + b.h <= b.vh,
         'tooltip ' + i + " fits the phone viewport (Floating UI's"
         + ' flip+shift): ' + JSON.stringify(b));
    }
    // only one tooltip EXISTS now (the singleton): hover wins it
    // [amended for the 2026-12-01 designer round, item T, dreev-
    // approved: the six label selectors below now name #nameplate,
    // the named page's word-host under the same tabindex -1 tap-focus
    // law; the label leaves named pages with its card]
    await alice.hover('#nameplate');
    await alice.waitForFunction(() =>
      !document.getElementById('tip').hidden
      && document.getElementById('tip').textContent ===
         document.querySelector('#nameplate')
           .getAttribute('data-tip'));
    ok(true, 'one tooltip at a time, by construction: the singleton'
       + ' shows whatever is summoned last');
    // ...and when the hover leaves, a focus-PARKED tip resumes (the
    // old CSS behaved this way; the singleton must too)
    await alice.evaluate(() =>
      document.querySelector('#nameplate').focus());
    await alice.hover('.tile:not(.mine) .tu');  // hover wins...
    await alice.waitForFunction(() =>
      !document.getElementById('tip').hidden
      && document.getElementById('tip').textContent
         !== document.querySelector('#nameplate')
              .getAttribute('data-tip'));
    await alice.mouse.move(5, 700);  // ...and leaves
    await alice.waitForFunction(() =>
      !document.getElementById('tip').hidden
      && document.getElementById('tip').textContent
         === document.querySelector('#nameplate')
              .getAttribute('data-tip'));
    ok(true, 'hover gone: the focus-parked tip takes the stage back');
    await alice.evaluate(() =>
      document.querySelector('#nameplate').blur());
    await alice.mouse.move(5, 400);  // park the pointer away from any tip
    await alice.keyboard.press('Tab');  // blur the last tooltip
    const overflow = await alice.evaluate(() =>
      document.scrollingElement.scrollWidth - window.innerWidth);
    ok(overflow <= 0, 'no horizontal overflow on phone (' + overflow + 'px)');
    await alice.setViewport(NARROW);
    await alice.waitForFunction(() => innerWidth === 320);
    // a parked tip refits on resize ASYNCHRONOUSLY (showTip awaits
    // Floating UI): wait out the refit rather than sampling the beat
    // between the narrow and its landing — a real overflow fails
    // this wait loudly by timeout
    await alice.waitForFunction(() =>
      document.scrollingElement.scrollWidth <= innerWidth);
    const narrowLegs = await alice.evaluate(() => {
      const near = (a, b) => Math.abs(a - b) < 1;
      const textLeft = (e) => {
        const r = document.createRange();
        r.selectNode(e.firstChild);
        return r.getBoundingClientRect().left;
      };
      const row = document.querySelector('#tiles .tile');
      const name = row.querySelector('.tile-name').getBoundingClientRect();
      const nameStyle = getComputedStyle(row.querySelector('.tile-name'));
      const whoText = name.left + parseFloat(nameStyle.borderLeftWidth)
        + parseFloat(nameStyle.paddingLeft);
      const add = document.querySelector('.addrow .at-wrap')
        .getBoundingClientRect();
      const bid = row.querySelector('.bid-card, .rebid textarea');
      const box = bid.getBoundingClientRect();
      const css = getComputedStyle(bid);
      const bidText = box.left + parseFloat(css.borderLeftWidth)
        + parseFloat(css.paddingLeft);
      const thBid = document.querySelector('.th-bid');
      const bad = [];  // each failed leg NAMES itself with its numbers
      if (document.scrollingElement.scrollWidth > innerWidth) {
        const wide = [...document.querySelectorAll('*')]
          .filter((e) => e.getBoundingClientRect().right > innerWidth)
          .slice(0, 5)
          .map((e) => e.tagName + '#' + e.id + '.' + e.className + '@'
            + Math.round(e.getBoundingClientRect().right));
        bad.push('sideways scroll ' + document.scrollingElement.scrollWidth
          + ' > ' + innerWidth + ' [' + wide.join(', ') + ']');
      }
      if (thBid.scrollWidth > thBid.clientWidth + 1) {
        bad.push('th-bid clipped ' + thBid.scrollWidth + ' > '
          + thBid.clientWidth);
      }
      // ROOMY + ALIGNED (dreev 2026-08-10, second ruling: "i just
      // want it to look nicer"): at truly-skinny widths the name
      // column and its header are FIXED-EQUAL and the header reads
      // PARTIC. — so the bid column keeps its floor AND the axes
      // hold again (the earlier waiver un-waived)
      if (box.width < 6 * parseFloat(getComputedStyle(
            document.documentElement).fontSize)) {
        bad.push('bid box starved at ' + box.width + 'px');
      }
      const tight = document.querySelector('.th-person .th-tight');
      if (!tight || tight.getBoundingClientRect().width === 0) {
        bad.push('tight header label not shown');
      } else {
        if (!near(textLeft(document.querySelector('.th-person')
              .querySelector('.th-tight')), whoText)) {
          bad.push('person axis (tight) vs ' + whoText);
        }
        if (!near(textLeft(thBid), bidText)) {
          bad.push('bid axis ' + textLeft(thBid) + ' vs ' + bidText);
        }
        if (!near(add.left, name.left) || !near(add.right, name.right)) {
          bad.push('add-row edges ' + [add.left, name.left, add.right,
            name.right].join('/'));
        }
      }
      return bad;
    });
    ok(narrowLegs.length === 0,
       'at 320px the same text axes hold, both fields stay usable,'
       + ' and nothing scrolls sideways — ' + narrowLegs.join('; '));
    /* THE NAMEPLATE at 320 too (the 2026-12-01 review: the three
       nameplate laws ran only at 390 and 1200, so nothing measured the
       approved clamp's floor, where the dropped 1.5x leg was false).
       Replicata: story 1's /brunch, its "# Rules" blub standing, at
       320px. Expectata: the same three laws as at 390 (helpers above,
       item T) — the name outranks every other lettered text in main,
       its ink starts on the cards' text rail, its box hugs that ink.
       Resultata: none of its own — a fence (with the 1.5x leg gone it
       is green on both sides of the review's fixes); it pins the
       narrowest width the clamp serves. */
    await alice.waitForSelector('#descview h1');
    {
      const bad = await alice.evaluate(nameplateRanks);
      ok(bad.length === 0, "at 320px the page's name is still its"
         + " biggest lettered text, over the blub's own # heading: "
         + bad.join('; '));
      const rail = await alice.evaluate(nameplateRail);
      ok(rail === true, "at 320px the nameplate's ink starts on the"
         + " cards' text rail: " + rail);
      const hug = await alice.evaluate(nameplateHug);
      ok(hug === true, "at 320px the nameplate's box hugs its ink, so"
         + ' its tip zone is the name, not the line: ' + hug);
    }
    await shoot(alice, 'story1-alice-narrow');
    await alice.hover('.tile:not(.mine) .tu');
    await alice.waitForFunction(() =>
      !document.getElementById('tip').hidden);
    ok(await alice.$eval('#tip', (e) => {
      const r = e.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth;
    }), 'the star moved left and its tooltip still fits at 320px');
    await alice.setViewport(PHONE);
    await alice.waitForFunction(() => innerWidth === 390);
    await alice.mouse.move(5, 400);
    // the earlier Tab parked focus on the pencil, whose version tip
    // (dreev's bver spec) legitimately stays while focused —
    // drop the focus so no summons stands, then the tip must hide
    await alice.evaluate(() => document.activeElement.blur());
    await alice.waitForFunction(() =>
      document.getElementById('tip').hidden);
    await shoot(alice, 'story1-alice-phone');

    /* ---- share dialog: copy button + a QR that actually scans ---------- */
    await alice.click('#share');
    await alice.waitForFunction(() =>
      document.getElementById('share-dlg').open);
    ok(true, 'share button opens the share dialog');
    const shareUrl = await alice.$eval('#share-url', (e) => e.textContent);
    ok(shareUrl === BASE_URL_FOR_QUAL + '/' + slug,
       'share dialog shows the canonical auction URL: ' + shareUrl);

    // decode the rendered QR straight from the canvas: it must scan to the URL
    const pixels = await alice.evaluate(() => {
      const c = document.getElementById('qr');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height);
      return { data: Array.from(d.data), width: d.width, height: d.height };
    });
    const decoded = jsQR(new Uint8ClampedArray(pixels.data),
                         pixels.width, pixels.height);
    ok(decoded && decoded.data === shareUrl,
       'the QR code scans back to the auction URL: '
         + (decoded ? decoded.data : 'UNDECODABLE'));

    /* The Copied! beat, per the design-system consensus (GitHub
       Primer, Shoelace, HashiCorp Helios — golem item 6, dreev
       2026-07-27): on success the button ITSELF is the confirmation —
       success green, its label swapped to real Copied! text, natively
       disabled (a status is not a clickable button), same width (no
       jiggle) — then it reverts on its own beat, clickable again. A
       persistent role="status" region echoes the confirmation for
       screen readers (CSS-generated or display-toggled text doesn't
       announce reliably; every design system documents this part). */
    await alice.bringToFront();  // clipboard writes need a focused document
    const idleWidth = await alice.$eval('#copy',
      (b) => b.getBoundingClientRect().width);
    await alice.click('#copy');
    await alice.waitForFunction(() =>
      document.getElementById('copy').classList.contains('copied'));
    const clip = await alice.evaluate(() => navigator.clipboard.readText());
    ok(clip === shareUrl, 'copy button puts the URL on the clipboard: ' + clip);
    ok(await alice.evaluate(() => {
      const b = document.getElementById('copy');
      return getComputedStyle(b.querySelector('.copy-label'))
          .visibility === 'hidden'
        && getComputedStyle(b.querySelector('.copy-done'))
          .visibility === 'visible';
    }), 'the confirmation replaces the button label rather than appending');
    ok(await alice.$eval('#copy', (b) => b.disabled),
       'while it says Copied! it is NOT a clickable button');
    ok(await alice.$eval('#copy',
        (b) => b.getBoundingClientRect().width) === idleWidth,
       'the label swap never changes the button\'s size');
    ok(await alice.$eval('#copy-status', (e) =>
        e.getAttribute('role') === 'status' && /Copied/.test(e.textContent)),
       'the role=status region echoes the confirmation to screen readers');
    await shoot(alice, 'share-dialog');

    /* ...and the beat ends on its own: Copied! retires, the button
       comes back live at the same size, and a second click copies
       again. (Resultata pre-fix: Copied! stuck until the dialog
       reopened.) */
    await alice.waitForFunction(() =>
      !document.getElementById('copy').classList.contains('copied'),
      { timeout: 5000 });
    ok(await alice.$eval('#copy', (b) => !b.disabled
         && getComputedStyle(b.querySelector('.copy-label'))
           .visibility === 'visible'),
       'the Copied! moment passes on its own: the button is back');
    ok(await alice.$eval('#copy-status', (e) => e.textContent === ''),
       'the screen-reader echo clears with it');
    await alice.click('#copy');
    await alice.waitForFunction(() =>
      document.getElementById('copy').classList.contains('copied'));
    ok(await alice.evaluate(() => navigator.clipboard.readText())
         === shareUrl,
       'a second click copies again: the button came back live');

    await alice.keyboard.press('Escape');
    await alice.waitForFunction(() =>
      !document.getElementById('share-dlg').open);
    ok(true, 'escape closes the share dialog');

    /* ---- help dialog: dreev's sealedbids text, verbatim ----------------- */
    await alice.click('#help');
    await alice.waitForFunction(() => document.getElementById('help-dlg').open);
    const helpText = await text(alice, '#help-dlg');
    ok(helpText.includes(
         'Or just use it to play Schelling\u2019s coordination game.'),
       'help dialog shows the sealedbids text');
    await shoot(alice, 'help-dialog');
    ok(await alice.evaluate(() => {
      const r = document.getElementById('help-dlg').getBoundingClientRect();
      return r.top > 0 && r.top <= Math.min(window.innerHeight * 0.1,
                                            8 * 16) + 1;
    }), 'the dialog hangs near the top, not dead center (reads better'
       + ' on big screens, same rule everywhere)');
    await alice.click('#help-dlg .dlg-x');
    await alice.waitForFunction(() => !document.getElementById('help-dlg').open);
    /* Replicata (dreev): open help, click OUTSIDE the box to dismiss.
       Expectata: popup gone, and focus NOT restored to the ? button
       (that restore used to re-stick its focus-tooltip; the ? lost
       its tip 2026-07-17 but the blur-before-showModal mechanism
       still guards every tipped button). */
    await alice.click('#help');
    await alice.waitForFunction(() => document.getElementById('help-dlg').open);
    await alice.mouse.click(10, 500);  // the backdrop, far from the box
    await alice.waitForFunction(() => !document.getElementById('help-dlg').open);
    ok(await alice.evaluate(() =>
      document.activeElement !== document.getElementById('help')),
       'dismissing the dialog leaves no stuck tooltip on the ? button');
    ok(true, 'the × closes the help dialog');

    /* ================= Story 2: Bob joins via the shared link ==========
       Bob deep-links straight to /<slug> on desktop in his own browser.
       He sees who bid but not what, claims his row, bids, and presses
       the padlock. */
    const bob = await makePage(browser, DESKTOP);
    await bob.goto(BASE + '/' + slug, { waitUntil: 'networkidle0' });
    await bob.waitForSelector('#tiles .tile.has-bid');
    // THE NAMEPLATE at desktop width too: the same three laws (helpers
    // defined in story 1, item T)
    await bob.waitForSelector('#descview h1');
    {
      const bad = await bob.evaluate(nameplateRanks);
      // [amended for the 2026-12-01 review, dreev-approved round: the
      // label lost ">= 1.5x body" with the helper's dropped leg]
      ok(bad.length === 0, "on desktop the page's name is its biggest"
         + " lettered text, over the blub's own # heading: "
         + bad.join('; '));
      const rail = await bob.evaluate(nameplateRail);
      ok(rail === true, "on desktop the nameplate's ink starts on the"
         + " cards' text rail: " + rail);
      const hug = await bob.evaluate(nameplateHug);
      ok(hug === true, "on desktop the nameplate's box hugs its ink,"
         + ' so its tip zone is the name, not the line: ' + hug);
    }
    const bobSees = await text(bob, '#status');
    /* ---- (the universal tooltip-host hygiene sweep RETIRED
       2026-07-18: the singleton #tip lives at body level and is not
       a descendant of any host — ancestor stacking contexts can no
       longer bury tips, by construction. dreev-directed via the
       switch to Floating UI.) ---------------------------------- */
    ok(!bobSees.includes('three tacos') && await bob.$('#status .tile-bid .masked'),
       "bob can't see alice's bid, only a masked decoy");
    ok(await bob.evaluate(() => getComputedStyle(
         document.querySelector('#status .tile-bid .masked')).filter)
       .then((f) => f.includes('blur')), 'the decoy is actually blurred');
    /* Replicata (the 2026-12-01 designer round): look at someone
       else's sealed bid. Expectata: the house's one-line law — a
       row's field and card are exactly equal heights (style.css at
       .tile-name) — holds while bids are sealed too, so a rival's
       bid landing sealed doesn't jitter its row. Resultata: the
       decoy is an inline-block with overflow hidden, whose baseline
       is its bottom margin edge (CSS 2.1 §10.8), so it stood on the
       text baseline and the descender space grew the card 7px past
       its name (44.6 vs 37.6px). */
    ok(await bob.evaluate(() => {
      const t = document.querySelector('#tiles .tile.has-bid:not(.mine)');
      const name = t.querySelector('.tile-name').getBoundingClientRect();
      const card = t.querySelector('.bid-card').getBoundingClientRect();
      return Math.abs(name.top - card.top) < 1
        && Math.abs(name.height - card.height) < 1;
    }), "a sealed card keeps the one-line law: same top, same height"
       + ' as its name field');
    ok(await bob.evaluate(() => {
      const sh = getComputedStyle(document.querySelector(
        '.tile.has-bid:not(.mine) .tile-name')).boxShadow;
      // the no-op --lift computes as a transparent zero shadow
      return sh === 'none' || sh === 'rgba(0, 0, 0, 0) 0px 0px 0px 0px';
    }), "someone else's green cell sits flat: no glow, no pop");
    ok(await bob.evaluate(() => {
      // the star taxonomy: hollow = open, FILLED (neutral ink) =
      // claimed by someone else — full ink tentative, dead-dim once
      // their bid bound it (dreev's go, 2026-08-14) — gold glow =
      // you. Dimming rides color alpha, never element opacity (the
      // tooltip-host rule).
      const alpha = (c) => {
        const m = c.match(/(?:rgba\([^)]+,\s*|\/\s*)([\d.]+)\)\s*$/);
        return m ? parseFloat(m[1]) : 1;
      };
      const taken = document.querySelector('.tile[data-snym="alice"] .tu');
      const plain = document.querySelector('.tile[data-snym="bob"] .tu');
      // (the bond, dreev 2026-08-14: alice has BID, so her star is
      // dead for everyone else — the fill and tip carry the message;
      // bob's bidless star stays live)
      // The anym's OS word is DERIVED, not hardcoded: dreev runs this
      // suite on a Mac and CI runs it on Ubuntu, so a literal "Mac"
      // made the whole apps-script workflow red on every push
      // (found 2026-08-14, after the failure predated the bond work
      // by a commit). Derived INDEPENDENTLY of app.js's own table,
      // the TZCITY precedent: a regression in the sniff must not
      // hide by infecting both sides. The browser word stays pinned
      // — this suite launches Chrome by construction.
      const ua = navigator.userAgent;
      const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad'
        : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac'
        : /Windows/.test(ua) ? 'Windows PC'
        : /Linux/.test(ua) ? 'Linux box' : mysteryDevice;
      return taken.disabled && !plain.disabled
        && getComputedStyle(taken).opacity === '1'
        // alice is BOUND, so her fill wears the dead-dim alpha —
        // still plainly filled, just dimmer than a tentative
        // claim's (the ordering is pinned in the tent-vs-bound
        // scene)
        && alpha(getComputedStyle(taken).color) > 0.3
        && alpha(getComputedStyle(plain).color) === 0
        && taken.getAttribute('data-tip')
             === claimedByTip(os + ' Chrome ' + navigator.language
                              + ' in Portland, OR' + orByTimezone
                              + tzcity(Intl.DateTimeFormat()
                                  .resolvedOptions().timeZone));
    }), "alice's star fills in on bob's screen — claimed by someone"
       + ' else, says the tip, naming the anym — while open seats stay'
       + ' hollow');
    ok(await bob.evaluate(() => getComputedStyle(
         document.querySelector('#status .seal .shackle')).transform)
       .then((t) => t === 'none'), 'closed padlock while sealed');
    await shoot(bob, 'story2-bob-sealed');

    await claimRow(bob, 'bob');
    // the desktop cousin of the stuck-tip bug: the mouse rests right
    // where you clicked, so the cell you are TYPING in hovered a tip
    // under your editor — a focused editor's cell keeps its counsel
    await bob.hover('.tile.mine .tile-bid');
    ok(await bob.evaluate(() =>
         document.activeElement === document.querySelector(
           '.tile.mine .rebid textarea')
         && document.getElementById('tip').hidden),
       'no tooltip under your own typing: a bid cell holding your'
       + ' focused editor shows no tip even hovered');
    await bid(bob, 'my entire kingdom');
    await bob.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile.has-bid').length === 2);
    ok(!(await text(bob, '#status')).includes('three tacos'),
       'complete but sealed: nothing reveals without a press');
    await bob.waitForFunction(() => !document.getElementById('reveal').disabled);
    opDelay = 900;  // the reveal round-trips like everything else
    ok(await bob.evaluate(() => {
      const rv = getComputedStyle(document.getElementById('reveal'));
      return rv.animationName === 'armglow' && rv.transform === 'none'
        && rv.opacity === '1' && rv.filter === 'none'
        && getComputedStyle(document.querySelector(
             '#status .seal .shackle')).transform === 'none';
    }),
       'the armed REVEAL button glow-pulses for attention — shadow'
       + ' only, never opening a stacking context under its tooltip —'
       + ' and the lamp holds its shackle shut');
    await bob.click('#reveal');
    await bob.waitForFunction(() => {  // 0.15s fade: wait, don't sample
      const g = document.querySelector('#status > .gavel');
      return getComputedStyle(g).opacity === '1';
    });
    ok(true, 'the big gavel hammers while the reveal is in flight —'
       + ' pressing REVEAL visibly DOES something');
    opDelay = 0;
    await bob.waitForFunction(() =>
      document.getElementById('status').textContent.includes('three tacos'));
    // universal button hygiene (dreev keeps catching stragglers): an
    // ACTIVATED button holds no focus — and the revealed seal wears
    // no tip at all now (dreev: obvious is obvious)
    await bob.mouse.move(10, 600);
    ok(await bob.evaluate(() =>
      document.activeElement !== document.getElementById('reveal')),
       "pressing REVEAL doesn't leave its tooltip stuck (the"
       + ' universal blur-on-activation rule)');
    ok(await bob.evaluate(() =>
      getComputedStyle(document.getElementById('reveal')).display
        === 'none'
      && getComputedStyle(document.getElementById('closed')).display
        !== 'none'),
       'the thrown switch yields its slot to the Closed stamp');
    ok(await bob.$eval('.tile.mine .rebid textarea', (e) => e.value)
       === 'my entire kingdom',
       "pressing REVEAL reveals everything: alice's card + his own row");
    ok(await bob.$eval('.tile.mine .rebid textarea', (e) => e.disabled),
       'the gavel drop is a bright line: the editor goes dead at the'
       + ' reveal');
    /* Replicata (dreev's screenshot): his own revealed bid rendered
       GRAY — the dead editor wears the UA's disabled wash while
       everyone else's card reads in full ink. The record is not gray
       history. And the whole CLASS closes: NO rendered text on any
       disabled control may wear the UA wash (the grayed-🎉 bug's
       family; our own dims always set an explicit color). */
    ok(await bob.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--fg)';
      document.body.append(probe);
      const ink = getComputedStyle(probe).color;
      probe.remove();
      const s = getComputedStyle(document.querySelector(
        '.tile.mine .rebid textarea'));
      return s.color === ink && s.opacity === '1';
    }), 'your own revealed bid reads in FULL ink — color AND opacity'
       + ' (the 0.6 relic dimmed what color alone could not reveal)');
    ok(await bob.evaluate(() => {
      const washed = [];
      document.querySelectorAll(':disabled').forEach((el) => {
        if (!(el.value || el.textContent || '').trim()) return;
        const s = getComputedStyle(el);
        if (s.color === 'rgba(16, 16, 16, 0.3)' || s.opacity !== '1') {
          washed.push((el.className || el.id) + ' opacity:' + s.opacity);
        }
      });
      return washed.length ? washed.join(';') : true;
    }) === true,
       "no rendered control anywhere wears the UA's disabled wash:"
       + ' dimming is always ours, never the browser default');
    // the flip now rides the STRIKE's beat (dreev lined up SOLD and
    // the tada), so wait for it rather than sampling the wind-up
    await bob.waitForFunction(() => getComputedStyle(
      document.querySelector('#status .seal .shackle')).transform
        !== 'none');
    ok(true,
       'the shackle swings open at the strike: one lamp, two states');
    ok(await bob.evaluate(() => {
      const alpha = (c) => {
        const m = c.match(/(?:rgba\([^)]+,\s*|\/\s*)([\d.]+)\)\s*$/);
        return m ? parseFloat(m[1]) : 1;
      };
      return alpha(getComputedStyle(
        document.querySelector('#status .seal')).color) === 1;
    }), 'the open lamp reads full-ink: a span, never a disableable'
       + ' control, so no UA sheet can ever wash it');
    // The ceremony is a transient: gate on its LOUDEST early moment
    // (canvas-confetti mounts its canvas at the strike) and assert
    // everything else in that same beat — sampling at the tail flaked
    // when a loaded machine ate the window
    await bob.waitForFunction(() =>
      document.querySelector('body > canvas'));
    ok(await bob.evaluate(() => {
      const g = document.querySelector('#status > .gavel');
      const st = document.querySelector('#status .fete .stamp');
      const cv = document.querySelector('body > canvas');
      const box = cv.getBoundingClientRect();
      return getComputedStyle(g.querySelector('.mallet')).animationName
             === 'gavel-verdict'
        && getComputedStyle(g).animationName === 'gavel-vanish'
        && st && getComputedStyle(st).animationName === 'stamp-slam'
        && getComputedStyle(document.querySelector(
             '#status .seal .shackle')).transform !== 'none'
        && getComputedStyle(cv).position === 'fixed'
        && getComputedStyle(cv).pointerEvents === 'none'
        && box.width === window.innerWidth
        && box.height === window.innerHeight;
    }), 'one ceremonial gavel stroke, SOLD slammed on the bid box, and'
       + ' real-physics money (vendored canvas-confetti, the calpuz'
       + ' recipe) raining on a fixed whole-viewport canvas');
    // let the volley bloom, then a viewport shot for eyeballing
    await new Promise((r) => setTimeout(r, 500));
    await bob.screenshot({
      path: path.join(SHOTS, 'story3-ceremony-sky.png') });
    await bob.waitForFunction(() =>  // its work done, the gavel bows
      getComputedStyle(document.querySelector('#status > .gavel'))
        .opacity === '0'
      && document.querySelector('#status .fete .stamp'));
    ok(true, 'the gavel disappears right after SOLD is down (dreev),'
       + ' leaving the stamp the stage');
    ok(await bob.evaluate(() =>
      getComputedStyle(document.querySelector('.addrow')).display
        === 'none'
      && getComputedStyle(document.querySelector('#status .closed'))
           .display !== 'none'
      && /^Closed /.test(document.querySelector('#status .closed')
           .textContent)),
       'the + row retires at the reveal; the Closed stamp takes its'
       + ' place');
    ok(await bob.evaluate(() => {
      const textLeft = (e) => {
        const r = document.createRange();
        r.selectNode(e.firstChild);
        return r.getBoundingClientRect().left;
      };
      // (the 2026-08-10 gavel glyph came and went, dreev's call;
      // the stamp TEXT owns the axis, at the tombstone row's rail)
      return Math.abs(textLeft(document.querySelector('.th-person'))
        - textLeft(document.querySelector('#status .closed'))) < 1;
    }), 'the Closed stamp starts on the participant-text axis');
    await bob.waitForFunction(() =>  // the ceremony self-cleans (the
      // confetti canvas is the library's own; it lingers, inert and
      // invisible, until the last long-lived piece times out)
      !document.querySelector('#status .fete'), { timeout: 6000 });
    ok(true, 'the ceremony packs up after itself');
    ok(await bob.$eval('#reveal', (e) => e.getAttribute('data-tip'))
       === null,
       'the revealed tada wears NO tip at all (dreev: obvious is'
       + ' obvious)');
    await shoot(bob, 'story2-bob-desktop');

    // alice reloads and sees the results too
    await alice.reload({ waitUntil: 'networkidle0' });
    await alice.waitForSelector('#tiles .tile.has-bid');
    ok((await text(alice, '#status')).includes('my entire kingdom'),
       'alice sees the reveal');

    /* ================= Story 3: roster auction, ended early ============
       Alice starts a fresh auction for dee+evy by editing the auction
       field. She's nobody there until she adds her own name — which
       re-latches her automatically. Bob (as dee) bids. Evy never shows,
       so alice ×es her off the ledger, force-revealing. */
    await alice.evaluate(() => { document.getElementById('slug').value = ''; });
    // [names-are-chosen-once 2026-07-18: alice travels by URL now]
    await alice.goto(BASE + '/chores', { waitUntil: 'networkidle0' });
    ok(true, 'the URL is the navigation: /chores');
    await addName(alice, 'dee');
    await addName(alice, 'evy');
    await alice.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile').length === 2
      && !!document.querySelector('.tile[data-snym="evy"]'));
    ok(true, 'empty rows appear for @dee and @evy');
    ok(await alice.evaluate(() =>
      !document.querySelector('.tile.mine')
      && document.querySelectorAll('#tiles .tu').length === 2),
       'alice is nobody here until her name is on the ledger');

    await addName(alice, 'alice');
    await alice.waitForSelector('.tile.mine .rebid textarea');
    ok(true, 'adding her remembered name back re-latches automatically');
    await bid(alice, 'sweep the porch');
    await alice.waitForFunction(() =>
      document.querySelector('.tile[data-snym="alice"]')
        .classList.contains('has-bid'));
    ok(true, 'she bids in place on her reclaimed row');

    await bob.goto(BASE + '/chores', { waitUntil: 'networkidle0' });
    await bob.waitForSelector('#tiles .tile');
    await claimRow(bob, 'dee');
    await bid(bob, 'i bid 2 dishes');
    await bob.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile.has-bid').length === 2);

    await alice.reload({ waitUntil: 'networkidle0' });
    await alice.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile.has-bid').length === 2);
    ok(await alice.evaluate(() => {
      const evy = document.querySelector('.tile[data-snym="evy"]');
      return evy && !evy.classList.contains('has-bid');
    }), "alice sees @evy's row still hollow");
    ok(await alice.evaluate(() =>
      document.querySelector('#tiles .tile.has-bid .x').disabled
      && !document.querySelector('.tile[data-snym="evy"] .x').disabled),
       'x live on the hollow row, grayed once a bid is in');

    // the ledger reads as a table: person column and bid column line up
    // across rows, whatever the name lengths and row states
    const cols = await alice.evaluate(() =>
      [...document.querySelectorAll('#tiles .tile')].map((t) => ({
        name: t.querySelector('.tile-name').getBoundingClientRect().x,
        bid: t.querySelector('.tile-bid').getBoundingClientRect().x,
      })));
    ok(cols.every((c) => c.name === cols[0].name),
       'person column aligns across rows: ' + JSON.stringify(cols));
    ok(cols.every((c) => c.bid === cols[0].bid),
       'bid column aligns across rows: ' + JSON.stringify(cols));

    // Another machine's zed walks on with a bid (his × grays at once:
    // a bid protects its seat — removal of a bidder no longer exists,
    // dreev 2026-07-19); then alice ends early: × the bidless
    // straggler right off the ledger.
    gas.handle({ action: 'bid', slug: 'chores',
      snym: 'zed', usid: 'usid-chores-zed',
                 xbid: 'zed was here' });
    await alice.waitForFunction(() =>
      document.querySelector('.tile[data-snym="zed"]'));
    ok(await alice.evaluate(() =>
      document.querySelector('.tile[data-snym="zed"] .x').disabled),
       "the walk-on's bid grays his × on arrival: a bid protects its"
       + ' seat');
    await alice.click('.tile[data-snym="evy"] .x');
    await alice.waitForFunction(() => !document.getElementById('reveal').disabled);
    await alice.click('#reveal');
    await alice.waitForFunction(() =>
      document.getElementById('status').textContent.includes('i bid 2 dishes'));
    ok(true, '× the straggler, press the padlock: end-early');
    await shoot(alice, 'story3-roster-reveal');

    /* ================= Story 4: clicks survive op-ack renders ==========
       Replicata: add a name; while the add's ack is in flight, press
       the mouse on a star; let the ack land (which re-renders the
       rows); release the mouse. Expectata: the click lands anyway —
       the row's NODE survived the render (keyed reuse), and a click
       needs mousedown and mouseup on the same node. */
    const carol = await makePage(browser, DESKTOP);
    await carol.goto(BASE + '/gesture', { waitUntil: 'networkidle0' });
    await carol.waitForSelector('#tiles');
    await addName(carol, 'cat');  // self-claims (2j): carol is cat
    await carol.waitForSelector('.tile[data-snym="cat"]');
    opDelay = 400;
    await addName(carol, 'dog');  // its ack lands mid-gesture below
    const starBox = await (await carol.$('.tile[data-snym="dog"] .tu'))
      .boundingBox();
    await carol.mouse.move(starBox.x + starBox.width / 2,
                           starBox.y + starBox.height / 2);
    await carol.mouse.down();
    await new Promise((r) => setTimeout(r, 700));  // ack + render land
    opDelay = 0;
    await carol.mouse.up();
    await carol.waitForSelector('.tile[data-snym="dog"].mine .rebid textarea',
                                { timeout: 2000 });
    ok(true, 'a click straddling an op-ack render still lands (the very'
       + ' row whose ack was in flight)');

    /* ---- re-bid stacks and the you-row pop share box-shadow: both
       must survive composition (carol switched to dog in the gesture
       test above) ----------------------------------------------------- */
    await carol.waitForSelector('.tile.mine .rebid textarea');
    await bid(carol, 'one fish');
    await carol.waitForSelector('.tile.mine .rebid textarea.bid-card');
    await carol.$eval('.tile.mine .rebid textarea', (e) => { e.value = ''; });
    await bid(carol, 'two fish');
    await carol.waitForFunction(() =>  // one sheet: the 2px pair
      document.querySelector('.tile.mine .rebid textarea')
        .style.boxShadow.includes('2px 2px'));
    ok(await carol.evaluate(() =>
      (getComputedStyle(document.querySelector('.tile.mine .rebid textarea'))
        .boxShadow.match(/rgba?\(/g) || []).length >= 3),
       'the re-bid stack sheets and the you-pop compose, losing neither');

    /* ---- the busy gavel is for untrusted PICTURES only (dreev
       2026-07-28, the no-spinners ruling): a write in flight spins
       NOTHING — the commit pulse already said "yours is away", and
       failures banner. The one gavel hammers over the table only at
       arrival, transport failure, the name probe, and the reveal. */
    opDelay = 2500;
    await addName(carol, 'fox');  // an op is now in flight for ~2.5s
    await new Promise((r) => setTimeout(r, 600));  // past the 0.3s
                                    // appearance delay, mid-flight
    ok(await carol.evaluate(() =>
      // (the desc card's RESIDENT mini gavel is chrome — dreev's
      // option A — visible only during a desc save; a slow ADD
      // must leave it dark)
      [...document.querySelectorAll('.gavel.mini')].every((g) =>
        g.closest('#desc')
        && getComputedStyle(g).opacity === '0')
      && !document.querySelector('#tiles .tile.stale')
      && !document.getElementById('status').classList.contains('stale')
      && getComputedStyle(document.querySelector('#status > .gavel'))
        .opacity === '0'
      && document.querySelector('.tile[data-snym="fox"]') !== null),
       'a slow add spins NO gavel and grays nothing: the optimistic'
       + ' row just stands');
    ok(await carol.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--wood)';
      document.body.append(probe);
      const wood = getComputedStyle(probe).color;
      probe.remove();
      const head = getComputedStyle(  // (#status-scoped: the desc
        // card's mini gavel sits earlier in the DOM now)
        document.querySelector('#status > .gavel .head')).backgroundColor;
      const spin = document.styleSheets;  // (the 360 lives in keyframes)
      return head === wood;
    }), 'the gavel is wood, as gavels are');
    ok(await carol.evaluate(() =>
      getComputedStyle(document.querySelector('#status > .gavel .grip'),
                       '::after')
        .content === 'none'),
       'no pommel knob: it sat at the rotation origin and read as a'
       + ' fixed hub the gavel spun around');
    ok(await carol.evaluate(() => {
      for (const sheet of document.styleSheets) {
        for (const rule of sheet.cssRules) {
          if (rule.name === 'gavel') {
            const last = [...rule.cssRules].find((k) => k.keyText === '100%');
            return last && /33[0-9]deg/.test(last.style.transform);
          }
        }
      }
      return false;
    }), 'after the strike it follows through all the way around: spinner');
    ok(await carol.evaluate(() => {
      // matrix(cos, sin, ...): a negative sin means the ray tilts upward
      const bang = document.querySelector('#status > .gavel .bang');
      const sin = (cs) => parseFloat(cs.transform.split(',')[1]);
      return [getComputedStyle(bang, '::before'),
              getComputedStyle(bang.firstElementChild),
              getComputedStyle(bang, '::after')]
        .every((cs) => sin(cs) < 0);
    }), 'all three spark rays kick up and away from the impact');

    opDelay = 0;
    await carol.waitForFunction(() =>  // fades out: wait, don't sample
      getComputedStyle(document.querySelector('#status .gavel'))
        .opacity === '0');
    ok(true, 'the gavel rests once the server has confirmed everything');
    /* ---- a bid in flight likewise spins nothing (no-spinners): its
       volley bookkeeping (.busy) stays, invisible, for the A-B-A
       resubmit semantics and the grayed same-text SUBMIT ---- */
    opDelay = 1200;
    await carol.$eval('.tile.mine .rebid textarea', (e) => { e.value = ''; });
    await bid(carol, 'three fish');
    await new Promise((r) => setTimeout(r, 500));  // mid-flight
    ok(await carol.evaluate(() =>
      document.querySelector('.rebid.busy')
      // (the desc card's resident mini gavel is CSS-dark chrome —
      // option A; a BID must leave it dark)
      && [...document.querySelectorAll('.gavel.mini')].every((g) =>
        g.closest('#desc') && getComputedStyle(g).opacity === '0')
      && getComputedStyle(document.querySelector('#status > .gavel'))
           .opacity === '0'
      && document.querySelector('.tile.mine .rebid .go').disabled),
       'a bid in flight: no gavel LIT anywhere — just the quietly'
       + ' grayed SUBMIT holding the words already on the wire');
    opDelay = 0;
    await carol.waitForFunction(() =>
      !document.querySelector('.rebid.busy'));
    ok(true, 'the volley settles invisibly');
    /* ---- names are live text fields: click in, type, enter ------------ */
    await carol.click('.tile[data-snym="fox"] .rename input');
    ok(await carol.evaluate(() => {
      // one focus language: the person CELL wears the ring, exactly
      // like the + row's wrapper (the stand-in underline retired,
      // dreev 2026-07-27)
      const probe = document.createElement('span');
      probe.style.color = 'var(--accent)';
      document.body.append(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      const cell = getComputedStyle(document.querySelector(
        '.tile[data-snym="fox"] .tile-name'));
      const inp = getComputedStyle(
        document.querySelector('.tile[data-snym="fox"] .rename input'));
      return cell.outlineStyle === 'solid' && cell.outlineWidth === '2px'
        && cell.outlineColor === accent
        && inp.outlineStyle === 'none' && inp.boxShadow === 'none';
    }), 'the focused name field highlights its whole cell in the'
       + ' focus accent, the at-wrap ring recipe');
    await carol.$eval('.tile[data-snym="fox"] .rename input',
                      (e) => e.select());
    await carol.keyboard.type('foxy');
    await carol.keyboard.press('Enter');
    await carol.waitForSelector('.tile[data-snym="foxy"]');
    ok(true, 'the name is just an editable field: type and enter renames');

    /* ---- error banners overlay; they never shift the page ------------- */
    const statusTop = await carol.evaluate(() =>
      document.getElementById('status').getBoundingClientRect().top);
    await carol.click('.tile[data-snym="dog"] .rename input');
    await carol.$eval('.tile[data-snym="dog"] .rename input',
                      (e) => e.select());
    await carol.keyboard.type('foxy');  // taken!
    await carol.keyboard.press('Enter');
    await carol.waitForFunction(() =>
      !document.getElementById('banner').hidden);
    ok(await carol.evaluate((t) =>
      document.getElementById('status').getBoundingClientRect().top === t,
      statusTop), 'the error banner overlays without shifting the page');

    /* ================= Story 5: everything works by thumb ==============
       A phone drives the whole flow with touch taps (not mouse clicks —
       Chromium synthesizes the clicks our listeners hear) and the
       keyboard's return key: adding, claiming, bidding, renaming,
       removing, revealing. The return key rides implicit form
       submission (the name fields are single-input forms) or the
       Enter keydown (the bid editor, the + row) — no physical Enter
       key, no mouse,
       no buttons required. (The real iOS/Android keyboard itself can't
       be driven from Chromium; enterkeyhint attributes are pinned by
       the frontend quals.) */
    const mobileViewport = { width: 390, height: 844,
      deviceScaleFactor: 3, isMobile: true, hasTouch: true };
    const thumb = await makePage(browser, mobileViewport);
    await thumb.goto(BASE + '/thumbs', { waitUntil: 'networkidle0' });
    await thumb.tap('#roster-input');
    await thumb.type('#roster-input', 'ana');
    await thumb.keyboard.press('Enter');
    await thumb.type('#roster-input', 'bo');
    await thumb.keyboard.press('Enter');
    await thumb.waitForSelector('.tile[data-snym="bo"]');
    ok(true, 'the + row takes names from the return key');
    await thumb.waitForSelector('.tile.mine .rebid textarea');
    ok(true, 'her first thumbed-in name is hers (2j): editor ready');
    await thumb.type('.tile.mine .rebid textarea', 'thumb-typed bid');
    await thumb.keyboard.press('Enter');
    await thumb.waitForSelector('.tile.mine.has-bid');
    ok(true, 'return submits the bid: the editor keydown, no'
       + ' button, no mouse');
    await thumb.tap('.tile[data-snym="bo"] .rename input');
    await thumb.$eval('.tile[data-snym="bo"] .rename input',
                      (e) => e.select());
    await thumb.keyboard.type('bob');
    await thumb.keyboard.press('Enter');
    await thumb.waitForSelector('.tile[data-snym="bob"]');
    ok(true, 'renaming works by thumb: tap, type, return');
    await thumb.type('#roster-input', 'oops');
    await thumb.keyboard.press('Enter');
    await thumb.waitForSelector('.tile[data-snym="oops"]');
    await thumb.tap('.tile[data-snym="oops"] .x');
    await thumb.waitForFunction(() =>
      !document.querySelector('.tile[data-snym="oops"]'));
    ok(true, 'tapping a × removes the row');
    /* Replicata (dreev, phone, 2026-08-11): "users on mobile are
       confused because they see the persistent tooltip 'awaiting
       bid'". Tap any empty bid cell; "Awaiting bid..." parks under the
       finger until the next tap. Expectata: nothing summoned — the
       empty card already holds the space where the bid will land, and
       the padlock's own tip names the stragglers. Resultata pre-fix:
       the tip showed and stuck, because a tap makes compatibility
       hover events and a summoned tip is DELIBERATELY held readable
       until the next tap (the star's sticky-tap tip, pinned above,
       needs exactly that). The lifetime was never the bug; the
       bidless cell being a tooltip host with nothing to say was.
       The padlock tap is the control: it proves a tap really does
       summon a tip here, so the empty cell's silence is the cell's. */
    await thumb.tap('#reveal');  // disabled: nothing happens but the tip
    ok(await thumb.evaluate(() =>
         !document.getElementById('tip').hidden
         && document.getElementById('tip').textContent.length > 0),
       'control: a tap on the grayed padlock DOES summon its tip'
       + ' (the sticky-hover leg touch relies on)');
    await thumb.tap('.tile[data-snym="bob"] .tile-bid');
    ok(await thumb.evaluate(() =>
         document.getElementById('tip').hidden),
       "no tooltip on a bidless cell under a thumb: the tap clears the"
       + ' padlock\'s tip and the empty card summons nothing of its own');
    const thumb2 = await makePage(browser, mobileViewport);
    await thumb2.goto(BASE + '/thumbs', { waitUntil: 'networkidle0' });
    await thumb2.tap('.tile[data-snym="bob"] .tu');
    await thumb2.waitForSelector('.tile.mine .rebid textarea');
    ok(true, 'tapping a star (a touch, not a click) claims the row');
    /* Replicata (dreev, phone): ALL tooltips vanished, surviving
       reload. The over-broad hover-none rule had killed the sticky-
       hover leg — the ONLY way button/cell tips ever showed on touch
       (activation blurs their focus leg). Expectata: tapping a star
       still shows its tip; only the cell you are TYPING in stays
       quiet. */
    ok(await thumb2.evaluate(() =>
         !document.getElementById('tip').hidden
         && document.getElementById('tip').textContent.length > 0),
       'tooltips LIVE on touch: the star she just tapped wears its'
       + " tip via the tap's sticky hover");
    await thumb2.tap('.tile.mine .rebid textarea');
    /* Replicata (dreev, phone): his is-you row — row two here — wore
       a stuck 'awaiting bid...' tooltip below it while he typed his
       bid. A tap sticks :hover to the bid cell and the tap's
       synthetic mouseenter stocks data-tip. Expectata: a tap is not
       a hover; touch shows no hover-tooltips at all. */
    ok(await thumb2.evaluate(() =>
         document.getElementById('tip').hidden),
       "no tooltip under a thumb's typing: tapping your bid cell is"
       + ' not hovering it');
    await thumb2.keyboard.type('the other thumb');
    // no enter: typing woke SUBMIT and her thumb taps it (2026-07-27:
    // tapping elsewhere commits nothing — the button is the phone's
    // return key now)
    await thumb2.tap('.tile.mine .rebid .go');
    await thumb2.waitForSelector('.tile.mine.has-bid');
    await thumb.waitForFunction(() =>  // the poll delivers bob's bid
      !document.getElementById('reveal').disabled);
    await thumb.tap('#reveal');
    await thumb.waitForFunction(() =>
      document.getElementById('status').classList.contains('revealed'));
    ok(await thumb.evaluate(() =>
      document.getElementById('status').textContent
        .includes('the other thumb')),
       'tapping the padlock reveals: the whole auction ran by thumb');
    await shoot(thumb, 'story5-thumb-revealed');

    /* ================ Story 5b: the fat-finger audit ===================
       Replicata: dreev on his phone (2026-07-27): "could this be more
       mobile-friendly just by making everything a little bigger?"
       Expectata: on a coarse pointer, every text field reads at >=16px
       (below that iOS Safari zoom-jumps into any focused field) and
       every control presents a >=44px hit box (Apple's HIG floor) —
       while the fine-pointer layout stays exactly as it was, and the
       320px phone still doesn't scroll sideways. Resultata pre-fix:
       13.6px fields, 24x32px stars. */
    gas.handle({ action: 'add', slug: 'fatfinger',
      snym: 'alice', usid: 'usid-fat-alice' });
    gas.handle({ action: 'add', slug: 'fatfinger',
      snym: 'bob', usid: 'usid-fat-bob' });
    gas.handle({ action: 'describe', slug: 'fatfinger', base: 0,
      blub: 'A blub, so the pencil shows.' });
    const fat = await makePage(browser, mobileViewport);
    await fat.goto(BASE + '/fatfinger', { waitUntil: 'networkidle0' });
    await fat.tap('.tile[data-snym="alice"] .tu');
    await fat.waitForSelector('.tile.mine .rebid textarea');
    await fat.type('.tile.mine .rebid textarea', 'draft');  // SUBMIT
                                    // stands only over a draft
    const fatFonts = await fat.evaluate(() =>
      ['#roster-input', '.rename input', '.tile.mine .rebid textarea',
       '#descedit', '.descview'].map((sel) => [sel, parseFloat(
        getComputedStyle(document.querySelector(sel)).fontSize)]));
    ok(fatFonts.every(([, px]) => px >= 16),
       'coarse pointer: every field and the blub read at >=16px'
       + ' (no iOS zoom-jump): ' + JSON.stringify(fatFonts));
    const fatHits = await fat.evaluate(() =>
      ['.tile:not(.mine) .tu', '.tile:not(.mine) .x', '#reveal',
       '#desctoggle', '#share', '#help',
       '.tile.mine .rebid .go'].map((sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return [sel, Math.round(r.width), Math.round(r.height)];
      }));
    ok(fatHits.every(([, w, h]) => w >= 43.5 && h >= 43.5),
       'coarse pointer: every control offers a >=44px hit box: '
       + JSON.stringify(fatHits));
    await shoot(fat, 'story5b-fatfinger');
    // park the tap-tip and the caret before measuring, story-1 style:
    // a stale-positioned tooltip is not the layout's overflow
    await fat.evaluate(() => document.activeElement.blur());
    await fat.mouse.move(5, 600);
    await fat.setViewport({ ...NARROW, hasTouch: true });
    await fat.waitForFunction(() => innerWidth === 320);
    await fat.waitForFunction(() =>
      document.getElementById('tip').hidden);
    ok(await fat.evaluate(() =>
         document.scrollingElement.scrollWidth <= innerWidth),
       'the grown touch targets still fit a 320px phone sideways');
    ok(await fat.evaluate(() =>
      [...document.querySelectorAll('#tiles .rename')].every((f) => {
        const cell = f.querySelector('.tile-name').getBoundingClientRect();
        const col = f.getBoundingClientRect();
        return cell.right <= col.right + 1;
      })),
       'squeezed columns CONTAIN their cells: no name field paints'
       + " across the bid column (the input's intrinsic ~200px used"
       + ' to drive the flex line wider than the shrunken column)');
    await shoot(fat, 'story5b-fatfinger-narrow');
    /* Replicata (dreev 2026-07-29): "Can you give the help popup a
       LaTeX style but still super mobile-friendly?" Expectata, at
       320px coarse: book serifs at >=16px, justified AND hyphenated
       (justification without hyphenation makes rivers at phone
       widths), centered title, TeX paragraph indents, and no
       sideways scroll inside the dialog. */
    await fat.tap('#help');
    await fat.waitForSelector('#help-dlg[open]');
    ok(await fat.evaluate(() => {
      const body = document.querySelector('.help-body');
      const cs = getComputedStyle(body);
      const h1 = getComputedStyle(body.querySelector('h1'));
      const p2 = getComputedStyle(body.querySelectorAll('p')[1]);
      return /serif/i.test(cs.fontFamily)
        && !/system-ui/.test(cs.fontFamily)
        && parseFloat(cs.fontSize) >= 16
        && cs.textAlign === 'justify'
        && (cs.hyphens === 'auto' || cs.webkitHyphens === 'auto')
        && h1.textAlign === 'center'
        && parseFloat(p2.textIndent) > 0
        && body.scrollWidth <= body.clientWidth + 1;
    }), 'the help reads like a PAPER: serifs at phone size, justified'
       + ' and hyphenated, centered title, TeX indents, no sideways'
       + ' scroll at 320px');
    await fat.evaluate(() =>
      document.querySelector('#help-dlg .dlg-x').click());
    // the fence: a fine pointer (desktop) keeps today's exact compact
    // geometry — the touch ergonomics are the coarse pointer's alone
    const fine = await makePage(browser, DESKTOP);
    await fine.goto(BASE + '/fatfinger', { waitUntil: 'networkidle0' });
    ok(await fine.evaluate(() => {
      const star = document.querySelector('.tile .tu')
        .getBoundingClientRect();
      const bid = getComputedStyle(
        document.querySelector('.tile:not(.mine) .bid-card'));
      const name = getComputedStyle(
        document.querySelector('.tile .tile-name'));
      const view = getComputedStyle(
        document.getElementById('descview'));
      const go = getComputedStyle(
        document.getElementById('descgo'));
      return Math.round(star.width) === 24
        && Math.round(star.height) === 38  // flush with the 1rem cells
                                           // (24px line + 0.6rem pad
                                           // + 2x2px arcade border)
        && parseFloat(bid.fontSize) >= 16
        && parseFloat(name.fontSize) >= 16
        && parseFloat(view.fontSize) >= 16
        && parseFloat(go.fontSize) >= 12;
    }), 'fine pointer: hit boxes stay desktop-compact, but READING'
       + " text meets the 16px floor there too (Butterick's floor is"
       + ' not a phone-only rule), and the button labels cleared 12px');

    /* ===== ONE CARD, ONE RHYTHM (the 2026-12-01 designer round,
       items D and R) =====
       Replicata: open a named auction with a description and a
       ledger — one seat yours (the pop), a rival's resubmitted bid
       (stack sheets), an awaited seat, a plain bid — and the landing
       page, on a desktop and on a touch phone. Expectata: (D) the
       description rests in a card exactly like the ledger's — same
       borders, radii, hard shadow and paper — at rest AND with its
       editor open; (R) consecutive top-level blocks keep ONE visible
       gap, measured to the visible edge (border box plus hard-shadow
       reach, the commit step's law: a zero-blur shadow is ink), and
       ledger rows group as rows: the daylight between two rows
       clearly exceeds the daylight inside one, name cell to bid
       card. Resultata: the description rested boxless (transparent
       border, no paper, no shadow); the blocks stood 13.6px and
       17.6px apart (the name card's pop ate 4px of its gutter, the
       boxless blub's ate none); and rows sat 6.4px apart, exactly
       the 6.4px between a row's own cells, so a row read no more
       together than with its neighbors. (On an OPEN page: the closed
       ledger's green rim is its own news.) */
    gas.handle({ action: 'add', slug: 'onerhythm', snym: 'ann',
      usid: 'usid-onerhythm-ann' });
    gas.handle({ action: 'add', slug: 'onerhythm', snym: 'ben',
      usid: 'usid-onerhythm-ben' });
    gas.handle({ action: 'add', slug: 'onerhythm', snym: 'cal',
      usid: 'usid-onerhythm-cal' });
    gas.handle({ action: 'add', slug: 'onerhythm', snym: 'dee',
      usid: 'usid-onerhythm-dee' });
    for (const xbid of ['one', 'two', 'three']) {  // two stack sheets
      gas.handle({ action: 'bid', slug: 'onerhythm', snym: 'ben',
        usid: 'usid-onerhythm-ben', xbid });
    }
    gas.handle({ action: 'bid', slug: 'onerhythm', snym: 'dee',
      usid: 'usid-onerhythm-dee', xbid: 'a plain bid' });
    gas.handle({ action: 'describe', slug: 'onerhythm', base: 0,
      blub: 'A card of its own.' });
    // the blub card against the ledger's own card, property by property
    const cardTwin = () => {
      const a = getComputedStyle(document.getElementById('desc'));
      const b = getComputedStyle(document.getElementById('status'));
      const keys = ['backgroundColor', 'boxShadow'];
      for (const s of ['Top', 'Right', 'Bottom', 'Left']) {
        keys.push('border' + s + 'Width', 'border' + s + 'Style',
                  'border' + s + 'Color');
      }
      for (const c of ['TopLeft', 'TopRight', 'BottomRight',
                       'BottomLeft']) {
        keys.push('border' + c + 'Radius');
      }
      return keys.filter((k) => a[k] !== b[k])
        .map((k) => k + ': ' + a[k] + ' vs ' + b[k]);
    };
    // visible gaps between top-level blocks, and between and within
    // ledger rows
    const rhythm = () => {
      // how far any zero-blur shadow layer inks below the border box
      // (VISIBLE_GAP_JS's parse: y-offset + spread, per layer)
      const reach = (el) => {
        const sh = getComputedStyle(el).boxShadow;
        if (!sh || sh === 'none') return 0;
        return sh.split(/,(?![^(]*\))/).reduce((m, L) => {
          const nums = L.replace(/rgba?\([^)]*\)|color\([^)]*\)/g, '')
            .trim().split(/\s+/).filter((t) => /px$/.test(t))
            .map(parseFloat);
          const y = nums[1] || 0, blur = nums[2] || 0,
                spread = nums[3] || 0;
          return blur === 0 ? Math.max(m, y + spread) : m;
        }, 0);
      };
      const blocks = [...document.querySelectorAll(
        'main > h1, main > section')].filter((e) => e.checkVisibility());
      const rows = [...document.querySelectorAll('#tiles .tile')];
      // a row's visible bottom: its lowest ink, hard shadows included
      const inkBottom = (t) => Math.max(...[...t.querySelectorAll(
          '.tile-name, .bid-card, .rebid textarea, .go')]
        .filter((e) => e.checkVisibility({ visibilityProperty: true }))
        .map((e) => e.getBoundingClientRect().bottom + reach(e)));
      return {
        blocks: blocks.slice(1).map((b, i) => b.getBoundingClientRect().top
          - (blocks[i].getBoundingClientRect().bottom + reach(blocks[i]))),
        rows: rows.slice(1).map((next, i) => ({
          within: rows[i].querySelector('.bid-card, .rebid textarea')
              .getBoundingClientRect().left
            - rows[i].querySelector('.tile-name').getBoundingClientRect()
                .right,
          between: next.querySelector('.tile-name').getBoundingClientRect()
              .top - inkBottom(rows[i]) })),
      };
    };
    const oneGap = (gaps) => gaps.length === 2
      && gaps.every((g) => g > 0 && Math.abs(g - gaps[0]) < 1);
    for (const vp of [DESKTOP, PHONE]) {
      const rh = await makePage(browser, vp);
      await rh.goto(BASE + '/', { waitUntil: 'networkidle0' });
      const landing = await rh.evaluate(rhythm);
      ok(oneGap(landing.blocks), 'one rhythm on the landing page at '
         + vp.width + 'px: name card, description and ledger keep ONE'
         + ' visible gap — ' + JSON.stringify(landing.blocks));
      await rh.goto(BASE + '/onerhythm', { waitUntil: 'networkidle0' });
      await rh.waitForSelector('.tile[data-snym="dee"] .bid-card');
      const resting = await rh.evaluate(cardTwin);
      ok(resting.length === 0, 'at ' + vp.width + 'px the description'
         + " rests in its own card, the ledger card's twin: same"
         + ' borders, radii, hard shadow and paper — '
         + JSON.stringify(resting));
      await rh.click('.tile[data-snym="ann"] .tu');  // the you-pop
      await rh.waitForSelector('.tile.mine .rebid textarea');
      await rh.evaluate(() => document.activeElement.blur());
      const named = await rh.evaluate(rhythm);
      ok(oneGap(named.blocks), 'one rhythm on a named page at '
         + vp.width + 'px: every top-level block keeps the same'
         + ' visible gap to the next — ' + JSON.stringify(named.blocks));
      // [amended for the 2026-12-02 decisions, dreev-approved: the
      // floor tightened from an invented 1.75 to the house's 2:1
      // proximity floor (ATTACHMENT IS A RATIO's Gestalt floor), with
      // the rows at 14px (dreev's 05-ledger-a pick, 2.19:1); at 12px
      // they sat at 1.875:1, under it — a strengthening]
      ok(named.rows.length === 3 && named.rows.every((g) =>
           g.within > 0 && g.between >= 2 * g.within),
         'ledger rows group as rows at ' + vp.width + 'px: the daylight'
         + ' between two rows is at least TWICE the daylight inside one'
         + ' (the 2:1 proximity floor) — ' + JSON.stringify(named.rows));
      await rh.click('#desctoggle');
      await rh.waitForFunction(() =>
        !document.getElementById('desc').classList.contains('viewing'));
      const editing = await rh.evaluate(cardTwin);
      ok(editing.length === 0, 'at ' + vp.width + 'px the description'
         + " with its editor open is still the ledger card's twin — "
         + JSON.stringify(editing));
      await rh.click('#descdiscard');
      await rh.close();
    }

    /* ============ THE LAYOUT AUDITOR (dreev 2026-07-28) ===============
       "Do an elaborate audit for how you're failing to spot that kind
       of brokenness yourself." The failure mode: geometry quals only
       asserted RELATIONS I hypothesized (is the button below?), so a
       state nobody hypothesized about — the resting landing page, a
       flush zero-gap abutment — sailed through every suite. The
       remedy is an INVARIANT, not more point asserts: on any audited
       state, every pair of visible interactive boxes must keep 2px of
       daylight — no overlap, no flush abutment — excluding ancestor
       chains, the z-ladder's declared floaters (tip, banner, gavel,
       corner), and open dialogs (their own layer). Fine-pointer only:
       the coarse hit boxes deliberately overlap by design (negative-
       margin hit inflation), so phone geometry keeps its targeted
       asserts and screenshots instead. */
    const auditLayout = async (page, label) => {
      const bad = await page.evaluate(() => {
        const OVERLAYS = '#tip, #banner, .gavel, .corner';
        const els = [...document.querySelectorAll(
          'button, input, textarea, a, .bid-card, .tile-name,'
          + ' .at-wrap')]
          .filter((e) => !e.closest(OVERLAYS) && !e.closest('dialog'))
          .filter((e) =>
            e.checkVisibility({ visibilityProperty: true }));
        const boxes = els.map((e) => [
          e.tagName + '#' + e.id + '.' + e.className,
          e, e.getBoundingClientRect()]);
        const out = [];
        const GAP = 2;  // flush abutment reads as overlap
        for (let i = 0; i < boxes.length; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            const [na, a, ra] = boxes[i];
            const [nb, b, rb] = boxes[j];
            if (a.contains(b) || b.contains(a)) continue;
            if (ra.width === 0 || rb.width === 0) continue;
            if (ra.right > rb.left - GAP && rb.right > ra.left - GAP
                && ra.bottom > rb.top - GAP
                && rb.bottom > ra.top - GAP) {
              out.push(na + ' vs ' + nb);
            }
          }
        }
        return out;
      });
      ok(bad.length === 0, 'layout audit [' + label + ']: every'
         + ' visible control keeps its 2px of daylight — '
         + JSON.stringify(bad));
    };

    // Accessible names: every visible control says what it is —
    // icon-only controls mirror their tooltip words, bare inputs
    // carry their purpose. A control whose computed name has no
    // letters (×, ✎, 🔒, '') is mute to a screen reader.
    const auditNames = async (page, label) => {
      const mute = await page.evaluate(() => {
        const name = (e) => e.getAttribute('aria-label')
          || (e.labels && e.labels[0] && e.labels[0].textContent)
          || e.textContent.trim()
          || e.getAttribute('placeholder') || '';
        return [...document.querySelectorAll(
          'button, input, textarea, a[href]')]
          .filter((e) => e.checkVisibility({ visibilityProperty: true }))
          .filter((e) => !/[a-zA-Z]/.test(name(e)))
          .map((e) => e.tagName + '#' + e.id + '.' + e.className);
      });
      ok(mute.length === 0, 'accessible-name audit [' + label
         + ']: every visible control wears a lettered name — '
         + JSON.stringify(mute));
    };

    /* ...the whisper text keeps its whisper by SIZE, not by fading
       below contrast: the legend and footer wear full muted ink
       (the old 75%-alpha-of-muted double reduction failed WCAG at
       11px) */
    ok(await fine.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--muted)';
      document.body.append(probe);
      const muted = getComputedStyle(probe).color;
      probe.remove();
      const legend = getComputedStyle(document.querySelector('.legend'));
      const foot = getComputedStyle(document.querySelector('footer'));
      return legend.color === muted && foot.color === muted
        && parseFloat(legend.fontSize) >= 12.5;
    }), 'the legend and footer whisper by size, at full muted ink —'
       + ' never by alpha below contrast');

    /* ============= Story 5c: the buttons left the fields ===============
       Replicata: dreev 2026-07-27: "i don't think i like these
       save/submit buttons beeing inside the field." Expectata: every
       hot field's SAVE/SUBMIT sits fully BELOW the words' box, on the
       field's right flank — never overlaying what's typed. Resultata
       pre-fix: the button overlaid the field's right end (and on a
       phone-narrowed bid box, its middle — story 5b's tap-eater). */
    // window-side helper, stamped into each page that measures
    const BELOW_JS = `window.__below = (field, go) => {
      const f = document.querySelector(field).getBoundingClientRect();
      const g = document.querySelector(go);
      const gr = g.getBoundingClientRect();
      const row = g.closest('.gorow').getBoundingClientRect();
      return [field, gr.top >= f.bottom - 0.5,
              row.right > f.left + f.width / 2];
    };`;
    const fine2 = await makePage(browser, DESKTOP);
    await fine2.goto(BASE + '/fatfinger', { waitUntil: 'networkidle0' });
    await fine2.waitForSelector('.tile[data-snym="bob"]');
    await fine2.evaluate(BELOW_JS);
    await fine2.click('.tile[data-snym="bob"] .rename input');
    await fine2.type('.tile[data-snym="bob"] .rename input', 'x');
    await fine2.click('#roster-input');
    await fine2.type('#roster-input', 'x');
    await fine2.click('#desctoggle');
    await fine2.type('#descedit', 'x');
    await fine2.click('.tile[data-snym="alice"] .tu');
    await fine2.waitForSelector('.tile.mine .rebid textarea');
    await fine2.type('.tile.mine .rebid textarea', 'x');
    await auditLayout(fine2, 'named page, every field hot');
    await auditNames(fine2, 'named page, every field hot');
    /* ===== THE COMMIT STEP IS ONE DISTANCE (dreev's squish report,
       2026-08-14: "the submit button for bids is awkwardly squished
       against the bid field... why is it not consistent with the
       ADD PARTICIPANT button"). The 2026-08-14 design sweep
       measured the same-role daylight at 4.8px for bid/roster/name
       pills but 14.4px for the blub's SAVE (the desc container's
       gap stacking on the class-universal .gorow margin — gaps
       never collapse into margins). Expectata: every commit pill
       sits the SAME daylight below its field, at the researched
       8px within-group step (NN/g proximity + the 8pt scale).
       MEASURED TO THE VISIBLE EDGE (dreev's third look, 2026-08-15,
       "look at the difference between Submit-as and Add-participant"
       — the research verdict: optical spacing beats mathematical,
       Atlassian's own spacing foundation says visual weight may
       deviate from the scale, and a zero-blur offset shadow is a
       geometric copy of the box, i.e. ink, i.e. edge). Your bid
       field wears the --pop lift (a hard 4px drop) and, after a
       resubmission, the stack sheets; a pill measured 8px from the
       BORDER sat ~4px from the INK while ADD PARTICIPANT's flat
       field gave a clean 8. So the visible bottom = border box +
       the box-shadow's largest downward reach, parsed from the
       computed style (never hardcoded: the pop's size lives in one
       token). */
    const VISIBLE_GAP_JS = `window.__vgap = (field, go) => {
      const F = document.querySelector(field);
      const G = document.querySelector(go);
      // the furthest any hard (zero-blur) shadow layer inks below
      // the border box: y-offset + spread, per comma-separated layer
      const reach = (el) => {
        const sh = getComputedStyle(el).boxShadow;
        if (!sh || sh === 'none') return 0;
        // split layers on commas OUTSIDE parens (colors have commas)
        const layers = sh.split(/,(?![^(]*\\))/);
        return layers.reduce((m, L) => {
          const nums = L.replace(/rgba?\\([^)]*\\)|color\\([^)]*\\)/g, '')
            .trim().split(/\\s+/).filter((t) => /px$/.test(t))
            .map(parseFloat);
          // [x, y, blur, spread]; a hard shadow has blur 0
          const y = nums[1] || 0, blur = nums[2] || 0,
                spread = nums[3] || 0;
          return blur === 0 ? Math.max(m, y + spread) : m;
        }, 0);
      };
      return G.getBoundingClientRect().top
        - (F.getBoundingClientRect().bottom + reach(F));
    };`;
    await fine2.evaluate(VISIBLE_GAP_JS);
    {
      const gaps = await fine2.evaluate(() => ({
        roster: __vgap('.addrow .at-wrap', '#roster-go'),
        blub: __vgap('#descedit', '#descgo'),
        bid: __vgap('.tile.mine .rebid textarea',
                    '.tile.mine .rebid .go'),
      }));
      const vals = Object.values(gaps);
      ok(vals.every((v) => Math.abs(v - vals[0]) < 0.5)
           && vals.every((v) => v >= 7.9),
         'the commit step is ONE distance, at least 8px, for every'
         + ' hot field’s pill — measured to the VISIBLE edge (border'
         + ' box + hard-shadow reach) — ' + JSON.stringify(gaps));
    }
    // ...and fixed-copy pills render WHOLE: the bid pill's ellipsis
    // cap must never leak onto the .go family (it chopped dreev's
    // ADD PARTICIPANT to "ADD PARTICIPA…" on its first draft —
    // caught by screenshot, 2026-08-14)
    ok(await fine2.evaluate(() => {
      const whole = (e) => e.scrollWidth <= e.clientWidth;
      return whole(document.getElementById('roster-go'))
        && whole(document.getElementById('descgo'))
        && whole(document.getElementById('descdiscard'));
    }), "fixed-copy pills (ADD PARTICIPANT, SAVE, DISCARD) render"
       + ' their whole labels — no ellipsis outside the bid pill');
    /* ===== ATTACHMENT IS A RATIO (dreev's challenge, 2026-08-15:
       "maybe some amount of squishing is good? it needs to be
       obvious what field the button is attached to"). He was right
       and the previous pass was wrong: it deleted the hot bid row's
       extra clearance below the pill as a vestige, and the pill then
       floated 8px from its own field but only 10.4px from the NEXT
       person's row — ratio 1.3, near-equidistant, the very proximity
       inversion that margin existed to prevent. Its reason had been
       misfiled as a below-the-pill problem; the truth is Gestalt
       proximity (NN/g): a pill reads as attached to its field when
       the gap to its field is CLEARLY smaller than the gap to
       anything else, floor 2:1. ADD PARTICIPANT already sat at 2.2
       (its far neighbor is REVEAL's own 1.1rem standoff), the blub's
       SAVE at 2.5 (the preview's standoff). So the near step stays
       the researched 8px and the pill's row carries clearance below
       until the far gap clears 2x — pinned as the RATIO, so nobody
       can delete the clearance again without failing the reason. */
    ok(await fine2.evaluate(() => {
      const near = __vgap('.tile.mine .rebid textarea',
                          '.tile.mine .rebid .go');
      const tiles = [...document.querySelectorAll('#tiles .tile')];
      const mine = document.querySelector('#tiles .tile.mine');
      const next = tiles[tiles.indexOf(mine) + 1];
      const far = next.getBoundingClientRect().top
        - mine.querySelector('.rebid .go').getBoundingClientRect()
            .bottom;
      window.__bidRatio = far / near;
      return far / near >= 2;
    }), 'the hot bid pill sits at least TWICE as far from the next'
       + ' row as from its own field (Gestalt proximity, 2:1 floor;'
       + ' got ' + await fine2.evaluate(() => window.__bidRatio) + ')');
    // ...and the same law for the other two pills, so the three
    // never drift apart on the axis that matters
    ok(await fine2.evaluate(() => {
      const R = (s) => document.querySelector(s).getBoundingClientRect();
      const ros = (R('#reveal').top - R('#roster-go').bottom)
        / __vgap('.addrow .at-wrap', '#roster-go');
      const blub = (R('#descview').top - R('#descgo').bottom)
        / __vgap('#descedit', '#descgo');
      return ros >= 2 && blub >= 2;
    }), 'ADD PARTICIPANT and SAVE clear the same 2:1 attachment floor');
    // ...and the keyboard reaches everything (the every-control-is-a-
    // tab-stop law): no positive tabindex anywhere (DOM order is tab
    // order), and tabbing from the top visits the stars and the ×s —
    // keyboard users can claim and remove
    ok(await fine2.evaluate(() =>
      document.querySelectorAll(
        '[tabindex]:not([tabindex="-1"]):not([tabindex="0"])')
        .length === 0),
       'no positive tabindex anywhere: DOM order is tab order');
    const tabbed = new Set();
    await fine2.evaluate(() => document.body.focus());
    for (let i = 0; i < 40; i++) {
      await fine2.keyboard.press('Tab');
      tabbed.add(await fine2.evaluate(() => {
        const e = document.activeElement;
        return e.id || String(e.className).split(' ')[0] || e.tagName;
      }));
    }
    ok(['share', 'help', 'descedit', 'tu', 'roster-input', 'x']
         .every((s) => tabbed.has(s)),
       'tab reaches the whole hot page — stars and ×s included: '
       + [...tabbed].join(','));
    /* ===== ...AND UNDER A RESUBMISSION STACK (the very state in
       dreev's screenshot: a second bid stacks a sheet behind the
       card, more ink hanging below the border). The visible edge
       moves down by the sheet; the pill must follow it, keeping the
       one commit step from the INK, and the row rhythm must hold
       (the code hands the sheets' spread back as margin already —
       this pins the pill's side of that deal). */
    await fine2.focus('.tile.mine .rebid textarea');
    await fine2.keyboard.press('Enter');  // bid 1 lands: 'x'
    await fine2.waitForFunction(() =>
      document.querySelector('.tile.mine.has-bid') !== null);
    await fine2.type('.tile.mine .rebid textarea', 'y');
    await fine2.keyboard.press('Enter');  // bid 2: the sheet appears
    await fine2.waitForFunction(() => {
      const ta = document.querySelector('.tile.mine .rebid textarea');
      return ta && parseFloat(ta.style.getPropertyValue('--stack')) > 0;
    });
    await fine2.type('.tile.mine .rebid textarea', 'z');  // hot again
    await fine2.waitForFunction(() => {
      const go = document.querySelector('.tile.mine .rebid .go');
      return go && go.getBoundingClientRect().height > 0;
    });
    ok(await fine2.evaluate(() => {
      const bid = __vgap('.tile.mine .rebid textarea',
                         '.tile.mine .rebid .go');
      const roster = __vgap('.addrow .at-wrap', '#roster-go');
      return Math.abs(bid - roster) < 0.5 && bid >= 7.9;
    }), 'under a resubmission stack the pill keeps the one commit'
       + ' step from the visible edge — the sheet moves the edge,'
       + ' the pill follows');
    await shoot(fine2, 'story-stacked-pill');
    // the editing mode STACKS at every width (dreev 2026-07-30,
    // killing side-by-side: twin texts at equal weight read as a
    // duplicated render, not source-and-preview), and top to bottom
    // it reads: bordered source field (the person cells' twin — THE
    // "editable here" box), its SAVE/DISCARD row directly under it,
    // then the live preview below as plain prose — all inside the
    // blub's own card, the ledger card's twin in either mode
    // [amended for the 2026-12-01 designer round, item D, dreev-
    // approved: was "OUTSIDE any box — the card wears no box of its
    // own in either mode", pinned as transparent paper and border;
    // the card legs now compare to the ledger card, #status]
    ok(await fine2.evaluate(() => {
      const e = document.getElementById('descedit');
      const v = document.getElementById('descview');
      const er = e.getBoundingClientRect();
      const gr = document.getElementById('descgo').closest('.gorow')
        .getBoundingClientRect();
      const vr = v.getBoundingClientRect();
      const es = getComputedStyle(e);
      const card = getComputedStyle(document.getElementById('desc'));
      const ledger = getComputedStyle(document.getElementById('status'));
      const wrap = getComputedStyle(
        document.querySelector('#status .addrow .at-wrap'));
      return er.bottom <= gr.top && gr.bottom <= vr.top - 2
        && Math.abs(er.left - vr.left) < 1
        && es.borderTopStyle === 'solid'
        && es.borderTopColor === wrap.borderTopColor
        && card.backgroundColor === ledger.backgroundColor
        && card.borderTopColor === ledger.borderTopColor;
    }), 'editing mode, top to bottom: bordered source field, its'
       + ' SAVE/DISCARD row, then the preview as plain prose below,'
       + " inside the blub's own card");
    // the desktop column offers a comfortable reading MEASURE
    // (designer loop round 2, 2026-07-30: 27rem was a phone column
    // on every screen — 39ch prose, 19ch bid cells; the canonical
    // guidance is 45-75ch, sweet spot ~66)
    ok(await fine2.evaluate(() => {
      const probe = document.createElement('span');
      probe.textContent = '0'.repeat(10);
      document.body.append(probe);
      const ch = probe.getBoundingClientRect().width / 10;
      probe.remove();
      const cpl = document.getElementById('descview')
        .getBoundingClientRect().width / ch;
      return cpl >= 50 && cpl <= 80;
    }), 'desktop prose reads at a comfortable measure: 50-80'
       + ' characters per line');
    const placements = await fine2.evaluate(() => [
      window.__below('.tile.mine .rebid textarea',
                     '.tile.mine .rebid .go'),
      window.__below('#roster-input', '#roster-go'),
      window.__below('#descedit', '#descgo'),
    ]);
    ok(placements.every(([, isBelow, onRightFlank]) =>
         isBelow && onRightFlank),
       'every commit button sits below its field, on its right flank: '
       + JSON.stringify(placements));
    ok(await fine2.evaluate(() => {
      const go = document.getElementById('roster-go');
      const one = document.querySelector('.tile.mine .rebid .go')
        .getBoundingClientRect().height;
      return go.getBoundingClientRect().height <= one + 2;
    }), 'ADD PARTICIPANT is ONE line, like every sibling pill: a'
       + ' label never breaks inside its own button (it rendered'
       + ' two-line beside 370px of empty card)');
    await shoot(fine2, 'story5c-buttons-below');
    /* Replicata (the 2026-12-01 designer round, item O; dreev approved
       the spec change): a named page with every kind of field showing
       — person cells, the + row, the blub's source field. Expectata:
       the FIELD family wears ONE boundary ink, still a real boundary
       (WCAG 1.4.11: >= 3:1 against the paper it sits on), yet quieter
       than the cards' outlines, which keep text ink — outline weight
       carries hierarchy again (the 07-22 FIELD+CARD ruling's "solid
       quiet border"). Resultata: every field wore the cards' own text
       ink, 13:1 on white, so the ledger read as a form. */
    // window-side ink helpers (VISIBLE_GAP_JS's precedent): a computed
    // color as [r, g, b, a] — the legacy rgb()/rgba() form, or the
    // color(srgb ...) a color-mix computes to; anything else THROWS —
    // an element's PAPER (every ancestor's background composited over
    // the white canvas; element opacity deliberately ignored: no field
    // measured with it sits in a dimmed section), and WCAG 2's
    // contrast of an ink laid over an element's paper
    const INK_JS = `window.__ink = (() => {
      const rgba = (c) => {
        const m = c.match(/^rgba?\\(([^)]*)\\)$/)
          || c.match(/^color\\(srgb ([^)]*)\\)$/);
        if (!m) throw new Error('unparsed color: ' + c);
        const p = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(Number);
        const k = c.startsWith('color') ? 255 : 1;
        return [p[0] * k, p[1] * k, p[2] * k, p.length > 3 ? p[3] : 1];
      };
      const over = ([r, g, b, a], base) =>
        [r, g, b].map((v, i) => v * a + base[i] * (1 - a));
      const paper = (el) => {
        const chain = [];
        for (let e = el.parentElement; e; e = e.parentElement) {
          chain.unshift(e);
        }
        return chain.reduce((acc, e) =>
          over(rgba(getComputedStyle(e).backgroundColor), acc),
          [255, 255, 255]);
      };
      const linear = (byte) => {
        const v = byte / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      const lum = (p, i) => 0.2126 * linear(p[i])
        + 0.7152 * linear(p[i + 1]) + 0.0722 * linear(p[i + 2]);
      const contrast = (a, b, i = 0) => {
        const x = lum(a, i), y = lum(b, i);
        return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
      };
      const on = (ink, el) => {
        const p = paper(el);
        return contrast(over(rgba(ink), p), p);
      };
      const pixels = async (png) => {
        const img = new Image();
        img.src = 'data:image/png;base64,' + png;
        await img.decode();
        const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d',
          { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, img.width, img.height);
      };
      return { on, contrast, pixels };
    })();`;
    await fine2.evaluate(INK_JS);
    ok(await fine2.evaluate(() => {
      const fields = [...document.querySelectorAll('#tiles .tile-name'),
        document.querySelector('#status .addrow .at-wrap'),
        document.getElementById('descedit')];
      const ink = (e) => getComputedStyle(e).borderTopColor;
      const card = ink(document.getElementById('status'));
      const round = (x) => Math.round(x * 100) / 100;
      window.__fieldInk = { field: ink(fields[0]), card,
        on: fields.map((f) => round(__ink.on(ink(f), f))),
        cardOn: fields.map((f) => round(__ink.on(card, f))) };
      return fields.length >= 4
        && fields.every((f) => f.checkVisibility())
        && fields.every((f) => ['Right', 'Bottom', 'Left'].every((s) =>
             getComputedStyle(f)['border' + s + 'Color'] === ink(f))
           && ink(f) === ink(fields[0]))
        && card === getComputedStyle(document.body).color
        && fields.every((f) => __ink.on(ink(f), f) >= 3
             && __ink.on(ink(f), f) < __ink.on(card, f));
    }), 'the FIELD family — person cells, + row, blub source — wears'
       + ' ONE boundary ink, >= 3:1 on its own paper (WCAG 1.4.11) yet'
       + ' quieter than the card outline, which keeps text ink: '
       + JSON.stringify(await fine2.evaluate(() => window.__fieldInk)));
    const fresh = await makePage(browser, DESKTOP);
    await fresh.goto(BASE + '/', { waitUntil: 'networkidle0' });
    await auditLayout(fresh, 'landing, resting');
    // the corner chips own their strip (designer loop round 3,
    // 2026-07-30): share/help sat straddling the first card's top
    // border — half in, half out, the border line running behind
    // them — on every page at every width (the auditor never saw it:
    // a card is not a control)
    ok(await fresh.evaluate(() =>
      document.querySelector('.corner').getBoundingClientRect().bottom
        <= document.querySelector('main .card').getBoundingClientRect()
             .top - 2),
       'the corner chips sit wholly in the page margin: daylight'
       + ' between them and the first card');
    /* ONE LABEL RECIPE (item L, the 2026-12-01 designer round, dreev-
       approved). Replicata: the landing page, the one place both
       eyebrows show — the naming label over its field and the
       ledger's column heads. Expectata: the eyebrows share ONE weight
       and ONE tracking (relative to their size), and wherever the
       chrome tracks capitals it tracks them inside Butterick's 5-12%
       band (Practical Typography, "Letterspacing"). Resultata pre-fix:
       the naming label at 900 weight and 12% tracking, PARTICIPANTS at
       900 and 8% (one role, two recipes), REVEAL! at 18%, outside the
       band. */
    {
      const bad = await fresh.evaluate(() => {
        const out = [];
        const track = (e) => parseFloat(getComputedStyle(e).letterSpacing)
          / parseFloat(getComputedStyle(e).fontSize);
        const lab = document.querySelector('label[for="slug"]');
        const th = document.querySelector('.th-person');
        const [lw, tw] = [lab, th].map((e) => getComputedStyle(e).fontWeight);
        if (lw !== tw || Math.abs(track(lab) - track(th)) > 0.002) {
          out.push('eyebrows differ: ' + lw + '/' + track(lab).toFixed(3)
            + ' vs ' + tw + '/' + track(th).toFixed(3));
        }
        for (const e of document.querySelectorAll('body *')) {
          if (!e.checkVisibility()) continue;
          const cs = getComputedStyle(e);
          if (cs.letterSpacing === 'normal'
              || parseFloat(cs.letterSpacing) === 0) continue;
          const own = [...e.childNodes].filter((n) => n.nodeType === 3)
            .map((n) => n.textContent).join('');
          const caps = cs.textTransform === 'uppercase' || !/[a-z]/.test(own);
          if ((own.match(/[a-zA-Z]/g) || []).length < 2 || !caps) continue;
          if (track(e) < 0.048 || track(e) > 0.122) {
            out.push((e.id || e.className || e.tagName) + ' tracked '
              + track(e).toFixed(3));
          }
        }
        return out;
      });
      ok(bad.length === 0, 'the eyebrows share one weight and one'
         + ' tracking, and every tracked caps label sits in'
         + " Butterick's 5-12% band: " + bad.join('; '));
    }
    await shoot(fresh, 'story5d-landing-resting');
    // ...and the landing's one field joins the family (item O): the
    // auction name wears the + row's boundary ink, >= 3:1 on its
    // card, quieter than that card's own text-ink outline
    // [amended for the 2026-12-01 review, dreev-approved round: it
    // extends the item O qual on fine2 above ("the FIELD family —
    // person cells, + row, blub source"), whose named page never shows
    // the naming field. Replicata: the bare landing page, the one
    // place the auction-name field shows. Expectata: that field wears
    // the family's quiet boundary ink. Resultata: like every field it
    // wore the card's own text ink, --fg, before item O.]
    await fresh.evaluate(INK_JS);
    ok(await fresh.evaluate(() => {
      const slug = document.getElementById('slug');
      const ink = (e) => getComputedStyle(e).borderTopColor;
      const card = ink(slug.closest('.card'));
      window.__slugInk = ink(slug) + ' at '
        + __ink.on(ink(slug), slug).toFixed(2) + ':1 vs the card\'s '
        + card + ' at ' + __ink.on(card, slug).toFixed(2) + ':1';
      return ink(slug)
          === ink(document.querySelector('#status .addrow .at-wrap'))
        && card === getComputedStyle(document.body).color
        && __ink.on(ink(slug), slug) >= 3
        && __ink.on(ink(slug), slug) < __ink.on(card, slug);
    }), "the landing's auction-name field wears the field family's"
       + ' quiet boundary ink: '
       + await fresh.evaluate(() => window.__slugInk));
    await fresh.evaluate(BELOW_JS);
    // the landing affordances (dreev 2026-07-28): no red on arrival
    // (touched validation), the one action visible but grayed
    ok(await fresh.evaluate(() => {
      const a = document.getElementById('slug');
      const go = document.getElementById('namego');
      return !a.classList.contains('visited')
        && getComputedStyle(a).filter === 'none'
        && go.checkVisibility({ visibilityProperty: true })
        && go.disabled;
    }), 'the landing page: no premature red, and its one action'
       + ' already visible, grayed until there is a name');
    ok(await fresh.evaluate(() => {
      const dim = parseFloat(getComputedStyle(
        document.getElementById('desc')).opacity);
      return document.getElementById('share').disabled
        && !document.getElementById('help').disabled
        && dim < 1 && dim >= 0.55  // dimmed, never illegible
        && parseFloat(getComputedStyle(
             document.getElementById('status')).opacity) === dim;
    }),
       'an unnamed page is a ONE-action page: description and ledger'
       + ' wait grayed, share is a link to nowhere and disabled, help'
       + ' stays live');
    await fresh.keyboard.press('Tab');  // wander off, name still blank
    ok(await fresh.evaluate(() => {
      const cs = getComputedStyle(document.getElementById('slug'));
      return cs.filter.includes('drop-shadow')
        && cs.outlineStyle === 'solid';
    }), 'a blank name left behind GLOWS the objection (red only'
       + ' after you have been and gone — the touched convention)');
    await fresh.click('#slug');
    await fresh.type('#slug', 'gorows');
    ok(await fresh.evaluate(() =>
         document.getElementById('namego').textContent
           === startCopy('gorows')),
       'the commit button narrates the deed live: the typed name'
       + " rides in dreev's copy");
    ok(await fresh.evaluate(() => {
      const go = document.getElementById('namego');
      const cs = getComputedStyle(go);
      return !go.disabled && cs.color === 'rgb(255, 255, 255)'
        && go.getBoundingClientRect().height > 28
        && Math.abs(go.getBoundingClientRect().left
             - document.getElementById('slug')
                 .getBoundingClientRect().left) < 2;
    }), 'armed, the start button is the page hero: big, filled,'
       + " left-justified under its field");
    ok((await fresh.evaluate(() =>
         window.__below('#slug', '#namego')))[1],
       "the auction name's commit button sits below its field too");
    await auditLayout(fresh, 'landing, name typed');
    // ...and the glow rides every field objection (dreev 2026-07-28:
    // "glowy red, not just a red outline" — Bootstrap's convention)
    await fresh.keyboard.press('Enter');
    await fresh.waitForFunction(() => location.pathname === '/gorows');
    ok(await fresh.evaluate(() =>
      !document.getElementById('share').disabled
      && getComputedStyle(document.getElementById('desc')).opacity
           === '1'
      && getComputedStyle(document.getElementById('status')).opacity
           === '1'),
       'naming wakes the whole page: cards at full ink, share live');
    /* Replicata (dreev 2026-07-28: "you forgot to ungray when the
       auction name is chosen"): naming via the START BUTTON left the
       page gray — the body-level :has(#slug:enabled) never
       re-evaluated on the click path's disable, while the Enter path
       (the only one a qual walked) happened to recalc. Expectata:
       BOTH commit gestures wake the page. */
    const clicker = await makePage(browser, DESKTOP);
    await clicker.goto(BASE + '/', { waitUntil: 'networkidle0' });
    await clicker.type('#slug', 'clickstart');
    await clicker.click('#namego');
    await clicker.waitForFunction(() =>
      location.pathname === '/clickstart');
    await clicker.waitForFunction(() =>
      getComputedStyle(document.getElementById('desc')).opacity === '1'
      && getComputedStyle(document.getElementById('status')).opacity
           === '1'
      && !document.getElementById('share').disabled
      && getComputedStyle(document.querySelector('.field .gorow'))
           .display === 'none');
    ok(true, 'clicking the start button wakes the page exactly like'
       + ' Enter: full ink, live share, the button retired');
    /* THE NAMEPLATE, BY EVERY COMMIT GESTURE (item T). Replicata: name
       a fresh auction each way a person can — click START, press
       Enter, tap START on a phone. Expectata: before the commit the
       unnamed page keeps its naming card and shows no nameplate; after
       it the card retires and the name stands as the page's nameplate
       IN PLACE (no reload), a real level-1 heading whose accessible
       name is the name itself (its tip rides data-tip, never
       aria-label), under the corner chips' own strip. Resultata
       pre-fix: no nameplate — the committed name stayed a disabled
       input inside the naming card, at body size. (The before-commit
       leg is a fence, green on both sides of the change: it guards
       the swap's other direction, the landing's naming card.) */
    const christen = {
      click: (pg) => pg.click('#namego'),
      enter: (pg) => pg.keyboard.press('Enter'),
      tap: (pg) => pg.tap('#namego'),
    };
    for (const [how, vp] of [['click', DESKTOP], ['enter', DESKTOP],
                             ['tap', PHONE]]) {
      const pg = await makePage(browser, vp);
      await pg.goto(BASE + '/', { waitUntil: 'networkidle0' });
      ok(await pg.evaluate(() => {
        const t = document.getElementById('nameplate');
        return document.getElementById('slug').closest('.card')
            .checkVisibility()
          && (t === null || !t.checkVisibility());
      }), 'the unnamed page keeps its naming card and shows no'
         + ' nameplate (' + how + ')');
      await pg.evaluate(() => { window.__sameDoc = true; });
      const name = 'christen' + how;
      await pg.type('#slug', name);
      await christen[how](pg);
      await pg.waitForFunction((n) => location.pathname === '/' + n, {},
        name);
      ok(await pg.evaluate((n) => {
        const t = document.getElementById('nameplate');
        return window.__sameDoc === true
          && !document.getElementById('slug').closest('.card')
               .checkVisibility()
          && t !== null && t.checkVisibility() && t.textContent === n;
      }, name), 'the ' + how + ' commit retires the naming card and'
         + ' stands the name up as the nameplate, in place (no reload)');
      const head = await pg.$('#nameplate');
      const ax = head && await pg.accessibility.snapshot({ root: head });
      ok(ax && ax.role === 'heading' && ax.level === 1 && ax.name === name,
         'the ' + how + ' nameplate is a real level-1 heading named by'
         + ' the name itself: ' + JSON.stringify(ax));
      ok(await pg.evaluate(() => {
        const t = document.getElementById('nameplate');
        return t !== null
          && document.querySelector('.corner').getBoundingClientRect()
               .bottom <= t.getBoundingClientRect().top - 2;
      }), 'the corner chips keep their own strip above the nameplate ('
         + how + ')');
      await pg.close();
    }
    /* THE BOOT HOLDS ITS LINE (item T, the 2026-12-01 designer round).
       Replicata: open a named auction's URL — a name that fits one
       line — on a touch phone, with app.js slow to arrive (held on
       the wire until the qual has measured; it is the body's last
       script, so the page lays out and paints everything above it
       first). Expectata: the description card stands where it will
       stay — its top while app.js is still pending equals its top
       once init has named the page (within 1px): the empty nameplate
       reserved the very line the name lands in. Resultata pre-fix:
       the landing-shaped naming card (label, empty field) painted
       first, and init's commit trim then pulled the description up
       about 10px on the traffic path — every shared link's
       arrival. */
    {
      let release;
      const appJs = new Promise((r) => { release = r; });
      const boot = await makePage(browser, PHONE, { '/app.js': hold(appJs) });
      const landed = boot.goto(BASE + '/bootline',
        { waitUntil: 'networkidle0' });
      // [amended for the 2026-12-01 review, dreev-approved round: any
      // throw before release() below — a waitForFunction timeout, say —
      // closed the browser under this still-pending navigation, and its
      // unhandled rejection ("Navigating frame was detached") killed the
      // run before the real error could print. The catch only marks the
      // orphan handled; the await below still judges the landing.]
      landed.catch(() => {});
      // stringles.js has run (so the stylesheet has too: scripts wait
      // on it) and app.js has not: the paint before init
      await boot.waitForFunction(() =>
        typeof nameStoneTip === 'string' && document.getElementById('desc'), { polling: 50 });
      const before = await boot.evaluate(() => ({
        pending: typeof wireUp === 'undefined',
        top: document.getElementById('desc').getBoundingClientRect().top,
      }));
      release();
      await landed;
      await boot.waitForFunction(() =>
        typeof wireUp === 'function'
        && document.getElementById('slug').disabled
        && !document.getElementById('status').classList
             .contains('stale'));
      const after = await boot.evaluate(() =>
        document.getElementById('desc').getBoundingClientRect().top);
      ok(before.pending && Math.abs(after - before.top) < 1,
         "a named URL's first paint holds its line: the description"
         + ' stands where it stays once init names the page ('
         + JSON.stringify({ ...before, after }) + ')');
      await boot.close();
    }
    /* ...AND THE BARE LANDING HOLDS ITS LINE TOO (the 2026-12-02
       decisions, 02-coldload-a, dreev's C: "conditioning on the URL
       seems reasonable here"). Replicata: open the bare landing page,
       /, on a touch phone with the copy and app scripts held before
       execution. Expectata: the cold first paint is already the landing's
       final shape — the description card's top, and the footer's top
       (the page's last block, so anything above it that grows at init
       moves it), each stand where they stay once init has stamped the
       page unnamed (within 1px). Resultata pre-fix: before app.js the
       page could only read as named — no naming card — so init's swap
       dropped the naming card in above the description, pushing the
       description 131px and the footer 183px down. A second jump
       survived at 320–375px: reserving one line for a two-line
       caption pushed the footer down 19px as the copy arrived. */
    const landings = [320, 340, 360, 375, PHONE.width].map(width => [width, '/', PHONE.deviceScaleFactor]);
    // Go Live serves the raw source at either URL. At 375px its footer
    // moved 19px on / and 151px on /index.html when the scripts arrived.
    landings.push([375, '/', 1], [375, '/index.html', 1]);
    for (const [width, route, deviceScaleFactor] of landings) {
      const copy = Promise.withResolvers(), app = Promise.withResolvers();
      const cold = await makePage(browser, { ...PHONE, width, deviceScaleFactor }, {
        '/stringles.js': hold(copy.promise), '/app.js': hold(app.promise),
      });
      const landed = cold.goto(BASE + route, { waitUntil: 'networkidle0' });
      landed.catch(() => {});  // the orphan guard above, same reason
      await cold.waitForSelector('script[src="stringles.js"]');
      await cold.waitForNetworkIdle({ concurrency: 2, idleTime: 250 });
      const tops = () => ({
        painted: performance.getEntriesByName('first-contentful-paint').length > 0,
        copy: typeof nameStoneTip !== 'undefined', app: typeof wireUp !== 'undefined',
        caption: document.getElementById('reveal') &&
          getComputedStyle(document.getElementById('reveal'), '::after').content,
        tip: document.getElementById('reveal')?.dataset.tip,
        desc: document.getElementById('desc')?.getBoundingClientRect().top,
        footer: document.querySelector('footer')?.getBoundingClientRect().top,
      });
      const before = await cold.evaluate(tops);
      copy.resolve();
      await cold.waitForFunction(() => typeof nameStoneTip === 'string'
        && document.querySelector('footer')
        && performance.getEntriesByName('first-contentful-paint').length);
      await cold.evaluate(() => document.fonts.ready);
      const between = await cold.evaluate(tops);
      app.resolve();
      await landed;
      // init's landing leg runs whole in app.js's own turn (no await
      // on it): the page stamped unnamed, the caret in the name field
      await cold.waitForFunction(() =>
        typeof wireUp === 'function'
        && document.body.classList.contains('unnamed')
        && document.activeElement === document.getElementById('slug'));
      const after = await cold.evaluate(tops);
      const seen = JSON.stringify({ width, route, deviceScaleFactor, before, between, after });
      ok(after.tip === await cold.evaluate(() => needNameTip),
         'the landing tooltip comes from its canonical words in stringles.js: ' + seen);
      ok(!before.copy && !before.app && between.copy && !between.app && after.app,
         'observed the landing before scripts, between copy and app, and after init: ' + seen);
      for (const paint of [before, between].filter(frame => frame.painted)) {
        ok(Math.abs(after.desc - paint.desc) < 1 && Math.abs(after.footer - paint.footer) < 1,
           'the description and footer stand where init leaves them at each paint: ' + seen);
        ok(after.tip && paint.caption === JSON.stringify(after.tip),
           'the landing shows the gray reason at each paint: ' + seen);
      }
      await cold.close();
    }
    /* ===== EVERY FIELD RING SITS OUTSIDE ITS BORDER (the 2026-12-02
       decisions, 06-dark-b, dreev's "ring outside" for all seven field
       rings, focus and objection alike) =====
       Replicata: on a desktop, focus each kind of field — the
       landing's auction name, a person's name cell, the + row, your
       bid editor, the blub's source — raise the objections (a blank
       auction name left behind; an overlong + row name, bid and blub,
       each put in while its field still has focus), and Tab onto a
       button. Expectata: every field ring is drawn OUTSIDE the field's
       own border, exactly as the keyboard-focused button's ring is:
       the same outline-offset, never a negative one. Resultata: every
       field ring sat at -1px, overlapping the field's quiet border, so
       focus read as a faint hue change (on your own green bid field it
       nearly vanished), while every button's ring stood 1px off its
       edge. */
    gas.handle({ action: 'add', slug: 'ringside', snym: 'ann',
      usid: 'usid-ringside-ann' });
    gas.handle({ action: 'add', slug: 'ringside', snym: 'bob',
      usid: 'usid-ringside-bob' });
    {
      // a drawn ring as its host's computed outline
      const ring = (sel) => {
        const cs = getComputedStyle(document.querySelector(sel));
        return { style: cs.outlineStyle,
                 width: parseFloat(cs.outlineWidth),
                 offset: parseFloat(cs.outlineOffset),
                 color: cs.outlineColor };
      };
      const err = (pg) => pg.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--err-fg)';
        document.body.append(probe);
        const danger = getComputedStyle(probe).color;
        probe.remove();
        return danger;
      });
      const rp = await makePage(browser, DESKTOP);
      await rp.goto(BASE + '/', { waitUntil: 'networkidle0' });
      const rings = {};  // label -> [ring, does it have to be red?]
      // the landing's auction name holds the caret from arrival
      await rp.waitForFunction(() =>
        document.activeElement === document.getElementById('slug'));
      rings['auction name, focused'] = [await rp.evaluate(ring, '#slug'),
                                        false];
      // Shift+Tab: the keyboard lands on the button before the field
      // (focus-visible by keyboard, the button ring's own state), and
      // the name left blank behind it raises its objection
      await rp.keyboard.down('Shift');
      await rp.keyboard.press('Tab');
      await rp.keyboard.up('Shift');
      const button = await rp.evaluate(() => {
        const b = document.activeElement;
        const cs = getComputedStyle(b);
        return { at: b.tagName + '#' + b.id,
                 visible: b.tagName === 'BUTTON'
                   && b.matches(':focus-visible'),
                 style: cs.outlineStyle,
                 width: parseFloat(cs.outlineWidth),
                 offset: parseFloat(cs.outlineOffset) };
      });
      rings['auction name, blank and left behind'] =
        [await rp.evaluate(ring, '#slug'), await err(rp)];
      await rp.goto(BASE + '/ringside', { waitUntil: 'networkidle0' });
      await rp.waitForSelector('.tile[data-snym="bob"]');
      await rp.click('.tile[data-snym="bob"] .rename input');
      rings["a person's name cell, focused"] = [await rp.evaluate(ring,
        '.tile[data-snym="bob"] .tile-name'), false];
      await rp.keyboard.press('Escape');  // leaves, renaming nothing
      await rp.click('#roster-input');
      rings['the + row, focused'] =
        [await rp.evaluate(ring, '.addrow .at-wrap'), false];
      await rp.type('#roster-input', 'x'.repeat(21));  // overlong: the
                                                        // live objection
      rings['the + row, focused and objecting'] =
        [await rp.evaluate(ring, '.addrow .at-wrap'), await err(rp)];
      await rp.keyboard.press('Escape');  // the words and their ring go
      await rp.click('.tile[data-snym="ann"] .tu');  // claiming drops the
      await rp.waitForFunction(() =>     // caret in your bid editor
        document.activeElement === document.querySelector(
          '.tile.mine .rebid textarea'));
      rings['your bid editor, focused'] =
        [await rp.evaluate(ring, '.tile.mine .rebid textarea'), false];
      // one paste-like insertion past each limit (160 for a bid, 2000
      // for the blub): the live objection, focus kept
      await rp.keyboard.sendCharacter('x'.repeat(161));
      rings['your bid editor, focused and objecting'] =
        [await rp.evaluate(ring, '.tile.mine .rebid textarea'),
         await err(rp)];
      await rp.keyboard.press('Escape');  // the draft and its ring go
      await rp.click('#desctoggle');
      await rp.waitForFunction(() =>
        document.activeElement === document.getElementById('descedit'));
      rings["the blub's source, focused"] =
        [await rp.evaluate(ring, '#descedit'), false];
      await rp.keyboard.sendCharacter('x'.repeat(2001));
      rings["the blub's source, focused and objecting"] =
        [await rp.evaluate(ring, '#descedit'), await err(rp)];
      await rp.click('#descdiscard');
      ok(button.visible && button.style !== 'none' && button.width > 0
         && Object.values(rings).every(([r, red]) =>
              r.style !== 'none' && r.width > 0
              && (red === false || r.color === red)
              && r.offset === button.offset && r.offset >= 0),
         'every field ring sits OUTSIDE its border, as a keyboard-focused'
         + " button's does: the same outline-offset, never negative, for"
         + ' focus and objection rings alike — '
         + JSON.stringify({ button, rings }));
      await rp.close();
    }
    await fresh.type('#roster-input', 'x'.repeat(21));
    await fresh.keyboard.press('Enter');  // the overlong objection
    ok(await fresh.evaluate(() =>
      getComputedStyle(document.querySelector('.addrow .at-wrap'))
        .filter.includes('drop-shadow')),
       'the objection ring glows, not just outlines (on the + row it'
       + ' rings the wrapper, where the ring lives)');

    /* ================= Story 6: two thumbs, one alice ==================
       Roommates both open /squabble on their phones; the roster lists
       alice and bea, unclaimed. Phone 1 taps alice's star. Phone 2 —
       its screen still showing alice open (no poll yet) — taps alice
       too. Post-takeover-ruling (dreev 2026-07-21, after faire's
       lockout): the later tap TAKES the seat, phone 1 converges
       QUIETLY to the filled-but-live star (its tooltip naming the
       anym that took it), takes bea instead, and the game plays out
       normally — one holder per seat throughout, honor system. */
    gas.handle({ action: 'add', slug: 'squabble',
      snym: 'alice', usid: 'usid-squabble-alice' });
    gas.handle({ action: 'add', slug: 'squabble',
      snym: 'bea', usid: 'usid-squabble-bea' });
    const p1 = await makePage(browser, mobileViewport);
    const p2 = await makePage(browser, mobileViewport);
    await p1.goto(BASE + '/squabble', { waitUntil: 'networkidle0' });
    await p2.goto(BASE + '/squabble', { waitUntil: 'networkidle0' });
    await p1.tap('.tile[data-snym="alice"] .tu');
    await p1.waitForSelector('.tile[data-snym="alice"].mine');
    ok(await p2.$eval('.tile[data-snym="alice"] .tu',
        (e) => !e.disabled),
       "phone 2's stale screen still offers alice: the race is on");
    await p2.tap('.tile[data-snym="alice"] .tu');
    await p2.waitForSelector('.tile[data-snym="alice"].mine');
    await p1.waitForFunction(() =>
      document.querySelector('.tile[data-snym="alice"] .tu.taken')
      && !document.querySelector('#tiles .rebid'));
    ok(await p1.evaluate(() =>
      document.getElementById('banner').hidden
      && !document.querySelector('.tile[data-snym="alice"] .tu')
           .disabled
      && document.querySelector('.tile[data-snym="alice"] .tu')
           .getAttribute('data-tip')
           // the tip up to the anym, whatever the copy says — and
           // TENTATIVE here (dreev's item 6): phone 2 has claimed
           // but not bid, so the seat is still one tap from anyone
           .startsWith(tentativeTip('').slice(0, -1))),
       'phone 1 is unseated QUIETLY: no red banner — the star fills'
       + ' in, stays live, and its tooltip says whose thumb took it');
    await p1.tap('.tile[data-snym="bea"] .tu');
    await p1.waitForSelector('.tile[data-snym="bea"].mine .rebid textarea');
    ok(true, 'phone 1 takes the open seat instead, one tap');
    await p1.type('.tile.mine .rebid textarea', 'a dozen eggs');
    await p1.keyboard.press('Enter');
    await p1.waitForSelector('.tile.mine.has-bid');
    await p2.type('.tile.mine .rebid textarea', 'my parking spot');
    // the OTHER thumb goes by button: typing woke SUBMIT, and the
    // tap's own blur must not vanish it mid-press (the hot class
    // holds through the mousedown-blur-click sequence)
    await p2.waitForFunction(() =>
      document.querySelector('.tile.mine .rebid .go')
        .checkVisibility({ visibilityProperty: true }));
    await p2.tap('.tile.mine .rebid .go');
    await p2.waitForSelector('.tile.mine.has-bid');
    // park the caret back in the (clean) committed editor: hot is
    // DIRTY-only (2026-07-27), so no SUBMIT stands on a committed
    // bid even while the caret sits in it
    await p2.click('.tile.mine .rebid textarea');
    await p1.waitForFunction(() =>
      !document.getElementById('reveal').disabled);
    await p1.tap('#reveal');
    await p1.waitForFunction(() =>  // the OTHER thumb's bid unmasks
      document.getElementById('status').textContent
        .includes('my parking spot'));
    ok(true, 'and the game plays out: both bids in, revealed by thumb');
    // The complement of the caught-draft case (dreev's old bug note
    // "no submit button when the auction is closed"): both bids were
    // COMMITTED, so no SUBMIT stands on the closed auction — nor did
    // one stand before it: hot is dirty-only, and neither field holds
    // a draft. The visibility check pins the CSS half (.gorow hides
    // unless .hot) that the jsdom quals can't see.
    await p2.waitForFunction(() =>
      document.body.classList.contains('revealed'));
    const goGone = async (page) => {
      await page.waitForFunction(() =>  // the 0.35s collapse grace
        !document.querySelector('.tile.mine .rebid .go')
          .checkVisibility({ visibilityProperty: true }));
      return true;
    };
    ok(await goGone(p1) && await goGone(p2),
       'no draft, no button: on the closed auction both committed'
       + " bids' SUBMITs are gone, not grayed");

    /* ====== the gavel catches a half-typed revision ==================
       [FLIPPED 2026-07-27: the emergent auto-submit (blessed
       2026-07-17, when disabling a focused editor blurred it in real
       Chrome and blur-commit raced the draft against the gavel) died
       with blur-commits. FLIPPED AGAIN 2026-08-15, dreev's ruling
       and copy after the schelling postmortem: the staying draft
       wore the revealed-card costume and read as the accepted bid —
       dantheman saw his unsent "signal" while the record said
       "reel 'm inn".] Replicata: ann edits her bid, never submits;
       the reveal lands elsewhere. Expectata: the editor shows the
       RECORD (her committed bid), the unsent words come back in the
       missedGavelBanner, the draft slot is pruned, and — clean
       editor, no draft — no SUBMIT stands, grayed or otherwise. */
    const wire = await makePage(browser, DESKTOP);
    gas.handle({ action: 'add', slug: 'wirestory',
      snym: 'ann', usid: 'usid-wirestory-ann' });
    gas.handle({ action: 'add', slug: 'wirestory',
      snym: 'bee', usid: 'usid-wirestory-bee' });
    gas.handle({ action: 'bid', slug: 'wirestory',
      snym: 'bee', usid: 'usid-wirestory-bee',
                 xbid: 'bee bid' });
    await wire.goto(BASE + '/wirestory', { waitUntil: 'networkidle0' });
    await claimRow(wire, 'ann');
    await wire.type('.tile.mine .rebid textarea', 'first word');
    await wire.keyboard.press('Enter');
    await wire.waitForSelector('.tile.mine.has-bid');
    await wire.click('.tile.mine .rebid textarea');
    await wire.keyboard.press('End');  // caret to the end, not the click point
    await wire.keyboard.type('!!!');  // a dirty, focused revision
    gas.handle({ action: 'reveal', slug: 'wirestory' });
    await wire.waitForFunction(() =>
      document.querySelector('.tile.mine .rebid textarea').disabled);
    await new Promise((r) => setTimeout(r, 300));  // an auto-submit
                                    // would be on the wire by now
    ok(await wire.evaluate((want) => {
      const ed = document.querySelector('.tile.mine .rebid textarea');
      const go = document.querySelector('.tile.mine .rebid .go');
      return ed.value === 'first word'
        && !go.checkVisibility({ visibilityProperty: true })
        && !document.getElementById('banner').hidden
        && document.getElementById('banner').textContent.includes(want)
        && !('bid' in JSON.parse(localStorage
              .getItem('tauction-drafts:wirestory') || '{}'));
    }, STR.missedGavelBanner('first word!!!', 'first word')),
       'the gavel hands the unsent words back: the editor shows the'
       + ' RECORD, the banner speaks both truths, the slot is pruned,'
       + ' and no SUBMIT stands on the clean committed editor');
    ok(gas.handle({ action: 'state', slug: 'wirestory' }).bids
         .find((b) => b.usid === 'usid-wirestory-ann').xbid === 'first word',
       'the sheet keeps the pre-gavel bid');
    await auditLayout(wire, 'revealed page, draft handed back');
    await auditNames(wire, 'revealed page, draft handed back');
    // ...and the page's weather changed at the close (dreev
    // 2026-07-27: the paper warms as another subtle indicator), with
    // the Closed line sitting a full breath under the ledger
    ok(await wire.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.backgroundColor = 'var(--bg)';
      document.body.append(probe);
      const paper = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return document.body.classList.contains('revealed')
        && getComputedStyle(document.body).backgroundColor !== paper
        // re-derived 2026-08-10: the 1.1rem breath lives on the
        // tombstone ROW now (stamp, Archive, deck share it)
        && parseFloat(getComputedStyle(document
             .querySelector('#status .tombstone')).marginTop) > 12;
    }), 'a closed auction changes the weather: the body tints off the'
       + ' resting paper and the tombstone row gets its air');

    /* ====== the fresh-URL eager typist (dreev 2026-07-30) ============
       Replicata: arrive at a brand-new URL — no cached snapshot — on
       a slow wire (1.5s a call; the live API takes 2-3), and type
       two participants immediately. Expectata: both rows ON SCREEN
       at the keystrokes, the server catching up behind. Resultata
       pre-fix: nothing painted until the LAST write settled — 7-10s
       of dead screen against live Apps Script, the "takes forever
       for anything to get through" report, in both browsers. */
    readDelay = 1500;
    opDelay = 1500;
    const eag = await makePage(browser, DESKTOP);
    await eag.goto(BASE + '/eagertype',
      { waitUntil: 'domcontentloaded' });
    await eag.waitForSelector('#roster-input');
    await addName(eag, 'ann');
    await addName(eag, 'bob');
    ok(await eag.evaluate(() =>
      document.querySelectorAll('#tiles .tile').length === 2),
       'two adds on a fresh slow-wire page paint at the keystrokes');
    readDelay = 0;
    opDelay = 0;
    // The pinned-gavel fix decoupled the gray from the writes: calm
    // arrives at the ARRIVAL ANSWER, mid-adds. So wait on the real
    // condition — the server holding both seats — not on the gavel
    // (which was only ever a proxy for the settle).
    for (let i = 0; gas.handle({ action: 'state', slug: 'eagertype' })
           .seats.length < 2; i++) {
      if (i >= 200) throw new Error('eagertype adds never landed');
      await new Promise((r) => setTimeout(r, 50));
    }
    await eag.waitForFunction(() =>
      !document.getElementById('status').classList.contains('stale'));
    ok(gas.handle({ action: 'state', slug: 'eagertype' })
         .seats.length === 2
       && await eag.evaluate(() =>
            document.querySelectorAll('#tiles .tile').length === 2),
       'and the server catches up to the very same picture');
    // the reported phone bug, at live latency: a submitted bid must
    // never read as awaited — the ledger counts it at SUBMIT, and
    // the volley's away-tint (not a spinner) says not-yet-confirmed.
    // (adding ann latched this page as her: the fresh-add auto-claim)
    await eag.waitForSelector('.tile.mine .rebid textarea');
    opDelay = 1500;
    await bid(eag, 'my kingdom');
    const flying = await eag.evaluate(() => {
      const t = document.querySelector('.tile.mine');
      return { hasBid: t.classList.contains('has-bid'),
               tint: getComputedStyle(
                 t.querySelector('.rebid textarea')).backgroundColor,
               busy: !!t.querySelector('.rebid.busy') };
    });
    ok(flying.hasBid && flying.busy
       && flying.tint !== 'rgba(0, 0, 0, 0)',
       'a flying bid reads as IN, wearing the away-tint: '
       + JSON.stringify(flying));
    opDelay = 0;
    await eag.waitForFunction(() =>
      !document.querySelector('.rebid.busy'));
    ok(await eag.evaluate(() =>
      document.querySelector('.tile.mine').classList
        .contains('has-bid')),
       'the settle confirms the same picture: bid in, volley tint'
       + ' shed (the editor now wears its bid-card green)');

    /* ====== cletus and winifred, in a real browser ===================
       The mid-air-collision convention (dreev 2026-07-28, replacing
       warn-and-rebase): NOTHING warns cletus mid-composition when
       winifred's save lands under his draft; the conflict is found at
       HIS save, refused in the server's words; and a fresh load
       always shows the database's blub — his unsaved words die with
       the tab, exactly what the refusal banner told him to expect. */
    gas.handle({ action: 'describe', slug: 'clobstory',
      blub: 'original', base: 0 });
    const cle = await makePage(browser, DESKTOP);
    await cle.goto(BASE + '/clobstory', { waitUntil: 'networkidle0' });
    await cle.click('#desctoggle');  // pencil: to the source (focuses)
    await cle.keyboard.press('End');  // caret to the line's end
    await cle.keyboard.type(' plus cletus');
    // winifred lands from her own machine mid-draft...
    gas.handle({ action: 'describe', slug: 'clobstory',
      blub: 'per winifred',
      base: gas.handle({ action: 'state', slug: 'clobstory' }).bver });
    // ...and the next polls say NOTHING to cletus: his words, his
    // caret, no banner — conflicts are save-time business
    await new Promise((r) => setTimeout(r, 6000));  // a full poll
    ok(await cle.evaluate(() =>
         document.getElementById('banner').hidden
         && document.getElementById('descedit').value
              === 'original plus cletus'),
       'a foreign save mid-draft warns NOBODY mid-composition:'
       + ' his words and his calm stand');
    // his SAVE is where the collision surfaces: THE WAR POPUP
    // (README items 10-11), a real modal in a real browser, VS-Code
    // red/green diff and all — the banner stands down
    await cle.click('#descgo');
    await cle.waitForFunction(() =>
      document.getElementById('war-dlg').open);
    await cle.waitForFunction(() =>
      document.querySelector('#war-diff .diff-row') !== null);
    ok(await cle.evaluate((take) => {
      const del = document.querySelector('#war-diff .diff-row.del');
      const ins = document.querySelector('#war-diff .diff-row.ins');
      return document.getElementById('war-title').textContent
          === warTitle(take)
        && document.getElementById('banner').hidden
        && del && del.textContent.includes('per winifred')
        && ins && ins.textContent.includes('original plus cletus')
        && getComputedStyle(del).backgroundColor
             === 'rgba(255, 0, 0, 0.2)'
        && getComputedStyle(ins).backgroundColor
             === 'rgba(155, 185, 85, 0.2)'
        && document.querySelector('#war-diff mark.chg') !== null
        && document.getElementById('descedit').value
             === 'original plus cletus'
        && document.getElementById('descedit').classList
             .contains('error');
    }, 1)
       && gas.handle({ action: 'state', slug: 'clobstory' }).blub
            === 'per winifred',
       'the collision surfaces at HIS save as the war popup: her'
       + ' words red-deleted, his green-inserted in VS Code inks,'
       + ' inner marks lit, his draft red below — her words standing');
    await shoot(cle, 'story-editwar-popup');
    // Hover each choice after the dialog opens. Even opacity and filters
    // affect what can be read, so measure the painted label area. The old
    // CSS parser accepted an invisible label and rejected an equivalent
    // ancestor-qualified selector.
    // Replicata: give the label one visible letter and the rest the
    // button's background color. Expectata: the hover qual fails.
    // Resultata: the single strongest pixel passed the entire label.
    const choices = await cle.$$eval('.war-btns button', (bs) => bs.map((b) => b.id));
    ok(choices.includes('war-mine') && choices.includes('war-keep'),
       'the hover contrast check covers both edit-war choices');
    await cle.evaluate(INK_JS);
    for (const theme of ['dark', 'light']) {
      await cle.emulateMediaFeatures(
        [{ name: 'prefers-color-scheme', value: theme }]);
      for (const id of choices) {
        const button = await cle.$('#' + id);
        await button.hover();
        const { clip, letters } = await button.evaluate((b) => {
          const rect = b.getBoundingClientRect();
          const x = Math.floor(rect.left + scrollX), y = Math.floor(rect.top + scrollY);
          // Render larger so even narrow strokes have solid interior pixels.
          const clip = { x, y, width: Math.ceil(rect.right + scrollX) - x,
            height: Math.ceil(rect.bottom + scrollY) - y, scale: 3 };
          const letters = [];
          const range = document.createRange();
          const nodes = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
          while (nodes.nextNode()) {
            const node = nodes.currentNode;
            for (const match of node.data.matchAll(/\S/gu)) {
              range.setStart(node, match.index);
              range.setEnd(node, match.index + match[0].length);
              const r = range.getBoundingClientRect();
              letters.push({ left: r.left + scrollX - x, right: r.right + scrollX - x,
                top: r.top + scrollY - y, bottom: r.bottom + scrollY - y });
            }
          }
          return { clip, letters };
        });
        const shot = () => cle.screenshot({ clip, encoding: 'base64' });
        const printed = await shot();
        // Sample the paper at the same pixels. Transparent glyph fill
        // preserves the button's layout, hover, border and background.
        await button.evaluate((b) => { b.style.webkitTextFillColor = 'transparent'; });
        const paper = await shot();
        await button.evaluate((b) => { b.style.removeProperty('-webkit-text-fill-color'); });
        const ratio = await cle.evaluate(async (ink, blank, clip, letters) => {
          const [glyphs, paper] = await Promise.all([__ink.pixels(ink), __ink.pixels(blank)]);
          const scale = glyphs.width / clip.width;
          const ratios = letters.map(({ left, right, top, bottom }) => {
            let strongest = 1; // antialiasing blends the edges into the paper
            for (let y = Math.ceil(top * scale); y < Math.floor(bottom * scale); y++) {
              for (let x = Math.ceil(left * scale); x < Math.floor(right * scale); x++) {
                const i = 4 * (y * glyphs.width + x);
                strongest = Math.max(strongest, __ink.contrast(glyphs.data, paper.data, i));
              }
            }
            return strongest;
          });
          return Math.min(...ratios);
        }, printed, paper, clip, letters);
        ok(letters.length && ratio >= 4.5, theme + ' hovered #' + id + ' label has 4.5:1'
           + ' contrast on its button (faintest letter ' + ratio.toFixed(2) + ':1)');
      }
    }
    // the popup keeps its own house: buttons disjoint with daylight,
    // everything inside the dialog, the dialog inside the viewport
    // (the layout auditor skips dialog innards, so this is its
    // war-popup checkpoint)
    ok(await cle.evaluate(() => {
      const dlg = document.getElementById('war-dlg')
        .getBoundingClientRect();
      const keep = document.getElementById('war-keep')
        .getBoundingClientRect();
      const mine = document.getElementById('war-mine')
        .getBoundingClientRect();
      const diff = document.getElementById('war-diff')
        .getBoundingClientRect();
      const inside = (r) => r.left >= dlg.left && r.right <= dlg.right
        && r.top >= dlg.top && r.bottom <= dlg.bottom;
      return keep.right <= mine.left - 2
        && diff.bottom <= Math.min(keep.top, mine.top) - 2
        && [keep, mine, diff].every(inside)
        && dlg.right <= innerWidth && dlg.bottom <= innerHeight;
    }), 'war popup geometry: diff above the two buttons, daylight'
       + ' everywhere, dialog within the viewport');
    // Keep theirs surrenders: popup and editor close, the record
    // stands rendered
    await cle.click('#war-keep');
    await cle.waitForFunction(() =>
      !document.getElementById('war-dlg').open
      && document.getElementById('desc').classList.contains('viewing'));
    ok(await cle.evaluate(() =>
      document.getElementById('descview').textContent
        .includes('per winifred')),
       'Keep theirs: one click of surrender, the record rendered');
    // round two: he edits again, winifred lands again, he OVERWRITES
    await cle.click('#desctoggle');
    await cle.keyboard.press('End');
    await cle.keyboard.type(' — cletus insists');
    gas.handle({ action: 'describe', slug: 'clobstory',
      blub: 'winifred again',
      base: gas.handle({ action: 'state', slug: 'clobstory' }).bver });
    await cle.click('#descgo');
    await cle.waitForFunction(() =>
      document.getElementById('war-dlg').open);
    await cle.waitForFunction(() =>
      document.querySelector('#war-diff .diff-row') !== null);
    await cle.click('#war-mine');
    await cle.waitForFunction(() =>
      document.getElementById('desc').classList.contains('viewing')
      && !document.getElementById('war-dlg').open);
    await cle.waitForFunction(() =>
      document.getElementById('descview').textContent
        .includes('cletus insists'));
    ok(gas.handle({ action: 'state', slug: 'clobstory' }).blub
         === 'per winifred — cletus insists',
       'Overwrite with mine: the informed win lands — appended to'
       + " HER words, because Keep theirs adopted the record into"
       + ' the editor (item 12)');
    // and a fresh load shows the DATABASE, never a ghost of any
    // dead draft (dreev's firefox haunting)
    await cle.reload({ waitUntil: 'networkidle0' });
    await cle.waitForFunction(() =>
      document.getElementById('desc').classList.contains('viewing'));
    ok(await cle.evaluate(() =>
      document.getElementById('descview').textContent
        .includes('cletus insists')
      && document.getElementById('descedit').value
           .includes('cletus insists')
      && document.getElementById('banner').hidden),
       'the reload shows the database and only the database: no'
       + ' restored draft, no banner, no haunting');
    // ...and the popup on a phone-sized COARSE pointer: its own page
    // (a mid-story hasTouch flip RELOADS the page — puppeteer's
    // setViewport contract), its own quick collision. The resolution
    // buttons must be real touch targets and the dialog must fit.
    const phw = await makePage(browser, { ...PHONE, hasTouch: true });
    await phw.goto(BASE + '/clobstory', { waitUntil: 'networkidle0' });
    await phw.click('#desctoggle');
    await phw.keyboard.type('phone draft ');
    gas.handle({ action: 'describe', slug: 'clobstory',
      blub: 'rival for the phone',
      base: gas.handle({ action: 'state', slug: 'clobstory' }).bver });
    await phw.click('#descgo');
    await phw.waitForFunction(() =>
      document.getElementById('war-dlg').open);
    await phw.waitForFunction(() =>
      document.querySelector('#war-diff .diff-row') !== null);
    const warFit = await phw.evaluate(() => ({
      coarse: matchMedia('(pointer: coarse)').matches,
      keep: document.getElementById('war-keep')
        .getBoundingClientRect().height,
      mine: document.getElementById('war-mine')
        .getBoundingClientRect().height,
      dlg: document.getElementById('war-dlg').getBoundingClientRect()
        .toJSON(),
    }));
    ok(warFit.coarse && warFit.keep >= 44 && warFit.mine >= 44
       && warFit.dlg.right <= PHONE.width && warFit.dlg.left >= 0,
       'coarse pointer: both war buttons offer >=44px and the'
       + ' dialog fits the phone: ' + JSON.stringify(warFit));
    await shoot(phw, 'story-editwar-popup-phone');

    /* ====== name, tab, enter (dreev's own fumble, verbatim) ==========
       He typed the auction name and hit Tab: pre-fix it either
       committed irreversibly (the Tab-commit era) or threw him into
       the browser chrome (the buttonless era). Expectata: Tab lands
       on the name's own commit button — the next control — and
       Enter presses it. */
    const crea = await makePage(browser, DESKTOP);
    await crea.goto(BASE + '/', { waitUntil: 'networkidle0' });
    await crea.type('#slug', 'tabname');
    await crea.keyboard.press('Tab');
    ok(await crea.evaluate(() =>
      document.activeElement === document.getElementById('namego')
      && document.getElementById('namego')
           .checkVisibility({ visibilityProperty: true })),
       'tab out of a typed name lands on its visible commit button,'
       + ' not in the browser chrome');
    await crea.keyboard.press('Enter');
    await crea.waitForFunction(() => location.pathname === '/tabname');
    ok(await crea.evaluate(() =>
      document.getElementById('slug').disabled),
       'enter presses it: name, tab, enter — commit by convention,'
       + ' no hidden gesture');
    // the empty description TEACHES (designer loop round 1,
    // 2026-07-30; NN/g: a blank container damages discoverability —
    // say what belongs here and hand over the action): the pencil
    // steps into the flow wearing the textarea's own invitation —
    // one control, same click, single-sourced human copy
    ok(await crea.evaluate(() => {
      const p = document.getElementById('desctoggle');
      return getComputedStyle(p).position === 'static'
        && getComputedStyle(p, '::before').content
             .includes(document.getElementById('descedit').placeholder)
        && p.checkVisibility({ visibilityProperty: true });
    }), 'an empty description invites: the pencil joins the flow'
       + " wearing the placeholder's words");

    /* ---- tooltips outrank the banner --------------------------------
       Replicata (dreev: "tooltips appearing behind other elements" —
       again, but NOT the old stacking-context class; those quals
       hold): the banner always sat at z 4 over z-3 tips, invisible
       for months because banners self-dismissed in 5s. The sticky
       dead-end banner made the latent ordering observable.
       Expectata: a tip you are actively summoning outranks the
       ambient banner. ---------------------------------------------- */
    // (from a BARE page: typing names is the create flow now)
    const zpage = await makePage(browser, DESKTOP);
    await zpage.goto(BASE + '/', { waitUntil: 'networkidle0' });
    await zpage.type('#slug', 'chores');  // occupied: sticky banner
    await zpage.keyboard.press('Enter');   // (commit is a gesture now)
    await zpage.waitForFunction(() =>
      !document.getElementById('banner').hidden
      && document.querySelector('#banner a'));
    // The banner overlays the auction card, so the label beneath is
    // honestly unhoverable (hit-testing; the OLD qual compared
    // computed z without ever showing a tip — vacuous). Summon from
    // the REVEAL button instead: the tip must show with the banner
    // standing, at a ladder height above the banner's.
    await zpage.hover('#reveal');
    await zpage.waitForFunction(() =>
      !document.getElementById('tip').hidden);
    ok(await zpage.evaluate(() =>
      !document.getElementById('banner').hidden
      && parseInt(getComputedStyle(document.getElementById('tip'))
           .zIndex, 10)
         > parseInt(getComputedStyle(
             document.getElementById('banner')).zIndex, 10)),
       'a summoned tooltip outranks the standing banner (heights'
       + ' pinned in the z-ladder registry too)');

    /* ---- the banner is a wall, not a window ---------------------------
       (the 2026-12-01 review) Replicata: on a touch phone, open a
       named auction whose screen then goes stale — a rival device
       bids as bob, binding his seat, while every read is held on the
       wire (the slow-wire precedent), so nothing tells this page —
       and tap bob's star. The server refuses (bidSeatHeld, a real
       refusal naming the rival's signalment), and the sticky red
       banner stands over the top of the page, wrapped to enough lines
       to cover the nameplate. Look at it in the dark theme, then the
       light. Expectata: in either theme the banner is opaque — every
       pixel inside it (rounded corners excepted) is identical whether
       or not the nameplate under it is drawn: one screenshot of the
       banner with the nameplate hidden, one with it drawn, decoded and
       compared pixel for pixel, whatever paints the banner.
       Resultata: dark --err-bg is Primer's 10%-alpha muted token,
       verbatim, and the banner painted it straight, so the dark
       banner let the 26px nameplate print through its words. */
    gas.handle({ action: 'add', slug: 'seethru', snym: 'ann',
      usid: 'usid-seethru-ann' });
    gas.handle({ action: 'add', slug: 'seethru', snym: 'bob',
      usid: 'usid-seethru-bob' });
    // a long but honest signalment (the anym contract runs to 160
    // characters): the refusal names it, so its banner wraps far
    // enough to cover the nameplate whatever the words around it
    const SIGNALMENT = 'Android Chrome en-US in Rancho Santa Margarita,'
      + ' CA or, by timezone, Los Angeles';
    const wall = await makePage(browser, PHONE);
    await wall.goto(BASE + '/seethru', { waitUntil: 'networkidle0' });
    await wall.waitForSelector('.tile[data-snym="bob"] .tu:not(:disabled)');
    readDelay = 3000;  // the stale screen: no read can land before the tap
    gas.handle({ action: 'bid', slug: 'seethru', snym: 'bob',
      usid: 'usid-seethru-bob', xbid: 'mine now',
      dvid: 'dev-seethru-rival', anym: SIGNALMENT });
    await wall.tap('.tile[data-snym="bob"] .tu');
    await wall.waitForFunction(() =>
      !document.getElementById('banner').hidden);
    readDelay = 0;
    // the held read lands and heals the screen (bob's star dies, the
    // bond); the banner stands through it — banners stick
    await wall.waitForFunction(() =>
      document.querySelector('.tile[data-snym="bob"] .tu').disabled);
    // park pointer and focus: no tip stands anywhere near the banner
    await wall.mouse.move(5, 700);
    await wall.evaluate(() => document.activeElement.blur());
    await wall.waitForFunction(() =>
      document.getElementById('tip').hidden);
    await wall.evaluate(INK_JS);
    const seen = {};
    for (const theme of ['dark', 'light']) {
      await wall.emulateMediaFeatures(
        [{ name: 'prefers-color-scheme', value: theme }]);
      const at = await wall.evaluate((anym) => {
        const b = document.getElementById('banner');
        const r = b.getBoundingClientRect();
        // the rounded corners are not the banner: an inset of one
        // radius from each side clears all four
        const round = parseFloat(getComputedStyle(b).borderTopLeftRadius);
        const clip = { x: scrollX + r.left + round, y: scrollY + r.top,
                       width: r.width - 2 * round, height: r.height };
        const range = document.createRange();
        range.selectNodeContents(document.getElementById('nameplate'));
        const ink = range.getBoundingClientRect();
        return { clip,
          dark: matchMedia('(prefers-color-scheme: dark)').matches,
          standing: !b.hidden && b.textContent.includes(anym),
          // the fixture must PUT the banner over the nameplate, or
          // this passes vacuously
          covers: ink.width > 0
            && scrollX + ink.left >= clip.x
            && scrollX + ink.right <= clip.x + clip.width
            && scrollY + ink.top >= clip.y
            && scrollY + ink.bottom <= clip.y + clip.height };
      }, SIGNALMENT);
      const shot = () => wall.screenshot({ clip: at.clip,
        encoding: 'base64', captureBeyondViewport: false });
      const drawn = await shot();
      await wall.evaluate(() => {
        document.getElementById('nameplate').style.visibility = 'hidden';
      });
      const bare = await shot();
      await wall.evaluate(() => {
        document.getElementById('nameplate').style.visibility = '';
      });
      // decoded back to pixels in the page, so the verdict is the
      // pixels, never the encoder's bytes
      const changed = await wall.evaluate(async (a, b) => {
        const [{ data: p }, { data: q }] = await Promise.all([__ink.pixels(a), __ink.pixels(b)]);
        let n = 0;
        for (let i = 0; i < p.length; i += 4) {
          if (p[i] !== q[i] || p[i + 1] !== q[i + 1]
              || p[i + 2] !== q[i + 2]) n++;
        }
        return { n, of: p.length / 4 };
      }, drawn, bare);
      seen[theme] = { ...at, changed };
    }
    await wall.close();
    ok(Object.entries(seen).every(([theme, s]) =>
         s.dark === (theme === 'dark') && s.standing && s.covers
         && s.changed.of > 0 && s.changed.n === 0),
       'a standing error banner never lets the page show through, in'
       + ' either theme: its pixels are identical whether or not the'
       + ' nameplate under it is drawn — ' + JSON.stringify(seen));

    /* ================= Story 7: the long bid ===========================
       Replicata (dreev, 2026-07-21): type a bid longer than its box.
       Expectata: the box grows to hold it — while typing, and again
       in the revealed record. Sealed is the deliberate exception: a
       sealed card must never leak the bid's SIZE, so it stays one
       decoy line however long the secret. (The editor is queried
       tag-agnostically: these quals judge the box, not the tag.) */
    const ED = '.tile.mine .rebid :is(input, textarea)';
    const leo = await makePage(browser, DESKTOP);
    await leo.goto(BASE + '/longbid', { waitUntil: 'networkidle0' });
    await addName(leo, 'leo');   // self-claims (2j)
    await addName(leo, 'mo');
    await leo.waitForSelector(ED);
    const LONGBID = 'one hundred dollars, my cast-iron skillet, and a'
      + ' month of doing all the dishes';
    ok(LONGBID.length === 78, 'the fixture wraps hard while staying'
       + ' well inside the 160-char limit');
    const h0 = await leo.$eval(ED, (e) => e.getBoundingClientRect().height);
    ok(await leo.evaluate((h) => {
      const slot = document.querySelector('.tile:not(.mine) .bid-card.slot');
      return h < slot.getBoundingClientRect().height * 1.5;
    }, h0), "empty, the editor keeps the ledger's one-line rhythm");
    await leo.click(ED);
    await leo.type(ED, LONGBID);
    ok(await leo.$eval(ED, (e, h) =>
         // > 1.4x: at least one full extra line (the old 1.8 was
         // mono-calibrated — Nunito wraps this fixture to two lines,
         // not three; the second conjunct is the actual law)
         e.getBoundingClientRect().height > h * 1.4
         && e.scrollHeight <= e.clientHeight + 1, h0),
       'the box grows under her fingers: every word of the long bid'
       + ' stays in sight while she types');
    ok(await leo.evaluate(() => {
      const row = document.querySelector('.tile.mine').getBoundingClientRect();
      const star = document.querySelector('.tile.mine .tu')
        .getBoundingClientRect();
      const name = document.querySelector('.tile.mine .tile-name')
        .getBoundingClientRect();
      return row.height > name.height * 1.8
        && Math.abs(star.top - name.top) < 1
        && Math.abs(star.bottom - name.bottom) < 1
        && Math.abs((star.top + star.bottom) / 2
          - (row.top + row.bottom) / 2) > 4;
    }), 'beside a wrapped bid, the star stays on the first line with'
       + ' the name instead of sinking to the tall row center');
    await leo.keyboard.press('Enter');
    await leo.waitForSelector('.tile.mine.has-bid');
    ok(await leo.$eval(ED, (e, h) =>
         // the same 1.4x growth proxy as the typing check above
         e.getBoundingClientRect().height > h * 1.4
         && e.scrollHeight <= e.clientHeight + 1, h0),
       'and the standing bid keeps its tall box after submitting');
    await shoot(leo, 'story7-long-bid-typing');

    const mo = await makePage(browser, DESKTOP);
    await mo.goto(BASE + '/longbid', { waitUntil: 'networkidle0' });
    await mo.waitForSelector('#tiles .tile.has-bid');
    ok(await mo.evaluate(() => {
      const sealed = document.querySelector('.tile.has-bid .bid-card');
      const slot = document.querySelector(
        '.tile:not(.has-bid) .bid-card.slot');
      return sealed.getBoundingClientRect().height
             < slot.getBoundingClientRect().height * 1.5;
    }), 'sealed, the 78-char bid wears a ONE-LINE card: the box must'
       + ' never leak the size of what it hides');
    /* the decoy is clipped by its card (2026-07-30 designer round).
       Replicata: open a sealed auction at phone width. Expectata: the
       blurred decoy stays inside the green card. Resultata pre-fix:
       the fixed one-line decoy was wider than the phone's bid column
       and its haze ran out of the card, under the neighboring ×. */
    const peek = await makePage(browser, PHONE);
    await peek.goto(BASE + '/longbid', { waitUntil: 'networkidle0' });
    await peek.waitForSelector('.tile.has-bid .bid-card');
    ok(await peek.evaluate(() =>
      [...document.querySelectorAll('.bid-text.masked')].every((m) => {
        const card = m.closest('.bid-card').getBoundingClientRect();
        const r = m.getBoundingClientRect();
        return r.right <= card.right + 1 && r.left >= card.left - 1;
      })),
       'on a phone the sealed decoy stays inside its card instead of'
       + ' running under the ×');
    // ...and the one-line law holds for sealed cards on a touch phone
    // too, where the decoy is smaller than the line it sits in (the
    // 2026-12-01 designer round pinned the desktop face above; the
    // PDP audit found this face unpinned)
    // [amended for the 2026-12-01 review, dreev-approved round: its
    // replicata, expectata and resultata are those of story 2's
    // sealed-card qual ("a sealed card keeps the one-line law", bob's
    // desktop view of alice's sealed bid); this is the same law on
    // peek's coarse 390px screen — rivals' sealed cards here, each
    // level with its name field, same top and same height. A fence
    // the audit added for coverage; it claims no resultata of its
    // own beyond the desktop one.]
    ok(await peek.evaluate(() =>
      [...document.querySelectorAll('#tiles .tile.has-bid:not(.mine)')]
        .every((t) => {
          const name = t.querySelector('.tile-name').getBoundingClientRect();
          const card = t.querySelector('.bid-card').getBoundingClientRect();
          return Math.abs(name.top - card.top) < 1
            && Math.abs(name.height - card.height) < 1;
        })),
       'on a phone every sealed card keeps the one-line law: same top,'
       + ' same height as its name field');
    await shoot(peek, 'story7-sealed-decoy-phone');
    await claimRow(mo, 'mo');
    /* the 160-char limit OBJECTS, never chops (dreev: "i don't like
       how it abruptly cuts me off... it should make it obvious"):
       past it every keystroke still lands in sight, the field
       reddens live, and Enter is refused in the server's own words,
       the draft intact for trimming */
    await mo.type(ED, 'x'.repeat(170));
    ok(await mo.$eval(ED, (e) => e.value.length === 170
         && e.scrollHeight <= e.clientHeight + 1),
       'no keystroke eaten past the limit: all 170 chars land, in sight');
    ok(await mo.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--err-fg)';
      document.body.append(probe);
      const red = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(document.querySelector(
        '.tile.mine .rebid textarea')).outlineColor === red;
    }), 'and the field wears the red objection ring, live');
    await mo.keyboard.press('Enter');
    await mo.waitForFunction((womp) =>
      !document.getElementById('banner').hidden
      && document.getElementById('banner-msg').textContent === womp,
      {}, STR.bidTooLongBanner);
    ok(await mo.$eval(ED, (e) => e.value.length === 170),
       "refused before the wire, in the refusal's words, draft intact");
    await mo.$eval(ED, (e) => e.select());
    await mo.type(ED, '$100');
    ok(await mo.$eval(ED, (e) => !e.classList.contains('error')),
       'trimmed under the limit, the objection withdraws live');
    await mo.keyboard.press('Enter');
    await mo.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile.has-bid').length === 2);
    // the flying bid paints has-bid at SUBMIT (the aloft merge); the
    // banner retires at the SETTLE — wait for the volley to land,
    // not the optimistic paint (this sampled the gap and flaked)
    await mo.waitForFunction(() => !document.querySelector('.rebid.busy'));
    ok(await mo.evaluate(() =>
      document.getElementById('banner').hidden),
       'and the successful settle retires the stale objection banner');
    await mo.waitForFunction(() => !document.getElementById('reveal').disabled);
    // the reveal, BY KEYBOARD (the 07-16 tab law died 2026-07-27:
    // every control is a tab stop and Enter activates it). At the
    // settle the button yields its slot to the Closed stamp, so
    // focus falls with it — the pin is that Enter CLOSES the
    // auction, not where focus lands afterward.
    ok(await mo.evaluate(() =>
      document.getElementById('reveal').tabIndex !== -1),
       'the REVEAL button is a tab stop: reachable without a pointer');
    await mo.evaluate(() => document.getElementById('reveal').focus());
    await mo.keyboard.press('Enter');
    await mo.waitForFunction((t) => document.getElementById('status')
      .textContent.includes(t), {}, LONGBID);
    ok(await mo.evaluate(() =>
      document.getElementById('status').classList.contains('revealed')),
       'the REVEAL button answers the keyboard: a keyboard-driven'
       + ' auction can actually close');
    ok(await mo.evaluate(() => {
      const long = document.querySelector(
        '.tile[data-snym="leo"] .bid-card');
      const short = document.querySelector(
        '.tile.mine .rebid').firstElementChild;
      // 1.4x = at least one extra line (mono-era 1.8 assumed a
      // three-line wrap; see the growth checks above)
      return long.getBoundingClientRect().height
             > short.getBoundingClientRect().height * 1.4
        && document.documentElement.scrollWidth <= window.innerWidth;
    }), "revealed, leo's card grows to fit all 78 characters —"
       + ' downward, never sideways off the page');
    await leo.waitForFunction(() =>
      document.getElementById('status').classList.contains('revealed'));
    ok(await leo.$eval(ED, (e) =>
         e.disabled && e.scrollHeight <= e.clientHeight + 1),
       "leo's own frozen record shows every word: the dead editor is"
       + ' as tall as its bid');
    await shoot(leo, 'story7-long-bid-revealed');

    /* ====== story 7c: THE SPRAWL (dreev's go, 2026-09-04) ==============
       Replicata (an iPhone user, via dreev): type a long bid on a
       phone. Expectata: the words stay readable and the field stays
       in reach. Resultata pre-fix: the bid column is a third of the
       row on a phone, so 159 characters ran to 14 lines (383px) in a
       664px viewport, under the keyboard stack. The ruling: only the
       editor, and only past a threshold — a bid over 20 characters
       (app.js's sprawls) takes its own full-width line under your
       name on phones; up to the threshold, and on every other row,
       nothing moves, pinned by diffing the unchanged case against a
       rival's cell. Desktop never stacks. */
    const rowGeom = (page) => page.evaluate(() => {
      const r = (s) =>
        document.querySelector(s).getBoundingClientRect().toJSON();
      return { cell: r('.tile.mine .tile-bid'), name: r('.tile.mine .rename'),
               x: r('.tile.mine .x'), row: r('.tile.mine'),
               rival: r('.tile:not(.mine) .tile-bid'),
               rivalX: r('.tile:not(.mine) .x') };
    });
    // beside: the editor's cell is a rival cell's twin — same column,
    // same width, on the name's line, the × in every row's × column
    const beside = (g) => Math.abs(g.cell.top - g.name.top) < 1
      && Math.abs(g.cell.left - g.rival.left) < 1
      && Math.abs(g.cell.width - g.rival.width) < 1
      && Math.abs(g.x.left - g.rivalX.left) < 1;
    // stacked: the cell sits under the name at (nearly) the row's
    // full width; the × stays on the name line, in its column —
    // within xTol: exact at 390px, but the truly-skinny tier (<=
    // 22rem) is 3px over budget (star + gaps + 5.2rem name + 7rem
    // floor + × = 256px in a 253px row), so every non-sprawl row's
    // × already hangs 3px past the row edge while the sprawl row's
    // line 1 fits and parks its × AT the edge: a 3px wobble at the
    // threshold, pinned as measured pending dreev's call on the
    // tier's overflow (a floor with a fixed name beside it has
    // nothing to push against)
    const stacked = (g, xTol = 1) => g.cell.top >= g.name.bottom - 1
      && g.cell.width >= 0.9 * g.row.width
      && Math.abs(g.x.top - g.name.top) < 10
      && Math.abs(g.x.left - g.rivalX.left) < xTol;
    const lines = (page) => page.$eval(ED, (e) => {
      const cs = getComputedStyle(e);
      const padY = ['paddingTop', 'paddingBottom', 'borderTopWidth',
                    'borderBottomWidth']
        .reduce((a, k) => a + parseFloat(cs[k]), 0);
      return { lines: (e.getBoundingClientRect().height - padY)
                        / parseFloat(cs.lineHeight),
               whole: e.scrollHeight <= e.clientHeight + 1 };
    });
    const retype = async (page, text) => {
      await page.$eval(ED, (e) => {
        e.value = '';
        e.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.type(ED, text);
    };
    const TWENTY = 'three tacos and beer';  // exactly the threshold
    ok(TWENTY.length === 20, 'the sprawl fixture sits on the threshold');
    const SPRAWLBID = 'one hundred dollars, my cast-iron skillet, a month'
      + ' of doing all the dishes, and I will also walk the dog every'
      + ' morning until the end of the year, rain or shine';
    ok(SPRAWLBID.length === 159, "the iPhone complaint's fixture: 159"
       + ' characters, one short of the limit');
    const sp = await makePage(browser, PHONE);
    await sp.goto(BASE + '/sprawl', { waitUntil: 'networkidle0' });
    await addName(sp, 'leo');   // self-claims (2j)
    await addName(sp, 'mo');
    await sp.waitForSelector(ED);
    await sp.waitForSelector('.tile:not(.mine) .bid-card.slot');
    await sp.click(ED);
    await sp.type(ED, TWENTY);
    ok(beside(await rowGeom(sp)),
       "at the threshold the editor sits beside the name like a rival's"
       + ' cell: same column, same width, same × — the single-number'
       + ' bid never moves');
    await sp.type(ED, 's');   // the 21st character
    const g21 = await rowGeom(sp);
    ok(stacked(g21),
       'one character past the threshold the editor drops under the'
       + ' name at the full row width, the × staying on the name line'
       + ' — ' + JSON.stringify(g21));
    await sp.keyboard.press('Backspace');
    ok(beside(await rowGeom(sp)),
       'deleting back to the threshold puts it back beside the name');
    await retype(sp, SPRAWLBID);
    const l390 = await lines(sp);
    ok(stacked(await rowGeom(sp)) && l390.lines <= 6 && l390.whole,
       '159 characters at 390px: at most six lines, every word in'
       + ' sight (14 lines in the narrow column before) — '
       + JSON.stringify(l390));
    await sp.keyboard.press('Enter');
    await sp.waitForSelector('.tile.mine.has-bid');
    ok(stacked(await rowGeom(sp)),
       'the settle render, which rebuilds the editor’s className'
       + ' wholesale, keeps the row stacked: the class rides the'
       + ' hotness chokepoint, re-derived by every render’s sweep');
    await shoot(sp, 'story7c-sprawl-phone');
    // the narrow-desktop arm of the same query (320px, fine pointer)
    const spn = await makePage(browser, NARROW);
    await spn.goto(BASE + '/sprawl', { waitUntil: 'networkidle0' });
    await claimRow(spn, 'mo');   // leo's seat is bound by his bid
    await spn.click(ED);
    await spn.type(ED, TWENTY);
    ok(beside(await rowGeom(spn)),
       'at 320px the threshold case is unchanged too: twenty'
       + ' characters wrap beside the name exactly as before');
    await retype(spn, SPRAWLBID);
    const l320 = await lines(spn);
    const g320 = await rowGeom(spn);
    ok(stacked(g320, 4) && l320.lines <= 8 && l320.whole,
       '159 characters at 320px: stacked, at most eight lines, the ×'
       + ' within the tier’s 3px overflow of its column — '
       + JSON.stringify(l320) + ' ' + JSON.stringify(g320));
    await shoot(spn, 'story7c-sprawl-narrow');
    // desktop: the query never matches, so no length stacks
    const spd = await makePage(browser, DESKTOP);
    await spd.goto(BASE + '/sprawl', { waitUntil: 'networkidle0' });
    await addName(spd, 'ann');   // self-claims: the two seats are spoken for
    await spd.waitForSelector(ED);
    await spd.click(ED);
    await spd.type(ED, SPRAWLBID);
    ok(beside(await rowGeom(spd)),
       'desktop never stacks: 159 characters wrap beside the name,'
       + " story 7's law untouched");

    /* ====== story 7b: the poem bid (newlines, dreev 2026-07-27) ======
       Shift+Enter breaks the line; Enter still submits; the sealed
       decoy still betrays nothing; the revealed card keeps the
       poem's shape, growing downward. */
    const poet = await makePage(browser, DESKTOP);
    await poet.goto(BASE + '/poembid', { waitUntil: 'networkidle0' });
    await addName(poet, 'ann');  // self-claims (2j)
    await poet.waitForSelector(ED);
    const hPoem0 = await poet.$eval(ED,
      (e) => e.getBoundingClientRect().height);
    await poet.click(ED);
    await poet.keyboard.type('roses are red');
    await poet.keyboard.down('Shift');
    await poet.keyboard.press('Enter');
    await poet.keyboard.up('Shift');
    await poet.keyboard.type('violets are blue');
    ok(await poet.$eval(ED, (e, h) =>
         e.value === 'roses are red\nviolets are blue'
         // one more LINE of height (the old >1.8x bar was secretly
         // the overlay-era padding-right forcing an extra wrap)
         && e.getBoundingClientRect().height
              >= h + 0.9 * parseFloat(getComputedStyle(e).lineHeight),
       hPoem0),
       'Shift+Enter breaks the line under her fingers, the box'
       + ' growing to show both');
    await poet.keyboard.press('Enter');  // Enter still means SEND
    await poet.waitForSelector('.tile.mine.has-bid');
    gas.handle({ action: 'add', slug: 'poembid', snym: 'zed',
      usid: 'usid-poem-zed' });
    gas.handle({ action: 'bid', slug: 'poembid', snym: 'zed',
      usid: 'usid-poem-zed', xbid: 'a limerick' });
    const reader = await makePage(browser, DESKTOP);
    await reader.goto(BASE + '/poembid', { waitUntil: 'networkidle0' });
    await reader.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile.has-bid').length === 2);
    ok(await reader.evaluate(() => {
      const cards = [...document.querySelectorAll('.bid-card')];
      return Math.abs(cards[0].getBoundingClientRect().height
                      - cards[1].getBoundingClientRect().height) < 1;
    }), "sealed, the two-line poem wears the same one-line decoy as"
       + " the one-liner: a bid's shape is part of its secret");
    await poet.waitForFunction(() =>
      !document.getElementById('reveal').disabled);
    await poet.click('#reveal');
    await reader.waitForFunction(() =>
      document.getElementById('status').classList.contains('revealed'));
    ok(await reader.evaluate(() => {
      const poem = document.querySelector(
        '.tile[data-snym="ann"] .bid-text');
      const one = document.querySelector(
        '.tile[data-snym="zed"] .bid-card');
      return poem.textContent === 'roses are red\nviolets are blue'
        && getComputedStyle(poem).whiteSpace === 'pre-wrap'
        // taller by at least a text line (padding keeps the naive
        // two-to-one height ratio under 1.7, so ratios mislead here)
        && poem.closest('.bid-card').getBoundingClientRect().height
           > one.getBoundingClientRect().height + 12
        && document.documentElement.scrollWidth <= window.innerWidth;
    }), 'revealed, the poem keeps its line break — the card grows'
       + ' downward, never sideways off the page');

    /* ========== The scribbling pencil (dreev 2026-07-31) ==========
       dalia opens the blub editor; on eric's screen the discourse
       pencil takes accent ink and rocks about its tip, its tooltip
       naming her; her DISCARD rests it again — all through the real
       heartbeat, poll, and CSS animation. */
    const dalia = await makePage(browser, DESKTOP);
    await dalia.goto(BASE + '/quillst', { waitUntil: 'networkidle0' });
    await addName(dalia, 'dalia');
    await dalia.waitForSelector('.tile.mine');
    await shoot(dalia, 'story-pencil-discourse');
    const eric = await makePage(browser, DESKTOP);
    await eric.goto(BASE + '/quillst', { waitUntil: 'networkidle0' });
    await eric.waitForSelector('.tile[data-snym="dalia"]');
    // An empty description prints the textarea's invitation on the pencil.
    // A reader used to hear only the version and the rival editors' names.
    const pencilAX = async () => eric.accessibility.snapshot({
      root: await eric.$('#desctoggle'),
    });
    const invitation = await eric.$eval('#descedit', (e) => e.placeholder);
    const virginTip = await eric.evaluate(() => descVerTip(0));
    const restingPencil = await pencilAX();
    // keyboard-open the editor (e.detail 0 keeps focus on the
    // pencil): the mode flip display:none's the pencil while it
    // still holds focus, and the parked tip must go SILENT — not
    // park at the page origin (the hidden-host guard; the defect
    // showed in two phone captures before the fix)
    await dalia.focus('#desctoggle');
    await dalia.keyboard.press('Enter');
    await dalia.waitForFunction(() => !document.getElementById('desc')
      .classList.contains('viewing'));
    ok(await dalia.evaluate(() =>
      document.getElementById('tip').hidden),
       'a hidden host keeps its counsel: the retired pencil parks'
       + ' no origin-tip');
    await eric.waitForFunction(() => document.getElementById('desc')
      .classList.contains('scribbling'));
    ok(await eric.$eval('#desctoggle', (e) => e.dataset.tip)
         === await eric.evaluate(() =>
              descVerTip(0) + ' ' + editingBy('dalia')),
       "eric's pencil tip names dalia the moment her editor opens");
    const busyPencil = await pencilAX();
    ok(restingPencil.name === invitation && busyPencil.name === invitation
       && restingPencil.description === virginTip
       && busyPencil.description
         === await eric.$eval('#desctoggle', (e) => e.dataset.tip),
       'the empty description button keeps its printed invitation as its'
       + ' name and describes its version and any rival editor '
       + JSON.stringify({ restingPencil, busyPencil }));
    ok(await eric.$eval('.desctoggle svg',
         (e) => getComputedStyle(e).animationName) === 'scribble',
       'the busy pencil rocks: the scribble animation is live');
    /* Replicata (the 2026-12-02 decisions, the wave-through batch):
       the same scene — dalia opened the editor on an auction with NO
       description yet, so eric's pencil stands in the empty state's
       invitation, whose words wear the hint's muted ink. Expectata:
       the pencil GLYPH itself wears the accent ink — someone's at the
       desk — whatever ink the invitation's words wear, so the signal
       holds even where Reduce Motion stills the rocking. Resultata:
       the accent rode the button's own color, which the empty state's
       muted outranked, so on an empty blub the busy pencil stayed
       muted and only its motion said anything. */
    ok(await eric.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--accent)';
      document.body.append(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      const pencil = document.getElementById('desctoggle');
      return document.getElementById('descview').textContent === ''
        // the fixture's precondition: the invitation stands
        && getComputedStyle(pencil, '::before').content !== 'none'
        // the ink the glyph actually paints
        && getComputedStyle(pencil.querySelector('svg path')).fill
             === accent;
    }), 'on an EMPTY blub the busy pencil glyph wears the accent ink,'
       + " not the invitation's muted: someone's at the desk, said in"
       + ' ink as well as motion');
    await shoot(eric, 'story-scribbling-pencil');
    await dalia.click('#descdiscard');
    await eric.waitForFunction(() => !document.getElementById('desc')
      .classList.contains('scribbling'));
    ok(await eric.$eval('#desctoggle', (e) => e.dataset.tip)
         === await eric.evaluate(() => descVerTip(0)),
       "dalia's DISCARD rests eric's pencil, the tip back to the"
       + ' bare version');
    // Discard a nonempty preview into an empty record, then save real
    // words and return to the icon-only button.
    await eric.click('#desctoggle');
    await eric.type('#descedit', 'unsaved words');
    await eric.click('#descdiscard');
    const discardedPencil = await pencilAX();
    ok(discardedPencil.name === invitation
       && discardedPencil.description === virginTip,
       'discarding a nonempty draft restores the accessible invitation: '
       + JSON.stringify(discardedPencil));
    await eric.click('#desctoggle');
    await eric.type('#descedit', 'standing rules');
    await eric.click('#descgo');
    const filledPencil = await pencilAX();
    ok(filledPencil.name === await eric.evaluate(() => descVerTip(1))
       && !filledPencil.description,
       'the icon-only pencil uses the version tip as its name once: '
       + JSON.stringify(filledPencil));

    /* ============ STILL UNDER REDUCE MOTION (the 2026-12-02
       decisions, 04-motion-c1 and c2, dreev: "half speed for people
       who hate motion") ============
       Replicata: two viewers open an auction with seats still waiting
       — one whose system asks for reduced motion, one with no
       preference — while a rival device sits at the blub's desk (the
       scribbling pencil) and then re-bids (the incoming shimmer), and
       the ledger is busy (the hammering gavel). Expectata: the reduced
       viewer sees nothing move but the gavel — no breathing names or
       slots, no scribbling pencil, no shimmer, every one of which the
       other viewer's page runs (the fixture's own proof) — and the
       gavel keeps hammering, every part of it at exactly twice the
       period the no-preference page runs, both read off the live
       animations. Resultata: the reduced-motion opt-out named bare
       selectors that lost the cascade to the rules starting each
       animation, so under Reduce Motion the waiting names breathed,
       the pencil scribbled, the shimmer swept, and the gavel hammered
       at full speed. */
    for (const snym of ['ann', 'ben', 'cal']) {
      gas.handle({ action: 'add', slug: 'stillwater', snym,
        usid: 'usid-stillwater-' + snym });
    }
    const STILL_RIVAL = { dvid: 'dev-stillwater-rival',
      anym: 'Mac Firefox en-US in Portland, OR' };
    gas.handle({ action: 'bid', slug: 'stillwater', snym: 'ben',
      usid: 'usid-stillwater-ben', xbid: 'one', ...STILL_RIVAL });
    // the rival's desk beat (its editing presence stays fresh 25s)
    gas.handle({ action: 'editing', slug: 'stillwater', ...STILL_RIVAL });
    const still = {};
    for (const pref of ['reduce', 'no-preference']) {
      const pg = await makePage(browser, DESKTOP);
      await pg.emulateMediaFeatures(
        [{ name: 'prefers-reduced-motion', value: pref }]);
      await pg.goto(BASE + '/stillwater', { waitUntil: 'networkidle0' });
      await pg.waitForFunction(() => document.getElementById('desc')
        .classList.contains('scribbling'));
      still[pref] = pg;
    }
    gas.handle({ action: 'editing', slug: 'stillwater', ...STILL_RIVAL });
    gas.handle({ action: 'bid', slug: 'stillwater', snym: 'ben',
      usid: 'usid-stillwater-ben', xbid: 'two', ...STILL_RIVAL });
    // each page's CSS animations, read in the very poll tick its
    // render lands the re-bid (the shimmer's class lives only until
    // the next render), with both gavels made busy for that one
    // synchronous read: #status.stale and #desc.committed are the
    // app's own busy signals, flipped by hand purely to read the CSS
    // truths (the veil's precedent, story 1) and put straight back
    const moving = {};
    await Promise.all(Object.entries(still).map(async ([pref, pg]) => {
      const seen = await pg.waitForFunction(() => {
        if (document.querySelector('#tiles .tile.updated') === null) {
          return false;
        }
        const busy = [[document.getElementById('status'), 'stale'],
          [document.getElementById('desc'), 'committed']]
          .map(([el, c]) => {
            const had = el.classList.contains(c);
            el.classList.add(c);
            return () => el.classList.toggle(c, had);
          });
        const anims = document.getAnimations()
          .filter((a) => a instanceof CSSAnimation).map((a) => {
            const t = a.effect.target;
            const g = t.closest('.gavel');
            return { name: a.animationName,
              part: t.matches('.gavel .mallet, .gavel .bang, .gavel .block'),
              at: (g ? g.parentElement.id + ' gavel ' : '')
                + t.tagName.toLowerCase() + '.' + [...t.classList].join('.'),
              ms: a.effect.getTiming().duration };
          });
        busy.forEach((restore) => restore());
        return { reduce: matchMedia('(prefers-reduced-motion: reduce)')
                   .matches,
          waiting: document.querySelectorAll(
            '#tiles .tile:not(.has-bid):not(.mine)').length,
          scribbling: document.getElementById('desc').classList
            .contains('scribbling'),
          anims };
      }, { polling: 50, timeout: 20000 });  // inside the rival's 25s
                                     // presence: a slow poll times out
                                     // before the fixture can age out
      moving[pref] = await seen.jsonValue();
      await pg.close();
    }));
    {
      const [R, N] = [moving.reduce, moving['no-preference']];
      const hammer = (m) => Object.fromEntries(m.anims
        .filter((a) => a.part).map((a) => [a.at + ' ' + a.name, a.ms]));
      const [hr, hn] = [hammer(R), hammer(N)];
      ok(R.reduce && !N.reduce
         && [R, N].every((m) => m.waiting >= 2 && m.scribbling)
         && ['breathe-ink', 'breathe', 'scribble', 'shimmer'].every((n) =>
              N.anims.some((a) => a.name === n))
         && R.anims.length > 0 && R.anims.every((a) => a.part),
         'under Reduce Motion nothing moves but the gavel: no breathing'
         + ' names or slots, no scribbling pencil, no incoming shimmer —'
         + ' all running on the no-preference page beside it — '
         + JSON.stringify({ reduce: R.anims.map((a) => a.at + ' '
             + a.name), noPreference: N.anims.map((a) => a.at + ' '
             + a.name) }));
      ok(Object.keys(hn).length > 0
         && JSON.stringify(Object.keys(hr).sort())
              === JSON.stringify(Object.keys(hn).sort())
         && Object.keys(hn).every((k) => hr[k] === 2 * hn[k]),
         'under Reduce Motion the busy gavels hammer at exactly half'
         + ' speed: every part runs twice the period the no-preference'
         + ' page runs — ' + JSON.stringify({ reduce: hr,
             noPreference: hn }));
    }

    /* ============ THE LIVE-WIRE STORY (dreev 2026-07-30: "more
       realistic quals" — he tests with chrome and firefox against
       the live deploy, where every call takes seconds and both
       browsers write at once; the suite's instant wire hid that
       whole regime). Two browsers on one auction at live-shaped
       latency, doing what a real pair does: simultaneous adds
       inside the arrival gray, bids (the instant-feedback laws), a
       blub edit-war (the local verdict), and the reveal — with
       convergence and the busy signs asserted at every beat. */
    readDelay = 1200;
    opDelay = 1200;
    const wa = await makePage(browser, DESKTOP);
    const wb = await makePage(browser, DESKTOP);
    await Promise.all([
      wa.goto(BASE + '/livewire', { waitUntil: 'domcontentloaded' }),
      wb.goto(BASE + '/livewire', { waitUntil: 'domcontentloaded' }),
    ]);
    await wa.waitForSelector('#roster-input');
    await wb.waitForSelector('#roster-input');
    await addName(wa, 'ann');   // both type inside the arrival gray,
    await addName(wb, 'ben');   // simultaneously
    ok(await wa.$eval('#tiles', (e) =>  // the self-claimed row's name
         !!e.querySelector('.tile[data-snym="ann"]'))  // lives in an
       && await wb.$eval('#tiles', (e) =>  // INPUT: key on the row,
         !!e.querySelector('.tile[data-snym="ben"]')),  // not text
       'live wire: both adds paint at the keystroke, both browsers');
    await wa.waitForFunction(() => !document.getElementById('status')
      .classList.contains('stale'));
    await wb.waitForFunction(() => !document.getElementById('status')
      .classList.contains('stale'));
    ok(true, 'the arrival answers retire both gavels without waiting'
       + ' out the contended writes');
    await wa.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile').length === 2);
    await wb.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile').length === 2);
    ok(true, 'both browsers converge on ann and ben over the slow wire');
    await wa.waitForSelector('.tile.mine .rebid textarea');
    await bid(wa, 'a kingdom');
    ok(await wa.evaluate(() => {
      const r = document.querySelector('.tile.mine .rebid');
      return !r.classList.contains('hot')
        && r.classList.contains('busy');
    }), 'the press closes the row at once on the slow wire: the'
       + ' away-tint is the only not-yet-confirmed sign');
    await wb.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile.has-bid').length === 1);
    ok(true, "ann's bid crosses to the other browser");
    await wb.waitForSelector('.tile.mine .rebid textarea');
    await bid(wb, 'a farthing');
    // the edit war: B describes; A's poll delivers it; B saves AGAIN
    // while A edits; A's SAVE wars AT THE CLICK — no round trip
    await wb.click('#desctoggle');
    await wb.type('#descedit', 'rules by ben');
    await wb.click('#descgo');
    await wa.waitForFunction(() =>
      document.getElementById('descview').textContent
        .includes('rules by ben'));
    await wa.click('#desctoggle');
    await wa.type('#descedit', ' plus ann');
    const waLogs = [];  // the chronicle is the observable: it
    wa.on('console', (m) => waLogs.push(m.text()));  // narrates the
    await wb.click('#desctoggle');    // foreign save's arrival with ✎
    await wb.type('#descedit', ' the second');
    await wb.click('#descgo');
    // wait until A's poll has DELIVERED ben's second save (the dirty
    // editor rightly keeps its base; only the state moves)
    for (let i = 0; !waLogs.some((t) => t.startsWith('✎')); i++) {
      if (i >= 300) throw new Error("ben's save never reached ann");
      await new Promise((r) => setTimeout(r, 100));
    }
    await wa.click('#descgo');
    ok(await wa.evaluate(() =>
      document.getElementById('war-dlg').open
      && document.querySelector('#war-diff .diff-row') !== null),
       'a knowable conflict wars AT THE CLICK on the slow wire: the'
       + ' diff is drawn from the state in hand, no fetch, no gavel');
    await wa.click('#war-keep');
    await wa.waitForFunction(() =>
      !document.getElementById('war-dlg').open);
    ok(await wa.$eval('#descedit', (e) =>
         e.value === 'rules by ben the second'),
       'Keep theirs adopts the record on the spot');
    // the reveal, from B; A converges without a touch
    await wb.waitForFunction(() =>
      !document.getElementById('reveal').disabled);
    await wb.click('#reveal');
    await wa.waitForFunction(() =>
      document.getElementById('status').classList.contains('revealed'));
    ok(await wa.evaluate(() =>
         document.getElementById('status').textContent
           .includes('a farthing'))
       && await wb.evaluate(() =>
         document.getElementById('status').textContent
           .includes('a kingdom')),
       'revealed: each browser reads the other\'s bid, converged over'
       + ' the slow wire');
    readDelay = 0;
    opDelay = 0;

    /* ========== The evergreen slug (dreev's archive, 2026-08-09) ===
       flo runs the weekly auction at /weekly: last round closed, she
       clicks Archive — the page reborn empty on the spot, the
       tombstone slot linking its newest archive — and the archived
       round reads whole at its own URL, Archive control grayed,
       with the chain links leading home. */
    gas.handle({ action: 'bid', slug: 'weekly', snym: 'flo',
      usid: 'usid-weekly-flo', xbid: 'first' });
    gas.handle({ action: 'bid', slug: 'weekly', snym: 'gus',
      usid: 'usid-weekly-gus', xbid: 'second' });
    gas.handle({ action: 'reveal', slug: 'weekly' });
    const wkArc = 'weekly-archive1';
    const flo = await makePage(browser, DESKTOP);
    await flo.goto(BASE + '/weekly', { waitUntil: 'networkidle0' });
    await flo.waitForFunction(() => document.getElementById('status')
      .classList.contains('revealed'));
    ok(await flo.evaluate(() => {
      const b = document.getElementById('archive');
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !b.disabled;
    }), 'the Archive control is VISIBLE with the Closed stamp (real'
       + ' layout, not just DOM presence)');
    ok(await flo.evaluate(() => {
      const c = document.getElementById('closed')
        .getBoundingClientRect();
      const b = document.getElementById('archive')
        .getBoundingClientRect();
      const mid = (r) => (r.top + r.bottom) / 2;
      return Math.abs(mid(b) - mid(c)) < 3 && b.left >= c.right - 1;
    }), 'the Archive link SHARES the Closed line, to its right'
       + " (dreev's same-line ruling; centers, not tops — the"
       + ' hit-box padding moves box tops, never ink centers)');
    const open = await makePage(browser, DESKTOP);
    await open.goto(BASE + '/stillon', { waitUntil: 'networkidle0' });
    await addName(open, 'hal');
    await open.waitForSelector('.tile.mine');
    ok(await open.evaluate(() => {
      const r = document.getElementById('archive')
        .getBoundingClientRect();
      return r.width === 0 && r.height === 0;
    }), 'an open auction shows no Archive control (CSS off'
       + " .revealed, the Closed stamp's own convention)");
    // a ledger tip rides RIGHTWARD (the row pitch leaves no room
    // below: a bottom tip sat in the next row's lap) — pinned on an
    // OPEN page, the only place stars still render (the settled-
    // record ruling took them off closed pages)
    await open.hover('.tile .tu');
    await open.waitForFunction(() =>
      !document.getElementById('tip').hidden);
    ok(await open.evaluate(() => {
      const t = document.getElementById('tip').getBoundingClientRect();
      const star = document.querySelector('.tile .tu')
        .getBoundingClientRect();
      return t.left >= star.right && t.top < star.bottom;
    }), "a ledger tip rides its own row's band, to the right —"
       + " never the next row's lap");
    await open.mouse.move(5, 5);  // park the pointer off the ledger
    ok(await flo.evaluate(() => document.getElementById('evergreen')
         .getBoundingClientRect().width === 0),
       'an archive-less page shows no chain links yet: the slot is'
       + ' exactly as visible as its data');
    await shoot(flo, 'story-archive-closed');
    await flo.click('#archive');
    await flo.waitForFunction(() =>
      !document.getElementById('status').classList
        .contains('revealed'));
    await shoot(flo, 'story-archive-reborn');
    ok(await flo.evaluate(() =>
      document.querySelectorAll('#tiles .tile').length === 0), 
       'one click: the page reborn empty in place, ready for the'
       + ' next round');
    await flo.waitForFunction(() =>
      document.querySelector('#evergreen .arc') !== null);
    ok(await flo.evaluate(() => {
      const deck = [...document.querySelectorAll('#evergreen .arc')];
      return deck.length === 3
        && deck[0].dataset.to === 'weekly-archive1'
        && !deck[0].disabled && deck[1].disabled && deck[2].disabled
        && deck[0].getBoundingClientRect().width > 0;
    }), 'the reborn live page wears the transport deck, \u2039'
       + ' leading to its newest archive — visible even while open');
    ok(await flo.evaluate(() => {
      const r = document.getElementById('reveal')
        .getBoundingClientRect();
      const a = document.querySelector('#evergreen .arc')
        .getBoundingClientRect();
      return a.top - r.bottom >= 10;
    }), 'the tombstone slot BREATHES below the reveal button'
       + ' (dreev: "squished against the reveal button" — the'
       + " stamp's own 1.1rem rides every occupant of the slot)");
    const past = await makePage(browser, DESKTOP);
    await past.goto(BASE + '/' + wkArc, { waitUntil: 'networkidle0' });
    await past.waitForFunction(() => document.getElementById('status')
      .classList.contains('revealed'));
    ok(await past.evaluate(() => {
      const b = document.getElementById('archive');
      return b.disabled && document.getElementById('status')
        .textContent.includes('first');
    }), "the archived round reads whole at its archive URL, its own"
       + ' Archive control grayed');
    ok(await past.evaluate(() => {
      // (#evergreen is only the deck's wrapper — one flex item
      // since 2026-12-01, display:contents before; either way the
      // buttons are the measurable truth)
      const arcs = [...document.querySelectorAll('#evergreen .arc')];
      return arcs.length === 3
        && arcs.every((a) => a.getBoundingClientRect().width > 0);
    }), 'the transport deck is VISIBLE beside the grayed Archive'
       + ' control (re-derived: buttons, not text links)');
    // the deck reads at a GLANCE and sits ON the line (dreev:
    // "too small and not aligned properly" — pinned at birth
    // henceforth, per his fastidiousness ruling)
    ok(await past.evaluate(() => {
      const arc = document.querySelector('#evergreen .arc');
      const cs = getComputedStyle(arc);
      return parseFloat(cs.fontSize) >= 22
        && cs.borderTopWidth === '1px'
        && cs.backgroundColor !== 'rgba(0, 0, 0, 0)';
    }), 'the deck glyphs are at least 1.4rem AND wear their chip'
       + ' (border + card paper): legible, pressable-looking,'
       + ' still quiet');
    ok(await past.evaluate(() => {
      const mid = (e) => {
        const r = e.getBoundingClientRect();
        return (r.top + r.bottom) / 2;
      };
      const c = mid(document.querySelector('#status .closed'));
      const a = mid(document.getElementById('archive'));
      const d = mid(document.querySelector('#evergreen .arc'));
      return Math.abs(d - c) < 2 && Math.abs(a - c) < 2;
    }), 'stamp, Archive, and deck share ONE optical centerline'
       + ' within 2px: the tombstone is a single aligned row');
    // the deck holds ONE screen position across the family (dreev:
    // "consistent place between archived and latest... important
    // for clicking between versions"): right-anchored, so the
    // stamp's variable-width date never moves it
    const deckRightPast = await past.evaluate(() =>
      [...document.querySelectorAll('#evergreen .arc')].pop()
        .getBoundingClientRect().right);
    const deckRightLive = await flo.evaluate(() =>
      [...document.querySelectorAll('#evergreen .arc')].pop()
        .getBoundingClientRect().right);
    ok(Math.abs(deckRightPast - deckRightLive) < 2,
       'the deck right-anchors at the SAME x on archived and live'
       + ' pages: the pointer stays put while paging versions ('
       + deckRightPast + ' vs ' + deckRightLive + ')');
    // the committed name leaves no dead input chrome behind [amended
    // for the 2026-12-01 designer round, item T, dreev-approved: was
    // a bottom-padding trim on the name's card; the naming card now
    // renders nothing once the page is named, and the name stands as
    // the page's nameplate — still checked on the URL-arrival road, at
    // an archive URL]
    ok(await past.evaluate((s) => {
      const h = document.getElementById('nameplate');
      return !document.getElementById('slug').closest('.card')
          .checkVisibility()
        && h !== null && h.checkVisibility() && h.textContent === s;
    }, wkArc), "the named page's naming card renders nothing: no dead"
       + ' input chrome left to bottom-weight it, the name standing as'
       + ' the nameplate');
    await auditLayout(past, 'archived round at its archive URL');
    await shoot(past, 'story-archive-wayhome');
    /* THE LONG NAME WRAPS (item T: the h1 variant, chosen over an
       ellipsis that would have eaten exactly the -archiveN suffix).
       Replicata: open the archive of an auction whose name uses all
       20 base characters, on a 320px phone. Expectata: the nameplate
       wraps — every suffix character inside the nameplate's box, on
       screen and unobscured, nothing clipped or ellipsized, no
       sideways scroll. Resultata pre-fix: no nameplate — the name sat
       in a one-line disabled input 6px too narrow for it (236 vs
       230px), its last glyph cut. */
    const LONGBASE = 'housematesgroceryrun';
    ok(LONGBASE.length === 20, 'the fixture base is the 20-char max');
    gas.handle({ action: 'add', slug: LONGBASE, snym: 'ivy',
      usid: 'usid-long-ivy' });
    gas.handle({ action: 'add', slug: LONGBASE, snym: 'jo',
      usid: 'usid-long-jo' });
    gas.handle({ action: 'bid', slug: LONGBASE, snym: 'ivy',
      usid: 'usid-long-ivy', xbid: 'a' });
    gas.handle({ action: 'bid', slug: LONGBASE, snym: 'jo',
      usid: 'usid-long-jo', xbid: 'b' });
    gas.handle({ action: 'reveal', slug: LONGBASE });
    gas.handle({ action: 'archive', slug: LONGBASE });
    const longArc = LONGBASE + '-archive1';
    const longPage = await makePage(browser, { ...PHONE, width: 320 });
    await longPage.goto(BASE + '/' + longArc, { waitUntil: 'networkidle0' });
    await longPage.waitForFunction(() => document.getElementById('status')
      .classList.contains('revealed'));
    const longLegs = await longPage.evaluate((name, base) => {
      const t = document.getElementById('nameplate');
      if (t === null || !t.checkVisibility() || t.textContent !== name) {
        return ['no visible nameplate reading ' + name];
      }
      const bad = [];
      const cs = getComputedStyle(t);
      const box = t.getBoundingClientRect();
      const left = box.left + parseFloat(cs.paddingLeft);
      const right = box.right - parseFloat(cs.paddingRight);
      const lines = new Set();
      for (let i = 0; i < name.length; i++) {
        const r = document.createRange();
        r.setStart(t.firstChild, i);
        r.setEnd(t.firstChild, i + 1);
        const g = r.getBoundingClientRect();
        lines.add(Math.round(g.top));
        if (i < base.length) continue;
        const hit = document.elementFromPoint((g.left + g.right) / 2,
                                              (g.top + g.bottom) / 2);
        if (g.width === 0 || g.left < left - 0.5 || g.right > right + 0.5
            || g.right > innerWidth || hit !== t) {
          bad.push('suffix char ' + i + ' "' + name[i] + '" out of sight'
            + ' at ' + Math.round(g.left) + '-' + Math.round(g.right));
        }
      }
      // the fixture must EXERCISE the wrap, or this passes vacuously
      if (lines.size < 2) bad.push('the name never needed a second line');
      if (t.scrollWidth > t.clientWidth) bad.push('the nameplate overflows');
      if (document.scrollingElement.scrollWidth > innerWidth) {
        bad.push('sideways scroll '
          + document.scrollingElement.scrollWidth);
      }
      return bad;
    }, longArc, LONGBASE);
    ok(longLegs.length === 0, 'a 20-char-base archive name wraps whole'
       + ' at 320px, its -archiveN suffix in full sight: '
       + JSON.stringify(longLegs));
    await shoot(longPage, 'story-nameplate-longname-320');
    await longPage.close();
    /* Replicata (the 2026-12-01 designer round): open an archived
       round on a phone — 390 wide, and the 320 the truly-skinny
       tier serves. Expectata: the tombstone keeps its words and its
       buttons inside the card: the stamp reads on ONE line, the
       deck stays whole, nothing scrolls sideways. Resultata: one
       flex row could not hold stamp + Archive + three 44px arcs, so
       the stamp broke at its hyphens into five lines ("Closed /
       2026- / 12-01 / 19:10 / Tue") and, at 320, the » chip hung
       off the card and widened the page to 341px. */
    for (const vp of [PHONE, { ...PHONE, width: 320 }]) {
      const pocket = await makePage(browser, vp);
      await pocket.goto(BASE + '/' + wkArc, { waitUntil: 'networkidle0' });
      await pocket.waitForFunction(() => document.getElementById('status')
        .classList.contains('revealed'));
      const legs = await pocket.evaluate(() => {
        const bad = [];
        if (document.scrollingElement.scrollWidth > innerWidth) {
          bad.push('sideways scroll '
            + document.scrollingElement.scrollWidth + ' > ' + innerWidth);
        }
        const card = document.getElementById('status')
          .getBoundingClientRect();
        for (const a of document.querySelectorAll('#evergreen .arc')) {
          const r = a.getBoundingClientRect();
          if (r.left < card.left || r.right > card.right) {
            bad.push('arc outside the card ' + Math.round(r.right)
              + ' > ' + Math.round(card.right));
          }
        }
        const r = document.createRange();
        r.selectNodeContents(document.querySelector('#status .closed'));
        const lines = new Set([...r.getClientRects()]
          .map((x) => Math.round(x.top))).size;
        if (lines !== 1) bad.push('stamp on ' + lines + ' lines');
        return bad;
      });
      ok(legs.length === 0, 'an archived round at ' + vp.width
         + 'px keeps its tombstone inside the card: one-line stamp,'
         + ' whole deck, no sideways scroll — ' + JSON.stringify(legs));
      await auditLayout(pocket, 'archived round, ' + vp.width + 'px phone');
      await shoot(pocket, 'story-archive-phone-' + vp.width);
      await pocket.close();
    }
    /* ...and a family of one draws no phantom row (the 2026-12-01
       review). Replicata: close a round that was never archived — its
       family has no archives, so its transport deck holds nothing —
       open it on a touch phone, and sweep the width from 320 to 400
       in 2px steps, across the point where the stamp and Archive come
       to share one line. (The stamp ends in the reveal's weekday,
       whose width alone moves that point 13px, Fri against Wed — more
       than the phantom's whole band, one 12px column gap: hence a
       sweep, not one width.) Expectata: at each width the empty deck
       renders no box, and the tombstone row spans exactly the
       occupants it paints — its box begins where the highest of them
       begins and ends where the lowest ends (within 0.5px), so a
       one-line row is exactly as tall as its tallest occupant.
       Resultata: the empty deck was still a flex item, 0x0, so the
       row still spent a column gap on it, and wherever stamp +
       Archive fit but that one more gap did not (352-362px when the
       review measured, a Wednesday), it wrapped onto a line of its
       own: 8px of nothing (the row-gap between lines) under the
       stamp of every closed page without archives. */
    for (const [snym, xbid] of [['kai', 'one'], ['lu', 'two']]) {
      gas.handle({ action: 'add', slug: 'onlyround', snym,
        usid: 'usid-onlyround-' + snym });
      gas.handle({ action: 'bid', slug: 'onlyround', snym,
        usid: 'usid-onlyround-' + snym, xbid });
    }
    gas.handle({ action: 'reveal', slug: 'onlyround' });
    const lone = await makePage(browser, PHONE);
    await lone.goto(BASE + '/onlyround', { waitUntil: 'networkidle0' });
    await lone.waitForFunction(() => document.getElementById('status')
      .classList.contains('revealed'));
    const loneLegs = [];
    const shapes = new Set();  // one line, two lines: the sweep must
                               // see both, or it never crossed the
                               // point the phantom band sits just past
    for (let w = 320; w <= 400; w += 2) {
      await lone.setViewport({ ...PHONE, width: w });
      await lone.waitForFunction((v) => innerWidth === v, {}, w);
      const row = await lone.evaluate(() => {
        const t = document.querySelector('#status .tombstone');
        const cs = getComputedStyle(t);
        const box = t.getBoundingClientRect();
        // the occupants it PAINTS, as margin boxes (what a flex line
        // is sized by): children with area — a 0x0 box paints nothing
        const kids = [...t.children]
          .map((k) => [getComputedStyle(k), k.getBoundingClientRect()])
          .filter(([, r]) => r.width > 0 && r.height > 0)
          .map(([m, r]) => [r.top - parseFloat(m.marginTop),
                            r.bottom + parseFloat(m.marginBottom)]);
        const tops = kids.map(([top]) => top);
        const bottoms = kids.map(([, bottom]) => bottom);
        return {
          deckBoxes: document.getElementById('evergreen')
            .getClientRects().length,
          above: Math.min(...tops) - box.top
            - parseFloat(cs.borderTopWidth) - parseFloat(cs.paddingTop),
          below: box.bottom - parseFloat(cs.borderBottomWidth)
            - parseFloat(cs.paddingBottom) - Math.max(...bottoms),
          oneLine: Math.max(...tops) < Math.min(...bottoms),
        };
      });
      shapes.add(row.oneLine);
      if (row.deckBoxes !== 0 || !(Math.abs(row.above) < 0.5)
          || !(Math.abs(row.below) < 0.5)) {
        loneLegs.push(w + 'px ' + JSON.stringify(row));
      }
    }
    await lone.close();
    if (shapes.size !== 2) {
      loneLegs.unshift('the sweep never crossed the point where stamp'
        + ' and Archive come to share one line');
    }
    ok(loneLegs.length === 0, 'a closed page whose family has no'
       + ' archives draws its tombstone with no phantom row: at each'
       + ' phone width swept from 320 to 400 the empty deck renders no'
       + ' box and the row spans exactly the occupants it paints — '
       + loneLegs.join('; '));
    await past.click('#evergreen .arc[data-to="weekly"]:last-child');
    await past.waitForFunction(() =>
      location.pathname === '/weekly'
      && !document.getElementById('status').classList
           .contains('revealed'));
    ok(true, 'one press of \u00bb and flo is home: the live'
       + ' /weekly, open for the next round — no words needed');

    /* ===== THE PENDING GAVEL (dreev picked option A, 2026-08-10:
       the saved-then-failed whiplash fix — while a blub save is
       aloft the desc card wears the mini hammering gavel, so the
       optimistic paint is LEGIBLY unconfirmed) ===== */
    await flo.focus('#desctoggle');
    await flo.keyboard.press('Enter');
    await flo.waitForFunction(() => !document.getElementById('desc')
      .classList.contains('viewing'));
    await flo.type('#descedit', 'round two words');
    opDelay = 800;  // a live-ish settle: the drumroll window opens
    await flo.click('#descgo');
    await flo.waitForFunction(() => {
      const g = document.querySelector('#desc > .gavel.mini');
      return g !== null
        && getComputedStyle(g).opacity === '1';  // FULLY lit, not
                                 // the fade's first frame — the
                                 // shot must show the real thing
    });
    ok(await flo.evaluate(() => {
      const g = document.querySelector('#desc > .gavel.mini')
        .getBoundingClientRect();
      const card = document.getElementById('desc')
        .getBoundingClientRect();
      return g.top >= card.top && g.bottom <= card.bottom;
    }), 'while the save is aloft the desc card wears the hammering'
       + ' mini gavel at full ink, WHOLLY inside the card (it hung'
       + " off a one-line card's bottom edge before the centering)");
    await shoot(flo, 'story-pending-gavel');
    await flo.waitForFunction(() => {
      const g = document.querySelector('#desc > .gavel.mini');
      return !document.getElementById('desc').classList
        .contains('committed')
        && parseFloat(getComputedStyle(g).opacity) === 0;
    });
    ok(true, 'the settle retires gavel and tint together: the fade'
       + ' IS the confirmation, wordlessly');
    opDelay = 0;

    /* ===== THE SETTLED RECORD (dreev 2026-08-10: closed vs open
       was too subtle; his ratified anti-magic exception — a closed
       page's rows shed their controls outright) ===== */
    const rec = await makePage(browser, DESKTOP);
    await rec.goto(BASE + '/weekly-archive1',
      { waitUntil: 'networkidle0' });
    await rec.waitForFunction(() => document.getElementById('status')
      .classList.contains('revealed'));
    ok(await rec.evaluate(() => {
      const stars = [...document.querySelectorAll('#tiles .tu')];
      return stars.length > 0 && stars.every((e) =>
          e.classList.contains('selected')
            ? getComputedStyle(e).visibility === 'visible'
            : getComputedStyle(e).visibility === 'hidden')
        && [...document.querySelectorAll('#tiles .x')]
             .every((e) => e.getBoundingClientRect().width === 0)
        && document.querySelector('#status .addrow')
             .getBoundingClientRect().width === 0
        && document.querySelector('#status .legend')
             .getBoundingClientRect().width > 0;
    }), 'a closed page is a SETTLED RECORD: \u00d7s gone, + row gone'
       + ' (CSS alone retires it — the jsdom suite pins the source),'
       + ' unselected'
       + ' stars invisible but HOLDING THEIR COLUMN (dreev\'s'
       + ' amendment: "just unselected ones"), your star and the'
       + ' footnote stay');
    // the axis pin this page never had (the miss dreev caught):
    // hidden-star rows must keep header text over cell text
    ok(await rec.evaluate(() => {
      const textLeft = (e) => {
        const r = document.createRange();
        r.selectNode(e.firstChild);
        return r.getBoundingClientRect().left;
      };
      const cell = document.querySelector('#tiles .tile-name');
      const cs = getComputedStyle(cell);
      const cellText = cell.getBoundingClientRect().left
        + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      return Math.abs(textLeft(document.querySelector('.th-person'))
        - cellText) < 1;
    }), 'the closed page keeps the header-over-cell text axis: the'
       + ' hidden stars still hold their column');
    /* Replicata (the 2026-12-01 designer round, item C): open a closed
       round. Expectata: the frozen names read as RESULTS, not dead
       inputs — no visible field boundary left around them (the frozen
       auction name's own 07-19 treatment; the settled record's
       shed-the-controls law) — while every name's text keeps the
       header-over-cell axis under PARTICIPANTS and its row keeps the
       one-line law (the boundary goes invisible, never away: its
       width still holds both). Resultata: closed pages drew every
       frozen name inside the live field's outline. */
    const unboxed = await rec.evaluate(() => {
      const alpha = (c) => {
        const m = c.match(/(?:rgba\([^)]+,\s*|\/\s*)([\d.]+)\)\s*$/);
        return m ? parseFloat(m[1]) : 1;
      };
      const textLeft = (e) => {
        const r = document.createRange();
        r.selectNode(e.firstChild);
        return r.getBoundingClientRect().left;
      };
      const head = textLeft(document.querySelector('.th-person'));
      const tiles = [...document.querySelectorAll('#tiles .tile')];
      const bad = [];  // each failed leg names its row and its numbers
      for (const t of tiles) {
        const who = t.dataset.snym;
        const cell = t.querySelector('.tile-name');
        const cs = getComputedStyle(cell);
        const box = cell.getBoundingClientRect();
        const card = t.querySelector('.bid-card, .rebid textarea')
          .getBoundingClientRect();
        const inked = ['Top', 'Right', 'Bottom', 'Left'].filter((s) =>
          !(cs['border' + s + 'Style'] === 'none'
            || parseFloat(cs['border' + s + 'Width']) === 0
            || alpha(cs['border' + s + 'Color']) === 0));
        if (inked.length > 0) {
          bad.push(who + ' boxed: ' + inked.map((s) =>
            s + ' ' + cs['border' + s + 'Color']).join(', '));
        }
        const text = box.left + parseFloat(cs.borderLeftWidth)
          + parseFloat(cs.paddingLeft);
        if (!(Math.abs(text - head) < 1)) {
          bad.push(who + ' text at ' + text + ', header at ' + head);
        }
        if (!(Math.abs(box.top - card.top) < 1
              && Math.abs(box.height - card.height) < 1)) {
          bad.push(who + ' name ' + box.top + '+' + box.height
            + ' vs card ' + card.top + '+' + card.height);
        }
      }
      return { rows: tiles.length, bad };
    });
    ok(unboxed.rows >= 2 && unboxed.bad.length === 0,
       'a closed page draws its frozen names with NO field boundary,'
       + ' each name still on the PARTICIPANTS text axis and level with'
       + ' its one-line card — ' + JSON.stringify(unboxed));
    /* ...and unboxed, a name cut short SAYS so (item C, the 2026-12-01
       round). Replicata: close a round in which one name is longer
       than a phone's name column, and open it at 390 on a touch
       phone. Expectata: that frozen name is clipped at its column
       (the fixture must clip, or this passes vacuously) and the cut
       wears an ellipsis — a disabled field can't be scrolled to its
       tail, and with no box around it a flush cut reads as the whole
       name. Resultata pre-fix: the name stopped dead mid-letter at
       the column's edge, no mark that anything followed. */
    const LONGSNYM = 'abcdefghijklmnopqrst';  // the 20-char max
    gas.handle({ action: 'add', slug: 'clipname', snym: LONGSNYM,
      usid: 'usid-clip-long' });
    gas.handle({ action: 'add', slug: 'clipname', snym: 'jo',
      usid: 'usid-clip-jo' });
    gas.handle({ action: 'bid', slug: 'clipname', snym: LONGSNYM,
      usid: 'usid-clip-long', xbid: 'a' });
    gas.handle({ action: 'bid', slug: 'clipname', snym: 'jo',
      usid: 'usid-clip-jo', xbid: 'b' });
    gas.handle({ action: 'reveal', slug: 'clipname' });
    const clipPage = await makePage(browser, PHONE);
    await clipPage.goto(BASE + '/clipname', { waitUntil: 'networkidle0' });
    await clipPage.waitForFunction(() => document.getElementById('status')
      .classList.contains('revealed'));
    {
      const cut = await clipPage.evaluate((n) => {
        const i = document.querySelector(
          '.tile[data-snym="' + n + '"] .rename input');
        return { coarse: matchMedia('(pointer: coarse)').matches,
                 frozen: i.disabled, value: i.value,
                 overflow: getComputedStyle(i).textOverflow,
                 scroll: i.scrollWidth, client: i.clientWidth };
      }, LONGSNYM);
      ok(cut.coarse && cut.frozen && cut.value === LONGSNYM
         && cut.scroll > cut.client && cut.overflow === 'ellipsis',
         'a frozen name longer than its column ends in an ellipsis on'
         + ' a closed page, never a flush cut: ' + JSON.stringify(cut));
    }
    await shoot(clipPage, 'story-closed-name-ellipsis');
    await clipPage.close();
    const openBg = await flo.evaluate(() =>
      getComputedStyle(document.body).backgroundColor);
    const closedBg = await rec.evaluate(() =>
      getComputedStyle(document.body).backgroundColor);
    ok(openBg !== closedBg, 'the paper turns decisively at the'
       + ' close: parchment weather, visible across the room ('
       + openBg + ' vs ' + closedBg + ')');

    /* ===== THE RECORD'S STAR, END TO END (dreev's bug report +
       amendment, 2026-08-10): one browser types a bid as its
       first-latched seat, star-clicks the other seat — the
       unsubmitted draft rides along — submits THERE, a rival
       closes the round and then TAKES the browser's seat (the
       radio law leaves the browser's dvid on no claim at all),
       the browser archives and rides the deck back: the archived
       record still stars the seat it bid as, from the bids log's
       forensic column, no claim and no ledger entry needed. */
    const two = await makePage(browser, DESKTOP);
    await two.goto(BASE + '/tworound', { waitUntil: 'networkidle0' });
    await addName(two, 'ann');
    await two.waitForSelector('.tile.mine .rebid textarea');
    await addName(two, 'ben');
    await two.waitForFunction(() =>
      document.querySelectorAll('#tiles .tile').length === 2);
    await two.type('.tile.mine .rebid textarea', 'half a thought');
    await claimRow(two, 'ben');
    await two.waitForFunction(() => {
      const t = document.querySelector('.tile[data-snym="ben"]');
      return t !== null && t.classList.contains('mine');
    });
    ok(await two.evaluate(() => {
      const ed = document.querySelector(
        '.tile[data-snym="ben"] .rebid textarea');
      return ed !== null && ed.value === 'half a thought'
        && ed.getBoundingClientRect().width > 0
        && document.querySelector(
             '.tile[data-snym="ann"] .rebid') === null;
    }), "dreev's amendment in real ink: the unsubmitted draft rides"
       + " the star-switch into the new seat's editor, and the old"
       + ' seat sheds its editor');
    await two.focus('.tile.mine .rebid textarea');
    await two.keyboard.press('Enter');
    await two.waitForFunction(() =>
      document.querySelector('.tile.mine.has-bid') !== null);
    {
      const st = gas.handle({ action: 'state', slug: 'tworound' });
      const annUsid = st.seats.find((s) => s.snym === 'ann').usid;
      const benUsid = st.seats.find((s) => s.snym === 'ben').usid;
      gas.handle({ action: 'bid', slug: 'tworound', snym: 'ann',
        usid: annUsid, xbid: 'rival close', dvid: 'dev-two-rival' });
      gas.handle({ action: 'claim', slug: 'tworound', usid: benUsid,
        dvid: 'dev-two-rival', anym: 'the rival' });
    }
    await two.waitForFunction(() =>
      !document.getElementById('reveal').disabled, { timeout: 20000 });
    await two.click('#reveal');
    await two.waitForFunction(() => document.getElementById('status')
      .classList.contains('revealed'));
    await two.click('#archive');
    await two.waitForFunction(() =>
      !document.getElementById('status').classList.contains('revealed')
      && document.querySelectorAll('#tiles .tile').length === 0);
    await two.waitForFunction(() =>
      document.querySelector('#evergreen .arc') !== null);
    await Promise.all([
      two.waitForNavigation({ waitUntil: 'networkidle0' }),
      two.click('#evergreen .arc'),
    ]);
    await two.waitForFunction(() => document.getElementById('status')
      .classList.contains('revealed'));
    ok(await two.evaluate(() =>
      location.pathname === '/tworound-archive1'), 'the deck’s'
       + ' ‹ rides from the reborn page into the archive');
    ok(await two.evaluate(() => {
      const tu = (n) => document.querySelector(
        '.tile[data-snym="' + n + '"] .tu');
      return tu('ben').classList.contains('selected')
        && getComputedStyle(tu('ben')).visibility === 'visible'
        && !tu('ann').classList.contains('selected')
        && getComputedStyle(tu('ann')).visibility === 'hidden';
    }), 'the archived record stars the seat this browser BID AS —'
       + " ben, by the log's forensic column — through the rival's"
       + ' seat theft and with no ledger entry for the archive slug');
    await shoot(two, 'story-record-star');

    /* ===== TENTATIVE VS BOUND, IN THE PIXELS (dreev's go,
       2026-08-14: the pear postmortem found a rival's two claim
       strengths render pixel-identical — .tu.taken outranked
       .tu:disabled in the cascade — so the tip words distinguished
       what the ink did not). Replicata: a bystander page faces one
       seat a rival merely CLAIMED and another a rival's bid BOUND.
       Expectata: the bound star wears visibly dimmer ink (fill and
       stroke) than the tentative star — dead-control alpha, the ×'s
       convention. Resultata pre-fix: identical ink either way. */
    const wt = await makePage(browser, DESKTOP);
    await wt.goto(BASE + '/starweights', { waitUntil: 'networkidle0' });
    gas.handle({ action: 'add', slug: 'starweights', snym: 'tent',
                 usid: 'usid-wt-tent' });
    gas.handle({ action: 'add', slug: 'starweights', snym: 'bond',
                 usid: 'usid-wt-bond' });
    gas.handle({ action: 'claim', slug: 'starweights',
                 usid: 'usid-wt-tent', dvid: 'dev-wt-tent',
                 anym: 'tentative rival' });
    gas.handle({ action: 'bid', slug: 'starweights', snym: 'bond',
                 usid: 'usid-wt-bond', xbid: '5', dvid: 'dev-wt-bond',
                 anym: 'bound rival' });
    await wt.waitForFunction(() => {
      const tu = (n) => document.querySelector(
        '.tile[data-snym="' + n + '"] .tu');
      return tu('tent') !== null && tu('bond') !== null
        && tu('tent').classList.contains('taken') && !tu('tent').disabled
        && tu('bond').classList.contains('taken') && tu('bond').disabled;
    });
    ok(await wt.evaluate(() => {
      const cs = (n) => getComputedStyle(document.querySelector(
        '.tile[data-snym="' + n + '"] .tu'));
      // computed color-mix serializes as color(srgb r g b / a) in
      // Chrome; rgba(r, g, b, a) is the fallback shape
      const alpha = (c) => {
        const m = c.match(/\/ ([\d.]+)\)/)
          || c.match(/rgba\([^()]*, ([\d.]+)\)/);
        return m ? parseFloat(m[1]) : 1;
      };
      const t = cs('tent');
      const b = cs('bond');
      return t.color !== b.color
        && t.webkitTextStrokeColor !== b.webkitTextStrokeColor
        && alpha(b.color) < alpha(t.color);
    }), 'a bound rival star reads DIMMER than a tentative one: the'
       + ' two claim strengths differ in the ink, not just the tip');
    await shoot(wt, 'story-tent-vs-bound');

    /* ===== SUBMIT NAMES THE SEAT (dreev's "SUBMIT AS $USER" go,
       2026-08-14, the pear postmortem's identity fix: people bid
       from seats that weren't theirs without ever reading whose
       name the row wore, so the moment of commitment says who you
       are bidding as). The pin here is the PHONE fit: a 20-char
       snym makes the longest possible label, which must truncate
       in its pill rather than widen it past the field. */
    const pf = await makePage(browser, PHONE);
    await pf.goto(BASE + '/pillfit', { waitUntil: 'networkidle0' });
    await addName(pf, 'abcdefghijklmnopqrst');  // the 20-char max
    await pf.waitForSelector('.tile.mine .rebid textarea');
    await pf.type('.tile.mine .rebid textarea', '1');  // hot: pill up
    await pf.waitForFunction(() => {
      const go = document.querySelector('.tile.mine .rebid .go');
      return go !== null && go.getBoundingClientRect().width > 0;
    });
    ok(await pf.evaluate((want) => document.querySelector(
        '.tile.mine .rebid .go').textContent === want,
      STR.submitCopy('abcdefghijklmnopqrst')),
      "the bid pill wears dreev's SUBMIT AS words, the snym riding"
      + ' verbatim (caps are CSS, never edited characters)');
    ok(await pf.evaluate(() => {
      const go = document.querySelector('.tile.mine .rebid .go');
      const tile = go.closest('.tile');
      return go.getBoundingClientRect().right
               <= tile.getBoundingClientRect().right + 1
        && document.documentElement.scrollWidth <= window.innerWidth;
    }), 'the longest label truncates IN the pill: no growth past'
       + ' the field, no horizontal overflow on the phone');
    // No auditLayout here: hasTouch viewports inflate hit boxes via
    // negative-margin hand-backs, so bounding rects overlap BY
    // DESIGN and the 2px-daylight audit reads them as collisions.
    // The two asserts above are this scene's pin.
    await shoot(pf, 'story-pillfit-phone');
    // ...and the landing's START is a real thumb target (the
    // 2026-08-14 design sweep measured it 35.2px on a phone — the
    // coarse-pointer .go padding lost the cascade to .field .go's
    // higher specificity, so the one PRIMARY pill missed the 44px
    // law the coarse block exists to enforce)
    await pf.goto(BASE + '/', { waitUntil: 'networkidle0' });
    await pf.waitForFunction(() => {
      const go = document.getElementById('namego');
      return go !== null && go.getBoundingClientRect().height > 0;
    });
    ok(await pf.evaluate(() =>
      document.getElementById('namego').getBoundingClientRect()
        .height >= 44),
      'the landing START pill meets the 44px thumb-target law on'
      + ' a phone');

    /* ===== THE GRAYED REVEAL! SAYS WHY (the 2026-12-01 designer
       round, item V). Replicata: open a two-seat auction on a phone
       while one bid is still out. Expectata: the grayed REVEAL! shows
       its reason in plain sight — a caption carrying exactly the tip
       words the button already wears (dreev's copy, one source,
       derived here from the DOM, never restated) — and the caption
       leaves exactly when the gray does: none on the armed button,
       none on the closed page. Resultata: the reason lived only in
       data-tip, summoned by a hover or by a tap on a dead button —
       and few people hover or tap a dead button to ask why it's dead,
       least of all on a phone, so in practice the page never said
       whom the auction was waiting on.
       [amended for the 2026-12-01 review, dreev-approved round: this
       Resultata used to say a phone NEVER learned the reason, as if a
       dead button summoned no tip — false: story 5's control taps the
       grayed REVEAL! on an isMobile + hasTouch phone and its tip
       shows. The motive is who asks, not what a tap can summon.] */
    gas.handle({ action: 'add', slug: 'saywhy', snym: 'ann',
                 usid: 'usid-saywhy-ann' });
    gas.handle({ action: 'add', slug: 'saywhy', snym: 'bob',
                 usid: 'usid-saywhy-bob' });
    gas.handle({ action: 'bid', slug: 'saywhy', snym: 'bob',
                 usid: 'usid-saywhy-bob', xbid: 'two' });
    const why = await makePage(browser, PHONE);
    await why.goto(BASE + '/saywhy', { waitUntil: 'networkidle0' });
    await why.waitForSelector('#tiles .tile.has-bid');
    // the button's caption as RENDERED: the ::after's computed
    // content, and its footprint — the same button re-measured with
    // the gray lifted for one synchronous read (no event-loop turn,
    // so nothing of the app's can see the gap) and put straight back
    // [amended for the 2026-12-02 decisions, dreev-approved: the
    // cold-load decision makes every gray button hold its caption's
    // line, tipped or not (.reveal:disabled::after, min-height 1lh),
    // so lifting the tip no longer lifts the caption's box and the
    // footprint read 0; lifting the gray does, the box's one gate now
    // (on the old stylesheet both lifts measure the same 24px). And a
    // closed page's button is gray and tipless, so its ::after now
    // computes an empty caption rather than none: the caption still
    // leaves there — no words, and the button renders no box at all
    // (the Closed stamp takes its slot). Was: the tip lifted, and
    // closed content 'none'.]
    const caption = () => why.evaluate(() => {
      const b = document.getElementById('reveal');
      const after = getComputedStyle(b, '::after');
      const tip = b.getAttribute('data-tip');
      const h = b.getBoundingClientRect().height;
      let bare = h;
      if (b.disabled) {
        b.disabled = false;
        bare = b.getBoundingClientRect().height;
        b.disabled = true;
      }
      return { coarse: matchMedia('(pointer: coarse)').matches,
               disabled: b.disabled, tip, content: after.content,
               shown: b.checkVisibility(),
               grew: h - bare, line: parseFloat(after.fontSize),
               fits: b.scrollWidth <= b.clientWidth
                 && document.scrollingElement.scrollWidth <= innerWidth };
    });
    const waiting = await caption();
    await claimRow(why, 'ann');
    await bid(why, 'one');
    await why.waitForFunction(() =>
      !document.getElementById('reveal').disabled);
    const armed = await caption();
    await why.tap('#reveal');
    await why.waitForFunction(() => document.getElementById('status')
      .classList.contains('revealed'));
    const closed = await caption();
    ok(waiting.coarse && waiting.disabled && waiting.tip !== null
       && waiting.content
            === '"' + waiting.tip.replace(/["\\]/g, '\\$&') + '"'
       && waiting.grew >= waiting.line && waiting.fits
       && armed.tip === null && armed.content === 'none'
       && closed.tip === null && ['none', '""'].includes(closed.content)
       && !closed.shown,
       'on a phone the grayed REVEAL! captions its own tip words in'
       + ' plain sight — at least one real line, wrapped inside the'
       + ' pill — and the caption leaves with the gray: none armed,'
       + ' none closed: ' + JSON.stringify({ waiting, armed, closed }));
    await why.close();

    /* Replicata: wait for a roster of long names on a phone. Expectata:
       every line of the reason fits inside the button's curved border.
       Resultata: the rectangular scrollWidth still passed while the
       dashed border crossed the first and last names. Use Chrome's
       actual text boxes and its own rounded padding-box hit test. */
    const rolls = [
      [320, Array.from({ length: 8 }, (_, i) => 'abcdefghijklmnoabc' + (10 + i))],
      [375, ('katherine bradley william theodore brian madeline sophia cheryl '
        + 'benjamin stephanie dreev alexander zachary nicholas anna natalie sarah '
        + 'charlotte duncan alexandra max').split(' ')],
    ];
    for (const [width, names] of rolls) {
      const slug = 'waitroll' + width;
      for (const snym of names) {
        gas.handle({ action: 'add', slug, snym, usid: 'usid-roll-' + snym });
      }
      const page = await makePage(browser, { ...PHONE, width });
      await page.goto(BASE + '/' + slug, { waitUntil: 'networkidle0' });
      const button = await page.waitForSelector('#reveal[data-tip]');
      await button.scrollIntoView();
      const tip = await button.evaluate((b) => b.dataset.tip);
      const cdp = await page.createCDPSession();
      const { documents, strings } = await cdp.send('DOMSnapshot.captureSnapshot',
        { computedStyles: [] });
      const { layout, textBoxes } = documents[0];
      const textNode = layout.text.indexOf(strings.indexOf(tip));
      const lines = textBoxes.bounds.filter((_, i) => textBoxes.layoutIndex[i] === textNode);
      const outside = await button.evaluate((b, boxes) => {
        b.style.clipPath = 'padding-box';
        return boxes.filter(([x, y, w, h]) =>
          [x + 1, x + w - 1].some((xx) => [y + 1, y + h - 1].some((yy) =>
            !b.contains(document.elementFromPoint(xx - scrollX, yy - scrollY)))));
      }, lines);
      ok(names.every((s) => tip.includes(s)) && lines.length > 1 && outside.length === 0,
         'at ' + width + 'px every line of a wrapped waiting list stays inside its'
         + ' border (' + lines.length + ' lines, outside: ' + JSON.stringify(outside) + ')');
      await page.close();
    }

    /* ===== THE GRAY REVEAL! IS CALLED WHAT IT SAYS (the 2026-12-02
       decisions, 07-principle-c, dreev's yes to label in name, WCAG
       2.5.3) =====
       Replicata: open an auction with one bid still out, and the bare
       landing page, and ask the accessibility tree what the gray
       REVEAL! is called. Expectata: its accessible name contains the
       label it prints (dreev's REVEAL! copy, derived from stringles),
       so a speech-control user can say what they see; its caption's
       reason may ride along. Resultata: the tip was stamped as the
       button's aria-label as well, which REPLACES a button's content
       as its name, so the gray button was called only by its tip
       ("Waiting for ann to bid...") and the printed REVEAL! was
       nowhere in it. */
    gas.handle({ action: 'add', slug: 'saylabel', snym: 'ann',
                 usid: 'usid-saylabel-ann' });
    gas.handle({ action: 'add', slug: 'saylabel', snym: 'bob',
                 usid: 'usid-saylabel-bob' });
    gas.handle({ action: 'bid', slug: 'saylabel', snym: 'bob',
                 usid: 'usid-saylabel-bob', xbid: 'two' });
    {
      const say = await makePage(browser, PHONE);
      for (const [where, url] of [['a waiting page', '/saylabel'],
                                  ['the bare landing', '/']]) {
        await say.goto(BASE + url, { waitUntil: 'networkidle0' });
        // gray, with its reason stamped: the state a reader meets
        await say.waitForSelector('#reveal:disabled[data-tip]');
        const ax = await say.accessibility.snapshot(
          { root: await say.$('#reveal') });
        ok(ax !== null && ax.role === 'button' && ax.disabled === true
           && typeof ax.name === 'string'
           && ax.name.includes(STR.revealCopy),
           'on ' + where + " the gray REVEAL!'s accessible name contains"
           + ' the label it prints, not just its tip: '
           + JSON.stringify(ax));
      }
      await say.close();
    }

    ok(pageErrors.length === 0,
       'ZERO page errors across every story flow (the net catches'
       + ' what asserts miss): ' + pageErrors.join(' | '));

    console.log('story-quals: all ' + passed + ' assertions passed');
  } finally {
    await browser.close();
    server.kill();
  }
})().catch((e) => { console.error(e); process.exit(1); });
