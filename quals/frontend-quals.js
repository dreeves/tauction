// Quals for the frontend: the real index.html + app.js running in jsdom,
// with fetch bridged to the real Code.gs logic on an in-memory fake
// spreadsheet. Covers the merged ledger (rows, cards, stacks, shimmer,
// cut, tada, the + row, per-row ×), the (tu) identity latch, in-place
// bidding, own-bid visibility, URL handling, and the 404.html
// direct-navigation journey.
//
// Run: node quals/frontend-quals.js   (needs `npm install` first, for jsdom)
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const REPO = path.join(__dirname, '..');

// The real Code.gs logic on the shared in-memory fake spreadsheet
const gas = require('./fake-gas')();

/* ------------------------- the fetch bridge --------------------------- */

const API_URL = 'https://script.example/exec';
// usid-era payloads carry seats [{usid, snym}]; names() flattens the
// labels for roster-shaped asserts (mirrors gas-quals)
const names = (st) => st.seats.map((s) => s.snym).join(',');
// a seat's usid, looked up by its label (UI-minted pids are random)
const usidOf = (st, snym) =>
  (st.seats.find((s) => s.snym === snym) || {}).usid;
const bidderNamed = (st, snym) =>
  st.bidders.find((b) => b.usid === usidOf(st, snym));
const bidNamed = (st, snym) =>
  (st.bids || []).find((b) => b.usid === usidOf(st, snym));
let apiCalls = [];
let geoHits = 0;  // ipwho.is fixture servings (the cache quals count)
let geoFixture = { city: 'Portland', region_code: 'OR' };  // what it serves
let mockDelay = 0;  // artificial latency, for in-flight race quals

// Overlapping write ops pile onto the server's script lock; track
// whether the client ever has two in flight at once
const OPS = ['add', 'remove', 'claim', 'release'];
let opsInFlight = 0;
let opsOverlapped = false;
let writesInFlight = 0;  // ALL writes on the wire (drained() below)

const WRITES = [
  'add', 'remove', 'rename', 'claim', 'release', 'bid', 'describe', 'reveal',
  'archive',
];

// Simulate an outdated deployed server whose payloads predate the
// current shape (it was bidders[].created when this bit dreev)
let stripTini = false;
// ...and the arcs-era variant: the lane-4 deploy window serves the
// NEW page against the OLD server, whose states carry no arcs
let stripArcs = false;
// ...and the sver-era variant: the old server states no generation
let stripSver = false;
// ...and the editors-presence variant (assertState requires the
// field, arcs' precedent — no silent empty-desk tolerance)
let stripEditors = false;
let stripAkas = false;

// Simulate a sheet whose stamp cells lost their plain-text armor: set
// to a string and every served stamp becomes it — bidder tini/tmod on
// sealed auctions, tfin on revealed ones (split so each assertState
// leg gets its own isolated red)
let stampSwap = null;

// Simulate transport death (the wifi blink, the wake race): every API
// fetch rejects the way Chrome does, before any response exists
let fetchDown = false;
// Simulate Google's flaky relay: the /exec redirect lands on
// script.googleusercontent.com, which intermittently serves an HTML
// "Page Not Found" instead of the script's JSON (dreev hit this live,
// 2026-08-11; reproduced against the real endpoint as 302 -> 404
// text/html). A RESPONSE exists — the wire is fine — it just isn't
// the script's.
let relay404 = false;
const RELAY_404_BODY = '<!DOCTYPE html><html lang="en"><head>'
  + '<title>Error 404 (Not Found)!!1</title>';
const relay404Response = () => ({
  ok: false,
  status: 404,
  headers: { get: () => 'text/html; charset=UTF-8' },
  text: () => Promise.resolve(RELAY_404_BODY),
  // what a blind r.json() made of it, verbatim from dreev's console:
  // the PARSER's confusion, naming neither the status nor the layer
  json: () => Promise.reject(new SyntaxError(
    "Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON")),
});

// The API leg answers like a real Response: apiGet/apiPost judge
// status and content-type BEFORE parsing, so a bare { json } stub no
// longer resembles the wire.
const apiResponse = (res) => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/json; charset=UTF-8' },
  text: () => Promise.resolve(JSON.stringify(res)),
  json: () => Promise.resolve(res),
});
// Simulate the ambiguous transport case: the server commits a write,
// but its response dies on the way back to the browser.
let dropWriteResponse = null;
let pulseHits = 0;    // gviz CSV pulse fetches (the visitor-quota poll)
let pulseDown = false;  // pulse-only weather, for the gate's quals
let pulseWait = Promise.resolve();  // deferred by mid-pulse race quals

function mockFetch(url, opts) {
  url = String(url);
  // the geo lookup gets a fixture: quals must never touch the network
  if (url.includes('ipwho.is')) {
    geoHits++;
    return Promise.resolve({ json: () => Promise.resolve(geoFixture) });
  }
  // the sheet's CSV face: the pulse tab as gviz emits it (headers=1
  // shape pinned by curl against the real endpoint, 2026-08-06) —
  // header-only while no write has ever landed
  if (url.includes('/gviz/tq')) {
    pulseHits++;
    if (fetchDown || pulseDown) {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    const rows = gas.__ss.sheets.pulse ? gas.__ss.sheets.pulse.data : [];
    const line = rows[1] ? '\n"' + rows[1][0] + '"' : '';
    const res = { text: () => Promise.resolve('"wver"' + line) };
    return pulseWait.then(() => res);
  }
  if (!url.startsWith(API_URL)) return Promise.reject(new Error('unexpected URL ' + url));
  if (fetchDown) return Promise.reject(new TypeError('Failed to fetch'));
  // the relay bounced this one: the script never ran, so nothing
  // commits — the browser just holds a page of Google's HTML
  if (relay404) return Promise.resolve(relay404Response());
  let req;
  if (opts && opts.method === 'POST') req = JSON.parse(opts.body);
  else req = Object.fromEntries(new URL(url).searchParams);
  apiCalls.push(req);
  if (OPS.includes(req.action)) {
    opsInFlight++;
    if (opsInFlight > 1) opsOverlapped = true;
  }
  if (WRITES.includes(req.action)) writesInFlight++;
  // Fidelity matters here: reads snapshot the moment they're requested
  // (a slow response still shows old state), but writes only commit
  // when they land — like the real locked server working its queue.
  const read = WRITES.includes(req.action) ? null : gas.handle(req);
  return new Promise((resolve, reject) => setTimeout(() => {
    if (OPS.includes(req.action)) opsInFlight--;
    if (WRITES.includes(req.action)) writesInFlight--;
    const res = read !== null ? read : gas.handle(req);
    if (dropWriteResponse === req.action) {
      dropWriteResponse = null;
      reject(new TypeError('Response lost after commit'));
      return;
    }
    if (stripTini && res.bidders) {
      res.bidders.forEach((b) => { delete b.tini; });
    }
    if (stripArcs) delete res.arcs;
    if (stripSver) delete res.sver;
    if (stripEditors) delete res.editors;
    if (stripAkas) delete res.akas;
    if (stampSwap !== null && res.bidders) {
      if (res.revealed) res.tfin = stampSwap;
      else res.bidders.forEach((b) => { b.tini = b.tmod = stampSwap; });
    }
    resolve(apiResponse(JSON.parse(JSON.stringify(res))));
  }, mockDelay));
}

/* ----------------------------- jsdom setup ---------------------------- */

const INDEX_HTML = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
const APP_JS = fs.readFileSync(path.join(REPO, 'app.js'), 'utf8');
const STRINGLES = fs.readFileSync(path.join(REPO, 'stringles.js'), 'utf8');
const STYLE_CSS = fs.readFileSync(path.join(REPO, 'style.css'), 'utf8');
const CODE_GS =
  fs.readFileSync(path.join(REPO, 'apps-script', 'Code.gs'), 'utf8');

// Microcopy DERIVED from stringles.js, so dreev's copy edits there
// never break the quals — the quals pin that the right string shows
// in the right state, not what the string says
const STR = new Function(STRINGLES
  + '; return { needTwoTip, needOneMoreTip, waitingTip, youTag,'
  + ' auctionExistsBanner, stampCopy,'
  + ' consensusStamp,'
  + ' claimedByTip, tentativeTip, unseatedBanner,'
  + ' claimTip, disclaimTip, lockedTip, mysteryDevice, nameTakenBanner,'
  + ' bidTooLongBanner,'
  + ' moneyGlyphs, needNameTip, removeTip,'
  + ' tooLateRemoveTip, resubmittedTip, nameStoneTip,'
  + ' submittedTip, yourBidWord, missedGavelBanner,'
  + ' waitingGlyph, yourMoveGlyph, readyGlyph, revealedGlyph,'
  + ' tabTitle, saveCopy, addCopy, submitCopy, tooLateGoTip, startCopy,'
  + ' discardCopy, warTitle, keepTheirsCopy, overwriteCopy,'
  + ' slugTooLongBanner, snymTooLongBanner, blubTooLongBanner,'
  + ' revealCopy, descVerTip, editingBy, editingByMany, someoneOn,'
  + ' simulEditsBanner, refusalCopy,'
  + ' gameRefusals, plumbingRefusals, orByTimezone, withAkas,'
  + ' previouslyAs,'
  + ' archiveCopy, archivedTip };')();
const STAMP = STR.stampCopy;

// The anym tail's timezone half, derived the same way app.js's tzcity
// does it — independently, so a regression in the transform can't
// hide by infecting both sides. jsdom shares the process's Intl, so
// this is every window's timezone too.
const TZCITY = (() => {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return tz.slice(tz.lastIndexOf('/') + 1).replace(/_/g, ' ');
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Wait (bounded) for a condition instead of sampling at a fixed delay:
// a loaded machine stretches the 5s poll past any fixed sleep's slack,
// which made fixed-sleep asserts flake ~1 run in 5. Timeout itself
// throws, so no forgotten follow-up assertion can pass vacuously.
async function until(fn, ms = 10000) {
  await sleep(0);  // flush the microtask queue first: a just-queued
                   // op has not hit the fetch bridge yet, and a
                   // synchronous first check would see a drained wire
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 >= ms) {
      throw new Error('until timed out after ' + ms + 'ms');
    }
    await sleep(25);
  }
}

async function makePage(pathAndQuery, seed) {
  const dom = new JSDOM(INDEX_HTML, {
    url: 'https://tauction.dreev.es' + pathAndQuery,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  dom.window.fetch = mockFetch;
  // jsdom still lacks <dialog>'s showModal/close; the war popup (and
  // the help/share dialogs) use them — shim onto the open attribute,
  // which is all these quals assert on
  const dlgProto = dom.window.HTMLDialogElement
    && dom.window.HTMLDialogElement.prototype;
  if (dlgProto && !dlgProto.showModal) {
    dlgProto.showModal = function () { this.open = true; };
  }
  if (dlgProto && !dlgProto.close) {
    dlgProto.close = function () { this.open = false; };
  }
  // jsdom has no matchMedia; the app (a browser program) rightly
  // assumes it — the harness fills its own gap
  dom.window.matchMedia = (q) => ({ matches: false, media: q });
  // jsdom does no layout, so offsetParent is null on EVERYTHING —
  // which would trip showTip's hidden-host guard for every host.
  // The harness declares all hosts visible; the guard's real
  // behavior (a display:none'd pencil keeps its counsel) is pinned
  // in real Chrome by the story suite.
  Object.defineProperty(dom.window.HTMLElement.prototype,
    'offsetParent', { get() { return this.ownerDocument.body; } });
  // canvas-confetti (a vendor script in the real page) can't run in
  // jsdom (no canvas): the harness records each burst's parameters
  // instead, and the ceremony quals assert the calpuz-modeled physics
  const bursts = [];
  dom.window.__confettiCalls = bursts;
  dom.window.confetti = Object.assign((opts) => { bursts.push(opts); },
    { shapeFromText: (o) => o });
  // Floating UI (a vendor script in the real page) positions the
  // singleton tooltip; jsdom has no layout, so a zero stub suffices —
  // the attribute and hidden-state are the assertable truths here
  dom.window.FloatingUIDOM = {
    computePosition: async () => ({ x: 0, y: 0 }),
    offset: () => ({}), flip: () => ({}), shift: () => ({}),
  };
  // Record every interval the app registers (callback + cadence), so
  // quals can fire the slow hidden-tab peek on demand instead of
  // waiting out its real minute-scale cadence
  const realSetInterval = dom.window.setInterval;
  dom.window.__intervals = [];
  dom.window.setInterval = (fn, ms) => {
    dom.window.__intervals.push({ fn: fn, ms: ms });
    return realSetInterval(fn, ms);
  };
  // Capture the app's console diagnostics per page — warnings
  // (transport weather) and the chronicle (log lines + table rows):
  // assertable where a qual cares, and never leaking into the suite's
  // own output when a zombie page's poll hits simulated weather
  dom.window.__warns = [];
  dom.window.console.warn = (m) => dom.window.__warns.push(String(m));
  dom.window.__logs = [];
  dom.window.console.log = (m) => dom.window.__logs.push(String(m));
  dom.window.console.table = (rows) => dom.window.__logs.push(rows);
  if (seed) seed(dom.window);  // e.g. pre-populate localStorage
  // one eval: eval-scoped consts aren't visible across separate
  // evals the way script tags share scope, so copy + code go together
  dom.window.eval(STRINGLES + '\n;\n' + APP_JS);
  await sleep(50); // let init()'s awaits settle
  return dom;
}

function type(dom, id, text) {
  const input = dom.window.document.getElementById(id);
  input.value = text;
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

// Commit whatever is typed in the auction-name field (the enter
// path: names commit only on deliberate gestures, never a timer)
function commitName(dom) {
  dom.window.document.getElementById('slug').dispatchEvent(
    new dom.window.KeyboardEvent('keydown',
      { key: 'Enter', bubbles: true, cancelable: true }));
}

// Commit whatever is typed in the + row (the enter path)
function submitName(dom) {
  dom.window.document.getElementById('roster-input').dispatchEvent(
    new dom.window.KeyboardEvent('keydown',
      { key: 'Enter', bubbles: true, cancelable: true }));
}

// Add a person via the ledger's + row
function addName(dom, snym) {
  type(dom, 'roster-input', snym);
  dom.window.document.getElementById('roster-input').dispatchEvent(
    new dom.window.KeyboardEvent('keydown',
      { key: 'Enter', bubbles: true, cancelable: true }));
}

const row = (doc, snym) =>
  doc.querySelector('#status .tile[data-snym="' + snym + '"]');

// Click a row's (tu?)/(tu) button: claim it as yourself, or release it
function claimRow(dom, snym) {
  row(dom.window.document, snym).querySelector('.tu').click();
}

// Type into your row's in-place editor (jsdom does no implicit form
// submission, so submitBid dispatches the submit event itself)
function typeBid(dom, text) {
  dom.window.document.querySelector('#tiles .rebid textarea').value = text;
}

function submitBid(dom) {
  dom.window.document.querySelector('#tiles .rebid').dispatchEvent(
    new dom.window.Event('submit', { bubbles: true, cancelable: true }));
}

// A submitted bid has settled once the editor sheds its busy state
// (set synchronously at submit, cleared after the response) AND the
// box is no longer stale. The stale check matters when a claim op was
// queued just before the xbid: the bid's own settle skips painting
// (writes still pending) and the paint arrives via the recovery
// refresh, after busy has already cleared.
const settled = (dom) => until(() => {
  const doc = dom.window.document;
  const f = doc.querySelector('#tiles .rebid');
  return f && !f.classList.contains('busy')
    && !doc.getElementById('status').classList.contains('stale')
    && drained(dom);
});

// Writes show no busy sign at all (dreev 2026-07-28, the no-spinners
// ruling), so the quals watch the wire instead of the DOM: the fetch
// bridge counts write requests in flight. (Zero here can precede the
// app's own settle only by a microtask flush, and until() polls on
// macrotasks, so a passing check always sees the settled world.)
const drained = () => writesInFlight === 0;

const myEditor = (doc) => doc.querySelector('#tiles .tile.mine .rebid textarea');

// Rename in place: every name IS a live text field; set it and submit
function renameTo(dom, snym, to) {
  const r = row(dom.window.document, snym);
  r.querySelector('.rename input').value = to;
  r.querySelector('.rename').dispatchEvent(
    new dom.window.Event('submit', { bubbles: true, cancelable: true }));
}

// Hover a row's bid cell and read the tooltip it computes on entry
// (lazily, so the "3m ago" ages are hover-fresh, not render-time relics)
function hoverBid(dom, snym) {
  const cell = row(dom.window.document, snym).querySelector('.tile-bid');
  // mouseover (matching the app's attr-refresh listener), non-bubbling:
  // the attribute is the assertable truth in jsdom
  cell.dispatchEvent(new dom.window.Event('mouseover'));
  return cell.getAttribute('data-tip');
}

// Flip a page's visibility (jsdom is permanently 'visible' on its
// own): shadow the prototype getter, then announce the change the way
// a real browser would
function setVisibility(dom, vis) {
  Object.defineProperty(dom.window.document, 'visibilityState',
    { value: vis, configurable: true });
  dom.window.document.dispatchEvent(
    new dom.window.Event('visibilitychange'));
}

const tiles = (doc, sel = '') => doc.querySelectorAll('#tiles .tile' + sel);

/* ------------------------------- quals -------------------------------- */

let passed = 0;
function ok(cond, label) {
  if (!cond) { console.error('FAIL: ' + label); process.exit(1); }
  passed++;
}

// The 2026-08-05 vocabulary purge (dreev's 4-letter schema, README =
// spec): the old names — userid/uname/devid/rig/blurb/bluid/tblug
// and the elder pid — must not survive in any runtime source,
// comments included. JS string literals are exempt (copy is dreev's
// to reword on his own schedule; TO DOs in stringles mark the
// survivors), so .js/.gs sources are scanned with quotes stripped —
// copy edits can never break the suite. index.html and style.css
// scan raw: their quoted text is ids and classes, which ARE
// vocabulary.
const stripStrings = (src) => src
  .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
  .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
  .replace(/`(?:[^`\\]|\\.)*`/g, '``');
// README = the schema spec (dreev's ruling, 2026-08-05): each tab's
// bullet list under "### Database Schema", in bullet ORDER, is that
// tab's header row. Parse both sides — the README bullets and
// Code.gs's *_HEAD arrays — and pin them equal, order included. The
// third link in the chain, code == live sheet, is Code.gs's own
// schema-drift armor (checked on every read, smoke-tested at
// deploy). So README, code, and sheet can never quietly diverge.
const README_MD =
  fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
const specTabs = {};
for (const m of README_MD.matchAll(
    /^(AUCTIONS|SEATS|DEVICES|BIDS|PULSE)\n((?:\* \w+ --.*\n?)+)/gm)) {
  specTabs[m[1].toLowerCase()] =
    [...m[2].matchAll(/^\* (\w+) --/gm)].map((x) => x[1]);
}
ok(Object.keys(specTabs).length === 5,
   'README schema section yields all five tabs, got: '
   + Object.keys(specTabs).join(', '));
for (const [tab, headName] of [['auctions', 'AUCTIONS_HEAD'],
    ['bids', 'BIDS_HEAD'], ['seats', 'SEATS_HEAD'],
    ['devices', 'DEVICES_HEAD'], ['pulse', 'PULSE_HEAD']]) {
  const head = CODE_GS
    .match(new RegExp(headName + '\\s*=\\s*\\[([^\\]]+)\\]'))[1]
    .match(/'([^']+)'/g).map((s) => s.slice(1, -1));
  ok(specTabs[tab].join(', ') === head.join(', '),
     'the ' + tab + " tab's columns match the README spec, name and"
     + ' order: README says [' + specTabs[tab].join(', ')
     + '], Code.gs says [' + head.join(', ') + ']');
}

const DEAD_VOCAB =
  /\b(userid|uname|devid|rig|rigs|blurb|bluid|tblug|pid|pids)\b/gi;
for (const [name, src] of [
    ['app.js', stripStrings(APP_JS)],
    ['stringles.js', stripStrings(STRINGLES)],
    ['Code.gs', stripStrings(CODE_GS)],
    ['index.html', INDEX_HTML],
    ['style.css', STYLE_CSS]]) {
  const ghosts = src.match(DEAD_VOCAB) || [];
  ok(ghosts.length === 0, 'no pre-rename vocabulary haunts ' + name
     + ' — found: ' + [...new Set(ghosts)].join(', '));
}

// THE CLIENT'S STORAGE FENCE (2026-08-12, dreev's migration ask; the
// sibling of gas qual 16's, which fences Code.gs). The frontend knows
// exactly two Google-Sheets facts — the gviz URL's shape and the CSV
// the pulse tab comes back as — and both are cornered in the two
// adjacent functions that own them. Everywhere else `sheet` is an
// OPAQUE HANDLE the server hands over and the client hands back, so a
// real database moves this door by rewriting one pair of functions.
// Scanned with comments stripped: prose about gviz is exactly where
// the word belongs.
const SHEETY_CLIENT = /docs\.google|gviz|spreadsheets\/d|out:csv/g;
// (the lookbehind is load-bearing: app.js holds real URLs, and a
// naive //-stripper eats "https://..." as a comment — which silently
// blinded this very check, since a leaked URL is exactly the shape
// being hunted)
const APP_NOCOMMENT = APP_JS.replace(/\/\*[\s\S]*?\*\//g, ' ')
                            .replace(/(?<!:)\/\/[^\n]*/g, ' ');
// the two owners, cut out by name: what remains must know nothing
const PULSE_DOOR =
  /function pulseUrl[\s\S]*?\n}\n[\s\S]*?function fetchPulse[\s\S]*?\n}\n/;
ok(PULSE_DOOR.test(APP_NOCOMMENT),
   'the pulse door is still one adjacent pulseUrl/fetchPulse pair —'
   + ' the shape this fence is drawn around');
const outside = APP_NOCOMMENT.replace(PULSE_DOOR, ' ');
const clientLeaks = outside.match(SHEETY_CLIENT) || [];
ok(clientLeaks.length === 0,
   'no Google-Sheets vocabulary in app.js outside pulseUrl/fetchPulse:'
   + ' state.sheet is an opaque handle everywhere else — leaked: '
   + [...new Set(clientLeaks)].join(', '));

// The z-LADDER is a registry, not folklore (dreev: "still sounds
// whack-a-moley" — the tips-behind-banner bug was a latent ordering
// no one had declared). Every z-index in style.css must appear here,
// at exactly this height; a new overlay must join the ladder
// CONSCIOUSLY or the suite fails. Heights: summoned beats ambient.
const Z_LADDER = {
  '#tip': 10,                // a summoned tip outranks everything ours
  '.fete': 5,                // the SOLD stamp moment
  '#banner': 4,              // ambient news over content
  '.gavel': 2,               // the busy sign over the veiled ledger
  '.corner': 2,              // share/help float over the first block
                             // [amended for the 2026-12-01 designer round,
                             // item T, dreev-approved: was "the slug
                             // card", which a named page's nameplate now
                             // replaces]
  '#status::before': 1,      // the busy veil, under the gavel
};                           // (the confetti canvas is fired at
                             // zIndex 5: above the page, below the
                             // summoned tips at 6)
const zFound = {};
for (const m of STYLE_CSS.matchAll(/z-index:\s*(\d+)/g)) {
  const start = STYLE_CSS.lastIndexOf('}', m.index) + 1;
  const sel = STYLE_CSS.slice(start, m.index)
    .replace(/\/\*[^]*?\*\//g, '').split('{')[0].trim()
    .replace(/\s+/g, ' ');
  zFound[sel] = parseInt(m[1], 10);
}

// The 0.6-RELIC detector (dreev's grayed xbid: a forgotten
// `.rebid input:disabled { opacity: 0.6 }` later in the file
// silently beat the intended rule). Its mechanical signature: the
// same selector assigning the same property two different values.
// The rare INTENTIONAL cases live in this registry; anything else
// is a silent battle and fails loudly.
const CSS_OVERRIDE_REGISTRY = [
  // the + row zeroes the shared row-cell gap: its 1.9rem marker slot
  // absorbs it so the @s align down the column
  '.addrow .at-wrap|gap',
  // the spark's middle ray is longer than its ::before/::after mates
  '.gavel .bang > span|width',
];
const cssBattles = [];
{
  const flatCss = STYLE_CSS.replace(/\/\*[^]*?\*\//g, '')
    .replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '')
    .replace(/@media[^{]*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g, '');
  const assign = {};  // 'selector|prop' -> value first seen
  for (const m of flatCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const rawSel of m[1].split(',')) {
      const sel = rawSel.trim().replace(/\s+/g, ' ');
      for (const d of m[2].split(';')) {
        if (!d.includes(':')) continue;
        const i = d.indexOf(':');
        const key = sel + '|' + d.slice(0, i).trim();
        const val = d.slice(i + 1).trim();
        if (key in assign && assign[key] !== val
            && !CSS_OVERRIDE_REGISTRY.includes(key)) {
          cssBattles.push(key + ': ' + assign[key] + ' VS ' + val);
        }
        assign[key] = val;
      }
    }
  }
}

// THE PALETTE FENCE (dreev 2026-07-30: make the visuals "the opposite
// of ai-generated-looking"; re-derived 2026-08-06 for the ARCADE
// retheme, dreev-ratified from the candidate screenshots). The 2026
// design literature's loudest AI tell is interface chrome in the
// Tailwind-indigo band — the statistical center of "nice modern web
// UI" — and that ban stands unchanged. What flipped is the neutral
// law: the ledger's warm cream-and-espresso identity retired, and
// arcade's identity props are game-cabinet NAVY ink and paper (hue
// ~210-221, deliberately short of the 225 indigo line) with candy
// accents. The laws stay structural, enumerated over every color
// token in BOTH :root blocks rather than spot-checked. Scope: the
// token blocks only — one-off literals elsewhere (the QR quiet
// zone's #fff, VS Code's lifted diff palette) answer to their own
// comments.
const cssTokens = (fromIdx) => {
  const open = STYLE_CSS.indexOf('{', STYLE_CSS.indexOf(':root', fromIdx));
  const body = STYLE_CSS.slice(open + 1, STYLE_CSS.indexOf('}', open))
    .replace(/\/\*[^]*?\*\//g, '');
  const toks = {};
  for (const m of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) toks[m[1]] = m[2];
  return toks;
};
const PALETTE = {
  light: cssTokens(0),
  dark: cssTokens(STYLE_CSS.indexOf('@media (prefers-color-scheme: dark)')),
};
// every color literal in a token's value (hex or rgb/rgba), as [r,g,b]
const tokenColors = (val) => {
  const out = [];
  for (const h of val.match(/#[0-9a-fA-F]+/g) || []) {
    const x = h.length < 6 ? h.slice(1).split('').map((c) => c + c)
                           : h.slice(1).match(/../g);
    out.push(x.slice(0, 3).map((c) => parseInt(c, 16)));
  }
  for (const f of val.match(/rgba?\([^)]*\)/g) || []) {
    out.push(f.match(/[\d.]+/g).slice(0, 3).map(Number));
  }
  return out;
};
const hueSat = ([r, g, b]) => {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  const l = (mx + mn) / 510;
  const s = d === 0 ? 0 : d / (255 * (1 - Math.abs(2 * l - 1)));
  const h = d === 0 ? 0
    : mx === r ? 60 * (((g - b) / d + 6) % 6)
    : mx === g ? 60 * ((b - r) / d + 2)
    :            60 * ((r - g) / d + 4);
  return { h, s };
};
// WCAG relative luminance and contrast ratio, the spec's own math
const srgbLin = (c) => {
  c /= 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const relLum = ([r, g, b]) =>
  0.2126 * srgbLin(r) + 0.7152 * srgbLin(g) + 0.0722 * srgbLin(b);
const contrast = (a, b) => {
  const [hi, lo] = [relLum(a), relLum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
// the tokens whose job is to be colorLESS chrome; the identity colors
// (accent, star, wood, ok, err, glow, shimmer, closed) carry hue on
// purpose [amended for the 2026-12-01 designer round, items P and K,
// dreev-approved: closed joined — the closed page's own paper,
// parchment in light and amber in dark, hued after the star]
const NEUTRAL_TOKENS = ['bg', 'card', 'fg', 'muted', 'border', 'grid', 'pop'];
// OKLab, Björn Ottosson's perceptual space
// (bottosson.github.io/posts/oklab): the surface and weather laws
// below (the 2026-12-01 designer round) measure DISTANCE in it, where
// the WCAG ratio above sees luminance alone. A token with alpha is
// judged as PAINTED — composited over the paper it lands on, in gamma
// sRGB, the way the browser blends it.
const oklab = (rgb) => {
  const [r, g, b] = rgb.map(srgbLin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
          1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
          0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
};
const deltaE = (x, y) => {
  const [p, q] = [oklab(x), oklab(y)];
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
};
// a token as painted on a paper: its color at its own alpha (rgba's
// fourth number; opaque otherwise), composited over the paper
const paintedOn = (val, paper) => {
  const f = (val.match(/rgba?\(([^)]*)\)/) || [])[1];
  const a = f && f.split(',').length === 4 ? Number(f.split(',')[3]) : 1;
  return tokenColors(val)[0].map((c, i) => a * c + (1 - a) * paper[i]);
};
// what one stylesheet color expression paints in a theme: a token, or
// an srgb color-mix of two — the only shapes style.css speaks for the
// paints judged below. Anything else THROWS: a paint this can't read
// is never judged as something it isn't. [amended for the 2026-12-01
// review, dreev-approved round: a token reads only when its value is
// ONE opaque color (#rgb, #rrggbb, or a three-part rgb()). Its alpha
// used to drop silently: tokenColors keeps three channels, so a
// translucent token (dark --err-bg, Primer's 10%-alpha #f851491a)
// would have been judged as its solid color. It paints differently on
// every paper and this reads no paper (paintedOn is the compositor),
// so it throws now; no caller needs compositing]
const paintOf = (theme, expr) => {
  const tok = expr.match(/^var\(--([\w-]+)\)$/);
  if (tok) {
    if (!(tok[1] in PALETTE[theme])) {
      throw new Error('the ' + theme + ' theme has no --' + tok[1]);
    }
    const val = PALETTE[theme][tok[1]];
    if (!/^\s*(?:#[0-9a-f]{3}|#[0-9a-f]{6}|rgb\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*\))\s*$/i
        .test(val)) {
      throw new Error('paintOf reads a token only as one opaque color,'
        + ' but the ' + theme + ' --' + tok[1] + ' is ' + val);
    }
    return tokenColors(val)[0];
  }
  const mix = expr.match(
    /^color-mix\(in srgb, (var\(--[\w-]+\)) ([\d.]+)%, (var\(--[\w-]+\))\)$/);
  if (!mix) throw new Error('paintOf cannot read: ' + expr);
  const [a, b, p] =
    [paintOf(theme, mix[1]), paintOf(theme, mix[3]), Number(mix[2]) / 100];
  return a.map((c, i) => p * c + (1 - p) * b[i]);
};
// every value prop is declared with, across the rules whose selector
// is exactly sel (comments stripped; media-nested rules included)
const declsOf = (sel, prop) => {
  const out = [];
  const flat = STYLE_CSS.replace(/\/\*[^]*?\*\//g, '');
  for (const m of flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1].trim().replace(/\s+/g, ' ') !== sel) continue;
    for (const d of m[2].split(';')) {
      const i = d.indexOf(':');
      if (i > 0 && d.slice(0, i).trim() === prop) {
        out.push(d.slice(i + 1).trim());
      }
    }
  }
  return out;
};
// the grounds a card stands on, per theme: the open page and the
// closed weather, the latter exactly as body.revealed paints it
const closedPaint = declsOf('body.revealed', 'background-color');
const groundsOf = (theme) => ({
  page: tokenColors(PALETTE[theme].bg)[0],
  closed: paintOf(theme, closedPaint[0]),
});

(async () => {
  let timeoutFailed = false;
  try { await until(() => false, 10); }
  catch (e) { timeoutFailed = true; }
  ok(timeoutFailed,
     'until fails loudly on timeout instead of letting a stale'
     + ' scenario pass vacuously');

  /* --- the palette fence: three laws over every :root color token ------- */
  ok(Object.keys(PALETTE.dark).sort().join() ===
       Object.keys(PALETTE.light).sort().join(),
     'dark mode redefines exactly the light token set — a token added'
     + ' to one theme only would silently wear the wrong theme half'
     + ' the day');
  {
    const offenders = [];
    for (const [theme, toks] of Object.entries(PALETTE)) {
      for (const [name, val] of Object.entries(toks)) {
        for (const c of tokenColors(val)) {
          const { h, s } = hueSat(c);
          if (s > 0.2 && h >= 225 && h <= 300) {
            offenders.push(theme + ' --' + name);
          }
        }
      }
    }
    ok(offenders.length === 0,
       'no palette token sits in the AI-indigo band (hue 225-300 at'
       + ' sat > 0.2), the Tailwind-default tell: ' + offenders.join(', '));
    const offNavy = [];
    for (const [theme, toks] of Object.entries(PALETTE)) {
      for (const name of NEUTRAL_TOKENS) {
        for (const c of tokenColors(toks[name])) {
          if (c[2] < c[0]) offNavy.push(theme + ' --' + name);
        }
      }
    }
    ok(offNavy.length === 0,
       'neutral chrome is navy: every neutral token keeps blue >= red'
       + ' (the arcade cabinet, not warm gray — and the indigo ban'
       + ' above keeps navy from sliding violet): ' + offNavy.join(', '));
    // ink stays legible on both papers in both themes: body ink at
    // AAA 7:1, muted (it labels at small-bold sizes) at AA 4.5:1
    const dim = [];
    for (const [theme, toks] of Object.entries(PALETTE)) {
      for (const paper of ['bg', 'card']) {
        const on = (name) => contrast(
          tokenColors(toks[name])[0], tokenColors(toks[paper])[0]);
        if (on('fg') < 7) dim.push(theme + ' --fg/--' + paper);
        if (on('muted') < 4.5) dim.push(theme + ' --muted/--' + paper);
      }
    }
    ok(dim.length === 0,
       'ink contrast holds on both papers, both themes (fg >= 7:1,'
       + ' muted >= 4.5:1): ' + dim.join(', '));
  }
  {
    const inkOn = (theme) => contrast(
      tokenColors(PALETTE[theme]['accent-ink'] || '')[0] || [0, 0, 0],
      tokenColors(PALETTE[theme].accent)[0]);
    ok(PALETTE.light['accent-ink'] && PALETTE.dark['accent-ink']
       && inkOn('light') >= 4.5 && inkOn('dark') >= 4.5,
       '--accent-ink reads on --accent at WCAG AA 4.5:1 in both themes'
       + ' (the old dark theme inked #fff on periwinkle at 2.5:1)');
    // accent fills must take their ink from the pair above, never a
    // hardcoded literal that one theme will contradict
    const unpaired = [];
    for (const m of STYLE_CSS.replace(/\/\*[^]*?\*\//g, '')
        .matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/background(?:-color)?:\s*var\(--accent\)/.test(m[2])) continue;
      const c = m[2].match(/(?:^|;)\s*color:\s*([^;]+)/);
      if (c && c[1].trim() !== 'var(--accent-ink)') {
        unpaired.push(m[1].trim().replace(/\s+/g, ' '));
      }
    }
    ok(unpaired.length === 0,
       'every accent-filled rule inks with var(--accent-ink): '
       + unpaired.join(', '));
  }

  ok(cssBattles.length === 0,
     'no unregistered same-selector CSS battles (the 0.6-relic'
     + ' class): ' + cssBattles.join('; '));
  ok(JSON.stringify(zFound) === JSON.stringify(Z_LADDER)
     || (Object.keys(zFound).length === Object.keys(Z_LADDER).length
         && Object.keys(zFound).every((k) => zFound[k] === Z_LADDER[k])),
     'every z-index in style.css sits declared on the ladder: '
       + JSON.stringify(zFound));

  /* --- the palette fence, part two: surfaces, weather, small inks ---
     Replicata (the 2026-12-01 designer round, item P, dreev-approved):
     open any page, either theme. Expectata: the cards stand off their
     ground as SURFACES, not just as 3px outlines. Resultata pre-fix:
     #fff cards on #eaf4ff (and #16233c on #0e1a2e) sat OKLab ΔE .041
     apart (the round's critique counted 94% of the viewport near-
     white), the outlines doing all the figure-ground work. Judged on
     every ground a card stands on: the open page and the closed
     weather. (The first pin is the SPOT fence the rest lean on: one
     rule paints the weather.) */
  ok(closedPaint.length === 1,
     'body.revealed paints the closed weather in exactly one place: '
     + JSON.stringify(closedPaint));
  {
    const flat = [];
    for (const theme of Object.keys(PALETTE)) {
      const card = tokenColors(PALETTE[theme].card)[0];
      for (const [name, ground] of Object.entries(groundsOf(theme))) {
        const d = deltaE(ground, card);
        if (d < 0.08) flat.push(theme + ' ' + name + ' ' + d.toFixed(3));
      }
    }
    ok(flat.length === 0,
       'the cards stand off every ground they sit on, both themes'
       + ' (OKLab ΔE >= .08 from --card): ' + flat.join(', '));
  }
  /* Replicata (item P): the same pages. Expectata: the dot grid stays
     TEXTURE, at most half as far from its ground as the cards are —
     quieter than the structure it sits behind. Resultata pre-fix: the
     cyan dots sat ΔE .051 from the page, louder than the cards' own
     .041 step: the texture outranked the structure. */
  {
    const loud = [];
    for (const theme of Object.keys(PALETTE)) {
      const card = tokenColors(PALETTE[theme].card)[0];
      for (const [name, ground] of Object.entries(groundsOf(theme))) {
        const dot = deltaE(paintedOn(PALETTE[theme].grid, ground), ground);
        const step = deltaE(ground, card);
        if (dot > step / 2) {
          loud.push(theme + ' ' + name + ' dots ' + dot.toFixed(3)
            + ' vs step ' + step.toFixed(3));
        }
      }
    }
    ok(loud.length === 0,
       'the dot grid whispers under the structure: its dots sit at'
       + ' most half as far from their ground as the cards do (OKLab):'
       + ' ' + loud.join(', '));
  }
  /* Replicata (item K, dreev-approved): close an auction in dark mode,
     then read the footer on the weather. Expectata: the ink laws the
     open papers keep (fg >= 7:1, muted >= 4.5:1) hold on the closed
     page too, both themes. Resultata pre-fix: the dark weather,
     color-mix(--bg 72%, --star), came out olive #51492f and muted
     read 3.60:1 on it — the fence judged only --bg and --card. */
  {
    const dim = [];
    for (const theme of Object.keys(PALETTE)) {
      const closed = groundsOf(theme).closed;
      const on = (name) =>
        contrast(tokenColors(PALETTE[theme][name])[0], closed);
      if (on('fg') < 7) dim.push(theme + ' --fg ' + on('fg').toFixed(2));
      if (on('muted') < 4.5) {
        dim.push(theme + ' --muted ' + on('muted').toFixed(2));
      }
    }
    ok(dim.length === 0,
       'ink contrast holds on the closed weather too, both themes'
       + ' (fg >= 7:1, muted >= 4.5:1): ' + dim.join(', '));
  }
  /* Replicata (item K's guard — a fence, green on both sides of the
     round): close an auction, either theme. Expectata: the closed
     weather stays DECISIVE (dreev 2026-08-10: "closed vs open was too
     subtle") — never nearer the open page than the light parchment
     he ratified that day, OKLab ΔE .088. Resultata (what it guards
     against): a near-miss palette, e.g. the deeper --bg landing under
     the old color-mix weather (ΔE .086, khaki), which the story
     suite's open-vs-closed pins, comparing strings, sail past. */
  {
    const subtle = [];
    for (const theme of Object.keys(PALETTE)) {
      const { page, closed } = groundsOf(theme);
      if (deltaE(page, closed) < 0.088) {
        subtle.push(theme + ' ' + deltaE(page, closed).toFixed(3));
      }
    }
    ok(subtle.length === 0,
       'the closed weather stays decisive in both themes (OKLab ΔE'
       + ' >= .088 from the open page, the 08-10 parchment): '
       + subtle.join(', '));
  }
  /* Replicata (item K): open any auction in dark mode and look under a
     card, a corner chip, or your own bid field. Expectata: the
     arcade's hard drop reads as an EDGE on every paper it lands on
     (the story suite's visible-edge law already measures it as one).
     Resultata pre-fix: dark --pop, 55% black, composited to #060c15
     on the page — ΔE .070, the signature shadow sunk into the
     ground. */
  {
    const sunk = [];
    for (const theme of Object.keys(PALETTE)) {
      const papers = { ...groundsOf(theme),
                       card: tokenColors(PALETTE[theme].card)[0] };
      for (const [name, paper] of Object.entries(papers)) {
        const d = deltaE(paintedOn(PALETTE[theme].pop, paper), paper);
        if (d < 0.08) sunk.push(theme + ' on ' + name + ' ' + d.toFixed(3));
      }
    }
    ok(sunk.length === 0,
       'the hard --pop shadow reads on every paper it lands on, both'
       + ' themes (OKLab ΔE >= .08 from that paper): ' + sunk.join(', '));
  }
  /* Replicata (item S, dreev-approved): claim a seat and look at your
     lit star on its card. Expectata: the rim — the star's whole
     silhouette, since the gold fill reads 1.75:1 on white — meets
     WCAG 1.4.11's 3:1 non-text floor on --card in both themes (its
     own comment's aim: "gold dark enough to hold the silhouette on
     white cards"). Resultata pre-fix: #c98a00 read 2.95:1 on white. */
  {
    const faint = Object.keys(PALETTE).filter((theme) => contrast(
      tokenColors(PALETTE[theme]['star-rim'])[0],
      tokenColors(PALETTE[theme].card)[0]) < 3);
    ok(faint.length === 0,
       "the lit star's rim holds its silhouette at 3:1 on --card, both"
       + ' themes (WCAG 1.4.11): ' + faint.join(', '));
  }
  /* Replicata (the 2026-12-01 review): in dark mode, collide a blub
     save with a rival's and read the war dialog's mine-wins button
     (.warbtn.mine), the smallest error ink on card paper (the ×'s
     hover red is the same token on the ledger card). Expectata:
     --err-fg reads WCAG AA 4.5:1 on --card in both themes. Resultata
     pre-fix: the round lifted the dark card from #16233c (4.68:1) to
     #18273c, where Primer's verbatim #f85149 read 4.49:1, and no
     palette law judged the error ink. */
  {
    const faint = [];
    for (const theme of Object.keys(PALETTE)) {
      const c = contrast(paintOf(theme, 'var(--err-fg)'),
                         paintOf(theme, 'var(--card)'));
      if (c < 4.5) faint.push(theme + ' ' + c.toFixed(2));
    }
    ok(faint.length === 0,
       'the error ink keeps AA on card paper, both themes (--err-fg on'
       + " --card >= 4.5:1: the war dialog's .warbtn.mine and every"
       + ' error ink on a card): ' + faint.join(', '));
  }
  /* Replicata (item S): hover a pill — SUBMIT AS, SAVE, ADD
     PARTICIPANT, or DISCARD. Expectata: its label keeps AA on the
     hover paper, both themes. Resultata pre-fix: accent on
     --accent-soft read 4.15:1 in light. The pair is READ from the
     rules, so a re-inked pill or a new hover paper is judged without
     touching this qual. [amended for the 2026-12-01 review,
     dreev-approved round: the label said "every .go pill"; the true
     scope is the .go pills whose hover changes their PAPER, read from
     three exact selectors (.go:hover:not(:disabled)'s background, .go's
     and .go.discard's color), so "re-inked" means re-inked there. Each
     source must now yield a declaration on its own: one moved to
     another selector reads as none, which the old check on the
     concatenation let hide behind the other source. Not judged here:
     START (.field .go), the armed REVEAL! and .copy, which hover by
     brightness() filter, not by paper, and the war dialog's .warbtn
     pills, which hover onto a paper but are no .go] */
  {
    const sources = {
      '.go:hover:not(:disabled) background':
        declsOf('.go:hover:not(:disabled)', 'background'),
      '.go color': declsOf('.go', 'color'),
      '.go.discard color': declsOf('.go.discard', 'color'),
    };
    const unread = Object.keys(sources).filter((k) => !sources[k].length);
    const papers = sources['.go:hover:not(:disabled) background'];
    const inks = sources['.go color'].concat(sources['.go.discard color']);
    const faint = [];
    for (const theme of Object.keys(PALETTE)) {
      for (const p of papers) {
        for (const i of inks) {
          const c = contrast(paintOf(theme, i), paintOf(theme, p));
          if (c < 4.5) {
            faint.push(theme + ' ' + i + ' on ' + p + ' ' + c.toFixed(2));
          }
        }
      }
    }
    ok(unread.length === 0 && faint.length === 0,
       'every .go pill whose hover changes its paper keeps its label AA'
       + ' on that paper, both themes (WCAG 4.5:1), every source read'
       + ' on its own; unread: [' + unread.join(', ') + '], faint: ['
       + faint.join(', ') + ']');
  }
  /* Replicata (the 2026-12-02 decisions, item 2: 03-hover-b,
     dreev-approved): in dark mode, collide a blub save with a rival's
     and hover the war dialog's "Overwrite with mine" (.warbtn.mine).
     Expectata: its label keeps WCAG AA 4.5:1 on its hover paper in
     both themes, and so does every war pill (Keep theirs too): the
     pills the qual above scopes out. Resultata pre-fix: hovered, the
     button kept its own red ink (--err-fg) over .warbtn:hover's shared
     mint paper (--accent-soft), 3.47:1 in dark. Neither ink nor paper
     is named here: the CASCADE picks them, among every rule whose
     selector matches the real pill (index.html's markup, :hover
     granted) and sets its color or background, the most specific
     winning and the later on a tie. Specificity is counted only for
     compound class and pseudo-class selectors (each part counts one),
     and only unconditional rules are ranked, so a painting rule of any
     other shape, or one inside an @media block, fails loudly as
     unmodeled instead of being ranked by a model that is wrong for
     it. */
  {
    const warDoc = new JSDOM(INDEX_HTML).window.document;
    const flat = STYLE_CSS.replace(/\/\*[^]*?\*\//g, '')
      .replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
    const media = [...flat.matchAll(
      /@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g)]
      .map((m) => [m.index, m.index + m[0].length]);
    const pills = [...warDoc.querySelectorAll('.war-btns button')];
    const faint = [];
    const unmodeled = [];
    for (const pill of pills) {
      const won = {};  // 'ink' | 'paper' -> the cascade's { spec, val }
      for (const m of flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const paints = [];
        for (const d of m[2].split(';')) {
          const i = d.indexOf(':');
          if (i < 0) continue;
          const prop = d.slice(0, i).trim();
          const role = prop === 'color' ? 'ink'
            : /^background(-color)?$/.test(prop) ? 'paper' : null;
          if (role) paints.push([role, d.slice(i + 1).trim()]);
        }
        for (const raw of paints.length ? m[1].split(',') : []) {
          const sel = raw.trim().replace(/\s+/g, ' ');
          if (sel.includes('::')
              || !pill.matches(sel.replace(/:hover/g, ''))) continue;
          if (!/^(?:\.[\w-]+|:[\w-]+)+$/.test(sel)
              || media.some(([a, b]) => m.index > a && m.index < b)) {
            unmodeled.push(sel);
            continue;
          }
          const spec = sel.match(/[.:]/g).length;
          for (const [role, val] of paints) {
            if (!won[role] || spec >= won[role].spec) {
              won[role] = { spec, val };
            }
          }
        }
      }
      const ink = won.ink && won.ink.val;
      const paper = won.paper && won.paper.val;
      for (const theme of Object.keys(PALETTE)) {
        const c = ink && paper
          ? contrast(paintOf(theme, ink), paintOf(theme, paper)) : 0;
        if (c < 4.5) {
          faint.push(theme + ' .' + [...pill.classList].join('.') + ' '
            + ink + ' on ' + paper + ' ' + c.toFixed(2));
        }
      }
    }
    ok(pills.some((p) => p.classList.contains('mine'))
       && unmodeled.length === 0 && faint.length === 0,
       'every war pill keeps its label AA on its hover paper, both'
       + ' themes (WCAG 4.5:1), as the cascade resolves it hovered;'
       + ' judged: [' + pills.map((p) => '.' + [...p.classList].join('.'))
         .join(', ') + '], faint: [' + faint.join(', ') + '], unmodeled: ['
       + unmodeled.join(', ') + ']');
  }
  /* Replicata (item B, dreev-approved): look at a sealed auction
     where bob hasn't bid, mid-breath. Expectata: an awaited name
     breathes in INK — every stop of breathe-ink a NEUTRAL token —
     because hue is status on this page: the emerald says GO and
     bid-in. Resultata pre-fix: the breath peaked at --accent, OKLab
     .031 from --ok-fg's bid-in green (light; .072 in dark), so every
     waiting row read "done" at the top of its breath. */
  {
    const kf = STYLE_CSS.replace(/\/\*[^]*?\*\//g, '').match(
      /@keyframes breathe-ink\s*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/);
    const stops = kf
      ? [...kf[1].matchAll(/[{;]\s*color:\s*([^;}]+)/g)]
          .map((m) => m[1].trim())
      : [];
    const hued = stops.filter((v) =>
      !NEUTRAL_TOKENS.some((n) => v === 'var(--' + n + ')'));
    ok(stops.length >= 2 && hued.length === 0,
       'awaiting names breathe in neutral ink, never a status hue:'
       + ' breathe-ink stops ' + JSON.stringify(stops));
  }
  /* Replicata (the 2026-12-02 decisions, item 3: 04-motion-a,
     dreev-approved): open a sealed auction where bob hasn't bid, in
     light mode, and watch his empty slot. Expectata: it breathes in
     its dashed BORDER only; its fill stays the page-colored well the
     slot rule paints. Resultata pre-fix: every stop of @keyframes
     breathe set a background-color too, swinging the fill from --bg
     to --accent-soft and back (1.27:1, the peak within 1.06:1 of the
     white card), so every waiting slot blinked near-white, in sync.
     Read from the keyframes, naming no color: every stop moves a
     border property and none paints a background. */
  {
    const kf = STYLE_CSS.replace(/\/\*[^]*?\*\//g, '').match(
      /@keyframes breathe\s*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/);
    const stops = kf
      ? [...kf[1].matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
          at: m[1].trim(),
          props: m[2].split(';').filter((d) => d.includes(':'))
            .map((d) => d.slice(0, d.indexOf(':')).trim()),
        }))
      : [];
    ok(stops.length >= 2
       && stops.every((s) => s.props.some((p) => p.startsWith('border'))
         && !s.props.some((p) => p.startsWith('background'))),
       'the waiting slot breathes in its dashed border only: every stop'
       + ' of @keyframes breathe moves a border and none paints a'
       + ' background; stops ' + JSON.stringify(stops));
  }
  /* --- installable: a real manifest, with the gavel as the icon ------- */
  const MANIFEST = JSON.parse(
      fs.readFileSync(path.join(REPO, 'manifest.json'), 'utf8'));
  ok(MANIFEST.name === 'tauction' && MANIFEST.start_url === '/'
     && MANIFEST.display === 'standalone'
     && MANIFEST.icons.length >= 1  // the 192/512/maskable trio died
     // with the handle-down art (dreev 2026-07-28, "just kill the
     // one where the handle points down"); gavelcoins.png stands
     // alone until maskable/size variants exist
     && MANIFEST.icons.every((i) =>
          fs.existsSync(path.join(REPO, i.src.replace(/^\//, '')))),
     'manifest.json: a standalone app whose every icon file exists'
     + " (dreev's Android install was manifest-less Chrome fallback)");
  /* Replicata (item P's guard — a SPOT fence, green on both sides of
     the round, which deepened the light --bg): install the app, then
     move the palette. Expectata: the installed app's splash and title
     bar wear the page's own paper; the manifest cannot read a CSS
     token, so this pins the one copy it must keep. Resultata (what it
     guards against): a manifest left behind when the palette moves
     flashes the old paper at every launch. */
  ok(['background_color', 'theme_color'].every((k) =>
       String(tokenColors(String(MANIFEST[k]))[0])
         === String(tokenColors(PALETTE.light.bg)[0])),
     'manifest.json background_color and theme_color are the light'
     + ' --bg, wherever the palette moves it: '
     + MANIFEST.background_color + ' / ' + MANIFEST.theme_color
     + ' vs ' + PALETTE.light.bg);
  ok(INDEX_HTML.includes('rel="manifest"'),
     'index.html links the manifest');
  /* --- link previews, the static tier (dreev chose (a): crawlers
     don't run JS, so per-auction anyms/counts are unreachable from
     static Pages — same card for every link) --------------------- */
  const og = (p) => (INDEX_HTML.match(
    new RegExp('property="og:' + p + '" content="([^"]*)"')) || [])[1];
  ok(og('title') === 'tauction'
     && og('image') === 'https://tauction.dreev.es/icons/gavelcoins.png'
     && og('url') === 'https://tauction.dreev.es/',
     'open graph card: title, ABSOLUTE gavel image (crawlers resolve'
     + ' nothing), canonical url');
  ok(og('description') && og('description').length > 20
     && INDEX_HTML.replace(/\s+/g, ' ')
          .split(og('description').replace(/\s+/g, ' ')).length >= 3,
     "the preview description is dreev's own words from the help copy"
     + ' (both places, compared wrapping-insensitively: he rewraps'
     + ' prose at will)');
  ok(/name="twitter:card" content="summary"/.test(INDEX_HTML),
     'twitter falls back to the summary card');
  ok(/rel="icon" type="image\/png" href="\/icons\/favicon\.png"/
       .test(INDEX_HTML)
     && fs.existsSync(path.join(REPO, 'icons', 'favicon.png'))
     && fs.existsSync(path.join(REPO, 'icons', 'gavelbox-512.png')),
     "the favicon is dreev's boxed-gavel art (2026-07-18, retiring"
     + ' the inline-SVG gavel), favicon and full-size source both'
     + ' on disk');

  /* --- an uncached hidden boot defers its owner read -------------------
     Replicata: open a named auction in a background tab with no local
     snapshot, then bring it forward. Expectata (dreev 2026-08-11): hidden
     time spends no state API call; visibility starts exactly one call and
     renders the auction. The rejected eager variant spent that call while
     the page content was hidden. */
  gas.handle({ action: 'add', slug: 'deferboot', snym: 'ann',
    usid: 'usid-deferboot-ann' });
  const hiddenBootCalls = () => apiCalls.filter((c) =>
    c.action === 'state' && c.slug === 'deferboot').length;
  const hiddenBootBefore = hiddenBootCalls();
  const dHiddenBoot = await makePage('/deferboot?api=' + API_URL, (w) => {
    Object.defineProperty(w.document, 'visibilityState',
      { value: 'hidden', configurable: true });
  });
  const hiddenBootDoc = dHiddenBoot.window.document;
  ok(hiddenBootCalls() === hiddenBootBefore
     && row(hiddenBootDoc, 'ann') === null,
     'an uncached hidden boot spends no state API call and renders no'
       + ' unobserved snapshot');
  /* Replicata (item V, the 2026-12-01 designer round, dreev-approved):
     the same named page, held before its first state read (the grayed
     REVEAL!'s tip now also prints under it as a caption). Expectata:
     a NAMED arrival never captions the unnamed page's name-first
     words — the page has a name — so held before its first render,
     the grayed REVEAL!'s data-tip (the caption's source) and its
     aria-label each differ from needNameTip. That inequality is all
     this reads: whatever else the button wears there, or whether it
     wears nothing, is not judged. Resultata pre-fix: wireUp's resting
     stamp, the UNNAMED page's truth, stood on the named page for the
     whole arrival read — nothing erased it until a render.
     [amended for the 2026-12-01 review, dreev-approved round: the
     Expectata promised the button "wears no tip at all there", which
     the assertion never checked; it now states exactly what is
     checked, the assertion untouched] */
  {
    const rv = hiddenBootDoc.getElementById('reveal');
    ok(rv.getAttribute('data-tip') !== STR.needNameTip
       && rv.getAttribute('aria-label') !== STR.needNameTip,
       'a named arrival never wears the name-first tip: held before its'
       + ' first render, the grayed REVEAL! carries it neither as its'
       + ' tip (the caption) nor as its accessible name');
  }
  setVisibility(dHiddenBoot, 'visible');
  await until(() => row(hiddenBootDoc, 'ann') !== null);
  ok(hiddenBootCalls() === hiddenBootBefore + 1,
     'first visibility spends exactly one state API call and renders the auction');
  dHiddenBoot.window.close();

  /* Replicata: ann and bob have both bid, then carol is added while
     that write is still optimistic. Expectata: carol immediately
     blocks reveal and the tip names her. Resultata pre-fix: reveal
     stayed ready because its computation read the old server roster. */
  gas.handle({ action: 'add', slug: 'localready',
    snym: 'ann', usid: 'usid-localready-ann' });
  gas.handle({ action: 'add', slug: 'localready',
    snym: 'bob', usid: 'usid-localready-bob' });
  gas.handle({ action: 'bid', slug: 'localready',
    snym: 'ann', usid: 'usid-localready-ann',
    xbid: 'ann bid', dvid: 'ann-device', anym: 'Ann anym' });
  gas.handle({ action: 'bid', slug: 'localready',
    snym: 'bob', usid: 'usid-localready-bob',
    xbid: 'bob bid', dvid: 'bob-device', anym: 'Bob anym' });
  const dLocalReady = await makePage('/localready?api=' + API_URL);
  const localSeal = dLocalReady.window.document.getElementById('reveal');
  ok(!localSeal.disabled,
     'the two complete server seats begin reveal-ready (armed ='
     + ' :not(:disabled), the one derivation CSS owns)');
  mockDelay = 300;
  addName(dLocalReady, 'carol');
  ok(localSeal.disabled
     && localSeal.getAttribute('data-tip')
          === STR.waitingTip('carol' + STR.youTag),
     'an optimistic local seat immediately blocks reveal and its tip'
     + ' names the locally missing bidder');
  await settled(dLocalReady);
  mockDelay = 0;

  /* Replicata (Sol's audit #7): submit "  same bid  ". The server
     stores the trimmed words. Expectata: the editor settles CLEAN —
     normalized to what was actually sent — so no phantom dirtiness,
     no armed SUBMIT whose press does nothing, no immortal draft.
     Resultata pre-fix: the padded value stayed visibly dirty
     forever. */
  gas.handle({ action: 'add', slug: 'padbid',
    snym: 'ann', usid: 'usid-padbid-ann' });
  const dPad = await makePage('/padbid?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-usids', '{"padbid":"usid-padbid-ann"}');
  });
  typeBid(dPad, '  same bid  ');
  myEditor(dPad.window.document).dispatchEvent(
    new dPad.window.Event('input', { bubbles: true }));
  submitBid(dPad);
  await settled(dPad);
  ok(myEditor(dPad.window.document).value === 'same bid'
     && !myEditor(dPad.window.document).closest('.rebid')
          .classList.contains('hot')
     && !('bid' in JSON.parse(dPad.window.localStorage
          .getItem('tauction-drafts:padbid') || '{}')),
     'a padded bid settles clean: the editor normalizes to the words'
     + ' actually sent, SUBMIT retires, the draft store empties');

  /* Replicata (dreev 2026-07-28, README #2: "an unsubmitted bid
     gets completely lost if you claim another participant as you"):
     claim alice, type an unsubmitted bid, then claim bob — the usual
     reason being "typed into the wrong row". Expectata: the words
     FOLLOW YOU — the draft is the browser's, not the seat's — into
     bob's editor; Escape discards them there; and a SUBMIT carried
     this way commits as BOB. Resultata pre-fix: the draft sat parked
     invisibly under alice's usid. */
  gas.handle({ action: 'add', slug: 'follow',
    snym: 'alice', usid: 'usid-follow-alice' });
  gas.handle({ action: 'add', slug: 'follow',
    snym: 'bob', usid: 'usid-follow-bob' });
  const dFollow = await makePage('/follow?api=' + API_URL);
  claimRow(dFollow, 'alice');
  await until(() => myEditor(dFollow.window.document) !== null
    && drained());
  const followEd1 = myEditor(dFollow.window.document);
  followEd1.value = 'wrong row words';
  followEd1.dispatchEvent(new dFollow.window.Event('input',
    { bubbles: true }));
  claimRow(dFollow, 'bob');
  await until(() => row(dFollow.window.document, 'bob')
    .classList.contains('mine') && drained());
  ok(myEditor(dFollow.window.document).value === 'wrong row words'
     && JSON.parse(dFollow.window.localStorage
          .getItem('tauction-drafts:follow')).bid === 'wrong row words',
     "the unsubmitted words follow you to bob's editor: the draft is"
     + ' yours, not the seat\'s');
  const followEd2 = myEditor(dFollow.window.document);
  followEd2.focus();
  followEd2.dispatchEvent(new dFollow.window.KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(50);
  ok(followEd2.value === ''
     && !('bid' in JSON.parse(dFollow.window.localStorage
          .getItem('tauction-drafts:follow') || '{}')),
     'Escape at the new seat discards the carried words and prunes'
     + ' the slot');
  followEd2.value = 'final words';
  followEd2.dispatchEvent(new dFollow.window.Event('input',
    { bubbles: true }));
  submitBid(dFollow);
  await settled(dFollow);
  ok(gas.handle({ action: 'state', slug: 'follow' }).bidders
       .some((b) => b.usid === 'usid-follow-bob')
     && !gas.handle({ action: 'state', slug: 'follow' }).bidders
       .some((b) => b.usid === 'usid-follow-alice')
     && !('bid' in JSON.parse(dFollow.window.localStorage
          .getItem('tauction-drafts:follow') || '{}')),
     'SUBMIT commits as BOB, alice untouched, the draft slot pruned');

  /* ...a bid-bearing seat can no longer HOST a carried draft: the
     bond (dreev 2026-08-14) deadened its star, so the words stay
     where you are. (Pre-bond this scene pinned the carried draft
     riding into a taken-over bid-bearing seat above an empty
     baseline — that gesture is unreachable now: only bea's own
     device may stand on her seat.) */
  gas.handle({ action: 'add', slug: 'followbid',
    snym: 'ann', usid: 'usid-followbid-ann' });
  gas.handle({ action: 'add', slug: 'followbid',
    snym: 'bea', usid: 'usid-followbid-bea' });
  gas.handle({ action: 'bid', slug: 'followbid',
    usid: 'usid-followbid-bea', snym: 'bea', xbid: 'beas standing bid',
    dvid: 'bea-anym', anym: 'bea anym' });
  const dFB = await makePage('/followbid?api=' + API_URL);
  claimRow(dFB, 'ann');
  await until(() => myEditor(dFB.window.document) !== null && drained());
  myEditor(dFB.window.document).value = 'carried words';
  myEditor(dFB.window.document).dispatchEvent(
    new dFB.window.Event('input', { bubbles: true }));
  claimRow(dFB, 'bea');  // the dead star swallows the tap
  await sleep(100);
  ok(row(dFB.window.document, 'bea').querySelector('.tu').disabled
     && row(dFB.window.document, 'ann').classList.contains('mine')
     && myEditor(dFB.window.document).value === 'carried words',
     "a bound seat can't host a carried draft: the dead star"
     + ' swallows the tap and the words stay put on ann');

  /* ...a LEGACY per-usid slot (the pre-2026-07-28 shape) is inert:
     never restored, never crashing, per the retired-slot precedent */
  gas.handle({ action: 'add', slug: 'legacyslot',
    snym: 'ann', usid: 'usid-legacyslot-ann' });
  const dLeg = await makePage('/legacyslot?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-usids',
      '{"legacyslot":"usid-legacyslot-ann"}');
    w.localStorage.setItem('tauction-drafts:legacyslot',
      '{"bid:usid-legacyslot-ann":"ghost of the old shape"}');
  });
  await sleep(80);
  ok(myEditor(dLeg.window.document).value === ''
     && !dLeg.window.document.getElementById('banner').textContent
          .includes('ghost'),
     'a legacy per-usid slot stays inert: no restore, no crash');

  /* ...and the draft survives ×ing your own row and re-adding
     yourself: gone with the editor, home at its rebirth */
  gas.handle({ action: 'add', slug: 'xdraft',
    snym: 'ann', usid: 'usid-xdraft-ann' });
  const dX = await makePage('/xdraft?api=' + API_URL);
  addName(dX, 'me');  // self-claims (2j)
  await until(() => myEditor(dX.window.document) !== null && drained());
  myEditor(dX.window.document).value = 'phoenix words';
  myEditor(dX.window.document).dispatchEvent(
    new dX.window.Event('input', { bubbles: true }));
  row(dX.window.document, 'me').querySelector('.x').click();
  await until(() => !myEditor(dX.window.document) && drained());
  addName(dX, 'me');  // re-latch (the remembered-name law)
  await until(() => myEditor(dX.window.document) !== null && drained());
  ok(myEditor(dX.window.document).value === 'phoenix words',
     'the draft survives ×ing your own row: home again at the'
     + " reborn editor");

  /* Replicata (Sol's audit #4): type a bid draft, release your
     seat (editor gone), then claim it back. Expectata: the reborn
     editor holds the waiting draft. Resultata pre-fix: the restore
     ran only at the arrival edge, so the late-born editor came up
     empty — and the clean-sweep then DELETED the stored draft. */
  gas.handle({ action: 'add', slug: 'latedraft',
    snym: 'ann', usid: 'usid-latedraft-ann' });
  gas.handle({ action: 'add', slug: 'latedraft',
    snym: 'bo', usid: 'usid-latedraft-bo' });
  const dLate = await makePage('/latedraft?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-usids',
      '{"latedraft":"usid-latedraft-ann"}');
  });
  const lateDoc = dLate.window.document;
  const lateEd = myEditor(lateDoc);
  lateEd.value = 'half a thought';
  lateEd.dispatchEvent(new dLate.window.Event('input', { bubbles: true }));
  claimRow(dLate, 'ann');   // the star toggle: release the seat
  await until(() => !myEditor(lateDoc));
  claimRow(dLate, 'ann');   // ...and claim it back
  await until(() => myEditor(lateDoc) !== null);
  await sleep(80);
  ok(myEditor(lateDoc).value === 'half a thought'
     && JSON.parse(dLate.window.localStorage
          .getItem('tauction-drafts:latedraft'))['bid']
          === 'half a thought',
     'the reborn editor holds the waiting draft, and the store still'
     + ' holds it too: a draft outlives the editor, not vice versa');
  const lateLong = 'x'.repeat(161);
  myEditor(lateDoc).value = lateLong;
  myEditor(lateDoc).dispatchEvent(
    new dLate.window.Event('input', { bubbles: true }));
  claimRow(dLate, 'ann');
  await until(() => !myEditor(lateDoc));
  claimRow(dLate, 'ann');
  await until(() => myEditor(lateDoc) !== null);
  ok(myEditor(lateDoc).value === lateLong
     && myEditor(lateDoc).classList.contains('error'),
     'a reborn editor revalidates its restored draft: an overlong'
     + ' draft returns with its live red objection');

  /* THE SPRAWL (dreev's go, 2026-09-04): a bid past 20 characters
     wears .sprawl on its editor's home (.rebid), and the class follows
     the words through every path that moves them — a keystroke, the
     settle render (which rebuilds the editor's own className
     wholesale), and Escape's revert (which fires no input event) —
     because it rides the hotness chokepoint, syncHot. jsdom does no
     layout: the stacking itself is pinned in real Chrome by story 7c.
     Replicata: commit a short bid, type a long draft, press Escape.
     Expectata: the class is gone with the draft. Resultata for a
     toggle living only in the input listener: the class outlives the
     words it described. */
  const dSp = await makePage('/sprawljs?api=' + API_URL);
  const spDoc = dSp.window.document;
  addName(dSp, 'leo');
  await until(() => myEditor(spDoc) !== null);
  const spHome = () => myEditor(spDoc).closest('.rebid');
  const spType = (text) => {
    myEditor(spDoc).value = text;
    myEditor(spDoc).dispatchEvent(
      new dSp.window.Event('input', { bubbles: true }));
  };
  spType('three tacos and beer');
  ok(!spHome().classList.contains('sprawl'),
     'twenty characters: the editor does not sprawl');
  spType('three tacos and beers');
  ok(spHome().classList.contains('sprawl'),
     "twenty-one: the editor's home wears .sprawl");
  spType('42');
  ok(!spHome().classList.contains('sprawl'),
     'a short draft sheds it at the keystroke');
  submitBid(dSp);
  await until(() => spDoc.querySelector('.tile.mine.has-bid') !== null
                    && drained());
  await sleep(80);
  spType('x'.repeat(30));
  ok(spHome().classList.contains('sprawl'), 'a long draft over a'
     + ' committed short bid sprawls');
  myEditor(spDoc).focus();
  myEditor(spDoc).dispatchEvent(new dSp.window.KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true }));
  ok(myEditor(spDoc).value === '42' && !spHome().classList.contains('sprawl'),
     'Escape hands back the committed 42 and the sprawl goes with the'
     + ' draft (no input event fired: the focusout leg of the'
     + ' chokepoint did this)');
  spType('three tacos and beers');
  submitBid(dSp);
  await until(() => myEditor(spDoc).defaultValue === 'three tacos and beers'
                    && drained());
  await sleep(80);
  ok(spHome().classList.contains('sprawl'),
     "the settle render keeps a long committed bid's sprawl: the"
     + ' sweep after every render re-derives it');

  /* Replicata (Sol's audit #3): the wifi dies exactly as SAVE (or a
     rename, or an add) flies. Expectata: the banner tells the
     weather AND the words come back — a failed write must never
     eat typed work. Resultata pre-fix: the error survived, the
     words did not (the recovery only ran for server refusals). */
  gas.handle({ action: 'describe', slug: 'wifieat', base: 0,
    blub: 'the record' });
  gas.handle({ action: 'add', slug: 'wifieat',
    snym: 'ann', usid: 'usid-wifieat-ann' });
  const dEat = await makePage('/wifieat?api=' + API_URL);
  const eatDoc = dEat.window.document;
  eatDoc.getElementById('desctoggle').click();
  const eatEd = eatDoc.getElementById('descedit');
  eatEd.value = 'the record, amended';
  eatEd.dispatchEvent(new dEat.window.Event('input', { bubbles: true }));
  fetchDown = true;
  eatDoc.getElementById('descgo').click();
  await until(() => !eatDoc.getElementById('banner').hidden);
  await sleep(80);
  ok(eatEd.value === 'the record, amended'
     && eatEd.classList.contains('error')
     && !eatDoc.getElementById('desc').classList.contains('viewing')
     && !eatDoc.getElementById('war-dlg').open,
     'a transport-dead SAVE hands the words back: draft red in the'
     + ' reopened editor, nothing eaten — and NO war popup (README'
     + ' item 16: transport death is not a refusal)');
  const eatName = row(eatDoc, 'ann').querySelector('.rename input');
  eatName.focus();
  eatName.value = 'annette';
  eatName.dispatchEvent(new dEat.window.Event('input', { bubbles: true }));
  eatName.blur();  // the blur-commit, into the dead wifi
  await sleep(120);
  ok(eatName.value === 'annette' && eatName.classList.contains('error'),
     'a transport-dead rename keeps the typed name in the field, red');
  type(dEat, 'roster-input', 'mo');
  submitName(dEat);
  await sleep(120);
  ok(eatDoc.getElementById('roster-input').value === 'mo',
     'a transport-dead add returns the typed name to the + row');
  fetchDown = false;

  /* A rejected fetch does not prove the write was rejected: the
     server may have committed and only its response died. Recovery
     must compare the next state with the submitted goal, settling it
     clean when it landed and keeping it dirty only when it did not. */
  gas.handle({ action: 'describe', slug: 'maybeate', base: 0,
    blub: 'the record' });
  gas.handle({ action: 'add', slug: 'maybeate',
    snym: 'ann', usid: 'usid-maybeate-ann' });
  const dMaybe = await makePage('/maybeate?api=' + API_URL);
  const maybeDoc = dMaybe.window.document;
  maybeDoc.getElementById('desctoggle').click();
  const maybeDesc = maybeDoc.getElementById('descedit');
  maybeDesc.value = 'the committed amendment';
  maybeDesc.dispatchEvent(new dMaybe.window.Event('input',
    { bubbles: true }));
  dropWriteResponse = 'describe';
  maybeDoc.getElementById('descgo').click();
  await until(() => gas.handle({ action: 'state', slug: 'maybeate' })
    .blub === 'the committed amendment');
  await sleep(100);
  const maybeState = gas.handle({ action: 'state', slug: 'maybeate' });
  ok(maybeDesc.value === 'the committed amendment'
     && maybeDesc.defaultValue === 'the committed amendment'
     && maybeDesc.dataset.base === String(maybeState.bver)
     && !maybeDesc.classList.contains('error')
     && !maybeDoc.getElementById('desc').classList.contains('hot'),
     'a SAVE whose response alone was lost reconciles as committed:'
     + ' clean words and the accepted CAS token');

  const maybeName = row(maybeDoc, 'ann').querySelector('.rename input');
  maybeName.focus();
  maybeName.value = 'annette';
  maybeName.dispatchEvent(new dMaybe.window.Event('input',
    { bubbles: true }));
  dropWriteResponse = 'rename';
  maybeName.form.requestSubmit();
  await until(() => usidOf(gas.handle({ action: 'state',
    slug: 'maybeate' }), 'annette') === 'usid-maybeate-ann');
  await sleep(100);
  ok(maybeName.value === 'annette'
     && maybeName.defaultValue === 'annette'
     && !maybeName.classList.contains('error')
     && !maybeName.closest('.rename').classList.contains('hot'),
     'a rename whose response alone was lost reconciles as committed');

  gas.handle({ action: 'add', slug: 'maybeate',
    snym: 'bob', usid: 'usid-maybeate-bob-remote' });
  type(dMaybe, 'roster-input', 'bob');
  dropWriteResponse = 'add';
  submitName(dMaybe);
  await until(() => usidOf(gas.handle({ action: 'state',
    slug: 'maybeate' }), 'bob') === 'usid-maybeate-bob-remote');
  await sleep(100);
  const maybeAdd = maybeDoc.getElementById('roster-input');
  ok(maybeAdd.value === ''
     && !maybeAdd.closest('.fieldcol').classList.contains('hot')
     && !('addrow' in JSON.parse(dMaybe.window.localStorage
          .getItem('tauction-drafts:maybeate') || '{}')),
     'an add whose response alone was lost reconciles as committed'
     + ' instead of returning a false retry draft');

  /* Replicata (Sol's audit #2): rename bob to a name the local
     roster can't see is taken (the stale-roster race), then — while
     that refusal is still in flight — rename him again to gamma.
     Expectata: the OLD refusal never repaints the field; gamma wins
     and the field agrees with the server. Resultata pre-fix: the
     late refusal restored 'carl' over the committed 'gamma' — DOM
     said gamma, eyes saw carl. */
  gas.handle({ action: 'add', slug: 'staleref',
    snym: 'ann', usid: 'usid-staleref-ann' });
  gas.handle({ action: 'add', slug: 'staleref',
    snym: 'bob', usid: 'usid-staleref-bob' });
  const dRef = await makePage('/staleref?api=' + API_URL);
  gas.handle({ action: 'add', slug: 'staleref',
    snym: 'carl', usid: 'usid-staleref-carl' });  // remote; no poll yet
  mockDelay = 300;
  renameTo(dRef, 'bob', 'carl');   // local guard blind; server refuses
  renameTo(dRef, 'carl', 'gamma'); // the newer intent, queued behind
  await until(() => usidOf(gas.handle({ action: 'state',
    slug: 'staleref' }), 'gamma') === 'usid-staleref-bob');
  mockDelay = 0;
  const refInp = row(dRef.window.document, 'gamma')
    && row(dRef.window.document, 'gamma').querySelector('.rename input');
  ok(refInp && refInp.value === 'gamma'
     && refInp.defaultValue === 'gamma',
     "a stale refusal never repaints a newer name: the field says"
     + ' gamma, the server says gamma, nobody says carl');

  gas.handle({ action: 'add', slug: 'staletype',
    snym: 'ann', usid: 'usid-staletype-ann' });
  gas.handle({ action: 'add', slug: 'staletype',
    snym: 'bob', usid: 'usid-staletype-bob' });
  const dType = await makePage('/staletype?api=' + API_URL);
  gas.handle({ action: 'add', slug: 'staletype',
    snym: 'carl', usid: 'usid-staletype-carl' });
  const typeInp = row(dType.window.document, 'bob')
    .querySelector('.rename input');
  typeInp.focus();
  typeInp.value = 'carl';
  typeInp.dispatchEvent(new dType.window.Event('input',
    { bubbles: true }));
  mockDelay = 300;
  typeInp.form.requestSubmit();
  typeInp.value = 'gamma';
  typeInp.dispatchEvent(new dType.window.Event('input',
    { bubbles: true }));
  await until(() => !dType.window.document
    .getElementById('banner').hidden);
  await sleep(350);
  mockDelay = 0;
  ok(typeInp.value === 'gamma'
     && typeInp.defaultValue === 'bob'
     && typeInp.closest('.rename').classList.contains('hot')
     && !typeInp.classList.contains('error')
     && usidOf(gas.handle({ action: 'state', slug: 'staletype' }), 'bob')
          === 'usid-staletype-bob',
     'a refused rename preserves newer typing but rebases it on the'
     + ' accepted server name, so Escape still tells the truth');

  /* Replicata (Sol's audit #1, the worst of the eight): focus bob's
     name, type NOTHING; another browser renames him robert; click
     away. Expectata: no edit, no commit — the row converges to
     robert. Resultata pre-fix: the blur posted the STALE text and
     undid the remote rename. */
  gas.handle({ action: 'add', slug: 'stalefocus',
    snym: 'ann', usid: 'usid-stalefocus-ann' });
  gas.handle({ action: 'add', slug: 'stalefocus',
    snym: 'bob', usid: 'usid-stalefocus-bob' });
  const dStale = await makePage('/stalefocus?api=' + API_URL);
  const staleDoc = dStale.window.document;
  const staleInp = row(staleDoc, 'bob').querySelector('.rename input');
  staleInp.focus();  // parked caret, no edit
  gas.handle({ action: 'rename', slug: 'stalefocus',
    usid: 'usid-stalefocus-bob', to: 'robert' });
  await until(() => row(staleDoc, 'robert') !== null);
  ok(staleInp.value === 'bob' && staleInp.defaultValue === 'bob',
     'the remote label is adopted while the focused field keeps its'
     + ' untouched visible words until the user leaves');
  staleInp.blur();
  await sleep(150);
  ok(apiCalls.every((c) => c.action !== 'rename'
       || c.slug !== 'stalefocus')
     && names(gas.handle({ action: 'state', slug: 'stalefocus' }))
          === 'ann,robert',
     'leaving an untouched name commits NOTHING: a parked caret'
     + " can't undo somebody else's rename");
  await until(() => row(staleDoc, 'robert') !== null);
  ok(row(staleDoc, 'robert') !== null
     && staleInp.value === 'robert'
     && staleInp.defaultValue === 'robert',
     '...and leaving the field reconciles its visible words and'
     + ' baseline to the remote truth');
  const staleEnter = row(staleDoc, 'robert')
    .querySelector('.rename input');
  staleEnter.focus();
  gas.handle({ action: 'rename', slug: 'stalefocus',
    usid: 'usid-stalefocus-bob', to: 'roberta' });
  await until(() => row(staleDoc, 'roberta') !== null);
  const staleRenamePosts = apiCalls.filter((c) => c.action === 'rename'
    && c.slug === 'stalefocus').length;
  staleEnter.form.requestSubmit();
  await sleep(150);
  ok(apiCalls.filter((c) => c.action === 'rename'
       && c.slug === 'stalefocus').length === staleRenamePosts
     && names(gas.handle({ action: 'state', slug: 'stalefocus' }))
          === 'ann,roberta'
     && staleEnter.value === 'roberta'
     && staleEnter.defaultValue === 'roberta',
     'pressing Enter on an untouched stale name also commits NOTHING:'
     + " it can't undo somebody else's rename, and it reconciles to"
     + ' that truth');
  /* Replicata (Sol's audit #6): the gavel falls while a rename draft
     is mid-edit; the freeze disables the field, which blurs it.
     Expectata: a disabled field's blur commits nothing — the dying
     draft just stays, the bid editor's own frozen-draft law. */
  const staleAnn = row(staleDoc, 'ann').querySelector('.rename input');
  staleAnn.focus();
  staleAnn.value = 'annette';
  staleAnn.dispatchEvent(new dStale.window.Event('input',
    { bubbles: true }));
  staleAnn.disabled = true;  // what updateRow does at the reveal
  staleAnn.blur();           // ...and the blur the disable fires
  await sleep(150);
  ok(apiCalls.every((c) => c.action !== 'rename'
       || c.slug !== 'stalefocus'),
     "a frozen field's blur posts nothing: the dying draft stays,"
     + ' unsent, like a bid caught by the gavel');
  staleAnn.disabled = false;  // (jsdom fixture cleanup)

  /* Replicata: erase a persisted participant name and leave its field.
     Expectata (2026-07-28, save-on-blur snyms): a name can't be
     nothing — the blur-commit's empty path snaps the committed name
     straight back, and nothing goes to the wire. */
  gas.handle({ action: 'add', slug: 'emptyrename',
    snym: 'ann', usid: 'usid-emptyrename-ann' });
  gas.handle({ action: 'add', slug: 'emptyrename',
    snym: 'bob', usid: 'usid-emptyrename-bob' });
  const dEmptyRename = await makePage('/emptyrename?api=' + API_URL);
  const emptyName = row(dEmptyRename.window.document, 'bob')
    .querySelector('.rename input');
  emptyName.focus();
  emptyName.value = '';
  emptyName.dispatchEvent(
    new dEmptyRename.window.Event('input', { bubbles: true }));
  emptyName.blur();
  await sleep(80);
  ok(emptyName.value === 'bob' && emptyName.defaultValue === 'bob'
     && !emptyName.closest('.rename').classList.contains('hot')
     && apiCalls.every((r) => r.action !== 'rename'
          || r.slug !== 'emptyrename'),
     'leaving an emptied name snaps the committed name back — a name'
     + " can't be nothing, and nothing went to the wire");

  /* Replicata: erase a standing bid and leave the editor. Expectata
     (2026-07-27): the empty draft stays, hot, and nothing is sent —
     no phantom withdrawal, bcount untouched; Escape restores. */
  gas.handle({ action: 'add', slug: 'emptybid',
    snym: 'ann', usid: 'usid-emptybid-ann' });
  gas.handle({ action: 'add', slug: 'emptybid',
    snym: 'bob', usid: 'usid-emptybid-bob' });
  gas.handle({ action: 'bid', slug: 'emptybid',
    snym: 'ann', usid: 'usid-emptybid-ann',
    xbid: 'standing bid', dvid: 'empty-device',
    anym: 'Empty anym' });
  const dEmptyBid = await makePage('/emptybid?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-dvid', 'empty-device');
    w.localStorage.setItem('tauction-usids',
      '{"emptybid":"usid-emptybid-ann"}');
    w.localStorage.setItem('tauction-mybids:emptybid',
      '{"usid-emptybid-ann":"standing bid"}');
  });
  const standingBid = row(dEmptyBid.window.document, 'ann')
    .querySelector('.rebid textarea');
  standingBid.focus();
  standingBid.value = '';
  standingBid.dispatchEvent(
    new dEmptyBid.window.Event('input', { bubbles: true }));
  standingBid.blur();
  await sleep(80);
  ok(standingBid.value === ''
     && standingBid.defaultValue === 'standing bid'
     && standingBid.closest('.rebid').classList.contains('hot')
     && gas.handle({ action: 'state', slug: 'emptybid' })
          .bidders.find((b) => b.usid === 'usid-emptybid-ann').bcount === 1,
     'leaving an emptied standing bid sends no withdrawal: the empty'
     + ' draft waits, hot');
  standingBid.focus();
  standingBid.dispatchEvent(new dEmptyBid.window.KeyboardEvent(
    'keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  ok(standingBid.value === 'standing bid'
     && !standingBid.closest('.rebid').classList.contains('hot'),
     'Escape restores the standing bid and the field cools');
  gas.handle({ action: 'add', slug: 'blankbid',
    snym: 'ann', usid: 'usid-blankbid-ann' });
  gas.handle({ action: 'add', slug: 'blankbid',
    snym: 'bob', usid: 'usid-blankbid-bob' });
  const dBlankBid = await makePage('/blankbid?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-usids',
      '{"blankbid":"usid-blankbid-ann"}');
  });
  const blankBid = row(dBlankBid.window.document, 'ann')
    .querySelector('.rebid textarea');
  blankBid.focus();
  blankBid.value = '   ';
  blankBid.dispatchEvent(
    new dBlankBid.window.Event('input', { bubbles: true }));
  blankBid.blur();
  await sleep(80);
  ok(blankBid.value === '   ' && blankBid.defaultValue === ''
     && !blankBid.classList.contains('error')
     && bidderNamed(gas.handle(
          { action: 'state', slug: 'blankbid' }), 'ann') === undefined,
     'a blank never-saved draft is likewise nobody\'s business: it'
     + ' waits, and no write ever went');

  /* Replicata: save B, then save C before B's response arrives.
     Expectata: this client's serialized saves both land in order.
     Resultata pre-fix: C carried A's compare-and-swap stamp and
     falsely collided with this same client's successful B. */
  gas.handle({ action: 'describe', slug: 'rapiddesc', base: 0,
    blub: 'A version' });
  gas.handle({ action: 'add', slug: 'rapiddesc',
    snym: 'ann', usid: 'usid-rapiddesc-ann' });
  const dRapidDesc = await makePage('/rapiddesc?api=' + API_URL);
  const rapidDoc = dRapidDesc.window.document;
  mockDelay = 300;
  rapidDoc.getElementById('desctoggle').click();
  rapidDoc.getElementById('descedit').value = 'B version';
  rapidDoc.getElementById('descedit').dispatchEvent(
    new dRapidDesc.window.Event('input', { bubbles: true }));
  rapidDoc.getElementById('descgo').click();
  rapidDoc.getElementById('desctoggle').click();
  rapidDoc.getElementById('descedit').value = 'C version';
  rapidDoc.getElementById('descedit').dispatchEvent(
    new dRapidDesc.window.Event('input', { bubbles: true }));
  rapidDoc.getElementById('descgo').click();
  await until(() => gas.handle({ action: 'state', slug: 'rapiddesc' })
    .blub === 'C version'
    || !rapidDoc.getElementById('banner').hidden);
  await until(() => !rapidDoc.getElementById('status').classList
    .contains('stale'));
  mockDelay = 0;
  ok(gas.handle({ action: 'state', slug: 'rapiddesc' }).blub
       === 'C version'
     && rapidDoc.getElementById('descedit').value === 'C version'
     && !rapidDoc.getElementById('descedit').classList.contains('error')
     && rapidDoc.getElementById('banner').hidden,
     'rapid same-client descriptions serialize without a false'
     + ' compare-and-swap conflict; the last draft wins');

  /* Replicata: draft B waits behind another local write; another page
     saves A2, and this page has already begun newer draft C when B is
     refused. Expectata: B's old refusal never restores over C — and
     under the mid-air-collision convention (2026-07-28) C's own save
     bounces too, in the server's words, rather than silently winning
     an edit war C's author never saw. */
  gas.handle({ action: 'describe', slug: 'newerdesc', base: 0,
    blub: 'A version' });
  gas.handle({ action: 'add', slug: 'newerdesc',
    snym: 'ann', usid: 'usid-newerdesc-ann' });
  const dNewerDesc = await makePage('/newerdesc?api=' + API_URL);
  const newerDoc = dNewerDesc.window.document;
  mockDelay = 400;
  addName(dNewerDesc, 'bob');
  newerDoc.getElementById('desctoggle').click();
  newerDoc.getElementById('descedit').value = 'B version';
  newerDoc.getElementById('descedit').dispatchEvent(
    new dNewerDesc.window.Event('input', { bubbles: true }));
  newerDoc.getElementById('descgo').click();
  newerDoc.getElementById('desctoggle').click();
  newerDoc.getElementById('descedit').value = 'C version';
  newerDoc.getElementById('descedit').dispatchEvent(
    new dNewerDesc.window.Event('input', { bubbles: true }));
  newerDoc.getElementById('descedit').focus();
  const beforeA2 = gas.handle({ action: 'state', slug: 'newerdesc' });
  gas.handle({ action: 'describe', slug: 'newerdesc',
    base: beforeA2.bver, blub: 'A2 version' });
  await until(() => !newerDoc.getElementById('banner').hidden);
  mockDelay = 0;
  ok(newerDoc.getElementById('descedit').value === 'C version'
     && gas.handle({ action: 'state', slug: 'newerdesc' }).blub
          === 'A2 version',
     'an older refused description never overwrites a newer local draft');
  newerDoc.getElementById('banner-x').click();
  newerDoc.getElementById('descgo').click();
  await until(() => newerDoc.getElementById('war-dlg').open);
  ok(newerDoc.getElementById('war-title').textContent
       === STR.warTitle(1)
     && newerDoc.getElementById('banner').hidden
     && gas.handle({ action: 'state', slug: 'newerdesc' }).blub
          === 'A2 version'
     && newerDoc.getElementById('descedit').value === 'C version',
     'saving C bounces too — into the war popup (the banner stands'
     + ' down): no save ever silently wins an edit war its author'
     + ' never saw. And note B\'s OLD refusal opened no popup: the'
     + ' staleness guard swallowed it before the war machinery');
  newerDoc.querySelector('#war-dlg .dlg-x').click();

  /* THE BLUB SPEC, README items 1-7 (dreev 2026-07-29). Replicata:
     arrive anywhere, any blub, even an empty one. Expectata: the
     card RESTS RENDERED — pencil live, textarea hidden — and editing
     is a mode you enter by pencil (which re-fetches without blocking
     and grays itself), with a live preview, and leave by SAVE,
     DISCARD, Escape, or a clean blur. Resultata pre-spec: an empty
     blub arrived in edit mode, no pencil, no DISCARD, no preview. */
  gas.handle({ action: 'add', slug: 'blubspec',
    snym: 'ann', usid: 'usid-blubspec-ann' });
  const dBS = await makePage('/blubspec?api=' + API_URL);
  const bsDoc = dBS.window.document;
  ok(bsDoc.getElementById('desc').classList.contains('viewing'),
     'item 1: the card rests RENDERED, empty blub or not');
  const bsPolls = () => apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'blubspec').length;
  const bsPolls0 = bsPolls();
  bsDoc.getElementById('desctoggle').click();
  ok(!bsDoc.getElementById('desc').classList.contains('viewing')
     && bsDoc.activeElement === bsDoc.getElementById('descedit'),
     'item 3/4: the pencil opens the editor without blocking');
  await until(() => bsPolls() > bsPolls0);
  ok(bsPolls() > bsPolls0,
     'item 3: the pencil click re-fetched the blub (token freshened)');
  type(dBS, 'descedit', '# Rules\n\n**bold** move');
  ok(bsDoc.getElementById('descview').querySelector('h1')
     && bsDoc.getElementById('descview').querySelector('h1')
          .textContent === 'Rules'
     && bsDoc.getElementById('descview').querySelector('strong')
          .textContent === 'bold',
     'item 5: the pane is a LIVE PREVIEW while editing');
  const bsDiscard = bsDoc.getElementById('descdiscard');
  ok(bsDiscard !== null && bsDiscard.textContent === STR.discardCopy
     && bsDiscard.type === 'button',
     "item 6: DISCARD stands below the textarea, in dreev's copy");
  bsDiscard.click();
  await sleep(50);
  ok(bsDoc.getElementById('desc').classList.contains('viewing')
     && bsDoc.getElementById('descedit').value === ''
     && bsDoc.getElementById('descview').textContent === ''
     && apiCalls.filter((c) => c.action === 'describe'
          && c.slug === 'blubspec').length === 0,
     'item 7: DISCARD closes to rendered, drops the words, writes'
     + ' nothing — and the pane shows the record again');
  bsDoc.getElementById('desctoggle').click();
  type(dBS, 'descedit', 'escape me');
  bsDoc.getElementById('descedit').dispatchEvent(
    new dBS.window.KeyboardEvent('keydown',
      { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(50);
  ok(bsDoc.getElementById('desc').classList.contains('viewing')
     && bsDoc.getElementById('descedit').value === '',
     'item 6: Escape IS discard');
  bsDoc.getElementById('desctoggle').click();
  bsDoc.getElementById('descedit').blur();
  await sleep(50);
  ok(bsDoc.getElementById('desc').classList.contains('viewing'),
     'a clean blur closes the editor too (nothing to keep open for)');
  bsDoc.getElementById('desctoggle').click();
  type(dBS, 'descedit', 'dirty words');
  bsDoc.getElementById('descedit').blur();
  await sleep(50);
  ok(!bsDoc.getElementById('desc').classList.contains('viewing')
     && bsDoc.getElementById('descedit').value === 'dirty words',
     'a DIRTY blur keeps the editor open, words intact: blur still'
     + ' commits nothing');
  type(dBS, 'descedit', 'saved words');
  bsDoc.getElementById('descgo').click();
  await until(() => gas.handle({ action: 'state', slug: 'blubspec' })
    .blub === 'saved words');
  ok(bsDoc.getElementById('desc').classList.contains('viewing')
     && bsDoc.getElementById('descview').textContent
          .includes('saved words'),
     'item 9: SAVE closes to rendered with the new words painted');

  /* THE EDIT WAR POPUP, README items 10-17 (dreev 2026-07-29).
     Replicata: open the editor, edit; a rival save lands; SAVE.
     Expectata: the popup — title in dreev's copy, VS-Code red/green
     diff of yours vs theirs, Keep theirs / Overwrite with mine —
     while the words stay red in the open editor. The banner stays
     hidden: the popup carries this news. */
  gas.handle({ action: 'describe', slug: 'warzone', base: 0,
    blub: 'line one\nline two\nline three' });
  gas.handle({ action: 'add', slug: 'warzone',
    snym: 'ann', usid: 'usid-warzone-ann' });
  const dWar = await makePage('/warzone?api=' + API_URL);
  const warDoc = dWar.window.document;
  warDoc.getElementById('desctoggle').click();
  await until(() => drained());
  warDoc.getElementById('descedit').value
    = 'line one\nline 2 mine\nline three';
  warDoc.getElementById('descedit').dispatchEvent(
    new dWar.window.Event('input', { bubbles: true }));
  gas.handle({ action: 'describe', slug: 'warzone',
    base: gas.handle({ action: 'state', slug: 'warzone' }).bver,
    blub: 'line one\nline 2 theirs\nline three' });  // the rival
  const warCallsAtSave = apiCalls.length;
  warDoc.getElementById('descgo').click();
  await until(() => warDoc.getElementById('war-dlg').open);
  ok(warDoc.getElementById('war-title').textContent
       === STR.warTitle(1)
     && warDoc.getElementById('war-keep').textContent
          === STR.keepTheirsCopy
     && warDoc.getElementById('war-mine').textContent
          === STR.overwriteCopy
     && warDoc.getElementById('banner').hidden
     && warDoc.getElementById('descedit').value
          === 'line one\nline 2 mine\nline three'
     && warDoc.getElementById('descedit').classList.contains('error'),
     "items 10-11: the popup, in dreev's copy, over a red editor"
     + ' holding the words; the banner stands down');
  await until(() => warDoc.querySelector('#war-diff .diff-row'));
  const warRows = [...warDoc.querySelectorAll('#war-diff .diff-row')]
    .map((r) => r.className.replace('diff-row', '').trim() + '|'
      + r.textContent);
  ok(warRows.some((r) => r.startsWith('same|')
       && r.includes('line one'))
     && warRows.some((r) => r.startsWith('del|')
       && r.includes('line 2 theirs'))
     && warRows.some((r) => r.startsWith('ins|')
       && r.includes('line 2 mine')),
     'the diff: unchanged context plain, theirs red-deleted, mine'
     + ' green-inserted, VS Code style: ' + JSON.stringify(warRows));
  ok([...warDoc.querySelectorAll('#war-diff mark')].length >= 2,
     'char-level inner marks light the changed words within the'
     + ' modified pair, like VS Code');
  /* Replicata: the collision, on production latency (dreev's
     firefox, 2026-07-30: the diff "takes forever"). Expectata: the
     refusal CARRIES theirs, so the diff needs NO second round trip —
     zero state reads between SAVE and the drawn diff. Resultata
     pre-fix: a separate recovery fetch (1-2s on Apps Script), which
     an in-flight poll could swallow entirely, stranding the popup
     on its gavel until the NEXT poll (~7s). */
  ok(!apiCalls.slice(warCallsAtSave).some((c) =>
       c.action === 'state' && c.slug === 'warzone'),
     'the war diff draws from the refusal itself: no recovery fetch,'
     + ' no gavel beat, no poll roulette');
  // dismissal decides nothing (item 12); the next SAVE is take 2
  warDoc.querySelector('#war-dlg .dlg-x').click();
  ok(!warDoc.getElementById('war-dlg').open
     && warDoc.getElementById('descedit').value
          === 'line one\nline 2 mine\nline three',
     'item 12: dismissing decides nothing');
  warDoc.getElementById('descgo').click();
  await until(() => warDoc.getElementById('war-dlg').open);
  ok(warDoc.getElementById('war-title').textContent
       === STR.warTitle(2),
     'item 13: mashing SAVE re-collides as take 2, in the'
     + ' escalated title');
  // Keep theirs: surrender — close, discard, show the record
  warDoc.getElementById('war-keep').click();
  await sleep(50);
  ok(!warDoc.getElementById('war-dlg').open
     && warDoc.getElementById('desc').classList.contains('viewing')
     && warDoc.getElementById('descview').textContent
          .includes('line 2 theirs')
     && gas.handle({ action: 'state', slug: 'warzone' }).blub
          === 'line one\nline 2 theirs\nline three',
     'Keep theirs: the editor closes, the pane shows the record,'
     + ' nothing was written');
  /* Replicata: Keep theirs, then the pencil again before the next
     poll. Expectata: the textarea holds THEIR winning words — Keep
     theirs adopted the record (item 12: it rides the war's fresh
     fetch). Resultata pre-fix: the textarea resurrected the stale
     pre-war base, contradicting the pane beside it. */
  warDoc.getElementById('desctoggle').click();
  ok(warDoc.getElementById('descedit').value
       === 'line one\nline 2 theirs\nline three'
     && !warDoc.getElementById('descedit').classList.contains('error'),
     'Keep theirs ADOPTS theirs: reopening the editor shows the'
     + ' record, never the stale pre-war words');
  warDoc.getElementById('descdiscard').click();  // back to rest
  await until(() => drained());

  /* ...and Overwrite with mine: the informed win, plus the take
     reset on a fresh session */
  warDoc.getElementById('desctoggle').click();
  await until(() => drained());
  warDoc.getElementById('descedit').value = 'mine, informed';
  warDoc.getElementById('descedit').dispatchEvent(
    new dWar.window.Event('input', { bubbles: true }));
  gas.handle({ action: 'describe', slug: 'warzone',
    base: gas.handle({ action: 'state', slug: 'warzone' }).bver,
    blub: 'theirs again' });
  warDoc.getElementById('descgo').click();
  await until(() => warDoc.getElementById('war-dlg').open);
  ok(warDoc.getElementById('war-title').textContent
       === STR.warTitle(1),
     'a fresh editing session starts a fresh war: take 1 again');
  await until(() => warDoc.querySelector('#war-diff .diff-row'));
  warDoc.getElementById('war-mine').click();
  await until(() => gas.handle({ action: 'state', slug: 'warzone' })
    .blub === 'mine, informed');
  ok(!warDoc.getElementById('war-dlg').open
     && warDoc.getElementById('desc').classList.contains('viewing')
     && !warDoc.getElementById('descedit').classList.contains('error'),
     'Overwrite with mine: the informed save wins, everything'
     + ' closes clean (item 13)');

  /* Item 12's last sentence: DISCARD after dismissing the popup does
     what Keep theirs does — the war's fresh fetch already brought
     theirs, so DISCARD adopts it. */
  warDoc.getElementById('desctoggle').click();
  await until(() => drained());
  warDoc.getElementById('descedit').value = 'third draft';
  warDoc.getElementById('descedit').dispatchEvent(
    new dWar.window.Event('input', { bubbles: true }));
  gas.handle({ action: 'describe', slug: 'warzone',
    base: gas.handle({ action: 'state', slug: 'warzone' }).bver,
    blub: 'third rival' });
  warDoc.getElementById('descgo').click();
  await until(() => warDoc.getElementById('war-dlg').open);
  await until(() => warDoc.querySelector('#war-diff .diff-row'));
  warDoc.querySelector('#war-dlg .dlg-x').click();
  warDoc.getElementById('descdiscard').click();
  await sleep(50);
  ok(warDoc.getElementById('desc').classList.contains('viewing')
     && warDoc.getElementById('descview').textContent
          .includes('third rival')
     && warDoc.getElementById('descedit').value === 'third rival'
     && !warDoc.getElementById('descedit').classList.contains('error')
     && gas.handle({ action: 'state', slug: 'warzone' }).blub
          === 'third rival',
     'item 12: DISCARD after dismissal = Keep theirs — theirs'
     + ' adopted, editor closed, nothing written');

  /* ...the diff never executes user text (anti-postel: the blub is
     a shared field) */
  gas.handle({ action: 'describe', slug: 'xsswar', base: 0,
    blub: 'plain' });
  gas.handle({ action: 'add', slug: 'xsswar',
    snym: 'ann', usid: 'usid-xsswar-ann' });
  const dXw = await makePage('/xsswar?api=' + API_URL);
  dXw.window.document.getElementById('desctoggle').click();
  await until(() => drained());
  dXw.window.document.getElementById('descedit').value
    = '<img src=x onerror=alert(1)>';
  dXw.window.document.getElementById('descedit').dispatchEvent(
    new dXw.window.Event('input', { bubbles: true }));
  gas.handle({ action: 'describe', slug: 'xsswar',
    base: gas.handle({ action: 'state', slug: 'xsswar' }).bver,
    blub: '<script>alert(2)</script>' });
  dXw.window.document.getElementById('descgo').click();
  await until(() => dXw.window.document.getElementById('war-dlg').open);
  await until(() =>
    dXw.window.document.querySelector('#war-diff .diff-row'));
  ok(!dXw.window.document.querySelector('#war-diff img')
     && !dXw.window.document.querySelector('#war-diff script')
     && dXw.window.document.getElementById('war-diff').textContent
          .includes('<img src=x onerror=alert(1)>'),
     'the diff shows markup as TEXT: no element ever executes from'
     + ' a shared field');

  /* Item 17's diff slot, state one: theirs PENDING. The refusal
     itself carries theirs (2026-07-30), so the pending state needs a
     write QUEUED BEHIND the refused SAVE — with later writes out,
     the refusal's snapshot is dropped (settleWrite's writesPending
     guard) and the slot waits on the trailing write's own snapshot.
     Expectata: the mini hammering gavel — an empty diff slot is an
     untrusted picture — then the diff when the trailing write
     settles. */
  gas.handle({ action: 'describe', slug: 'slotgav', base: 0,
    blub: 'alpha' });
  gas.handle({ action: 'add', slug: 'slotgav',
    snym: 'ann', usid: 'usid-slotgav-ann' });
  const dSlot = await makePage('/slotgav?api=' + API_URL);
  const slotDoc = dSlot.window.document;
  slotDoc.getElementById('desctoggle').click();
  await until(() => drained());
  slotDoc.getElementById('descedit').value = 'mine';
  slotDoc.getElementById('descedit').dispatchEvent(
    new dSlot.window.Event('input', { bubbles: true }));
  gas.handle({ action: 'describe', slug: 'slotgav',
    base: gas.handle({ action: 'state', slug: 'slotgav' }).bver,
    blub: 'theirs' });
  mockDelay = 150;  // every hop crawls
  slotDoc.getElementById('descgo').click();
  const slotName = row(slotDoc, 'ann').querySelector('.rename input');
  slotName.focus();
  slotName.value = 'annette';
  slotName.dispatchEvent(new dSlot.window.Event('input',
    { bubbles: true }));
  slotName.form.requestSubmit();  // the trailing write, queued
  await until(() => slotDoc.getElementById('war-dlg').open);
  ok(slotDoc.querySelector('#war-diff .gavel.mini')
     && !slotDoc.querySelector('#war-diff .diff-row'),
     'item 17: theirs still pending behind a queued write — the slot'
     + ' shows the mini gavel, an untrusted picture');
  mockDelay = 0;
  await until(() => slotDoc.querySelector('#war-diff .diff-row'));
  ok(!slotDoc.querySelector('#war-diff .gavel'),
     "the trailing write settles: its snapshot draws the diff");

  /* ...and state two: the wire dies under the diff's remaining
     ride. A write queued behind the refused SAVE drops the refusal's
     snapshot, then the wire dies: the trailing write's transport
     death routes to a recovery refresh that dies too. Expectata
     (item 17): the slot shows the refusal's plain words — never a
     gavel hammering forever on a dead wire; a healed take repaints
     the real diff. Resultata pre-paintWar-in-refresh's-catch: the
     gavel hammered until the wire healed on its own. */
  gas.handle({ action: 'describe', slug: 'downwar', base: 0,
    blub: 'alpha' });
  gas.handle({ action: 'add', slug: 'downwar',
    snym: 'ann', usid: 'usid-downwar-ann' });
  const dDown = await makePage('/downwar?api=' + API_URL);
  const downDoc = dDown.window.document;
  downDoc.getElementById('desctoggle').click();
  await until(() => drained());
  downDoc.getElementById('descedit').value = 'mine';
  downDoc.getElementById('descedit').dispatchEvent(
    new dDown.window.Event('input', { bubbles: true }));
  gas.handle({ action: 'describe', slug: 'downwar',
    base: gas.handle({ action: 'state', slug: 'downwar' }).bver,
    blub: 'theirs' });
  mockDelay = 100;  // let the POST leave before the wire dies
  downDoc.getElementById('descgo').click();
  const downName = row(downDoc, 'ann').querySelector('.rename input');
  downName.focus();
  downName.value = 'annette';
  downName.dispatchEvent(new dDown.window.Event('input',
    { bubbles: true }));
  downName.form.requestSubmit();  // the trailing write, queued
  await until(() => writesInFlight === 1);
  fetchDown = true;  // the refusal's response is already in flight
                     // and still lands; everything after it dies
  await until(() => downDoc.getElementById('war-dlg').open);
  await sleep(150);  // outwait the doomed rides
  ok(downDoc.getElementById('war-diff').textContent
       === STR.simulEditsBanner
     && !downDoc.querySelector('#war-diff .gavel'),
     'item 17: the wire dies under the remaining rides — the slot'
     + ' shows the plain words, never a gavel hammering forever');
  // the wire heals; the user retries from the popup (item 13's
  // dismiss-and-SAVE path) and the fresh take draws the real diff
  fetchDown = false;
  mockDelay = 0;
  downDoc.querySelector('#war-dlg .dlg-x').click();
  downDoc.getElementById('descgo').click();
  await until(() => downDoc.querySelector('#war-diff .diff-row'));
  ok(downDoc.getElementById('war-title').textContent
       === STR.warTitle(2)
     && !downDoc.querySelector('#war-diff .gavel'),
     'the healed take 2 rebuilds the real diff over the words');

  /* Replicata: a fresh URL is opened and the visitor types in the
     blub box before the first snapshot lands (dreev, 2026-07-27, on
     Chrome at a brand-new /test2103). Expectata: no one else exists,
     so no banner — the arrival slides under the draft silently.
     Resultata pre-fix: "Oops, someone else is making simultaneous
     edits to the description" — the virgin editor's missing base
     stamp read as foreign against the never-described blub's ''. */
  mockDelay = 300;
  const dVirgin = await makePage('/virgindesc?api=' + API_URL);
  const virginDoc = dVirgin.window.document;
  const virginEdit = virginDoc.getElementById('descedit');
  ok(virginDoc.getElementById('status').classList.contains('stale'),
     'the first snapshot is still in flight when typing begins');
  virginEdit.focus();
  type(dVirgin, 'descedit', 'my words');
  mockDelay = 0;
  await until(() => !virginDoc.getElementById('status').classList
    .contains('stale'));
  ok(!virginDoc.getElementById('status').classList.contains('stale'),
     'the first snapshot has arrived under the draft');
  ok(virginDoc.getElementById('banner').hidden
     && virginEdit.value === 'my words'
     && !virginEdit.classList.contains('error'),
     'typing in the blub before the first snapshot is not a'
     + ' simultaneous edit: no banner, the draft undisturbed');
  virginDoc.getElementById('descgo').click();
  await until(() => gas.handle({ action: 'state', slug: 'virgindesc' })
    .blub === 'my words');
  ok(gas.handle({ action: 'state', slug: 'virgindesc' })
       .blub === 'my words'
     && virginDoc.getElementById('banner').hidden,
     'and the pre-arrival draft saves cleanly');

  /* Replicata: same eager typing, but the visitor SAVEs too before
     the first snapshot lands. Expectata: the save carries the virgin
     base, passes the server's compare-and-swap, and settles without
     drama. (Fences the fix's other face: the base a commit puts on
     the wire must be the same virgin '' the render compares.) */
  mockDelay = 300;
  const dEager = await makePage('/eagerdesc?api=' + API_URL);
  const eagerDoc = dEager.window.document;
  eagerDoc.getElementById('descedit').focus();
  type(dEager, 'descedit', 'first words');
  eagerDoc.getElementById('descgo').click();
  mockDelay = 0;
  await until(() => gas.handle({ action: 'state', slug: 'eagerdesc' })
    .blub === 'first words');
  await until(() => !eagerDoc.getElementById('status').classList
    .contains('stale'));
  ok(gas.handle({ action: 'state', slug: 'eagerdesc' })
       .blub === 'first words'
     && eagerDoc.getElementById('banner').hidden
     && !eagerDoc.getElementById('descedit').classList.contains('error'),
     'typing AND saving before the first snapshot lands cleanly');

  /* Replicata (dreev 2026-07-30, "takes forever for anything to get
     through to the server", both browsers): arrive at a FRESH URL —
     no cached snapshot — and add a participant before the arrival
     GET lands (2-3s against live Apps Script). Expectata: the row
     paints AT THE KEYSTROKE; server truth reconciles behind it.
     Resultata pre-fix: state sat null until arrival, the optimistic
     paint was gated on it, and the mid-write arrival snapshot was
     (rightly) rejected — so the first paint waited for the LAST
     write to settle: 7-10s of dead screen on the live deployment. */
  mockDelay = 300;
  const dSeed = await makePage('/virginseed?api=' + API_URL);
  const seedDoc = dSeed.window.document;
  type(dSeed, 'roster-input', 'ann');
  submitName(dSeed);
  ok(seedDoc.querySelectorAll('#tiles .tile').length === 1
     && seedDoc.querySelector('#tiles .tile .rename input').value
          === 'ann',
     'a fresh page paints the typed row AT THE KEYSTROKE: no round'
     + ' trip gates the optimistic paint');
  mockDelay = 0;
  await until(() => drained());
  await until(() => (gas.handle({ action: 'state', slug: 'virginseed' })
    .seats || []).length === 1);
  await sleep(120);
  ok(seedDoc.querySelectorAll('#tiles .tile').length === 1
     && seedDoc.getElementById('banner').hidden,
     'the arrival and the settle reconcile to the same one row,'
     + ' no banner, no flicker of a confirmed-empty roster');
  // ...and the seed does not eat the chronicle: the first real
  // snapshot still tables itself as the arrival
  ok(dSeed.window.__logs.some((l) =>
       String(l).includes('· /virginseed')),
     'a virgin-seeded page still chronicles its arrival');

  /* The OTHER seed path: create an auction from the landing page and
     add a participant the instant the roster wakes — the name
     probe's snapshot is the seed, so the paint is at the keystroke
     even with every later call slow. */
  const dCre8 = await makePage('/?api=' + API_URL);
  const cre8Doc = dCre8.window.document;
  type(dCre8, 'slug', 'seedcreate');
  commitName(dCre8);
  await until(() => !cre8Doc.body.classList.contains('unnamed'));
  mockDelay = 300;
  type(dCre8, 'roster-input', 'ann');
  submitName(dCre8);
  ok(cre8Doc.querySelectorAll('#tiles .tile').length === 1,
     'create flow: the first participant paints at the keystroke');
  mockDelay = 0;
  await until(() => drained());

  /* Replicata (dreev's phone): submit a bid, then look — on live
     latency (~3s a write) the row still said "Awaiting bid...", the
     slot kept breathing, the × stayed offered, the padlock kept
     waiting on you. Expectata: the ledger counts the flying bid
     EVERYWHERE the moment SUBMIT fires — like a roster add — and
     the volley's away-tint is what says not-yet-confirmed. */
  gas.handle({ action: 'add', slug: 'opti', snym: 'ann',
    usid: 'usid-opti-ann' });
  gas.handle({ action: 'add', slug: 'opti', snym: 'bob',
    usid: 'usid-opti-bob' });
  gas.handle({ action: 'bid', slug: 'opti', usid: 'usid-opti-bob',
    snym: 'bob', xbid: 'tacos', dvid: 'dev-opti-bob' });
  const dOpti = await makePage('/opti?api=' + API_URL);
  const optiDoc = dOpti.window.document;
  claimRow(dOpti, 'ann');
  await until(() => drained());
  typeBid(dOpti, 'my kingdom');
  mockDelay = 400;  // live-shaped write latency
  submitBid(dOpti);
  const optiRow = row(optiDoc, 'ann');
  optiRow.querySelector('.tile-bid').dispatchEvent(
    new dOpti.window.Event('mouseover', { bubbles: true }));
  ok(optiRow.classList.contains('has-bid')
     && optiRow.querySelector('.x').disabled
     && optiRow.querySelector('.tile-bid').getAttribute('data-tip')
          === STR.submittedTip(STR.yourBidWord, '0s')
     && !optiDoc.getElementById('reveal').disabled
     && optiDoc.title.startsWith(STR.readyGlyph)
     && optiDoc.querySelector('#tiles .rebid').classList
          .contains('busy'),
     'the flying bid counts everywhere at SUBMIT: card flipped, ×'
     + ' grayed, tip says submitted, padlock unlocked, tab glyph'
     + ' ready — the volley tint alone says not-yet-confirmed');
  mockDelay = 0;
  await settled(dOpti);
  ok(optiRow.classList.contains('has-bid')
     && !optiDoc.querySelector('#tiles .rebid').classList
          .contains('busy')
     && gas.handle({ action: 'state', slug: 'opti' })
          .bidders.length === 2,
     'the settle confirms the same picture: tint gone, record in');

  /* ...and the truthful revert: the wire eats a FIRST bid, so the
     optimistic picture must walk back to awaiting, loudly. */
  gas.handle({ action: 'add', slug: 'optidead', snym: 'ann',
    usid: 'usid-optidead-ann' });
  gas.handle({ action: 'add', slug: 'optidead', snym: 'bob',
    usid: 'usid-optidead-bob' });
  const dDead = await makePage('/optidead?api=' + API_URL);
  const deadDoc = dDead.window.document;
  claimRow(dDead, 'ann');
  await until(() => drained());
  typeBid(dDead, 'doomed words');
  fetchDown = true;
  submitBid(dDead);
  ok(row(deadDoc, 'ann').classList.contains('has-bid'),
     'the doomed bid still counts while it flies: no oracle');
  await until(() => !deadDoc.getElementById('banner').hidden);
  await sleep(80);
  fetchDown = false;
  row(deadDoc, 'ann').querySelector('.tile-bid').dispatchEvent(
    new dDead.window.Event('mouseover', { bubbles: true }));
  ok(!row(deadDoc, 'ann').classList.contains('has-bid')
     && row(deadDoc, 'ann').querySelector('.tile-bid')
          .getAttribute('data-tip') === ''  // bidless says nothing
     && deadDoc.getElementById('reveal').disabled
     && myEditor(deadDoc).value === 'doomed words'
     && !deadDoc.querySelector('#tiles .rebid').classList
          .contains('busy'),
     'a transport-dead volley walks the picture back: awaiting'
     + ' again, padlock locked, words kept for retrying, banner up');

  /* THE COMMIT TINT, held to the settle: the tint appears at the
     commit gesture and its quiet fade IS the confirmation — per
     field: blub, rename, add, and the auction name (whose pending
     window is its create probe). */
  gas.handle({ action: 'add', slug: 'tint', snym: 'ann',
    usid: 'usid-tint-ann' });
  const dTint = await makePage('/tint?api=' + API_URL);
  const tintDoc = dTint.window.document;
  mockDelay = 300;
  tintDoc.getElementById('desctoggle').click();
  tintDoc.getElementById('descedit').value = 'tinted words';
  tintDoc.getElementById('descedit').dispatchEvent(
    new dTint.window.Event('input', { bubbles: true }));
  tintDoc.getElementById('descgo').click();
  ok(tintDoc.getElementById('desc').classList.contains('committed'),
     'SAVE tints the blub card: yours is away');
  await until(() => drained());
  await sleep(50);
  ok(!tintDoc.getElementById('desc').classList.contains('committed'),
     "the blub's settle clears the tint: the fade is the"
     + ' confirmation');
  renameTo(dTint, 'ann', 'annette');
  ok(row(tintDoc, 'annette').querySelector('.rename input')
       .classList.contains('committed'),
     'a rename tints its field: yours is away');
  await until(() => drained());
  await sleep(50);
  ok(!row(tintDoc, 'annette').querySelector('.rename input')
       .classList.contains('committed'),
     "the rename's settle clears the tint");
  type(dTint, 'roster-input', 'mo');
  submitName(dTint);
  ok(tintDoc.getElementById('roster-input').classList
       .contains('committed'),
     'an add tints the + row: yours is away');
  await until(() => drained());
  await sleep(50);
  ok(!tintDoc.getElementById('roster-input').classList
       .contains('committed'),
     "the add's settle clears the tint");
  mockDelay = 0;
  const dNamec = await makePage('/?api=' + API_URL);
  const namecDoc = dNamec.window.document;
  mockDelay = 300;
  type(dNamec, 'slug', 'tintname');
  commitName(dNamec);
  ok(namecDoc.getElementById('slug').classList.contains('committed'),
     'committing a name tints it while its create probe rides');
  await until(() => !namecDoc.body.classList.contains('unnamed'));
  await sleep(50);
  ok(!namecDoc.getElementById('slug').classList.contains('committed'),
     "the probe's settle clears the name's tint");
  mockDelay = 0;

  /* Replicata: a virgin page (no snapshot yet), the pencil, then a
     clean click-away — nothing typed. Expectata: the mode closes,
     the pane painted with the virgin record ''. Resultata pre-fix:
     discardDesc read state.blub off the null state and died
     mid-close (TypeError), leaving the pane unpainted. */
  mockDelay = 300;
  const dVBlur = await makePage('/virginblur?api=' + API_URL);
  const vblurDoc = dVBlur.window.document;
  vblurDoc.getElementById('desctoggle').click();
  const vblurEdit = vblurDoc.getElementById('descedit');
  vblurEdit.focus();
  vblurEdit.blur();
  ok(vblurDoc.getElementById('desc').classList.contains('viewing')
     && vblurDoc.getElementById('descview').dataset.md === ''
     && vblurEdit.value === '',
     'pencil then clean click-away on a virgin page closes the mode'
     + ' whole: the record (still \'\') painted, nothing thrown');
  mockDelay = 0;
  await until(() => !vblurDoc.getElementById('status').classList
    .contains('stale'));

  /* Replicata: the eager typist again, but at a URL where someone
     already left a description this browser has never seen (no cached
     snapshot). Expectata (mid-air-collision convention, 2026-07-28):
     the arrival says nothing — his words and the rendered pane both
     stand — and HIS save is refused in the server's words, because
     his draft was based on nothing. */
  gas.handle({ action: 'describe', slug: 'preexdesc', base: 0,
    blub: 'House rules.' });
  mockDelay = 300;
  const dPreex = await makePage('/preexdesc?api=' + API_URL);
  const preexDoc = dPreex.window.document;
  const preexEdit = preexDoc.getElementById('descedit');
  preexEdit.focus();
  type(dPreex, 'descedit', 'my addendum');
  mockDelay = 0;
  await until(() => !preexDoc.getElementById('status').classList
    .contains('stale'));
  ok(preexDoc.getElementById('banner').hidden
     && preexEdit.value === 'my addendum'
     && preexDoc.getElementById('descview').textContent
          .includes('House rules.'),
     'an unseen pre-existing description arriving under a pre-arrival'
     + ' draft warns nobody: the pane shows the record, the draft'
     + ' waits');
  preexDoc.getElementById('desctoggle').click();
  preexDoc.getElementById('descgo').click();
  await until(() => preexDoc.getElementById('war-dlg').open);
  ok(gas.handle({ action: 'state', slug: 'preexdesc' })
       .blub === 'House rules.'
     && preexDoc.getElementById('war-title').textContent
          === STR.warTitle(1),
     'and his save bounces into the war popup: a draft based on'
     + ' nothing never silently overwrites the record');
  preexDoc.querySelector('#war-dlg .dlg-x').click();

  /* Replicata (dreev's Firefox haunting, 2026-07-28): weeks ago this
     browser typed in the blub and never saved; the blub has since
     moved; the browser also holds a stale cached snapshot. Fresh
     load. Expectata: the database's blub, rendered; no banner; the
     dead draft stays dead. Resultata pre-fix: the ghost draft came
     home, met the moved blub, and cried edit-war on a fresh page —
     and again on every reload. */
  gas.handle({ action: 'add', slug: 'ghost',
    snym: 'ann', usid: 'usid-ghost-ann' });
  gas.handle({ action: 'describe', slug: 'ghost', base: 0,
    blub: 'first words' });
  const ghostCache = JSON.stringify(
    gas.handle({ action: 'state', slug: 'ghost' }));
  gas.handle({ action: 'describe', slug: 'ghost',
    base: gas.handle({ action: 'state', slug: 'ghost' }).bver,
    blub: 'moved on' });
  const dGhost = await makePage('/ghost?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-state:ghost', ghostCache);
    w.localStorage.setItem('tauction-drafts:ghost',
      '{"blub":"the ghost draft"}');
  });
  const ghostDoc = dGhost.window.document;
  await until(() =>
    ghostDoc.getElementById('descedit').value === 'moved on');
  ok(ghostDoc.getElementById('banner').hidden
     && ghostDoc.getElementById('descedit').value === 'moved on'
     && ghostDoc.getElementById('desc').classList.contains('viewing')
     && ghostDoc.getElementById('descview').textContent
          .includes('moved on'),
     'a fresh load always shows the database: the stale draft and'
     + ' stale cache raise no banner and restore no ghost');

  /* Replicata: a description write reserved an auction without adding
     a participant or bid, and a bare page types that name. Expectata:
     the occupied-name gate offers its URL. Resultata pre-fix: the gate
     inferred existence from roster/bids and entered the auction. */
  gas.handle({ action: 'describe', slug: 'desconly', base: 0,
    blub: '' });
  const dDescOnly = await makePage('/?api=' + API_URL);
  type(dDescOnly, 'slug', 'desconly');
  commitName(dDescOnly);
  await until(() => dDescOnly.window.location.pathname !== '/'
    || !dDescOnly.window.document.getElementById('banner').hidden);
  const descOnlyLink = dDescOnly.window.document.querySelector('#banner a');
  ok(dDescOnly.window.location.pathname === '/'
     && descOnlyLink && descOnlyLink.getAttribute('href') === '/desconly',
     'a description-only auction is occupied even when its description'
     + ' is explicitly empty');

  /* Replicata: the active typed-name probe returns a server error.
     Expectata: the banner repeats those words exactly. Resultata
     pre-fix: switchAuction dereferenced the error as state and wrapped
     the resulting TypeError in its own ERROR2157 text. */
  const dProbeError = await makePage('/?api=' + API_URL);
  const ordinaryFetch = dProbeError.window.fetch;
  dProbeError.window.fetch = (url, opts) => String(url).startsWith(API_URL)
    ? Promise.resolve(apiResponse({ error: { code: 'nameTaken' } }))
    : ordinaryFetch(url, opts);
  type(dProbeError, 'slug', 'probeerror');
  commitName(dProbeError);
  await until(() => !dProbeError.window.document
    .getElementById('banner').hidden);
  ok(dProbeError.window.location.pathname === '/'
     && dProbeError.window.document.getElementById('banner-msg')
          .textContent === STR.nameTakenBanner,
     'a typed-name probe renders res.error in stringles copy and'
     + ' stays put');

  /* Replicata: an active typed-name probe returns a state payload from
     before the exists field joined the contract. Expectata: reject the
     malformed state before naming or navigating. Resultata pre-fix:
     undefined looked false, so the page committed the name and only
     then crashed when ingest finally checked the shape. */
  const malformedState = JSON.parse(JSON.stringify(
    gas.handle({ action: 'state', slug: 'malformedprobe' })));
  delete malformedState.exists;
  const dMalformed = await makePage('/?api=' + API_URL);
  const malformedFetch = dMalformed.window.fetch;
  dMalformed.window.fetch = (url, opts) => String(url).startsWith(API_URL)
    ? Promise.resolve(apiResponse(malformedState))
    : malformedFetch(url, opts);
  type(dMalformed, 'slug', 'malformedprobe');
  commitName(dMalformed);
  await until(() => dMalformed.window.location.pathname !== '/'
    || !dMalformed.window.document.getElementById('banner').hidden);
  ok(dMalformed.window.location.pathname === '/'
     && !dMalformed.window.document.getElementById('slug').disabled
     && dMalformed.window.document.getElementById('banner').textContent
          .includes('assert: bad state shape'),
     'a malformed probe fails loudly while the page stays unnamed');

  /* Replicata: JSON turns the server's safe dictionaries back into
     ordinary objects, and an unclaimed, unbid participant is literally
     named constructor. Expectata: constructor is an ordinary row.
     Resultata pre-fix: inherited Object members impersonated claim,
     bid, and row entries, and rendering crashed before building it. */
  gas.handle({ action: 'add', slug: 'constructormap',
    snym: 'constructor', usid: 'constructor' });
  const dConstructor = await makePage('/constructormap?api=' + API_URL,
    (w) => { w.localStorage.setItem('tauction-usids',
      '{"constructormap":"constructor"}'); });
  const constructorRow = row(dConstructor.window.document, 'constructor');
  ok(constructorRow && constructorRow.classList.contains('mine')
     && constructorRow.querySelector('.rebid textarea').value === ''
     && dConstructor.window.document.getElementById('banner').hidden,
     'constructor survives real JSON semantics as an ordinary unclaimed'
     + ' participant, with an ordinary blank bid editor');
  typeBid(dConstructor, 'constructor bid');
  submitBid(dConstructor);
  await settled(dConstructor);
  const constructorState = gas.handle(
    { action: 'state', slug: 'constructormap' });
  ok(myEditor(dConstructor.window.document).value === 'constructor bid'
     && constructorState.bidders.find((b) => b.usid === 'constructor')
          .bcount === 1,
     'constructor submits and remembers its bid through the same safe'
     + ' usid maps');

  /* --- renames in the usid era: plain ops on a fixed identity -----------
     (2026-07-19, the migration that DELETED the client's rename-
     transaction machinery: a rename is a label edit keyed by usid, so
     the old stale-chain hazard — alice→beta→gamma grabbing someone
     else's remote beta — is unrepresentable: the wire never carries
     a from-name at all. These quals replace the four transaction-era
     pins whose machinery no longer exists.) */
  gas.handle({ action: 'add', slug: 'renops',
    snym: 'alice', usid: 'usid-renops-alice' });
  gas.handle({ action: 'add', slug: 'renops',
    snym: 'carol', usid: 'usid-renops-carol' });
  gas.handle({ action: 'bid', slug: 'renops',
    snym: 'alice', usid: 'usid-renops-alice', xbid: 'alice bid',
    dvid: 'ren-device', anym: 'Ren anym' });
  const dRen = await makePage('/renops?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-dvid', 'ren-device');
    w.localStorage.setItem('tauction-usids',
      '{"renops":"usid-renops-alice"}');
    w.localStorage.setItem('tauction-mybids:renops',
      '{"usid-renops-alice":"alice bid"}');
  });
  // chained edits, mid-flight: two plain serialized ops, both keyed
  // by the usid — no dependency, no transaction, nothing to roll back
  mockDelay = 300;
  renameTo(dRen, 'alice', 'beta');
  renameTo(dRen, 'beta', 'gamma');
  ok(row(dRen.window.document, 'gamma') !== null
     && row(dRen.window.document, 'gamma').classList.contains('mine')
     && dRen.window.localStorage.getItem('tauction-mybids:renops')
          === '{"usid-renops-alice":"alice bid"}'
     && dRen.window.localStorage.getItem('tauction-usids')
          === '{"renops":"usid-renops-alice"}',
     'chained renames advance the label instantly; identity and bid'
     + ' memory never move — the usid IS the identity');
  await until(() => gas.handle({ action: 'state', slug: 'renops' })
    .seats.some((s) => s.snym === 'gamma'));
  mockDelay = 0;
  const renCalls = apiCalls.filter((c) => c.action === 'rename'
    && c.slug === 'renops');
  ok(renCalls.length === 2
     && renCalls.every((c) => c.usid === 'usid-renops-alice')
     && renCalls[1].to === 'gamma',
     'both legs went out as usid-keyed ops: no from-name exists to go'
     + ' stale');
  await settled(dRen);
  ok(row(dRen.window.document, 'gamma').classList.contains('mine')
     && myEditor(dRen.window.document).value === 'alice bid',
     'after the dust: same seat, same you, same bid — only the label'
     + ' changed');
  // the server-side label race (a collision the local guard cannot
  // see): the refusal reddens the field, keeps the typed text for
  // fixing, and the recovery snapshot restores the committed label
  gas.handle({ action: 'add', slug: 'renops',
    snym: 'zeta', usid: 'usid-renops-zeta' });  // unseen: no poll yet
  renameTo(dRen, 'gamma', 'zeta');
  await until(() => !dRen.window.document
    .getElementById('banner').hidden);
  await settled(dRen);
  ok(dRen.window.document.getElementById('banner').textContent
       .includes(STR.nameTakenBanner)
     && row(dRen.window.document, 'gamma') !== null
     && row(dRen.window.document, 'gamma')
          .querySelector('.rename input').classList.contains('error')
     && row(dRen.window.document, 'gamma')
          .querySelector('.rename input').value === 'zeta'
     && row(dRen.window.document, 'gamma').classList.contains('mine'),
     'a lost label race: banner in the server\'s words, the field red'
     + ' with your text kept, the committed label restored — and you'
     + ' are still you (nothing to roll back: identity never moved)');

  /* Replicata: focus alice's live name field, submit alicia, wait for
     the server to accept it, then press Escape without first leaving
     the field. Expectata: alicia is now the committed baseline, so
     Escape is a no-op. Resultata pre-fix: defaultValue was still alice,
     so Escape submitted a second rename and reversed the first one. */
  gas.handle({ action: 'add', slug: 'renescape',
    snym: 'alice', usid: 'usid-renescape-alice' });
  gas.handle({ action: 'add', slug: 'renescape',
    snym: 'bob', usid: 'usid-renescape-bob' });
  const dRenEscape = await makePage('/renescape?api=' + API_URL);
  const renEscapeDoc = dRenEscape.window.document;
  const renEscapeInput = row(renEscapeDoc, 'alice')
    .querySelector('.rename input');
  renEscapeInput.focus();
  renEscapeInput.value = 'alicia';
  renEscapeInput.form.dispatchEvent(new dRenEscape.window.Event('submit',
    { bubbles: true, cancelable: true }));
  await until(() => names(gas.handle({ action: 'state',
    slug: 'renescape' })) === 'alicia,bob'
    && !renEscapeDoc.getElementById('status').classList.contains('stale'));
  ok(renEscapeInput.value === 'alicia'
     && renEscapeInput.defaultValue === 'alicia'
     && renEscapeDoc.activeElement === renEscapeInput,
     'an accepted focused rename advances value and committed baseline');
  const renEscapeCalls = apiCalls.filter((c) => c.action === 'rename'
    && c.slug === 'renescape').length;
  renEscapeInput.dispatchEvent(new dRenEscape.window.KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true }));
  await sleep(50);
  ok(row(renEscapeDoc, 'alicia') !== null
     && names(gas.handle({ action: 'state', slug: 'renescape' }))
          === 'alicia,bob'
     && apiCalls.filter((c) => c.action === 'rename'
          && c.slug === 'renescape').length === renEscapeCalls,
     'Escape after an accepted focused rename is a no-op: one request,'
     + ' one committed label');

  /* --- 1. bare visit: no server-invented name — the user picks ---------- */
  let dom = await makePage('/?api=' + API_URL);
  let doc = dom.window.document;
  ok(dom.window.location.pathname === '/', 'a bare visit stays at /');
  // [amended for the 2026-12-01 designer round, item V, dreev-approved
  // (this note added by the 2026-12-01 review): the label's tail was
  // "the resting stamp needs no branch". The stamp left wireUp's
  // unconditional line for init's existing unnamed leg, so a named
  // page never captions it: it rides a branch now, none of its own]
  ok(doc.getElementById('reveal').disabled
     && doc.getElementById('reveal').getAttribute('data-tip')
          === STR.needNameTip,
     "the unnamed page's padlock is gray with dreev's"
     + ' name-first tip (it once rested on the HTML\'s "Reveal'
     + ' bids!" — the resting stamp rides init\'s existing unnamed'
     + ' leg, no branch of its own)');
  ok(!apiCalls.some((c) => c.action === 'fresh'),
     'no fresh-name round trip: particle names are gone');
  ok(doc.activeElement === doc.getElementById('slug')
     && doc.getElementById('slug').value === '',
     'the empty auction field holds the caret: naming it is your move');
  ok(!doc.getElementById('slug').hasAttribute('data-tip')
     && doc.querySelector('label[for="slug"]').getAttribute('data-tip')
          !== STR.nameStoneTip,
     'the LIVE name field needs no tooltip of its own, and its label'
     + ' wears the editable-state copy');
  ok(!doc.getElementById('status').classList.contains('stale')
     && doc.getElementById('roster-input').disabled,
     'the unnamed ledger IDLES (+ row disabled) — never BUSY: stale'
     + ' here meant a gavel hammering forever');
  type(dom, 'slug', 'Fresh-1!');
  commitName(dom);
  ok(doc.getElementById('slug').value === 'fresh-1', 'slug sanitized');
  await until(() =>  // debounce + the gate's lookup: wait, don't sample
    dom.window.location.pathname === '/fresh-1');
  ok(dom.window.location.pathname === '/fresh-1'
     && dom.window.location.search.includes('api='),
     'naming it navigates, keeping ?api=');
  ok(doc.getElementById('slug').disabled,
     'NAMES ARE CHOSEN ONCE (dreev, dissolving the navigator/name'
     + ' dual meaning): the field disables the moment the name'
     + ' commits — the URL is the navigation now');
  /* Replicata (dreev, 2026-07-18): name the auction, start on the
     blub, then click the name to edit it. Nothing happens — correct,
     but it read as a GLITCH. Expectata: the dead field explains
     itself without cluttering the UI with a NEW tooltip (dreev's
     call, retiring the input's own alea-iacta-est tip): the field
     sheds its box (CSS) and the LABEL's existing tip flips to the
     committed-name copy — the name is the URL now, not a field.
     [amended for the 2026-12-01 designer round, item T, dreev-approved:
     the naming card, label and all, retires once named and the name
     stands as the page's nameplate, which wears the committed-name
     copy from birth (still no NEW tooltip: the same words moved with
     the name); was the label's tip flipping] */
  ok(!doc.getElementById('slug').hasAttribute('data-tip')
     && doc.getElementById('nameplate')?.textContent === 'fresh-1'
     && doc.getElementById('nameplate')?.getAttribute('data-tip')
          === STR.nameStoneTip,
     'the committed name stands as the nameplate, wearing the'
     + ' frozen-state copy (item T moved it off the label, which'
     + ' leaves with its card); the input itself hosts no tip');
  /* Replicata (item T, the 2026-12-01 designer round, dreev-approved):
     name an auction (the typed road). Expectata: main gains ONE
     heading of its own — an h1 outside the blub's rendered markdown,
     whose own "# " lines are real h1s — reading the slug, so its
     accessible name is the name itself (no aria-label: the tip rides
     data-tip ONLY, in the committed-name words), tap-focusable for
     that tip but no tab stop (the naming label's precedent).
     Resultata pre-fix: main held no heading of its own — the name
     lived in a disabled input. (jsdom computes no accessible names,
     so the proxy is the text plus the absence of every attribute
     that would override it.) */
  {
    const heads = [...doc.querySelectorAll('main h1')]
      .filter((h) => !h.closest('#descview'));
    ok(heads.length === 1
       && heads[0].textContent === 'fresh-1'
       && heads[0].getAttribute('data-tip') === STR.nameStoneTip
       && !heads[0].hasAttribute('aria-label')
       && !heads[0].hasAttribute('aria-labelledby')
       && heads[0].tabIndex === -1,
       'a named page has ONE h1 of its own in main, reading the slug,'
       + ' its tip in data-tip only (the accessible name stays the'
       + ' name), tap-focusable but no tab stop');
  }
  ok(!doc.getElementById('roster-input').disabled
     && !doc.getElementById('status').classList.contains('stale'),
     'the named ledger wakes: + row live, gray gone');
  // (was a count of [data-tip][tabindex="-1"] === 1, from when the
  // label was the only tap-focusable non-tab-stop; every button joined
  // that club 2026-07-16 per dreev, so pin the label itself instead)
  ok(doc.querySelector('label[for="slug"]').getAttribute('data-tip')
     && doc.querySelector('label[for="slug"]').tabIndex === -1
     && !doc.querySelector('.tip'),
     'the auction label is its own tooltip host (tap-focusable, not a'
     + ' tab stop); the ? icons are gone');
  ok(doc.querySelector('#status .thead .th-person').textContent
       .includes('PARTICIPANTS')
     && doc.querySelector('#status .thead .th-bid').textContent
       .includes('BIDS'),
     'column headings PARTICIPANTS | BIDS lead the section');
  ok(!doc.querySelector('#status .card-title'),
     'no separate section heading above the column headings');
  ok(!doc.querySelector('#status .th-person [data-tip]')
     && doc.querySelector('label[for="slug"][data-tip]'),
     'PARTICIPANTS explains itself in the help popup — no tooltip; the'
     + ' auction label keeps its own');
  ok(doc.querySelector('#status .th-bid #seal'),
     'the padlock sits with BIDS');
  ok(tiles(doc).length === 0, 'an auction with no roster is just an empty box');
  ok(doc.getElementById('reveal').getAttribute('data-tip')
       === STR.needTwoTip,
     'empty roster: the tip names the real blocker — and counts it'
     + ' right (two needed, not "one more" than nobody)');
  ok(doc.querySelector('#status .addrow #roster-input'),
     'the + row is part of the ledger from the start');
  ok(doc.querySelector('#status .legend')
     && doc.querySelector('#status .legend').textContent === '\u2605 = you',
     'the star gets a footnote: \u2605 = you');
  ok(doc.querySelector('#status .addrow .you-hint')
     && doc.getElementById('status').classList.contains('unclaimed'),
     "nobody is you yet: the legend's \u2605 perches on the + row, where"
     + ' you would appear');
  ok(doc.getElementById('roster-input').getAttribute('enterkeyhint')
       === 'next'
     && doc.getElementById('slug').getAttribute('enterkeyhint') === 'done',
     "mobile return keys: Next over the + row (add, keep adding), Done"
     + " over the auction name");
  ok(!doc.getElementById('status').classList.contains('revealed'),
     'tada not lit before any reveal');

  /* --- 1b. no blank-roster flash while an auction loads ------------------
     Replicata: open an auction page; the first state fetch takes a
     second (real Apps Script latency). Expectata: a visitor never sees
     what looks like a confirmed-empty roster — a returning browser
     paints its cached rows instantly (grayed till the live fetch), and
     a first-time browser sees just the grayed box and the gavel (the
     old ⋯ pulse sat as a phantom blank line above the + row). */
  gas.handle({ action: 'add', slug: 'warm',
    snym: 'ann', usid: 'usid-warm-ann' });
  gas.handle({ action: 'add', slug: 'warm',
    snym: 'ben', usid: 'usid-warm-ben' });
  const seeded = gas.handle({ action: 'state', slug: 'warm' });
  mockDelay = 800;
  const domWarm = await makePage('/warm?api=' + API_URL, (win) =>
    win.localStorage.setItem('tauction-state:warm', JSON.stringify(seeded)));
  ok(tiles(domWarm.window.document).length === 2,
     'cached rows paint instantly, before any live confirmation');
  // the pulse era (2026-08-06): an unmoved wver IS a live
  // confirmation — the warm cache ungrays on the cheap CSV read
  // alone, and the owner's api quota is never touched
  const warmStates = () => apiCalls.filter((c) =>
    c.action === 'state' && c.slug === 'warm').length;
  await until(() => !domWarm.window.document.getElementById('status')
    .classList.contains('stale'));
  ok(warmStates() === 0,
     'the PULSE confirms the warm cache: ungrayed with ZERO api'
     + ' state reads');
  const domCold = await makePage('/coldload?api=' + API_URL);
  ok(tiles(domCold.window.document).length === 0
     && !domCold.window.document.querySelector('#tiles .loading')
     && domCold.window.document.getElementById('status').classList
          .contains('stale'),
     'first-ever visit: no phantom rows above the + — the gray and the'
     + ' gavel alone say loading');
  await sleep(1000);
  mockDelay = 0;
  ok(!domWarm.window.document.getElementById('status').classList.contains('stale'),
     'warm page stays ungrayed: the pulse confirmation owed no'
     + ' follow-up fetch');
  ok(!domCold.window.document.getElementById('status').classList
       .contains('stale'),
     'the cold page ungrays once the state lands');
  ok(names(JSON.parse(
       domWarm.window.localStorage.getItem('tauction-state:warm')))
       === 'ann,ben',
     'every ingested state refreshes the cache');
  ok(domCold.window.document.getElementById('banner').hidden
     && domWarm.window.document.getElementById('banner').hidden,
     'no banner on a routine load: red is for the genuinely exceptional');

  /* --- 1c. version skew fails loudly (the red flash dreev saw) -----------
     Replicata: the deployed Code.gs lags the frontend's expected
     payload shape, which the frontend asserts on every ingest.
     Expectata: a loud, honest banner naming the state-shape problem —
     the fix is deploying @17, never softening the assert. */
  stripTini = true;
  gas.handle({ action: 'add', slug: 'skew',
    snym: 'old', usid: 'usid-skew-old' });
  gas.handle({ action: 'bid', slug: 'skew',
    snym: 'old', usid: 'usid-skew-old', xbid: 'relic' });
  const domSkew = await makePage('/skew?api=' + API_URL);
  ok(!domSkew.window.document.getElementById('banner').hidden
     && domSkew.window.document.getElementById('banner').textContent
          .includes('bad state shape'),
     'an old-server payload banners loudly, naming the skew');
  // ...and the hint suspects BOTH eras (2026-08-05: production ran a
  // freshly deployed Code.gs against a stale unpushed page for a
  // day, and the old is-the-deployed-Code.gs-current hint pointed
  // exactly backwards)
  const skewHint = domSkew.window.document.getElementById('banner')
    .textContent;
  ok(/page/.test(skewHint) && /Code\.gs/.test(skewHint),
     "the shape hint suspects both eras — the page's and the"
     + ' deploy\'s — instead of assuming the direction of the skew');
  stripTini = false;

  /* --- 1c2. the WHOLE stamp shape is the contract, not "has a T" --------
     (anti-Postel, dreev-ratified 2026-07-18.) Replicata: a stamp a
     human hand-edits or date-formats reads back as "Fri Jul 17 2026
     18:23:45 GMT-0700 (...)" — whose GMT smuggled a 'T' past the old
     includes-check while silently breaking the lexicographic stamp
     ordering; and a hand-written blank tbid rendered a "NaNd ago"
     tooltip. (gridScience 2026-07-18: growth alone doesn't coerce
     the T...Z shape — this is the human-edit belt.) Expectata: every
     stamp is full-ISO or the ingest refuses loudly. */
  const COERCED = String(new Date('2026-07-18T01:23:45.678Z'));
  stampSwap = COERCED;
  gas.handle({ action: 'add', slug: 'coerced',
    snym: 'old', usid: 'usid-coerced-old' });
  gas.handle({ action: 'bid', slug: 'coerced',
    snym: 'old', usid: 'usid-coerced-old', xbid: 'x' });
  const domCo = await makePage('/coerced?api=' + API_URL);
  ok(!domCo.window.document.getElementById('banner').hidden
     && domCo.window.document.getElementById('banner').textContent
          .includes('bad state shape'),
     'a Sheets-coerced bidder stamp refuses loudly: GMT can no longer'
     + ' smuggle a T past the shape check');
  stampSwap = '';
  const domNan = await makePage('/coerced?api=' + API_URL);
  ok(!domNan.window.document.getElementById('banner').hidden
     && domNan.window.document.getElementById('banner').textContent
          .includes('bad state shape'),
     'a blank stamp (the old "NaNd ago" tooltip) refuses loudly too');
  gas.handle({ action: 'add', slug: 'coercedtfin',
    snym: 'a1', usid: 'usid-coercedtfin-a1' });
  gas.handle({ action: 'add', slug: 'coercedtfin',
    snym: 'b2', usid: 'usid-coercedtfin-b2' });
  gas.handle({ action: 'bid', slug: 'coercedtfin',
    snym: 'a1', usid: 'usid-coercedtfin-a1', xbid: 'x' });
  gas.handle({ action: 'bid', slug: 'coercedtfin',
    snym: 'b2', usid: 'usid-coercedtfin-b2', xbid: 'y' });
  gas.handle({ action: 'reveal', slug: 'coercedtfin' });
  stampSwap = COERCED;
  const domCt = await makePage('/coercedtfin?api=' + API_URL);
  ok(!domCt.window.document.getElementById('banner').hidden
     && domCt.window.document.getElementById('banner').textContent
          .includes('bad state shape'),
     'a coerced tfin refuses loudly instead of stamping a wrong'
     + ' Closed line');
  stampSwap = null;

  // A no-change poll must not rebuild the rows: a rebuild destroys
  // buttons mid-click (mousedown and mouseup need the same node), so a
  // click near a poll tick would silently die
  const nodeBefore = row(domWarm.window.document, 'ann');
  await sleep(5100);  // one no-change poll
  ok(row(domWarm.window.document, 'ann') === nodeBefore,
     'a no-change poll leaves the DOM alone (no swallowed clicks)');

  /* --- 1c3. transport death is WEATHER, not news -----------------------
     Replicata: a live page's poll dies at the network layer — the
     wifi blink, or the return-refresh racing a laptop wake (dreev hit
     this in a test auction right after a reveal). Expectata (dreev's
     ruling): no banner — nothing the user did was lost, so the only
     honest signal is the existing one for "this picture may be
     stale": the ledger grays under the hammering gavel until a poll
     lands, and the diagnostic detail goes to the console for whoever
     is debugging. Banners keep carrying SPOKEN news only (server
     refusals, failed user writes, version skew — see 1c, which pins
     that drift still banners: polling heals outages, never drift).
     Resultata pre-fix: a sticky ERROR2152 banner over a bright,
     normal-looking ledger — claiming catastrophe while looking fine,
     the exact inverse of the truth. */
  gas.handle({ action: 'add', slug: 'wifi',
    snym: 'ann', usid: 'usid-wifi-ann' });
  const dWifi = await makePage('/wifi?api=' + API_URL);
  const wifiDoc = dWifi.window.document;
  await until(() => row(wifiDoc, 'ann')
    && !wifiDoc.getElementById('status').classList.contains('stale'));
  const warns = dWifi.window.__warns;
  fetchDown = true;
  setVisibility(dWifi, 'hidden');  // the return-refresh IS the racy
  setVisibility(dWifi, 'visible'); // fetch: fire it into dead air
  await sleep(100);
  ok(wifiDoc.getElementById('banner').hidden,
     'a dead fetch banners NOTHING: no user action was lost, so there'
     + ' is no news to read');
  ok(wifiDoc.getElementById('status').classList.contains('stale'),
     'instead the ledger grays under the gavel: the one honest'
     + ' statement is that this picture may be stale');
  // dead wire on a gated tick dies at the poll's FIRST leg — the
  // CSV pulse (2026-08-06) — so the greppable code here is 2159;
  // 2152 remains the state-fetch leg's code for ungated deaths
  ok(warns.some((w) => w.includes('ERROR2159')
       && w.includes('Failed to fetch')),
     'the detail lands on the console, greppable by its code, for'
     + ' whoever is debugging');
  ok(row(wifiDoc, 'ann') !== null,
     'the last-known rows stand while the weather passes — grayed,'
     + ' never wiped');
  fetchDown = false;
  setVisibility(dWifi, 'hidden');  // the weather passes; the next
  setVisibility(dWifi, 'visible'); // fetch heals the gray
  await until(() =>
    !wifiDoc.getElementById('status').classList.contains('stale'));
  ok(!wifiDoc.getElementById('status').classList.contains('stale')
     && wifiDoc.getElementById('banner').hidden
     && row(wifiDoc, 'ann') !== null,
     'the first landed poll re-brightens the ledger — self-healing by'
     + ' construction, still bannerless in both directions');

  /* --- 1c3a. THE RELAY'S HTML 404 diagnoses ITSELF --------------------
     Replicata (dreev, live, 2026-08-11): load a real auction page while
     Google's relay is having a moment — the /exec 302 lands on
     script.googleusercontent.com and it serves an HTML "Page Not
     Found". The gavel hammers for minutes, then the page loads fine.
     Expectata: transport weather, as ever (gray + gavel, no banner),
     and a console line naming what actually failed, so whoever is
     debugging can tell Google's relay apart from Code.gs emitting
     garbage. Resultata pre-fix: "ERROR2152: Unexpected token '<',
     "<!DOCTYPE "... is not valid JSON" — a blind r.json() reporting
     the PARSER's confusion, which names neither the 404 nor the layer
     that produced it. The status was there to read all along. */
  gas.handle({ action: 'add', slug: 'bounce',
    snym: 'ann', usid: 'usid-bounce-ann' });
  relay404 = true;
  const dBounce = await makePage('/bounce?api=' + API_URL);
  const bounceDoc = dBounce.window.document;
  await until(() =>
    bounceDoc.getElementById('status').classList.contains('stale'));
  const bounceWarns = dBounce.window.__warns;
  ok(bounceDoc.getElementById('banner').hidden
     && bounceDoc.getElementById('status').classList.contains('stale'),
     'a bounced poll is WEATHER like any other: gray under the gavel,'
     + ' no banner (nothing the user did was lost)');
  ok(bounceWarns.some((w) => w.includes('ERROR2152')
       && w.includes('404') && w.includes('text/html')),
     "the console names the layer that failed: the relay's HTTP 404"
     + " and the HTML it served instead of the script's JSON");
  ok(!bounceWarns.some((w) => w.includes('Unexpected token')),
     'and never the parser\'s confusion: "Unexpected token \'<\'" is'
     + ' the symptom of reading a 404 as JSON, not the diagnosis');
  ok(bounceWarns.some((w) => w.includes('state')),
     'the bounced request names ITSELF, so a poll and a lost write'
     + ' read apart in the console');
  /* ...and the same honesty on the write leg, where a bounce IS news:
     the user's deed was lost, so it banners — with the status, not
     the parser's confusion. */
  addName(dBounce, 'bob');
  await until(() => !bounceDoc.getElementById('banner').hidden);
  ok(bounceDoc.getElementById('banner-msg').textContent.includes('404')
     && !bounceDoc.getElementById('banner-msg').textContent
           .includes('Unexpected token'),
     'a bounced WRITE banners the honest failure (ERROR2154 carrying'
     + ' the 404), never the parser\'s confusion');
  /* ...and the weather passes, exactly as the wifi blink does. */
  relay404 = false;
  setVisibility(dBounce, 'hidden');
  setVisibility(dBounce, 'visible');
  await until(() =>
    !bounceDoc.getElementById('status').classList.contains('stale'));
  ok(row(bounceDoc, 'ann') !== null
     && !bounceDoc.getElementById('status').classList.contains('stale'),
     'the first unbounced poll brightens the ledger: the relay\'s'
     + ' moment heals itself, no reload');

  /* --- 1c3b. THE PULSE GATE (dreev-ratified 2026-08-06): before
     spending an API read (the owner's shared 60/min quota), the poll
     asks the sheet's public CSV face — the visitor's own quota —
     whether the world moved. Steady state costs ZERO api reads; a
     moved pulse pays exactly one; presence holds the gate open
     (editor freshness is clock-run, not write-run); pulse weather is
     weather. */
  gas.handle({ action: 'add', slug: 'pulsy',
    snym: 'ann', usid: 'usid-pulsy-ann' });
  const dGate = await makePage('/pulsy?api=' + API_URL);
  const gateDoc = dGate.window.document;
  await until(() => row(gateDoc, 'ann')
    && !gateDoc.getElementById('status').classList.contains('stale'));
  // slug-scoped: earlier scenes' pages are still alive on their own
  // 5s intervals, and an unscoped count is wall-clock roulette
  const stateCount = () => apiCalls.filter((c) =>
    c.action === 'state' && c.slug === 'pulsy').length;
  let statesBefore = stateCount();
  let pulsesBefore = pulseHits;
  setVisibility(dGate, 'hidden');
  setVisibility(dGate, 'visible');
  await sleep(60);
  ok(pulseHits > pulsesBefore && stateCount() === statesBefore,
     'a no-news poll asks the CSV pulse and spends NO api read');
  ok(!gateDoc.getElementById('status').classList.contains('stale'),
     'a matching pulse CONFIRMS the picture: no gray, no gavel');
  gas.handle({ action: 'add', slug: 'pulsy', snym: 'bo',
               usid: 'usid-pulsy-bo' });  // news lands server-side
  statesBefore = stateCount();
  setVisibility(dGate, 'hidden');
  setVisibility(dGate, 'visible');
  await until(() => row(gateDoc, 'bo') !== null);
  ok(stateCount() === statesBefore + 1,
     'a moved pulse pays exactly ONE state read, and the news is on'
     + ' the ledger');
  /* OWN-ONLY PRESENCE AND THE PULSE GATE.
     Replicata: open this page's own blub editor, let its start beat
     land, then keep beating. Expectata: ARRIVING at the desk is news
     and costs exactly one state read; every renewal after it is FREE,
     the ticks asking only the public pulse. Own presence cannot age
     any UI this page displays.
     Resultata, two pre-fixes both retired here: first, once the
     snapshot held this device's own editor, every tick bypassed the
     pulse and spent an API read; then, until 2026-08-12, every
     renewal beat bumped the GLOBAL pulse, so the ticks went on paying
     forever — and so did every other client of every other auction. */
  const ownPoll = dGate.window.__intervals.find((i) => i.ms === 5000);
  const ownBeats = () => apiCalls.filter((c) =>
    c.action === 'editing' && c.slug === 'pulsy' && !c.stop).length;
  gateDoc.getElementById('desctoggle').click();
  await until(() => ownBeats() > 0);
  const ownBeat = dGate.window.__intervals.find((i) => i.ms === 10000);
  statesBefore = stateCount();
  ownPoll.fn();
  await until(() => stateCount() === statesBefore + 1);
  const startStates = stateCount();
  pulsesBefore = pulseHits;
  ownPoll.fn();
  await until(() => pulseHits > pulsesBefore);
  await sleep(60);
  const calmAfterStart = stateCount() === startStates;
  // ...and now beat, and beat again: a heartbeat is not news, so the
  // ticks between them never leave the public pulse
  for (const beat of [1, 2]) {
    const beatsBefore = ownBeats();
    ownBeat.fn();
    await until(() => ownBeats() === beatsBefore + 1);
    pulsesBefore = pulseHits;
    ownPoll.fn();
    await until(() => pulseHits > pulsesBefore);
    await sleep(60);
  }
  ok(calmAfterStart && stateCount() === startStates,
     'arriving at the desk costs ONE state read; every renewal beat'
       + ' after it is free — steady-state editing spends nothing on'
       + " the owner's quota, here or in any other auction");
  const ownStops = apiCalls.filter((c) =>
    c.action === 'editing' && c.slug === 'pulsy' && c.stop).length;
  gateDoc.getElementById('descdiscard').click();
  await until(() => apiCalls.filter((c) =>
    c.action === 'editing' && c.slug === 'pulsy' && c.stop).length
      === ownStops + 1);
  // presence holds the gate open: an editor aging OUT writes
  // nothing, so only a real state read can ever calm the pencil
  gas.handle({ action: 'editing', slug: 'pulsy',
               dvid: 'dev-rival-pulse', usid: '', anym: '' });
  setVisibility(dGate, 'hidden');
  setVisibility(dGate, 'visible');
  await until(() =>
    gateDoc.getElementById('desc').classList.contains('scribbling'));
  statesBefore = stateCount();
  setVisibility(dGate, 'hidden');
  setVisibility(dGate, 'visible');
  await sleep(60);
  ok(stateCount() === statesBefore + 1,
     'while ANYONE is at the desk every tick reads state, matching'
     + ' pulse or not: presence freshness is clock-run');
  // ...and the aging-OUT of that editor is exactly the case the open
  // gate exists for: expire the blip by hand (no write, no pulse
  // bump) — the presence condition alone must discover the calm
  gas.__ss.sheets.devices.data.forEach((r) => {
    if (r[0] === 'dev-rival-pulse') r[6] = '2020-01-01T00:00:00.000Z';
  });
  const expiryStates = stateCount();
  setVisibility(dGate, 'hidden');
  setVisibility(dGate, 'visible');
  await until(() => !gateDoc.getElementById('desc')
    .classList.contains('scribbling'));
  ok(true, 'the pencil calms though nothing bumped the pulse: the'
     + ' presence condition carried the aging-out home');
  ok(stateCount() === expiryStates + 1,
     'a rival aging out still forces the state read that calms the pencil');
  // pulse weather: gray + console + NO fallback api read (a silent
  // fallback would re-spend the quota the pulse exists to guard)
  pulseDown = true;
  const pulseWarns = dGate.window.__warns;
  statesBefore = stateCount();
  setVisibility(dGate, 'hidden');
  setVisibility(dGate, 'visible');
  await sleep(60);
  ok(stateCount() === statesBefore
     && gateDoc.getElementById('banner').hidden
     && gateDoc.getElementById('status').classList.contains('stale')
     && pulseWarns.some((w) => w.includes('ERROR2159')),
     'pulse weather: the ledger grays, the console holds the detail'
     + ' (ERROR2159), no banner, and NO silent fallback api read');
  pulseDown = false;

  /* --- 1c3c0. hiding during the pulse starts no state API call ----------
     Replicata: news bumps the public pulse; a visible poll asks for that
     pulse, then the tab hides before the delayed CSV response arrives.
     Expectata: the changed pulse starts no state API call while
     hidden; returning visible performs and adopts exactly one state API call.
     Resultata pre-fix: the changed pulse fell through to a hidden state
     GET whose response was discarded, then visible return spent another. */
  gas.handle({ action: 'add', slug: 'midpulsehide', snym: 'ann',
    usid: 'usid-midpulsehide-ann' });
  const dMidPulse = await makePage('/midpulsehide?api=' + API_URL);
  const midDoc = dMidPulse.window.document;
  const midPoll = dMidPulse.window.__intervals.find((i) => i.ms === 5000);
  const midStates = () => apiCalls.filter((c) =>
    c.action === 'state' && c.slug === 'midpulsehide').length;
  gas.handle({ action: 'add', slug: 'midpulsehide', snym: 'bo',
    usid: 'usid-midpulsehide-bo' });
  let releasePulse;
  pulseWait = new Promise((resolve) => { releasePulse = resolve; });
  const midBefore = midStates();
  const midPulses = pulseHits;
  midPoll.fn();
  ok(pulseHits === midPulses + 1,
     'the mid-pulse fixture holds this page inside its public CSV fetch');
  setVisibility(dMidPulse, 'hidden');
  pulseWait = Promise.resolve();
  releasePulse();
  await sleep(60);
  const hiddenMidPulseReadNothing = midStates() === midBefore
    && row(midDoc, 'bo') === null;
  setVisibility(dMidPulse, 'visible');
  await until(() => row(midDoc, 'bo') !== null);
  ok(hiddenMidPulseReadNothing && midStates() === midBefore + 1,
     'a changed pulse landing hidden starts no state API call; visible'
       + ' return starts and adopts exactly one');
  dMidPulse.window.close();

  /* --- 1c3c1. the cadence never feeds its own trailing loop --------------
     Replicata: an ordinary five-second tick starts a slow N+1 read; N+2
     lands after that read snapshots, and the next timer tick arrives while
     it is still in flight. Expectata: the overlapping cadence tick is
     dropped, exactly as before refresh coalescing; N+2 waits for the next
     ordinary cadence instead of feeding an unbounded back-to-back loop.
     Resultata pre-fix: every slow read queued another, so latency at or over
     the cadence could keep the API loop running without a resting beat. */
  gas.handle({ action: 'add', slug: 'timerdrop', snym: 'ann',
    usid: 'usid-timerdrop-ann' });
  const dTimerDrop = await makePage('/timerdrop?api=' + API_URL);
  const timerDoc = dTimerDrop.window.document;
  const timerPoll = dTimerDrop.window.__intervals.find((i) => i.ms === 5000);
  const timerStates = () => apiCalls.filter((c) =>
    c.action === 'state' && c.slug === 'timerdrop').length;
  gas.handle({ action: 'add', slug: 'timerdrop', snym: 'bo',
    usid: 'usid-timerdrop-bo' });
  mockDelay = 100;
  const timerBefore = timerStates();
  timerPoll.fn();
  await until(() => timerStates() === timerBefore + 1);
  gas.handle({ action: 'add', slug: 'timerdrop', snym: 'cy',
    usid: 'usid-timerdrop-cy' });
  timerPoll.fn();
  await sleep(160);
  ok(timerStates() === timerBefore + 1 && row(timerDoc, 'cy') === null,
     'a timer tick overlapping a slow refresh is dropped; it cannot feed'
       + ' a perpetual trailing loop');
  mockDelay = 0;
  timerPoll.fn();
  await until(() => row(timerDoc, 'cy') !== null);
  ok(timerStates() === timerBefore + 2,
     'the next ordinary cadence reads and adopts news that landed during'
       + ' the earlier in-flight refresh');
  dTimerDrop.window.close();

  /* --- 1c3c2. queued work waits out a second hide ------------------------
     Replicata: a visible-return refresh is queued behind a slow read, then
     the page hides again before that first response lands. Expectata: the
     first hidden landing is ignored and its queued follower stays queued;
     no new read starts hidden, and the next visible return spends exactly
     one fresh read. Resultata pre-fix: the drain loop launched its follower
     while hidden and discarded that response too. */
  gas.handle({ action: 'add', slug: 'rehidequeue', snym: 'ann',
    usid: 'usid-rehidequeue-ann' });
  const dRehide = await makePage('/rehidequeue?api=' + API_URL);
  const rehideDoc = dRehide.window.document;
  const rehideStates = () => apiCalls.filter((c) =>
    c.action === 'state' && c.slug === 'rehidequeue').length;
  gas.handle({ action: 'add', slug: 'rehidequeue', snym: 'bo',
    usid: 'usid-rehidequeue-bo' });
  mockDelay = 100;
  const rehideBefore = rehideStates();
  setVisibility(dRehide, 'hidden');
  setVisibility(dRehide, 'visible');
  await until(() => rehideStates() === rehideBefore + 1);
  gas.handle({ action: 'add', slug: 'rehidequeue', snym: 'cy',
    usid: 'usid-rehidequeue-cy' });
  setVisibility(dRehide, 'hidden');
  setVisibility(dRehide, 'visible');
  setVisibility(dRehide, 'hidden');
  await sleep(160);
  ok(rehideStates() === rehideBefore + 1
       && row(rehideDoc, 'bo') === null && row(rehideDoc, 'cy') === null,
     'queued refresh work starts no read while the page is hidden');
  mockDelay = 0;
  setVisibility(dRehide, 'visible');
  await until(() => row(rehideDoc, 'cy') !== null);
  ok(rehideStates() === rehideBefore + 2,
     'the next visible return spends exactly one fresh read for the queued'
       + ' work and adopts its newest snapshot');
  dRehide.window.close();

  /* --- 1c3d. one refresh waits behind the refresh in flight ------------
     Replicata: a slow poll snapshots version N+1; while it travels, N+2
     lands and returning to the tab requests another refresh. Expectata:
     all overlapping requests coalesce into one trailing refresh, which
     adopts N+2 before the ordinary five-second tick. Resultata pre-fix:
     the return refresh was dropped and N+1 stood for another cadence. */
  gas.handle({ action: 'add', slug: 'refreshtail', snym: 'ann',
    usid: 'usid-refreshtail-ann' });
  const dRefreshTail = await makePage('/refreshtail?api=' + API_URL);
  const tailStates = () => apiCalls.filter((c) =>
    c.action === 'state' && c.slug === 'refreshtail').length;
  gas.handle({ action: 'add', slug: 'refreshtail', snym: 'bo',
    usid: 'usid-refreshtail-bo' });
  mockDelay = 100;
  const tailBefore = tailStates();
  setVisibility(dRefreshTail, 'hidden');
  setVisibility(dRefreshTail, 'visible');
  await until(() => tailStates() > tailBefore);
  gas.handle({ action: 'add', slug: 'refreshtail', snym: 'cy',
    usid: 'usid-refreshtail-cy' });
  setVisibility(dRefreshTail, 'hidden');
  setVisibility(dRefreshTail, 'visible');
  await sleep(300);
  const trailingRefreshLanded =
    row(dRefreshTail.window.document, 'cy') !== null
    && tailStates() === tailBefore + 2;
  mockDelay = 0;
  dRefreshTail.window.close();

  /* --- 1c3e. a visible read that lands hidden stays unwitnessed --------
     Replicata: a visible refresh fetches the reveal, then the tab hides
     before its response lands. Expectata: hidden time adopts nothing and
     consumes no ceremony; returning performs the queued/fresh read and
     witnesses the reveal. Resultata pre-fix: the hidden response rendered
     the reveal and spent the one-shot ceremony into the void. */
  gas.handle({ action: 'add', slug: 'landhidden', snym: 'ann',
    usid: 'usid-landhidden-ann' });
  gas.handle({ action: 'add', slug: 'landhidden', snym: 'bo',
    usid: 'usid-landhidden-bo' });
  gas.handle({ action: 'bid', slug: 'landhidden', snym: 'ann',
    usid: 'usid-landhidden-ann', xbid: 'a' });
  gas.handle({ action: 'bid', slug: 'landhidden', snym: 'bo',
    usid: 'usid-landhidden-bo', xbid: 'b' });
  const dLandHidden = await makePage('/landhidden?api=' + API_URL);
  const hiddenStates = () => apiCalls.filter((c) =>
    c.action === 'state' && c.slug === 'landhidden').length;
  gas.handle({ action: 'reveal', slug: 'landhidden' });
  mockDelay = 100;
  const hiddenBefore = hiddenStates();
  setVisibility(dLandHidden, 'hidden');
  setVisibility(dLandHidden, 'visible');
  await until(() => hiddenStates() > hiddenBefore);
  setVisibility(dLandHidden, 'hidden');
  await sleep(160);
  const hiddenLandingSlept =
    !dLandHidden.window.document.getElementById('status')
      .classList.contains('revealed')
    && !dLandHidden.window.document.getElementById('status')
      .classList.contains('ceremony');
  setVisibility(dLandHidden, 'visible');
  await sleep(160);
  const visibleLandingWitnessed =
    dLandHidden.window.document.getElementById('status')
      .classList.contains('revealed')
    && dLandHidden.window.document.getElementById('status')
      .classList.contains('ceremony');
  mockDelay = 0;
  dLandHidden.window.close();

  ok(hiddenLandingSlept && visibleLandingWitnessed,
     'a visible refresh landing hidden adopts nothing; the return'
     + ' refresh witnesses the reveal and owns its ceremony');
  ok(trailingRefreshLanded,
     'an in-flight refresh coalesces later requests into exactly one'
     + ' trailing refresh before the ordinary poll cadence');

  /* --- 1c4. THE CHRONICLE: the console narrates the ledger's story -----
     Replicata: debug any hallway session by opening the console.
     Expectata (dreev's spec, 2026-07-20): a transaction log in the
     app's own glyphs — boot names the build; arrival tables the
     roster as found; then one line per observed change (+ @join,
     − @leave, @old → @new, '@who: bid #n', ★ claim, ✎ description,
     🎉 revealed with the unmasked results tabled); this page's own
     writes announce themselves as '(actor) → deed' when SENT and
     narrate like everything else when their settle becomes table
     truth; refusals log ✗ with the server's words. One differ at the
     one adoption seam — an unchanged snapshot logs NOTHING, so the
     5s poll stays silent. Resultata pre-fix: a silent console. */
  gas.handle({ action: 'add', slug: 'diary',
    snym: 'ann', usid: 'usid-diary-ann' });
  const dDiary = await makePage('/diary?api=' + API_URL);
  const diaryDoc = dDiary.window.document;
  const logs = dDiary.window.__logs;
  const has = (s) => logs.some((l) => typeof l === 'string'
    && l.includes(s));
  const jog = async () => {  // force an immediate poll: hide + return
    setVisibility(dDiary, 'hidden');
    setVisibility(dDiary, 'visible');
    await sleep(120);
  };
  await until(() => row(diaryDoc, 'ann') !== null);
  ok(logs[0] === 'tauction '
       + diaryDoc.querySelector('.version').textContent,
     'boot names the build (dreev hand-bumps it; "which version am I'
     + ' looking at" is question zero)');
  ok(has('· /diary') && logs.some((l) => Array.isArray(l)
       && l.some((r) => r.who === '@ann')),
     'arrival: the auction named, the roster tabled as found');
  addName(dDiary, 'me');
  await until(() => row(diaryDoc, 'me') && drained(dDiary));
  ok(has('→ add @me'),
     'an outbound write announces itself at the send');
  ok(has('+ @me'),
     '...and narrates like any other change when its settle becomes'
     + ' table truth');
  gas.handle({ action: 'add', slug: 'diary',
    snym: 'bob', usid: 'usid-diary-bob' });
  gas.handle({ action: 'add', slug: 'diary',
    snym: 'tmp', usid: 'usid-diary-tmp' });
  await jog();
  ok(has('+ @bob') && has('+ @tmp'),
     'remote joins narrate on the poll that shows them');
  row(diaryDoc, 'tmp').querySelector('.x').click();
  await until(() => has('− @tmp'));  // a removal wears no busy sign
                                     // (its row is already gone), so
                                     // the narration IS the settle
  ok(has('→ remove') && has('− @tmp'),
     'a removal: announced outbound, narrated at the settle');
  renameTo(dDiary, 'bob', 'rob');
  await until(() => row(diaryDoc, 'rob') && drained(dDiary));
  ok(has('→ rename → @rob') && has('@bob → @rob'),
     'a rename narrates as old → new');
  const warned = (s) => dDiary.window.__warns.some((w) => w.includes(s));
  const renPosts = () => apiCalls.filter((c) => c.action === 'rename'
    && c.slug === 'diary').length;
  const renBefore = renPosts();
  renameTo(dDiary, 'rob', 'ann');  // ann is live: the LOCAL guard
  await sleep(30);
  ok(warned('✗ ' + STR.nameTakenBanner) && renPosts() === renBefore,
     'even a client-side refusal warns ✗ — every bannered error, from'
     + ' ANY path, reaches the chronicle (structurally: banner()'
     + ' itself warns, so no site can forget)');
  gas.handle({ action: 'bid', slug: 'diary',
    snym: 'ann', usid: 'usid-diary-ann', xbid: 'aa' });
  await jog();
  ok(has('@ann: bid #1'), "a bid narrates by owner and ordinal —"
     + ' never its sealed text');
  typeBid(dDiary, 'mm');  // (the fresh add already auto-claimed me)
  submitBid(dDiary);
  await settled(dDiary);
  ok(has('→ bid @me') && has('@me: bid #1'),
     'your own xbid: announced at the send, narrated at the settle');
  ok(has('★ @me'),
     "the bid's registered claim narrates too (★ = taken, as on the"
     + ' ledger)');
  gas.handle({ action: 'bid', slug: 'diary',
    snym: 'ann', usid: 'usid-diary-ann', xbid: 'aaa' });
  await jog();
  ok(has('@ann: bid #2'), 're-bids narrate by their bumped ordinal');
  gas.handle({ action: 'add', slug: 'diary',
    snym: 'zed', usid: 'usid-diary-zed-remote' });
  addName(dDiary, 'zed');  // the 2d2 race: this page loses, quietly
  await until(() => row(diaryDoc, 'zed')
    && row(diaryDoc, 'zed').dataset.usid === 'usid-diary-zed-remote'
    && drained(dDiary));
  ok(diaryDoc.getElementById('banner').hidden && has('+ @zed'),
     'a lost add race converges quietly: one + entry, no error — the'
     + ' loser is an ordinary latecomer (dreev 2026-07-21)');
  gas.handle({ action: 'add', slug: 'diary',
    snym: 'kim', usid: 'usid-diary-kim' });
  renameTo(dDiary, 'rob', 'kim');  // stale roster: the local guard is
                                   // blind, the server refuses
  await until(() => !diaryDoc.getElementById('banner').hidden);
  await until(() => row(diaryDoc, 'rob') && drained(dDiary));
  ok(warned('✗ ' + STR.nameTakenBanner) && row(diaryDoc, 'rob') !== null,
     "a server refusal warns ✗ with the refusal's words (a rename onto"
     + ' a live label is a real error: the requested CHANGE did not'
     + ' happen — unlike the add race)');
  const quiet = logs.length;
  await jog();
  ok(logs.length === quiet,
     'an unchanged snapshot narrates NOTHING: the 5s poll is silent'
     + ' by construction');
  const base = gas.handle({ action: 'state', slug: 'diary' });
  gas.handle({ action: 'describe', slug: 'diary',
    blub: 'de rebus emptis', base: base.bver });
  await jog();
  ok(has('✎ description (15 chars)'),
     'a description edit narrates its new length, not its text');
  gas.handle({ action: 'bid', slug: 'diary',
    snym: 'rob', usid: 'usid-diary-bob', xbid: 'rr' });
  gas.handle({ action: 'bid', slug: 'diary',
    snym: 'zed', usid: 'usid-diary-zed-remote', xbid: 'zz' });
  gas.handle({ action: 'bid', slug: 'diary',
    snym: 'kim', usid: 'usid-diary-kim', xbid: 'kk' });
  gas.handle({ action: 'reveal', slug: 'diary' });
  await jog();
  ok(has('@rob: bid #1') && has('@zed: bid #1') && has('🎉 revealed'),
     'the finale narrates: the last bids in, then the latch');
  ok(logs.some((l) => Array.isArray(l)
       && l.some((r) => r.who === '@rob' && r.bid === 'rr')),
     'the unmasked results land as a table — public now, so the'
     + ' console may finally say them');

  /* --- 1d. tab in the typed name is NAVIGATION, like everywhere --------
     [FLIPPED 2026-07-27, dreev: "we don't ever want commit-on-tab
     anymore. consistency." — the last Tab-commit dies. The old
     name-tab-describe flow (his 2026-07-18 ask) survives by
     convention instead: Enter commits, the committed name DISABLES
     its field, and native Tab then lands in the description because
     it is the page's first enabled field.] */
  const dTabName = await makePage('/?api=' + API_URL);
  const tabDoc = dTabName.window.document;
  const tabProbes = () => apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'tabflow2').length;
  type(dTabName, 'slug', 'tabflow2');
  const tabUneaten = tabDoc.getElementById('slug').dispatchEvent(
    new dTabName.window.KeyboardEvent('keydown',
      { key: 'Tab', bubbles: true, cancelable: true }));
  await sleep(80);
  ok(tabUneaten
     && dTabName.window.location.pathname === '/'
     && !tabDoc.getElementById('slug').disabled
     && tabDoc.getElementById('slug').value === 'tabflow2'
     && tabProbes() === 0,
     'tab in the auction name commits NOTHING, uneaten — it moves'
     + ' focus like Tab should; the typed name just waits');
  commitName(dTabName);  // Enter is the one gesture
  await until(() => dTabName.window.location.pathname === '/tabflow2');
  await sleep(20);
  ok(tabDoc.getElementById('slug').disabled
     && !tabDoc.getElementById('descedit').disabled,
     'Enter commits and stones the name field, leaving the'
     + ' description as the first enabled field — native Tab now'
     + ' does the old name-tab-describe carry by convention');

  /* --- 1e. a thinking pause mid-name commits NOTHING -------------------
     Replicata (dreev, 2026-07-18, mid-whack-a-mole): start typing
     the auction name, pause to think longer than any debounce, keep
     typing. Resultata pre-fix: a 500ms timer committed the half-
     typed name and froze the field — locked out of your own auction
     name mid-word, irreversibly (names are chosen once). Expectata:
     an IRREVERSIBLE commit rides ONE deliberate gesture — Enter —
     never a clock, never Tab (navigation), and deliberately not
     even blur: a stray tap elsewhere must not commit half a name
     either. Typed text just waits in the live field. */
  const dPause = await makePage('/?api=' + API_URL);
  const pauseDoc = dPause.window.document;
  // other pages keep polling their own auctions; only probes for the
  // names typed HERE would betray a timer
  const pizProbes = () => apiCalls.filter((c) => c.action === 'state'
    && (c.slug === 'piz' || c.slug === 'pizzanight')).length;
  type(dPause, 'slug', 'piz');
  await sleep(900);  // the fatal thinking pause, well past 500ms
  ok(dPause.window.location.pathname === '/'
     && !pauseDoc.getElementById('slug').disabled
     && pizProbes() === 0,
     'a mid-name pause commits nothing, freezes nothing, and sends'
     + ' NOTHING: no timer, not even a speculative probe');
  type(dPause, 'slug', 'pizzanight');  // the thought completes
  pauseDoc.getElementById('slug').dispatchEvent(
    new dPause.window.Event('blur'));
  await sleep(100);
  ok(dPause.window.location.pathname === '/'
     && !pauseDoc.getElementById('slug').disabled
     && pauseDoc.getElementById('slug').value === 'pizzanight'
     && pizProbes() === 0,
     'BLUR commits nothing here either (since 2026-07-27, nowhere):'
     + ' wandering off must not irreversibly name the auction');
  commitName(dPause);
  await until(() => dPause.window.location.pathname === '/pizzanight');
  // [amended for the 2026-12-01 designer round, item T, dreev-approved:
  // the commit's visible change is the name standing as the page's
  // nameplate; was the label's tip flipping]
  ok(pauseDoc.getElementById('slug').disabled
     && pauseDoc.getElementById('nameplate')?.textContent === 'pizzanight',
     'Enter commits deliberately: the name takes, the field freezes,'
     + ' the name stands as the nameplate');

  /* --- 1f. the tab wears the auction's name and its state of play ------
     Replicata: open /alpha and /beta in two tabs, bid in both, come
     back later to reveal one. Expectata: the tab bar itself tells
     the auctions apart — the auction's own name leads the title —
     and a glyph tells the state of play, dreev's ruled quadruple
     (2026-07-20): waiting on bidders, everyone-waiting-on-YOU (the
     standout: you are the blocker), all-in-awaiting-the-press, and
     revealed. The unnamed page rests on the HTML's static title.
     Resultata pre-fix: every tab read the static "tauction". */
  const dBareTitle = await makePage('/?api=' + API_URL);
  ok(dBareTitle.window.document.title === 'tauction',
     "the unnamed page keeps the HTML's static title");
  gas.handle({ action: 'add', slug: 'titular',
    snym: 'ann', usid: 'usid-titular-ann' });
  gas.handle({ action: 'add', slug: 'titular',
    snym: 'bo', usid: 'usid-titular-bo' });
  gas.handle({ action: 'bid', slug: 'titular',
    snym: 'ann', usid: 'usid-titular-ann', xbid: 'a' });
  gas.handle({ action: 'bid', slug: 'titular',
    snym: 'bo', usid: 'usid-titular-bo', xbid: 'b' });
  const dTitle = await makePage('/titular?api=' + API_URL);
  const titleDoc = dTitle.window.document;
  await until(() => !titleDoc.getElementById('status')
    .classList.contains('stale'));
  ok(titleDoc.title === STR.tabTitle(STR.readyGlyph, 'titular'),
     'all bids in, unrevealed: the tab offers the press (ready is the'
     + ' state that calls SOMEONE back), got '
     + JSON.stringify(titleDoc.title));
  gas.handle({ action: 'reveal', slug: 'titular' });  // from elsewhere
  await until(() => titleDoc.getElementById('status')
    .classList.contains('revealed'));
  ok(titleDoc.title === STR.tabTitle(STR.revealedGlyph, 'titular'),
     'the reveal flips the tab glyph: done auctions are tellable from'
     + ' the tab bar');
  // the cached instant paint titles the tab too, before the live
  // fetch lands (the same never-flash-blank promise as the roster)
  const seededTitle = gas.handle({ action: 'state', slug: 'titular' });
  mockDelay = 400;
  const dWarmTitle = await makePage('/titular?api=' + API_URL, (win) =>
    win.localStorage.setItem('tauction-state:titular',
      JSON.stringify(seededTitle)));
  ok(dWarmTitle.window.document.title
       === STR.tabTitle(STR.revealedGlyph, 'titular'),
     'a returning browser titles the tab from the cached paint,'
     + ' before the live fetch lands');
  mockDelay = 0;
  // the typed-name road runs through switchAuction, not init
  const dTypedTitle = await makePage('/?api=' + API_URL);
  type(dTypedTitle, 'slug', 'titulus');
  commitName(dTypedTitle);
  await until(() =>
    dTypedTitle.window.location.pathname === '/titulus');
  ok(dTypedTitle.window.document.title
       === STR.tabTitle(STR.waitingGlyph, 'titulus'),
     'the typed-name road titles the tab the instant the name takes'
     + ' (empty roster: plain waiting)');
  // a solo roster is never "everyone waiting on you": nobody's there
  // to wait — the ⭐ needs at least one actual waiter
  const dSolo = await makePage('/solome?api=' + API_URL);
  addName(dSolo, 'me');
  await until(() => drained(dSolo));
  ok(dSolo.window.document.title === STR.tabTitle(STR.waitingGlyph, 'solome'),
     'alone on the roster, bidless: waiting, never the ⭐');

  /* --- 1f2. the hidden tab: the minute peek, title-only ----------------
     Replicata: join /peekaboo, background the tab, and let the others
     bid — then reveal — while you're away. Expectata (dreev's ruling
     + Sol's title-only law): a hidden tab spends one bare state GET a
     minute on its TITLE alone — ⭐ when the missing bid is yours, 🔓
     when all are in, 🎉 at the latch (where peeking retires forever)
     — while ingesting NOTHING, so the witnessed-reveal ceremony law
     holds: returning to the tab refreshes at once and the party fires
     THEN, seen. Resultata pre-fix: hidden tabs were fully silent and
     a returning glance waited out the poll interval. */
  gas.handle({ action: 'add', slug: 'peekaboo',
    snym: 'ann', usid: 'usid-peekaboo-ann' });
  const dPeek = await makePage('/peekaboo?api=' + API_URL);
  const peekDoc = dPeek.window.document;
  ok(peekDoc.title === STR.tabTitle(STR.waitingGlyph, 'peekaboo'),
     'a spectator over a bidless pair-less roster: plain waiting');
  addName(dPeek, 'me');
  await until(() => row(peekDoc, 'me') && drained(dPeek));
  const peek = dPeek.window.__intervals.find((i) => i.ms === 60000);
  ok(peek !== undefined,
     'the hidden peek is registered at its explicit minute cadence'
     + ' (never outsourced to browser throttling heuristics)');
  const peekCalls = () => apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'peekaboo').length;
  setVisibility(dPeek, 'hidden');
  gas.handle({ action: 'bid', slug: 'peekaboo',
    snym: 'ann', usid: 'usid-peekaboo-ann', xbid: 'a' });
  peek.fn();
  await sleep(150);
  ok(peekDoc.title === STR.tabTitle(STR.yourMoveGlyph, 'peekaboo'),
     'everyone has bid but YOU: the tab bar says so while you are'
     + ' away — the standout state (dreev), got '
     + JSON.stringify(peekDoc.title));
  ok(!row(peekDoc, 'ann').classList.contains('has-bid')
     && !peekDoc.getElementById('status').classList.contains('stale'),
     "the peek is title-ONLY: ann's bid is NOT ingested and the box"
     + ' is untouched — never-clobber sleeps until the tab is looked at');
  const mePid = usidOf(gas.handle({ action: 'state', slug: 'peekaboo' }),
                      'me');
  gas.handle({ action: 'bid', slug: 'peekaboo',
    snym: 'me', usid: mePid, xbid: 'b' });  // you, from your phone
  peek.fn();
  await sleep(150);
  ok(peekDoc.title === STR.tabTitle(STR.readyGlyph, 'peekaboo'),
     'all in: the hidden tab offers the press');
  gas.handle({ action: 'reveal', slug: 'peekaboo' });
  peek.fn();
  await sleep(150);
  ok(peekDoc.title === STR.tabTitle(STR.revealedGlyph, 'peekaboo'),
     'the latch reaches the hidden title');
  ok(!peekDoc.getElementById('status').classList.contains('revealed')
     && dPeek.window.__confettiCalls.length === 0,
     'but the reveal is NOT witnessed hidden: no flip, no ceremony —'
     + ' the party waits for a viewer');
  const latched = peekCalls();
  peek.fn();
  await sleep(150);
  ok(peekCalls() === latched,
     'peeking retires forever at the latch: a revealed auction has no'
     + ' further news');
  setVisibility(dPeek, 'visible');
  await until(() =>
    peekDoc.getElementById('status').classList.contains('revealed'));
  ok(peekDoc.getElementById('status').classList.contains('just-revealed')
     && peekDoc.title === STR.tabTitle(STR.revealedGlyph, 'peekaboo'),
     'returning WITNESSES the reveal: the tada lights on the glance,'
     + ' not into the void');
  await until(() => dPeek.window.__confettiCalls.length >= 1);
  ok(dPeek.window.__confettiCalls.length >= 1,
     "...and the strike's money flies for the returned viewer");

  /* --- 1f2b. a stale hidden peek cannot relatch a reborn page -----------
     Replicata: a hidden title peek snapshots a revealed round; while that
     response travels, the round is archived and the visible return refresh
     adopts its fresh unrevealed rebirth before the old peek lands.
     Expectata: the old peek yields after a newer snapshot is adopted, even
     if the page hides again before it lands, so the reborn page still
     peeks. Resultata pre-fix: the stale peek relatched seenRevealed and
     silenced the new round's hidden title forever. */
  gas.handle({ action: 'add', slug: 'peekrebirth', snym: 'ann',
    usid: 'usid-peekrebirth-ann' });
  gas.handle({ action: 'add', slug: 'peekrebirth', snym: 'bo',
    usid: 'usid-peekrebirth-bo' });
  gas.handle({ action: 'bid', slug: 'peekrebirth', snym: 'ann',
    usid: 'usid-peekrebirth-ann', xbid: 'a' });
  gas.handle({ action: 'bid', slug: 'peekrebirth', snym: 'bo',
    usid: 'usid-peekrebirth-bo', xbid: 'b' });
  const dPeekRebirth = await makePage('/peekrebirth?api=' + API_URL);
  const peekRebirthDoc = dPeekRebirth.window.document;
  const peekRebirth = dPeekRebirth.window.__intervals.find(
    (i) => i.ms === 60000);
  const peekRebirthCalls = () => apiCalls.filter((c) =>
    c.action === 'state' && c.slug === 'peekrebirth').length;
  setVisibility(dPeekRebirth, 'hidden');
  gas.handle({ action: 'reveal', slug: 'peekrebirth' });
  mockDelay = 300;
  peekRebirth.fn();
  await until(() => peekRebirthCalls() === 2);
  gas.handle({ action: 'archive', slug: 'peekrebirth' });
  mockDelay = 50;
  setVisibility(dPeekRebirth, 'visible');
  await until(() => row(peekRebirthDoc, 'ann') === null);
  setVisibility(dPeekRebirth, 'hidden');
  await sleep(320);
  mockDelay = 0;
  const rebornPeekBefore = peekRebirthCalls();
  peekRebirth.fn();
  await sleep(60);
  ok(peekRebirthCalls() === rebornPeekBefore + 1
       && peekRebirthDoc.title
         === STR.tabTitle(STR.waitingGlyph, 'peekrebirth'),
     'an overtaken stale peek cannot relatch the archived round; the'
       + ' reborn page keeps its hidden title peek');
  dPeekRebirth.window.close();

  /* --- 1f3. returning to a tab refreshes AT ONCE -----------------------
     Replicata: background a tab inside its first poll interval, then
     return to it. Expectata: the glance meets a fresh fetch
     immediately, not up-to-POLL_MS-stale state; and the visible-tab
     peek gate holds (the minute cadence belongs to hidden tabs
     alone). Both pinned inside the first interval's 5s dead zone, so
     no poll tick can confound the counts. */
  const dRet = await makePage('/retvisit?api=' + API_URL);
  const retCalls = () => apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'retvisit').length;
  const retBoot = retCalls();
  ok(retBoot === 1, 'one boot fetch, no poll tick yet: the dead zone'
     + ' holds (got ' + retBoot + ')');
  dRet.window.__intervals.find((i) => i.ms === 60000).fn();
  await sleep(150);
  ok(retCalls() === 1,
     'a visible tab never peeks: the minute cadence is hidden-only');
  // Earlier scenes deliberately leave live editors drumming. Align this
  // page to their sheet-wide pulse before asserting the no-news return.
  const retState = () => JSON.parse(dRet.window.localStorage
    .getItem('tauction-state:retvisit'));
  const retAligned = () => retState().wver
    === gas.handle({ action: 'state', slug: 'retvisit' }).wver;
  await until(() => {
    const aligned = retAligned();
    if (!aligned) {
      setVisibility(dRet, 'hidden');
      setVisibility(dRet, 'visible');
    }
    return aligned;
  });
  const retStates = retCalls();
  const retPulses = pulseHits;
  setVisibility(dRet, 'hidden');
  setVisibility(dRet, 'visible');
  await sleep(300);
  ok(pulseHits > retPulses && retCalls() === retStates,
     'becoming visible confirms at once — the pulse leg answers the'
     + ' glance immediately (and owes no api read while the world'
     + ' stood still), no waiting out the poll');

  /* --- 2. alice sets up /tau and bids in place; her bid stays visible --- */
  dom = await makePage('/tau?api=' + API_URL);
  doc = dom.window.document;
  // [amended for the 2026-12-01 designer round, item T, dreev-approved:
  // the arrival's name stands as the nameplate in the committed-name
  // words; was the label's tip flipped to match]
  ok(doc.getElementById('slug').disabled
     && doc.getElementById('nameplate')?.textContent === 'tau'
     && doc.getElementById('nameplate')?.getAttribute('data-tip')
          === STR.nameStoneTip,
     'arriving by URL: the name is set in stone here too, standing as'
     + ' the nameplate in the committed-name words');
  type(dom, 'roster-input', 'Alice!');
  ok(doc.getElementById('roster-input').value === 'alice',
     'name sanitized while typing');
  addName(dom, 'alice');
  addName(dom, 'bob');
  await sleep(800);  // roster push debounce
  ok(tiles(doc).length === 2, 'roster of 2 -> two rows');
  ok(tiles(doc, '.has-bid').length === 0, 'both rows empty slots');
  ok(row(doc, 'alice').querySelector('.rename input').value === 'alice'
     && row(doc, 'bob').querySelector('.rename input').value === 'bob',
     'rows are named (in live name fields)');
  // [reworked 2026-07-17: typing an existing name now MEANS that
  // row (the hallway test); your own name = quietly nothing to do.
  // The red-ring objection lives on for HELD names — pinned in the
  // hallway section]
  addName(dom, 'alice');  // again!
  ok(doc.getElementById('roster-input').value === ''
     && !doc.getElementById('roster-input').classList.contains('error')
     && tiles(doc).length === 2,
     're-adding yourself clears quietly: nothing to do, nothing to'
     + ' object to');
  type(dom, 'roster-input', 'alicia');
  ok(!doc.getElementById('roster-input').classList.contains('error'),
     'typing withdraws the objection');
  doc.getElementById('roster-input').value = '';

  // her first add self-claimed (2j): row 0 is already hers
  ok(row(doc, 'bob').querySelector('.bid-card.slot')
     && !row(doc, 'bob').querySelector('.rebid'),
     "an empty card holds the space where bob's bid will land");
  // (subs superscript shelved 2026-07-15 for clutter; restore with the
  // commented code in app.js/style.css)
  // ok(tiles(doc)[0].querySelector('.tile-subs').textContent === '0',
  //    'submission counter reads 0 before bidding');
  /* THE BIDLESS CELL SAYS NOTHING (dreev's mobile report, 2026-08-11).
     Replicata: on a phone, tap any empty bid cell. Expectata: nothing
     summoned — the empty card already holds the space where the bid
     will land, and the padlock's tip names every straggler by name.
     Resultata pre-fix: "Awaiting bid..." parked under the finger until
     the next tap, because a tap makes compatibility hover events and
     the tip system — correctly — keeps a summoned tip readable. The
     lifetime was never the bug; being a tooltip host with nothing to
     say was. Pinned here for the pointer, and by story 5 for the thumb. */
  ok(hoverBid(dom, 'bob') === '',
     'a bidless cell is not a tooltip host: the empty card speaks for'
     + ' itself, so hovering it summons nothing');
  ok(doc.querySelector('#status .closed').textContent === '',
     'no Closed line while the auction lives');
  ok(doc.getElementById('seal'), 'seal-state badge present');
  ok(doc.getElementById('reveal').getAttribute('data-tip')
       === STR.waitingTip('alice' + STR.youTag + ' and bob'),
     'padlock tip NAMES the stragglers, tagging you as you');
  addName(dom, 'carol');
  await until(() => names(gas.handle({ action: 'state', slug: 'tau' })) === 'alice,bob,carol');
  ok(doc.getElementById('reveal').getAttribute('data-tip')
       === STR.waitingTip('alice' + STR.youTag + ', bob, and carol'),
     'three stragglers: Oxford comma and all');
  row(doc, 'carol').querySelector('.x').click();
  await until(() => names(gas.handle({ action: 'state', slug: 'tau' })) === 'alice,bob');
  ok(doc.getElementById('share') && doc.getElementById('help'),
     'share and help buttons present');
  ok(doc.getElementById('share-dlg') && doc.getElementById('help-dlg'),
     'share and help dialogs present');
  ok(doc.getElementById('help-dlg').textContent.includes(
       'Or just use it to play Schelling\u2019s coordination game.'),
     'help dialog carries the sealedbids text verbatim');
  ok(/^-?\d+ms$/.test(row(doc, 'bob').style.animationDelay),
     'empty rows phase-locked so poll rebuilds do not jump the fade'
     + ' (-0 stringifies to 0, hence the optional minus)');

  // her first add made her you (2j): her row is the editable one,
  // bob's leads with a claimable hollow star
  ok(dom.window.localStorage.getItem('tauction-snym') === 'alice',
     'the first add latched her name');
  ok(row(doc, 'alice').classList.contains('mine')
     && myEditor(doc), 'her row is hers, with an in-place editor');
  ok([...tiles(doc)].every((t) => t.querySelector('.x')
       && !t.querySelector('.x').disabled),
     'every row offers a live × while bidless');
  ok(myEditor(doc).placeholder === '' && myEditor(doc).value === '',
     'fresh editor: blank — the caret invites the bid, not words');
  ok(myEditor(doc).getAttribute('enterkeyhint') === 'send',
     "the mobile return key reads Send over the bid editor");
  ok(!doc.getElementById('status').classList.contains('unclaimed'),
     'someone is you now: the + row stops wearing the you-star');
  ok([...tiles(doc)].every((t) =>
       t.firstElementChild === t.querySelector('.tu')
       && !t.querySelector('.tile-name .tu'))
     && doc.querySelector('.addrow > .addmark')
     && doc.querySelector('.addrow > .fieldcol > .at-wrap'),
     'stars and + occupy the identity gutter, outside the participant'
     + ' fields');
  ok(row(doc, 'alice').querySelector('.tu').classList.contains('selected'),
     "your row's star is lit");
  ok(row(doc, 'alice').querySelector('.tu').getAttribute('aria-label')
       === '@alice'
     && row(doc, 'alice').querySelector('.tu')
          .getAttribute('aria-pressed') === 'true'
     && row(doc, 'bob').querySelector('.tu').getAttribute('aria-label')
       === '@bob'
     && row(doc, 'bob').querySelector('.tu')
          .getAttribute('aria-pressed') === 'false',
     'identity buttons name their participant and expose their toggle'
     + ' state');
  ok(row(doc, 'bob').querySelector('.tu')
     && !row(doc, 'bob').querySelector('.tu').disabled,
     'other bidless rows keep live stars (radio: one click to switch)');
  // (myAnym is defined below, at the locked pin — hoisted arrow fn
  // in const form is not hoisted, so derive inline here)
  ok(row(doc, 'alice').querySelector('.tu').getAttribute('data-tip')
       === STR.disclaimTip(STR.mysteryDevice + ' '
             + dom.window.navigator.language + ' in Portland, OR'
             + STR.orByTimezone + TZCITY),
     'your live star\u2019s disclaim tip names your own device blurb'
     + ' after "you"');

  submitBid(dom);  // empty: the field itself objects, inline
  ok(myEditor(doc).classList.contains('error')
     && doc.getElementById('banner').hidden,
     'an empty bid reddens the field itself — no banner for a local'
     + ' slip');
  typeBid(dom, 'three tacos');
  myEditor(doc).dispatchEvent(new dom.window.Event('input',
    { bubbles: true }));
  ok(!myEditor(doc).classList.contains('error'),
     'typing clears the objection');
  submitBid(dom);
  await settled(dom);
  ok(myEditor(doc).value === 'three tacos',
     'own bid lives in your row, editable in place');
  ok(tiles(doc, '.has-bid').length === 1 && tiles(doc).length === 2,
     'one green, one empty after first bid');
  ok(!tiles(doc, '.has-bid')[0].classList.contains('cut'),
     'roster member not crossed out');
  ok(myEditor(doc).className === 'bid-card'
     && myEditor(doc).style.boxShadow === 'var(--lift)',
     'first xbid: your editor becomes a single card, no sheets — just'
     + ' the composable lift');
  // (subs superscript shelved 2026-07-15)
  // ok(tiles(doc, '.has-bid')[0].querySelector('.tile-subs').textContent === '1',
  //    'submission counter ticks to 1');
  ok(/^your bid submitted \d+[sm] ago$/.test(hoverBid(dom, 'alice')),
     "own single-submission tooltip: 'your bid submitted Ns ago', got "
     + hoverBid(dom, 'alice'));
  ok(tiles(doc, '.has-bid')[0].style.animationDelay === '',
     'green rows carry no animation delay (shimmer unaffected)');
  ok(Object.values(JSON.parse(
       dom.window.localStorage.getItem('tauction-mybids:tau')))
       .includes('three tacos'), 'own bid persisted (usid-keyed)');
  ok(doc.getElementById('banner').hidden,
     'no banner for a placed xbid: the green card already says it');
  ok(!doc.querySelector('#tiles .check'),
     'no checkmark either: the green card itself is the signal, and the'
     + ' ✅ sat confusingly next to the ×');
  // YOUR tips carry your own anym now (dreev 2026-08-15: "the 'you'
  // should be followed by your own device blurb, same as we do when
  // we say 'someone'"), derived here the way the rival-anym pins
  // derive theirs — never a literal
  const myAnym = (w) => STR.mysteryDevice + ' ' + w.navigator.language
    + ' in Portland, OR' + STR.orByTimezone + TZCITY;
  ok(row(doc, 'alice').querySelector('.tu').disabled
     && row(doc, 'alice').querySelector('.tu').classList
          .contains('selected')
     && row(doc, 'alice').querySelector('.tu').getAttribute('data-tip')
          === STR.lockedTip(myAnym(dom.window)),
     'your bid locks even your own star: still lit, no release — and'
     + ' the tip names YOUR device blurb after "you"');
  ok(row(doc, 'bob').querySelector('.tu').disabled
     && row(doc, 'bob').querySelector('.tu').getAttribute('data-tip')
          === 'Too late to claim as you',
     "and locks everyone else's star: the tip is a pure function of"
     + ' what you see (unpressable, not yours), not of why');
  ok(row(doc, 'alice').querySelector('.x').disabled,
     'the × grays out once a bid is in (a sealed bid is never deletable)');
  ok(row(doc, 'alice').querySelector('.x').getAttribute('data-tip')
       === STR.tooLateRemoveTip('alice')
     && row(doc, 'bob').querySelector('.x').getAttribute('data-tip')
       === STR.removeTip('bob'),
     "the grayed ×'s tip says why: too late to remove (copy derived —"
     + ' dreev recapitalized it mid-flight, the literal broke)');
  ok(!row(doc, 'bob').querySelector('.x').disabled,
     'the bidless row keeps its live ×');
  ok(row(doc, 'alice').querySelector('.x').parentElement
       === row(doc, 'alice'),
     'the × belongs to the whole row, not the bid cell');
  ok(doc.getElementById('reveal').disabled,
     'padlock locked while bob is outstanding');
  ok(doc.getElementById('reveal').getAttribute('data-tip')
       === STR.waitingTip('bob'),
     'one straggler: named alone, no (you) since he is not');

  /* --- 2b. fresh auction: add yourself, claim, bid — seat uncut --------- */
  const domF = await makePage('/freshie?api=' + API_URL);
  addName(domF, 'zoe');  // the first add self-claims (2j): she is you
  typeBid(domF, 'me first');
  submitBid(domF);
  await settled(domF);
  const zoeRow = tiles(domF.window.document, '.has-bid')[0];
  ok(zoeRow && !zoeRow.classList.contains('cut'),
     'your own fresh-auction bid is never crossed out');
  ok(!domF.window.document.getElementById('status').classList.contains('revealed'),
     'solo bid stays sealed (no instant self-reveal, no latch footgun)');
  ok(domF.window.document.getElementById('reveal').disabled,
     'padlock stays locked for a solo bidder');
  ok(domF.window.document.getElementById('reveal').getAttribute('data-tip')
       === STR.needOneMoreTip,
     'solo bidder: bidding cannot unlock a roster of one, and the tip'
     + ' says so instead of inventing someone to wait for');

  /* --- 2c. roster edits register instantly and fly SIGNLESS (dreev
     2026-07-28, the no-spinners ruling: a write's feedback is the
     commit pulse and, on failure, the banner — no gray, no gavel,
     nothing to wait on) ---------------------------------------------- */
  const domO = await makePage('/optimist?api=' + API_URL);
  mockDelay = 300;
  addName(domO, 'pam');
  await sleep(30);  // long before the 700ms debounce + 300ms latency
  ok(tiles(domO.window.document).length === 1
     && row(domO.window.document, 'pam'),
     'added person appears in the BIDS box immediately');
  ok(!domO.window.document.querySelector('.stale')
     && [...domO.window.document.querySelectorAll('.gavel.mini')]
          .every((g) => g.closest('#desc')),
     'and NOTHING wears a busy sign while the server has not'
     + " confirmed: no gray, no spawned gavel (the desc card's"
     + ' RESIDENT gavel is CSS-dark chrome — option A)');
  await sleep(2000);
  row(domO.window.document, 'pam').querySelector('.x').click();
  await sleep(30);  // the remove op is still in flight (mockDelay 300)
  ok(tiles(domO.window.document).length === 0,
     'removal empties the row immediately');
  ok(!domO.window.document.querySelector('.stale'),
     'and flies signless too');
  await sleep(600);
  mockDelay = 0;
  await sleep(2000);

  // ×ing your own (bidless) row makes you nobody; re-adding the name
  // re-latches without re-claiming (the latch remembers, the row gates)
  addName(domO, 'pam');  // self-claims (2j): pam is own already
  row(domO.window.document, 'pam').querySelector('.x').click();
  ok(tiles(domO.window.document).length === 0
     && !domO.window.document.querySelector('#tiles .rebid'),
     '×ing your own row removes it and your editor with it');
  addName(domO, 'pam');
  ok(row(domO.window.document, 'pam').classList.contains('mine')
     && myEditor(domO.window.document),
     'adding your remembered name back re-latches automatically');
  await sleep(2000);

  /* --- 2d. rapid roster adds queue: never two ops in flight -------------
     Replicata: add names in rapid succession while the server is slow.
     Expectata: the ops serialize client-side (one write in flight at a
     time — a burst can't pile onto the server's script lock) and every
     name arrives. */
  const domQ = await makePage('/coalesce?api=' + API_URL);
  opsOverlapped = false;
  mockDelay = 700;
  addName(domQ, 'quickone');
  addName(domQ, 'quicktwo');   // enqueued while op 1 is in flight
  addName(domQ, 'quickthree');
  await until(() =>  // three serialized ops drain (~2.1s at 700ms each)
    names(gas.handle({ action: 'state', slug: 'coalesce' }))
    === 'quickone,quicktwo,quickthree');
  mockDelay = 0;
  ok(!opsOverlapped, 'write ops serialize: never two in flight');
  ok(names(gas.handle({ action: 'state', slug: 'coalesce' }))
     === 'quickone,quicktwo,quickthree', 'every added name arrives');
  ok(!domQ.window.document.getElementById('status').classList.contains('stale'),
     'box settles unstale after the queued ops');

  /* --- 2d2. a stale duplicate add converges QUIETLY --------------------
     Replicata: a page loads an empty ledger; another browser seats
     alice; before the stale page polls, it submits alice under its
     own fresh usid. Expectata (dreev 2026-07-21, reversing the 07-20
     loud refusal — "the error seems wrong": alice IS added, exactly
     as requested): the goal state already holds, so the server
     answers idempotent success — the losing row is discarded, the
     winning row adopted, the loser left unseated as an ordinary
     latecomer (the claimable star is the re-attach affordance), and
     NO banner, because nothing failed. Resultata pre-flip: "That
     name is taken" glared over a ledger showing alice, freshly
     added. */
  const dAddRace = await makePage('/addrace?api=' + API_URL);
  const remoteAddPid = 'usid-addrace-remote-alice';
  gas.handle({ action: 'add', slug: 'addrace', snym: 'alice',
    usid: remoteAddPid });
  addName(dAddRace, 'alice');
  const addRaceDoc = dAddRace.window.document;
  await until(() => {
    const r = row(addRaceDoc, 'alice');
    return r && r.dataset.usid === remoteAddPid
      && !addRaceDoc.getElementById('status').classList.contains('stale');
  });
  const addRaceState = gas.handle({ action: 'state', slug: 'addrace' });
  ok(addRaceDoc.getElementById('banner').hidden
     && !row(addRaceDoc, 'alice').classList.contains('mine')
     && addRaceState.seats.length === 1
     && addRaceState.seats[0].usid === remoteAddPid,
     'the stale duplicate converges quietly onto the winning row');

  /* --- 2e. a name you typed must never vanish ----------------------------
     Replicata: add a name after a poll's GET has left but before its
     response lands; wait out the 4s edit shield so the stale response is
     free to overwrite the local roster. Resultata pre-fix: the new row
     vanishes until the add's own push lands (and the ledger flickers).
     Expectata: responses to requests that predate a local write are
     discarded; typed names never disappear. */
  const domV = await makePage('/keepname?api=' + API_URL);
  addName(domV, 'uno');
  await sleep(800);            // push 1 lands; edit shield resets
  mockDelay = 5000;            // now every response is slow
  await sleep(4300);           // t~5100: the 5s poll is in flight with a
                               // roster snapshot that predates...
  addName(domV, 'dos');        // ...this add (its push lands t~10800)
  await sleep(5200);           // t~10300: the stale poll has landed
  mockDelay = 0;
  ok(row(domV.window.document, 'dos'),
     'a freshly added name survives a stale poll landing');
  await sleep(6000);           // pushes and a fresh poll settle
  ok(names(gas.handle({ action: 'state', slug: 'keepname' }))
     === 'uno,dos', 'both names reach the server');

  /* --- 2e2. the wall clock is not a logic input ------------------------
     Replicata: a write settles; the machine's clock then steps BACK
     (NTP does this — wall clocks are not monotonic); someone else's
     edit lands and the next poll fetches it. Resultata pre-fix: the
     adoption gate compared the poll's request TIME to the last
     write's settle TIME, so every post-stepback poll looked older
     than the settle and was rejected — the remote edit stayed
     invisible until the clock caught back up (ten stubbed minutes
     here, so no poll can sneak past inside this qual). Expectata:
     adoption is gated on SEQUENCE, not clocks; the next poll
     adopts. */
  gas.handle({ action: 'add', slug: 'clockstep',
    snym: 'ann', usid: 'usid-clockstep-ann' });
  const dClock = await makePage('/clockstep?api=' + API_URL);
  addName(dClock, 'bee');       // a write, so a settle gets recorded
  await settled(dClock);
  const realNow = dClock.window.Date.now;
  dClock.window.Date.now = () => realNow() - 600000;  // NTP steps back
  gas.handle({ action: 'add', slug: 'clockstep',
    snym: 'cee', usid: 'usid-clockstep-cee' });  // the remote edit
  await until(() => row(dClock.window.document, 'cee') !== null);
  ok(row(dClock.window.document, 'cee') !== null,
     'a backwards clock step cannot freeze snapshot adoption: the'
     + ' next poll still adopts the remote edit');
  dClock.window.Date.now = realNow;

  /* --- 2w. the cold-page double-add must not dead-key --------------------
     Replicata: first-ever visit to an auction URL (no cache to paint)
     on a slow server; type your name, enter. No snapshot has landed,
     so no row can render — nothing visibly happens — and you type the
     name again. Resultata pre-fix: me() dereferenced the null state
     and the keystroke died silently in the listener; the + row was a
     dead key from then on. Expectata: the retype clears quietly (that
     pending name is already you) and one seat lands. */
  mockDelay = 900;
  const dCold2 = await makePage('/coldadd?api=' + API_URL);
  addName(dCold2, 'ann');
  addName(dCold2, 'ann');  // the impatient retype, everything in flight
  ok(dCold2.window.document.getElementById('roster-input').value === ''
     && !dCold2.window.document.getElementById('roster-input')
          .classList.contains('error'),
     'retyping your own cold-pending name clears quietly: no dead key,'
     + ' no objection');
  mockDelay = 0;
  await until(() => names(gas.handle({ action: 'state', slug: 'coldadd' })) === 'ann');
  ok(names(gas.handle({ action: 'state', slug: 'coldadd' }))
       === 'ann'
     && dCold2.window.localStorage.getItem('tauction-snym') === 'ann',
     'one seat, once, when the dust settles — and it is yours');

  /* --- 2h. fix a typo: rename in place -----------------------------------
     Anyone can rename anyone (honor system, like all roster edits) via
     the ✎, which uses window.prompt — no in-place edit state. The seat,
     its claim, and any bid re-key together; a rename made on another
     machine follows your device id home: you stay latched, your bid
     memory migrates. */
  gas.handle({ action: 'add', slug: 'typo',
    snym: 'alicw', usid: 'usid-typo-alicw' });
  gas.handle({ action: 'add', slug: 'typo',
    snym: 'bob', usid: 'usid-typo-bob' });
  const domT2 = await makePage('/typo?api=' + API_URL);
  const docT2 = domT2.window.document;
  ok([...tiles(docT2)].every((t) => t.querySelector('.rename input')
       && !t.querySelector('.rename input').hasAttribute('data-tip')),
     'every name IS a live text field, bid or not, no tooltip needed');
  ok([...tiles(docT2)].every((t) => t.querySelector('.rename input')
       .getAttribute('enterkeyhint') === 'done'),
     "the mobile return key reads Done over a name field");
  const nameInp = row(docT2, 'alicw').querySelector('.rename input');
  ok(nameInp.value === 'alicw', 'the field holds the name');
  nameInp.value = 'wrong';
  nameInp.dispatchEvent(new domT2.window.KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true }));
  ok(nameInp.value === 'alicw', 'escape restores the name, commits nothing');
  nameInp.focus();
  nameInp.value = 'wronger';
  nameInp.dispatchEvent(
    new domT2.window.Event('input', { bubbles: true }));
  nameInp.blur();
  // [dreev flipped this pin THRICE: 07-17 tap-away-saves, 07-27 blur
  // commits nothing anywhere, 07-28 the commit taxonomy — a snym is
  // a cheap clobber-tolerant label, so blur commits IT alone]
  await sleep(80);
  ok(row(docT2, 'wronger') !== null && !row(docT2, 'alicw')
     && nameInp.defaultValue === 'wronger',
     'clicking away COMMITS the rename: cheap label edits are'
     + ' frictionless again');
  await until(() => names(gas.handle({ action: 'state', slug: 'typo' }))
    === 'wronger,bob');
  renameTo(domT2, 'wronger', 'alicw');  // back, for the legs below
  await until(() => names(gas.handle({ action: 'state', slug: 'typo' }))
    === 'alicw,bob');
  renameTo(domT2, 'alicw', 'alice');
  ok(row(docT2, 'alice') && !row(docT2, 'alicw')
     && tiles(docT2)[0].dataset.snym === 'alice',
     'the typo is fixed in place immediately, order kept');
  await until(() => names(gas.handle({ action: 'state', slug: 'typo' })) === 'alice,bob');
  ok(names(gas.handle({ action: 'state', slug: 'typo' }))
     === 'alice,bob', 'the rename reached the server');
  renameTo(domT2, 'alice', 'bob');
  ok(row(docT2, 'alice') && docT2.getElementById('banner').textContent
       .length > 0 && !docT2.getElementById('banner').hidden,
     'renaming onto an existing name: refused loudly, nothing changes');

  // self-rename with a bid in: you stay you, your bid memory follows
  claimRow(domT2, 'alice');
  typeBid(domT2, 'first dibs');
  submitBid(domT2);
  await settled(domT2);
  renameTo(domT2, 'alice', 'alicia');
  await sleep(100);
  ok(row(docT2, 'alicia').classList.contains('mine')
     && myEditor(docT2).value === 'first dibs',
     'renaming yourself keeps you latched, bid and editor intact'
     + ' (nothing to migrate: the usid never moved)');

  // cross-device: machine 2 fixes machine 1's typo; machine 1's identity
  // follows its device id home on the next poll
  gas.handle({ action: 'add', slug: 'xdev',
    snym: 'carow', usid: 'usid-xdev-carow' });
  gas.handle({ action: 'add', slug: 'xdev',
    snym: 'dan', usid: 'usid-xdev-dan' });
  const mA = await makePage('/xdev?api=' + API_URL);
  claimRow(mA, 'carow');
  typeBid(mA, 'a carrot');
  submitBid(mA);
  await sleep(100);
  const mB = await makePage('/xdev?api=' + API_URL);
  renameTo(mB, 'carow', 'carol');
  await sleep(100);
  await sleep(5100);  // machine 1 polls
  ok(row(mA.window.document, 'carol').classList.contains('mine')
     && myEditor(mA.window.document).value === 'a carrot',
     "a rename from another machine changes machine 1's LABEL only:"
     + ' the usid held firm, so identity and bid rode along untouched');

  /* --- 2i. arriving claimed and bidless: the caret waits in your editor
     (Replicata of dreev's pulse bug: load — don't click — a page where
     you're claimed with no bid. Expectata: your editor is a normal
     field with the caret in it, and only not-you rows ever pulse.
     Resultata pre-fix: the editor sat unfocused, pulsing.) ----------- */
  gas.handle({ action: 'add', slug: 'caret',
    snym: 'ann', usid: 'usid-caret-ann' });
  gas.handle({ action: 'add', slug: 'caret',
    snym: 'bee', usid: 'usid-caret-bee' });
  gas.handle({ action: 'claim', slug: 'caret',
    snym: 'ann', usid: 'usid-caret-ann',
               dvid: 'dev-caret' });
  const seedK = (w) => {
    w.localStorage.setItem('tauction-dvid', 'dev-caret');
    w.localStorage.setItem('tauction-usids', '{"caret":"usid-caret-ann"}');
  };
  const domK = await makePage('/caret?api=' + API_URL, seedK);
  const docK = domK.window.document;
  ok(docK.activeElement === myEditor(docK),
     'arriving claimed and bidless: the caret is already in your editor');
  // the CACHED paint is an arrival too: with the live fetch still in
  // flight, the caret lands from the cached snapshot (pinned before
  // folding the arrival latches into the one adopted-edge)
  const caretSnap = JSON.stringify(
    gas.handle({ action: 'state', slug: 'caret' }));
  mockDelay = 800;
  const domKc = await makePage('/caret?api=' + API_URL, (w) => {
    seedK(w);
    w.localStorage.setItem('tauction-state:caret', caretSnap);
  });
  ok(domKc.window.document.activeElement
       === myEditor(domKc.window.document),
     'a cache-painted arrival seats the caret before the live fetch'
     + ' even lands');
  mockDelay = 0;
  await settled(domKc);
  myEditor(docK).blur();
  // the gate earns its keep now (a quiet pulse costs no state read at
  // all), so this scene has to make real NEWS for any poll to happen
  gas.handle({ action: 'describe', slug: 'caret', blub: 'poke',
    base: gas.handle({ action: 'state', slug: 'caret' }).bver });
  const pollsK = apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'caret').length;
  await until(() => apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'caret').length > pollsK);
  await sleep(100);  // the poll's response lands and renders
  ok(docK.activeElement !== myEditor(docK),
     'focus placement is one-shot: a poll never steals the caret back');
  typeBid(domK, 'ann bid');
  submitBid(domK);
  await settled(domK);
  const domK2 = await makePage('/caret?api=' + API_URL, seedK);
  ok(domK2.window.document.activeElement
       !== myEditor(domK2.window.document),
     'arriving with your bid already in: no auto-focus (nothing owed)');

  /* --- 2j. your first add, on a browser with no memory, adds YOURSELF ---
     (dreev's expectata: "load a new auction, add a name — i've added
     myself".) The + row wears the you-star, so the name typed there
     is yours — locally only: no server claim, so a real person
     claiming that name from their own device still unseats the
     assumption cleanly. Later adds are other people, and a browser
     that already remembers an identity (a facilitator seeding a
     roster) never self-claims at all — story 3 pins that side. */
  const domJ2 = await makePage('/mefirst?api=' + API_URL);
  addName(domJ2, 'dree');
  ok(row(domJ2.window.document, 'dree').classList.contains('mine')
     && row(domJ2.window.document, 'dree').querySelector('.tu')
          .classList.contains('selected'),
     'your first add on a fresh page is you: gold star, no extra click');
  ok(!domJ2.window.document.getElementById('status').classList
       .contains('unclaimed'),
     'the + row hands its you-star to your new row');
  addName(domJ2, 'pal');
  ok(!row(domJ2.window.document, 'pal').classList.contains('mine')
     && row(domJ2.window.document, 'dree').classList.contains('mine'),
     'later adds are other people: the star stays on your row');
  await until(() => names(gas.handle({ action: 'state', slug: 'mefirst' })) === 'dree,pal');
  ok(Object.keys(gas.handle({ action: 'state', slug: 'mefirst' })
       .claims).length === 0,
     'the self-add registers no server claim: a real dree on another'
     + ' device can still claim the seat out from under it');

  /* --- 2p. the auction description: markdown, a corner toggle, and
     compare-and-swap against clobbers (the compact eat-the-richtext:
     one field, source and rendered modes) ------------------------------ */
  gas.handle({ action: 'add', slug: 'descy',
    snym: 'ann', usid: 'usid-descy-ann' });
  const domDs = await makePage('/descy?api=' + API_URL);
  const dsDoc = domDs.window.document;
  ok(dsDoc.getElementById('desc').classList.contains('viewing')
     && dsDoc.getElementById('descedit').placeholder.length > 0,
     'an undescribed auction rests RENDERED like every other (README'
     + ' blub spec item 1, 2026-07-29, reversing the edit-at-rest'
     + ' arrival): the pencil is the way in');
  dsDoc.getElementById('desctoggle').click();  // the way in
  dsDoc.getElementById('descedit').value = '# Brunch\n\n**bring** cash';
  dsDoc.getElementById('descedit').dispatchEvent(
    new domDs.window.Event('input', { bubbles: true }));
  ok(dsDoc.getElementById('desctoggle').getAttribute('data-tip')
       === STR.descVerTip(0),
     "the pencil's tooltip is the blub's version counter [dreev's"
     + ' 2026-07-30 bver spec, superseding the 07-17 no-tip'
     + ' ruling]');
  // SAVE = commit + flip to rendered (dreev revived the button
  // 2026-07-27; clicking away commits nothing, anywhere)
  dsDoc.getElementById('descgo').click();
  await until(() => gas.handle({ action: 'state', slug: 'descy' })
    .blub === '# Brunch\n\n**bring** cash');
  await until(() => !!dsDoc.querySelector('#descview h1'));
  ok(dsDoc.getElementById('desc').classList.contains('viewing')
     && dsDoc.querySelector('#descview h1').textContent === 'Brunch'
     && dsDoc.querySelector('#descview strong').textContent === 'bring',
     'SAVE commits, and the markdown renders (h1, bold)');
  // the mode flip is gated on having something to show: pencil-only
  // model edge cases (dreev's redesign 2026-07-17)
  dsDoc.getElementById('desctoggle').click();  // pencil: back to edit
  ok(!dsDoc.getElementById('desc').classList.contains('viewing'),
     'the pencil reopens the editor');
  const descOps = () =>
    apiCalls.filter((c) => c.action === 'describe').length;
  const opsBefore = descOps();
  dsDoc.getElementById('descedit').focus();
  dsDoc.getElementById('descedit').dispatchEvent(
    new domDs.window.Event('blur'));
  ok(dsDoc.getElementById('desc').classList.contains('viewing')
     && descOps() === opsBefore,
     'a CLEAN blur just flips back to rendered: nothing to save,'
     + ' nothing sent');
  dsDoc.getElementById('desctoggle').click();
  dsDoc.getElementById('descedit').focus();
  dsDoc.getElementById('descedit').value = '# Brunch\n\nno wait';
  dsDoc.getElementById('descedit').dispatchEvent(
    new domDs.window.Event('input', { bubbles: true }));
  dsDoc.getElementById('descedit').dispatchEvent(
    new domDs.window.KeyboardEvent('keydown',
      { key: 'Escape', bubbles: true }));
  ok(dsDoc.getElementById('descedit').value
       === '# Brunch\n\n**bring** cash'
     && dsDoc.getElementById('desc').classList.contains('viewing')
     && descOps() === opsBefore,
     'Escape abandons the edit: reverted, back to rendered, nothing'
     + ' sent');
  const domBk = await makePage('/blank?api=' + API_URL);
  await sleep(20);
  domBk.window.document.getElementById('desctoggle').click();
  domBk.window.document.getElementById('descedit').dispatchEvent(
    new domBk.window.Event('blur'));
  ok(domBk.window.document.getElementById('desc').classList
       .contains('viewing'),
     'a clean blur of a BLANK blub closes to rendered like any'
     + ' other (README blub spec, 2026-07-29: rendered is THE rest'
     + ' state, empty or not — the pencil is always the way back)');

  /* code spans are LITERAL. Replicata: describe an auction with
     backticked text containing markdown syntax. Resultata pre-fix:
     the bold/italic/link passes ran over the <code> contents the
     code pass had just emitted, so `a*b*c` rendered with live
     italics inside the code span. Expectata: what's in backticks
     comes out verbatim — while code can still LABEL a link, and
     emphasis outside code still works. */
  gas.handle({ action: 'describe', slug: 'codespan', base: 0,
    blub: 'ecce `a*b*c` et `**x**` et [`y`](https://e.com) et *z*' });
  gas.handle({ action: 'add', slug: 'codespan',
    snym: 'c', usid: 'usid-codespan-c' });
  const domCs = await makePage('/codespan?api=' + API_URL);
  const csDoc = domCs.window.document;
  const codeEls = [...csDoc.querySelectorAll('#descview code')];
  ok(codeEls.length === 3
     && codeEls[0].textContent === 'a*b*c'
     && codeEls[1].textContent === '**x**'
     && !csDoc.querySelector('#descview code em')
     && !csDoc.querySelector('#descview code strong'),
     'code spans are literal: stars inside backticks never'
     + ' italicize or bold');
  ok(csDoc.querySelector('#descview a code')
     && csDoc.querySelector('#descview a').textContent === 'y',
     'a code span can still label a link');
  ok(csDoc.querySelector('#descview em')
     && csDoc.querySelector('#descview em').textContent === 'z',
     'emphasis outside the backticks still works');

  // hostile markdown renders inert (escape-first, whitelisted links)
  gas.handle({ action: 'describe', slug: 'evil', base: 0,
    blub: '<script>window.pwned=1</script>\n\n'
      + '[x](javascript:alert(1)) <img src=x onerror=alert(1)>' });
  gas.handle({ action: 'add', slug: 'evil',
    snym: 'e', usid: 'usid-evil-e' });
  const domEv = await makePage('/evil?api=' + API_URL);
  const evDoc = domEv.window.document;
  ok(evDoc.getElementById('desc').classList.contains('viewing'),
     'an existing description arrives rendered');
  ok(!evDoc.querySelector('#descview script')
     && !evDoc.querySelector('#descview img')
     && !evDoc.querySelector('#descview a')
     && evDoc.getElementById('descview').textContent
          .includes('<script>'),
     'hostile markdown is inert: tags mere text, javascript: links'
     + ' never become links at all');

  /* --- 2p4. the mdRender fuzz battery ----------------------------------
     500 deterministic rounds of adversarial markdown soup (seeded, so
     a failure is a permanent replicata: the label prints the exact
     input). The renderer's promises, held under fire: it never
     throws, it's a pure function, only whitelisted tags materialize,
     attributes appear only on <a> (href http(s)-only), the code-stash
     placeholder neither leaks nor can be counterfeited, and code
     spans admit no markup. The soup leans into collisions: half-open
     syntax, nested markers, hostile HTML, and a forged <<0>>. */
  const domMd = await makePage('/?api=' + API_URL);
  // the app's eval scope is sealed ('use strict'), so re-eval the
  // same sources with mdRender as the completion value; the duplicate
  // init() idles harmlessly on this throwaway unnamed page
  const mdRender = domMd.window.eval(
    STRINGLES + '\n;\n' + APP_JS + '\n;mdRender');
  const mdProbe = domMd.window.document.createElement('div');
  const MD_TAGS = ['P', 'BR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
                   'HR', 'UL', 'OL', 'LI',
                   'BLOCKQUOTE', 'CODE', 'STRONG', 'EM', 'A'];
  // (the whole-link tokens are load-bearing: random shards of [ ] ( )
  // essentially never assemble a valid link, so without them the <a>
  // invariants sat unexercised — caught by the coverage floor below)
  const MD_SOUP = ['`', '*', '**', '[', ']', '(', ')', '# ', '## ',
    '### ', '#### ', '##### ', '###### ',
    '[t](https://e.co/x)', '[`t`](https://e.co/x)',
    '- ', '1. ', '> ', '---', '\n', '\n\n', ' ', 'tau',
    'https://e.co/p?a=1&b=2', '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>', '](javascript:alert(1))', '"',
    '&amp;', '&', '<<0>>', '\\', '_', '\u{1f4b8}'];
  // mulberry32: tiny, seeded, deterministic — the same soup every run
  let mdSeed = 0x5eed;
  const mdRand = () => {
    mdSeed = mdSeed + 0x6d2b79f5 | 0;
    let t = Math.imul(mdSeed ^ mdSeed >>> 15, 1 | mdSeed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  const mdSins = {};  // broken promise -> the first input that broke it
  const sin = (label, input) => {
    if (mdSins[label] === undefined) mdSins[label] = input;
  };
  const mdSeen = {};  // tag -> times materialized (the vacuity guard)
  for (let i = 0; i < 500; i++) {
    let input = '';
    const n = 1 + Math.floor(mdRand() * 30);
    for (let j = 0; j < n; j++) {
      input += MD_SOUP[Math.floor(mdRand() * MD_SOUP.length)];
    }
    let html;
    try { html = mdRender(input); } catch (e) { sin('throws', input); }
    if (html === undefined) continue;
    if (typeof html !== 'string') { sin('non-string', input); continue; }
    if (html !== mdRender(input)) sin('impure', input);
    if (/<<\d+>>/.test(html)) sin('placeholder leak', input);
    mdProbe.innerHTML = html;
    for (const el of mdProbe.querySelectorAll('*')) {
      mdSeen[el.tagName] = (mdSeen[el.tagName] || 0) + 1;
      if (!MD_TAGS.includes(el.tagName)) {
        sin('tag off the whitelist (' + el.tagName + ')', input);
      }
      const attrs = el.getAttributeNames().sort().join();
      if (attrs !== (el.tagName === 'A' ? 'href,rel,target' : '')) {
        sin('attribute off the whitelist (' + attrs + ')', input);
      }
      if (el.tagName === 'A'
          && !/^https?:\/\//.test(el.getAttribute('href'))) {
        sin('non-http(s) href', input);
      }
    }
    for (const code of mdProbe.querySelectorAll('code')) {
      // (a <br> may ride inside: line joins precede the inline pass)
      if ([...code.querySelectorAll('*')]
            .some((e) => e.tagName !== 'BR')) {
        sin('markup inside a code span', input);
      }
    }
  }
  mdProbe.innerHTML = '';  // leave no fuzz behind
  ok(Object.keys(mdSins).length === 0,
     'the fuzz battery: 500 rounds of markdown soup keep every promise'
       + Object.entries(mdSins).map(([k, v]) =>
           '; BROKEN, ' + k + ', by input ' + JSON.stringify(v)).join(''));
  // a battery with no coverage passes vacuously: every whitelisted
  // tag must actually have materialized under fire (deterministic
  // soup, so this can never flake — only rot, loudly)
  ok(MD_TAGS.every((t) => mdSeen[t] > 0),
     'the soup exercises every whitelisted tag, sat: '
       + JSON.stringify(mdSeen));

  /* --- 2p5. NORMALLY-TYPED markdown (dreev 2026-08-01: "we seem to
     have lost most of markdown rendering") — headings and lists must
     bind where people actually put them: directly against their
     neighboring lines, no blank-line ceremony. Replicata: '# Rules'
     atop two bullets rendered as one literal paragraph, because
     blocks were classified atomically (solo-line headings,
     every-line lists). The renderer works LINE-wise now: consecutive
     same-kind lines group into one element; blank lines only
     separate paragraphs. */
  {
    mdProbe.innerHTML = mdRender('# Rules\n- bring cash\n'
      + '- no lowballs\nSee **notes** below.\n\n## Fine print\n'
      + '1. one\n2. two');
    ok(mdProbe.querySelector('h1') !== null
       && mdProbe.querySelector('h1').textContent === 'Rules'
       && [...mdProbe.querySelectorAll('ul li')]
            .map((l) => l.textContent).join('|')
            === 'bring cash|no lowballs'
       && mdProbe.querySelector('p strong') !== null
       && mdProbe.querySelector('h2') !== null
       && [...mdProbe.querySelectorAll('ol li')]
            .map((l) => l.textContent).join('|') === 'one|two'
       && !mdProbe.textContent.includes('#')
       && !mdProbe.textContent.includes('- '),
       'headings and lists bind line-wise, right against their'
       + ' neighbors — no blank-line ceremony');
    mdProbe.innerHTML = '';
    ok(mdRender('> a\n> b\nafter')
         === '<blockquote>a<br>b</blockquote><p>after</p>'
       && mdRender('---\ntext') === '<hr><p>text</p>',
       'quotes and rules end exactly where their lines end');
    ok(mdRender('#### four\n##### five\n###### six')
         === '<h4>four</h4><h5>five</h5><h6>six</h6>',
       'the whole ladder: headings h1 through h6, each line its own');
    ok(mdRender('a\nb\n\nc') === '<p>a<br>b</p><p>c</p>'
       && mdRender('\n\n') === '' && mdRender('') === '',
       'paragraph semantics keep: single newlines are <br>s, blank'
       + ' lines split, and emptiness renders NOTHING (the'
       + ' empty-state CSS keys on :empty)');
  }

  // the clobber dance: two windows, one description
  const dA = await makePage('/descy?api=' + API_URL);
  const dB = await makePage('/descy?api=' + API_URL);
  dA.window.document.getElementById('desctoggle').click();  // to edit
  dA.window.document.getElementById('descedit').value = 'A version';
  dA.window.document.getElementById('descedit').dispatchEvent(
    new dA.window.Event('input', { bubbles: true }));
  dA.window.document.getElementById('descgo').click();  // SAVE
  await until(() => gas.handle({ action: 'state', slug: 'descy' })
    .blub === 'A version');
  dB.window.document.getElementById('desctoggle').click();  // stale base
  dB.window.document.getElementById('descedit').value = 'B version';
  dB.window.document.getElementById('descedit').dispatchEvent(
    new dB.window.Event('input', { bubbles: true }));
  dB.window.document.getElementById('descgo').click();  // SAVE, stale
  // ...and B moves on: clicks into the + row and starts thinking
  dB.window.document.getElementById('roster-input').focus();
  await until(() =>
    dB.window.document.getElementById('war-dlg').open);
  ok(dB.window.document.getElementById('war-title').textContent
       === STR.warTitle(1)
     && dB.window.document.getElementById('banner').hidden,
     'the clobber bounces off the compare-and-swap into the war'
     + " popup, in dreev's copy — the banner stands down");
  // The code-vocabulary weld (successor to the old verbatim cross-
  // pins): the server refuses in codes, stringles renders them, and
  // the two vocabularies must be EQUAL — a new server refusal without
  // client copy fails here, and so does orphaned copy for a code the
  // server can no longer send.
  {
    const thrown = new Set([...CODE_GS.matchAll(
      /code: '([A-Za-z0-9]+)'/g)].map((m) => m[1]));
    const rendered = Object.keys(STR.refusalCopy);
    ok(thrown.size > 0
       && rendered.length === thrown.size
       && rendered.every((c) => thrown.has(c)),
       'refusalCopy covers exactly the codes Code.gs throws — server ['
       + [...thrown].sort().join(' ') + '] vs stringles ['
       + rendered.sort().join(' ') + ']');
    // ...and the ERROR-number convention IS the class membership:
    // plumbingRefusals (refusals no honest client can elicit) all
    // render with a greppable ERROR number, gameRefusals never do —
    // so reclassifying a refusal means moving it between tables, on
    // purpose. Every entry must also RENDER from a stub error: a
    // copy fn that crashes or returns nothing is a dead banner.
    const stub = { usid: 'p-0', action: 'x', blub: '', snym: 'u',
                   akas: [] };
    const numbered = (t) => Object.keys(t).filter((c) =>
      /^ERROR\d{4}: /.test(t[c](stub)));
    ok(Object.values(STR.refusalCopy).every((f) =>
         typeof f(stub) === 'string' && f(stub).length > 0)
       && numbered(STR.plumbingRefusals).length
            === Object.keys(STR.plumbingRefusals).length
       && numbered(STR.gameRefusals).length === 0
       && rendered.length === Object.keys(STR.gameRefusals).length
            + Object.keys(STR.plumbingRefusals).length,
       'every refusal renders words from a stub error, ERROR-numbered'
       + ' exactly when plumbing-class ('
       + Object.keys(STR.gameRefusals).length + ' game + '
       + Object.keys(STR.plumbingRefusals).length + ' plumbing)');
  }

  /* --- 2r. EDITING PRESENCE on the pencil (dreev 2026-07-31) ----------
     While anyone's blub editor is open, everyone ELSE's pencil
     scribbles (accent + write-wiggle class) and its tooltip names
     them — the seat's snym if seated, someone-(anym) if not. Own
     editing never scribbles at itself. The open editor heartbeats;
     SAVE and DISCARD both send the stop. */
  {
    // mint the auctions row first: a VIRGIN auction takes no
    // presence, by design (an editor-open is not a commitment)
    gas.handle({ action: 'add', slug: 'quill', snym: 'quincy',
                 usid: 'usid-quill-quincy' });
    const dEd = await makePage('/quill?api=' + API_URL, (w) => {
      w.localStorage.setItem('tauction-dvid', 'anym-ed');
    });
    const edDoc = dEd.window.document;
    edDoc.getElementById('desctoggle').click();  // the editor opens
    await until(() => apiCalls.some((c) => c.action === 'editing'
                                        && !c.stop) && drained());
    const dVw = await makePage('/quill?api=' + API_URL, (w) => {
      w.localStorage.setItem('tauction-dvid', 'anym-vw');
    });
    const vwDoc = dVw.window.document;
    await until(() => vwDoc.getElementById('desc').classList
      .contains('scribbling'));
    ok(vwDoc.getElementById('desctoggle').dataset.tip
         .startsWith(STR.descVerTip(0) + ' '
           + STR.editingBy(STR.someoneOn('').slice(0, -1))),
       "a rival's open editor scribbles the pencil, the tip naming"
       + ' their walk-in anym (someone-(...))');
    // the editor's own page never scribbles at itself (device leg)
    dEd.window.__intervals.find((i) => i.ms === 5000).fn();
    await sleep(150);
    ok(!edDoc.getElementById('desc').classList.contains('scribbling'),
       'own presence never scribbles at itself');
    // the open editor drums: its registered beat re-pings on demand.
    // (Beats are counted per-DVID: zombie pages from earlier quals
    // keep their own editors beating forever, so a bare count is
    // nondeterministic — it burned two vacuous versions of these
    // quals before the dvid filter.)
    const edBeats = () => apiCalls.filter((c) =>
      c.action === 'editing' && !c.stop && c.dvid === 'anym-ed').length;
    const beatsBefore = edBeats();
    dEd.window.__intervals.find((i) => i.ms === 10000).fn();
    await until(() => edBeats() === beatsBefore + 1);
    ok(true, 'the open editor heartbeats on its registered cadence');
    // ...and a HIDDEN tab drums too (dreev's dev replicata: alt-tab
    // to the sheet to watch blip -> beats stopped -> presence aged
    // out under observation. A hidden dirty draft is exactly the
    // rival the pencil must warn about, so hiding must not starve
    // the beat.)
    Object.defineProperty(dEd.window.document, 'hidden',
      { value: true, configurable: true });
    const beatsHid = edBeats();
    dEd.window.__intervals.find((i) => i.ms === 10000).fn();
    await until(() => edBeats() === beatsHid + 1);
    ok(true, 'a hidden tab with an open editor keeps beating:'
       + ' presence never lies about a live draft');
    Object.defineProperty(dEd.window.document, 'hidden',
      { value: false, configurable: true });
    /* --- A BOUNCED BEAT IS WEATHER, NOT NEWS ------------------------
       Replicata (dreev, live, 2026-08-11): keep a blub editor open
       while Google's relay is bouncing — measured at a third of
       requests — and the beat fires every 10s into it. Expectata: the
       transport-death law applies unchanged; the beat is a TIMER's
       ping, not a person's deed, and the next one 10s later
       re-establishes presence, so nothing was lost and nothing
       banners — gray under the gavel, detail to the console.
       Resultata pre-fix: a red ERROR2158 banner over the user's own
       open draft, roughly every 30 seconds at the measured bounce
       rate, saying nothing they could act on. */
    edDoc.getElementById('descedit').value = 'words mid-draft';
    edDoc.getElementById('descedit').dispatchEvent(
      new dEd.window.Event('input', { bubbles: true }));
    edDoc.getElementById('banner').hidden = true;
    edDoc.getElementById('status').classList.remove('stale');
    const beatWarns = dEd.window.__warns.length;
    relay404 = true;
    dEd.window.__intervals.find((i) => i.ms === 10000).fn();
    await until(() => dEd.window.__warns.length > beatWarns);
    relay404 = false;
    ok(edDoc.getElementById('banner').hidden,
       'a bounced presence beat banners NOTHING: a timer pinged and'
       + ' lost, no deed of the user\'s went with it');
    ok(edDoc.getElementById('status').classList.contains('stale'),
       'it dies into the ONE weather ritual instead — the same gray'
       + ' the poll and the pulse use, not a third quiet path');
    ok(dEd.window.__warns.slice(beatWarns).some((w) =>
         w.includes('ERROR2158') && w.includes('404')),
       'the detail still lands on the console, greppable by its code');
    ok(edDoc.getElementById('descedit').value === 'words mid-draft',
       'and the draft is untouched: a lost beat never costs words');
    // DISCARD sends the stop; the viewer's next poll rests the pencil
    edDoc.getElementById('descdiscard').click();
    await until(() => apiCalls.some((c) => c.action === 'editing'
                                        && c.stop) && drained());
    dVw.window.__intervals.find((i) => i.ms === 5000).fn();
    await until(() => !vwDoc.getElementById('desc').classList
      .contains('scribbling'));
    ok(vwDoc.getElementById('desctoggle').dataset.tip
         === STR.descVerTip(0),
       'DISCARD stops the presence: the pencil rests, the tip back'
       + ' to the bare version');
    // a SEATED editor is named by snym (rename-proof seat lookup)
    gas.handle({ action: 'add', slug: 'quill', snym: 'quilla',
                 usid: 'usid-quill-quilla' });
    gas.handle({ action: 'editing', slug: 'quill',
                 usid: 'usid-quill-quilla', dvid: 'anym-x',
                 anym: 'x anym' });
    dVw.window.__intervals.find((i) => i.ms === 5000).fn();
    await until(() => vwDoc.getElementById('desc').classList
      .contains('scribbling'));
    ok(vwDoc.getElementById('desctoggle').dataset.tip
         === STR.descVerTip(0) + ' ' + STR.editingBy('quilla'),
       'a seated editor is named by their snym');
    // ...a rename-proof name: the tip reads the seat, not a snapshot
    gas.handle({ action: 'rename', slug: 'quill',
                 usid: 'usid-quill-quilla', to: 'quillb' });
    dVw.window.__intervals.find((i) => i.ms === 5000).fn();
    await until(() => vwDoc.getElementById('desctoggle').dataset.tip
      === STR.descVerTip(0) + ' ' + STR.editingBy('quillb'));
    ok(true, "renaming the editor retitles the pencil's tip live");
    // TWO at the desk: per-device presence makes the crowd visible,
    // in the plural copy (Latin TO DO until dreev words it)
    gas.handle({ action: 'editing', slug: 'quill',
                 dvid: 'anym-y', anym: 'y anym' });
    dVw.window.__intervals.find((i) => i.ms === 5000).fn();
    await until(() => vwDoc.getElementById('desctoggle').dataset.tip
      === STR.descVerTip(0) + ' '
        + STR.editingByMany(['quillb', STR.someoneOn('y anym')]));
    ok(vwDoc.getElementById('desc').classList.contains('scribbling'),
       'a second editor pluralizes the tip, everyone named, pencil'
       + ' still scribbling');
    gas.handle({ action: 'editing', slug: 'quill', dvid: 'anym-y',
                 stop: true });
    gas.handle({ action: 'editing', slug: 'quill', dvid: 'anym-x',
                 stop: true });  // scene hygiene
    // SAVE sends the stop too (and the save itself rides first)
    edDoc.getElementById('desctoggle').click();
    await until(() => apiCalls.filter((c) => c.action === 'editing'
                                          && !c.stop).length
                        > beatsBefore + 1 && drained());
    const stopsBefore = apiCalls.filter((c) =>
      c.action === 'editing' && c.stop).length;
    edDoc.getElementById('descedit').value = 'quill words';
    edDoc.getElementById('descedit').dispatchEvent(
      new dEd.window.Event('input', { bubbles: true }));
    edDoc.getElementById('descgo').click();
    await until(() => apiCalls.filter((c) =>
      c.action === 'editing' && c.stop).length === stopsBefore + 1
      && drained());
    ok(gas.handle({ action: 'state', slug: 'quill' }).blub
         === 'quill words',
       'SAVE lands the words and stops the presence in one gesture');
    // THE WAR-REOPEN FENCE: a CAS bounce reopens the editor, and the
    // beats must resume with it — a mid-war editor is still an open
    // editor, and presence silently expiring mid-war was the
    // unfenced path the anti-magic audit flagged
    edDoc.getElementById('desctoggle').click();  // editing again
    await until(() => !edDoc.getElementById('desc').classList
      .contains('viewing') && drained());
    edDoc.getElementById('descedit').value = 'quill words v2';
    edDoc.getElementById('descedit').dispatchEvent(
      new dEd.window.Event('input', { bubbles: true }));
    // the rival save lands SUB-POLL (server-side only, and no await
    // before the SAVE click, so no poll can deliver it first): the
    // page's stale base rides into the server CAS and bounces
    gas.handle({ action: 'describe', slug: 'quill',
      base: gas.handle({ action: 'state', slug: 'quill' }).bver,
      blub: 'rival words' });
    const beatsAtSave = apiCalls.filter((c) =>
      c.action === 'editing' && !c.stop).length;
    edDoc.getElementById('descgo').click();
    await until(() => edDoc.getElementById('war-dlg').open
      && drained());
    ok(!edDoc.getElementById('desc').classList.contains('viewing')
       && apiCalls.filter((c) => c.action === 'editing'
                               && !c.stop).length === beatsAtSave + 1,
       'the CAS-bounce reopen resumes the heartbeat: a mid-war editor'
       + ' is still an open editor');
    edDoc.getElementById('war-keep').click();  // surrender closes it
    await until(() => edDoc.getElementById('desc').classList
      .contains('viewing') && drained());
  }

  /* --- 2s. the unnamed pencil is DISABLED (dreev 2026-07-31, from
     the anti-magic audit): gray via the house disabled pattern —
     not pointer-events, which left a keyboard path into an editor
     for an auction that doesn't exist. Unrepresentable now; the
     beat machinery needs no slug gate. */
  {
    const dUn = await makePage('/?api=' + API_URL);
    const unDoc = dUn.window.document;
    ok(unDoc.getElementById('desctoggle').disabled,
       'the unnamed page disables the pencil outright');
    unDoc.getElementById('desctoggle').click();
    await sleep(120);
    ok(unDoc.getElementById('desc').classList.contains('viewing')
       && !apiCalls.some((c) => c.action === 'editing'
                              && !c.slug),
       'no gesture opens the unnamed editor; no beat ever pings an'
       + ' auction with no name');
    // ...and the name-commit wake enables it (the second owner site)
    type(dUn, 'slug', 'pencilwake');
    commitName(dUn);
    await until(() => !unDoc.body.classList.contains('unnamed'));
    ok(!unDoc.getElementById('desctoggle').disabled,
       'committing a name wakes the pencil with the page');
  }

  /* --- 2q. BLUR COMMITS NOTHING, anywhere (dreev 2026-07-27) ----------
     Cletus's clobber, verbatim from the bug report: winifred and
     cletus edit the blub at once; winifred's save lands; cletus gets
     the simultaneous-edits banner (so far so good), copies his draft
     somewhere safe, ×es the banner — a CLICK, which blurs his editor —
     and reloads to go read winifred's version. Expectata: blur is not
     a gesture, so nothing is written; winifred's words stand and the
     reload shows them; cletus's draft needs a deliberate SAVE to
     insist. Resultata (pre-fix): the ×'s blur committed cletus's
     silently re-based draft — the clobbered became the clobberer and
     nobody ever saw winifred's words. ------------------------------ */
  const cw = await makePage('/clob?api=' + API_URL);
  const cwEd = cw.window.document.getElementById('descedit');
  cwEd.focus();
  cwEd.value = 'per cletus';
  cwEd.dispatchEvent(new cw.window.Event('input', { bubbles: true }));
  // winifred's save lands from her own machine...
  gas.handle({ action: 'describe', slug: 'clob', blub: 'per winifred',
    base: gas.handle({ action: 'state', slug: 'clob' }).bver });
  // ...and the next poll says NOTHING to cletus (dreev 2026-07-28,
  // the mid-air-collision convention: conflicts surface at SAVE,
  // never mid-composition) — wait for her words to be ingested (the
  // chronicle narrates the change), then check the calm
  await until(() => cw.window.__logs.some((l) => typeof l === 'string'
    && l.includes('\u270e description')));
  ok(cw.window.document.getElementById('banner').hidden,
     "winifred's edit landing under cletus's open draft warns nobody");
  const cwWrites = () =>
    apiCalls.filter((r) => r.action === 'describe').length;
  const cwBefore = cwWrites();
  // a click anywhere else blurs the editor
  // (jsdom moves no focus on click, so the focus loss is explicit)
  cwEd.blur();
  await sleep(150);  // an outbound write would be in apiCalls by now
  ok(cwWrites() === cwBefore,
     'the blur writes NOTHING: blur is not a gesture');
  ok(gas.handle({ action: 'state', slug: 'clob' }).blub
       === 'per winifred',
     "winifred's words stand on the sheet");
  ok(cwEd.value === 'per cletus',
     "cletus's draft stays his own business, visibly unsaved");
  ok(cw.window.document.getElementById('desc').classList.contains('hot'),
     'the desc card is HOT (an uncommitted draft): its SAVE stands');
  ok(cw.window.document.querySelector('#desc .go').textContent
       === STR.saveCopy,
     "the blub's commit button wears dreev's copy: SAVE");
  // the reload that used to arrive too late now just shows him
  // winifred's version (his draft died with the page, as drafts do)
  const cw2 = await makePage('/clob?api=' + API_URL);
  await until(() => cw2.window.document.getElementById('descedit').value
    === 'per winifred');
  ok(cw2.window.document.getElementById('descedit').value
       === 'per winifred',
     'the reload shows cletus what winifred actually wrote');
  // ...and cletus's own SAVE is where the collision surfaces:
  // refused by the compare-and-swap in the server's words, his
  // draft kept red and copyable, winifred's words standing
  cw.window.document.querySelector('#desc .go').click();
  await until(() =>
    cw.window.document.getElementById('war-dlg').open);
  ok(cw.window.document.getElementById('war-title').textContent
       === STR.warTitle(1)
     && cwEd.value === 'per cletus'
     && cwEd.classList.contains('error')
     && gas.handle({ action: 'state', slug: 'clob' }).blub
          === 'per winifred',
     'his save bounces off the compare-and-swap into the war popup:'
     + ' draft red for copying, her words standing');
  await until(() =>
    cw.window.document.querySelector('#war-diff .diff-row'));
  ok([...cw.window.document.querySelectorAll('#war-diff .diff-row')]
       .some((r) => r.className.includes('del')
         && r.textContent.includes('per winifred'))
     && [...cw.window.document.querySelectorAll('#war-diff .diff-row')]
       .some((r) => r.className.includes('ins')
         && r.textContent.includes('per cletus')),
     'the popup diffs hers against his, red and green');
  cw.window.document.querySelector('#war-dlg .dlg-x').click();

  // The same law for the bid editor: clicking away sends nothing
  const nb = await makePage('/noblur?api=' + API_URL);
  addName(nb, 'bea');  // self-add: the fresh row is yours, editor live
  await until(() =>
    nb.window.document.querySelector('#tiles .rebid textarea') !== null);
  const nbEd = nb.window.document.querySelector('#tiles .rebid textarea');
  nbEd.focus();
  nbEd.value = '42';
  nbEd.dispatchEvent(new nb.window.Event('input', { bubbles: true }));
  const nbBids = () => apiCalls.filter((r) => r.action === 'bid').length;
  const nbBefore = nbBids();
  nbEd.blur();
  await sleep(150);
  ok(nbBids() === nbBefore,
     'clicking away from a typed bid sends nothing');
  ok(nbEd.value === '42' && nb.window.document
       .querySelector('#tiles .rebid').classList.contains('hot'),
     'the unsent bid stays put, its field hot');
  ok(nb.window.document.querySelector('#tiles .rebid .go').textContent
       === STR.submitCopy('bea'),
     "the bid's commit button names the seat it commits as: dreev's"
     + ' SUBMIT AS words (2026-08-14, the pear postmortem)');
  nb.window.document.querySelector('#tiles .rebid').dispatchEvent(
    new nb.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => gas.handle({ action: 'state', slug: 'noblur' })
    .bidders.length === 1);
  ok(gas.handle({ action: 'state', slug: 'noblur' })
       .bidders.length === 1, 'SUBMIT (or Enter) still commits');
  await until(() => !nb.window.document
    .querySelector('#tiles .rebid').classList.contains('hot'));
  ok(!nb.window.document.querySelector('#tiles .rebid')
       .classList.contains('hot'),
     'settled and left: the field cools and its button stands down');

  // ...but the RENAME field commits on blur (dreev 2026-07-28, the
  // commit taxonomy: a snym is a cheap idempotent label edit —
  // clobber-tolerant, trivially redone — so it gets save-on-blur
  // frictionlessness; bids, the blub, and the auction name keep
  // their deliberate gestures, and the + row keeps its explicit
  // commit because a stray blur must not MINT a seat)
  const nbRow = row(nb.window.document, 'bea');
  const nbName = nbRow.querySelector('.rename input');
  nbName.focus();
  nbName.value = 'beatrix';
  nbName.dispatchEvent(new nb.window.Event('input', { bubbles: true }));
  nbName.blur();
  ok(nbName.defaultValue === 'beatrix',
     'clicking away from an edited name COMMITS it: the baseline'
     + ' follows the label at once');
  ok(!nbRow.querySelector('.rename .go'),
     'no SAVE stands on a blur-committing field: the button retired'
     + ' with the friction');
  await until(() => gas.handle({ action: 'state', slug: 'noblur' })
    .seats.some((s) => s.snym === 'beatrix'));
  ok(gas.handle({ action: 'state', slug: 'noblur' })
       .seats.some((s) => s.snym === 'beatrix'),
     'Enter/SAVE still renames');
  // ...and the SUBMIT pill follows the rename: the label is data,
  // synced like the row's every other mutable
  await until(() => nbRow.querySelector('.rebid .go').textContent
    === STR.submitCopy('beatrix'));
  ok(nbRow.querySelector('.rebid .go').textContent
       === STR.submitCopy('beatrix'),
     "SUBMIT AS follows a rename: the pill names the seat's current"
     + ' snym');

  // ...and the + row: a tapped-away name is NOT added — it waits in
  // the field with its SAVE (the hallway fumble is answered by the
  // visible button now, not by a hidden write)
  const nbAdds = () => apiCalls.filter((r) => r.action === 'add').length;
  const nbAddsBefore = nbAdds();
  const nbPlus = nb.window.document.getElementById('roster-input');
  nbPlus.focus();
  type(nb, 'roster-input', 'carol');
  nbPlus.blur();
  await sleep(150);
  ok(nbAdds() === nbAddsBefore && nbPlus.value === 'carol',
     'a tapped-away + row adds nobody; the name and its SAVE wait');
  ok(nbPlus.closest('.fieldcol').classList.contains('hot'),
     "the + row is hot while it holds an uncommitted name");
  submitName(nb);
  await until(() => row(nb.window.document, 'carol') !== null);
  ok(row(nb.window.document, 'carol') !== null,
     'Enter (or SAVE) still adds');
  // ...and the add SETTLES server-side before the scene moves on:
  // the row above is the optimistic paint, and an add still flying
  // when the gavel falls below would refuse rosterClosed and park
  // its banner over the one this scene asserts (a real race, but
  // not this qual's subject)
  await until(() => gas.handle({ action: 'state', slug: 'noblur' })
    .seats.some((s) => s.snym === 'carol'));

  // Escape stays the universal never-mind: revert, leave, cool
  nbPlus.focus();
  type(nb, 'roster-input', 'dave');
  nbPlus.dispatchEvent(new nb.window.KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true, cancelable: true }));
  ok(nbPlus.value === '' &&
       !nbPlus.closest('.fieldcol').classList.contains('hot'),
     'Escape reverts and cools the field: no button left standing');

  // At the gavel, unsent words are HANDED BACK (dreev's ruling and
  // copy, 2026-08-15, superseding the half-typed-revision-just-
  // STAYS law after the schelling postmortem: the staying draft
  // wore the revealed-card costume and read as the accepted bid —
  // dantheman saw his unsent "signal" while the record said
  // "reel 'm inn", which appeared nowhere on his screen). No
  // phantom auto-submit, still: the sheet keeps the pre-gavel bid;
  // the editor now shows it (the RECORD), the draft slot is
  // pruned, and the banner speaks both truths in dreev's words.
  nbEd.focus();
  nbEd.value = '43';
  nbEd.dispatchEvent(new nb.window.Event('input', { bubbles: true }));
  gas.handle({ action: 'add', slug: 'noblur', snym: 'zed',
    usid: 'usid-nb-zed' });
  gas.handle({ action: 'bid', slug: 'noblur', usid: 'usid-nb-zed',
    xbid: '7', snym: 'zed' });
  // carol (added above, bidless) must bid too or the reveal refuses
  // notReady — and a refused fixture gas.handle returns its error
  // SILENTLY, which cost an hour of qual archaeology here, hence
  // every fixture write below asserts it landed
  const nbCarolUsid = gas.handle({ action: 'state', slug: 'noblur' })
    .seats.find((s) => s.snym === 'carol').usid;
  ok(!gas.handle({ action: 'bid', slug: 'noblur', usid: nbCarolUsid,
       xbid: '9', snym: 'carol' }).error, "carol's fixture bid lands");
  ok(!gas.handle({ action: 'reveal', slug: 'noblur' }).error,
     'the fixture reveal lands');
  await until(() =>
    nb.window.document.body.classList.contains('revealed'));
  ok(nb.window.document.body.classList.contains('revealed'),
     'the page itself changes weather at the close (body.revealed'
     + ' drives the closed tint)');
  ok(!nb.window.document.getElementById('banner').hidden
     && nb.window.document.getElementById('banner').textContent
          .includes(STR.missedGavelBanner('43', '42')),
     "the gavel hands back the unsent words in dreev's copy, naming"
     + ' the draft and the official bid');
  ok(nbEd.disabled && nbEd.value === '42',
     'the frozen editor shows the RECORD — the revealed bid, not'
     + ' the unsent draft in the card costume');
  ok(!('bid' in JSON.parse(nb.window.localStorage
         .getItem('tauction-drafts:noblur') || '{}')),
     'the handed-back draft is pruned: a reload cannot resurrect it');
  const nbGo = nb.window.document.querySelector('#tiles .rebid .go');
  ok(nbGo.disabled
       && nbGo.getAttribute('data-tip') === STR.tooLateGoTip,
     'its SUBMIT grays with the editor and its tip says why');
  const nbFinal = gas.handle({ action: 'state', slug: 'noblur' });
  const nbBeaPid =
    nbFinal.seats.find((s) => s.snym === 'beatrix').usid;
  ok(nbFinal.bids.some((b) => b.usid === nbBeaPid && b.xbid === '42'),
     "the sheet keeps the pre-gavel bid — the dead draft never went");
  ok(nbFinal.bids.some((b) => b.usid === 'usid-nb-zed'),
     'sanity: the reveal actually landed');

  /* --- the arrival face of the same law: the tab that MISSED the
     gavel (closed with its draft unsent) arrives at the already-
     revealed page — same words, same handing back; the predicate
     is state, not a witnessed flip, exactly dantheman's reload. */
  gas.handle({ action: 'add', slug: 'gavelkept', snym: 'ann',
    usid: 'usid-gk-ann' });
  gas.handle({ action: 'add', slug: 'gavelkept', snym: 'zed',
    usid: 'usid-gk-zed' });
  gas.handle({ action: 'bid', slug: 'gavelkept', usid: 'usid-gk-ann',
    xbid: 'aa', snym: 'ann', dvid: 'dev-gk-ann' });
  gas.handle({ action: 'bid', slug: 'gavelkept', usid: 'usid-gk-zed',
    xbid: 'zz', snym: 'zed' });
  gas.handle({ action: 'reveal', slug: 'gavelkept' });
  const gk = await makePage('/gavelkept?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-dvid', 'dev-gk-ann');
    w.localStorage.setItem('tauction-usids',
      '{"gavelkept":"usid-gk-ann"}');
    w.localStorage.setItem('tauction-mybids:gavelkept',
      '{"usid-gk-ann":"aa"}');
    w.localStorage.setItem('tauction-drafts:gavelkept',
      '{"bid":"bb"}');
  });
  await until(() =>
    !gk.window.document.getElementById('banner').hidden);
  ok(gk.window.document.getElementById('banner').textContent
       .includes(STR.missedGavelBanner('bb', 'aa')),
     'arriving at the closed page with a leftover draft speaks the'
     + ' same words: no witnessed flip required');
  ok(myEditor(gk.window.document).value === 'aa'
     && !('bid' in JSON.parse(gk.window.localStorage
            .getItem('tauction-drafts:gavelkept') || '{}')),
     'the arrived editor shows the record and the slot is pruned');

  /* --- 2q2. drafts survive the tab (dreev 2026-07-27) -----------------
     Replicata: start typing a bid, close the tab, come back to the
     auction's URL. Expectata: the draft is right there — hot, its
     button standing — because every uncommitted field lives in
     tauction-drafts:<slug> (this browser only, like tauction-mybids)
     until committed or Escaped. */
  gas.handle({ action: 'add', slug: 'draftkeep', snym: 'lou',
    usid: 'usid-dk-lou' });
  const dk1 = await makePage('/draftkeep?api=' + API_URL);
  addName(dk1, 'kim');  // self-claims (2j)
  await settled(dk1);
  const kimPid = JSON.parse(
    dk1.window.localStorage.getItem('tauction-usids')).draftkeep;
  const dk1ed = myEditor(dk1.window.document);
  dk1ed.value = 'half a tho';
  dk1ed.dispatchEvent(new dk1.window.Event('input', { bubbles: true }));
  type(dk1, 'descedit', 'work in prog');  // the one field whose draft
                                          // deliberately DIES with the
                                          // tab (2026-07-28)
  type(dk1, 'roster-input', 'mel');
  const dk1drafts = JSON.parse(
    dk1.window.localStorage.getItem('tauction-drafts:draftkeep'));
  ok(dk1drafts.bid === 'half a tho'
     && !('blub' in dk1drafts)
     && !('rename:usid-dk-lou' in dk1drafts)
     && dk1drafts.addrow === 'mel',
     'every keystroke of a surviving draft is already in'
     + ' tauction-drafts, keyed by slot — and neither the shared'
     + ' blub (its ghosts read as mid-air collisions) nor renames'
     + ' (they blur-commit; nothing uncommitted outlives focus) are'
     + ' among them (2026-07-28)');
  // the tab closes; the same browser returns to the URL
  const dk1keys = {};
  for (let i = 0; i < dk1.window.localStorage.length; i++) {
    const k = dk1.window.localStorage.key(i);
    dk1keys[k] = dk1.window.localStorage.getItem(k);
  }
  const dk2 = await makePage('/draftkeep?api=' + API_URL, (w) => {
    Object.entries(dk1keys).forEach(([k, v]) =>
      w.localStorage.setItem(k, v));
  });
  await until(() => myEditor(dk2.window.document)
    && myEditor(dk2.window.document).value === 'half a tho');
  const dk2ed = myEditor(dk2.window.document);
  ok(dk2ed.value === 'half a tho' && dk2ed.defaultValue === ''
     && dk2ed.closest('.rebid').classList.contains('hot')
     && dk2.window.document.getElementById('descedit').value === ''
     && dk2.window.document.getElementById('roster-input').value
          === 'mel'
     && row(dk2.window.document, 'lou').querySelector('.rename input')
          .value === 'lou'
     && dk2.window.document.getElementById('banner').hidden,
     'the returning tab holds the surviving drafts — hot, buttons'
     + ' standing — while the blub editor and the names show the'
     + ' database, no ghosts and no alarm');
  submitBid(dk2);
  await settled(dk2);
  await until(() => !('bid' in JSON.parse(
    dk2.window.localStorage.getItem('tauction-drafts:draftkeep'))));
  ok(!('bid' in JSON.parse(
      dk2.window.localStorage.getItem('tauction-drafts:draftkeep'))),
     'a committed bid leaves the draft store: only unsubmitted words'
     + ' persist');
  const dk2lou = row(dk2.window.document, 'lou')
    .querySelector('.rename input');
  dk2lou.focus();
  dk2lou.dispatchEvent(new dk2.window.KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true, cancelable: true }));
  ok(dk2lou.value === 'lou'
     && JSON.parse(dk2.window.localStorage
          .getItem('tauction-drafts:draftkeep'))['rename:usid-dk-lou']
        === undefined,
     'Escape is still never-mind: the draft dies in storage too');

  /* --- 2q3. every limit OBJECTS, never chops (dreev 2026-07-27:
     20 characters for both name kinds; the bid's no-clamp ruling
     goes universal) — keystrokes always land, the field reddens
     live, and the commit is refused before the wire in the server's
     exact words, the draft kept for trimming. ---------------------- */
  const LONGA = 'a'.repeat(21);
  const dLim = await makePage('/?api=' + API_URL);
  const limDoc = dLim.window.document;
  type(dLim, 'slug', LONGA);
  ok(limDoc.getElementById('slug').value === LONGA
     && limDoc.getElementById('slug').classList.contains('error'),
     'all 21 characters of an overlong auction name land, ringed red');
  const limProbes = () => apiCalls.filter((c) =>
    c.slug === LONGA).length;
  commitName(dLim);
  await sleep(80);
  ok(dLim.window.location.pathname === '/'
     && !limDoc.getElementById('banner').hidden
     && limDoc.getElementById('banner').textContent
          .includes(STR.slugTooLongBanner)
     && limProbes() === 0,
     "enter on it is refused before the wire, in the server's words");
  type(dLim, 'slug', 'a'.repeat(20));
  ok(!limDoc.getElementById('slug').classList.contains('error'),
     'trimmed to 20, the objection withdraws live');
  commitName(dLim);
  await until(() => dLim.window.location.pathname !== '/');
  ok(dLim.window.location.pathname === '/' + 'a'.repeat(20),
     'a 20-character auction name commits: the boundary is exact');

  const dLim2 = await makePage('/limits?api=' + API_URL);
  await sleep(20);
  const lim2Doc = dLim2.window.document;
  type(dLim2, 'roster-input', LONGA);
  ok(lim2Doc.getElementById('roster-input').value === LONGA
     && lim2Doc.getElementById('roster-input').classList
          .contains('error'),
     'an overlong participant name lands whole, ringed red live');
  const limAdds = () => apiCalls.filter((c) => c.action === 'add'
    && c.slug === 'limits').length;
  const limAdds0 = limAdds();
  submitName(dLim2);
  await sleep(80);
  ok(limAdds() === limAdds0
     && lim2Doc.getElementById('roster-input').value === LONGA
     && lim2Doc.getElementById('banner').textContent
          .includes(STR.snymTooLongBanner),
     "enter is refused before the wire, in the server's words, text"
     + ' kept for trimming');
  type(dLim2, 'roster-input', 'a'.repeat(20));
  ok(!lim2Doc.getElementById('roster-input').classList
       .contains('error'), 'at 20 the ring withdraws');
  submitName(dLim2);
  await until(() => row(lim2Doc, 'a'.repeat(20)) !== null);
  ok(row(lim2Doc, 'a'.repeat(20)) !== null,
     'a 20-character participant name commits');
  const limName = row(lim2Doc, 'a'.repeat(20))
    .querySelector('.rename input');
  limName.focus();
  limName.value = 'b'.repeat(21);
  limName.dispatchEvent(new dLim2.window.Event('input',
    { bubbles: true }));
  ok(limName.value === 'b'.repeat(21)
     && limName.classList.contains('error'),
     'an overlong RENAME draft also lands whole, ringed live');
  const limRens = () => apiCalls.filter((c) =>
    c.action === 'rename').length;
  const limRens0 = limRens();
  limName.form.dispatchEvent(new dLim2.window.Event('submit',
    { bubbles: true, cancelable: true }));
  await sleep(80);
  ok(limRens() === limRens0 && limName.value === 'b'.repeat(21)
     && lim2Doc.getElementById('banner').textContent
          .includes(STR.snymTooLongBanner),
     'the rename is refused before the wire, in the same words');
  limName.dispatchEvent(new dLim2.window.KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true, cancelable: true }));
  lim2Doc.getElementById('desctoggle').click();  // the mode's way in
  const bigBlub = 'x'.repeat(2001);
  lim2Doc.getElementById('descedit').value = bigBlub;
  lim2Doc.getElementById('descedit').dispatchEvent(
    new dLim2.window.Event('input', { bubbles: true }));
  lim2Doc.getElementById('descedit').dispatchEvent(
    new dLim2.window.Event('input', { bubbles: true }));
  ok(lim2Doc.getElementById('descedit').value.length === 2001
     && lim2Doc.getElementById('descedit').classList.contains('error'),
     'all 2001 blub characters land (the silent maxlength clamp is'
     + ' dead), ringed red live');
  const limDescs = () => apiCalls.filter((c) =>
    c.action === 'describe').length;
  const limDescs0 = limDescs();
  lim2Doc.getElementById('descgo').click();
  await sleep(80);
  ok(limDescs() === limDescs0
     && lim2Doc.getElementById('descedit').value === bigBlub
     && !lim2Doc.getElementById('desc').classList.contains('viewing')
     && lim2Doc.getElementById('banner').textContent
          .includes(STR.blubTooLongBanner),
     "SAVE is refused before the wire in the server's words; the"
     + ' draft stays in the open editor');
  // Cmd/Ctrl+Enter commits the blub from the keyboard (the textarea
  // convention; plain Enter stays a newline)
  lim2Doc.getElementById('descedit').value = 'shipshape';
  lim2Doc.getElementById('descedit').dispatchEvent(
    new dLim2.window.Event('input', { bubbles: true }));
  lim2Doc.getElementById('descedit').dispatchEvent(
    new dLim2.window.Event('input', { bubbles: true }));
  lim2Doc.getElementById('descedit').dispatchEvent(
    new dLim2.window.KeyboardEvent('keydown',
      { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
  await until(() => gas.handle({ action: 'state', slug: 'limits' })
    .blub === 'shipshape');
  ok(gas.handle({ action: 'state', slug: 'limits' })
       .blub === 'shipshape'
     && lim2Doc.getElementById('desc').classList.contains('viewing'),
     'Cmd/Ctrl+Enter commits the blub from the keyboard');

  /* --- 2q4. the auction name wears its button too (dreev, after
     finding it buttonless: the ONE irreversible field must show its
     commit, not hide it behind an invisible Enter) ----------------- */
  const dCrea = await makePage('/?api=' + API_URL);
  const creaDoc = dCrea.window.document;
  ok(creaDoc.activeElement === creaDoc.getElementById('slug')
     && creaDoc.getElementById('namego').disabled
     && creaDoc.getElementById('namego').textContent === STR.startCopy(''),
     'the landing page parks the caret in the name field (the'
     + " arrival-caret law) beside its one visible action, in dreev's"
     + ' copy, grayed until there is a name to commit');
  ok(creaDoc.getElementById('share').disabled
     && !creaDoc.getElementById('help').disabled,
     'unnamed: share is a link to nowhere, disabled; help stays live');
  type(dCrea, 'slug', 'poker');
  ok(!creaDoc.getElementById('namego').disabled
     && creaDoc.querySelector('.field').classList.contains('hot')
     && creaDoc.getElementById('namego').textContent
          === STR.startCopy('poker'),
     'the first typed characters arm it — and the label narrates the'
     + ' deed, live: the typed name rides in the button copy');
  creaDoc.getElementById('namego').click();
  await until(() => dCrea.window.location.pathname === '/poker');
  // disabling a focused field blurs it in real Chrome but not in
  // jsdom (the long-known gap, and jsdom won't blur() a disabled
  // element either) — moving focus on models the browser truth
  creaDoc.getElementById('roster-input').focus();
  /* Replicata (dreev 2026-07-28: "you click a button, it becomes
     disabled while it's processing" — the standard double-submit
     guard): Start is the one button gated on a real round-trip (the
     name probe). Expectata: disabled the moment it's pressed, until
     the probe settles; a double-click fires ONE probe. Resultata
     pre-fix: armed throughout — a double-click double-probed. */
  const dBusyGo = await makePage('/?api=' + API_URL);
  const busyDoc = dBusyGo.window.document;
  type(dBusyGo, 'slug', 'busygo');
  mockDelay = 300;
  const busyProbes = () => apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'busygo').length;
  busyDoc.getElementById('namego').click();
  busyDoc.getElementById('namego').click();  // the double-click
  ok(busyDoc.getElementById('namego').disabled,
     'Start disables the moment it is pressed: processing');
  await until(() => dBusyGo.window.location.pathname === '/busygo');
  mockDelay = 0;
  ok(busyProbes() === 1,
     'the double-click fired ONE probe: the disable is the guard');
  /* ...and the KEYBOARD path honors the same guard (Sol's audit #8:
     Enter bypassed the disabled button and double-probed) */
  const dEnterGo = await makePage('/?api=' + API_URL);
  type(dEnterGo, 'slug', 'entergo');
  mockDelay = 300;
  const enterProbes = () => apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'entergo').length;
  commitName(dEnterGo);
  commitName(dEnterGo);  // the double-Enter
  await until(() => dEnterGo.window.location.pathname === '/entergo');
  mockDelay = 0;
  ok(enterProbes() === 1,
     'double-Enter likewise fires ONE probe: processing gates the'
     + ' gesture, not just the button');
  /* ...and the SAME convention's fences on the optimistic buttons,
     where instant retirement plays the disable's role: a double
     press sends ONE write. */
  gas.handle({ action: 'describe', slug: 'dblsave', base: 0,
    blub: '' });
  const dDbl = await makePage('/dblsave?api=' + API_URL);
  const dblDoc = dDbl.window.document;
  dblDoc.getElementById('descedit').value = 'once';
  dblDoc.getElementById('descedit').dispatchEvent(
    new dDbl.window.Event('input', { bubbles: true }));
  dblDoc.getElementById('descgo').click();
  dblDoc.getElementById('descgo').click();  // the double-click
  await until(() => gas.handle({ action: 'state', slug: 'dblsave' })
    .blub === 'once');
  ok(apiCalls.filter((c) => c.action === 'describe'
       && c.slug === 'dblsave').length === 1,
     'a double-pressed blub SAVE sends one write: the field went'
     + ' clean at the first press and a clean commit is a no-op');

  ok(dCrea.window.location.pathname === '/poker'
     && creaDoc.getElementById('slug').disabled
     && !creaDoc.getElementById('share').disabled
     && !creaDoc.querySelector('.field').classList.contains('hot'),
     'pressing it commits exactly like Enter: the auction exists,'
     + ' the name is stone, the button stands down, share wakes');

  /* --- 2p2. a rename that loses the race reddens the FIELD ------------
     Replicata: the local roster is a poll behind — someone else just
     added zed — and you rename bob to zed. The client's own dupe guard
     can't know, the server refuses. Expectata: the banner plus the
     name field itself turning red (cleared on input), same recipe as
     every other field objection. --------------------------------- */
  gas.handle({ action: 'add', slug: 'renrace',
    snym: 'alice', usid: 'usid-renrace-alice' });
  gas.handle({ action: 'add', slug: 'renrace',
    snym: 'bob', usid: 'usid-renrace-bob' });
  const dR = await makePage('/renrace?api=' + API_URL);
  await sleep(20);
  gas.handle({ action: 'add', slug: 'renrace',
    snym: 'zed', usid: 'usid-renrace-zed' });
  const bobName = dR.window.document
    .querySelector('.tile[data-snym="bob"] .rename input');
  bobName.value = 'zed';
  bobName.form.dispatchEvent(
    new dR.window.Event('submit', { bubbles: true, cancelable: true }));
  // the banner lands with the refusal but the optimistic 'zed' label
  // is only walked back by the RECOVERY snapshot a beat later — wait
  // for both truths (this raced: a null tile crashed the suite once)
  await until(() => !dR.window.document.getElementById('banner').hidden
    && dR.window.document
         .querySelector('.tile[data-snym="bob"] .rename input') !== null);
  const recoveredBobName = dR.window.document
    .querySelector('.tile[data-snym="bob"] .rename input');
  ok(dR.window.document.getElementById('banner').textContent
       .includes(STR.nameTakenBanner)
     && recoveredBobName.classList.contains('error')
     && recoveredBobName.isConnected,
     'the lost rename race: banner in the server\'s words AND the name'
     + ' field itself red — the problem localized');
  recoveredBobName.dispatchEvent(
    new dR.window.Event('input', { bubbles: true }));
  ok(!recoveredBobName.classList.contains('error'),
     'the red clears at the next keystroke');

  /* --- 2p2a. a refused self-rename cannot move identity ---------------
     Replicata: this browser is alice; before its next poll, someone
     adds zed and alice renames herself to zed. Expectata: the stale
     collision refuses loudly; identity and bid memory are untouched
     BY CONSTRUCTION (they key on the usid, which no rename request
     ever changes) — the field reddens with the text kept, and zed's
     row is never claimed. */
  gas.handle({ action: 'add', slug: 'selfrenrace',
    snym: 'alice', usid: 'usid-selfrenrace-alice' });
  gas.handle({ action: 'add', slug: 'selfrenrace',
    snym: 'bob', usid: 'usid-selfrenrace-bob' });
  const selfBids = '{"usid-selfrenrace-alice":"alice draft"}';
  const dSelfRen = await makePage('/selfrenrace?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-usids',
      '{"selfrenrace":"usid-selfrenrace-alice"}');
    w.localStorage.setItem('tauction-mybids:selfrenrace', selfBids);
  });
  gas.handle({ action: 'add', slug: 'selfrenrace',
    snym: 'zed', usid: 'usid-selfrenrace-zed' });
  renameTo(dSelfRen, 'alice', 'zed');
  await until(() => !dSelfRen.window.document
    .getElementById('banner').hidden);
  await until(() => row(dSelfRen.window.document, 'alice')
    && row(dSelfRen.window.document, 'alice').classList.contains('mine'));
  const restoredAlice = row(dSelfRen.window.document, 'alice')
    .querySelector('.rename input');
  ok(dSelfRen.window.localStorage.getItem('tauction-usids')
       === '{"selfrenrace":"usid-selfrenrace-alice"}'
     && dSelfRen.window.localStorage.getItem(
       'tauction-mybids:selfrenrace') === selfBids
     && restoredAlice.classList.contains('error')
     && restoredAlice.isConnected
     && !row(dSelfRen.window.document, 'zed').classList.contains('mine'),
     'the refused self-rename leaves identity and bid memory untouched'
     + ' by construction; the field objects, zed is never claimed');
  ok(dB.window.document.getElementById('descedit').value === 'B version'
     && gas.handle({ action: 'state', slug: 'descy' }).blub
          === 'A version',
     "B's words survive in B's editor; A's words survive on the server");
  await until(() =>  // the bounce boots B straight back into the editor
    !dB.window.document.getElementById('desc').classList
      .contains('viewing'));
  ok(dB.window.document.getElementById('descedit').classList
       .contains('error')
     && dB.window.document.getElementById('descedit').value
          === 'B version',
     'a bounced commit reopens the EDITOR with the field red (the'
     + ' banner is global; the problem is THIS box) and your words'
     + ' intact');
  ok(dB.window.document.activeElement
       === dB.window.document.getElementById('roster-input'),
     "...but it never STEALS the caret from the field B moved on to"
     + ' (the arrival-caret law): the red editor waits its turn');
  ok(dB.window.document.getElementById('descview').textContent
       .includes('B version'),
     'the pane is the PREVIEW while the editor is open (README blub'
     + " spec item 5): B's words stay painted; what won surfaces in"
     + ' the war popup, not by flipping the pane');
  dB.window.document.querySelector('#war-dlg .dlg-x').click();
  dB.window.document.getElementById('descedit')
    .dispatchEvent(new dB.window.Event('input', { bubbles: true }));
  ok(!dB.window.document.getElementById('descedit').classList
       .contains('error'),
     'the red clears at the next keystroke, like every field objection');
  // B mashes SAVE unrepentant after dismissing: the collision
  // refuses again — take 2, escalated title (README items 12-13) —
  // and A's win stands
  dB.window.document.getElementById('descgo').click();
  await until(() =>
    dB.window.document.getElementById('war-dlg').open);
  ok(dB.window.document.getElementById('war-title').textContent
       === STR.warTitle(2)
     && gas.handle({ action: 'state', slug: 'descy' }).blub
          === 'A version',
     'insisting bounces again as TAKE 2, in the escalated title:'
     + " repeat SAVEs never clobber A's win");
  dB.window.document.querySelector('#war-dlg .dlg-x').click();

  /* --- 2k. the alice race: two machines, one seat ------------------------
     Replicata (dreev's report, re-ruled 2026-07-21 after faire's
     /carnoon lockout): machine 1 and machine 2 both have the auction
     open, alice unclaimed on both screens. Machine 1 claims alice;
     before machine 2's page hears about it (no poll yet), machine 2
     clicks alice's star too. Expectata (claims are a consistency
     marker, not auth): the later claim TAKES the seat — last write
     wins, one holder at a time — and machine 1 converges to the new
     truth bannerlessly, its unseated star filled but LIVE (one tap
     takes it back). Resultata pre-flip: first come, first served,
     which locked faire out of her own seat when Safari re-minted her
     device id. */
  gas.handle({ action: 'add', slug: 'race2',
    snym: 'alice', usid: 'usid-race2-alice' });
  gas.handle({ action: 'add', slug: 'race2',
    snym: 'bea', usid: 'usid-race2-bea' });
  const r1 = await makePage('/race2?api=' + API_URL);
  const r2 = await makePage('/race2?api=' + API_URL);
  claimRow(r1, 'alice');
  await until(() => gas.handle({ action: 'state', slug: 'race2' })
    .claims['usid-race2-alice'] !== undefined);
  ok(!row(r2.window.document, 'alice').querySelector('.tu').disabled,
     "machine 2 hasn't polled yet: its stale screen still offers alice");
  claimRow(r2, 'alice');  // the race click: the takeover
  await until(() => gas.handle({ action: 'state', slug: 'race2' })
    .claims['usid-race2-alice']
      === r2.window.localStorage.getItem('tauction-dvid'));
  ok(row(r2.window.document, 'alice').classList.contains('mine')
     && r2.window.document.getElementById('banner').hidden,
     'the later claim TAKES the seat: machine 2 is alice, no drama');
  await until(() => row(r1.window.document, 'alice')
    .querySelector('.tu').classList.contains('taken'));
  ok(!row(r1.window.document, 'alice').classList.contains('mine')
     && !row(r1.window.document, 'alice').querySelector('.tu').disabled
     && r1.window.document.getElementById('banner').hidden,
     'machine 1 converges bannerlessly: unseated, its star filled but'
     + ' LIVE — one more tap would take the seat right back');
  // machine 1's consolation: bea is open, and life goes on
  claimRow(r1, 'bea');
  await until(() => gas.handle({ action: 'state', slug: 'race2' })
    .claims['usid-race2-bea'] !== undefined);
  ok(row(r1.window.document, 'bea').classList.contains('mine'),
     'machine 1 claims the open seat instead and lives happily');

  /* --- 2k2. seat-race stress battery (dreev: "stress-qual it") ----------
     Every way two machines can want the same seat in a NEW auction. */
  // (i) truly simultaneous clicks: both ops in flight at once
  gas.handle({ action: 'add', slug: 'race4',
    snym: 'alice', usid: 'usid-race4-alice' });
  const s1 = await makePage('/race4?api=' + API_URL);
  const s2 = await makePage('/race4?api=' + API_URL);
  mockDelay = 250;  // both claims fly together
  claimRow(s1, 'alice');
  claimRow(s2, 'alice');
  ok(row(s1.window.document, 'alice').classList.contains('mine')
     && row(s2.window.document, 'alice').classList.contains('mine'),
     'both machines are optimistic while their claims fly');
  await sleep(900);
  mockDelay = 0;
  const claim4 = gas.handle({ action: 'state', slug: 'race4' })
    .claims['usid-race4-alice'];
  const dev1 = s1.window.localStorage.getItem('tauction-dvid');
  const dev2 = s2.window.localStorage.getItem('tauction-dvid');
  ok(claim4 === dev1 || claim4 === dev2,
     'exactly one of the simultaneous claims wins on the server');
  const winner = claim4 === dev1 ? s1 : s2;
  const loser = claim4 === dev1 ? s2 : s1;
  await until(() =>
    row(loser.window.document, 'alice').querySelector('.tu').classList
      .contains('taken'));
  ok(row(winner.window.document, 'alice').classList.contains('mine')
     && !row(loser.window.document, 'alice').classList.contains('mine')
     && loser.window.document.getElementById('banner').hidden,
     'the loser converges to taken, bannerlessly; the winner holds');
  // (ii) tapping the taken star TAKES the seat back (faire's one-tap
  // recovery: a new browser identity reclaims her own seat)
  claimRow(loser, 'alice');
  await until(() => gas.handle({ action: 'state', slug: 'race4' })
    .claims['usid-race4-alice']
      === loser.window.localStorage.getItem('tauction-dvid'));
  await until(() => row(winner.window.document, 'alice')
    .querySelector('.tu').classList.contains('taken'));
  ok(row(loser.window.document, 'alice').classList.contains('mine')
     && !row(winner.window.document, 'alice').classList.contains('mine')
     && winner.window.document.getElementById('banner').hidden,
     'the taken star is LIVE: one tap takes the seat back, and the'
     + ' unseated machine converges quietly');
  // (iii) the new holder releases; the seat reopens and the unseated
  // machine re-latches by its remembered hint — no click, no noise
  claimRow(loser, 'alice');  // own lit star: release
  await until(() => gas.handle({ action: 'state', slug: 'race4' })
    .claims['usid-race4-alice'] === undefined);
  await until(() =>
    row(winner.window.document, 'alice').classList.contains('mine'));
  ok(!row(winner.window.document, 'alice').querySelector('.tu').classList
       .contains('taken')
     && winner.window.document.getElementById('banner').hidden,
     'released seats RE-LATCH the unseated automatically: their'
     + ' machine never forgot who they wanted to be — gold star, no'
     + ' click, no noise');

  /* --- 2k3. the takeover paints AT THE TAP, never a beat later ----------
     Replicata (dreev's item 4, 2026-08-14): machine 2 sees alice
     dibsed by machine 1 (registered claim, no bid). Machine 2 taps
     the star. Expectata: the seat is machine 2's ON THE TAP —
     gold star, editor ready — with the wire catching up behind, the
     way every other optimistic write in this app paints. Resultata
     pre-fix: nothing happened for a full round trip (seconds, on
     live Apps Script) and the seat lit up belatedly, because
     usidAmong let the rival's REGISTERED claim outrank the ledger
     this browser had just written — dreev's "appears to be a no-op"
     class of bug. */
  gas.handle({ action: 'add', slug: 'tapnow', snym: 'alice',
    usid: 'usid-tapnow-alice' });
  gas.handle({ action: 'claim', slug: 'tapnow', usid: 'usid-tapnow-alice',
    dvid: 'dev-tapnow-rival', anym: 'the rival' });
  const dTap = await makePage('/tapnow?api=' + API_URL);
  await until(() => row(dTap.window.document, 'alice')
    .querySelector('.tu').classList.contains('taken'));
  mockDelay = 400;             // the wire is slow; the paint must not wait
  claimRow(dTap, 'alice');
  ok(row(dTap.window.document, 'alice').classList.contains('mine')
     && row(dTap.window.document, 'alice').querySelector('.tu')
          .classList.contains('selected')
     && dTap.window.document.querySelector('#tiles .rebid textarea'),
     'the tap paints NOW: gold star and a ready editor, while the'
     + ' claim is still on the wire');
  await until(() => gas.handle({ action: 'state', slug: 'tapnow' })
    .claims['usid-tapnow-alice']
      === dTap.window.localStorage.getItem('tauction-dvid'));
  mockDelay = 0;
  ok(row(dTap.window.document, 'alice').classList.contains('mine')
     && dTap.window.document.getElementById('banner').hidden,
     'and the settle confirms it: still mine, no banner');
  // ...and a REFUSED stake walks back truthfully (the aloft
  // precedent). The honest way to ask for a bound seat is a STALE
  // SCREEN: bea is merely claimed in this page's picture — live
  // star — while the holder's bid has already bonded her on the
  // server. The pulse is held mid-fetch so the picture can't heal
  // before the tap.
  gas.handle({ action: 'add', slug: 'tapback', snym: 'bea',
    usid: 'usid-tapback-bea' });
  gas.handle({ action: 'claim', slug: 'tapback', usid: 'usid-tapback-bea',
    dvid: 'dev-tapback-holder', anym: 'the holder' });
  const dBack = await makePage('/tapback?api=' + API_URL);
  await until(() => row(dBack.window.document, 'bea')
    .querySelector('.tu').classList.contains('taken') && drained());
  let holdPulse;
  pulseWait = new Promise((resolve) => { holdPulse = resolve; });
  gas.handle({ action: 'bid', slug: 'tapback', snym: 'bea',
    usid: 'usid-tapback-bea', xbid: 'bound words',
    dvid: 'dev-tapback-holder', anym: 'the holder' });
  ok(!row(dBack.window.document, 'bea').querySelector('.tu').disabled,
     "the stale screen still offers bea: this page hasn't heard"
     + ' about the bond');
  claimRow(dBack, 'bea');
  ok(row(dBack.window.document, 'bea').classList.contains('mine'),
     'the optimistic stake paints even when the server will refuse');
  pulseWait = Promise.resolve();
  holdPulse();
  await until(() =>
    !dBack.window.document.getElementById('banner').hidden);
  await until(() =>
    !row(dBack.window.document, 'bea').classList.contains('mine'));
  ok(row(dBack.window.document, 'bea').querySelector('.tu')
       .classList.contains('taken')
     && row(dBack.window.document, 'bea').querySelector('.tu').disabled,
     'the refusal walks the picture back: the seat returns to its'
     + ' bond holder — dead star now — beside the banner saying why');

  /* --- 2k4. unseated with words in hand: the draft is SAID, not lost -----
     Replicata (dreev's item 5): type a bid without submitting, then
     have someone else take your (bidless) seat. Expectata: the
     words are safe — they are the browser's draft, not the seat's —
     and the app SAYS so instead of letting the editor vanish
     silently. Resultata pre-fix: the editor disappeared with no
     banner, reading as "my typing was thrown away". */
  gas.handle({ action: 'add', slug: 'unseat', snym: 'ann',
    usid: 'usid-unseat-ann' });
  gas.handle({ action: 'add', slug: 'unseat', snym: 'bob',
    usid: 'usid-unseat-bob' });
  const dUnseat = await makePage('/unseat?api=' + API_URL);
  claimRow(dUnseat, 'ann');
  await until(() => myEditor(dUnseat.window.document) && drained());
  myEditor(dUnseat.window.document).value = 'my unsent words';
  myEditor(dUnseat.window.document).dispatchEvent(
    new dUnseat.window.Event('input', { bubbles: true }));
  gas.handle({ action: 'claim', slug: 'unseat', usid: 'usid-unseat-ann',
    dvid: 'dev-unseat-rival', anym: 'the usurper' });
  await until(() =>
    !dUnseat.window.document.getElementById('banner').hidden);
  ok(dUnseat.window.document.getElementById('banner').textContent
       .includes(STR.unseatedBanner('ann', 'my unsent words'))
     && !row(dUnseat.window.document, 'ann').classList.contains('mine'),
     'losing your seat with unsent words BANNERS, naming the seat'
     + ' taken and handing the words back: the disappearance is'
     + ' spoken, not silent');
  ok(JSON.parse(dUnseat.window.localStorage
       .getItem('tauction-drafts:unseat')).bid === 'my unsent words',
     '...and the words are still in the draft store, untouched');
  claimRow(dUnseat, 'bob');
  await until(() => myEditor(dUnseat.window.document));
  ok(myEditor(dUnseat.window.document).value === 'my unsent words',
     '...so they come home at the next seat, as the draft law says');
  // the quiet case stays quiet: unseated with NOTHING typed says
  // nothing — the filled star already tells that story
  const dQuiet = await makePage('/unseat?api=' + API_URL);
  claimRow(dQuiet, 'bob');
  await until(() => myEditor(dQuiet.window.document) && drained());
  gas.handle({ action: 'claim', slug: 'unseat', usid: 'usid-unseat-bob',
    dvid: 'dev-unseat-rival2', anym: 'another usurper' });
  await until(() =>
    !row(dQuiet.window.document, 'bob').classList.contains('mine'));
  ok(dQuiet.window.document.getElementById('banner').hidden,
     'unseated with nothing typed: no banner — nothing was at stake');

  /* --- 2k5. tentative vs bound: the tip says which ------------------------
     Replicata (dreev's item 6): a claimed-but-bidless seat and a
     bound one look the same in the tip. Expectata: the bidless
     claim reads "Tentatively claimed by..." (dreev's copy — it is
     still usurpable), the bound one keeps the plain "Claimed
     by...". */
  gas.handle({ action: 'add', slug: 'tenta', snym: 'ann',
    usid: 'usid-tenta-ann' });
  gas.handle({ action: 'add', slug: 'tenta', snym: 'bob',
    usid: 'usid-tenta-bob' });
  gas.handle({ action: 'claim', slug: 'tenta', usid: 'usid-tenta-ann',
    dvid: 'dev-tenta-soft', anym: 'soft device' });
  gas.handle({ action: 'bid', slug: 'tenta', snym: 'bob',
    usid: 'usid-tenta-bob', xbid: 'bound', dvid: 'dev-tenta-hard',
    anym: 'hard device' });
  const dTent = await makePage('/tenta?api=' + API_URL);
  await until(() => row(dTent.window.document, 'bob')
    .querySelector('.tu').classList.contains('taken'));
  ok(row(dTent.window.document, 'ann').querySelector('.tu')
       .getAttribute('data-tip') === STR.tentativeTip('soft device')
     && !row(dTent.window.document, 'ann').querySelector('.tu').disabled,
     "a bidless claim is TENTATIVE: dreev's copy says so, and the"
     + ' star stays live to prove it');
  ok(row(dTent.window.document, 'bob').querySelector('.tu')
       .getAttribute('data-tip') === STR.claimedByTip('hard device')
     && row(dTent.window.document, 'bob').querySelector('.tu').disabled,
     'a bound seat keeps the plain claimed-by words, on a dead star');

  /* --- 2k6. THE AKAS: a rival's blub says who they've been -------------
     Replicata (dreev 2026-08-15, choosing server-side derivation
     over a localStorage list): the same device bids as alice in one
     auction and shows up in another. Expectata: everywhere a rival's
     anym renders — the star tips, the pencil's someone-(anym), the
     bidSeatHeld/seatTaken banners — the names it has bid under
     ELSEWHERE ride behind it (dreev's copy: "; previously bidding
     as alice"), newest first, current labels; a device with no
     bids elsewhere reads exactly as before; and your OWN tips keep
     the bare ANYM. Resultata pre-fix: the anym alone. */
  ok(STR.withAkas('bare anym', []) === 'bare anym',
     'no akas, no tail: an akas-less device reads exactly as before');
  ok(STR.withAkas('x', ['zed']) === 'x' + STR.previouslyAs + 'zed'
     && STR.withAkas('x', ['zed', 'quux']).startsWith('x' + STR.previouslyAs)
     && STR.withAkas('x', ['zed', 'quux']).includes('zed')
     && STR.withAkas('x', ['zed', 'quux']).includes('quux')
     && STR.withAkas('x', ['zed', 'quux']).indexOf('zed')
          < STR.withAkas('x', ['zed', 'quux']).indexOf('quux'),
     "the tail follows the anym — dreev's phrase, then every aka in"
     + ' order');
  gas.handle({ action: 'add', slug: 'akaelse', snym: 'alice',
    usid: 'usid-akaelse-alice' });
  gas.handle({ action: 'bid', slug: 'akaelse', snym: 'alice',
    usid: 'usid-akaelse-alice', xbid: 'elsewhere', dvid: 'dev-aka-soft',
    anym: 'soft aka' });
  gas.handle({ action: 'add', slug: 'akaelse2', snym: 'robert',
    usid: 'usid-akaelse2-robert' });
  gas.handle({ action: 'bid', slug: 'akaelse2', snym: 'robert',
    usid: 'usid-akaelse2-robert', xbid: 'elsewhere too',
    dvid: 'dev-aka-hard', anym: 'hard aka' });
  gas.handle({ action: 'add', slug: 'akapage', snym: 'ann',
    usid: 'usid-akapage-ann' });
  gas.handle({ action: 'add', slug: 'akapage', snym: 'bob',
    usid: 'usid-akapage-bob' });
  gas.handle({ action: 'add', slug: 'akapage', snym: 'cid',
    usid: 'usid-akapage-cid' });
  gas.handle({ action: 'claim', slug: 'akapage', usid: 'usid-akapage-ann',
    dvid: 'dev-aka-soft', anym: 'soft aka' });
  // (tbid is minted strictly increasing PER AUCTION; two bids by one
  // device in different slugs inside one wall-clock ms tie, and a tie
  // falls to row order — so every ordering-sensitive cross-slug bid
  // here waits out the millisecond, gas 18e's idiom)
  { const t = Date.now(); while (Date.now() - t < 3); }
  gas.handle({ action: 'bid', slug: 'akapage', snym: 'bob',
    usid: 'usid-akapage-bob', xbid: 'bound', dvid: 'dev-aka-hard',
    anym: 'hard aka' });
  gas.handle({ action: 'claim', slug: 'akapage', usid: 'usid-akapage-cid',
    dvid: 'dev-aka-none', anym: 'plain aka' });
  const dAka = await makePage('/akapage?api=' + API_URL);
  const akaDoc = dAka.window.document;
  await until(() => row(akaDoc, 'bob').querySelector('.tu')
    .classList.contains('taken') && row(akaDoc, 'cid')
    .querySelector('.tu').classList.contains('taken'));
  ok(row(akaDoc, 'ann').querySelector('.tu').getAttribute('data-tip')
       === STR.tentativeTip(STR.withAkas('soft aka', ['alice'])),
     "a tentative claimant's tip carries the name they bid under"
     + ' elsewhere');
  ok(row(akaDoc, 'bob').querySelector('.tu').getAttribute('data-tip')
       === STR.claimedByTip(STR.withAkas('hard aka', ['robert'])),
     "a bound holder's tip carries theirs");
  ok(row(akaDoc, 'cid').querySelector('.tu').getAttribute('data-tip')
       === STR.tentativeTip('plain aka'),
     'a device with no bids elsewhere reads exactly as before');
  // the picture follows the record: when the soft claimant bids
  // elsewhere under a NEW name, this page's tip grows it at the next
  // poll (akas are in the render fingerprint, like anyms)
  gas.handle({ action: 'add', slug: 'akaelse3', snym: 'alicia',
    usid: 'usid-akaelse3-alicia' });
  { const t = Date.now(); while (Date.now() - t < 3); }
  gas.handle({ action: 'bid', slug: 'akaelse3', snym: 'alicia',
    usid: 'usid-akaelse3-alicia', xbid: 'newer name',
    dvid: 'dev-aka-soft', anym: 'soft aka' });
  dAka.window.__intervals.find((i) => i.ms === 5000).fn();
  await until(() => row(akaDoc, 'ann').querySelector('.tu')
    .getAttribute('data-tip')
      === STR.tentativeTip(STR.withAkas('soft aka', ['alicia', 'alice'])));
  ok(true, "a new name elsewhere reaches this page's tip, newest first");
  // the pencil: a walk-in editor's someone-(anym) carries its akas
  gas.handle({ action: 'editing', slug: 'akapage', usid: '',
    dvid: 'dev-aka-hard', anym: 'hard aka' });
  dAka.window.__intervals.find((i) => i.ms === 5000).fn();
  await until(() => akaDoc.getElementById('desc').classList
    .contains('scribbling'));
  ok(akaDoc.getElementById('desctoggle').dataset.tip
       === STR.descVerTip(0) + ' ' + STR.editingBy(
            STR.someoneOn(STR.withAkas('hard aka', ['robert']))),
     "the pencil names a walk-in editor by anym AND akas");
  gas.handle({ action: 'editing', slug: 'akapage', usid: '',
    dvid: 'dev-aka-hard', anym: 'hard aka', stop: true });
  // the refusals that name who beat you carry the akas beside the
  // anym — the copy is derived, never quoted
  ok(STR.gameRefusals.bidSeatHeld({ anym: 'hard aka', snym: 'bob',
        akas: ['robert'] })
       .includes(STR.withAkas('hard aka', ['robert']))
     && STR.gameRefusals.seatTaken({ anym: 'soft aka', snym: 'ann',
        akas: ['alicia', 'alice'] })
       .includes(STR.withAkas('soft aka', ['alicia', 'alice'])),
     'bidSeatHeld and seatTaken render the winner with their akas');
  // ...and end to end: a stale screen's stake on the bound seat
  // banners the holder's akas
  gas.handle({ action: 'add', slug: 'akaref', snym: 'dee',
    usid: 'usid-akaref-dee' });
  gas.handle({ action: 'claim', slug: 'akaref', usid: 'usid-akaref-dee',
    dvid: 'dev-aka-hard', anym: 'hard aka' });
  const dAkaRef = await makePage('/akaref?api=' + API_URL);
  await until(() => row(dAkaRef.window.document, 'dee').querySelector('.tu')
    .classList.contains('taken') && drained());
  let holdAkaPulse;
  pulseWait = new Promise((resolve) => { holdAkaPulse = resolve; });
  gas.handle({ action: 'bid', slug: 'akaref', snym: 'dee',
    usid: 'usid-akaref-dee', xbid: 'bound now', dvid: 'dev-aka-hard',
    anym: 'hard aka' });
  claimRow(dAkaRef, 'dee');
  pulseWait = Promise.resolve();
  holdAkaPulse();
  await until(() =>
    !dAkaRef.window.document.getElementById('banner').hidden);
  ok(dAkaRef.window.document.getElementById('banner-msg').textContent
       === STR.gameRefusals.bidSeatHeld({ anym: 'hard aka', snym: 'dee',
            akas: ['bob', 'robert'] }),
     "the refusal banner names the holder's akas, newest first (bob"
     + ' from akapage, robert from akaelse2)');
  // your OWN tips read exactly like "someone" (dreev's "extreme
  // anti-magic" ruling, 2026-08-15, honoring his item 9): one
  // composition, withAkas, for every blub. The you-blub's akas are
  // the RECORD's list for this device — the seat the record says is
  // this device's, read off the same map the rival tips read — so
  // the tail lands one settle after your first claim, and before that
  // (unseated, or a claim still in flight) the record has nothing on
  // you here and the tail is empty. Keyed on DVID, never on the seat
  // under the pointer: a flying stake over a rival's tentative claim
  // never borrows the rival's names.
  gas.handle({ action: 'add', slug: 'akaown', snym: 'moi',
    usid: 'usid-akaown-moi' });
  gas.handle({ action: 'bid', slug: 'akaown', snym: 'moi',
    usid: 'usid-akaown-moi', xbid: 'mine elsewhere', dvid: 'dev-aka-me',
    anym: 'me anym' });
  gas.handle({ action: 'add', slug: 'akaown2', snym: 'ego',
    usid: 'usid-akaown2-ego' });
  gas.handle({ action: 'add', slug: 'akaown2', snym: 'ann',
    usid: 'usid-akaown2-ann' });
  gas.handle({ action: 'claim', slug: 'akaown2', usid: 'usid-akaown2-ann',
    dvid: 'dev-aka-soft', anym: 'soft aka' });
  const dOwn = await makePage('/akaown2?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-dvid', 'dev-aka-me');
  });
  await until(() => row(dOwn.window.document, 'ann').querySelector('.tu')
    .classList.contains('taken') && drained());
  // (the anym derived the way the rival-anym pins derive theirs —
  // never a literal; the geo fixture is the harness's Portland)
  const ownAnym = STR.mysteryDevice + ' ' + dOwn.window.navigator.language
    + ' in Portland, OR' + STR.orByTimezone + TZCITY;
  ok(row(dOwn.window.document, 'ego').querySelector('.tu')
       .getAttribute('data-tip') === STR.claimTip(ownAnym),
     'unseated, the record has nothing on you here: the you-blub is'
     + ' the bare ANYM');
  // stake the RIVAL's tentative seat while holding none: the tip is
  // yours at the tap, and it must not wear the rival's names while
  // the claim flies
  mockDelay = 400;
  claimRow(dOwn, 'ann');
  ok(row(dOwn.window.document, 'ann').classList.contains('mine')
     && row(dOwn.window.document, 'ann').querySelector('.tu')
          .getAttribute('data-tip') === STR.disclaimTip(ownAnym),
     "the flying stake's tip is you with the bare ANYM — never the"
     + " rival's akas borrowed off the seat");
  await until(() => gas.handle({ action: 'state', slug: 'akaown2' })
    .claims['usid-akaown2-ann'] === 'dev-aka-me' && drained());
  mockDelay = 0;
  await until(() => row(dOwn.window.document, 'ann').querySelector('.tu')
    .getAttribute('data-tip')
      === STR.disclaimTip(STR.withAkas(ownAnym, ['moi'])));
  ok(true, 'the settle brings the record\'s names for you: "you" now'
     + ' reads exactly like "someone" would');
  // ...and every own-blub site composes the same way: the free seat's
  // claim-as-you tip wears them too, off the same record
  ok(row(dOwn.window.document, 'ego').querySelector('.tu')
       .getAttribute('data-tip')
         === STR.claimTip(STR.withAkas(ownAnym, ['moi'])),
     'the claim-as-you tip on a free seat wears your akas as well:'
     + ' one composition for every blub');

  /* --- 2l. the takeover xbid: claim + bid while the ops fly ---------------
     Replicata: same stale-screen setup, but machine 2 clicks alice's
     star and IMMEDIATELY types a bid while its claim op is still in
     flight (the optimistic editor appears at once). Expectata
     (post-takeover-ruling): the claim TAKES the seat mid-race, the
     bid follows it in on the op chain and lands — exactly faire's
     recovery gesture, star-tap then bid — and machine 1 converges to
     the new truth. (A bare bid carrying a RIVAL device on a held
     seat still refuses server-side, pinned in gas-quals; the UI
     always claims first, so its chain arrives in order.) */
  gas.handle({ action: 'add', slug: 'race3',
    snym: 'alice', usid: 'usid-race3-alice' });
  const r3 = await makePage('/race3?api=' + API_URL);
  const r4 = await makePage('/race3?api=' + API_URL);
  claimRow(r3, 'alice');
  await until(() => gas.handle({ action: 'state', slug: 'race3' })
    .claims['usid-race3-alice'] !== undefined);
  mockDelay = 300;        // r4's ops fly slowly: the window for typing
  claimRow(r4, 'alice');  // stale screen, optimistic editor appears
  typeBid(r4, 'takeover bid');
  submitBid(r4);
  await sleep(900);       // claim + bid land, in chain order
  mockDelay = 0;
  const race3st = gas.handle({ action: 'state', slug: 'race3' });
  ok(bidderNamed(race3st, 'alice') !== undefined
     && race3st.claims['usid-race3-alice']
          === r4.window.localStorage.getItem('tauction-dvid'),
     'the takeover claim and its bid both land: machine 2 is alice,'
     + ' bid in');
  await until(() =>  // the RENDERED truth on the unseated machine
    row(r3.window.document, 'alice').querySelector('.tu').classList
      .contains('taken'));
  ok(!r3.window.document.querySelector('#tiles .rebid')
     && r3.window.document.getElementById('banner').hidden,
     'machine 1 converges to the new truth: taken star, no editor,'
     + ' no banner');

  /* --- 2l2. THE BOND: dreev's 08-13 report made unrepresentable ---------
     Replicata was: machine 2 bids b2 as alice; machine 1 usurps the
     seat and bids b1; machine 2 renders its own dead b2 beside the
     gray star. Post-bond (dreev's ruling, 2026-08-14, retiring
     post-bid usurpation) the middle step refuses: a bid binds its
     seat to the device that placed it, so the takeover tap is dead
     ON the client (gray star, DISABLED) and refused UNDER it
     (server), and a superseded standing bid cannot exist. */
  gas.handle({ action: 'add', slug: 'supers', snym: 'alice',
    usid: 'usid-supers-alice' });
  gas.handle({ action: 'add', slug: 'supers', snym: 'bea',
    usid: 'usid-supers-bea' });
  const sup2 = await makePage('/supers?api=' + API_URL);
  const sup1 = await makePage('/supers?api=' + API_URL);
  claimRow(sup2, 'alice');
  typeBid(sup2, 'b2');
  submitBid(sup2);
  await settled(sup2);
  await until(() =>
    row(sup1.window.document, 'alice').classList.contains('has-bid'));
  const aliceStar1 = row(sup1.window.document, 'alice')
    .querySelector('.tu');
  ok(aliceStar1.classList.contains('taken') && aliceStar1.disabled,
     "alice's star on machine 1: filled AND DEAD — a bound seat"
     + ' cannot be usurped, so the b1-over-b2 state is unreachable'
     + ' by any tap');
  aliceStar1.click();  // a disabled button swallows the click
  await sleep(100);
  ok(!sup1.window.document.querySelector('#tiles .rebid')
     && gas.handle({ action: 'state', slug: 'supers' })
          .claims['usid-supers-alice']
          === sup2.window.localStorage.getItem('tauction-dvid'),
     'the dead star claims nothing: machine 2 keeps the seat');
  // the hand-rolled paths refuse at the server (the exact requests a
  // hacked client would send; the codes are pinned in gas-quals too)
  const theft = gas.handle({ action: 'claim', slug: 'supers',
    usid: 'usid-supers-alice', dvid: 'dev-supers-thief',
    anym: 'the thief' });
  const hijack = gas.handle({ action: 'bid', slug: 'supers',
    snym: 'alice', usid: 'usid-supers-alice', xbid: 'b1',
    dvid: 'dev-supers-thief' });
  ok(theft.error && theft.error.code === 'bidSeatHeld'
     && hijack.error && hijack.error.code === 'bidSeatHeld',
     'the hand-rolled usurp and hijack both refuse at the bond');
  ok(myEditor(sup2.window.document).value === 'b2',
     "machine 2's b2 stands, readable in its own editor, exactly as"
     + ' submitted');
  // ...and bidless dibs stay LIVE (the 07-21 takeover ruling now
  // governs exactly the bidless): bea claimed elsewhere, no bid —
  // sup1 still sees a pressable star
  gas.handle({ action: 'claim', slug: 'supers', usid: 'usid-supers-bea',
    dvid: 'dev-supers-elsewhere', anym: 'a passerby' });
  await until(() => row(sup1.window.document, 'bea')
    .querySelector('.tu').classList.contains('taken'));
  ok(!row(sup1.window.document, 'bea').querySelector('.tu').disabled,
     'a bidless taken star stays LIVE: dibs inform, they lock only'
     + ' at the bond');

  /* --- 2l3. the bond race: the stale tap loses LOUDLY --------------------
     Replicata (dreev's simultaneity question, 2026-08-14): rA and rB
     both see alice open; rA claims and bids first; rB — no poll
     yet — taps alice's still-open star, types, submits. Expectata:
     rB's claim and bid refuse at the bond (banner in the stringles
     words, naming the winner), rB converges to the dead gray star,
     and rB's typed words survive as the BROWSER's draft — claiming
     bea brings them home (the draft-follows-you law). */
  gas.handle({ action: 'add', slug: 'bondrace', snym: 'alice',
    usid: 'usid-bondrace-alice' });
  gas.handle({ action: 'add', slug: 'bondrace', snym: 'bea',
    usid: 'usid-bondrace-bea' });
  const rA = await makePage('/bondrace?api=' + API_URL);
  const rB = await makePage('/bondrace?api=' + API_URL);
  claimRow(rA, 'alice');
  typeBid(rA, 'first words');
  submitBid(rA);
  await settled(rA);
  ok(!row(rB.window.document, 'alice').querySelector('.tu').disabled,
     "rB hasn't polled yet: its stale screen still offers alice");
  claimRow(rB, 'alice');       // the stale tap: optimistic editor
  typeBid(rB, 'late words');
  submitBid(rB);
  await until(() =>
    !rB.window.document.getElementById('banner').hidden);
  const winnerAnym = STR.mysteryDevice + ' '
    + rA.window.navigator.language + ' in Portland, OR'
    + STR.orByTimezone + TZCITY;
  ok(rB.window.document.getElementById('banner').textContent
       .includes(STR.refusalCopy.bidSeatHeld(
            { anym: winnerAnym, snym: 'alice', akas: [] })),
     'the loser banners in the stringles words, naming the winning'
     + " device: dreev's race, decided inside the write lock");
  await until(() => {
    const s = row(rB.window.document, 'alice').querySelector('.tu');
    return s.classList.contains('taken') && s.disabled;
  });
  ok(!rB.window.document.querySelector('#tiles .rebid')
     && !row(rB.window.document, 'alice').classList.contains('mine'),
     'rB converges: dead gray star, no editor, not alice');
  const raceSt = gas.handle({ action: 'state', slug: 'bondrace' });
  ok(bidderNamed(raceSt, 'alice').bcount === 1
     && (raceSt.bids === null)
     && raceSt.claims['usid-bondrace-alice']
          === rA.window.localStorage.getItem('tauction-dvid'),
     "one bid row, rA's: the refused volley left no trace on the log");
  claimRow(rB, 'bea');
  await until(() => myEditor(rB.window.document));
  ok(myEditor(rB.window.document).value === 'late words',
     "rB's typed words followed the browser to its next seat: the"
     + ' draft came home');

  /* --- 2l4. poisoned pre-bond memory dies LOUDLY -------------------------
     Replicata: legacy data — this browser's mybids remembers bidding
     a seat whose standing bid the log attributes to another device
     (dreev's 08-13 toe-stepping experiments minted exactly this).
     Post-bond that state is unmintable, so the client ASSERTS
     instead of quietly re-masking: the poll banners the assert,
     naming the seat, the foreign device, and the localStorage key
     to clear. Revealed pages get NO leniency (dreev's stricter
     ruling, later 2026-08-14: pre-bond history is cleaned by hand-
     editing the database, not by exemption arms in the code). */
  gas.handle({ action: 'add', slug: 'prebond', snym: 'alice',
    usid: 'usid-prebond-alice' });
  gas.handle({ action: 'add', slug: 'prebond', snym: 'bea',
    usid: 'usid-prebond-bea' });
  gas.handle({ action: 'bid', slug: 'prebond', snym: 'alice',
    usid: 'usid-prebond-alice', xbid: 'b1',
    dvid: 'dev-prebond-rival' });
  const dLegacy = await makePage('/prebond?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-dvid', 'dev-prebond-me');
    w.localStorage.setItem('tauction-mybids:prebond',
      '{"usid-prebond-alice":"b2"}');
  });
  await until(() =>
    !dLegacy.window.document.getElementById('banner').hidden);
  const legacyCry = dLegacy.window.document.getElementById('banner')
    .textContent;
  ok(legacyCry.includes('bond broken')
     && legacyCry.includes('usid-prebond-alice')
     && legacyCry.includes('dev-prebond-rival')
     && legacyCry.includes('tauction-mybids:prebond'),
     'pre-bond poisoned memory refuses to render: the banner carries'
     + ' the seat, the foreign device, and the key to clear');
  // ...and a REVEALED page gets the same cry — no exemption arm for
  // history (dreev: "i can always edit the database to clean things
  // up")
  gas.handle({ action: 'bid', slug: 'prebond', snym: 'bea',
    usid: 'usid-prebond-bea', xbid: 'beabid',
    dvid: 'dev-prebond-other' });
  gas.handle({ action: 'reveal', slug: 'prebond' });
  const dLegacyR = await makePage('/prebond?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-dvid', 'dev-prebond-me');
    w.localStorage.setItem('tauction-mybids:prebond',
      '{"usid-prebond-alice":"b2"}');
  });
  await until(() =>
    !dLegacyR.window.document.getElementById('banner').hidden);
  ok(dLegacyR.window.document.getElementById('banner').textContent
       .includes('bond broken')
     && dLegacyR.window.document.getElementById('banner').textContent
          .includes('tauction-mybids:prebond'),
     'revealed pages get NO leniency: the same poisoned memory dies'
     + ' just as loudly — history is cleaned in the database, not'
     + ' excused in the code');

  /* --- 2l6. one device on two seats: the record refuses to pick ----------
     Replicata: a pre-bond (or hand-forged) log where one dvid placed
     the standing bid on TWO seats — bidderBound makes this unmintable
     through the API, so the rows are forged directly. The old code
     shrugged ("last match wins"); dreev's stricter ruling says a
     state the bond forbids must die loudly, naming both seats and
     the marching orders (edit the bids tab). */
  gas.handle({ action: 'add', slug: 'twoseat', snym: 'ann',
    usid: 'usid-twoseat-ann' });
  gas.handle({ action: 'add', slug: 'twoseat', snym: 'ben',
    usid: 'usid-twoseat-ben' });
  gas.handle({ action: 'bid', slug: 'twoseat', snym: 'ann',
    usid: 'usid-twoseat-ann', xbid: 'first seat',
    dvid: 'dev-two-x' });
  gas.handle({ action: 'bid', slug: 'twoseat', snym: 'ben',
    usid: 'usid-twoseat-ben', xbid: 'second seat',
    dvid: 'dev-two-y' });
  gas.handle({ action: 'reveal', slug: 'twoseat' });
  gas.__ss.sheets['bids'].data.forEach((r) => {  // the forgery
    if (r[0] === 'twoseat' && r[1] === 'usid-twoseat-ben') {
      r[4] = 'dev-two-x';
    }
  });
  const dTwo = await makePage('/twoseat?api=' + API_URL, (w) => {
    w.localStorage.setItem('tauction-dvid', 'dev-two-x');
  });
  await until(() =>
    !dTwo.window.document.getElementById('banner').hidden);
  ok(dTwo.window.document.getElementById('banner').textContent
       .includes('usid-twoseat-ann')
     && dTwo.window.document.getElementById('banner').textContent
          .includes('usid-twoseat-ben')
     && dTwo.window.document.getElementById('banner').textContent
          .includes('bond broken'),
     'a device standing on two seats dies loudly, naming both seats:'
     + ' the record refuses to pick a favorite');

  /* --- 2l5. the stale second tab: bidderBound has a face -----------------
     Replicata (the hypothesis in dreev's own ERROR1527 copy, and the
     known two-tabs blind spot): one browser, two tabs, same dvid.
     Tab 1 claims alice and bids — the bond. Tab 2, open since before
     the bid and not yet polled, taps bea's star: the same DEVICE
     asking to claim a second seat while its bid binds it to alice.
     Expectata: the server refuses bidderBound, the banner speaks
     dreev's ERROR1527 words, and bea stays unclaimed. */
  gas.handle({ action: 'add', slug: 'twotab', snym: 'alice',
    usid: 'usid-twotab-alice' });
  gas.handle({ action: 'add', slug: 'twotab', snym: 'bea',
    usid: 'usid-twotab-bea' });
  const seedTab = (w) => {
    w.localStorage.setItem('tauction-dvid', 'dev-twotab');
  };
  const tab1 = await makePage('/twotab?api=' + API_URL, seedTab);
  const tab2 = await makePage('/twotab?api=' + API_URL, seedTab);
  claimRow(tab1, 'alice');
  typeBid(tab1, 'the one deed');
  submitBid(tab1);
  await settled(tab1);
  ok(!row(tab2.window.document, 'bea').querySelector('.tu').disabled,
     "tab 2 hasn't polled: bea's star still offers itself");
  claimRow(tab2, 'bea');  // the stale second tab's ask
  await until(() =>
    !tab2.window.document.getElementById('banner').hidden);
  ok(tab2.window.document.getElementById('banner').textContent
       .includes(STR.refusalCopy.bidderBound({}))
     && gas.handle({ action: 'state', slug: 'twotab' })
          .claims['usid-twotab-bea'] === undefined,
     "the bonded device's second tab is refused in dreev's ERROR1527"
     + ' words, and bea stays unclaimed');

  /* --- 2m. the radio locks at SUBMIT, not at the server's ack ------------
     Replicata (dreev: "claim a participant, submit a bid, then see a
     blank field — possibly switching identities?"): claim alice,
     submit, and click bob's star while the bid is still in flight.
     Resultata pre-fix: the switch went through — the bid landed under
     alice while you faced bob's blank editor. Expectata: the stars
     lock the instant you commit. */
  gas.handle({ action: 'add', slug: 'flightlock',
    snym: 'alice', usid: 'usid-flightlock-alice' });
  gas.handle({ action: 'add', slug: 'flightlock',
    snym: 'bob', usid: 'usid-flightlock-bob' });
  const domFL = await makePage('/flightlock?api=' + API_URL);
  claimRow(domFL, 'alice');
  await until(() => gas.handle({ action: 'state', slug: 'flightlock' })
    .claims['usid-flightlock-alice'] !== undefined);
  mockDelay = 400;
  typeBid(domFL, 'my treasure');
  submitBid(domFL);
  ok([...tiles(domFL.window.document)].every(
       (t) => t.querySelector('.tu').disabled),
     'the radio locks the instant you submit: no identity hop while'
     + ' your bid is in flight');
  claimRow(domFL, 'bob');  // the mid-flight click must be inert
  await settled(domFL);
  mockDelay = 0;
  ok(domFL.window.localStorage.getItem('tauction-snym') === 'alice'
     && row(domFL.window.document, 'alice').classList.contains('mine')
     && myEditor(domFL.window.document).value === 'my treasure',
     'your bid stays in YOUR editor: no blank field, no orphaned bid');

  /* --- 2g. rapid adds must never flash-vanish ----------------------------
     Replicata (dreev's bug): type several names in rapid succession;
     the ops queue up behind real server latency; a poll's snapshot —
     requested after the last keystroke but reflecting only the ops that
     had landed by then — gets adopted, and every not-yet-landed name
     vanishes until the last op's response restores it. Expectata: a
     snapshot is adopted only when no writes are pending AND it was
     requested after the last write settled; typed names never flicker
     away. */
  const domB2 = await makePage('/burst?api=' + API_URL);
  mockDelay = 1200;  // each op takes a while, like the real Apps Script
  addName(domB2, 'aa');
  addName(domB2, 'bb');
  addName(domB2, 'cc');
  addName(domB2, 'dd');
  addName(domB2, 'ee');  // five serialized ops: the chain drains at ~6s;
                         // the ~5s poll's snapshot predates op 5
  // probe the ledger CONTINUOUSLY while the chain drains: the vanish
  // showed between the stale poll landing (~5s) and the last op (~6s),
  // so one fixed-time sample could miss it (and flaked under load)
  let vanished = false;
  await until(() => {
    if (!['aa', 'bb', 'cc', 'dd', 'ee'].every((u) =>
          row(domB2.window.document, u))) vanished = true;
    return names(gas.handle({ action: 'state', slug: 'burst' }))
      === 'aa,bb,cc,dd,ee';
  }, 15000);
  mockDelay = 0;
  ok(!vanished && ['aa', 'bb', 'cc', 'dd', 'ee'].every((u) =>
       row(domB2.window.document, u)),
     'every rapidly-typed name stayed on the ledger throughout'
     + ' (no flash-vanish)');
  ok(names(gas.handle({ action: 'state', slug: 'burst' }))
     === 'aa,bb,cc,dd,ee', 'and they all reached the server');

  /* --- 2f. two machines both wanting alice: the bid decides --------------
     Replicata (dreev's bug report): machine 1 adds alice (self-claim,
     2j); machine 2 opens the auction and clicks alice's star too; both
     machines bid as alice. Resultata pre-fix: both believed they were
     alice and silently overwrote each other's bid. Expectata: the
     self-claim is SOFT (registered on the server only by a bid or an
     explicit claim), so machine 2 sees alice claimable at first — but
     the moment machine 1 bids, every other machine shows the BOND:
     the filled star, DEAD, with its anym-naming tip (dreev's ruling
     2026-08-14 — a bid binds its seat; bidless dibs stay live). */
  const m1 = await makePage('/twoalices?api=' + API_URL);
  addName(m1, 'alice');
  await sleep(800);  // roster push lands on the server
  const m2 = await makePage('/twoalices?api=' + API_URL);
  await sleep(20);
  ok(!row(m2.window.document, 'alice').querySelector('.tu').disabled,
     "machine 1's self-add is soft: machine 2 still sees alice"
     + ' claimable until a bid registers the claim');
  typeBid(m1, 'the real bid');
  submitBid(m1);
  await settled(m1);
  ok(myEditor(m1.window.document).value === 'the real bid',
     'machine 1, the (self-)claim holder, bids normally');
  await until(() =>  // machine 2's next poll delivers the dibs
    row(m2.window.document, 'alice').querySelector('.tu').classList
      .contains('taken'));
  ok(row(m2.window.document, 'alice').querySelector('.tu').disabled
     && !row(m2.window.document, 'alice').classList.contains('mine')
     && !m2.window.document.querySelector('#tiles .rebid'),
     "machine 1's bid BOUND the seat: alice dead-starred on machine 2"
     + ' — no editor there, no tap to usurp with');
  ok(row(m2.window.document, 'alice').querySelector('.tu').classList
       .contains('taken')
     && row(m2.window.document, 'alice').querySelector('.tu')
          .getAttribute('data-tip')
          === STR.claimedByTip(STR.mysteryDevice + ' '
            + m1.window.navigator.language + ' in Portland, OR'
            + STR.orByTimezone + TZCITY),
     "the taken star FILLS in, and its tip anyms the claimant's anym,"
     + " language, and rough geography — IP city crammed alongside"
     + " the timezone city (jsdom's UA parses to dreev's"
     + ' mystery-device fallback; the geo comes from the fixture)');

  /* --- 2r. geography is looked up ONCE A WEEK, not once a load ----------
     Replicata (dreev's 429 report): locate() fetched ipwho.is on every
     page load, and dev live-reload means a load per file save — the
     free rate limit burned into console spam. Expectata: first load
     fetches and stamps a localStorage cache; loads within the TTL use
     the cache (NO network); a stale stamp refetches. ---------------- */
  const geoBefore = geoHits;
  const g1 = await makePage('/geocache1?api=' + API_URL);
  await until(() => g1.window.localStorage.getItem('tauction-geo'));
  ok(geoHits === geoBefore + 1
     && g1.window.localStorage.getItem('tauction-geo') === 'Portland, OR'
     && !Number.isNaN(Date.parse(
          g1.window.localStorage.getItem('tauction-geo-at'))),
     'first load fetches geography once and stamps the dated cache');
  const g2 = await makePage('/geocache2?api=' + API_URL, (win) => {
    win.localStorage.setItem('tauction-geo', 'Rainbow City, AL');
    win.localStorage.setItem('tauction-geo-at', new Date().toISOString());
  });
  addName(g2, 'gina');
  typeBid(g2, 'a rainbow');
  submitBid(g2);
  await settled(g2);
  ok(geoHits === geoBefore + 1,
     'a fresh cache means NO lookup: reload-heavy dev must not burn'
     + ' the rate limit');
  ok(gas.handle({ action: 'state', slug: 'geocache2' })
       .anyms[usidOf(gas.handle({ action: 'state', slug: 'geocache2' }), 'gina')]
       === STR.mysteryDevice + ' ' + g2.window.navigator.language
         + ' in Rainbow City, AL' + STR.orByTimezone + TZCITY,
     "...and the cached geography actually decorates the blub (the"
     + ' seeded city shows, proving no silent refetch either)');
  const g3 = await makePage('/geocache3?api=' + API_URL, (win) => {
    win.localStorage.setItem('tauction-geo', 'Nowhere, ZZ');
    win.localStorage.setItem('tauction-geo-at',
      new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString());
  });
  await until(() =>
    g3.window.localStorage.getItem('tauction-geo') === 'Portland, OR');
  ok(geoHits === geoBefore + 2,
     'a stale stamp (8 days) refetches and re-stamps: cities do'
     + ' occasionally move');

  /* --- 2r3. a FAILED lookup backs off, never retries per load ----------
     Replicata (dreev's persisting-429 report, 2026-07-18): the geo
     service throttles (or is down); reload the page — dev live-reload
     means a load per file save. Resultata pre-fix: only success wrote
     the cache stamp, so every load re-probed and console-logged a
     fresh 429, itself feeding the burst limit. Expectata: the ATTEMPT
     is stamped, so a throttled service gets one probe per backoff
     window; once the window lapses, the next load probes again. */
  geoFixture = { success: false };  // the 429 body: no city in it
  const geoBefore2 = geoHits;
  const gF1 = await makePage('/geofail?api=' + API_URL);
  await until(() => geoHits === geoBefore2 + 1);
  ok(geoHits === geoBefore2 + 1
     && gF1.window.localStorage.getItem('tauction-geo') === null
     && !Number.isNaN(Date.parse(
          gF1.window.localStorage.getItem('tauction-geo-try'))),
     'a failed lookup caches no city but stamps the attempt');
  const gF2 = await makePage('/geofail2?api=' + API_URL, (w) =>
    w.localStorage.setItem('tauction-geo-try', new Date().toISOString()));
  await sleep(100);
  ok(geoHits === geoBefore2 + 1,
     'a reload inside the backoff window does not probe at all: no'
     + ' 429 spam, no burst-limit feedback loop');
  geoFixture = { city: 'Portland', region_code: 'OR' };
  const gF3 = await makePage('/geofail3?api=' + API_URL, (w) =>
    w.localStorage.setItem('tauction-geo-try',
      new Date(Date.now() - 2 * 3600 * 1000).toISOString()));
  await until(() => gF3.window.localStorage.getItem('tauction-geo'));
  ok(geoHits === geoBefore2 + 2
     && gF3.window.localStorage.getItem('tauction-geo')
          === 'Portland, OR',
     'a lapsed backoff probes again on the next load and primes the'
     + ' cache');

  /* --- 2r4. no geography yet? the timezone stands in -------------------
     Replicata (dreev 2026-08-05, copying molecall's smarter device
     blub): the geo service is down (or hasn't answered yet); claim
     a seat and bid.
     Expectata: the anym still ends in a location — the IANA timezone
     ("... in America/Chicago"), free and permissionless and often
     city-named, which locate() upgrades to city precision when the
     IP lookup lands.
     Resultata pre-fix: the anym stopped at the language ("mystery
     device en-US"), no location at all — and off wifi the IP lookup
     names the carrier's city anyway (everyone "in San Jose"), so
     the truthful timezone is the better opening bid. */
  geoFixture = { success: false };  // the service is down
  const gTz = await makePage('/geotz?api=' + API_URL);
  addName(gTz, 'tia');
  typeBid(gTz, 'a sundial');
  submitBid(gTz);
  await settled(gTz);
  const tzOfPage =
    gTz.window.Intl.DateTimeFormat().resolvedOptions().timeZone;
  ok((gas.handle({ action: 'state', slug: 'geotz' })
       .anyms[usidOf(gas.handle({ action: 'state', slug: 'geotz' }), 'tia')]
       || '').endsWith(' in ' + tzOfPage),
     'with no geography to be had, the anym ends in the IANA timezone'
     + ' — a location tail from birth, no lookup required, got '
       + gas.handle({ action: 'state', slug: 'geotz' })
         .anyms[usidOf(gas.handle({ action: 'state', slug: 'geotz' }), 'tia')]);
  geoFixture = { city: 'Portland', region_code: 'OR' };

  /* --- 2r2. accented geography must never cost a bid -------------------
     Replicata: the IP lookup names a city with non-ASCII characters
     (São Paulo, Zürich, Montréal); claim a seat or place a bid.
     Resultata pre-fix: ANYM carried the accents into the request
     and Code.gs's printable-ASCII anym contract refused the
     WHOLE thing — 'bad anym', a bid lost to decoration.
     Expectata: the client ASCII-fies its own decoration (São -> Sao)
     and clamps it to the contract's 64 chars; the bid always lands. */
  geoFixture = { city: 'São Paulo', region_code: 'SP' };
  const gSp = await makePage('/geosp?api=' + API_URL);
  await until(() => gSp.window.localStorage.getItem('tauction-geo'));
  addName(gSp, 'ze');
  typeBid(gSp, 'dez reais');
  submitBid(gSp);
  await settled(gSp);
  ok(gSp.window.document.getElementById('banner').hidden
     && gas.handle({ action: 'state', slug: 'geosp' }).bidders
          .length === 1,
     'a São Paulo bidder bids fine: decoration never blocks the act');
  ok((gas.handle({ action: 'state', slug: 'geosp' })
       .anyms[usidOf(gas.handle({ action: 'state', slug: 'geosp' }), 'ze')] || '')
       .endsWith(' in Sao Paulo, SP' + STR.orByTimezone + TZCITY),
     'the blub arrives ASCII-fied (São -> Sao), got '
       + gas.handle({ action: 'state', slug: 'geosp' })
       .anyms[usidOf(gas.handle({ action: 'state', slug: 'geosp' }), 'ze')]);
  geoFixture = { city: 'Portland', region_code: 'OR' };
  // a city cached by PRE-FIX code sanitizes at use, not just at
  // store: the day-long TTL must not keep the bug alive for a day
  const gZu = await makePage('/geozu?api=' + API_URL, (win) => {
    win.localStorage.setItem('tauction-geo', 'Zürich, ZH');
    win.localStorage.setItem('tauction-geo-at', new Date().toISOString());
  });
  addName(gZu, 'ueli');
  typeBid(gZu, 'zehn franken');
  submitBid(gZu);
  await settled(gZu);
  ok((gas.handle({ action: 'state', slug: 'geozu' })
       .anyms[usidOf(gas.handle({ action: 'state', slug: 'geozu' }), 'ueli')] || '')
       .endsWith(' in Zurich, ZH' + STR.orByTimezone + TZCITY),
     'a cached pre-fix city sanitizes on use (Zürich -> Zurich), got '
       + gas.handle({ action: 'state', slug: 'geozu' })
       .anyms[usidOf(gas.handle({ action: 'state', slug: 'geozu' }), 'ueli')]);
  // the length half of the contract: a thrice-Welsh-length city
  // clamps to 160 (the single Welsh wonder fits since the 2026-08-05
  // widening for the crammed timezone tail)
  const gLl = await makePage('/geoll?api=' + API_URL, (win) => {
    win.localStorage.setItem('tauction-geo',
      'Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch'
        .repeat(3) + ', GW');
    win.localStorage.setItem('tauction-geo-at', new Date().toISOString());
  });
  addName(gLl, 'wyn');
  typeBid(gLl, 'a leek');
  submitBid(gLl);
  await settled(gLl);
  ok(gas.handle({ action: 'state', slug: 'geoll' }).bidders.length === 1
     && (gas.handle({ action: 'state', slug: 'geoll' })
       .anyms[usidOf(gas.handle({ action: 'state', slug: 'geoll' }), 'wyn')] || '')
          .length === 160,
     "a Welsh-cubed blub clamps to the contract's 160 chars and the"
     + ' bid still lands, got '
       + gas.handle({ action: 'state', slug: 'geoll' })
       .anyms[usidOf(gas.handle({ action: 'state', slug: 'geoll' }), 'wyn')]);

  /* --- 2s. flipping to view paints INSTANTLY --------------------------
     Replicata (dreev): type markdown, click the toggle, and the box
     basically disappears for a while — the view pane waited for the
     describe write to round-trip the server. Expectata: rendering is
     pure client work; the committed draft paints synchronously and
     the write settles in the background (a CAS bounce repaints). --- */
  const dI = await makePage('/instadesc?api=' + API_URL);
  await sleep(20);
  dI.window.document.getElementById('descedit').value
    = '# Big News\n\nmuch **bold**';
  dI.window.document.getElementById('descedit').dispatchEvent(
    new dI.window.Event('input', { bubbles: true }));
  mockDelay = 500;  // a slow server must not delay the paint
  dI.window.document.getElementById('descgo').click();
  const instaView = dI.window.document.getElementById('descview');
  ok(dI.window.document.getElementById('desc').classList
       .contains('viewing')
     && instaView.querySelector('h1')
     && instaView.querySelector('h1').textContent === 'Big News'
     && instaView.querySelector('strong').textContent === 'bold',
     'the rendered markdown appears the instant SAVE is pressed,'
     + ' not when the database answers');
  await until(() => gas.handle({ action: 'state', slug: 'instadesc' })
    .blub === '# Big News\n\nmuch **bold**');
  mockDelay = 0;
  ok(gas.handle({ action: 'state', slug: 'instadesc' }).blub
       === '# Big News\n\nmuch **bold**'
     && instaView.querySelector('h1') !== null,
     '...and the background write lands the same text; the settle'
     + ' repaints nothing');

  /* --- 2t. every CONTROL is a tab stop (dreev 2026-07-27, reversing
     his 07-16 tab law after the conventions audit: keyboard-only
     users could not claim a star, remove a row, press the reveal
     padlock, share, or reopen a rendered blub). Buttons and links
     are tabbable, per convention; only the auction LABEL keeps
     tabindex -1 (focusable for tap-tips, never a stop — a label is
     not a control). This is a structural fence: it sweeps every
     button and link on a live page, built rows included.
     [amended for the 2026-12-01 designer round, item T, dreev-approved:
     the nameplate joins the label under the same law — a heading is no
     control either — so "only" now means the word-hosts, those
     two] ----------- */
  const dTab = await makePage('/taborder?api=' + API_URL);
  addName(dTab, 'tia');
  await settled(dTab);
  const allControls = Array.from(
    dTab.window.document.querySelectorAll('button, a'));
  ok(allControls.length >= 10
     && allControls.every((b) => b.tabIndex !== -1),
     'every button and link is a tab stop (stars, ×s, SAVE/SUBMIT,'
     + ' pencil, share, help, seal, copy, dialog ×s, footer link):'
     + ' no keyboard dead ends');
  ok(dTab.window.document.getElementById('descedit').tabIndex === 0
     && dTab.window.document.getElementById('roster-input').tabIndex === 0
     && dTab.window.document.getElementById('slug').tabIndex === 0,
     '...and the editable fields remain tab stops themselves');
  ok(dTab.window.document.querySelector(
       '.tile[data-snym="tia"] .rebid textarea').tabIndex === 0,
     'your own bid editor included');
  // [amended for the 2026-12-01 review, dreev-approved round: the label
  // said "the auction label alone stays out of the ring", but item T's
  // nameplate is tabindex -1 too (pinned by the one-h1 qual in section
  // 1), and this assertion reads the auction label only]
  ok(dTab.window.document.querySelector('label[for="slug"]')
       .tabIndex === -1,
     'the auction label stays out of the ring (as does the nameplate,'
     + ' pinned by the one-h1 qual): tap-focusable for its tip, but not'
     + ' a control');
  // THE COMMIT-BUTTON FENCE (dreev, after the auction name turned
  // up buttonless: consistency by construction, not by remembering):
  // every text field in the app sits in a wrapper that carries its
  // own .go — a field without a visible commit gesture can no
  // longer exist, it fails this sweep
  ok([...dTab.window.document.querySelectorAll('input, textarea')]
       .every((f) => {
         const home = f.closest(
           '.rebid, .rename, .fieldcol, .desc, .field');
         if (home === null) return false;
         // a blur-committing field (renames, 2026-07-28) needs no
         // button: leaving IS its commit gesture
         return home.matches('.rename')
           || home.querySelector('.go') !== null;
       }),
     'EVERY text field either carries a commit button or commits on'
     + ' blur: the gesture table stays closed by construction');

  /* --- 2t2. dead ends are STICKY and walkable (dreev's PWA report:
     an installed app has no URL bar, so "use the URL" must BE the
     URL, and the sign must not vanish while you read it) --------- */
  const dPwa = await makePage('/?api=' + API_URL);
  await sleep(20);
  gas.handle({ action: 'add', slug: 'occupied',
    snym: 'zoe', usid: 'usid-occupied-zoe' });
  dPwa.window.document.getElementById('slug').focus();
  type(dPwa, 'slug', 'occupied');
  commitName(dPwa);
  await until(() => !dPwa.window.document.getElementById('banner').hidden);
  const gateLink = dPwa.window.document.querySelector('#banner a');
  ok(gateLink && gateLink.getAttribute('href') === '/occupied'
     && dPwa.window.document.getElementById('banner-msg').textContent
          === STR.auctionExistsBanner('/occupied')
              .replace(/<[^>]+>/g, ''),
     'the exists-banner offers the URL as a real LINK (a PWA has no'
     + ' URL bar to fall back on), in dreev\'s words');
  await sleep(5300);  // outlives the RETIRED 5s self-destruct (this
                      // pin predates all banners going sticky)
  ok(!dPwa.window.document.getElementById('banner').hidden,
     'and the dead-end sign does NOT dismiss itself (dreev: you are'
     + ' stuck until you act on it)');
  type(dPwa, 'slug', 'gate3');
  commitName(dPwa);
  await until(() =>
    dPwa.window.location.pathname === '/gate3');
  ok(dPwa.window.document.getElementById('banner').hidden,
     'landing somewhere real finally clears it');
  ok(dPwa.window.document.getElementById('slug').disabled,
     "...and the chosen name freezes: creating is the field's one"
     + ' job, done');

  /* --- 2t3. Escape means "never mind" in EVERY field -------------------
     One universal rule: Escape reverts a field to its baseline
     (defaultValue, the committed truth everywhere) and leaves. New
     ground covered: the auction-name field — abandoning a half-typed
     switch used to be impossible (the debounce fired regardless). */
  const dEsc0 = await makePage('/?api=' + API_URL);
  await sleep(20);
  dEsc0.window.document.getElementById('slug').focus();
  type(dEsc0, 'slug', 'somewhereelse');
  dEsc0.window.document.getElementById('slug').dispatchEvent(
    new dEsc0.window.KeyboardEvent('keydown',
      { key: 'Escape', bubbles: true }));
  await sleep(700);  // outlive the create debounce
  ok(dEsc0.window.document.getElementById('slug').value === ''
     && dEsc0.window.location.pathname === '/',
     'Escape in the auction field abandons the half-typed CREATE:'
     + ' field cleared, nobody navigates');
  const dEsc = await makePage('/eschome?api=' + API_URL);
  await sleep(20);
  dEsc.window.document.getElementById('roster-input').focus();
  type(dEsc, 'roster-input', 'oops');
  dEsc.window.document.getElementById('roster-input').dispatchEvent(
    new dEsc.window.KeyboardEvent('keydown',
      { key: 'Escape', bubbles: true }));
  await sleep(50);
  ok(dEsc.window.document.getElementById('roster-input').value === ''
     && !row(dEsc.window.document, 'oops'),
     'Escape in the + row abandons the typed name: cleared, not'
     + ' committed (the blur that follows finds nothing)');
  /* Replicata (the 2026-12-02 decisions, item 14: 08-small-a,
     dreev-approved): in your bid field, type past the bid limit (the
     field rings red, live) and press Escape; or press Enter on the
     empty field (the empty-bid ring), then Escape. The same two moves
     in the + row: a name past its limit, or Enter on nothing.
     Expectata: the ring goes with the words Escape reverts, and the
     field reads clean like any never-minded field. Resultata pre-fix:
     the words reverted but the ring stayed, the bid field's until
     news re-rendered the rows (still red after 11s of quiet, in
     Chrome) and the + row's until its next keystroke. Each ring is
     first seen to rise (the control), then judged at once after the
     Escape, the state the field keeps until something else happens.
     The overlong words are the limit quals' own one-past fixtures:
     lateLong for the bid, LONGA for the name. */
  const dRing = await makePage('/escring?api=' + API_URL);
  const ringDoc = dRing.window.document;
  addName(dRing, 'ann');  // the first add self-claims: the editor is hers
  await until(() => myEditor(ringDoc) !== null && drained());
  const ringEsc = (f) => f.dispatchEvent(new dRing.window.KeyboardEvent(
    'keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const ringEd = myEditor(ringDoc);
  ringEd.focus();
  ringEd.value = lateLong;
  ringEd.dispatchEvent(new dRing.window.Event('input', { bubbles: true }));
  ok(ringEd.classList.contains('error'),
     'control: a bid draft one past the limit rings the field live');
  ringEsc(ringEd);
  ok(ringEd.value === '' && !ringEd.classList.contains('error'),
     'Escape takes the objection ring with the words: the overlong bid'
     + ' draft reverts and the field reads clean');
  ringEd.focus();
  ringEd.dispatchEvent(new dRing.window.KeyboardEvent('keydown',
    { key: 'Enter', bubbles: true, cancelable: true }));
  ok(ringEd.classList.contains('error'),
     'control: Enter on the empty bid field rings it');
  ringEsc(ringEd);
  ok(ringEd.value === '' && !ringEd.classList.contains('error'),
     'Escape takes the objection ring with the words: the empty-bid'
     + ' ring goes too');
  const ringPlus = ringDoc.getElementById('roster-input');
  ringPlus.focus();
  type(dRing, 'roster-input', LONGA);
  ok(ringPlus.value === LONGA && ringPlus.classList.contains('error'),
     'control: a name one past the limit rings the + row live');
  ringEsc(ringPlus);
  ok(ringPlus.value === '' && !ringPlus.classList.contains('error'),
     'Escape takes the objection ring with the words: the overlong'
     + ' name reverts and the + row reads clean');
  ringPlus.focus();
  submitName(dRing);
  ok(ringPlus.classList.contains('error'),
     'control: Enter on the empty + row rings it');
  ringEsc(ringPlus);
  ok(ringPlus.value === '' && !ringPlus.classList.contains('error'),
     'Escape takes the objection ring with the words: the empty-name'
     + ' ring goes too');

  /* --- 2t4. the singleton tip's three regression pins ------------------
     (found by inspection in the Floating UI glue, pinned after the
     fact: the async race, the live retitle, the dead host) -------- */
  const dTip = await makePage('/?api=' + API_URL);
  await sleep(20);
  {
    const w = dTip.window;
    const held = [];
    w.FloatingUIDOM.computePosition = (host) =>
      new w.Promise((res) => held.push([host, res]));
    w.document.querySelector('label[for="slug"]').focus();  // summons 1
    // summons 2: the resting REVEAL button is DISABLED, which jsdom
    // won't focus() — the focusin dispatch is the summons the app
    // actually listens for (3095's pattern)
    w.document.getElementById('reveal').dispatchEvent(
      new w.FocusEvent('focusin', { bubbles: true }));
    held[1][1]({ x: 222, y: 22 });   // newest resolves first...
    await sleep(10);
    held[0][1]({ x: 111, y: 11 });   // ...stale one limps in late
    await sleep(10);
    ok(w.document.getElementById('tip').style.left === '222px'
       && w.document.getElementById('tip').textContent
            === w.document.getElementById('reveal')
                 .getAttribute('data-tip'),
       'a stale async position never lands on a newer tip: the newest'
       + ' summons owns it');
  }
  gas.handle({ action: 'add', slug: 'tipflow',
    snym: 'ann', usid: 'usid-tipflow-ann' });
  gas.handle({ action: 'add', slug: 'tipflow',
    snym: 'bo', usid: 'usid-tipflow-bo' });
  const dTip2 = await makePage('/tipflow?api=' + API_URL,
    (w) => w.localStorage.setItem('tauction-snym', 'bo'));
  await sleep(20);  // arriving as bo: further adds are facilitator-
                    // style and steal no focus from the parked tip
  const annStar = row(dTip2.window.document, 'ann').querySelector('.tu');
  annStar.focus();
  annStar.dispatchEvent(new dTip2.window.FocusEvent('focusin',
    { bubbles: true }));
  await sleep(10);
  ok(!dTip2.window.document.getElementById('tip').hidden
     && dTip2.window.document.getElementById('tip').textContent
          === STR.claimTip(myAnym(dTip2.window)),
     'a focused star summons its tip (the tap-tip path) — the claim'
     + ' tip naming your own device blurb');
  // a rival claims ann elsewhere; OUR next render must retitle the
  // OPEN tip without the pointer moving (the live-refresh)
  gas.handle({ action: 'claim', slug: 'tipflow',
    snym: 'ann', usid: 'usid-tipflow-ann',
               dvid: 'd-rival', anym: 'rival anym' });
  // (no focus moves: focusing elsewhere would rightly drop the
  // parked tip — the pin is about the RENDER retitling it)
  type(dTip2, 'roster-input', 'zed');
  submitName(dTip2);
  await until(() => dTip2.window.document.getElementById('tip').textContent
    === STR.tentativeTip('rival anym'));
  ok(dTip2.window.document.getElementById('tip').textContent
       === STR.tentativeTip('rival anym'),
     "the render retitles the open tip in place: it follows the truth"
     + ' without waiting for the pointer');
  // ann's row vanishes entirely; the tip must not haunt a dead host
  gas.handle({ action: 'remove', slug: 'tipflow', usid: 'usid-tipflow-ann' });
  annStar.dispatchEvent(new dTip2.window.FocusEvent('focusin',
    { bubbles: true }));
  type(dTip2, 'roster-input', 'yaz');
  submitName(dTip2);
  await until(() => dTip2.window.document.getElementById('tip').hidden);
  ok(dTip2.window.document.getElementById('tip').hidden,
     'a removed host takes its tip with it: no haunting');
  // ...and a host that merely LOSES its data-tip while alive (the
  // REVEAL button is the one that does: the tip explains the gray,
  // so ARMING strips it) must take the open tip with it too.
  // Replicata: park on the waiting REVEAL button; the last bid lands
  // from elsewhere and the button arms. Resultata pre-fix: the tip
  // stayed up as an EMPTY bubble until the pointer moved. Expectata:
  // it vanishes — REVEAL! speaks for itself.
  gas.handle({ action: 'add', slug: 'tipgone',
    snym: 'ann', usid: 'usid-tipgone-ann' });
  gas.handle({ action: 'add', slug: 'tipgone',
    snym: 'bo', usid: 'usid-tipgone-bo' });
  gas.handle({ action: 'bid', slug: 'tipgone',
    snym: 'ann', usid: 'usid-tipgone-ann', xbid: 'a' });
  const dTip3 = await makePage('/tipgone?api=' + API_URL);
  await sleep(20);
  const sealT = dTip3.window.document.getElementById('reveal');
  sealT.focus();
  sealT.dispatchEvent(new dTip3.window.FocusEvent('focusin',
    { bubbles: true }));
  await sleep(10);
  ok(!dTip3.window.document.getElementById('tip').hidden
     && dTip3.window.document.getElementById('tip').textContent
          === STR.waitingTip('bo'),
     'parked on the waiting REVEAL button: its tip is up, naming'
     + ' the straggler');
  gas.handle({ action: 'bid', slug: 'tipgone',  // the last bid
    snym: 'bo', usid: 'usid-tipgone-bo', xbid: 'b' });  // from elsewhere
  dTip3.window.__intervals.find((i) => i.ms === 5000).fn();
  await until(() => !sealT.disabled);
  await sleep(10);
  ok(!sealT.hasAttribute('data-tip')
     && dTip3.window.document.getElementById('tip').hidden,
     "arming takes the button's tip: the open tip vanishes instead"
     + ' of lingering as an empty bubble');

  /* --- 2u. name, enter, bid (dreev's add-self flow) --------------------
     [Tab retired as a commit 2026-07-27 — it wrote alice to the
     database; Tab-adds-nobody is pinned in 2u3.] Adding YOURSELF
     lands the caret in your fresh bid editor: type your name, enter,
     type your bid. Only when the fresh row is yours (the gold star);
     a facilitator adding others keeps the caret in the + row for
     the next name. */
  const dSelf = await makePage('/tabflow?api=' + API_URL);
  await sleep(20);
  dSelf.window.document.getElementById('roster-input').focus();
  addName(dSelf, 'dree');
  ok(dSelf.window.document.activeElement
       === myEditor(dSelf.window.document)
     && row(dSelf.window.document, 'dree').classList.contains('mine'),
     'add yourself, enter: the caret lands in YOUR fresh bid editor');
  dSelf.window.document.getElementById('roster-input').focus();
  addName(dSelf, 'gwen');
  ok(row(dSelf.window.document, 'gwen') !== null
     && !row(dSelf.window.document, 'gwen').classList.contains('mine')
     && dSelf.window.document.activeElement
          === dSelf.window.document.getElementById('roster-input'),
     "adding someone ELSE books the row but doesn't jump: the"
     + ' caret stays in the + row for the next name');

  /* --- 2p3. enter-then-blur on a RENAME fires once ---------------------
     Replicata (dreev 2026-07-17): fresh auction, add yourself as
     alice, bid immediately, add bob, immediately rename bob to
     bob123 (never used anywhere). Resultata pre-fix: "That name is
     taken" — the enter commit remapped the local roster and the
     trailing blur commit re-ran against its own success. Expectata:
     it just lets you. */
  const dRn = await makePage('/freshren?api=' + API_URL);
  await sleep(20);
  dRn.window.document.getElementById('roster-input').focus();
  type(dRn, 'roster-input', 'alice');
  submitName(dRn);
  typeBid(dRn, 'my bid');
  submitBid(dRn);
  type(dRn, 'roster-input', 'bob');
  submitName(dRn);
  const bobInp = row(dRn.window.document, 'bob')
    .querySelector('.rename input');
  bobInp.focus();
  bobInp.value = 'bob123';
  bobInp.form.dispatchEvent(new dRn.window.Event('submit',
    { bubbles: true, cancelable: true }));
  bobInp.dispatchEvent(new dRn.window.Event('blur'));
  await settled(dRn);
  ok(dRn.window.document.getElementById('banner').hidden
     && row(dRn.window.document, 'bob123') !== null
     && names(gas.handle({ action: 'state', slug: 'freshren' })).includes('bob123'),
     'enter-then-blur renames ONCE: no false "taken" (structural now —'
     + ' a blur commits nothing, so a trailing one cannot re-fire)');

  /* --- 2q2. a bid protects its seat, before and after the gavel -------
     [REWRITTEN 2026-07-19, dreev deleting the cut-flag model: a
     bidder simply cannot be removed, so the crossed-out-row state no
     longer exists to defend.] Every bid-bearing row's × is gray from
     the moment the bid lands; the gavel grays the rest. */
  gas.handle({ action: 'add', slug: 'frozencut',
    snym: 'pam', usid: 'usid-frozencut-pam' });
  gas.handle({ action: 'add', slug: 'frozencut',
    snym: 'quinn', usid: 'usid-frozencut-quinn' });
  gas.handle({ action: 'add', slug: 'frozencut',
    snym: 'rex', usid: 'usid-frozencut-rex' });
  gas.handle({ action: 'bid', slug: 'frozencut',
    snym: 'pam', usid: 'usid-frozencut-pam', xbid: 'p' });
  gas.handle({ action: 'bid', slug: 'frozencut',
    snym: 'quinn', usid: 'usid-frozencut-quinn', xbid: 'q' });
  const dFz = await makePage('/frozencut?api=' + API_URL);
  await sleep(20);
  ok(row(dFz.window.document, 'pam').querySelector('.x').disabled
     && row(dFz.window.document, 'quinn').querySelector('.x').disabled
     && !row(dFz.window.document, 'rex').querySelector('.x').disabled,
     "a bid grays its row's × the moment it lands; the bidless"
     + ' straggler stays removable (the end-early flow)');
  // the raced removal the UI can't produce: the server refuses it,
  // atomically, in the Latin
  const rmRes = gas.handle({ action: 'remove', slug: 'frozencut',
    usid: 'usid-frozencut-pam' });
  ok(rmRes.error && rmRes.error.code === 'removeBidder'
     && names(gas.handle({ action: 'state', slug: 'frozencut' }))
          === 'pam,quinn,rex',
     'a raced remove of a bidder bounces off the server: nothing'
     + ' changes');
  gas.handle({ action: 'remove', slug: 'frozencut',
    usid: 'usid-frozencut-rex' });
  gas.handle({ action: 'reveal', slug: 'frozencut' });
  await until(() => dFz.window.document.getElementById('status')
    .classList.contains('revealed'));
  ok([...dFz.window.document.querySelectorAll('#tiles .x')]
       .every((x) => x.disabled),
     'every × grays at the gavel: a revealed record never loses'
     + ' anything');

  /* --- 2u2. the hallway test (dreev + bee, verbatim fumbles) -----------
     Scene: bee's row exists, unclaimed and bidless. A fresh visitor
     (a) taps bee's empty bid box — "clicking on this box doesn't
     work"; (b) types "bee" into the + row — "maybe i type in the
     name i want to make a bid for?". Both intents are OBVIOUS, so
     both now work: they claim bee's seat and ready the editor. --- */
  gas.handle({ action: 'add', slug: 'hallway',
    snym: 'bee', usid: 'usid-hallway-bee' });
  const dHall = await makePage('/hallway?api=' + API_URL);
  await sleep(20);
  row(dHall.window.document, 'bee').querySelector('.tile-bid').click();
  await settled(dHall);
  ok(row(dHall.window.document, 'bee').classList.contains('mine')
     && dHall.window.document.activeElement
          === myEditor(dHall.window.document),
     "tapping a takeable row's empty bid box claims it and puts the"
     + ' caret in the editor: the intent was never ambiguous');
  claimRow(dHall, 'bee');  // release again (radio) for scene (b)
  await until(() => gas.handle({ action: 'state', slug: 'hallway' })
    .claims['usid-hallway-bee'] === undefined);
  const dHall2 = await makePage('/hallway?api=' + API_URL);
  await sleep(20);
  dHall2.window.document.getElementById('roster-input').focus();
  type(dHall2, 'roster-input', 'bee');
  submitName(dHall2);
  await settled(dHall2);
  ok(row(dHall2.window.document, 'bee').classList.contains('mine')
     && dHall2.window.document.activeElement
          === myEditor(dHall2.window.document)
     && dHall2.window.document.getElementById('roster-input').value === ''
     && !dHall2.window.document.getElementById('roster-input')
          .classList.contains('error'),
     'typing an existing takeable name claims that seat (no red-ring'
     + ' rejection when the intent is "I am bee")');
  typeBid(dHall2, 'bee bids at last');
  submitBid(dHall2);
  await settled(dHall2);
  ok(bidderNamed(gas.handle(
       { action: 'state', slug: 'hallway' }), 'bee') !== undefined,
     '...and the bid lands: the whole hallway flow, frictionless');
  const dHall3 = await makePage('/hallway?api=' + API_URL);
  await sleep(20);
  row(dHall3.window.document, 'bee').querySelector('.tile-bid').click();
  await sleep(50);
  ok(!row(dHall3.window.document, 'bee').classList.contains('mine'),
     "a DIBSED row's bid box stays dead: bee's registered seat can't"
     + ' be tapped away');
  dHall3.window.document.getElementById('roster-input').focus();
  type(dHall3, 'roster-input', 'bee');
  submitName(dHall3);
  ok(dHall3.window.document.getElementById('roster-input').value === 'bee'
     && dHall3.window.document.getElementById('roster-input').classList
          .contains('error')
     && !row(dHall3.window.document, 'bee').classList.contains('mine'),
     'typing a HELD name still objects: red ring, text kept — that'
     + ' seat is spoken for');

  /* --- 2u3. committing a typed name never needs enter (mobile) ---------
     The finger's gesture is the + row's SAVE now (dreev 2026-07-27:
     blur commits nothing, anywhere — a tapped-away name waits in the
     field with its button standing, the hallway fumble answered by a
     visible control instead of a hidden write). ------------------- */
  const dAdd = await makePage('/blurauda?api=' + API_URL);
  await sleep(20);
  dAdd.window.document.getElementById('roster-input').focus();
  type(dAdd, 'roster-input', 'gala');
  dAdd.window.document.getElementById('roster-input').blur();
  await sleep(80);
  ok(row(dAdd.window.document, 'gala') === null
     && dAdd.window.document.getElementById('roster-input').value
          === 'gala'
     && dAdd.window.document.getElementById('roster-input')
          .closest('.fieldcol').classList.contains('hot')
     && dAdd.window.document.getElementById('roster-go').textContent
          === STR.addCopy
     && dAdd.window.document.getElementById('descgo').textContent
          === STR.saveCopy
     && STR.addCopy !== STR.saveCopy,
     'a tapped-away name is not yet anybody: it waits in the + row,'
     + " hot, its button standing in ITS OWN copy — distinct from the"
     + " blub's (the shared-constant leak, 2026-07-29, reds here)");
  dAdd.window.document.getElementById('roster-go').click();
  await settled(dAdd);
  ok(row(dAdd.window.document, 'gala') !== null
     && row(dAdd.window.document, 'gala').classList.contains('mine')
     && dAdd.window.document.activeElement
          === myEditor(dAdd.window.document),
     'SAVE commits the typed name — and a self-add lands the caret in'
     + ' YOUR fresh bid editor, no enter anywhere (dreev: show up,'
     + ' add your name, bid)');
  dAdd.window.document.getElementById('roster-input').focus();
  dAdd.window.document.getElementById('roster-input').blur();
  ok(!dAdd.window.document.getElementById('roster-input').classList
       .contains('error'),
     'an empty blur of the + row objects to nothing');
  // Tab is NAVIGATION, never a commit (dreev 2026-07-27, after Tab
  // wrote alice to the database: the whole point of SAVE is that
  // nothing but SAVE — or Enter, or the separators — writes)
  dAdd.window.document.getElementById('roster-input').focus();
  type(dAdd, 'roster-input', 'hank');
  const tabAdds = apiCalls.filter((r) => r.action === 'add').length;
  const tabFree = dAdd.window.document.getElementById('roster-input')
    .dispatchEvent(new dAdd.window.KeyboardEvent('keydown',
      { key: 'Tab', bubbles: true, cancelable: true }));
  await sleep(80);
  ok(tabFree
     && apiCalls.filter((r) => r.action === 'add').length === tabAdds
     && dAdd.window.document.getElementById('roster-input').value
          === 'hank'
     && row(dAdd.window.document, 'hank') === null,
     'Tab adds NOBODY, uneaten: it moves focus like Tab should, and'
     + ' the typed name waits with its SAVE');
  // ...and the separators died with it (dreev 2026-07-27,
  // uniformity): comma and space commit nothing — the live charset
  // constraint just declines the character, exactly as the rename
  // fields always have. Enter and SAVE are the + row's only commits.
  for (const sep of [',', ' ']) {
    const sepAdds = apiCalls.filter((r) => r.action === 'add').length;
    const sepFree = dAdd.window.document.getElementById('roster-input')
      .dispatchEvent(new dAdd.window.KeyboardEvent('keydown',
        { key: sep, bubbles: true, cancelable: true }));
    await sleep(60);
    ok(sepFree
       && apiCalls.filter((r) => r.action === 'add').length === sepAdds
       && dAdd.window.document.getElementById('roster-input').value
            === 'hank'
       && row(dAdd.window.document, 'hank') === null,
       'typing "' + sep + '" commits nobody: separators are not'
       + ' gestures anymore');
  }

  /* --- 2v. the bid editor's SUBMIT is the finger's enter (dreev
     2026-07-27: clicking away sends nothing) — and enter-then-blur
     (the mobile keyboard closing right after submit) fires ONCE. -- */
  const dBlur = await makePage('/blursave?api=' + API_URL);
  await sleep(20);
  addName(dBlur, 'bea');
  await settled(dBlur);
  typeBid(dBlur, 'saved by press');
  myEditor(dBlur.window.document).dispatchEvent(
    new dBlur.window.Event('input', { bubbles: true }));
  myEditor(dBlur.window.document).blur();
  await sleep(80);
  ok(bidderNamed(gas.handle(
       { action: 'state', slug: 'blursave' }), 'bea') === undefined
     && myEditor(dBlur.window.document).value === 'saved by press'
     && myEditor(dBlur.window.document).closest('.rebid')
          .classList.contains('hot'),
     'clicking away places NOTHING: the draft waits, hot, SUBMIT'
     + ' standing');
  myEditor(dBlur.window.document).closest('.rebid')
    .querySelector('.go').click();
  submitBid(dBlur);  // (jsdom fires no implicit submit off the click)
  await until(() => (bidderNamed(gas.handle(
    { action: 'state', slug: 'blursave' }), 'bea') || {}).bcount === 1);
  ok(true, 'pressing SUBMIT places the xbid: no enter required');
  await settled(dBlur);
  typeBid(dBlur, 'enter then blur');
  submitBid(dBlur);
  myEditor(dBlur.window.document).dispatchEvent(
    new dBlur.window.Event('blur'));  // the keyboard closes
  await settled(dBlur);
  ok(bidderNamed(gas.handle(
       { action: 'state', slug: 'blursave' }), 'bea').bcount === 2,
     'enter then blur is ONE submission, not two (structural now: the'
     + ' closing mobile keyboard can no longer fire anything)');
  ok(myEditor(dBlur.window.document).value === 'enter then blur'
     && dBlur.window.document.getElementById('banner').hidden,
     'and an idle blur of a clean editor commits nothing');
  typeBid(dBlur, 'abandoned thought');
  myEditor(dBlur.window.document).dispatchEvent(
    new dBlur.window.KeyboardEvent('keydown',
      { key: 'Escape', bubbles: true }));
  await settled(dBlur);
  ok(myEditor(dBlur.window.document).value === 'enter then blur'
     && bidderNamed(gas.handle(
          { action: 'state', slug: 'blursave' }), 'bea').bcount === 2,
     'Escape abandons a bid edit (the only way out now that clicking'
     + ' away saves): reverted, nothing submitted');

  /* --- 2w. an unchanged bid is NO submission -----------------------------
     Replicata: send a bid, then send the same words again — after the
     first settles or while it is still flying.
     Expectata: the repeat is a client-side no-op: no POST, no new log
     row/count/card sheet, no busy sign, and no commit pulse.
     Resultata pre-fix: every form submit appended another identical row
     and made the card pile one sheet deeper. ---------------------------- */
  const dDupe = await makePage('/dupebid?api=' + API_URL);
  addName(dDupe, 'dot');
  await settled(dDupe);
  const dupePosts = () => apiCalls.filter((c) =>
    c.action === 'bid' && c.slug === 'dupebid').length;

  // Two immediate identical sends: the second gesture lands while the
  // first request is aloft, before defaultValue can become the baseline.
  mockDelay = 150;
  typeBid(dDupe, 'same bid');
  submitBid(dDupe);
  submitBid(dDupe);
  await settled(dDupe);
  mockDelay = 0;
  let dupeState = gas.handle({ action: 'state', slug: 'dupebid' });
  ok(dupePosts() === 1
     && bidderNamed(dupeState, 'dot').bcount === 1,
     'rapid same→same sends one POST and leaves one bid-log row');
  ok(myEditor(dDupe.window.document).style.boxShadow === 'var(--lift)',
     'rapid same→same leaves a single card, with no extra stack sheet');

  // Once settled, equality is judged on the server-normalized text:
  // whitespace around the same bid is still the same bid.
  const settledPosts = dupePosts();
  const settledShadow = myEditor(dDupe.window.document).style.boxShadow;
  myEditor(dDupe.window.document).classList.remove('committed');
  typeBid(dDupe, '  same bid  ');
  submitBid(dDupe);
  ok(!myEditor(dDupe.window.document).closest('.rebid').classList
       .contains('busy')
     && !myEditor(dDupe.window.document).classList.contains('committed'),
     'settled same→same is inert immediately: no busy sign or pulse');
  await sleep(30);
  dupeState = gas.handle({ action: 'state', slug: 'dupebid' });
  ok(dupePosts() === settledPosts
     && bidderNamed(dupeState, 'dot').bcount === 1
     && myEditor(dDupe.window.document).style.boxShadow === settledShadow,
     'settled same→same sends no POST and changes no count or card layer');

  /* Replicata: dreev 2026-07-27: "shouldn't the submit button gray
     out upon successful submission and reenable only when the field
     changes?" Expectata: the button is never live when pressing it
     would send nothing — mid-flight, holding exactly the words
     already on the wire, it grays (the same lastBid test placeBid's
     silent no-op uses); diverge and it wakes; and after a successful
     settle it doesn't merely gray, it RETIRES with the cooling field
     (hot = dirty). Resultata pre-fix: the visible button was always
     enabled, a live-looking control whose press did nothing. */
  const dRegray = await makePage('/regray?api=' + API_URL);
  addName(dRegray, 'ree');  // self-claims (2j)
  await settled(dRegray);
  mockDelay = 150;
  typeBid(dRegray, 'regrayed bid');
  submitBid(dRegray);
  ok(dRegray.window.document.querySelector('#tiles .rebid .go').disabled,
     'mid-flight, holding the words already on the wire: SUBMIT'
     + ' grays — pressing it would send nothing');
  typeBid(dRegray, 'regrayed bid!!');
  myEditor(dRegray.window.document).dispatchEvent(
    new dRegray.window.Event('input', { bubbles: true }));
  ok(!dRegray.window.document.querySelector('#tiles .rebid .go').disabled,
     'diverge from the flying text and SUBMIT wakes');
  typeBid(dRegray, 'regrayed bid');
  myEditor(dRegray.window.document).dispatchEvent(
    new dRegray.window.Event('input', { bubbles: true }));
  ok(dRegray.window.document.querySelector('#tiles .rebid .go').disabled,
     'return to the flying text and it grays again');
  await settled(dRegray);
  mockDelay = 0;
  ok(!dRegray.window.document.querySelector('#tiles .rebid')
       .classList.contains('hot'),
     'a successful settle retires the button outright: clean field,'
     + ' no dead control left standing');

  // Only CONSECUTIVE equality disappears. Returning to the standing
  // words while a different revision flies must queue the return;
  // comparing only with defaultValue would incorrectly eat it.
  mockDelay = 150;
  typeBid(dDupe, 'different bid');
  submitBid(dDupe);
  typeBid(dDupe, 'same bid');
  submitBid(dDupe);
  await settled(dDupe);
  mockDelay = 0;
  dupeState = gas.handle({ action: 'state', slug: 'dupebid' });
  ok(dupePosts() === 3
     && bidderNamed(dupeState, 'dot').bcount === 3,
     'same→different→same keeps all three submissions: only adjacent'
       + ' duplicates are no-ops');

  // A transport failure submits nothing, so retrying the same words is
  // not a duplicate. The first request dies before reaching mockFetch;
  // the recovery refresh and retry use the real bridge.
  const bridgedFetch = dDupe.window.fetch;
  let failNextBid = true;
  dDupe.window.fetch = (url, opts) => {
    const body = opts && opts.method === 'POST'
      ? JSON.parse(opts.body) : null;
    if (failNextBid && body && body.action === 'bid') {
      failNextBid = false;
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return bridgedFetch(url, opts);
  };
  typeBid(dDupe, 'retry me');
  submitBid(dDupe);
  await until(() => !myEditor(dDupe.window.document).closest('.rebid')
    .classList.contains('busy'));
  submitBid(dDupe);
  await settled(dDupe);
  dupeState = gas.handle({ action: 'state', slug: 'dupebid' });
  ok(dupePosts() === 4
     && bidderNamed(dupeState, 'dot').bcount === 4,
     'a failed bid may be retried unchanged: one successful POST and row');

  /* --- 3. bob's window: alice's bid sealed there; his bid reveals ------- */
  const dom2 = await makePage('/tau?api=' + API_URL);
  const doc2 = dom2.window.document;
  await sleep(20);
  const sealed = doc2.getElementById('status').textContent;
  ok(tiles(doc2, '.has-bid').length === 1, 'second window sees alice bid');
  ok(!sealed.includes('three tacos'), "others' bids sealed in other windows");
  ok(doc2.querySelector('#status .tile-bid .masked')
     && !doc2.querySelector('#status .tile-bid .masked').textContent
          .includes('three tacos'),
     'sealed bid rendered as a masked decoy, not the real text');
  ok(row(doc2, 'alice').querySelector('.tu').classList.contains('taken')
     && row(doc2, 'alice').querySelector('.tu').disabled,
     "alice's bid BINDS her row — filled star, dead: no usurping a"
     + ' bid-bearing seat (the bond, 2026-08-14)');
  ok(/^bid submitted \d+[sm] ago$/.test(hoverBid(dom2, 'alice')),
     "someone else's single-submission tooltip drops the 'your', got "
     + hoverBid(dom2, 'alice'));
  claimRow(dom2, 'bob');
  typeBid(dom2, '$40 and my dignity');
  submitBid(dom2);
  await settled(dom2);
  ok(!doc2.getElementById('status').classList.contains('revealed')
     && !doc2.getElementById('status').textContent.includes('three tacos'),
     'roster complete: still sealed until someone presses reveal');
  const seal2 = doc2.getElementById('reveal');
  ok(!seal2.disabled,
     'the REVEAL button arms when the roster is complete');
  ok(!seal2.hasAttribute('data-tip') && !seal2.hasAttribute('aria-label'),
     'everyone in: the armed button needs no tip — REVEAL! is its'
     + ' own offer and its own accessible name');
  const preRevealTau = gas.handle({ action: 'state', slug: 'tau' });
  mockDelay = 150;
  seal2.click();
  ok(doc2.getElementById('status').classList.contains('verdict'),
     'pressing REVEAL shows busy AT ONCE: the gavel hammers while'
     + ' the reveal round-trips (dreev: "nothing seems to happen")');
  await until(() =>
    doc2.getElementById('status').classList.contains('revealed'));
  mockDelay = 0;
  ok(doc2.querySelector('#status .th-bid').textContent.includes('BIDS'),
     'BIDS column heading, before and after reveal');
  ok(doc2.getElementById('status').textContent.includes('three tacos')
     && myEditor(doc2).value === '$40 and my dignity',
     "both bids shown: alice's card and bob's own editable row");
  ok(tiles(doc2, '.has-bid').length === 2, 'all rows green after reveal');
  // (subs superscript shelved 2026-07-15)
  // ok([...doc2.querySelectorAll('#status .tile.has-bid .tile-subs')]
  //    .every((e) => parseInt(e.textContent, 10) >= 1),
  //    'invariant: green rows always count at least 1');
  ok(doc2.getElementById('status').classList.contains('revealed')
     && doc2.getElementById('status').classList.contains('just-revealed'),
     'reveal lights the tada and glows, once');
  ok(doc2.getElementById('status').classList.contains('prestrike'),
     'but until the mallet lands the shackle still SAYS sealed: its'
     + " swing joins the strike's beat with SOLD (dreev lined them up)"
     + ' — the bids themselves unmask right away');
  await until(() => !doc2.getElementById('status').classList
    .contains('prestrike'));
  ok(true, 'the beat drops at STRIKE_MS: prestrike retires, the flip'
     + ' and the slam land together');
  // the + row's post-reveal retirement is wholly CSS's (jsdom does
  // no layout, so the SOURCE is pinned here and the computed truth
  // — zero-width addrow on a revealed page — in the story suite)
  ok(/#status\.revealed \.addrow \{ display: none; \}/.test(
       fs.readFileSync(path.join(REPO, 'style.css'), 'utf8')),
     'the roster is closed once revealed: CSS retires the + row');
  ok(/^Closed \d{4}-\d{2}-\d{2} \d{2}:\d{2} (Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/
       .test(doc2.querySelector('#status .closed').textContent),
     "the Closed line stamps the moment, dreev's exact format: "
     + doc2.querySelector('#status .closed').textContent);
  ok(doc2.querySelector('#status .fete .stamp')
     && doc2.querySelector('#status .fete .stamp').textContent === STAMP,
     'the reveal ceremony: the stamp slams down on the bid box');
  // the money flies on real physics: vendored canvas-confetti at
  // calpuz's speed (velocity 55, gravity 0.9), in ONE burst straight
  // off the gavel (dreev pared back the side cannons and topper) —
  // pinned here from the recorded call
  await until(() => dom2.window.__confettiCalls.length === 1);
  const burst = dom2.window.__confettiCalls[0];
  ok(burst.particleCount === 130
     && burst.startVelocity === 55 && burst.gravity === 0.9
     && burst.zIndex === 5  // below the tooltips' 6: tips beat money
     && burst.spread === 85 && burst.ticks === 2000
     && burst.shapes.length === STR.moneyGlyphs.length
     && burst.shapes.every((s, i) => s.text === STR.moneyGlyphs[i]),
     'one calpuz-speed burst: 130 money glyphs at velocity 55 under'
     + ' gravity 0.9');
  ok(burst.origin.x >= 0 && burst.origin.x <= 1
     && burst.origin.y >= 0 && burst.origin.y <= 1,
     "erupting from the gavel's block (a clamped viewport-fraction"
     + " origin — jsdom's zero-layout puts it at 0,0)");
  ok([...doc2.querySelectorAll('#tiles .tu')]
       .every((s) => s.disabled),
     'every star grays at the gavel: identity is part of the frozen'
     + ' record (found hunting dreev\'s one-more-bug)');
  ok(row(doc2, 'alice').querySelector('.rename input').disabled
     && !dom2.window.document.getElementById('reveal')
          .hasAttribute('data-tip'),
     'the gavel freezes the NAMES too (dreev: a post-close rename'
     + ' could swap who bid what), and the lit tada needs no tip —'
     + ' revealed is self-evident');
  ok(myEditor(doc2) && myEditor(doc2).disabled
     && myEditor(doc2).value === '$40 and my dignity',
     'the gavel drop is a bright line: your bid stays READABLE in your'
     + ' editor but the field goes dead (2026-07-16, dreev — reversing'
     + ' the old permissive pin)');

  /* --- the under-the-wire race, LOST: an explicit notice ----------------
     Replicata: submit a revision while the last straggler's bid — and
     the reveal — land first. Expectata: the revision bounces with the
     gavel-fell error; the sheet keeps the pre-reveal bid. */
  gas.handle({ action: 'add', slug: 'wire',
    snym: 'ann', usid: 'usid-wire-ann' });
  gas.handle({ action: 'add', slug: 'wire',
    snym: 'zed', usid: 'usid-wire-zed' });
  gas.handle({ action: 'bid', slug: 'wire',
    snym: 'zed', usid: 'usid-wire-zed', xbid: 'safe',
               dvid: 'dz' });
  const domWire = await makePage('/wire?api=' + API_URL);
  claimRow(domWire, 'ann');
  typeBid(domWire, 'first thoughts');
  submitBid(domWire);
  await settled(domWire);
  mockDelay = 300;
  typeBid(domWire, 'second thoughts');
  submitBid(domWire);         // the revision takes flight...
  gas.handle({ action: 'reveal', slug: 'wire' });  // ...the gavel falls
  await settled(domWire);
  mockDelay = 0;
  ok(!domWire.window.document.getElementById('banner').hidden
     && domWire.window.document.getElementById('banner').textContent
          .includes(STR.refusalCopy.gavelFell({})),
     'losing the under-the-wire race is announced explicitly, in'
     + " dreev's words");
  ok(bidNamed(gas.handle({ action: 'state', slug: 'wire' }), 'ann').xbid === 'first thoughts',
     'the sheet keeps the bid that beat the gavel');

  /* --- the under-the-wire race you can't lose AGAINST YOURSELF ----------
     Replicata: everyone's in; you submit a revision and press the
     (lit) padlock while the revision still flies. Resultata pre-fix:
     the reveal bypassed the op chain and could overtake your own bid
     on the wire — Womp Womp by your own hand, with the OLD bid
     standing revealed under an editor showing the new text.
     Expectata: writes land in the order you made them — the reveal
     rides the same chain as every other write, so the revision
     stands. */
  gas.handle({ action: 'add', slug: 'selfwire',
    snym: 'ann', usid: 'usid-selfwire-ann' });
  gas.handle({ action: 'add', slug: 'selfwire',
    snym: 'zed', usid: 'usid-selfwire-zed' });
  gas.handle({ action: 'bid', slug: 'selfwire',
    snym: 'zed', usid: 'usid-selfwire-zed', xbid: 'z',
               dvid: 'dz' });
  const domSW = await makePage('/selfwire?api=' + API_URL);
  claimRow(domSW, 'ann');
  typeBid(domSW, 'first thoughts');
  submitBid(domSW);
  await settled(domSW);
  mockDelay = 500;             // the revision is slow...
  typeBid(domSW, 'final answer');
  submitBid(domSW);
  // a real reveal press blurs the editor first (any pointer gesture
  // does — and Chrome blurs on the disable itself, which jsdom does
  // not), so the qual supplies the blur the gesture implies
  myEditor(domSW.window.document).blur();
  mockDelay = 0;               // ...and the reveal press is instant
  domSW.window.document.getElementById('reveal').click();
  await settled(domSW);
  await until(() => gas.handle({ action: 'state', slug: 'selfwire' })
    .revealed);
  ok(domSW.window.document.getElementById('banner').hidden,
     'no Womp Womp by your own hand: your reveal press never overtakes'
     + ' your still-flying revision');
  ok(bidNamed(gas.handle({ action: 'state', slug: 'selfwire' }), 'ann').xbid === 'final answer',
     'the revision beat the gavel: writes land in click order');
  ok(myEditor(domSW.window.document).value === 'final answer'
     && myEditor(domSW.window.document).disabled,
     'and the frozen editor agrees with the revealed record');
  // The complement of the draft-at-the-gavel case (dreev's old bug
  // note "no submit button when the auction is closed"): a COMMITTED
  // bid's field is clean, so once the caret leaves it's cold, and the
  // reveal's repaints must not reheat it — no SUBMIT stands; only a
  // caught draft keeps its grayed, tip-wearing button
  ok(!myEditor(domSW.window.document).closest('.rebid')
       .classList.contains('hot'),
     'a clean frozen editor is cold: no SUBMIT on a closed auction'
     + ' without a draft');

  // first window catches up via polling (jsdom timers run; wait for it)
  await until(() =>
    doc.getElementById('status').textContent.includes('$40 and my dignity'));
  ok(doc.getElementById('status').textContent.includes('$40 and my dignity'),
     "first window sees bob's bid via polling after reveal");
  ok(doc.getElementById('status').classList.contains('just-revealed'),
     'the reveal moment animates in every watching window');
  ok(doc.querySelector('#status .fete'),
     'the watching window gets the ceremony too');
  await until(() =>  // window 2's own next poll retires its fanfare
    !doc2.getElementById('status').classList.contains('just-revealed'));
  ok(doc2.getElementById('status').classList.contains('revealed')
     && !doc2.getElementById('status').classList.contains('just-revealed'),
     'the reveal animation is one-shot');
  const late = await makePage('/tau?api=' + API_URL);
  await sleep(20);
  ok(late.window.document.getElementById('status').classList.contains('revealed')
     && !late.window.document.getElementById('status').classList
          .contains('just-revealed'),
     'arriving after the fact: lit tada, no fanfare');
  ok(!late.window.document.querySelector('#status .fete')
     && late.window.__confettiCalls.length === 0,
     'and no ceremony either: it belongs to the moment');
  ok(late.window.document.getElementById('status').textContent
       .includes('three tacos')
     && late.window.document.getElementById('status').textContent
       .includes('$40 and my dignity'),
     'a fresh window sees both revealed bids as cards');
  // ...but a STALE-CACHED window is a witness, not a latecomer: its
  // cache painted the auction still sealed, so the live snapshot's
  // reveal is news it watched arrive — fanfare and all (pinned as a
  // characterization of the arrival-latch semantics before folding
  // the latches into the one adopted-edge, 2026-07-19)
  const staleSeed = JSON.stringify(preRevealTau);
  const domStale = await makePage('/tau?api=' + API_URL, (w) =>
    w.localStorage.setItem('tauction-state:tau', staleSeed));
  await until(() => domStale.window.document.getElementById('status')
    .classList.contains('revealed'));
  ok(domStale.window.document.getElementById('status').classList
       .contains('just-revealed'),
     'a stale-unrevealed cache makes the arrival a WITNESSED reveal:'
     + ' the ceremony fires');
  await until(() => domStale.window.__confettiCalls.length > 0);
  ok(domStale.window.__confettiCalls.length > 0,
     '...money and all (the strike lands at its usual beat)');

  // the ceremony self-cleans: nothing left in the DOM afterward
  await sleep(4100);  // FETE_MS
  ok(!doc2.querySelector('#status .fete')
     && !doc2.getElementById('status').classList.contains('ceremony'),
     'the ceremony packs up after itself: no confetti litter');

  /* --- 3b0. the Schelling jackpot: every bid identical ------------------
     The help copy invites playing Schelling's coordination game, and
     all-identical revealed bids are that game WON. Replicata: two
     bidders, the same bid, reveal. Expectata: the ceremony knows —
     the stamp comes down reading the consensus copy (derived from
     stringles), and an echo after the strike, four corner cannons
     fire money that CONVERGES on the gavel's point of impact: a
     Schelling point is a focal point, made literal. The aim is
     pixel-true (aspect-ratio corrected), pinned here by recomputing
     every cannon's bearing from its own recorded burst. */
  gas.handle({ action: 'add', slug: 'jackpot',
    snym: 'ann', usid: 'usid-jackpot-ann' });
  gas.handle({ action: 'add', slug: 'jackpot',
    snym: 'bo', usid: 'usid-jackpot-bo' });
  gas.handle({ action: 'bid', slug: 'jackpot',
    snym: 'bo', usid: 'usid-jackpot-bo',
               xbid: 'york', dvid: 'db' });
  const domJk = await makePage('/jackpot?api=' + API_URL);
  claimRow(domJk, 'ann');
  typeBid(domJk, 'york');   // the minds meet
  submitBid(domJk);
  await settled(domJk);
  domJk.window.document.getElementById('reveal').click();
  await until(() => domJk.window.document.getElementById('status')
    .classList.contains('revealed'));
  const jkStamp = domJk.window.document
    .querySelector('#status .fete .stamp');
  ok(jkStamp && jkStamp.textContent === STR.consensusStamp
     && jkStamp.classList.contains('consensus'),
     'all bids identical: the stamp comes down reading the consensus'
     + ' copy, not the sale');
  await until(() => domJk.window.__confettiCalls.length === 5);
  const jk = domJk.window.__confettiCalls;
  ok(jk.length === 5 && jk[0].particleCount === 130
     && jk[0].spread === 85,
     'the gavel-strike burst still fires first: the jackpot adds an'
     + ' echo, never replaces the verdict');
  const jkFocal = jk[0].origin;
  const jkCorners = jk.slice(1).map((c) => c.origin.x + ',' + c.origin.y)
    .sort().join(' ');
  ok(jkCorners === '0,0 0,1 1,0 1,1',
     'four cannons, one per viewport corner, got ' + jkCorners);
  ok(jk.slice(1).every((c) => {
    const want = Math.atan2(
      (c.origin.y - jkFocal.y) * domJk.window.innerHeight,
      (jkFocal.x - c.origin.x) * domJk.window.innerWidth)
      * 180 / Math.PI;
    return Math.abs(c.angle - want) < 1e-9
      && c.spread === 18 && c.startVelocity === 65 && c.gravity === 0.7
      && c.particleCount === 45 && c.ticks === 2000 && c.zIndex === 5
      && c.shapes.length === STR.moneyGlyphs.length;
  }), 'every cannon aims pixel-true at the point of impact: the money'
     + ' CONVERGES on the focal point');

  /* --- 3b. shimmer + stacks: re-bids glow anew in every window ---------- */
  gas.handle({ action: 'add', slug: 'wobble',
    snym: 'ann', usid: 'usid-wobble-ann' });
  gas.handle({ action: 'add', slug: 'wobble',
    snym: 'zed', usid: 'usid-wobble-zed' });
  const domA = await makePage('/wobble?api=' + API_URL);
  claimRow(domA, 'ann');
  typeBid(domA, 'first');
  submitBid(domA);
  await settled(domA);
  ok(tiles(domA.window.document, '.has-bid').length === 1, 'ann row green');
  const domB = await makePage('/wobble?api=' + API_URL);
  await sleep(20);
  ok(!tiles(domB.window.document, '.updated').length,
     'no shimmer before any update');
  await sleep(5);  // updated stamps must differ
  typeBid(domA, 'second');
  submitBid(domA);
  await settled(domA);
  const own = tiles(domA.window.document, '.updated');
  ok(own.length === 1 && own[0].querySelector('.rebid textarea').value === 'second',
     'own re-bid shimmers and holds the new text');
  // (subs superscript shelved 2026-07-15)
  // ok(own[0].querySelector('.tile-subs').textContent === '2',
  //    'counter ticks on re-submission');
  // the shape is DERIVED from stringles (dreev recapitalizes copy at
  // will): the template with the ago-slots as patterns
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const resubRe = new RegExp('^'
    + escRe(STR.resubmittedTip('@A@', '@B@'))
        .replace('@A@', '\\d+[smhd]').replace('@B@', '\\d+[smhd]')
    + '$');
  ok(resubRe.test(hoverBid(domA, 'ann')),
     're-submission tooltip matches the stringles template, got '
     + hoverBid(domA, 'ann'));
  ok(own[0].querySelector('.rebid textarea').style.boxShadow
       .includes('2px 2px')
     && own[0].querySelector('.rebid textarea').style
          .getPropertyValue('--stack') === '2px',
     're-bid stacks a sheet behind your card — and reports the 2px'
     + ' of ink it eats as --stack, for the stylesheet to hand back'
     + ' (max-ed against the pop there; jsdom does no layout, so the'
     + ' geometry is the story suite\u2019s to pin)');
  await until(() =>  // domB polls
    tiles(domB.window.document, '.updated').length > 0);
  const shim = tiles(domB.window.document, '.updated');
  ok(shim.length === 1 && shim[0].dataset.snym === 'ann',
     "ann's row shimmers in another window after her re-bid");
  // a quiet pulse now costs zero state reads, so the "next poll" has
  // to be given something to come for
  gas.handle({ action: 'describe', slug: 'wobble', blub: 'poke',
    base: gas.handle({ action: 'state', slug: 'wobble' }).bver });
  await until(() =>  // the next poll retires it
    !tiles(domB.window.document, '.updated').length);
  ok(!tiles(domB.window.document, '.updated').length, 'shimmer is one-shot');

  // [FLIPPED 2026-07-18, dreev per ZOI: the cap at 3 was an arbitrary
  // constant — sheets are UNCAPPED now; heavy revisers wear the pile]
  for (let k = 0; k < 4; k++) {
    await sleep(4);  // stamps must differ
    typeBid(domA, 'edit ' + k);
    submitBid(domA);
    await settled(domA);
  }
  const annRow = tiles(domA.window.document, '.has-bid')[0];
  // [amended for the 2026-12-01 review, dreev-approved round: the label
  // said "the row's own 0.4rem", but item R made the row gap 0.75rem;
  // the law is the gap, whatever it measures]
  ok(annRow.querySelector('.bid-card').style.boxShadow
       .includes('10px 10px')
     && annRow.querySelector('.bid-card').style
          .getPropertyValue('--stack') === '10px',
     'six submissions = five sheets, uncapped: the pile IS the'
     + " disinducement — and --stack mirrors the spread so the"
     + " gutter below it stays the row's own gap");
  // (subs superscript shelved 2026-07-15)
  // ok(annRow.querySelector('.tile-subs').textContent === '6',
  //    'counter keeps the exact count past the cap');

  /* --- 3c. the stars are a radio — until your bid locks it --------------
     One click on another star switches who you are; your own lit star
     releases you to nobody. Placing a bid ends the shopping: every
     star locks, yours included (trying this per dreev; the old
     switch-after-bidding flow, with its multi-identity bid memory,
     died here with his blessing). */
  gas.handle({ action: 'add', slug: 'switcheroo',
    snym: 'alice', usid: 'usid-switcheroo-alice' });
  gas.handle({ action: 'add', slug: 'switcheroo',
    snym: 'bob', usid: 'usid-switcheroo-bob' });
  gas.handle({ action: 'add', slug: 'switcheroo',
    snym: 'cam', usid: 'usid-switcheroo-cam' });
  const domS = await makePage('/switcheroo?api=' + API_URL);
  const docS = domS.window.document;
  claimRow(domS, 'alice');
  claimRow(domS, 'bob');  // radio: one click switches alice -> bob
  ok(domS.window.localStorage.getItem('tauction-snym') === 'bob'
     && row(docS, 'bob').querySelector('.tu').classList.contains('selected'),
     'one click on another star switches who you are (bidless: free)');
  claimRow(domS, 'bob');  // your own lit star: release to nobody
  ok(!docS.querySelector('#tiles .tu.selected')
     && !docS.querySelector('#tiles .rebid'),
     'clicking your lit star releases: nobody again, no editor');
  claimRow(domS, 'bob');
  ok(myEditor(docS).value === '' && myEditor(docS).placeholder === '',
     'a fresh claim starts a fresh, blank editor (bob has no bid yet)');
  typeBid(domS, 'second secret');
  submitBid(domS);
  await settled(domS);
  ok([...tiles(docS)].every((t) => t.querySelector('.tu').disabled)
     && row(docS, 'bob').querySelector('.tu').classList
          .contains('selected'),
     'your bid locks the whole radio; your star stays lit');
  claimRow(domS, 'cam');  // a locked star: the click must be inert
  ok(domS.window.localStorage.getItem('tauction-snym') === 'bob'
     && row(docS, 'cam').querySelector('.tu').getAttribute('data-tip')
          === 'Too late to claim as you',
     'clicking a locked star does nothing, and its tip says so');
  const domT = await makePage('/switcheroo?api=' + API_URL);
  await sleep(20);
  const otherSees = domT.window.document.getElementById('status').textContent;
  ok(domT.window.document.querySelectorAll('#status .tile-bid .masked')
       .length === 1
     && !otherSees.includes('secret'),
     "other windows see bob's sealed bid, no text");

  /* --- 3e. bid response landing after you switch auctions ---------------
     Replicata: submit a bid, then switch to another auction while the POST
     is in flight. Expectata: the bid is remembered under the auction it
     was placed on. */
  const domR = await makePage('/race?api=' + API_URL);
  addName(domR, 'carl');  // self-claims (2j)
  typeBid(domR, 'zoom zoom');
  mockDelay = 600;  // response lands after the 500ms auction-switch debounce
  submitBid(domR);
  // [REWRITTEN 2026-07-18, names-are-chosen-once: the old hazard —
  // switching auctions while the bid flew — is unrepresentable now,
  // and the pin is that it IS]
  ok(domR.window.document.getElementById('slug').disabled,
     'no auction-hopping mid-bid or ever: the name field is stone');
  await until(() => domR.window.localStorage
    .getItem('tauction-mybids:race') !== null);
  mockDelay = 0;
  ok(Object.values(JSON.parse(
       domR.window.localStorage.getItem('tauction-mybids:race') || '{}'))
       .includes('zoom zoom'),
     'bid remembered under the auction it was placed on (usid-keyed)');

  /* --- 3g. submitting shows progress; the editor stays HOT --------------
     (dreev: down to the wire you might change your mind while your
     bid is still in flight — resubmitting must work. The old pinned
     behavior disabled the input mid-flight; reversed at his ask.) */
  const domP = await makePage('/progress?api=' + API_URL);
  addName(domP, 'pat');  // self-claims (2j)
  await sleep(800);  // roster push done: the bid is the only POST in flight
  await sleep(50);   // the claim's response lands; no mid-bid rebuild
  typeBid(domP, 'hurry');
  mockDelay = 200;
  submitBid(domP);
  await sleep(50);
  ok(domP.window.document.querySelector('#tiles .rebid').classList
       .contains('busy')
     && !myEditor(domP.window.document).disabled,
     'your row shows busy while the bid flies — and the editor stays'
     + ' live for a change of heart');
  // the change of heart, mid-flight:
  typeBid(domP, 'hurry HARDER');
  submitBid(domP);
  ok(domP.window.document.querySelector('#tiles .rebid').classList
       .contains('busy'),
     'the resubmission rides along (still busy)');
  await until(() => gas.handle({ action: 'state', slug: 'progress' })
    .bidders.length === 1 && gas.handle({ action: 'state',
    slug: 'progress' }).bidders[0].bcount === 2);
  await settled(domP);
  mockDelay = 0;
  ok(!domP.window.document.querySelector('#tiles .rebid').classList
       .contains('busy'),
     'busy clears only after the LAST submission settles');
  // (the bids tab is an append-only log now: the standing bid is the
  // LAST row, and both submissions are on the record)
  const progressRows = gas.__ss.sheets['bids'].data
    .filter((r) => r[0] === 'progress');
  ok(progressRows.length === 2
     && progressRows[1][2] === 'hurry HARDER',
     'the log holds both; the later row wins: client-serialized, last'
     + ' word standing');
  ok(myEditor(domP.window.document).value === 'hurry HARDER',
     'and the editor agrees');

  /* --- 3h. the 5s poll must not eat a bid you are mid-typing ------------
     Replicata: claim your row, type a draft, don't submit, wait out a
     poll (which rebuilds every row). Expectata: draft, focus, and caret
     survive the rebuild. */
  const domD = await makePage('/draft?api=' + API_URL);
  addName(domD, 'dan');  // self-claims (2j)
  myEditor(domD.window.document).focus();  // click into your editor
  typeBid(domD, 'half a tho');
  myEditor(domD.window.document).setSelectionRange(4, 4);
  // wait for a poll to actually go out (a fixed sleep can miss a late
  // one, making "survives the poll" pass vacuously), then let its
  // response land and render
  // A quiet pulse buys no state read now, so the rebuild under test
  // has to be provoked — and the provocation must come AFTER this
  // page's own add/claim have settled, or their response lands last
  // and leaves the page already current (which is exactly how this
  // scene first went silent).
  await until(() => drained());
  gas.handle({ action: 'describe', slug: 'draft', blub: 'poke',
    base: gas.handle({ action: 'state', slug: 'draft' }).bver });
  const polls0 = apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'draft').length;
  await until(() => apiCalls.filter((c) => c.action === 'state'
    && c.slug === 'draft').length > polls0);
  await sleep(100);
  ok(myEditor(domD.window.document).value === 'half a tho',
     'draft bid survives the poll rebuild');
  ok(domD.window.document.activeElement === myEditor(domD.window.document),
     'focus survives the poll rebuild');
  ok(myEditor(domD.window.document).selectionStart === 4,
     'caret position survives the poll rebuild');

  /* --- 3j. long bids: a wrapping, MULTILINE editor ----------------------
     [The one-line semantics retired 2026-07-27 on dreev's "sure to
     newline thing": Enter still commits (42⏎ is sacred) and eats the
     keystroke; Shift+Enter is the newline gesture; a pasted newline
     stays a newline. Box-growth layout truths live in story-quals.] */
  const domW = await makePage('/wrap?api=' + API_URL);
  addName(domW, 'wes');  // self-claims (2j)
  typeBid(domW, 'a very fine bid');
  const swallowed = !myEditor(domW.window.document).dispatchEvent(
    new domW.window.KeyboardEvent('keydown',
      { key: 'Enter', bubbles: true, cancelable: true }));
  await settled(domW);
  ok(swallowed
     && gas.handle({ action: 'state', slug: 'wrap' }).bidders.length === 1,
     "Enter commits the bid via the editor's own keydown — and eats"
     + ' the keystroke (it must never become a newline)');
  const wrapBids = () => apiCalls.filter((c) => c.action === 'bid'
    && c.slug === 'wrap').length;
  const wrapBids0 = wrapBids();
  const passedThrough = myEditor(domW.window.document).dispatchEvent(
    new domW.window.KeyboardEvent('keydown',
      { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
  await sleep(60);
  ok(passedThrough && wrapBids() === wrapBids0,
     'Shift+Enter is no commit: the keystroke passes through to'
     + ' become a newline (jsdom does no text editing; the Chrome'
     + ' truth lives in story 7b)');
  typeBid(domW, 'line one\nline two');
  // a real paste is a value change plus one input event (typeBid
  // alone skips the event; nothing else in the suite needs it)
  myEditor(domW.window.document).dispatchEvent(
    new domW.window.Event('input', { bubbles: true }));
  ok(myEditor(domW.window.document).value === 'line one\nline two',
     'a pasted newline STAYS a newline: bids are multiline now');
  submitBid(domW);
  await settled(domW);
  ok(myEditor(domW.window.document).defaultValue === 'line one\nline two',
     'the multiline bid is accepted verbatim: the newline reaches'
     + ' the record');
  // [the maxLength clamp REPLACED same-day (dreev: "i don't like how
  // it abruptly cuts me off... it should make it obvious"): no
  // keystroke is ever eaten — past 160 the field objects live, and
  // submit is refused LOCALLY, in the server's exact words]
  typeBid(domW, 'x'.repeat(161));
  myEditor(domW.window.document).dispatchEvent(
    new domW.window.Event('input', { bubbles: true }));
  ok(myEditor(domW.window.document).value.length === 161
     && myEditor(domW.window.document).classList.contains('error'),
     'past 160 chars every keystroke still lands, and the field'
     + ' reddens live');
  const bids0 = apiCalls.filter((c) => c.action === 'bid').length;
  submitBid(domW);
  await sleep(60);
  ok(apiCalls.filter((c) => c.action === 'bid').length === bids0
     && !domW.window.document.getElementById('banner').hidden
     && domW.window.document.getElementById('banner-msg').textContent
          === STR.bidTooLongBanner
     && myEditor(domW.window.document).value === 'x'.repeat(161),
     'an overlong submit is refused before the wire, in the'
     + " refusal's words, the draft intact for trimming");
  typeBid(domW, 'x'.repeat(160));
  myEditor(domW.window.document).dispatchEvent(
    new domW.window.Event('input', { bubbles: true }));
  ok(!myEditor(domW.window.document).classList.contains('error'),
     'trimmed back under the limit, the objection withdraws itself');

  /* --- 3k. writes fly SIGNLESS (dreev 2026-07-28, the no-spinners
     ruling, superseding both 2026-07-21's desc-local mini gavel and
     2026-07-27's row-local ones): no roster op, claim, release, or
     blub save grays or gavels ANYTHING. The commit pulse is the
     feedback; failures banner; the one gavel + table gray remain
     for untrusted-picture moments only (arrival, transport failure,
     the typed-name probe, the reveal). ----------------------------- */
  const domY = await makePage('/descbusy?api=' + API_URL);
  mockDelay = 250;
  addName(domY, 'gia');  // self-claims (2j)
  const docY = domY.window.document;
  const noSigns = () => !docY.querySelector('.stale')
    && [...docY.querySelectorAll('.gavel.mini')]
         .every((g) => g.closest('#desc'));  // the resident desc
                                 // gavel is CSS-dark chrome
                                 // (option A) — never spawned
  ok(noSigns(), 'an add in flight: no gray, no gavel, anywhere');
  await until(() => drained(domY));
  addName(domY, 'hal');
  await until(() => drained(domY));
  renameTo(domY, 'hal', 'harold');
  ok(noSigns(), 'a rename in flight: nothing');
  await until(() => drained(domY));
  row(docY, 'harold').querySelector('.x').click();
  ok(noSigns(), 'a remove in flight: nothing');
  await until(() => names(gas.handle(
    { action: 'state', slug: 'descbusy' })) === 'gia');
  row(docY, 'gia').querySelector('.tu').click();  // release the seat
  ok(noSigns(), 'a release in flight: nothing');
  await until(() => drained(domY));
  row(docY, 'gia').querySelector('.tu').click();  // claim it back
  ok(noSigns(), 'a claim in flight: nothing — clicking into an empty'
     + ' bid cell hammers no gavel at all');
  mockDelay = 0;
  await until(() => drained(domY));
  mockDelay = 250;
  docY.getElementById('descedit').value = 'brunch rules';
  docY.getElementById('descedit').dispatchEvent(
    new domY.window.Event('input', { bubbles: true }));
  docY.getElementById('descgo').click();
  ok(noSigns(),
     'a blub save in flight: nothing busy either — the instant'
     + ' rendered paint is the whole show');
  mockDelay = 0;
  await until(() => drained(domY));

  /* --- 3i. keyed node reuse: rows keep their DOM nodes across CHANGE-ful
     renders too, so a mid-gesture click or focused editor can never be
     destroyed by someone else's update arriving. */
  gas.handle({ action: 'add', slug: 'reuse',
    snym: 'ann', usid: 'usid-reuse-ann' });
  gas.handle({ action: 'add', slug: 'reuse',
    snym: 'zed', usid: 'usid-reuse-zed' });
  const domN = await makePage('/reuse?api=' + API_URL);
  const annBefore = row(domN.window.document, 'ann');
  gas.handle({ action: 'bid', slug: 'reuse',
    snym: 'zed', usid: 'usid-reuse-zed', xbid: 'zzz' });
  await until(() =>  // a poll brings a genuinely CHANGED state
    row(domN.window.document, 'zed').classList.contains('has-bid'));
  ok(row(domN.window.document, 'zed').classList.contains('has-bid'),
     "the poll landed: zed's row went green");
  ok(row(domN.window.document, 'ann') === annBefore,
     "ann's node survived the change-ful render (keyed reuse)");

  // property: row updates are idempotent — a row that went A -> B -> A
  // must render identical to a fresh page's row at A (modulo the
  // wall-clock breathe phase)
  const strip = (h) => h.replace(/animation-delay:[^;"]*;?/g, '');
  gas.handle({ action: 'add', slug: 'idem',
    snym: 'pip', usid: 'usid-idem-pip' });
  gas.handle({ action: 'add', slug: 'idem',
    snym: 'quo', usid: 'usid-idem-quo' });
  const domI = await makePage('/idem?api=' + API_URL);
  claimRow(domI, 'pip');   // A -> B: pip becomes mine (editor appears)
  claimRow(domI, 'pip');   // B -> A: released again
  await until(() => drained()  // wait the ops OUT — the fixed
    // 100ms sleep here lost its race under deploy-load on dreev's
    // machine (2026-08-10), the known fixed-sleep flake class
    && !row(domI.window.document, 'pip').classList.contains('mine'));
  const domJ = await makePage('/idem?api=' + API_URL);
  await until(() => row(domJ.window.document, 'pip') !== null);
  ok(strip(row(domI.window.document, 'pip').outerHTML)
     === strip(row(domJ.window.document, 'pip').outerHTML),
     'row updates are idempotent: A->B->A equals a fresh render of A');

  /* --- 3f. a hand-written log row (sheet surgery) still counts ----------
     [reworked for the 2026-07-17 append-only log: the old fixture
     seeded a blank-bcount legacy row; bcount is derived now, so a
     bare (slug, snym, bid, tbid) row IS the whole story] ------- */
  gas.__ss.sheets['seats'].appendRow(['legacy', 'usid-legacy-oldtimer',
    'oldtimer', '', '', '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z', '']);
  gas.__ss.sheets['bids'].appendRow(['legacy', 'usid-legacy-oldtimer',
    'ancient bid', '2026-01-01T00:00:00.000Z']);
  const domL = await makePage('/legacy?api=' + API_URL);
  const rowL = tiles(domL.window.document, '.has-bid')[0];
  ok(rowL && /^bid submitted \d+d ago$/
       .test(hoverBid(domL, 'oldtimer')),
     'a lone log row derives one submission: tooltip takes the single-'
     + 'submission branch, got ' + hoverBid(domL, 'oldtimer'));
  ok(rowL.querySelector('.bid-card').style.boxShadow === 'var(--lift)',
     'legacy row: single card, no sheets');

  /* Replicata (Sol's audit #5): the route regex accepted 40 chars
     while the server refuses past 20, so /twentyoneletterslong21
     adopted an unusable name — every poll refused, page dead.
     Expectata: an overlong slug is NOT a name; the page lands as
     the unnamed one-action page, name field ready. */
  const dLongSlug = await makePage('/' + 'x'.repeat(21) + '?api='
    + API_URL);
  await sleep(80);
  ok(!dLongSlug.window.document.getElementById('slug').disabled
     && dLongSlug.window.document.getElementById('slug').value === ''
     && dLongSlug.window.document.body.classList.contains('unnamed')
     && apiCalls.every((c) => c.slug !== 'x'.repeat(21)),
     'an overlong slug is no name at all: the page lands unnamed,'
     + ' ready to start fresh, and nothing unaskable goes to the'
     + ' wire');

  /* --- 4. switching auctions via the auction field; grayed while loading
     (a fresh page: its first 5s poll can't be mid-flight during the
     switch, which would defer the reload to the next poll) ------------- */
  apiCalls = [];
  const dom4 = await makePage('/?api=' + API_URL);
  const doc4 = dom4.window.document;
  mockDelay = 150;
  type(dom4, 'slug', 'Pie-Split');
  ok(doc4.getElementById('slug').value === 'pie-split', 'slug sanitized');
  commitName(dom4);  // the deliberate gesture; the probe is in flight
  ok(!doc4.getElementById('status').hidden
     && doc4.getElementById('status').classList.contains('stale'),
     'bids box stays visible while loading, just grayed');
  await sleep(600);
  mockDelay = 0;
  ok(!doc4.getElementById('status').classList.contains('stale'),
     'box ungrays once loaded');
  ok(dom4.window.location.pathname === '/pie-split', 'URL follows slug edit');

  addName(dom4, 'dee');
  addName(dom4, 'evy');
  ok(tiles(doc4).length === 2
     && row(doc4, 'evy') !== null,
     'named empty rows for the roster');
  await sleep(800); // settings debounce
  ok(apiCalls.some((c) => c.action === 'add' && c.snym === 'dee')
     && apiCalls.some((c) => c.action === 'add' && c.snym === 'evy'),
     'adds pushed to the server as row ops');

  // dee self-claimed at her add (2j)
  typeBid(dom4, 'i bid 2 dishes');
  submitBid(dom4);
  await until(() => row(doc4, 'dee').classList.contains('has-bid'));
  ok(myEditor(doc4).value === 'i bid 2 dishes', 'own roster bid visible');
  ok(row(doc4, 'dee').classList.contains('has-bid')
     && !row(doc4, 'evy').classList.contains('has-bid'),
     'dee green, evy still empty');
  ok(row(doc4, 'evy').querySelector('.bid-card.slot')
     && !row(doc4, 'evy').querySelector('.rebid'),
     "evy's row holds an empty card, awaiting her bid");

  /* --- 4b. bid-then-removed no longer EXISTS as a state ----------------
     [REWRITTEN 2026-07-19, dreev: "just say no removing someone if
     they've bid" — the whole crossed-out-row state died with that
     rule.] A concurrent remove that races a bid bounces off the
     server; the other order self-heals because a bid rebuilds its
     seat. Either way every rendered row is a full member. */
  gas.handle({ action: 'add', slug: 'cutcheck',
    snym: 'pat', usid: 'usid-cutcheck-pat' });
  gas.handle({ action: 'add', slug: 'cutcheck',
    snym: 'quinn', usid: 'usid-cutcheck-quinn' });
  gas.handle({ action: 'bid', slug: 'cutcheck',
    snym: 'pat', usid: 'usid-cutcheck-pat', xbid: 'stays' });
  const cutRefusal = gas.handle({ action: 'remove', slug: 'cutcheck',
    usid: 'usid-cutcheck-pat' });  // the raced removal, refused
  const domC = await makePage('/cutcheck?api=' + API_URL);
  const patRow = row(domC.window.document, 'pat');
  ok(cutRefusal.error && cutRefusal.error.code === 'removeBidder'
     && patRow && patRow.classList.contains('has-bid')
     && !patRow.classList.contains('cut')
     && patRow.querySelector('.x').disabled
     && patRow.querySelector('.x').getAttribute('data-tip')
          === STR.tooLateRemoveTip('pat'),
     'a raced remove of a bidder is refused: the row stands, whole,'
     + " its × gray with dreev's too-late tip");
  // the other race order: quinn's seat is removed while her first
  // bid flies; the bid rebuilds the seat — same usid, self-healed
  gas.handle({ action: 'remove', slug: 'cutcheck',
    usid: 'usid-cutcheck-quinn' });
  gas.handle({ action: 'bid', slug: 'cutcheck',
    snym: 'quinn', usid: 'usid-cutcheck-quinn', xbid: 'back in' });
  const domC2 = await makePage('/cutcheck?api=' + API_URL);
  ok(row(domC2.window.document, 'quinn') !== null
     && row(domC2.window.document, 'quinn').classList.contains('has-bid'),
     "quinn's in-flight bid rebuilt her removed seat: the race heals");

  /* --- 4c. RETIRED 2026-07-18 (names-are-chosen-once): its replicata
     — switching auctions while a poll's response was in flight — is
     unrepresentable now. Polls run only on named pages; the name
     field is stone there. The refresh() mid-flight refire it pinned
     is deleted as dead code. ------------------------------------- */

  /* --- 5. XSS: a bid with markup renders inert; walk-ons show cut ------- */
  gas.handle({ action: 'bid', slug: 'pie-split',
    snym: 'rando', usid: 'usid-pie-split-rando', xbid: 'me too!' });
  const gasRes = gas.handle({ action: 'bid', slug: 'pie-split',
    snym: 'evy',
    usid: usidOf(gas.handle({ action: 'state', slug: 'pie-split' }), 'evy'),
    xbid: '<img src=x onerror=alert(1)>' });
  ok(gasRes.revealed === false, 'roster complete -> still sealed');
  ok(gas.handle({ action: 'reveal', slug: 'pie-split' }).revealed,
     'revealed by the button');
  await sleep(5100); // poll
  const html4 = doc4.getElementById('status').innerHTML;
  ok(!html4.includes('<img'), 'bid markup not injected as HTML');
  ok(doc4.getElementById('status').textContent.includes('<img src=x'),
     'bid markup shown as text');
  ok(!row(doc4, 'rando').classList.contains('cut'),
     "bidding joined @rando to the roster: not crossed out");

  /* --- 6. no 404 dead-ends: the miss IS the app -------------------------
     Replicata: navigate straight to /tau, or reload there. GitHub Pages
     answers unknown paths with 404.html. Expectata: that IS the app, booted
     at /tau — no bounce, no flash, nothing to dead-end.
     (The parity assertion that stood here retired 2026-08-12 with the
     tracked mirror: Pages derives its 404 file from index.html at
     publish time, so there is no second copy to be an exact copy OF.
     serve-quals pins that the mirror and its sync script are gone.) */
  const domBack = await makePage('/tau?api=' + API_URL);
  ok(domBack.window.document.getElementById('slug').value === 'tau',
     'direct navigation lands on the auction');
  ok(domBack.window.document.getElementById('status').textContent.includes('three tacos'),
     'revealed bids visible on direct navigation');

  /* --- 4d. typed names CREATE; joining is by URL only (dreev's rule) ----
     Typing a name that already has data refuses with a pointer to the
     URL, so nobody stumbles into a stranger's auction by picking
     "pizza". Following a link always joins. */
  gas.handle({ action: 'add', slug: 'occupied',
    snym: 'stranger', usid: 'usid-occupied-stranger' });
  const domG = await makePage('/?api=' + API_URL);
  type(domG, 'slug', 'occupied');
  commitName(domG);
  await until(() =>  // the refusal banner is the positive signal
    !domG.window.document.getElementById('banner').hidden);
  ok(domG.window.location.pathname === '/',
     'typing an occupied name does not navigate');
  ok(!domG.window.document.getElementById('banner').hidden
     && domG.window.document.getElementById('banner-msg').textContent
          === STR.auctionExistsBanner('/fresh1').replace(/<[^>]+>/g, ''),
     "the refusal says why, in dreev's words");
  ok(!domG.window.document.getElementById('status').classList
       .contains('stale'),
     'the old ledger comes back to life after the refusal');
  // dreev saw (or thought he saw) a SILENT failure once: pin that a
  // repeat attempt after the banner is dismissed banners again
  domG.window.document.getElementById('banner').hidden = true;
  type(domG, 'slug', 'occupied');
  commitName(domG);
  await until(() =>
    !domG.window.document.getElementById('banner').hidden);
  ok(!domG.window.document.getElementById('banner').hidden
     && domG.window.location.pathname === '/',
     'retyping the taken name banners again: refusal is never silent');
  const domG2 = await makePage('/occupied?api=' + API_URL);
  await sleep(20);
  ok(row(domG2.window.document, 'stranger'),
     'the URL always joins: that is what links are for');

  // a path that isn't a slug is nobody's auction: the unnamed idle
  // state, ready for the user to pick (no invented names)
  const domWeird = await makePage('/no/such/path?api=' + API_URL);
  ok(domWeird.window.document.getElementById('slug').value === ''
     && domWeird.window.document.getElementById('roster-input').disabled,
     'a non-slug path lands on the unnamed idle state, not an invented'
     + ' auction');
  ok(domWeird.window.location.search.includes('api='),
     '?api= preserved on the fresh-auction redirect');

  /* --- 7. the commit tint: a gesture visibly TAKES (dreev's ruling:
     submit-button legibility without submit buttons — the field
     tints the instant its write queues and holds until the settle;
     the fade is the confirmation). The negatives matter as much as
     the positives: a gesture that queues NOTHING must never tint,
     or the tint becomes a lie. --------------------------------------- */
  const dPulse = await makePage('/?api=' + API_URL);
  const pdoc = dPulse.window.document;
  // a refused name rode a real probe: its tint clears at the refusal
  type(dPulse, 'slug', 'occupied');
  commitName(dPulse);
  await until(() => !pdoc.getElementById('banner').hidden);
  ok(!pdoc.getElementById('slug').classList.contains('committed'),
     "a refused name's tint clears with its probe: nothing left"
     + ' pending');
  // positive: a fresh name tints while its probe rides, then settles
  mockDelay = 200;
  type(dPulse, 'slug', 'pulse');
  commitName(dPulse);
  ok(pdoc.getElementById('slug').classList.contains('committed'),
     'a committed name tints while its create probe rides');
  await until(() => !pdoc.body.classList.contains('unnamed'));
  await sleep(50);
  mockDelay = 0;
  ok(!pdoc.getElementById('slug').classList.contains('committed'),
     "the probe's settle clears the name's tint: the fade is the"
     + ' confirmation');
  // the + row: an add queues a write and tints; junk does not
  addName(dPulse, 'pip');
  ok(pdoc.getElementById('roster-input').classList.contains('committed'),
     'adding a person tints the + row the instant the write queues');
  await settled(dPulse);
  ok(!pdoc.getElementById('roster-input').classList.contains('committed'),
     "the add's settle clears the + row's tint on its own");
  addName(dPulse, '@#$%');
  ok(!pdoc.getElementById('roster-input').classList.contains('committed')
     && pdoc.getElementById('roster-input').classList.contains('error'),
     'junk in the + row reddens but never pulses: no write queued');
  // the bid editor: an empty submit is a local slip (no tint); a
  // real bid wears its volley's away-tint from submit to settle
  typeBid(dPulse, '');
  submitBid(dPulse);
  ok(!pdoc.querySelector('#tiles .rebid').classList.contains('busy')
     && myEditor(pdoc).classList.contains('error'),
     'an empty bid reddens but never tints: no write queued');
  typeBid(dPulse, '7 tacos');
  submitBid(dPulse);
  ok(pdoc.querySelector('#tiles .rebid').classList.contains('busy'),
     'a bid tints the moment it is away, not when the server answers');
  await settled(dPulse);
  ok(!pdoc.querySelector('#tiles .rebid').classList.contains('busy'),
     "the volley's settle clears the bid's tint");
  // a rename: same-name snap-back is a non-event; a real edit pulses
  renameTo(dPulse, 'pip', 'pip');
  ok(!row(pdoc, 'pip').querySelector('.rename input').classList
       .contains('committed'),
     'a rename to the same name snaps back without a tint');
  renameTo(dPulse, 'pip', 'quinn');
  ok(row(pdoc, 'quinn').querySelector('.rename input').classList
       .contains('committed'),
     'a real rename tints its field');
  await settled(dPulse);
  // the description: an untouched blur commits nothing; SAVE
  // commits, and the card ring says so
  const pedit = pdoc.getElementById('descedit');
  pedit.dispatchEvent(new dPulse.window.Event('blur'));
  ok(!pdoc.getElementById('desc').classList.contains('committed'),
     'an untouched description blur commits nothing and tints nothing');
  pedit.value = 'pulse notes';
  pedit.dispatchEvent(new dPulse.window.Event('input', { bubbles: true }));
  pdoc.getElementById('descgo').click();
  ok(pdoc.getElementById('desc').classList.contains('committed'),
     'SAVE commits the description and tints the card');
  await settled(dPulse);

  /* --- 8. banners STICK (dreev's ruling, 2026-07-19): bad news stays
     until dismissed by its × or retired by a later successful settle —
     no timer may snatch it while you read. --------------------------- */
  const dStick = await makePage('/?api=' + API_URL);
  const sdoc = dStick.window.document;
  type(dStick, 'slug', 'stick');
  commitName(dStick);
  await until(() => dStick.window.location.pathname === '/stick');
  addName(dStick, 'sam');    // mine (the fresh-add latch)
  addName(dStick, 'tara');   // a guest
  await settled(dStick);
  // capture everything the page schedules while the bad news arrives:
  // a self-destruct timer here is the exact bug this section outlaws
  const scheduled = [];
  const pageSetTimeout = dStick.window.setTimeout;
  dStick.window.setTimeout = function (fn, ms) {
    scheduled.push(ms);
    return pageSetTimeout.apply(this, arguments);
  };
  renameTo(dStick, 'tara', 'sam');  // local collision: instant bad news
  dStick.window.setTimeout = pageSetTimeout;
  ok(!sdoc.getElementById('banner').hidden
     && !scheduled.some((ms) => ms >= 1000),
     'bad news arrives with NO self-destruct scheduled: it waits to be'
     + ' read');
  // the × dismisses (short-circuit: the click only fires if the
  // button exists, so a missing × fails the assert, not the run)
  const bx = sdoc.getElementById('banner-x');
  ok(bx !== null && (bx.click(), sdoc.getElementById('banner').hidden),
     'the banner carries its own × and the × dismisses it');
  // a later SUCCESSFUL settle retires stale bad news (the error it
  // answered is over; the durable signal — the red field — remains)
  renameTo(dStick, 'tara', 'sam');  // bad news again
  ok(!sdoc.getElementById('banner').hidden, 'the collision banners again');
  renameTo(dStick, 'tara', 'uma');  // a good op
  await settled(dStick);
  ok(sdoc.getElementById('banner').hidden
     && row(sdoc, 'uma') !== null,
     'a successful settle retires the stale banner');

  /* --- the pinned gavel: a write mustn't stretch the arrival gray ------
     Replicata (dreev 2026-07-30, chrome and firefox adding alice and
     bob simultaneously): load /pinned and add a name the instant the
     page paints, while the arrival GET is still on the wire — on live
     Apps Script every call is seconds, and the other browser's write
     holds the script lock, so the add's settle lands many seconds out.
     Expectata: the moment the server ANSWERS for this page, the
     arrival gray+gavel retires — the wire is alive, and an optimistic
     picture awaiting its settle is exactly as trustworthy as a calm
     page's (where the same add rides signless). The roster completes
     at the write's settle or the next poll, as ever.
     Resultata pre-fix: every response landing beside the in-flight
     write was discarded WHOLESALE — unpinning rode only ingest+render
     — so the gavel hammered from load until the contended add's
     settle: dreev's "spins, stops, spins more" (each hammer cycle
     holds a beat at the strike, so one long pin reads as an endless
     stuttering spinner). */
  mockDelay = 200;   // the arrival GET: on the wire at the keystroke
  const domPin = await makePage('/pinned?api=' + API_URL);
  const pinDoc = domPin.window.document;
  ok(pinDoc.getElementById('status').classList.contains('stale'),
     'born stale: the arrival gray is up when the add is typed');
  mockDelay = 800;   // the contended add: its settle sits far beyond
                     // the arrival answer
  addName(domPin, 'alice');
  await until(() => !pinDoc.getElementById('status').classList
    .contains('stale'));
  ok(writesInFlight === 1,
     'the gavel retired at the arrival ANSWER, with the add still'
     + ' flying — the write settle is no longer what unpins');
  ok(row(pinDoc, 'alice') !== null,
     '...and the optimistic row stood through the discarded snapshot');
  await until(() => writesInFlight === 0);
  await until(() => row(pinDoc, 'alice') !== null
    && !pinDoc.getElementById('status').classList.contains('stale'));
  mockDelay = 0;

  /* --- ...but the reveal's drumroll is NOT an arrival gray -------------
     The reveal owns its stale on purpose ("the most table-wide op
     there is": the big gavel hammers over the grayed ledger while
     the verdict round-trips, and the settle's render lifts it). A
     poll answer landing mid-flight must NOT cut the drumroll short —
     the fence that separates the pinned-gavel fix from a naive
     unpin-on-any-answer. */
  gas.handle({ action: 'add', slug: 'drumroll', snym: 'ada',
    usid: 'usid-drum-ada' });
  gas.handle({ action: 'add', slug: 'drumroll', snym: 'ben',
    usid: 'usid-drum-ben' });
  gas.handle({ action: 'bid', slug: 'drumroll', snym: 'ada',
    usid: 'usid-drum-ada', xbid: 'a farthing' });
  gas.handle({ action: 'bid', slug: 'drumroll', snym: 'ben',
    usid: 'usid-drum-ben', xbid: 'tuppence' });
  const domDrum = await makePage('/drumroll?api=' + API_URL);
  const ddoc = domDrum.window.document;
  await until(() => !ddoc.getElementById('reveal').disabled
    && !ddoc.getElementById('status').classList.contains('stale'));
  mockDelay = 800;   // the verdict's round trip
  ddoc.getElementById('reveal').dispatchEvent(
    new domDrum.window.MouseEvent('click', { bubbles: true }));
  ok(ddoc.getElementById('status').classList.contains('verdict'),
     "the reveal raises its drumroll gray (the verdict's own class,"
     + ' styled as stale is)');
  await sleep(0);    // flush microtasks: the reveal rides the op
                     // chain, and its fetch must CAPTURE the 800
                     // before the knob turns (mockFetch reads the
                     // knob at fetch time, not queue time)
  mockDelay = 50;    // a fast poll answer, landing mid-verdict
  domDrum.window.__intervals.find((i) => i.ms === 5000).fn();
  await sleep(150);  // the poll's answer has landed (and been discarded)
  ok(ddoc.getElementById('status').classList.contains('verdict'),
     "a poll answer mid-verdict does NOT cut the drumroll: the"
     + " verdict's class belongs to its settle alone");
  await until(() => ddoc.getElementById('status').classList
    .contains('revealed'));
  ok(!ddoc.getElementById('status').matches('.stale, .verdict'),
     'the verdict settles, the drumroll ends');
  mockDelay = 0;

  /* --- THE REVEAL BUTTON (dreev's spec, 2026-07-30) --------------------
     The padlock was too subtle a control. The auction's one big
     switch is a full-width REVEAL! button under the ledger: grayed
     until everyone on a 2+ roster has bid, armed when pressable,
     and replaced by the Closed stamp once thrown. The padlock and
     party lamp stay beside BIDS but as a passive drawn lamp — no
     clickability, no tooltips; every tip it wore lives on the
     button now. */
  ok(/<button id="reveal" class="reveal"/.test(INDEX_HTML),
     'index.html carries the REVEAL button');
  ok(/<span id="seal" class="seal"[^>]*aria-hidden="true"/.test(INDEX_HTML),
     'the padlock is a passive aria-hidden span, not a button');
  ok(INDEX_HTML.indexOf('id="reveal"') < INDEX_HTML.indexOf('id="closed"')
     && INDEX_HTML.indexOf('id="reveal"') > INDEX_HTML.indexOf('id="tiles"'),
     'the button sits under the ledger, in the slot the Closed stamp'
     + ' will take');
  {
    const domUn = await makePage('/?api=' + API_URL);
    const udoc = domUn.window.document;
    ok(udoc.getElementById('reveal').textContent === STR.revealCopy,
       "the button wears dreev's copy from stringles, verbatim");
    ok(udoc.getElementById('reveal').disabled
       && udoc.getElementById('reveal').getAttribute('data-tip')
            === STR.needNameTip,
       'unnamed page: the button is gray and wears the resting tip');
    ok(!udoc.getElementById('seal').hasAttribute('data-tip')
       && udoc.getElementById('seal').tagName === 'SPAN',
       'the lamp wears no tooltip and is no tab stop: passive');
    /* the + row's you-star hint (dreev's nitpick, 2026-07-30):
       nobody is you on an unnamed page either, so the hint shows
       from BIRTH — unclaimed is the section's HTML resting state
       (the .desc.viewing precedent), corrected by every render, not
       a class only renders may grant. Pre-fix the hint appeared
       only once naming let renderStatus run: suppressed, where the
       whole section is merely dimmed. */
    ok(udoc.getElementById('status').classList.contains('unclaimed'),
       'the unnamed page is born unclaimed: the you-star hint rests'
       + ' on the + row from the start, dimmed with its section');
  }
  {
    gas.handle({ action: 'add', slug: 'bigswitch', snym: 'ada',
      usid: 'usid-big-ada' });
    gas.handle({ action: 'add', slug: 'bigswitch', snym: 'ben',
      usid: 'usid-big-ben' });
    gas.handle({ action: 'bid', slug: 'bigswitch', snym: 'ada',
      usid: 'usid-big-ada', xbid: 'a farthing' });
    gas.handle({ action: 'bid', slug: 'bigswitch', snym: 'ben',
      usid: 'usid-big-ben', xbid: 'tuppence' });
    const domBig = await makePage('/bigswitch?api=' + API_URL);
    const bdoc = domBig.window.document;
    await until(() => !bdoc.getElementById('reveal').disabled);
    ok(!bdoc.getElementById('reveal').disabled
       && !bdoc.getElementById('reveal').hasAttribute('data-tip'),
       'all bids in: the button arms and SHEDS its tooltip — REVEAL!'
       + ' says everything (dreev killed the redundant tip)');
    ok(!bdoc.getElementById('seal').hasAttribute('data-tip'),
       'the armed state puts no tip back on the lamp');
    bdoc.getElementById('reveal').dispatchEvent(
      new domBig.window.MouseEvent('click', { bubbles: true }));
    await until(() => bdoc.getElementById('status').classList
      .contains('revealed'));
    ok(bdoc.getElementById('closed').textContent.startsWith('Closed '),
       'thrown: the Closed stamp stands in the button\'s slot'
       + ' (the CSS swap rides #status.revealed)');
    ok(!bdoc.getElementById('seal').hasAttribute('data-tip'),
       'revealed: the lamp still keeps its counsel');
  }

  /* --- BLUBVER (dreev's spec, 2026-07-30): the pencil's tooltip is
     the blub's version counter, straight off the CAS token — which
     is now a plain number instead of the old timestamp+hash (an
     integer under the write lock can never collide; the stamp
     needed a bolted-on random tail). 0 = never described; every
     committed SAVE or Overwrite increments. --------------------- */
  {
    const domVer = await makePage('/verstory?api=' + API_URL);
    const vdoc = domVer.window.document;
    ok(vdoc.getElementById('desctoggle').getAttribute('data-tip')
         === STR.descVerTip(0),
       "a virgin page's pencil says version 0, in dreev's words");
    vdoc.getElementById('desctoggle').click();
    type(domVer, 'descedit', 'first words');
    vdoc.getElementById('descgo').click();
    ok(vdoc.getElementById('desctoggle').getAttribute('data-tip')
         === STR.descVerTip(1),
       'SAVE increments the pencil at the click');
    await until(() => gas.handle({ action: 'state', slug: 'verstory' })
      .bver === 1);
    ok(true, '...and the server agrees at the settle');
    vdoc.getElementById('desctoggle').click();
    type(domVer, 'descedit', 'second words');
    /* the version is OPTIMISTIC like every other write (dreev: "what
       happened to optimistic writes?"): the counter's whole beauty is
       that the next version is knowable at SAVE — base+1 — so the
       pencil says it at the click, exactly as defaultValue moves at
       the click, and the settle merely confirms */
    mockDelay = 400;
    vdoc.getElementById('descgo').click();
    ok(vdoc.getElementById('desctoggle').getAttribute('data-tip')
         === STR.descVerTip(2)
       && gas.handle({ action: 'state', slug: 'verstory' })
            .bver === 1,
       'SAVE increments the pencil AT THE CLICK — the server still'
       + ' says 1: the version is optimistic like the words');
    await until(() => gas.handle({ action: 'state', slug: 'verstory' })
      .bver === 2);
    mockDelay = 0;
    await until(() => vdoc.getElementById('desctoggle')
      .getAttribute('data-tip') === STR.descVerTip(2));
    ok(gas.handle({ action: 'state', slug: 'verstory' }).bver === 2,
       'and the settle confirms what the click promised');
  }

  /* --- SUBMIT collapses at the press (dreev 2026-07-30: "could the
     submit button immediately go away") ---------------------------
     Hotness rides the EFFECTIVE committed baseline — the text on the
     wire while a volley flies (placeBid's lastBid), the accepted
     record otherwise. One baseline for the row's geometry and the
     button's liveness where there were two: at the press the field
     matches what's flying, so the row closes and the volley tint is
     the only not-yet-confirmed sign. Typing again reopens it. */
  {
    const domZip = await makePage('/zipbid?api=' + API_URL);
    addName(domZip, 'zed');  // self-claims; the editor arrives
    const zdoc = domZip.window.document;
    await until(() => zdoc.querySelector('.tile.mine .rebid textarea'));
    mockDelay = 400;
    const zed = zdoc.querySelector('.tile.mine .rebid textarea');
    typeBid(domZip, 'a shiny farthing');
    zed.dispatchEvent(  // typeBid sets value only; hotness rides the
      new domZip.window.Event('input', { bubbles: true }));  // keystroke
    ok(zdoc.querySelector('.tile.mine .rebid').classList.contains('hot'),
       'typed words open the row: SUBMIT stands');
    submitBid(domZip);
    ok(!zdoc.querySelector('.tile.mine .rebid').classList.contains('hot')
       && zdoc.querySelector('.tile.mine .rebid').classList
            .contains('busy'),
       'the press CLOSES the row at once — the button is gone, the'
       + ' away-tint carries not-yet-confirmed — while the bid still'
       + ' flies');
    typeBid(domZip, 'a shiny farthing plus tax');
    zed.dispatchEvent(
      new domZip.window.Event('input', { bubbles: true }));
    ok(zdoc.querySelector('.tile.mine .rebid').classList.contains('hot'),
       'newer words reopen the row: down-to-the-wire revision lives');
    submitBid(domZip);
    await until(() => writesInFlight === 0);
    mockDelay = 0;
    await settled(domZip);
    ok(zdoc.querySelector('.tile.mine .rebid textarea').defaultValue
         === 'a shiny farthing plus tax'
       && !zdoc.querySelector('.tile.mine .rebid').classList
            .contains('hot'),
       'the volley settles onto the last word, row closed');
  }

  /* --- the LOCAL war verdict (dreev 2026-07-30: "it takes like a
     full second for the edit-war popup") --------------------------
     When a poll has already delivered a foreign version, the
     conflict is knowable without the wire: SAVE refuses locally in
     the server's exact words (the limits-objection doctrine) and the
     war paints theirs from the state in hand — no round trip, no
     loading gavel. The server's CAS stays the backstop for sub-poll
     races. */
  {
    gas.handle({ action: 'describe', slug: 'warlocal', base: 0,
      blub: 'first truth' });
    const domWL = await makePage('/warlocal?api=' + API_URL);
    const wdoc = domWL.window.document;
    await until(() => wdoc.getElementById('descedit').dataset.base === '1');
    wdoc.getElementById('desctoggle').click();
    type(domWL, 'descedit', 'my rival words');
    gas.handle({ action: 'describe', slug: 'warlocal', base: 1,
      blub: 'their newer truth' });  // the foreign save...
    domWL.window.__intervals.find((i) => i.ms === 5000).fn();  // ...a
    await until(() =>  // poll delivers it (the dirty editor's base
      domWL.window.__logs.some((l) =>  // rightly stays put)
        String(l).startsWith('✎')));
    mockDelay = 400;  // any wire trip would be visible now
    wdoc.getElementById('descgo').click();
    ok(wdoc.getElementById('war-dlg').open
       && wdoc.querySelector('#war-diff .diff-row') !== null
       && writesInFlight === 0
       && wdoc.getElementById('war-title').textContent
            === STR.warTitle(1),
       'a knowable conflict wars AT THE CLICK: dialog up, diff drawn'
       + ' from the state in hand, NOTHING on the wire');
    mockDelay = 0;
    wdoc.querySelector('#war-dlg .war-btns #war-keep').click();
    await until(() => !wdoc.getElementById('war-dlg').open);
    ok(wdoc.getElementById('descedit').value === 'their newer truth'
       && wdoc.getElementById('descedit').dataset.base === '2'
       && gas.handle({ action: 'state', slug: 'warlocal' })
            .bver === 2,
       'Keep theirs adopts the record, base and all — and the local'
       + ' verdict truly sent NOTHING: the server never moved');
  }

  /* ==== THE SKEW-WINDOW WEDGE (adversarial review, 2026-08-10) ====
     Replicata: the lane-4 deploy window — new page, old server whose
     states carry no arcs. A write SETTLES by ingesting its response;
     assertState throws; pre-fix the shared opChain became a rejected
     promise, so every later write was silently dropped and
     writesPending stayed pinned above zero — the tab wedged forever,
     even after the deploy landed. Expectata: the crash banners
     LOUDLY (the assert text carries its own marching orders), later
     writes still fly, and the page HEALS the moment the server
     catches up. */
  {
    gas.handle({ action: 'add', slug: 'skewed', snym: 'ann',
      usid: 'usid-skewed-ann' });
    const domS = await makePage('/skewed?api=' + API_URL);
    const docS = domS.window.document;
    await until(() => row(docS, 'ann') !== null);
    stripArcs = true;
    claimRow(domS, 'ann');
    typeBid(domS, 'skewed bid one');
    submitBid(domS);
    await until(() => !docS.getElementById('banner').hidden
      && docS.getElementById('banner-msg').textContent
           .indexOf('bad state shape') !== -1);
    ok(true, "a write settling against the skewed server banners"
       + ' the shape assert loudly — never a silent console-only'
       + ' rejection');
    const wires = apiCalls.filter((c) => c.slug === 'skewed'
      && c.action === 'bid').length;
    typeBid(domS, 'skewed bid two');
    submitBid(domS);
    await until(() => apiCalls.filter((c) => c.slug === 'skewed'
      && c.action === 'bid').length === wires + 1 && drained());
    ok(true, 'the NEXT write still reaches the wire: one crashed'
       + ' settle must never poison the chain for later ops');
    stripArcs = false;
    domS.window.__intervals.find((i) => i.ms === 5000).fn();
    await until(() => row(docS, 'ann').classList.contains('has-bid')
      && !docS.getElementById('status').classList.contains('stale'));
    ok(true, 'the deploy lands (arcs return) and the page HEALS in'
       + ' place: adoption was never wedged behind stuck'
       + ' bookkeeping');
  }

  /* ============ THE ARCHIVE control (dreev 2026-08-09) ============
     After the Closed stamp, an Archive control: one click renames
     the closed record to its numbered archive slug, and the response
     snapshot — the reborn fresh auction, its blub riding along
     unchanged — repaints the page in place. On an already-archived page the
     control is GRAYED, never gone (anti-magic); its showing only
     with the Closed stamp rides the stamp's own CSS convention
     (layout truth, patrolled by the story suite). */
  {
    gas.handle({ action: 'bid', slug: 'evrgrn', snym: 'ann',
      usid: 'usid-evrgrn-ann', xbid: 'a shilling' });
    gas.handle({ action: 'bid', slug: 'evrgrn', snym: 'ben',
      usid: 'usid-evrgrn-ben', xbid: 'a crown' });
    gas.handle({ action: 'describe', slug: 'evrgrn', base: 0,
      blub: 'round one words' });
    gas.handle({ action: 'reveal', slug: 'evrgrn' });
    const arcSlug = 'evrgrn-archive1';
    const dom = await makePage('/evrgrn?api=' + API_URL);
    const doc = dom.window.document;
    await until(() =>
      doc.getElementById('closed').textContent !== '');
    const btn = doc.getElementById('archive');
    ok(btn !== null && btn.textContent === STR.archiveCopy
       && btn.disabled === false && btn.tagName === 'BUTTON',
       "the Archive control stands by the Closed stamp, in dreev's"
       + ' copy, live on an ordinary closed auction (and a button:'
       + ' a tab stop, like every control)');
    ok(doc.getElementById('evergreen').childNodes.length === 0,
       'an archive-less page carries no chain links: the slot is'
       + ' exactly as visible as its data');
    ok(doc.querySelector('#desc > .gavel.mini') !== null
       && doc.querySelector('#desc > .gavel.mini')
            .getAttribute('aria-hidden') === 'true',
       'the desc card carries its pending gavel (option A: the'
       + ' pane is an untrusted picture while a save is aloft);'
       + ' visibility is CSS, patrolled in real Chrome');
    // README Next item 1: titled markdown links render whole (the
    // URL arm used to choke on the space before the title) —
    // pinned end to end through the real blub pipeline (app.js is
    // strict-mode: its functions never reach window, so the DOM is
    // the only honest probe)
    gas.handle({ action: 'describe', slug: 'titled', base: 0,
      blub: '[anchor text](https://example.com "hover text")\n'
        + '[x](https://e.com "a<b>b")' });
    const domT = await makePage('/titled?api=' + API_URL);
    await until(() => domT.window.document
      .querySelector('#descview a') !== null);
    {
      const a = domT.window.document.querySelector('#descview a');
      ok(a.getAttribute('href') === 'https://example.com'
         && a.getAttribute('title') === 'hover text'
         && a.textContent === 'anchor text',
         'a titled markdown link renders: href, title, text');
      ok(domT.window.document.querySelector('#descview b') === null,
         'no tag smuggles through the hover text (escape-first'
         + ' posture holds)');
    }
    // README Next: the eat-the-richtext dialect (Turndown's
    // emissions): _underscores_ italicize, __doubles__ embolden —
    // but never intraword (snake_case survives), and never inside
    // a URL
    gas.handle({ action: 'describe', slug: 'dialect', base: 0,
      blub: '_wispy_ and __mighty__ and snake_case_word and'
        + ' [plain](https://e.com/a_b_c)' });
    const domD = await makePage('/dialect?api=' + API_URL);
    await until(() => domD.window.document
      .querySelector('#descview em') !== null);
    {
      const v = domD.window.document.getElementById('descview');
      ok(v.querySelector('em') !== null
         && v.querySelector('em').textContent === 'wispy'
         && v.querySelector('strong') !== null
         && v.querySelector('strong').textContent === 'mighty',
         '_underscores_ italicize and __doubles__ embolden (the'
         + ' eat-the-richtext dialect)');
      ok(v.textContent.indexOf('snake_case_word') !== -1,
         'intraword underscores stay literal: snake_case survives');
      ok(v.querySelector('a').getAttribute('href')
           === 'https://e.com/a_b_c',
         'underscores inside a URL survive whole (links are'
         + ' stashed before the emphasis arms run)');
    }
    mockDelay = 150;  // the archive takes a beat: the drumroll shows
    btn.click();
    btn.click();  // the double press: the guard must swallow it
    ok(doc.getElementById('status').classList.contains('verdict'),
       "the archive wears the reveal's drumroll: gavel over the"
       + ' grayed ledger until the verdict settles (README Next'
       + ' item 3)');
    ok(btn.disabled === true,
       "the pressed Archive control disables at once (namego's"
       + ' double-submit precedent — archive is not idempotent)');
    await until(() => apiCalls.some((c) => c.action === 'archive')
      && drained());
    await until(() =>
      doc.getElementById('closed').textContent === '');
    ok(apiCalls.filter((c) => c.action === 'archive').length === 1
       && doc.getElementById('banner').hidden,
       'one press, one wire archive, no refusal banner: the double'
       + ' click died at the disabled button');
    mockDelay = 0;
    ok(!doc.getElementById('status').matches('.stale, .verdict'),
       "the drumroll lifted with the settle: the reborn page is"
       + ' trusted truth');
    ok(tiles(doc).length === 0
       && !doc.getElementById('status').classList
            .contains('revealed'),
       'one click and the page IS the reborn auction: empty roster,'
       + ' open for the next round, no reload needed');
    ok(doc.getElementById('descview').textContent
         .indexOf('round one words') !== -1
       && doc.querySelector('#descview a') === null,
       'the BLUB RIDES the rebirth: the standing description'
       + ' persists at the evergreen URL, no pointer, no overwrite'
       + " (dreev's kill-the-pointer ruling)");
    ok(doc.getElementById('slug').value === 'evrgrn',
       'the URL and name never moved: the slug is evergreen');
    /* Replicata (item T, the 2026-12-01 designer round, dreev-approved):
       archive a closed auction, the page reborn in place. Expectata:
       the page's nameplate still reads the evergreen slug — the
       rebirth changes the round, never the name. Resultata pre-fix:
       no nameplate existed. */
    ok(doc.getElementById('nameplate')?.textContent === 'evrgrn',
       'and the nameplate never moved either: the reborn page still'
       + ' names itself by its evergreen slug');
    await until(() =>
      doc.querySelectorAll('#evergreen .arc').length === 3);
    {
      const deck = [...doc.querySelectorAll('#evergreen .arc')];
      ok(deck[0].textContent === '\u2039'
         && !deck[0].disabled
         && deck[0].dataset.to === 'evrgrn-archive1'
         && deck[1].disabled && deck[2].disabled,
         'the reborn LIVE page wears the transport deck: \u2039 to'
         + ' the newest archive, \u203a and \u00bb grayed (the'
         + ' timeline ends here) — shown even while open');
    }

    // the reborn page is LIVE again: the hidden-tab title peek
    // resumes (seenRevealed follows adopted truth, no longer a
    // one-way latch — the rebirth un-reveals in place)
    gas.handle({ action: 'add', slug: 'evrgrn', snym: 'cyn',
      usid: 'usid-evrgrn2-cyn' });
    setVisibility(dom, 'hidden');
    dom.window.__intervals.find((i) => i.ms === 60000).fn();
    await until(() => dom.window.document.title
      === STR.tabTitle(STR.waitingGlyph, 'evrgrn'));
    ok(dom.window.document.title
         === STR.tabTitle(STR.waitingGlyph, 'evrgrn'),
       'the hidden-tab title peek RESUMES for the reborn round:'
       + ' the reveal latch died with the rebirth');
    setVisibility(dom, 'visible');

    // the archived page: the whole record at its new name
    const dom2 = await makePage('/' + arcSlug + '?api=' + API_URL);
    const doc2 = dom2.window.document;
    await until(() =>
      doc2.getElementById('closed').textContent !== '');
    ok(doc2.getElementById('slug').value === arcSlug,
       'the archive URL loads: the client grammar speaks dashes'
       + ' and the suffix');
    ok(doc2.querySelector('.tile[data-snym="ann"]') !== null
       && doc2.getElementById('status').classList
            .contains('revealed'),
       'the archived record reads whole at its new address');
    const btn2 = doc2.getElementById('archive');
    ok(btn2.disabled === true
       && btn2.getAttribute('data-tip') === STR.archivedTip,
       'an archive page wears its Archive control GRAYED, the tip'
       + ' explaining the gray (grayed, never suppressed)');
    // THE INCARNATION DECK: wordless transport, derived from
    // (arcs, own N)
    await until(() =>
      doc2.querySelectorAll('#evergreen .arc').length === 3);
    const deck1 = [...doc2.querySelectorAll('#evergreen .arc')];
    ok(deck1[0].disabled
       && !deck1[1].disabled && deck1[1].dataset.to === 'evrgrn'
       && !deck1[2].disabled && deck1[2].dataset.to === 'evrgrn',
       'the FIRST archive: \u2039 grayed (nothing older), \u203a'
       + ' and \u00bb both lead to the live page');

    // a SHOUTED archive URL still lands: the matcher lowercases
    // the whole path first (derived from ARCHIVE_RE, so the weld
    // covers it by construction — no third spelling to drift)
    const dom5 = await makePage('/' + arcSlug.toUpperCase()
      + '?api=' + API_URL);
    await until(() =>
      dom5.window.document.getElementById('closed').textContent
        !== '');
    ok(dom5.window.document.getElementById('slug').value === arcSlug,
       'an uppercased archive URL loads the archive, lowercased —'
       + ' case tolerance is total, base and suffix alike');
    /* Replicata (item T): open an archive by its URL, and again by the
       URL shouted. Expectata: the nameplate reads the archive's whole
       lowercased slug, suffix and all — the same name the field
       holds. Resultata pre-fix: no nameplate existed. */
    ok([doc2, dom5.window.document].every((d) =>
         d.getElementById('nameplate')?.textContent === arcSlug),
       'an archive page nameplates itself by its whole archive slug,'
       + ' lowercased, suffix and all, by URL and by shouted URL');

    // the grammar, client-side
    const dom3 = await makePage('/dash-ok');
    ok(dom3.window.document.getElementById('slug').value
         === 'dash-ok',
       'a dashed URL is an auction now (the old matcher refused'
       + ' it as no-slug)');
    const dom4 = await makePage('/');
    type(dom4, 'slug', 'wk-42!x');
    ok(dom4.window.document.getElementById('slug').value
         === 'wk-42x',
       'the name field accepts dashes, still stripping the rest');

    // the reserved-name gate: -archiveN fits in 20 chars, so the
    // shape is TYPEABLE now — the name field objects (ring live,
    // words at commit, in the server refusal's own copy) and the
    // server's archiveSquat refusal backstops hand-rolled requests
    type(dom4, 'slug', 'foo-archive1');
    const slugField = dom4.window.document.getElementById('slug');
    ok(slugField.classList.contains('error'),
       'an archive-shaped typed name reddens live');
    commitName(dom4);
    ok(dom4.window.location.pathname === '/'
       && !dom4.window.document.getElementById('banner').hidden
       && dom4.window.document.getElementById('banner-msg')
            .textContent === STR.refusalCopy.archiveSquat({})
       && !slugField.disabled,
       'committing it refuses pre-wire in the squat copy: no'
       + ' navigation, field kept for fixing');
    // gate ORDER: an overlong archive-shaped name is a SQUAT, not
    // a too-long name (the server's length rule judges the base,
    // which here is a legal 14 chars) — client words = server words
    type(dom4, 'slug', 'housematestuff-archive1');
    commitName(dom4);
    ok(dom4.window.document.getElementById('banner-msg')
         .textContent === STR.refusalCopy.archiveSquat({}),
       'an overlong archive-shaped name gets the squat words, never'
       + ' the too-long words the server would not say');

    // the empty-base path: /-archive1 is a slug the server refuses
    // (cleanSlug strips the suffix and finds no base), so the
    // matcher must adopt nothing — an unnamed page, never a dead one
    const dom6 = await makePage('/-archive1?api=' + API_URL);
    ok(dom6.window.document.getElementById('slug').value === ''
       && dom6.window.document.body.classList.contains('unnamed'),
       'a bare-suffix path adopts NO slug: the matcher mirrors the'
       + " server's verdict, arm for arm");

    // round two: an archive with a predecessor links home FIRST,
    // then its previous incarnation (dreev's order)
    gas.handle({ action: 'bid', slug: 'evrgrn', snym: 'cyn',
      usid: 'usid-evrgrn2-cyn', xbid: 'r2a' });
    gas.handle({ action: 'bid', slug: 'evrgrn', snym: 'dov',
      usid: 'usid-evrgrn2-dov', xbid: 'r2b' });
    gas.handle({ action: 'reveal', slug: 'evrgrn' });
    gas.handle({ action: 'archive', slug: 'evrgrn' });
    const dom7 = await makePage('/evrgrn-archive2?api=' + API_URL);
    const doc7 = dom7.window.document;
    await until(() =>
      doc7.querySelectorAll('#evergreen .arc').length === 3);
    const deck2 = [...doc7.querySelectorAll('#evergreen .arc')];
    ok(deck2[0].dataset.to === 'evrgrn-archive1'
       && !deck2[0].disabled
       && deck2[1].dataset.to === 'evrgrn' && !deck2[1].disabled
       && deck2[2].dataset.to === 'evrgrn' && !deck2[2].disabled,
       'a middle-of-timeline archive: \u2039 older, \u203a newer'
       + ' (the live page — nothing above 2), \u00bb home');

    // a hand-made hole in the family: the previous-incarnation
    // link SKIPS to the greatest existing lower number (the
    // uniform max-below rule, generalizing N-1-if-exists)
    gas.__ss.sheets['auctions'].data.push(
      ['ghost-archive1', '2026-01-01T00:00:00.000Z', '', '', '0',
       '']);
    gas.__ss.sheets['auctions'].data.push(
      ['ghost-archive3', '2026-01-01T00:00:00.000Z', '', '', '0',
       '']);
    const dom8 = await makePage('/ghost-archive3?api=' + API_URL);
    const doc8 = dom8.window.document;
    await until(() =>
      doc8.querySelectorAll('#evergreen .arc').length === 3);
    ok([...doc8.querySelectorAll('#evergreen .arc')]
         .map((b) => b.dataset.to).join('|')
         === 'ghost-archive1|ghost|ghost',
       '\u2039 SKIPS a hand-made gap to the greatest existing'
       + ' lower number; \u203a and \u00bb ride to the live page');

    /* ===== THE RECORD'S STAR (dreev's bug report, 2026-08-10) =====
       Replicata (distilled from dreev's two-round chrome session,
       bond-era edit 2026-08-14: the rival-claim leg of the original
       rot is unmintable now, but the ARCHIVE leg remains): this
       browser bids as a seat; the closed auction is archived; the
       browser arrives at the archive URL with no ledger entry for
       the archive slug — the rename orphaned the old key and the
       reborn round recycled it. Expectata: the is-you star marks
       who this browser BID AS. Resultata (pre-fix): no star on any
       row — is-you rode the orphaned slug-keyed ledger. Post-reveal
       is-you is FORENSIC: the seat whose standing bid this browser
       placed (bidders[].dvid, SVER 2). */
    {
      const DV = 'dvid-record-chrome';
      gas.handle({ action: 'bid', slug: 'recstar', snym: 'ann',
        usid: 'usid-recstar-ann', xbid: 'mine truly', dvid: DV });
      gas.handle({ action: 'bid', slug: 'recstar', snym: 'ben',
        usid: 'usid-recstar-ben', xbid: 'foreign',
        dvid: 'dvid-record-rival' });
      gas.handle({ action: 'reveal', slug: 'recstar' });
      gas.handle({ action: 'archive', slug: 'recstar' });
      const domR = await makePage('/recstar-archive1?api=' + API_URL,
        (w) => {
          w.localStorage.setItem('tauction-dvid', DV);
          // the ledger as dreev's session left it: the base slug's
          // entry re-minted by round two, nothing for the archive
          w.localStorage.setItem('tauction-usids',
            '{"recstar":"usid-recstar-elsewhere"}');
        });
      const docR = domR.window.document;
      await until(() => docR.getElementById('status')
        .classList.contains('revealed'));
      ok(row(docR, 'ann').querySelector('.tu')
           .classList.contains('selected')
         && !row(docR, 'ben').querySelector('.tu')
           .classList.contains('selected'),
         "the archived star is FORENSIC: ann's standing bid came"
         + ' from this browser, so her row wears the is-you star —'
         + ' the orphaned ledger notwithstanding');
      // the converse: a remembered seat in this browser's ledger
      // stars nothing when the record says another device placed
      // the standing bid
      gas.handle({ action: 'bid', slug: 'recstale', snym: 'cyn',
        usid: 'usid-recstale-cyn', xbid: 'not yours',
        dvid: 'dvid-record-rival' });
      gas.handle({ action: 'bid', slug: 'recstale', snym: 'dov',
        usid: 'usid-recstale-dov', xbid: 'also not',
        dvid: 'dvid-record-other' });
      gas.handle({ action: 'reveal', slug: 'recstale' });
      const domS = await makePage('/recstale?api=' + API_URL, (w) => {
        w.localStorage.setItem('tauction-dvid', DV);
        w.localStorage.setItem('tauction-usids',
          '{"recstale":"usid-recstale-cyn"}');
      });
      const docS = domS.window.document;
      await until(() => docS.getElementById('status')
        .classList.contains('revealed'));
      ok(docS.querySelector('#tiles .tu.selected') === null,
         'a remembered seat whose standing bid another device'
         + ' placed wears NO star post-reveal: the record outranks'
         + ' the ledger');
    }

    /* ===== THE DRAFT RIDES THE SWITCH (dreev's amendment to the
       star-bug report, 2026-08-10): typing a bid, then claiming a
       DIFFERENT seat, carries the unsubmitted draft to the new
       row — the draft slot is per-auction, not per-seat, and only
       your row wears an editor. Pinned here as chosen, then walked
       on into the archive to pin the star it ends at. */
    {
      const domJ = await makePage('/draftjump?api=' + API_URL, (w) => {
        w.localStorage.setItem('tauction-dvid', 'dvid-draftjump');
      });
      const docJ = domJ.window.document;
      await until(() => docJ.getElementById('roster-input') !== null);
      addName(domJ, 'ann');
      await until(() => row(docJ, 'ann') !== null
        && row(docJ, 'ann').classList.contains('mine'));
      addName(domJ, 'ben');
      await until(() => row(docJ, 'ben') !== null && drained(domJ));
      typeBid(domJ, 'a half-typed thought');
      docJ.querySelector('#tiles .rebid textarea').dispatchEvent(
        new domJ.window.Event('input', { bubbles: true }));
      claimRow(domJ, 'ben');
      await until(() => row(docJ, 'ben').classList.contains('mine')
        && drained(domJ));
      ok(row(docJ, 'ben').querySelector('.rebid textarea') !== null
         && row(docJ, 'ben').querySelector('.rebid textarea').value
           === 'a half-typed thought'
         && row(docJ, 'ann').querySelector('.rebid') === null,
         'an unsubmitted draft RIDES a seat switch: the new row'
         + " wears the editor with the old row's typing, the old"
         + ' row sheds its editor');
      // ...and on through dreev's full gesture: submit as the
      // switched seat, close, archive — the archived star marks the
      // seat actually BID AS, arrived at via the draft-jump path
      submitBid(domJ);
      await settled(domJ);
      gas.handle({ action: 'bid', slug: 'draftjump', snym: 'ann',
        usid: usidOf(gas.handle({ action: 'state', slug: 'draftjump' }),
          'ann'), xbid: 'foreign close', dvid: 'dvid-elsewhere' });
      gas.handle({ action: 'reveal', slug: 'draftjump' });
      gas.handle({ action: 'archive', slug: 'draftjump' });
      const domK = await makePage('/draftjump-archive1?api=' + API_URL,
        (w) => {
          // same browser, but the archive slug has no ledger entry
          // (the rename gap) — the star must not need one
          w.localStorage.setItem('tauction-dvid', 'dvid-draftjump');
        });
      const docK = domK.window.document;
      await until(() => docK.getElementById('status')
        .classList.contains('revealed'));
      ok(row(docK, 'ben').querySelector('.tu')
           .classList.contains('selected')
         && !row(docK, 'ann').querySelector('.tu')
           .classList.contains('selected'),
         'the archived star lands on the seat bid-as via the'
         + ' draft-jump path: ben, not the first-latched ann');
    }

    // the two runtimes speak ONE archive grammar, welded at source
    const reOf = (src) => (src.match(
      /ARCHIVE_RE = (\/[^\n;]+\/)/) || [])[1];
    ok(reOf(APP_JS) !== undefined && reOf(APP_JS) === reOf(CODE_GS),
       'ARCHIVE_RE is byte-identical in app.js and Code.gs: '
       + reOf(APP_JS) + ' vs ' + reOf(CODE_GS));

    // THE GENERATION WELD (dreev's version handshake, 2026-08-10):
    // the page's requirement and the server's statement move
    // together, one commit — the deployed pair diverges only in
    // the push-to-deploy window, which is the design
    const sverOf = (src, name) =>
      Number((src.match(new RegExp(name + ' = (\\d+);')) || [])[1]);
    ok(Number.isInteger(sverOf(CODE_GS, 'SVER'))
       && sverOf(CODE_GS, 'SVER') === sverOf(APP_JS, 'SVERMIN'),
       'SVER (Code.gs) and SVERMIN (app.js) are welded equal: '
       + sverOf(CODE_GS, 'SVER') + ' vs '
       + sverOf(APP_JS, 'SVERMIN'));
    // ...and THE LEDGER: the action surface is fingerprinted per
    // generation — growing it without a bump fails HERE by name,
    // so a forgotten bump can't ship for a new action
    const SVER_LEDGER = {
      1: 'add,archive,bid,claim,describe,editing,release,remove,'
        + 'rename,reveal,state',
      // 2 grew the STATE PAYLOAD (bidders[].dvid, the forensic
      // column the record's star rides), not the action surface
      2: 'add,archive,bid,claim,describe,editing,release,remove,'
        + 'rename,reveal,state',
      // 3 grew the payload again (akas beside every anym — the
      // state's map and editors[], and the two refusals that name
      // who beat you), same action surface
      3: 'add,archive,bid,claim,describe,editing,release,remove,'
        + 'rename,reveal,state',
    };
    const surface = [...CODE_GS.matchAll(/case '(\w+)':/g)]
      .map((m) => m[1]).sort().join(',');
    ok(SVER_LEDGER[sverOf(CODE_GS, 'SVER')] === surface,
       'the action surface matches generation '
       + sverOf(CODE_GS, 'SVER') + "'s ledger entry — a new action"
       + ' means: bump SVER (Code.gs) + SVERMIN (app.js) and add'
       + ' the ledger line here; got: ' + surface);

    // the skew window, end to end: an old server (no sver) is
    // refused AT LOAD with marching orders, not at button-press
    stripSver = true;
    const domV = await makePage('/skewv?api=' + API_URL);
    await until(() =>
      !domV.window.document.getElementById('banner').hidden);
    ok(domV.window.document.getElementById('banner-msg').textContent
         .indexOf('npm run deploy') !== -1
       && domV.window.document.getElementById('status')
            .classList.contains('stale'),
       'a pre-handshake server is refused at LOAD: the banner'
       + ' carries the marching orders and the picture stays'
       + ' untrusted');
    /* ...carrying the EVIDENCE, not just the verdict.
       Replicata (dreev, live, 2026-08-11): these marching orders
       appeared on a deployment whose Code.gs was current and at
       sver 2 — because every sver-less payload reads as an old
       generation, whatever it really was. Expectata: the refusal
       shows what actually arrived, so the reader can tell an old
       server from a reply that was never a state at all. Resultata
       pre-fix: "generation undefined", evidence discarded, and an
       operator sent to redeploy code that was already deployed. */
    ok(/got: \{.*"slug"/.test(domV.window.document
         .getElementById('banner-msg').textContent),
       'the handshake refusal quotes the payload it rejected: the'
       + ' next sighting names its own cause');
    stripSver = false;

    // ...and editors joined arcs' convention (the audit's find,
    // 2026-08-10): a snapshot without the field refuses at the
    // shape assert — never a silently empty desk
    stripEditors = true;
    const domE = await makePage('/skewe?api=' + API_URL);
    await until(() =>
      !domE.window.document.getElementById('banner').hidden);
    ok(domE.window.document.getElementById('banner-msg').textContent
         .indexOf('bad state shape') !== -1,
       'an editors-less snapshot refuses loudly at the seam');
    stripEditors = false;
    stripAkas = true;
    const domA = await makePage('/skewa?api=' + API_URL);
    await until(() =>
      !domA.window.document.getElementById('banner').hidden);
    ok(domA.window.document.getElementById('banner-msg').textContent
         .indexOf('bad state shape') !== -1,
       'an akas-less snapshot refuses loudly at the seam');
    stripAkas = false;
  }

  console.log('frontend-quals: all ' + passed + ' assertions passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
