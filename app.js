'use strict';

/* --------------------------------- config --------------------------------- */

// "slug" = auction name, also its URL slug
// "snym" = bidder's username, shown with an @ in the UI

// Paste your Apps Script web-app URL here (Deploy -> Web app -> the /exec URL):
const API = 'https://script.google.com/macros/s/AKfycbyJgizZYhYuIj5ASpcV-0Y2MiCCjgGTyi7zEV29wVCf1BNf73b5VLQlrzU2FBGgpCXKLw/exec';

// For testing before editing this file: tauction.dreev.es/?api=https://...
const api = new URLSearchParams(location.search).get('api') || API;
const configured = /^https:\/\//.test(api);

const POLL_MS = 5000;

// SVERMIN (dreev-ratified 2026-08-10): the newest server
// generation this page DEPENDS on. assertState refuses an older
// server's state loudly at load, naming the fix — so the
// push-before-deploy skew window banners marching orders instead
// of leaving dead buttons. Equal to Code.gs's SVER in-repo (a
// qual welds them); the deployed pair diverges only inside that
// window, which is the point.
const SVERMIN = 3;  // 2: bidders[].dvid, the forensic column;
                    // 3: akas beside every anym (Code.gs akasOf)

// A hidden tab's entire traffic: one title-only peek a minute — an
// explicit coarse cadence (dreev's ruling), never
// outsourced to browser throttling heuristics — and none at all once
// the reveal is seen (peekTitle's latch)
const PEEK_MS = 60000;

// Decoy text that we blur out for bids that are still sealed. Obviously can't
// just blur out the actual bid since we'd leak information about it that way.
const MASK = 'noli spectare'; // Latin for "don't peek", I think

/* ------------------------------ helpers ------------------------------- */

const $ = (id) => document.getElementById(id);

function assert(cond, msg) { if (!cond) throw new Error('assert: ' + msg); }

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// THE ARCHIVE GRAMMAR (dreev-ratified 2026-08-09; format = plain
// -archiveN, his later ruling — the Closed stamp already shows the
// date). This ONE regex serves the URL matcher's suffix arm, the
// grayed Archive control, and the typed-name gate (an -archiveN
// name fits the 20-char field, so the name box must object); a
// qual welds it byte-identical to Code.gs's copy.
const ARCHIVE_RE = /-archive\d+$/;

// The sanitizers rewrite CHARSET only (the live-constraint pattern:
// an illegal character just never lands). Length is never their
// business: every limit is an objection, never a chop.
const sanAname = (s) => s.toLowerCase().replace(/[^a-z0-9-]/g, '');
const sanSnym = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
                         .replace(/^[0-9]+/, '');

// The length objections, everywhere they're judged (the live ring,
// the render resync, the commit refusal): pure functions of the
// draft. The server refuses at the same numbers — no keystroke is
// ever eaten client-side (dreev); a limit OBJECTS, never chops.
// 160 for bids, 20 for both name kinds, 2000 for the blub.
const overlong = (s) => s.trim().length > 160;
const overlongName = (s) => s.length > 20;
const overlongBlub = (s) => s.length > 2000;

// THE SPRAWL (dreev's go, 2026-09-04): a bid this long takes its own
// full-width line under your name on phones instead of wrapping in
// the narrow bid column (an iPhone's 159-char bid ran to 14 lines,
// under the keyboard stack). "Sprawl" names that layout state — a
// bid past this threshold — and the stylesheet's phone branch stacks
// the row whose editor wears it. Twenty is the dial (dreev's); a
// character count, not a fit test, and pure like the objections
// above. Only the editor sprawls, and only past the threshold.
const sprawls = (s) => s.length > 20;

// A umap is a prototype-less dictionary keyed by snym
const umap = (src = {}) => Object.assign(Object.create(null), src);

// A umap parsed out of localStorage (absent key = empty map)
const jmap = (key) => umap(JSON.parse(localStorage.getItem(key) || '{}'));

// Google's relay bounces sometimes: the /exec 302 lands on
// script.googleusercontent.com, which intermittently serves an HTML
// "Page Not Found" instead of the script's JSON (dreev, live,
// 2026-08-11; reproduced as 302 -> 404 text/html). A blind r.json()
// then reports the PARSER's confusion — "Unexpected token '<'" —
// which names neither the status nor the layer that failed, and reads
// like Code.gs emitting garbage when the script never ran at all. So
// a response is JUDGED before it is parsed, in fetchPulse's idiom:
// assert the shape, quote what came instead. The throw lands in the
// very catch a dead wire's already does, so no user-facing behavior
// moves — a bounced poll is still weather, a bounced write still
// news; only the words on the console change.
async function jsonOrDie(r, action) {
  const kind = r.headers.get('content-type') || '(no content type)';
  const body = await r.text();
  assert(r.ok && kind.includes('json'),
         action + ' HTTP ' + r.status + ' ' + kind.split(';')[0] + ': '
         + JSON.stringify(body.slice(0, 80)));
  return JSON.parse(body);
}

async function apiGet(params) {
  const r = await fetch(api + '?' + new URLSearchParams(params));
  return jsonOrDie(r, params.action);
}

// Body as a plain string => "simple" CORS request, no preflight (Apps Script
// web apps can't answer preflights)
async function apiPost(body) {
  // the chronicle's outbound half: every write announces itself as
  // '(actor) → deed' the moment it flies (the settled truth narrates
  // at ingest; every error warns ✗ inside banner() itself)
  const s = seats.find((z) => z.usid === myUsid());
  console.log('(' + (s === undefined ? 'nobody' : '@' + s.snym)
    + ') → ' + body.action + (body.snym ? ' @' + body.snym : '')
    + (body.to ? ' → @' + body.to : ''));
  const r = await fetch(api, { method: 'POST', body: JSON.stringify(body) });
  return jsonOrDie(r, body.action);
}

// The server refuses in CODES ({ code, ...args }; stringles'
// refusalCopy renders the words — the completeness qual pins the two
// vocabularies equal). Anything else — the assert-family diagnostics,
// transport strings — is already finished text and shows verbatim.
function refusalText(err) {
  if (!err.code) return String(err);
  assert(refusalCopy[err.code], 'no copy for refusal code: ' + err.code);
  return refusalCopy[err.code](err);
}

// Banners STICK (dreev's ruling): a timer must not snatch bad news
// while you read. A banner leaves exactly three ways: its × (wired in wireUp), a
// newer banner replacing it, or a later successful settle retiring
// it (settleWrite). Server and user text comes here, through
// textContent — never markup.
function banner(msg, kind) {
  console.warn('✗ ' + msg);  // every bannered error joins the
                             // chronicle — logged HERE so no call
                             // site can forget
  $('banner-msg').textContent = msg;
  $('banner').className = kind || 'err';
  $('banner').hidden = false;
}

// The dead-end-sign variant: innerHTML, for the link inside; ONLY
// app-built markup may come here, never server or user text (that
// all goes through banner()'s textContent).
function linkBanner(html) {
  $('banner-msg').innerHTML = html;
  console.warn('✗ ' + $('banner-msg').textContent);  // the chronicle
                             // gets the words, sans markup
  $('banner').className = 'err';
  $('banner').hidden = false;
}

// THE COMMIT TINT (dreev's ruling, revising the pulse that marked
// the SUBMIT and faded on a 0.6s timer): the instant a gesture
// queues a write the field tints — yours is AWAY — and the tint
// holds until that write SETTLES, so its quiet fade is the
// confirmation (the messaging-app convention: optimistic content,
// subtle pending marker). On dev latency it reads as the old brief
// pulse; on live latency it holds the honest seconds. A per-node
// count keeps overlapping commits lit until the LAST settles; every
// flashCommit must be paired with exactly one settleCommit on every
// settle path. Only ever called where a write actually queues: a
// tint on a refused or no-op gesture would be a lie. (The bid
// editor's tint rides its volley's .busy class instead — updateRow
// rebuilds that editor's className wholesale.)
function flashCommit(node) {
  node.dataset.aloft = String(1 + Number(node.dataset.aloft || 0));
  node.classList.add('committed');
}
function settleCommit(node) {
  const n = Number(node.dataset.aloft) - 1;
  assert(n >= 0, 'commit-tint bookkeeping went negative');
  node.dataset.aloft = String(n);
  if (n === 0) node.classList.remove('committed');
}

/* ------------------------------- state -------------------------------- */

let slug = '';
// Latest snapshot of the current auction. NEVER null: born as the
// virgin of the (possibly '') boot slug, re-seeded per page by
// paintCached, upgraded by every adopted snapshot — one regime,
// no null guards anywhere downstream
let state = virginState('');
let seats = [];           // local working copy of the seats: one
                          // {usid, snym} per person, insertion order
                          // — the usid is the IDENTITY (dreev's
                          // spec), the snym just its label
let seen = umap();        // usid -> updated stamp at last render (shimmer)
let wasRevealed = false;  // reveal state at last render
let adopted = false;      // THE ARRIVAL EDGE: has any snapshot —
                          // cached or live — been adopted for this
                          // auction? The one-shot arrival effects
                          // (caret landing, description mode choice,
                          // no-fanfare-for-latecomers) all key off
                          // the first render where this is false;
                          // one named edge, not a latch apiece
let writeSeq = 0;         // bumped when a write STARTS (bid, add/
                          // remove, claim, reveal): of concurrent
                          // write responses, only the newest — the
                          // one holding the latest seq — is adopted.
                          // Sequence counters, never wall clocks:
                          // Date.now() is not monotonic (NTP steps
                          // it), and a stepped clock froze adoption
let writesPending = 0;    // writes queued or in flight, of any kind
let settleSeq = 0;        // bumped when a write SETTLES: a read
                          // snapshot is trustworthy only if no
                          // settle landed between its request and
                          // its response (the server may not have
                          // committed a write before then)
let refreshing = false;
let refreshQueued = false; // did a trigger arrive during the current read?
// A VERDICT (reveal or archive — the two table-wide one-way ops)
// wears its own class on #status, 'verdict', styled identically to
// 'stale' (the CSS aliases them): the drumroll holds until the
// verdict's own settle removes its class, and the arrival/transport
// machinery clears 'stale' unconditionally — two meanings, two
// classes, no flag mediating them (the DOM is the truth, the
// .viewing precedent)
let seenRevealed = false; // does this page believe the CURRENT
                          // auction is revealed? Adopted snapshots
                          // ASSIGN it — an archive rebirth
                          // legitimately un-reveals the page in
                          // place, and the title peek must resume
                          // for the new round — while the hidden
                          // peek may only LATCH it true (it never
                          // adopts, so it never unlatches). The
                          // peek retires while it holds: a revealed
                          // auction has no further news to poll for

// This browser's anonymous device id. Claims are keyed by it on the
// server, so every page agrees who's taken — two machines can't
// both be @alice. It's a consistency marker, not auth (honor system).
if (!localStorage.getItem('tauction-dvid')) {
  localStorage.setItem('tauction-dvid', crypto.randomUUID());
}
const DVID = localStorage.getItem('tauction-dvid');

// This browser's self-description, sent with claims and bids and
// shown in the who-claimed-this tooltip: "Mac Chrome en-US in
// Portland, OR or, by timezone, Los Angeles". OS and browser from a
// user-agent lookup table, language from the browser. The location
// tail starts as the raw IANA timezone ("America/Chicago") — free,
// permissionless, and often city-named — and when the IP lookup
// lands, locate() crams its city in ALONGSIDE the timezone's
// (dreev's copy, 2026-08-05): the IP side is precise but off wifi
// names the carrier's gateway town (everyone "in San Jose"), the
// timezone side is coarse but truthful, and which to trim is a
// later call. ANYM always rebuilds from this base, so the upgrade
// replaces the tail, never stacks it. Decoration on the honor
// system, all of it. (The server can't glean any of this: Apps
// Script never sees headers.)
const ANYMBASE = (() => {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad'
    : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows PC' : /Linux/.test(ua) ? 'Linux box'
    : mysteryDevice;
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox'
    : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari' : '';
  return [os, br, navigator.language].filter(Boolean).join(' ');
})();

// The server's anym contract is printable ASCII, max 160 chars
// (matching the bid limit; widened from 64 for the crammed tail):
// ASCII-fy (São Paulo -> Sao Paulo — NFD splits off the combining
// marks, the filter drops them) and clamp, so decoration can never
// cost anyone a claim or a bid
const clampanym = (s) =>
  s.normalize('NFD').replace(/[^ -~]/g, '').slice(0, 160);

// The IANA timezone's city half ("America/Los_Angeles" -> "Los
// Angeles"; zones without a slash, like "UTC", pass through whole)
const tzcity = (tz) => tz.slice(tz.lastIndexOf('/') + 1)
  .replace(/_/g, ' ');

let ANYM = clampanym(
  ANYMBASE + ' in ' + Intl.DateTimeFormat().resolvedOptions().timeZone);

// Rough geography for the blub, from a free IP lookup (ipwho.is:
// real CORS headers even on failures, unlike ipapi.co, whose
// rate-limited responses lack them and spam the console). Geography
// is decoration, so a flaky third party must not delay boot or banner
// errors — this is the app's one deliberately quiet catch. The result
// is cached in localStorage for a day: locate() runs every page load,
// dev live-reload loads on every file save, and that burned the free
// rate limit into 429s (~30 lookups/month vs the 10k/month tier).
const GEO_TTL_MS = 24 * 3600 * 1000;
const GEO_RETRY_MS = 3600 * 1000;  // a FAILED lookup backs off this long
async function locate() {
  try {
    let geo = localStorage.getItem('tauction-geo');
    const at = localStorage.getItem('tauction-geo-at');
    if (!(geo && Date.now() - Date.parse(at) < GEO_TTL_MS)) {
      // The attempt is stamped BEFORE it flies: a throttled or
      // down service gets one
      // probe per backoff window, never a console-spamming retry per
      // load — which itself fed the burst limit under dev live-reload
      const tried = localStorage.getItem('tauction-geo-try');
      if (Date.now() - Date.parse(tried) < GEO_RETRY_MS) return;
      localStorage.setItem('tauction-geo-try', new Date().toISOString());
      const r = await (await fetch('https://ipwho.is/')).json();
      if (!(r.city && r.region_code)) return;  // retry after the backoff
      geo = r.city + ', ' + r.region_code;
      localStorage.setItem('tauction-geo', geo);
      localStorage.setItem('tauction-geo-at', new Date().toISOString());
    }
    ANYM = clampanym(ANYMBASE + ' in ' + geo + orByTimezone
      + tzcity(Intl.DateTimeFormat().resolvedOptions().timeZone));
  } catch (e) { /* the blub just goes without */ }
}

/* ------------------------------ tooltips ------------------------------ */

// ONE tooltip for the whole app (see #tip in index.html), positioned
// by vendored Floating UI. Two hosts can want it — the one under the
// pointer and the one holding focus — and hover wins while it lasts,
// with the focus-parked tip resuming after (word-hosts keep
// tap-tips; an activated button's blur — the universal rule — drops
// its focus claim). A host containing the field you are typing in
// keeps its counsel.
let hoverHost = null;  // [data-tip] element under the pointer, if any
let focusHost = null;  // [data-tip] element holding focus, if any

// An ICON-ONLY control (the ×, the pencil, the deck's arrows) leans
// on its tooltip as its accessible name: one stamp writes both, and
// the two can never drift apart (the name-audit story qual patrols
// this). A control with printed words keeps them as its name (WCAG
// 2.5.3, label in name; dreev's sign-off, 2026-12-02), so the REVEAL
// button stamps its tip as data-tip alone: its gray caption prints
// the words, and the name is "REVEAL!" plus that caption.
function setTip(node, words) {
  node.setAttribute('data-tip', words);
  node.setAttribute('aria-label', words);
}

async function showTip() {
  const tip = $('tip');
  const host = hoverHost || focusHost;
  // a host that lost its data-tip while alive (the REVEAL button at
  // the gavel) has nothing to say: hidden, never an empty bubble
  // (offsetParent null = a display:none'd host, e.g. the pencil
  // the editing mode retires: Floating UI would park its tip at
  // the page origin, ~150px from anything it describes)
  if (!host || !host.isConnected || host.offsetParent === null
      || !host.getAttribute('data-tip')
      || host.querySelector('input:focus, textarea:focus')) {
    tip.hidden = true;
    return;
  }
  tip.textContent = host.getAttribute('data-tip');
  tip.hidden = false;
  const pos = await FloatingUIDOM.computePosition(host, tip, {
    // disclosed if: ledger hosts tip RIGHTWARD — the rows' pitch
    // leaves only the row gap below a star's box (~3px then, 14px
    // since the 2026-12-02 rhythm, still far less than a tip), so a
    // bottom tip sat in the NEXT row's lap reading as its caption (the critic's
    // proximity complaint); everything else keeps bottom-start
    placement: host.closest('.tiles') ? 'right-start'
                                      : 'bottom-start',
    middleware: [FloatingUIDOM.offset(7), FloatingUIDOM.flip(),
                 FloatingUIDOM.shift({ padding: 8 })],
  });
  if (host !== (hoverHost || focusHost)) return;  // a newer summons
  tip.style.left = pos.x + 'px';                  // owns the tip now
  tip.style.top = pos.y + 'px';
}

// A parked tip survives viewport changes (rotation, a narrowed
// window) — at its STALE coordinates, where it can poke past the new
// edge and open a sideways scroll. The painter simply re-runs on
// resize: Floating UI re-fits whatever tip still has a host.
window.addEventListener('resize', showTip);

function setPath(a) {
  history.replaceState(null, '', '/' + a + location.search);
}

// The one true stamp shape: what toISOString mints, what the sheet
// stores as text, what compares lexicographically. Asserted in FULL
// (anti-Postel): a stamp a human hand-edits or date-formats reads
// back as "Fri Jul ... GMT-0700 (...)", silently breaking the stamp
// ordering. (Sheets' write-parser doesn't coerce the T...Z shape,
// so sheet-side accidents bite bid text, not stamps — this assert
// is the belt for the human-edit path.)
const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function assertState(res) {
  // the generation handshake gets its own words: this failure has
  // exactly one cause and one fix, and the banner should say so
  // (an old server sends no sver at all, which reads as undefined
  // and fails the same way)
  // ...and that one-cause claim was falsified in the field
  // (2026-08-11): dreev met these marching orders on a CURRENT
  // deployment, because ANY payload lacking a sver reads as an old
  // generation — an unversioned reply, a foreign ?api= target, a
  // relay's idea of a response. The verdict stands (a sver-less
  // payload is unusable either way) but it no longer throws away the
  // evidence: what actually arrived rides along, jsonOrDie's
  // discipline, so the next sighting names its own cause instead of
  // sending an innocent operator to redeploy.
  assert(res !== null && typeof res === 'object'
      && Number.isInteger(res.sver) && res.sver >= SVERMIN,
    'deployed Code.gs generation ' + (res && res.sver)
    + ' predates this page (needs ' + SVERMIN
    + ') — npm run deploy; got: '
    + String(JSON.stringify(res)).slice(0, 120));
  assert(res !== null && typeof res === 'object'
    && typeof res.slug === 'string'
    && typeof res.exists === 'boolean'
    && Array.isArray(res.seats) && res.seats.every(
      (s) => typeof s.usid === 'string' && typeof s.snym === 'string')
    && Array.isArray(res.bidders) && res.bidders.every(
      (b) => typeof b.usid === 'string' && STAMP_RE.test(b.tini)
          && STAMP_RE.test(b.tmod) && typeof b.bcount === 'number'
          && typeof b.dvid === 'string')
    && typeof res.revealed === 'boolean'
    && typeof res.tfin === 'string'
    && (res.tfin === '' || STAMP_RE.test(res.tfin))
    && typeof res.blub === 'string'
    && Number.isInteger(res.bver) && res.bver >= 0
    && res.claims !== null && typeof res.claims === 'object'
    && !Array.isArray(res.claims)
    && Object.values(res.claims).every((v) => typeof v === 'string')
    && res.anyms !== null && typeof res.anyms === 'object'
    && !Array.isArray(res.anyms)
    && Object.values(res.anyms).every((v) => typeof v === 'string')
    // akas ride beside every anym: a list per claimed seat, key-for-
    // key with claims (so a rival tip never defaults), and anyms
    // names only claimed seats (so every anym HAS its akas)
    && res.akas !== null && typeof res.akas === 'object'
    && !Array.isArray(res.akas)
    && Object.keys(res.akas).length === Object.keys(res.claims).length
    && Object.keys(res.claims).every((u) => Array.isArray(res.akas[u])
         && res.akas[u].every((n) => typeof n === 'string'))
    && Object.keys(res.anyms).every((u) =>
         Object.keys(res.claims).includes(u))
    && Array.isArray(res.editors) && res.editors.every(
      (e) => typeof e.usid === 'string' && typeof e.dvid === 'string'
          && typeof e.anym === 'string' && Array.isArray(e.akas)
          && e.akas.every((n) => typeof n === 'string'))
    && Array.isArray(res.arcs)
    && res.arcs.every((n, i) => Number.isInteger(n) && n >= 1
         && (i === 0 || res.arcs[i - 1] < n))
    && typeof res.sheet === 'string' && res.sheet !== ''
    && typeof res.wver === 'string' && /^\d+$/.test(res.wver)
    && (res.bids === null || (Array.isArray(res.bids)
      && res.bids.every((b) => typeof b.usid === 'string'
        && typeof b.xbid === 'string'))),
  'bad state shape — is this page stale (hard-reload; is main'
  + ' pushed?) or the deployed Code.gs (npm run deploy)?');
}

// THE CHRONICLE (dreev's spec): every adopted snapshot
// narrates its delta to the console — the ledger's story, one line
// per change, in the app's own glyphs. ONE differ at the ONE
// adoption seam (ingest), so local writes and remote arrivals alike
// surface here when they become table truth, and no per-action
// logging exists anywhere; an unchanged snapshot narrates nothing
// (the 5s poll stays silent by construction). Arrival — no previous
// snapshot — tables the roster as found; the reveal tables the
// unmasked results, the one moment bid TEXT may reach the console
// (sealed bids narrate as ordinals only). Developer-facing
// diagnostics, deliberately plain inline English, not stringles
// copy: the end user never reads here.
function narrate(prev, next) {
  const label = umap();  // usid -> its CURRENT display name
  next.seats.forEach((s) => { label[s.usid] = s.snym; });
  if (prev === null) {
    console.log('· /' + next.slug
      + (next.revealed ? ' (revealed)' : ''));
    if (next.seats.length > 0) {
      console.table(next.seats.map((s) => {
        const b = next.bidders.find((x) => x.usid === s.usid);
        return { who: '@' + s.snym,
                 bids: b === undefined ? 0 : b.bcount,
                 device: next.anyms[s.usid] || '' };
      }));
    }
    return;
  }
  const was = umap();  // usid -> its name in the PREVIOUS snapshot
  prev.seats.forEach((s) => { was[s.usid] = s.snym; });
  next.seats.forEach((s) => {
    if (was[s.usid] === undefined) console.log('+ @' + s.snym);
    else if (was[s.usid] !== s.snym) {
      console.log('@' + was[s.usid] + ' → @' + s.snym);
    }
  });
  prev.seats.forEach((s) => {
    if (label[s.usid] === undefined) console.log('− @' + s.snym);
  });
  const had = umap();  // usid -> bcount in the previous snapshot
  prev.bidders.forEach((b) => { had[b.usid] = b.bcount; });
  next.bidders.forEach((b) => {
    if (had[b.usid] !== b.bcount) {
      console.log('@' + (label[b.usid] || b.usid) + ': bid #' + b.bcount);
    }
  });
  Object.keys(next.claims).forEach((p) => {
    if (prev.claims[p] !== next.claims[p]) {
      console.log('★ @' + (label[p] || p)
        + (next.anyms[p] ? ' — ' + next.anyms[p] : ''));
    }
  });
  Object.keys(prev.claims).forEach((p) => {
    if (next.claims[p] === undefined) {
      console.log('☆ @' + (was[p] || p));
    }
  });
  if (prev.blub !== next.blub) {
    console.log('✎ description (' + next.blub.length + ' chars)');
  }
  if (!prev.revealed && next.revealed) {
    console.log('🎉 revealed');
    console.table((next.bids || []).map((b) =>
      ({ who: '@' + (label[b.usid] || b.usid), bid: b.xbid })));
  }
}

// Validate + adopt a state snapshot from the server; remember it so the
// next page load can paint instantly instead of flashing a blank roster
function ingest(res) {
  assertState(res);
  // THE SLUG IS WRITE-ONCE ('' -> name, at most once, with no
  // request in flight across the transition) and the server echoes
  // it verbatim (cleanSlug validates, never rewrites) — so every
  // snapshot reaching this seam describes this page. Asserted once
  // here instead of re-checked at every consumer; a canonicalizing
  // server or an in-page slug change would crash loudly by name.
  assert(res.slug === slug, 'snapshot for "' + res.slug
    + '" reached the "' + slug + '" page — the slug is write-once');
  res.claims = umap(res.claims);
  res.anyms = umap(res.anyms);
  res.akas = umap(res.akas);
  // the chronicle's arrival edge is ADOPTED, not state-null: a page
  // born on the virgin seed still narrates its first real snapshot
  // as the arrival table
  narrate(adopted ? state : null, res);
  state = res;
  seenRevealed = res.revealed;  // adopted truth, not a latch: see
                                // the declaration — the archive
                                // rebirth un-reveals in place
  localStorage.setItem('tauction-state:' + res.slug, JSON.stringify(res));
  // Your device's registered claim is authoritative for who you are.
  // (In the snym era this dragged bid memory along to the new name;
  // usids never change, so following the claim home is the whole job.)
  const claimed = Object.keys(res.claims)
    .find((p) => res.claims[p] === DVID);
  if (claimed !== undefined) storeMyPid(claimed);  // idempotent
}

// The sheet's public CSV face: the pulse tab as gviz emits it.
// headers=1 is load-bearing — every armored column is plain text,
// and unhinted gviz swallows the whole column as a many-row header
// (pinned by curl against the real endpoint, 2026-08-06). Two
// legitimate shapes: header-only (a database no write has ever
// touched) and header + one counted row; anything else — Google's
// empty 200 for a missing tab, an HTML login page from an unshared
// sheet — fails the assert, which the gate treats as weather.
function pulseUrl(sheetId) {
  return 'https://docs.google.com/spreadsheets/d/' + sheetId
    + '/gviz/tq?tqx=out:csv&sheet=pulse&headers=1';
}

async function fetchPulse(sheetId) {
  const r = await fetch(pulseUrl(sheetId));
  const text = await r.text();
  const m = text.match(/^"wver"(?:\r?\n"(\d+)")?\r?\n?$/);
  assert(m !== null,
         'pulse CSV shape: ' + JSON.stringify(text.slice(0, 80)));
  return m[1] === undefined ? '0' : m[1];
}

// The ONE weather ritual (dreev's transport-death ruling): no user
// action was lost, so nothing banners — the ledger veils under the
// hammering gavel, the greppable detail goes to the console, and an
// open war popup shows the weather in words instead of a gavel
// hammering on a dead wire (item 17). Both poll legs — the CSV
// pulse and the state fetch — die into this same ritual.
function weather(coded) {
  console.warn(coded);
  $('status').classList.add('stale');
  paintWar();
}

async function refresh() {
  // (the !slug leg: an unnamed page has nothing to fetch — the user
  // has not picked an auction yet)
  if (!configured || !slug) return;
  refreshQueued = true;
  if (refreshing) return;
  refreshing = true;
  try {
    while (refreshQueued && document.visibilityState === 'visible') {
      refreshQueued = false;
      await refreshOnce();
    }
  } finally {
    refreshing = false;
  }
}

async function refreshOnce() {
  const a = slug;  // the auction this request is for
  const seqAtRequest = settleSeq;
  // THE PULSE GATE (dreev-ratified 2026-08-06, after Google's
  // 60-reads/min-per-user meter fell to five open tabs): before
  // spending an API read — the OWNER's quota, shared by every
  // visitor — ask the sheet's own CSV face, on the VISITOR's quota,
  // whether the world moved. Skippable only with a picture in hand
  // whose wver matches the pulse and nobody at the desk: presence
  // freshness is clock-run, not write-run — an editor aging out
  // writes nothing, so only a real state read may calm the pencil.
  // Pulse weather is weather (the poll-death convention below):
  // gray, console, no banner — and NO fallback API read, which
  // would silently re-spend the quota the pulse exists to guard.
  // (state.sheet truthy = a snapshot that KNOWS its sheet: the
  // virgin seed carries '' and a cached snapshot from before the
  // pulse era carries nothing — both fall through to the API read,
  // which is the only thing that can upgrade them)
  // Own presence ages no fact this page displays; only a RIVAL editor
  // holds the gate open for clock-run disappearance.
  if (state.sheet && rivalEditors().length === 0) {
    let wver = null;
    try {
      wver = await fetchPulse(state.sheet);
    } catch (e) {
      weather(e2159(e.message));
      return;
    }
    if (document.visibilityState !== 'visible') return;
    if (wver === state.wver) {
      // the picture is CONFIRMED current: any weather-gray retires
      // without an API read (a verdict's drumroll is a different
      // class and belongs to its settle alone)
      $('status').classList.remove('stale');
      return;
    }
  }
  // Only the network call sits in its own try (placeBid's precedent):
  // transport death is WEATHER, not news (dreev's ruling) — no
  // user action was lost, so nothing banners. The ledger grays
  // under the hammering gavel (the app's one signal for "this picture
  // may be stale") until a poll lands and render clears it, and the
  // diagnostic detail goes to the console, greppable by its code.
  // Anything downstream of a SUCCESSFUL response — a spoken refusal,
  // version skew — still banners loudly: polling heals outages,
  // never drift.
  let res = null;
  try {
    res = await apiGet({ action: 'state', slug: a });
  } catch (e) {
    weather(e2152(e.message));
  }
  try {
    if (res !== null && document.visibilityState === 'visible') {
      if (res.error) banner(refusalText(res.error));
      // adopt only if no writes are pending and no write SETTLED while
      // this snapshot was in flight — anything less and it can lack a
      // name you just added or a bid you just placed (the server
      // commits a write somewhere between our send and its response)
      else if (writesPending === 0
               && settleSeq === seqAtRequest) { ingest(res); render(); }
      // The server ANSWERED for this page but adoption must wait out
      // an in-flight or just-settled write (the snapshot can lack
      // it). The gray+gavel still retires NOW: the wire is alive,
      // the arrival question is answered, and an optimistic picture
      // awaiting its settle is exactly as trustworthy as a calm
      // page's — where the same write rides signless. Pre-fix, a
      // write queued during the arrival gray pinned the gavel until
      // its own settle, which on a lock-contended live server ran
      // dreev's "spins, stops, spins more" for tens of seconds
      // (2026-07-30, two browsers adding simultaneously). (A
      // verdict's drumroll is the 'verdict' class, untouched here.)
      else $('status').classList.remove('stale');
    }
  } catch (e) {
    banner(e2152(e.message));
  }
}

// THE TITLE PEEK: a hidden tab's entire participation — a slow bare
// state GET spent ONLY on the tab's title.
// Nothing is ingested: the witnessed-reveal fanfare and every
// never-clobber invariant sleep until the tab is actually looked at
// (the visibilitychange refresh). No banner on failure — a hidden
// tab has no reader to alarm, and the return-refresh re-raises
// anything real the moment one exists — but the diagnostic goes to
// the console like the poll's (transport detail is console
// business, dreev's ruling).
// Disclosed ifs: unnamed/unconfigured/latched pages have nothing to
// peek at, and a peek landing after the tab turned visible yields to
// the adopted pipeline (its snapshot may predate the return-
// refresh's).
async function peekTitle() {
  if (!configured || !slug || seenRevealed) return;
  // Object identity is the adoption sequence: ingest replaces state,
  // so a peek overtaken by a snapshot yields even after a second hide.
  const stateAtRequest = state;
  try {
    const res = await apiGet({ action: 'state', slug: slug });
    assertState(res);  // an {error} payload fails this shape check
    if (document.visibilityState !== 'hidden'
        || state !== stateAtRequest) return;
    seenRevealed = seenRevealed || res.revealed;
    document.title = tabTitle(
      titleGlyph(res.seats, res.bidders, res.revealed,
                 whoHere(res.seats, res)), slug);
  } catch (e) { console.warn(e2152(e.message)); }
}

/* ------------------------------ rendering ----------------------------- */

function render() {

  // adopt the server's seats: every adopted snapshot is gated on being
  // newer than this client's newest write, so it contains every local
  // edit — no shielding needed (cloned: local edits mutate labels)
  seats = state.seats.map((s) => ({ usid: s.usid, snym: s.snym }));
  renderStatus();
  renderDesc();
  if (!adopted) restoreDrafts();  // the tab's drafts come home, once
  adopted = true;  // the arrival edge is consumed exactly once
  // server truth is on screen: the untrusted-picture sign retires
  $('status').classList.remove('stale');
}

// A field is HOT iff it holds words that differ from its EFFECTIVE
// committed baseline — the text already on the wire while a volley
// flies (placeBid's lastBid), the accepted record (defaultValue, the
// never-clobber truth) otherwise — iff walking away now would leave
// something unsent. ONE baseline serves the row's geometry and the
// button's liveness alike (dreev: "could the submit button
// immediately go away" — at the press the field matches what's
// flying, so the row closes and the volley's away-tint is the only
// not-yet-confirmed sign; newer words reopen it). The commit buttons
// ride this class: SAVE/SUBMIT stand exactly while the field is hot,
// because blur commits NOTHING (dreev's ruling: a blur is a side
// effect of every OTHER gesture — banner ×es, star taps, reloads —
// never a decision to save). EVERY text field has a button home, the
// auction name included (a fence qual closes the class).
// DIRTY ONLY, not focused-or-dirty: hotness has geometry — the .gorow opens a
// line under the field — so it may only ever change at the user's own
// keystroke, commit, or Escape, moments when nothing else is
// mid-gesture. Focus-hot changed geometry at BLUR — which fires
// mid-click on whatever the click was aimed at, moving the target
// between mousedown and mouseup and killing the click. (A clean
// focused field's button would be a grayed stub anyway: nothing to
// send.)
function syncHot(f) {
  const home = f.closest('.rebid, .rename, .fieldcol, .desc, .field');
  if (home === null) return;
  const base = home.classList.contains('busy')
    ? f.dataset.sent : f.defaultValue;
  const dirty = f.value !== base;
  home.classList.toggle('hot', dirty);
  // ...and the sprawl (sprawls, above): written for every field
  // home by this one rule, read only by the bid editor's stylesheet
  // branch (.rebid.sprawl). Riding this chokepoint is what keeps the
  // class true through every path that moves the words — keystrokes
  // (input), Escape's revert (its blur lands here via focusout), and
  // every render's sweep after updateRow rebuilds the editor's own
  // className wholesale. A toggle beside the input listener's
  // overlong ring would have outlived an Escaped draft, as that ring
  // itself did until Escape learned to take it along (2026-12-02).
  home.classList.toggle('sprawl', sprawls(f.value));
  // a frozen field's dead draft keeps its grayed button as the
  // visible reason it will never send (updateRow's too-late tip
  // rides that same disabled)
  const go = home.querySelector('.gorow .go');
  if (go) go.disabled = f.disabled || !dirty;
  saveDraft(f, dirty);
}

// Drafts survive the tab (dreev's ruling): a dirty field's words
// are already in tauction-drafts:<slug>, keyed by slot, and the
// arrival edge hands them back. Committing or Escaping deletes the
// slot. The store rides the same chokepoint as hotness (syncHot), so
// there is no second bookkeeping to drift. Per-auction keys linger
// for auctions never revisited — the tauction-mybids precedent.
function draftSlot(f) {
  // The BLUB deliberately has no slot: a SHARED field's draft
  // outliving its tab manufactures ghost mid-air collisions — a
  // stale draft restored weeks later meets a moved blub and cries
  // edit-war on a fresh load. A fresh load always shows the
  // database's blub. RENAMES have none either (snyms save on
  // blur: nothing uncommitted survives a blur, so there is nothing
  // for a tab to keep). What survives the tab: your bid draft and
  // the + row's half-typed name.
  if (f.id === 'descedit') return null;
  if (f.matches('.rename input')) return null;
  if (f.id === 'roster-input') return 'addrow';
  // the ONE bid slot per auction (dreev's ruling): the unsent bid
  // is the BROWSER's, not the seat's — it follows you when you
  // claim another participant instead of parking invisibly under
  // the usid you left. One browser holds one seat, so one slot.
  // (Slot shapes this code no longer mints sit inert in old
  // stores.)
  if (f.closest('.rebid')) return 'bid';
  return null;  // #slug (chosen once) and anything else: no drafts
}

function saveDraft(f, dirty) {
  if (slug === '') return;
  // A clean field only PRUNES its slot once the arrival edge has
  // passed: the pre-adoption renders sweep every (still-empty) field
  // clean, and pruning there would empty the store before
  // restoreDrafts gets its turn. Dirty writes are always welcome.
  if (!dirty && !adopted) return;
  const slot = draftSlot(f);
  if (slot === null) return;
  const key = 'tauction-drafts:' + slug;
  const all = JSON.parse(localStorage.getItem(key) || '{}');
  const want = dirty ? f.value : undefined;
  if (all[slot] === want) return;  // nothing new to record
  if (dirty) all[slot] = f.value;
  else delete all[slot];
  localStorage.setItem(key, JSON.stringify(all));
}

// The returning tab's half of the deal: hand each stored draft back
// to its field, once, at the arrival edge — after the first snapshot
// has laid the baselines (restoring before them would read as a
// foreign edit landing on a dirty field and cry simultaneous-edits).
// A field already holding live words is never touched; a slot whose
// field no longer exists (a removed row) stays in storage, inert.
function restoreDrafts() {
  const all = JSON.parse(
    localStorage.getItem('tauction-drafts:' + slug) || '{}');
  // only the + row restores HERE: the bid draft comes home via
  // updateRow's clean-sync (at every editor birth, arrival included),
  // and every other slot shape is legacy and inert
  const f = $('roster-input');
  if (all.addrow !== undefined && f.value === f.defaultValue) {
    f.value = all.addrow;
  }
  sweepHot();
}

// Programmatic value/baseline writes fire no input events, so every
// render re-derives hotness for all fields the same way it re-derives
// everything else: idempotent sweep, zero bookkeeping.
function sweepHot() {
  document.querySelectorAll(
    '.rebid textarea, .rename input, .at-wrap input, .descedit,'
    + ' #slug')
    .forEach(syncHot);
}

// The description block: the view pane always mirrors server truth;
// the editor syncs only when you're not mid-edit (never-clobber, same
// as the bid editor). A dirty or focused editor is left ENTIRELY
// alone — words AND base stamp: a conflicting edit is refused by the
// server's compare-and-swap at SAVE time, the wikis' mid-air-
// collision convention (dreev's ruling).
function renderDesc() {
  const view = $('descview');
  const edit = $('descedit');
  // the pane mirrors server truth AT REST only: while editing it is
  // the live preview (README blub spec item 5) and belongs to the
  // keystrokes
  if ($('desc').classList.contains('viewing')
      && view.dataset.md !== state.blub) {
    view.dataset.md = state.blub;
    view.innerHTML = mdRender(state.blub);
  }
  // A recovery snapshot can prove that an apparently failed SAVE
  // actually landed: identical words settle and take their accepted
  // CAS token even while the editor is focused.
  if (edit.value === state.blub) {
    edit.defaultValue = state.blub;
    setBlubBase(state.bver);
    edit.classList.remove('error');
  } else if (edit !== document.activeElement
             && edit.value === edit.defaultValue) {
    edit.value = state.blub;
    edit.defaultValue = state.blub;
    setBlubBase(state.bver);
  }
  paintWar();  // the war popup, while open, mirrors state too: the
               // diff freshens itself as snapshots land
  syncHot(edit);
  syncPencil();  // presence rides every snapshot: scribble or rest
}

// The blub version this client is working from — at once the CAS
// base and the pencil's tooltip (dreev's copy; 0 = never described).
// ONE setter moves both, so the number the pencil shows can never
// drift from the base the next SAVE will send: optimistically ahead
// while a save flies, synced to the server wherever the words agree.
function setBlubBase(v) {
  $('descedit').dataset.base = String(v);
  syncPencil();
}

function rivalEditors() {
  return state.editors.filter((e) =>
    !((e.usid !== '' && e.usid === myUsid()) || e.dvid === DVID));
}

// The pencil's ONE dresser: composes the version tooltip with the
// editing-presence suffix when anyone ELSE is at the desk (each
// named by their seat's snym — a rename-proof lookup — or
// someone-(anym) for a walk-in), and toggles the scribbling class
// (accent ink + write-wiggle). Own presence — this device, or this
// usid heartbeating from another anym — never scribbles at itself.
// (editors is assertState-required, like arcs: a snapshot without
// it refuses loudly at the seam, never a silently empty desk.)
function syncPencil() {
  const v = Number($('descedit').dataset.base);
  const rivals = rivalEditors();
  $('desc').classList.toggle('scribbling', rivals.length > 0);
  const names = rivals.map((e) => {
    const seat = seats.find((s) => s.usid === e.usid);
    return seat !== undefined ? seat.snym
      : someoneOn(withAkas(e.anym || mysteryDevice, e.akas));
  });
  const pencil = $('desctoggle');
  const tip = descVerTip(v)
    + (names.length === 0 ? ''
       : ' ' + (names.length === 1 ? editingBy(names[0])
                                   : editingByMany(names)));
  // The empty pane prints the invitation as its pencil's label.
  const empty = $('descview').matches(':empty');
  pencil.dataset.tip = tip;
  pencil.setAttribute('aria-label', empty ? pencil.dataset.hint : tip);
  pencil.setAttribute('aria-description', empty ? tip : '');
}

/* The editing-presence heartbeat (dreev 2026-07-31): while THIS
   page's blub editor is open it pings the server every EDIT_BEAT_MS
   naming itself (usid when seated, anym blub regardless), so everyone
   else's pencil can scribble. SAVE and DISCARD send the explicit
   stop; a closed tab simply ages out server-side (the TTL). Hidden
   tabs beat too (dreev's dev replicata, 2026-08-04: alt-tabbing to
   watch the sheet starved the beat and presence aged out under
   observation — and a hidden dirty draft is exactly the rival the
   pencil must warn about). */
const EDIT_BEAT_MS = 10000;
let editBeatTimer = null;

function sendEditBeat(stop) {
  const body = { action: 'editing', slug: slug, usid: myUsid(),
                 dvid: DVID, anym: ANYM };
  if (stop) body.stop = true;
  // A SPOKEN refusal still banners (the server answered and said no).
  // Transport death does not: the beat is a timer's ping, not a
  // person's deed — nothing of the user's rode on it and the next
  // beat re-establishes presence — so it dies into the ONE weather
  // ritual like the poll's two legs. Pre-fix this bannered, which on
  // Google's measured bounce rate (a third of requests, 2026-08-11)
  // put a red plumbing code over the user's own open draft every few
  // beats, saying nothing they could act on.
  apiPost(body).then((res) => {
    if (res.error) banner(refusalText(res.error));
  }).catch((e) => { weather(e2158(e.message)); });
}

// ONE reconciling owner for the beat timer, called after every
// editor-mode flip (open, DISCARD, SAVE, the war's reopen): the
// DOM's own .viewing class is the truth the timer follows, and two
// disclosed ifs reconcile timer-state to it. (No unnamed-page gate:
// the unnamed pencil is DISABLED, so an editor without an auction
// is unrepresentable.)
function syncEditBeats() {
  const editing = !$('desc').classList.contains('viewing');
  if (editing && editBeatTimer === null) {
    sendEditBeat(false);
    editBeatTimer = setInterval(() => sendEditBeat(false),
                                EDIT_BEAT_MS);
  }
  if (!editing && editBeatTimer !== null) {
    clearInterval(editBeatTimer);
    editBeatTimer = null;
    sendEditBeat(true);
  }
}

// The corner ✎ (grayed while editing; the glyph lives in
// index.html) opens the editing mode: textarea beside the pane,
// which becomes the live preview. Per README blub spec item 3 the
// click also re-fetches the blub — WITHOUT blocking the editor —
// so the CAS token is at most a round trip stale instead of a poll.
function editDesc() {
  refresh();     // freshen the token; fire-and-forget
  warTake = 0;   // a fresh editing session starts at take zero
  $('desc').classList.remove('viewing');
  $('descedit').focus();
  syncEditBeats();
}

// The war diff's engine: longest-common-subsequence over LINES
// (anyms cap at 2000 chars, so the quadratic table is trivially
// small), yielding rows of [op, text] with op same | del | ins —
// theirs is the original, mine the proposal, VS Code's orientation.
function lineDiff(theirs, mine) {
  const a = theirs.split('\n');
  const b = mine.split('\n');
  const L = Array.from({ length: a.length + 1 },
    () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1
        : Math.max(L[i + 1][j], L[i][j + 1]);
    }
  }
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      rows.push(['same', a[i]]);
      i++;
      j++;
    } else if (L[i + 1][j] >= L[i][j + 1]) {
      rows.push(['del', a[i++]]);
    } else {
      rows.push(['ins', b[j++]]);
    }
  }
  while (i < a.length) rows.push(['del', a[i++]]);
  while (j < b.length) rows.push(['ins', b[j++]]);
  return rows;
}

// One diff line's text, with the char-level inner mark VS Code puts
// on a modified pair: common prefix and suffix stay plain, the
// differing middle wears the <mark>. DOM-built through textContent —
// user text must never meet innerHTML.
function appendMarked(node, text, other) {
  let p = 0;
  while (p < text.length && p < other.length
         && text[p] === other[p]) p++;
  let s = 0;
  while (s < text.length - p && s < other.length - p
         && text[text.length - 1 - s]
            === other[other.length - 1 - s]) s++;
  node.append(text.slice(0, p));
  if (text.length - p - s > 0) {
    node.append(el('mark', 'chg', text.slice(p, text.length - s)));
  }
  node.append(text.slice(text.length - s));
}

// The rendered diff: line rows with a −/+ gutter and VS Code's line
// tints; an adjacent del/ins pair gets the inner marks too.
function diffEl(theirs, mine) {
  const box = el('div', 'diff-body');
  const rows = lineDiff(theirs, mine);
  rows.forEach(([op, text], k) => {
    const row = el('div', 'diff-row ' + op);
    row.append(el('span', 'diff-gutter',
      op === 'del' ? '−' : op === 'ins' ? '+' : ' '));
    const body = el('span', 'diff-text');
    const pair =
      op === 'del' && rows[k + 1] && rows[k + 1][0] === 'ins'
        ? rows[k + 1][1]
      : op === 'ins' && rows[k - 1] && rows[k - 1][0] === 'del'
        ? rows[k - 1][1]
      : null;
    if (pair === null) body.textContent = text;
    else appendMarked(body, text, pair);
    row.append(body);
    box.append(row);
  });
  return box;
}

// the diff slot's loading sign: the big gavel's anatomy, mini — the
// empty slot is an untrusted PICTURE, exactly what the gavel means
// (README item 17); the one-gavel law holds structurally, because a
// wire-down slot shows words instead (see paintWar)
function slotGavel() {
  const g = el('span', 'gavel mini');
  g.setAttribute('aria-hidden', 'true');
  g.innerHTML = $('status').querySelector(':scope > .gavel').innerHTML;
  return g;
}

let warWords = '';  // the refusal's words, for the wire-down slot

// A refused SAVE opens the war (README items 10-13): title at the
// current take, banner stood down (the popup carries this news), the
// slot painted by paintWar now and by every render while open.
function openWar(words) {
  warTake++;
  warWords = words;
  $('banner').hidden = true;
  $('war-title').textContent = warTitle(warTake);
  const slot = $('war-diff');
  delete slot.dataset.key;
  slot.replaceChildren();
  $('war-dlg').showModal();  // open FIRST: paintWar paints only an
                             // open war (its at-rest no-op guard)
  paintWar();
}

// The war popup's one painter (README items 10-17), from openWar and
// from every render while it shows. Disclosed ifs, one per spec'd
// state: theirs not yet fetched (the recovery ride is out) → the
// gavel; the wire down → the refusal's words, never a gavel
// hammering forever; theirs in hand → the diff, rebuilt only when
// its inputs actually changed (each take freshens it).
function paintWar() {
  if (!$('war-dlg').open) return;
  const edit = $('descedit');
  const slot = $('war-diff');
  if (String(state.bver) === edit.dataset.base) {
    if ($('status').matches('.stale, .verdict')) {
      slot.textContent = warWords;
    } else if (!slot.querySelector('.gavel')) {
      slot.replaceChildren(slotGavel());
    }
    return;
  }
  const key = state.bver + '\u0000' + edit.value;
  if (slot.dataset.key === key) return;
  slot.dataset.key = key;
  slot.replaceChildren(diffEl(state.blub, edit.value));
}

// the war take: how many times THIS editing session's save has
// bounced off the compare-and-swap (README blub spec item 13 —
// "take 2" and counting; reset when a session opens)
let warTake = 0;

// DISCARD (and Escape, and a clean blur, and the war's Keep theirs):
// never mind — the editor closes and editor, baseline, CAS base, and
// pane ALL adopt the record, the newest snapshot this client holds.
// Not defaultValue: after a war that is the stale pre-war baseline,
// while the record already includes theirs, brought home by the
// war's own fetch (item 12: DISCARD here ≡ Keep theirs). Writes
// nothing, obviously (README blub spec item 7). Every page that can
// reach this holds a state (virgin-seeded at birth), so the record
// is simply state — a fresh page's record is the virgin ''.
function discardDesc() {
  const edit = $('descedit');
  const rec = state;
  edit.value = rec.blub;
  edit.defaultValue = rec.blub;
  edit.classList.remove('error');
  $('desc').classList.add('viewing');
  const view = $('descview');
  view.dataset.md = rec.blub;
  view.innerHTML = mdRender(rec.blub);
  setBlubBase(rec.bver);
  syncHot(edit);
  syncEditBeats();
}

// SAVE: commit any change and flip back to rendered. Disclosed ifs:
// dirty → save; the flip is gated on having something to show — a
// SAVE of an EMPTY blub stays in edit mode (flipping would trade
// the placeholder for an invisible empty pane).
function commitDesc() {
  const edit = $('descedit');
  // the length objection: refused before the wire, in the server's
  // words, the draft kept in the open editor for trimming
  if (overlongBlub(edit.value)) {
    banner(blubTooLongBanner);
    edit.classList.add('error');
    return;
  }
  if (edit.value !== edit.defaultValue) {
    const draft = edit.value;
    const cleanBase = edit.defaultValue;  // pre-edit server truth
    // THE LOCAL VERDICT (dreev: the war took a round trip to pop):
    // when a poll has already delivered a foreign version, the
    // conflict is knowable right here — refused before the wire in
    // the server's exact words (the limits-objection doctrine), the
    // war painting theirs from the state in hand, no fetch, no
    // gavel. The server's CAS stays the backstop for sub-poll
    // races. Disclosed if; strictly-greater, because during our own
    // flight the optimistic base runs AHEAD of state.
    if (state.bver > Number(edit.dataset.base)) {
      edit.classList.add('error');
      openWar(simulEditsBanner);
      return;
    }
    const sentBase = Number(edit.dataset.base);
    queueLazyOp(() => ({ action: 'describe', slug: slug, blub: draft,
                         base: sentBase }), (ref) => {
      settleCommit($('desc'));  // the words' ride is over, either way
      // the failed write's version claim is VOID no matter who owns
      // the field now — walked back iff still the NEWEST claim (a
      // newer save's own settle governs its own): compare-and-
      // restore, the CAS discipline applied to our own optimism.
      // Leaving a dead claim standing let the next save silently win
      // an edit war its author never saw (the newerdesc qual).
      if (edit.dataset.base === String(sentBase + 1)) {
        setBlubBase(sentBase);
      }
      if (edit.value !== draft || edit.defaultValue !== draft) return;
      // The commit bounced off the compare-and-swap (someone's edit
      // beat ours): back into the editor, your words intact and the
      // field red — visible for copying elsewhere, exactly what the
      // banner (the server's words) instructs. No silent informed-
      // retry: the base stays the edit's own, so mashing SAVE keeps
      // bouncing loudly rather than clobbering theirs.
      edit.value = draft;
      edit.defaultValue = cleanBase;
      edit.classList.add('error');
      $('desc').classList.remove('viewing');
      syncHot(edit);  // dirty again: SAVE back on duty at once
      syncEditBeats();  // ...and the reopened editor drums again
      // reopen but never STEAL: the caret returns only if the page
      // is idle (the arrival-caret law) — if you've moved on to
      // another field, the red editor waits its turn
      if (document.activeElement === document.body) edit.focus();
      // a real refusal IS the edit war (README item 15: after the
      // local length check it is the only refusal a describe has
      // left); transport death shows only the weather banner (16)
      if (ref) openWar(refusalText(ref.error));
    }, () => settleCommit($('desc')));
    // (a SUCCESS settle leaves the base alone: res.bver is
    // exactly the claim the click already staked, and restating it
    // could stomp a newer save's standing claim)
    edit.defaultValue = draft;  // ours is the working base now —
    // VERSION INCLUDED: the counter's next value is knowable at the
    // click (base+1, minted under the same lock that serializes
    // saves), so the pencil says it now and the settle merely
    // confirms (dreev: "what happened to optimistic writes?")
    edit.classList.remove('error');
    // paint the draft NOW — rendering is pure client work; the write
    // settles in the background. If its CAS bounces, the recovery
    // snapshot's differing blub repaints this pane with server truth.
    const view = $('descview');
    view.dataset.md = draft;
    view.innerHTML = mdRender(draft);
    setBlubBase(sentBase + 1);
    flashCommit($('desc'));  // the card glows: your words are away
  }
  $('desc').classList.add('viewing');  // the editor closes on SAVE,
                                       // empty blub or not (item 9)
  syncHot(edit);  // committed: the field cools, SAVE stands down
  syncEditBeats();
}

// This browser's identity ledger: slug -> usid (which seat is YOU,
// per auction). The usid never changes, so nothing downstream — bid
// memory, claims, row keys — ever needs re-keying. tauction-snym
// lives on only as a display-name HINT for the add-yourself flow.
function myUsidStored() {
  return jmap('tauction-usids')[slug] || '';
}
function storeMyPid(p) {
  const m = jmap('tauction-usids');
  m[slug] = p;  // '' = nobody (myUsidStored's || '' reads both the
                 // absent and the empty entry the same way)
  localStorage.setItem('tauction-usids', JSON.stringify(m));
}

// THE FLYING CLAIM (dreev's item 4, 2026-08-14; the aloft
// precedent): the seat this browser has just staked, until its claim
// settles. Taking a seat someone else holds is the one gesture that
// used to paint NOTHING at the tap — the rival's registered claim
// outranked the ledger this browser had just written, so the star lit
// up a full round trip later (seconds, at the /exec tax). The tap
// now counts immediately, exactly as a bid or a roster add does, and
// a refusal walks the picture back at the settle.
let staked = null;

// You are whoever this browser holds the usid of — but only while that
// usid has a rendered seat here AND the server's claim for it (if any)
// is this device's. Unclaimed-on-the-server plus remembered locally
// counts as yours (the optimistic moment before your claim lands); a
// rival device's registered claim unseats you — unless this browser's
// own stake for that seat is still in flight, which outranks the
// picture the stake is about to change.
function usidAmong(ss, claims) {
  const p = myUsidStored();
  if (!p || !ss.some((s) => s.usid === p)) return '';
  const holder = claims[p];
  return holder === undefined || holder === DVID || p === staked
    ? p : '';
}
// ...but only until the gavel. Post-reveal you are part of the frozen
// RECORD: the seat whose STANDING bid this browser placed (each
// bidders entry carries its standing bid's dvid — SVER 2). The live
// rule's one remaining rot leg (dreev's star bug, 2026-08-10; the
// rival-claim leg died at the bond, 2026-08-14): the archive's
// rename orphans the ledger's slug key, which the reborn round then
// recycles. The record consults no ledger. One dvid on two seats is
// unmintable post-bond (bidderBound), and pre-bond logs get no
// leniency (dreev's stricter ruling: history is cleaned by editing
// the database, not excused in the code) — so it asserts.
function usidOfRecord(bidders) {
  const hits = bidders.filter((b) => b.dvid === DVID);
  assert(hits.length <= 1, 'bond broken: device ' + DVID
    + ' stands on ' + hits.length + ' seats ['
    + hits.map((b) => b.usid).join(', ')
    + "] — pre-bond log? edit the bids tab's dvid cells to disown"
    + ' the extras');
  return hits.length === 0 ? '' : hits[0].usid;
}
// The fork, over ANY snapshot (adopted or raw-peeked) and whichever
// seats accompany it: the record's rule after the gavel, the claim
// rule before. myUsid answers for the adopted state; the hidden
// title peek asks the same question of a snapshot it never adopts.
function whoHere(ss, st) {
  return st.revealed ? usidOfRecord(st.bidders)
                     : usidAmong(ss, umap(st.claims));
}
function myUsid() {
  return whoHere(seats, state);
}

// THE RECORD'S NAMES FOR THIS DEVICE (dreev's "extreme anti-magic"
// ruling, 2026-08-15, honoring his item 9: "you" reads exactly like
// "someone" — ONE composition, withAkas, for every blub). A rival's
// akas are the record's list for the seat's holder; yours are the
// record's list for THIS device — the seat the record says is this
// device's — read off the same map. Keyed on DVID, never on the seat
// under the pointer, so a flying stake over a rival's tentative claim
// never borrows the rival's names (the seat's slot still says rival
// until the settle). Nothing on record here (unseated, or a claim
// still in flight): the empty list — the payload carries akas only
// for claimed seats — so your tail lands one settle after your first
// claim, exactly when a rival's page would first show it.
function myAkas() {
  const u = Object.keys(state.claims).find((k) => state.claims[k] === DVID);
  return u === undefined ? [] : state.akas[u];
}

// Every bid this browser has placed on this auction, keyed by usid —
// usids never change, so this memory never needs migrating
function myBids() {
  return jmap('tauction-mybids:' + slug);
}

// Bids whose text this client knows: the ones it placed, plus
// everyone's once revealed. Rows render whatever is known and mask
// the rest — the same rule makes your bids visible to you and sealed
// for everyone else. THE BOND (dreev's ruling, 2026-08-14, the fix
// for his 08-13 superseded-bid report) guarantees the memory can't
// lie: a seat this browser bid is bound to this browser — the server
// refuses rival claims and rival bids alike — so a standing bid from
// a rival device on a remembered seat is unmintable. Pre-bond data
// (or a broken server) is the only way to see one, and anti-postel
// says that impossibility is ASSERTED, evidence and marching orders
// included, never quietly re-masked — revealed pages included
// (dreev's stricter ruling, 2026-08-14: pre-bond history is cleaned
// by editing the database, not excused in the code).
function knownBids() {
  const known = myBids();
  bidView().forEach((b) => {
    assert(b.dvid === DVID || known[b.usid] === undefined,
      'bond broken: seat ' + b.usid + "'s standing bid is "
      + b.dvid + "'s but this browser (" + DVID + ') remembers'
      + " bidding it — pre-bond data? clear 'tauction-mybids:"
      + slug + "' to disown it");
  });
  (state.bids || []).forEach((b) => { known[b.usid] = b.xbid; });
  return known;
}

// The BIDS box IS the app: one ledger line per roster member. Dashed,
// breathing cells = no bid yet; solid green = bid in (text if you may
// read it, a blurred decoy if not). Your own row's bid slot is an
// editor: your bid lives there, editable in place; enter (re)submits.
// × removes a row from the roster, offered only while it has no bid
// to protect. Reveal lights the 🎉 and glows the card, once.
// The tab-title state glyph — dreev's ruled quadruple —
// derived per-viewer from ANY snapshot: the adopted state, or a raw
// glimpse the hidden peek never adopts. Disclosed ifs, one per ruled
// state: revealed; all in (two-plus, none missing) awaiting the
// press; everyone waiting on YOU (the standout — the one missing bid
// is your own, with at least one other person actually waiting; a
// solo roster never stars, nobody's there to wait); else waiting on
// bidders.
function titleGlyph(ss, bidders, revealed, mine) {
  if (revealed) return revealedGlyph;
  const missing = ss.filter(
    (s) => !bidders.some((b) => b.usid === s.usid));
  if (ss.length >= 2 && missing.length === 0) return readyGlyph;
  if (ss.length >= 2 && missing.length === 1
      && missing[0].usid === mine) {
    return yourMoveGlyph;
  }
  return waitingGlyph;
}

let lastPrint = '';  // fingerprint of the last-rendered rows
let rowNodes = umap();   // usid -> its living row node (keyed reuse;
                         // the usid never changes, so a rename never
                         // re-keys a living node)
let wasSeated = '';      // who this browser rendered as last time
                         // (wasRevealed's precedent: the one-shot
                         // effects need the previous picture)

function renderStatus() {
  // Skip no-op rebuilds: replacing the nodes destroys any button mid-
  // click (mousedown and mouseup must hit the same node), so a rebuild
  // that changes nothing can silently eat a click. wasRevealed and seen
  // are in the fingerprint because the render right after a reveal or a
  // shimmer must still run: it retires those one-shot effects.
  const print = JSON.stringify([slug, wasRevealed, seen, seats,
    bidView(), state.seats, state.revealed, state.tfin,
    state.claims, state.anyms, state.akas, state.arcs, myUsid(),
    knownBids()]);
  if (print === lastPrint) return;
  lastPrint = print;

  const box = $('status');
  box.classList.toggle('revealed', state.revealed);
  // the page itself changes weather at the close: the paper warms
  // a shade (dreev — another subtle closed indicator)
  document.body.classList.toggle('revealed', state.revealed);
  // fanfare belongs to the WITNESSED false->true flip: a latecomer's
  // arrival render (the adopted edge) sets the baseline silently
  const justNow = adopted && wasRevealed === false && state.revealed;
  box.classList.toggle('just-revealed', justNow);
  if (justNow) celebrate();
  wasRevealed = state.revealed;

  const mine = myUsid();
  // UNSEATED WITH WORDS IN HAND (dreev's item 5, 2026-08-14): a
  // rival took the seat you were rendering as, and your unsent bid
  // is sitting in the field. Nothing is lost — the draft slot is the
  // BROWSER's, not the seat's, so the words come home at your next
  // seat — but the editor vanishing under them read as "my typing
  // was thrown away", so the app says it. The predicate names the
  // moment exactly: you still remember being someone here
  // (myUsidStored), the picture no longer agrees (mine === ''), you
  // were seated in the last picture, and there are words at stake.
  // A bare unseating stays silent: the filled star already says it.
  // ...and so does an unseating the server ALREADY explained: losing
  // a raced stake banners its own refusal (which names the winner),
  // and these vaguer words must not clobber it — the banner is one
  // slot, and the more specific news was already put in it.
  // The words themselves ride along (dreev's copy): the draft the
  // vanishing editor was holding, handed back in full, beside the
  // label of the seat that was taken — which the seats list still
  // carries, since only its HOLDER changed.
  const lostDraft = jmap('tauction-drafts:' + slug)['bid'];
  const lostSeat = seats.find((s) => s.usid === wasSeated);
  if (wasSeated !== '' && mine === '' && myUsidStored() === wasSeated
      && lostDraft && lostSeat !== undefined && $('banner').hidden) {
    banner(unseatedBanner(lostSeat.snym, lostDraft));
  }
  wasSeated = mine;

  // THE GAVEL HANDS BACK UNSENT WORDS (dreev's ruling and his copy,
  // 2026-08-15 — the schelling postmortem: dantheman typed "signal"
  // over his committed "reel 'm inn" and never submitted; at the
  // reveal his editor kept the draft while wearing the revealed-
  // card costume, so the one screen that most needed the record
  // showed the imposter, and the real bid appeared nowhere). On a
  // revealed page the record shows the RECORD: an unsent bid draft
  // standing beside a standing bid is handed back in the banner
  // (the unseatedBanner's safekeeping precedent) and the editor
  // reverts to the committed words. The predicate is STATE, not a
  // witnessed flip — and the handling erases the state it fires on
  // (prune + revert), so it speaks exactly once and covers the
  // live gavel, the arrival at an already-closed page, and the
  // reload identically. Quiet legs, chosen: a bidless seat's draft
  // (this copy names an official bid; a straggler's draft keeps
  // the old visible-draft-in-slot look), and an occupied banner
  // slot (the more specific news — a gavelFell refusal, say —
  // wins; the untouched state retries at the next CHANGE-ful
  // render, the fingerprint gate willing).
  const bidRecord = knownBids()[mine];
  const deadDraft = jmap('tauction-drafts:' + slug)['bid'];
  if (state.revealed && bidRecord !== undefined
      && deadDraft !== undefined && deadDraft !== bidRecord
      && $('banner').hidden) {
    banner(missedGavelBanner(deadDraft, bidRecord));
    const key = 'tauction-drafts:' + slug;
    const all = jmap(key);
    delete all.bid;
    localStorage.setItem(key, JSON.stringify(all));
    // the DOM editor is dirty with these same words (syncHot keeps
    // slot and field in step); revert it so the clean-sync renders
    // the record. On an arrival render the row isn't built yet —
    // nothing to revert, and the born editor syncs clean.
    const t = rowNodes[mine];
    const ed = t === undefined
      ? null : t.querySelector('.rebid textarea');
    if (ed) ed.value = ed.defaultValue;
  }

  // The padlock is the reveal button: pressable (and pulsing) only
  // once everyone on the roster — at least two people — has bid.
  // "missing" lists actual roster members without bids, and the tip
  // NAMES them (you tagged as you, Oxford comma at three); a roster
  // below two is a separate, dominating blocker (no amount of bidding
  // unlocks a solo auction), so the tip names THAT then instead.
  const missing = seats.filter(
    (s) => !bidView().some((b) => b.usid === s.usid));
  const roll = missing.map((s) =>
    s.snym + (s.usid === mine ? youTag : ''));
  const listed = roll.length <= 2 ? roll.join(' and ')
    : roll.slice(0, -1).join(', ') + ', and ' + roll[roll.length - 1];
  const ready = !state.revealed && seats.length >= 2
    && missing.length === 0;
  // pressable exactly when ready — the armed dress keys off
  // :not(:disabled), one derivation the stylesheet owns; once
  // revealed the button yields its slot to the Closed stamp (CSS,
  // off #status.revealed) and the visible stamp is the screen
  // reader's truth too
  $('reveal').disabled = !ready;
  // the tip explains the GRAY, nothing else: an armed button's
  // REVEAL! is its own offer (dreev killed the redundant 'Reveal
  // bids') and the Closed stamp its own receipt — and the visible
  // label is the accessible name. Since the 2026-12-01 round the tip
  // also prints as the gray button's caption (CSS off data-tip), so
  // dropping it drops both; data-tip alone, never setTip's aria-label,
  // so the printed REVEAL! stays in the spoken name (label in name).
  if (ready || state.revealed) {
    $('reveal').removeAttribute('data-tip');
  } else {
    $('reveal').setAttribute('data-tip',
      seats.length === 0 ? needTwoTip
      : seats.length === 1 ? needOneMoreTip
      : waitingTip(listed));
  }

  // the tab wears the auction's name and its state of play (the
  // ruled glyph quadruple), so a row of tauction tabs is legible —
  // and calls you back — without clicking through
  document.title = tabTitle(
    titleGlyph(seats, bidView(), state.revealed, mine), slug);

  // no row is you yet: the you-star perches on the + row instead, so
  // the legend's ★ always has a referent
  box.classList.toggle('unclaimed', mine === '');

  // Once revealed, the + row retires (CSS, off .revealed) and this
  // stamp takes its place (ingest asserts tfin is empty-or-ISO, so no
  // legacy branch is needed here)
  $('closed').textContent = state.revealed
    ? closedLine(closedStamp(state.tfin)) : '';
  // THE INCARNATION DECK (dreev 2026-08-10, superseding the text
  // links): wordless spotify-style transport on the tombstone
  // line — \u2039 one incarnation older, \u203a one newer (the
  // live page is the timeline's end), \u00bb jump to the live
  // page. All derived from (arcs, own N): \u2039 = greatest N
  // below mine, \u203a = least N above mine or the live page when
  // none, \u00bb = the base. A family of ONE renders nothing (the
  // empty-slot convention); within a family, an arrow with no
  // target GRAYS, tip explaining — the nav keeps gray-don't-
  // suppress (dreev's closed-page exception covers the record's
  // controls, not navigation). Search rides every hop (setPath
  // convention). The dataset.key guard is node stability (the
  // descview pattern).
  const base = slug.replace(ARCHIVE_RE, '');
  const myN = base === slug ? Infinity
    : Number(slug.slice(base.length + '-archive'.length));
  const below = state.arcs.filter((n) => n < myN);
  const above = state.arcs.filter((n) => n > myN);
  const deck = state.arcs.length === 0 ? [] : [
    ['\u2039', below.length === 0 ? ''
      : base + '-archive' + below[below.length - 1], arcPrevTip],
    ['\u203a', myN === Infinity ? ''
      : above.length === 0 ? base : base + '-archive' + above[0],
     arcNextTip],
    ['\u00bb', base === slug ? '' : base, arcJumpTip],
  ];
  const deckKey = JSON.stringify(deck);
  if ($('evergreen').dataset.key !== deckKey) {
    $('evergreen').dataset.key = deckKey;
    $('evergreen').replaceChildren(...deck.map(([glyph, t, tip]) => {
      const b = el('button', 'arc', glyph);
      b.type = 'button';
      b.disabled = t === '';
      b.dataset.to = t;
      setTip(b, tip);
      b.addEventListener('click', () => {
        location.href = '/' + b.dataset.to + location.search;
      });
      return b;
    }));
  }
  const known = knownBids();
  const byPid = umap();
  bidView().forEach((b) => { byPid[b.usid] = b; });
  // Placing a bid locks the who-you-are radio: no switching rows, no
  // releasing — permanently, since your bid never unlists (trying
  // this per dreev)
  const locked = mine !== '' && byPid[mine] !== undefined;
  const nextSeen = umap();

  // Keyed reconcile: every usid keeps its living row node for its whole
  // life, so a mid-gesture click (mousedown and mouseup need the same
  // node) or a focused editor can never be destroyed by a render. New
  // rows are built once (structure + listeners), then idempotently
  // synced; vanished rows are removed; survivors move only if the order
  // really changed (essentially never — insertion order is stable).
  const tiles = $('tiles');
  const keep = umap();
  let cursor = null;  // the previous row in the desired order
  seats.forEach((seat) => {
    const b = byPid[seat.usid];
    let t = rowNodes[seat.usid] || buildRow(seat.usid);
    keep[seat.usid] = t;
    updateRow(t, seat, b, mine, known, locked);
    if (t.parentElement !== tiles || t.previousElementSibling !== cursor) {
      tiles.insertBefore(t, cursor ? cursor.nextElementSibling
                                   : tiles.firstElementChild);
    }
    cursor = t;
    nextSeen[seat.usid] = b === undefined ? undefined : b.tmod;
  });
  // sweep strays: vanished rows, other auctions' rows
  [...tiles.children].forEach((c) => {
    if (keep[c.dataset.usid] !== c) c.remove();
  });
  rowNodes = keep;
  seen = nextSeen;

  // A failed add response may conceal a successful write. Its retry
  // words retire only when the recovered roster proves that label
  // landed; otherwise they stay hot for retrying.
  const addInput = $('roster-input');
  const recoveredAdd = seats.find(
    (s) => s.snym === addInput.dataset.retryName);
  if (recoveredAdd !== undefined && addInput.value === recoveredAdd.snym) {
    addInput.value = '';
    delete addInput.dataset.retryName;
  }

  // On your first sight of an auction still waiting on your bid, the
  // caret lands in your editor: the blinking cursor IS the type-here
  // signal (no placeholder words, no pulse). One attempt per auction,
  // and only from an idle page — never stealing focus from a field
  // the user is in, and never re-grabbing it mid-session.
  if (!adopted) {
    const editor = tiles.querySelector(
      '.tile.mine:not(.has-bid) .rebid textarea');
    if (editor && document.activeElement === document.body) editor.focus();
  }

  // a render can retitle (or remove) the very host the open tip
  // describes — the tip follows the truth without waiting for the
  // pointer to move
  showTip();
  sweepHot();
}

// The reveal ceremony: the gavel returns for one mighty ceremonial
// stroke — long slow overhead windup, dramatic pause, STRIKE — and at
// the moment of impact the card quakes, a rubber stamp slams
// down, and confetti flies from the point of impact. One shot, wholly
// self-cleaning, and skipped for reduced-motion folks (a still frame
// of falling paper is just litter).
const FETE_MS = 5000;   // stamp + ceremony class linger this long
const STRIKE_MS = 850;  // when the mallet lands (63% of gavel-verdict)
const ECHO_MS = STRIKE_MS + 600;  // when the jackpot answers the strike
const CONFETTI_TICKS = 2000;  // piece lifetime in frames (calpuz's)
function celebrate() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const box = $('status');
  // THE SCHELLING JACKPOT (disclosed if): the help copy invites
  // playing Schelling's coordination game, and every-revealed-bid-
  // identical is that game won — the ceremony says so (the stamp)
  // and shows it (the convergence, below). Exact string equality;
  // two bids minimum (which reveal guarantees).
  const bids = state.bids || [];
  const consensus = bids.length >= 2
    && bids.every((b) => b.xbid === bids[0].xbid);
  // prestrike holds the 🔒 (CSS) until the mallet lands, so the 🎉
  // flip, glow, quake, SOLD, and money all land on the strike's one
  // beat (dreev lined them up) — the bids themselves unmask at the
  // render, information ahead of fanfare
  box.classList.add('ceremony', 'prestrike');
  const fete = el('div', 'fete');
  fete.setAttribute('aria-hidden', 'true');
  fete.append(el('span', consensus ? 'stamp consensus' : 'stamp',
                 consensus ? consensusStamp : stampCopy));
  box.append(fete);
  // The confetti is money (dreev's set: dollars, yen, pounds, coins,
  // the scales of justice) on REAL physics: vendored canvas-confetti
  // (v1.9.3, the library and burst recipe — counts, velocities,
  // gravities, stagger — lifted from dreev's calpuz). The library
  // owns its own fixed whole-viewport canvas on <body>. Currency
  // signs bake in the theme's money green; the emoji keep their own
  // colors.
  const green = getComputedStyle(document.documentElement)
    .getPropertyValue('--ok-fg').trim();
  const money = moneyGlyphs.map((g) =>
    confetti.shapeFromText({ text: g, scalar: 2, color: green }));
  // zIndex 5: above the page, BELOW the tooltips' 6 — a summoned tip
  // outranks even the party (the canvas lingers ~30s while stray
  // pieces time out, and money falling across a tooltip read as the
  // tips-behind-things bug to dreev)
  const fire = (opts) => confetti(Object.assign(
    { shapes: money, scalar: 2, ticks: CONFETTI_TICKS, zIndex: 5 },
    opts));
  // one burst, straight off the gavel's sound block — the point of
  // impact (dreev pared back calpuz's side cannons and topper; the
  // SPEED stays calpuz's). Clamped viewport fractions: a scrolled-
  // away gavel still rains on you.
  const block = box.querySelector(':scope > .gavel .block')
    .getBoundingClientRect();
  const ox = Math.min(Math.max(
    (block.left + block.width / 2) / innerWidth, 0), 1);
  const oy = Math.min(Math.max(
    (block.top + block.height / 2) / innerHeight, 0), 1);
  setTimeout(() => {  // the strike is the launch, and the beat drop
    box.classList.remove('prestrike');
    fire({ particleCount: 130, spread: 85, startVelocity: 55,
           gravity: 0.9, origin: { x: ox, y: oy } });
  }, STRIKE_MS);
  // The jackpot's echo: the side cannons dreev pared back RETURN for
  // this one moment — one per viewport corner, each aimed pixel-true
  // (aspect-ratio corrected; confetti's 90° is straight up) at the
  // very point of impact. A Schelling point is a focal point, so the
  // money literally CONVERGES on one.
  if (consensus) {
    setTimeout(() => {
      [[0, 0], [1, 0], [0, 1], [1, 1]].forEach(([cx, cy]) => {
        fire({ particleCount: 45, spread: 18, startVelocity: 65,
               gravity: 0.7, origin: { x: cx, y: cy },
               angle: Math.atan2((cy - oy) * innerHeight,
                                 (ox - cx) * innerWidth)
                 * 180 / Math.PI });
      });
    }, ECHO_MS);
  }
  setTimeout(() => {
    fete.remove();
    box.classList.remove('ceremony');
  }, FETE_MS);
}

// One-time structure + listeners for a row. The usid is the key: it
// never changes for a living node — not even across renames — so
// these closures stay valid for the node's whole life. Everything
// mutable (the label included) is synced in updateRow.
function buildRow(usid) {
  const t = el('div', 'tile');
  t.dataset.usid = usid;
  // one solid glyph for every star: CSS draws it hollow (outline)
  // until .selected fills it gold — a real radio button, and a tab
  // stop like every control (keyboard users must be able to claim)
  const star = el('button', 'tu', '★');
  star.type = 'button';
  star.addEventListener('click', () => toggleTu(usid));
  const nameEl = buildNameField(usid);  // form.rename: the bordered
                                       // cell + its .gorow below
  const bidEl = el('div', 'tile-bid');
  // The empty bid box of a takeable row is where dreev's hallway
  // tester kept tapping ("clicking on this box doesn't work"), so it
  // works: while you are NOBODY, tapping it claims the seat and
  // readies the editor — same deal as the star, and the intent is
  // just as unambiguous. Disclosed ifs: only for the unclaimed
  // (misclicks must not switch a claimed identity), only on open
  // rows (a takeover is a deliberate STAR tap, never a stray cell
  // tap — the .taken check keeps the cell's pre-takeover reach),
  // only while bidless (a slot, not a card).
  bidEl.addEventListener('click', () => {
    if (myUsid() === '' && !t.querySelector('.tu').disabled
        && !t.querySelector('.tu').classList.contains('taken')
        && !t.classList.contains('has-bid')) {
      toggleTu(usid);
    }
  });
  // the tip is computed on entry, not at render: its "3m ago" ages must
  // be hover-fresh, and render stays idempotent (no clock in the DOM)
  // mouseover, not mouseenter: it must fire BEFORE the document-level
  // mouseover that shows the singleton tip (target phase precedes the
  // bubble), so the tip always reads a fresh attribute
  bidEl.addEventListener('mouseover', () => {
    bidEl.setAttribute('data-tip', bidTip(usid));
  });
  // × removes the whole row from the roster — grayed out once a bid is
  // in, because a sealed bid is never deletable (its tip is bid-state-
  // dependent, so updateRow owns it)
  const x = el('button', 'x', '×');
  x.type = 'button';
  x.addEventListener('click', () => {
    // the × only lives on bidless rows (a bid protects its seat, and
    // the server refuses removing a bidder outright), so removal is
    // a plain optimistic delete
    seats = seats.filter((z) => z.usid !== usid);
    queueOp({ action: 'remove', slug: slug, usid: usid });
  });
  t.append(star, nameEl, bidEl, x);
  return t;
}

// The bid cell's content comes in three kinds; swapped wholesale when
// the kind changes, synced in place otherwise
function buildBidContent(kind, usid) {
  if (kind === 'editor') {
    const form = el('form', 'rebid');
    // A TEXTAREA, not an input, so a long bid can WRAP and its box
    // grow to hold it (field-sizing in style.css) — while typing,
    // and in the frozen record after the reveal (your own row keeps
    // its editor forever). Bids are MULTILINE (dreev's ruling):
    // Enter commits (42⏎ is sacred), Shift+Enter breaks the line,
    // and a pasted newline stays a newline. Mobile's return key
    // still means send (enterkeyhint); phone newlines arrive by
    // paste.
    const editor = el('textarea');
    editor.rows = 1;
    editor.autocomplete = 'off';
    // the mobile return key names the deed
    editor.setAttribute('enterkeyhint', 'send');
    // No maxLength clamp (dreev: "i don't like how it abruptly cuts
    // me off"): no keystroke is ever eaten. The 160-char limit OBJECTS
    // instead — the ring here, live (which also withdraws the empty-
    // bid objection on the next keystroke, as before), and the words
    // at submit (placeBid's refusal).
    editor.addEventListener('input', () => {
      editor.classList.toggle('error', overlong(editor.value));
    });
    // Enter means SEND, routed through the form's one submit funnel
    // below (a textarea gets no implicit form submission). Disclosed
    // if: shiftKey exempts the keystroke — Shift+Enter falls through
    // to the browser's own newline insertion.
    editor.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey) return;
      e.preventDefault();
      form.requestSubmit();
    });
    form.append(editor);
    // SUBMIT AS <snym> (dreev's copy), on duty while the field is
    // hot: the deliberate gesture for fingers, as Enter is for
    // keyboards — clicking/tapping away commits NOTHING. It rides
    // the .gorow BELOW the words (dreev: "i don't think i like
    // these save/submit buttons beeing inside the field"). The
    // label is DATA (it names the seat), so updateRow syncs it like
    // the row's every other mutable — nothing to set here.
    const go = el('button', 'go');
    go.type = 'submit';
    const row = el('div', 'gorow');
    row.append(go);
    form.append(row);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      placeBid(usid, form);
    });
    return form;
  }
  if (kind === 'card') {
    const card = el('span', 'bid-card');
    card.append(el('span', 'bid-text'));
    return card;
  }
  // an empty card holds the space where their bid will land (the nbsp
  // gives it a text line's height)
  return el('span', 'bid-card slot', ' ');
}

// Idempotently sync a row node to the current state: same state in,
// same DOM out, whatever the node rendered before (a property qual
// holds this to a fresh build, byte for byte).
function updateRow(t, seat, b, mine, known, locked) {
  const usid = seat.usid;
  const stamp = b === undefined ? undefined : b.tmod;
  const bcount = b === undefined ? 0 : b.bcount;
  // the label is data, not a key: it syncs like any other mutable
  // (dataset.snym rides along for humans reading the DOM and quals)
  t.dataset.snym = seat.snym;
  // Every row leads with its star, a radio for who-you-are: hollow =
  // open, filled = claimed by a rival device, gold fill = you. A
  // BIDLESS filled star stays LIVE (a device that loses its uuid —
  // it happens — must be able to retake its own seat): a claim is a
  // consistency marker, not auth — a tap TAKES the seat, last write
  // wins, honor system. THE BOND (dreev's ruling, 2026-08-14): the
  // first bid to land binds its seat to the device that placed it,
  // so a rival's bound star is DEAD, not merely filled — and the
  // server refuses what a stale tap still asks. Clicking your own
  // lit star releases you to nobody. Once YOUR bid is in, the whole
  // radio locks.
  const holder = state.claims[usid];
  const star = t.querySelector('.tu');
  // a rival's REGISTERED claim fills the star in (hollow = open,
  // filled = claimed by someone else, gold = you)...
  const rival = holder !== undefined && holder !== DVID;
  // revealed: identity is part of the frozen record, like the names;
  // bound to a rival: the bond's client face (the claims map is
  // bond-aware — the server derives it from the standing bid's dvid
  // — so rival-with-a-bid IS bound-to-a-rival)
  star.disabled = locked || state.revealed
    || (rival && stamp !== undefined);
  star.setAttribute('aria-label', '@' + seat.snym);
  star.setAttribute('aria-pressed', String(usid === mine));
  star.classList.toggle('selected', usid === mine);
  star.classList.toggle('taken', rival);
  // ...and its tip names the claimant's anym when they reported one
  // (dreev's ask — the one cause-flavored branch in the tip logic);
  // everything else stays a pure function of (pressable, whose).
  // A rival's claim comes in two strengths, and the words say which
  // (dreev's item 6, 2026-08-14): TENTATIVE while bidless — one tap
  // still takes the seat — and plain claimed-by once their bid
  // bound it, which is the same condition that killed the star.
  // Every blub wears its akas the same way (dreev 2026-08-15: the
  // names that device bid under elsewhere, server-derived — see
  // withAkas): a rival's are the record's list for the seat's holder,
  // yours are the record's list for this device (myAkas) — "you"
  // reads exactly like "someone", his item 9.
  star.setAttribute('data-tip',
    usid === mine
      ? (star.disabled ? lockedTip(withAkas(ANYM, myAkas()))
                       : disclaimTip(withAkas(ANYM, myAkas())))
      : rival && state.anyms[usid]
      ? (stamp === undefined
           ? tentativeTip(withAkas(state.anyms[usid], state.akas[usid]))
           : claimedByTip(withAkas(state.anyms[usid], state.akas[usid])))
      : (star.disabled ? tooLateTip
                       : claimTip(withAkas(ANYM, myAkas()))));

  t.classList.toggle('has-bid', stamp !== undefined);
  t.classList.toggle('mine', usid === mine);
  // names freeze at the gavel, like bids (dreev: a post-close rename
  // could swap around who bid what) — grayed, never suppressed
  const nameInput = t.querySelector('.rename input');
  nameInput.disabled = state.revealed;
  nameInput.setAttribute('aria-label', '@' + seat.snym);
  // the label under never-clobber: sync unless mid-edit (a rename is
  // a plain optimistic op now — no transactions, nothing to lock)
  // Exact server agreement also settles an uncertain write whose
  // response was lost, without clobbering different newer typing.
  if (nameInput.value === seat.snym) {
    nameInput.defaultValue = seat.snym;
    nameInput.classList.remove('error');
  } else if (nameInput !== document.activeElement
             && nameInput.value === nameInput.defaultValue) {
    nameInput.value = seat.snym;
    nameInput.defaultValue = seat.snym;
  }
  // one-shot shimmer; a reused node needs the remove-reflow-add dance
  // so back-to-back re-bids restart the animation
  const shimmer = seen[usid] !== undefined && seen[usid] !== stamp;
  if (shimmer && t.classList.contains('updated')) {
    t.classList.remove('updated');
    void t.offsetWidth;
  }
  t.classList.toggle('updated', shimmer);
  // phase-lock breathe to the wall clock (period must match the CSS 3s)
  // so a freshly built row doesn't restart the fade mid-cycle; a reused
  // breathing row keeps its running animation untouched
  if (stamp !== undefined) t.style.animationDelay = '';
  else if (t.style.animationDelay === '') {
    t.style.animationDelay = -(Date.now() % 3000) + 'ms';
  }

  const bidEl = t.querySelector('.tile-bid');
  const kind = usid === mine ? 'editor'
    : stamp !== undefined ? 'card' : 'slot';
  let content = bidEl.firstElementChild;  // null on a fresh row
  if (!content || content.dataset.kind !== kind) {
    const fresh = buildBidContent(kind, usid);
    fresh.dataset.kind = kind;
    if (content) content.replaceWith(fresh);
    else bidEl.prepend(fresh);
    content = fresh;
  }
  // One sheet of shadow per re-submission, UNCAPPED (dreev, per ZOI:
  // zero, one, or infinity — never three): heavy revisers wear their
  // pile, and that's the disinducement. Each sheet = a fill ring + an
  // outline ring stepping 2px down-right; var(--lift) rides along.
  const sheets = [];
  for (let i = 1; i < bcount; i++) {
    sheets.push(2 * i + 'px ' + 2 * i + 'px 0 -1px var(--ok-bg)',
                2 * i + 'px ' + 2 * i + 'px 0 0 var(--ok-fg)');
  }
  const stackShadow = sheets.concat('var(--lift)').join(', ');
  // the sheets are INK the flex gap cannot see: hand the row back
  // exactly the spread they eat, so the gutter below a stacked card
  // stays the same row gap however tall the pile grows (ZOI: the
  // count is uncapped, so the compensation must scale with it).
  // Reported as a CSS variable, not a margin: on YOUR row the pop
  // already inks 4px below the box, and the sheets only reach past
  // it from the third bid on — so the stylesheet, which owns the
  // pop, takes the max of the two reaches in one place (--stack).
  // Handing both back as margins ADDED ink that visually overlaps
  // (dreev's third squish look, 2026-08-15).
  const stackReach = bcount > 1 ? 2 * (bcount - 1) + 'px' : '0px';
  if (kind === 'editor') {
    const editor = content.querySelector('textarea');
    // the gavel drop is a bright line: your bid stays readable in
    // your own editor, but the field goes dead at the reveal — and a
    // half-typed revision just STAYS, visibly unsent beside its
    // grayed SUBMIT (no phantom auto-submit)
    editor.disabled = state.revealed;
    editor.setAttribute('aria-label', yourBidWord);
    const bidGo = content.querySelector('.go');
    // the pill names the seat it commits as, tracking renames
    bidGo.textContent = submitCopy(seat.snym);
    bidGo.disabled = state.revealed;
    if (state.revealed) bidGo.setAttribute('data-tip', tooLateGoTip);
    else bidGo.removeAttribute('data-tip');
    // className rebuilt wholesale (as ever — the transient commit
    // pulse rides out on this cleanup), then the overlong objection
    // recomputed: a LIVE ring must survive a change-ful render
    editor.className = stamp === undefined ? 'bid-slot' : 'bid-card';
    editor.style.boxShadow = stamp === undefined ? '' : stackShadow;
    editor.style.setProperty('--stack',
      stamp === undefined ? '0px' : stackReach);
    // never clobber what the user is typing: leave a focused or dirty
    // editor alone (a draft = live value differs from defaultValue)
    if (editor !== document.activeElement
        && editor.value === editor.defaultValue) {
      const baseline = known[usid] === undefined ? '' : known[usid];
      editor.value = baseline;
      editor.defaultValue = baseline;
      // ...and a stored draft comes home at any CLEAN sync — the
      // editor's birth included, whenever that is: arrival, a
      // claim, a re-claim after release. A committed or Escaped
      // draft was pruned from the store, so nothing stale returns.
      const draft = jmap('tauction-drafts:' + slug)['bid'];
      if (draft !== undefined && draft !== baseline) {
        editor.value = draft;
      }
    }
    editor.classList.toggle('error', overlong(editor.value));
  } else if (kind === 'card') {
    // a received bid is a card; each re-submission stacks a sheet
    // behind it (visual depth caps at 3; the counter stays exact)
    const sealed = known[usid] === undefined;
    content.className = 'bid-card';
    content.style.boxShadow = stackShadow;
    content.style.setProperty('--stack', stackReach);
    const text = content.firstElementChild;
    text.className = sealed ? 'bid-text masked' : 'bid-text';
    text.textContent = sealed ? MASK : known[usid];
  }
  // a bid protects its seat: the × grays the moment a bid is in
  // (and the server refuses the removal outright if a race slips
  // one past); the gavel's retirement of every × is wholly CSS's
  // (#status.revealed), not a second condition here
  const frozen = stamp !== undefined;
  const x = t.querySelector('.x');
  x.disabled = frozen;
  setTip(x, frozen ? tooLateRemoveTip(seat.snym)
                   : removeTip(seat.snym));
}

// Render a small, safe markdown subset to HTML. Escape-first: the
// raw text is entity-escaped before any markup applies, so nothing an
// author writes can smuggle live HTML in — only OUR transforms emit
// tags, and link hrefs must be http(s), so javascript: links never
// become links at all. Covers # through ###### headings, **bold**
// and __bold__, *italic* and _italic_ (underscores never intraword
// — the eat-the-richtext dialect, dreev 2026-08-10), `code`,
// [text](url "title"), - and 1. lists, > quotes, --- rules, and
// blank-line paragraphs (single newlines are <br>s).
// LINE-wise (dreev 2026-08-01, replacing blank-line-block atomicity
// that read normally-typed markdown — a heading right atop its list
// — as one literal paragraph): each line is classified once,
// consecutive same-kind lines group into one element, and blank
// lines only separate paragraphs.
function mdRender(md) {
  const esc = md.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // Code spans are LITERAL, so they're stashed behind placeholders
  // while the other transforms run (`*x*` must not italicize) and
  // restored after — which also lets a code span label a link.
  // LINKS stash too (since the underscore dialect, 2026-08-10):
  // URLs are full of underscores, so anchors must be built and
  // sheltered before the emphasis arms run. Known trade: emphasis
  // markers inside link TEXT stay literal. The placeholder is
  // unforgeable: the escape pass left no raw '<' in the text, and
  // emitted tags never put two in a row.
  // Emphasis speaks BOTH dialects (dreev, matching his
  // eat-the-richtext editor, whose Turndown emits _underscores_):
  // **x**/__x__ embolden, *x*/_x_ italicize — but underscores
  // never intraword (snake_case stays literal), per CommonMark.
  const inline = (s) => {
    const stash = [];
    // a stashed construct may CONTAIN an earlier placeholder (a
    // code span labeling a link), and the final unstash pass never
    // re-scans its own replacements — so nesting resolves at push
    const unstash = (t) => t.replace(/<<(\d+)>>/g, (_, i) => stash[i]);
    return s
      .replace(/`([^`]+)`/g, (_, c) =>
        '<<' + (stash.push('<code>' + c + '</code>') - 1) + '>>')
      .replace(
        /\[([^\]]+)\]\((https?:\/\/[^\s)]+)(?: &quot;([^&]*)&quot;)?\)/g,
        (m, txt, url, title) => '<<' + (stash.push('<a href="' + url
          + '" target="_blank" rel="noopener"'
          + (title === undefined ? '' : ' title="' + unstash(title)
            + '"')
          + '>' + unstash(txt) + '</a>') - 1) + '>>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(?<![A-Za-z0-9_])__([^_]+)__(?![A-Za-z0-9_])/g,
        '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(/(?<![A-Za-z0-9_])_([^_]+)_(?![A-Za-z0-9_])/g,
        '<em>$1</em>')
      .replace(/<<(\d+)>>/g, (_, i) => stash[i]);
  };
  // The grammar's dispatch: one kind per construct. Blank lines are
  // a kind too — their runs render as NOTHING, never <p></p>, so an
  // empty record leaves the pane truly :empty (the empty-state CSS
  // keys on it).
  const kind = (l) =>
    l.trim() === '' ? 'blank'
      : /^#{1,6} /.test(l) ? 'h'
      : /^\s*(-{3,}|\*{3,})\s*$/.test(l) ? 'hr'
      : /^\s*[-*] /.test(l) ? 'ul'
      : /^\s*\d+[.)] /.test(l) ? 'ol'
      : /^\s*&gt; ?/.test(l) ? 'quote'
      : 'p';
  const runs = [];  // consecutive same-kind lines, grouped
  let run = null;
  esc.split('\n').forEach((l) => {
    const k = kind(l);
    // every kind groups — the one-line constructs (h, hr) emit per
    // line below, so grouping is byte-neutral for them
    if (run !== null && run.kind === k) {
      run.lines.push(l);
      return;
    }
    run = { kind: k, lines: [l] };
    runs.push(run);
  });
  const items = (ls, marker, tag) => '<' + tag + '>' + ls.map((l) =>
    '<li>' + inline(l.replace(marker, '')) + '</li>').join('')
    + '</' + tag + '>';
  const emit = {
    blank: () => '',
    hr: (ls) => '<hr>'.repeat(ls.length),
    h: (ls) => ls.map((l) => {
      const m = l.match(/^(#{1,6}) (.*)$/);
      return '<h' + m[1].length + '>' + inline(m[2])
        + '</h' + m[1].length + '>';
    }).join(''),
    ul: (ls) => items(ls, /^\s*[-*] /, 'ul'),
    ol: (ls) => items(ls, /^\s*\d+[.)] /, 'ol'),
    quote: (ls) => '<blockquote>' + inline(ls.map((l) =>
      l.replace(/^\s*&gt; ?/, '')).join('<br>')) + '</blockquote>',
    p: (ls) => '<p>' + inline(ls.join('<br>')) + '</p>',
  };
  return runs.map((r) => emit[r.kind](r.lines)).join('');
}

// "2026-07-16 13:01 Thu" — dreev's exact Closed-line format, in the
// viewer's local time
// (deliberately local, and with no zone marker: two viewers in
// different zones see different wall-clock text for the same tfin
// instant — the line is for reading in place, not for quoting
// across timezones)
function closedStamp(iso) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ' ' + day;
}

// Compact age for the bid-cell tooltip: 20s, 3m, 2h, 5d (floored; a
// client clock behind the server's floors to 0s rather than going weird)
function ago(iso) {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}

// The bid cell's tooltip: WHEN a bid came in. Two cases: submitted
// once ("your" on your own row) and resubmitted (first vs latest
// submission times, same wording for every row) — plus the bidless
// cell, which says nothing at all (dreev's mobile report, 2026-08-11:
// "Awaiting bid..." parked under every thumb that touched an empty
// cell). A tip is HELD readable until the next tap on purpose — the
// star's tap-tip depends on it — so the lifetime was never the bug;
// hosting a tip with nothing to say was. The empty card already holds
// the space where the bid will land and the padlock's tip names every
// straggler, so the cell keeps its counsel: '' takes showTip's
// existing nothing-to-say leg, the one the REVEAL button walks at the
// gavel.
function bidTip(usid) {
  const b = bidView().find((x) => x.usid === usid);
  if (b === undefined) return '';
  if (b.bcount === 1) {
    return submittedTip(usid === myUsid() ? yourBidWord : bidWord,
                        ago(b.tini));
  }
  return resubmittedTip(ago(b.tini), ago(b.tmod));
}

// The name is a live text field, like the + row's: click in and type.
// Enter or SAVE commits the rename; Escape restores it. The
// usid is the row's key, so a rename never re-keys a living node —
// updateRow syncs the label under never-clobber like any field.
function buildNameField(usid) {
  const form = el('form', 'rename');
  // the bordered person cell is the form's FIRST LINE; the .gorow
  // hangs below the box (dreev: a SAVE inside the field's own
  // border still reads as inside the field)
  const box = el('div', 'tile-name');
  box.append('@');
  const input = el('input');
  input.autocomplete = 'off';
  // the mobile return key names the deed
  input.setAttribute('enterkeyhint', 'done');
  input.addEventListener('input', () => {
    const v = sanSnym(input.value);
    if (v !== input.value) input.value = v;
    // one toggle serves both: past 20 the ring is live, and any
    // acknowledged objection (taken, refused) clears on the next
    // keystroke, as before
    input.classList.toggle('error', overlongName(v));
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    commitRename(usid, input.value, input);
  });
  box.append(input);
  form.append(box);
  // A snym commits on BLUR (dreev's commit taxonomy:
  // a name is a cheap idempotent label edit — clobber-tolerant,
  // trivially redone — so it alone gets save-on-blur backness; bids,
  // blub, and auction name keep deliberate gestures, and the + row
  // keeps its explicit commit because a stray blur must not MINT a
  // seat). Escape still means never-mind: its revert lands BEFORE
  // the blur, which then finds a clean field and commits nothing —
  // no exemption needed.
  input.addEventListener('blur', () => {
    commitRename(usid, input.value, input);
  });
  return form;
}

// Fix a typo'd name — anyone may, honor system, like all roster
// edits. A rename is a LABEL EDIT on a fixed identity (the usid), so
// it is just an optimistic op like any other: no transactions, no
// rollback snapshots, no re-keying of bids or memory (the server is
// asked about usids, so it can never be asked to rename a name it
// never granted). Renaming onto a live
// label is refused, locally and server-side, in the same words.
function commitRename(usid, raw, field) {
  if (field.disabled) return;
  const to = sanSnym(raw);
  // the length objection: refused before the wire, in the server's
  // words, the draft kept for trimming
  if (overlongName(to)) {
    banner(snymTooLongBanner);
    field.classList.add('error');
    return;
  }
  const seat = seats.find((s) => s.usid === usid);
  // nothing usable, or nothing changed: the field reconciles to the
  // newest accepted label (which may have moved under a focused field)
  if (seat === undefined || !to
      || field.value === field.defaultValue || to === seat.snym) {
    const accepted = seat === undefined ? field.defaultValue : seat.snym;
    field.value = accepted;
    field.defaultValue = accepted;
    field.classList.remove('error');
    syncHot(field);
    return;
  }
  if (seats.some((s) => s.snym === to && s.usid !== usid)) {
    banner(nameTakenBanner);
    field.classList.add('error');  // the problem is THIS field
    return;
  }
  const from = seat.snym;  // the committed label, for the bounce path
  seat.snym = to;  // the optimistic label; server truth re-adopts
  // the baseline follows the optimistic label at once — committed is
  // committed the moment you commit it, not when the server settles
  // (a settle-time baseline left a window where a second commit's
  // snap-back path repainted the OLD name)
  field.defaultValue = to;
  syncHot(field);
  flashCommit(field);
  // a server-side refusal (a stale-roster race the local guard can't
  // see): the draft comes back DIRTY — your text, red, the committed
  // label as baseline, SAVE standing — while the recovery snapshot
  // restores the row's label itself (the blub bounce's recipe)
  // the settles close over `field` itself: keyed reuse means a
  // living usid's field node never changes, so flash and settle
  // pair on the same node by construction (a fresh lookup could
  // mispair with a rebuilt row on the ×-then-raced-bid path — a
  // settle on a detached node is a harmless no-op instead)
  queueOp({ action: 'rename', slug: slug, usid: usid, to: to },
          () => {
            settleCommit(field);  // the ride is over, either way
            // an OLD refusal must never repaint a newer name: only
            // if THIS commit still owns the baseline does the
            // refusal get to move it. Newer typing stays in place;
            // a newer commit owns a different baseline altogether.
            if (field.defaultValue !== to) return;
            field.defaultValue = from;
            field.classList.toggle('error', field.value === to);
            syncHot(field);
          },
          () => { settleCommit(field); });
}

// Claim a row as yourself, or release it if it's already yours
function toggleTu(usid) {
  if (myUsid() === usid) {
    storeMyPid('');
    queueOp({ action: 'release', slug: slug, usid: usid,
              dvid: DVID }); // only the holder can vacate the seat
  } else {
    storeMyPid(usid);
    const seat = seats.find((s) => s.usid === usid);
    if (seat !== undefined) {  // remember the label as the name HINT
      localStorage.setItem('tauction-snym', seat.snym);
    }
    staked = usid;  // the tap counts NOW (see the flying claim); the
                    // settle below clears it, either way
    queueOp({ action: 'claim', slug: slug, usid: usid,
              dvid: DVID,     // stake it: rival pages show dibs
              anym: ANYM },  // ...and who by, humanely
             // ...and only THIS stake's settle retires it: a second
             // tap mid-flight has already staked its own seat
             () => { if (staked === usid) staked = null; },
             () => { if (staked === usid) staked = null; });
  }
  const editor = $('tiles').querySelector('.rebid textarea');
  if (editor) editor.focus();
}



/* ------------------------------ actions ------------------------------- */

let bidsAloft = 0;  // submissions still flying; busy shows till zero

// THE FLYING BID (dreev's ruling, the phone's "Awaiting bid..."
// after SUBMIT): your bid counts everywhere the ledger reads bids —
// tip, card flip, ×, padlock, tab glyph — the moment you press
// SUBMIT, exactly as a roster add paints its row; the volley's
// away-tint (.busy) is what says not-yet-confirmed. One synthetic
// bidder at most (one browser, one seat; the radio locks
// mid-volley), merged by bidView and NEVER written into state: the
// chronicle and the cached snapshot stay pure server truth. Cleared
// when the volley settles, either way — a transport-dead volley
// walks the picture back truthfully, beside its banner.
let aloft = null;

// the ledger's view of the bidders: server truth plus the flying bid
function bidView() {
  if (aloft === null) return state.bidders;
  return state.bidders.filter((b) => b.usid !== aloft.usid)
    .concat([aloft]);
}

async function placeBid(usid, form) {
  const a = slug;  // closure hygiene: the request names its auction
                    // (the slug is write-once, so they never differ)
  const editor = form.querySelector('textarea');
  const bid = editor.value.trim();
  assert(usid, 'placeBid without an identity');
  // your editor only exists while myUsid() === usid, and myUsid() can
  // only ever echo localStorage — so this holds or the model is broken
  assert(myUsidStored() === usid,
    'editor identity out of sync with localStorage');
  // the seat's label rides along so a walk-on bid (re-bid after a
  // purge, mostly) can rebuild its seat server-side
  const seat = seats.find((s) => s.usid === usid);
  assert(seat !== undefined, 'placeBid without a seat');
  // a local slip gets a local objection: the field itself reddens
  // (cleared on the next keystroke); banners are for the server's news
  if (!bid) { editor.classList.add('error'); return; }
  // past the server's 160-char clamp: the same local objection, plus
  // the WORDS (a red ring alone can't say why) — in the server's
  // exact copy, so a race that slips one through reads identically.
  // The draft stays put for trimming.
  if (overlong(bid)) {
    banner(bidTooLongBanner);
    editor.classList.add('error');
    return;
  }
  // The latest effective submission is the last one sent while a
  // volley is aloft, otherwise the last one the server accepted.
  // Sending those same normalized words again changes nothing: no
  // wire call, commit pulse, busy sign, bcount, or card sheet. The
  // busy split preserves A→B→A while B flies, and lets a failed B
  // retry against the still-accepted A baseline.
  const lastBid = form.classList.contains('busy')
    ? editor.dataset.sent : editor.defaultValue;
  if (bid === lastBid) return;
  editor.dataset.sent = bid;  // this exact text is on its way
  // The editor stays HOT during flight: down to the wire you can
  // change your mind and resubmit while the last bid still flies.
  // Bids ride the op chain, so submissions land in the order you made
  // them — your last word always wins on the sheet. busy clears only
  // when the whole volley has settled (and .busy is the away-tint:
  // see flashCommit's comment).
  form.classList.add('busy');
  bidsAloft++;
  // the flying bid joins the ledger's view (see aloft above);
  // tini/bcount build on the record — or on the volley's own earlier
  // legs, so rapid resubmits stack honestly
  const base = aloft || state.bidders.find((b) => b.usid === usid);
  aloft = { usid: usid,
            tini: base ? base.tini : new Date().toISOString(),
            tmod: new Date().toISOString(),
            bcount: (base ? base.bcount : 0) + 1,
            dvid: DVID };  // a real bidder's every field, this one
                           // included: the flying bid IS this
                           // browser's, and knownBids asks
  renderStatus();
  syncHot(editor);  // the effective baseline just moved to the wire:
                    // the row closes (hot rides that same baseline)
                    // until the words diverge again
  // the radio locks the moment you commit: a mid-flight identity
  // hop would orphan the flying bid (the settle's render recomputes
  // the lock from state truth)
  $('tiles').querySelectorAll('.tu').forEach((s) => { s.disabled = true; });
  const at = startWrite();
  chainOp(async () => {
    // only the network call sits in the try: an exception downstream
    // of a SUCCESSFUL write (say, a render bug) must crash loudly, not
    // settle the same write twice via the catch (the bookkeeping
    // assert caught exactly that; chainOp's own catch banners it
    // without poisoning the chain)
    let res = null;
    try {
      res = await apiPost({ action: 'bid', slug: a, usid: usid,
                            snym: seat.snym, xbid: bid,
                            dvid: DVID,
                            anym: ANYM });
    } catch (e) {
      banner(e2153(e.message));
    }
    if (res && !res.error) {
      const mine = jmap('tauction-mybids:' + a);
      mine[usid] = bid;
      localStorage.setItem('tauction-mybids:' + a, JSON.stringify(mine));
      editor.defaultValue = bid;  // the submitted text is the new
                                  // baseline, not a draft to shield
      // ...and padding around those same words settles too: the
      // field normalizes to what was actually sent, instead of
      // sitting phantom-dirty forever beside an armed SUBMIT whose
      // press does nothing. Real newer words are
      // untouched — trim-equality is the whole test.
      if (editor.value.trim() === bid) {
        editor.value = bid;
        syncHot(editor);
      }
    }
    bidsAloft--;
    if (bidsAloft === 0) {
      form.classList.remove('busy');
      aloft = null;
      renderStatus();  // paint the walk-back NOW: a failed settle
                       // never renders, and the truthful revert must
                       // not wait for a poll (a successful settle's
                       // own ingest+render lands right behind this,
                       // same task, so no flicker)
    }
    settleWrite(res, at);
  });
}

/* ------------------------------- share -------------------------------- */

// The canonical URL of this auction: origin + slug, sans any ?api= override
function shareUrl() { return location.origin + '/' + slug; }

// QR straight onto a canvas, with the 4-module quiet zone scanners need
// (the library's own renderer omits it, which breaks scanning)
function drawQr(url, canvas) {
  const qr = qrcode(0, 'M');  // auto version, medium error correction
  qr.addData(url);
  qr.make();
  const n = qr.getModuleCount();
  const margin = 4;
  const cell = Math.max(2, Math.floor(280 / (n + 2 * margin)));
  const size = (n + 2 * margin) * cell;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';  // always light: scanners want dark-on-light
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) {
        ctx.fillRect((c + margin) * cell, (r + margin) * cell, cell, cell);
      }
    }
  }
}

// (The opener arrives here already blurred by the universal
// blur-on-activation rule in wireUp, so the dialog records BODY as
// its focus-restore target and closing leaves no stuck tooltip.)
function openShare() {
  const url = shareUrl();
  $('share-url').textContent = url;
  drawQr(url, $('qr'));
  copyIdle();  // a mid-beat close must not reopen onto Copied!
  $('share-dlg').showModal();
}

// The Copied! beat (the design-system convention — Primer,
// Shoelace, Helios): on success the button
// ITSELF is the confirmation — green, label swapped to Copied!,
// natively disabled (a status is not a clickable button) — and it
// reverts on its own beat. The role=status region echoes the words
// for screen readers, and clears with them. Banners still stick;
// this is a button's own label, not news to read.
const COPIED_MS = 2000;  // GitHub's beat
let copiedTimer = 0;
function copyIdle() {  // the resting Copy button (revert + reopen)
  $('copy').classList.remove('copied');
  $('copy').disabled = false;
  $('copy-status').textContent = '';
}
async function copyUrl() {
  try {
    await navigator.clipboard.writeText(shareUrl());
  } catch (e) {
    banner(copyFailBanner(e.message));
    return;
  }
  const b = $('copy');
  b.classList.add('copied');
  b.disabled = true;
  $('copy-status').textContent =
    b.querySelector('.copy-done').textContent;
  // a ghost beat from before a reopen must not cut a fresh one short
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(copyIdle, COPIED_MS);
}


// Roster and claim writes are row-level ops, serialized client-side so
// a burst of adds can't pile onto the server's script lock. The UI is
// optimistic (the local roster already changed) and the write flies
// SIGNLESS (dreev's no-spinners ruling: the commit
// pulse already said "yours is away", failures banner loudly, and
// drafts survive the tab — so no gray, no gavel, nothing to wait on;
// the table gray + gavel mean an untrusted PICTURE: arrival,
// transport failure, the typed-name probe, the reveal). ONE
// carve-out (dreev's option A pick, 2026-08-10): the desc save —
// the app's only rival-refusable op — wears its own pending mini
// gavel while aloft, because its optimistically painted pane IS an
// untrusted picture until the CAS ack; the table stays signless.
// Only the
// NEWEST op's snapshot is adopted — earlier ones predate later local
// edits.
let opChain = Promise.resolve();

// THE CHAIN LINK — the one way an op joins the chain: a crash
// DOWNSTREAM of a settled write (a render bug, the bad-state-shape
// assert against a version-skewed server) must stay LOUD without
// poisoning the chain. An unhandled rejection here silently ate
// every later write and left writesPending pinned above zero,
// wedging adoption for the page's whole life (the adversarial
// review's skew-window replicata, 2026-08-10). So the crash
// banners — the assert text carries its own marching orders — and
// the chain stays live for the next op.
function chainOp(fn) {
  opChain = opChain.then(fn).catch((e) => { banner(String(e)); });
}

function queueOp(body, onRefusal, onSuccess) {
  queueLazyOp(() => body, onRefusal, onSuccess);
}

function queueLazyOp(request, onRefusal, onSuccess = () => {}) {
  renderStatus();  // the optimistic paint (every page that can queue
                   // a write holds a state: virgin-seeded at birth,
                   // probe-seeded by switchAuction — the old
                   // if-(state) gate was what kept eager typing
                   // invisible on fresh pages)
  if (!configured) return;
  const at = startWrite();
  chainOp(async () => {
    let res = null;
    try {
      res = await apiPost(request());
    } catch (e) {
      banner(e2154(e.message));
    }
    if (res && !res.error) onSuccess(res);
    settleWrite(res, at, onRefusal);  // exactly once, whatever happened
  });
}

// Bookkeeping for starting any write; returns the write's birth seq
// for settleWrite's last-write-standing test
function startWrite() {
  writesPending++;
  return ++writeSeq;
}

// Every write response funnels here. Only the LAST write standing gets
// to paint — earlier responses can lack later local edits — and it
// paints directly only when it's also the newest write; otherwise (out-
// of-order settles, failures, stale slug) fetch a snapshot that's
// guaranteed to postdate everything.
// onRefusal (optional): the op's own recovery beyond the banner —
// e.g. a bounced describe turns its field red and reopens the editor
// (the banner is global; the problem is one specific field)
function settleWrite(res, at, onRefusal) {
  writesPending--;
  assert(writesPending >= 0, 'write bookkeeping went negative');
  settleSeq++;
  let refusal = null;
  if (res && res.error) {
    banner(refusalText(res.error));
    refusal = res;
    res = null;
  }
  // recovery runs for server refusals AND transport deaths alike
  // (the words must come back either way — the transport catch
  // already bannered its own weather); the refusal
  // itself rides along, null for transport, so a recovery can tell
  // a real verdict from dead wifi (the war popup needs to)
  if (res === null && onRefusal) onRefusal(refusal);
  // Disclosed if: a SUCCESSFUL settle retires stale bad news — the
  // question the banner answered is over (the durable signal, a red
  // field, stays). One of the three exits of a sticky banner.
  if (res) $('banner').hidden = true;
  if (writesPending > 0) return;
  // A refusal that CARRIES a snapshot (describe's CAS — generated
  // under the same write lock) is adopted by
  // the same last-write-standing rule as a success: the war diff
  // draws theirs from it with no recovery fetch. The error key is
  // shed first — onRefusal above already consumed it, and a stored
  // snapshot must never replay bad news.
  const snap = res || (refusal && refusal.slug ? refusal : null);
  if (snap) delete snap.error;
  if (snap && at === writeSeq) {
    ingest(snap);
    render();
  } else {
    refresh();
  }
}

// The Archive control's press (dreev's archive spec, 2026-08-09):
// the response snapshot IS the reborn fresh auction — adopted
// through the normal settle path, so the page "refreshes" into the
// next round in place, no reload. Refusals banner like any op's
// (the raced double-archive lands here, in stringles words).
function pressArchive() {
  // the standard double-submit guard (namego's precedent): archive,
  // unlike reveal, is NOT idempotent — a double click's second press
  // would refuse on the just-reborn auction and banner over a
  // success. Re-enabled on refusal (retry stays possible); on
  // success the control hides with the Closed stamp (CSS off
  // .revealed) and re-enables for its next appearance.
  $('archive').disabled = true;
  // ...and the verdict drumroll (the reveal's precedent, README
  // Next item 3): the gavel hammers over the grayed ledger until
  // the archive's own settle — a table-wide one-way op deserves
  // its wait sign
  $('status').classList.add('verdict');
  queueOp({ action: 'archive', slug: slug },
          () => { $('archive').disabled = false;
                  $('status').classList.remove('verdict'); },
          () => { $('archive').disabled = false;
                  $('status').classList.remove('verdict'); });
}

function pressReveal() {
  // (the press does NOT disable the button: the reveal is idempotent
  // server-side and rides the op chain, so a double press is a
  // harmless no-op — and disabling a focused button BLURS it in
  // real Chrome, which would eject a keyboard user at the moment
  // of their reveal. At the settle the button yields to the Closed
  // stamp; focus falls with it, its job done.)
  // the reveal is the most table-wide op there is: the big gavel
  // hammers over the grayed ledger while it round-trips — in the
  // verdict's own class, so a poll answer landing mid-flight
  // cannot cut the drumroll
  $('status').classList.add('verdict');
  const at = startWrite();
  // the reveal rides the op chain like every other write: it must
  // never overtake your own still-flying revision on the wire (your
  // clicks land in the order you made them)
  chainOp(async () => {
    let res = null;
    try {
      res = await apiPost({ action: 'reveal', slug: slug });
    } catch (e) {
      banner(e2155(e.message));
    }
    // the drumroll must fall even if the settle's ingest crashes
    // (chainOp banners it): a pinned gavel would read as poll death
    try { settleWrite(res, at); }
    finally { $('status').classList.remove('verdict'); }
  });
}


function addName() {  // returns the added seat's usid ('' if refused)
  const snym = sanSnym($('roster-input').value);
  if (!snym) {
    $('roster-input').classList.add('error');
    return '';
  }
  // the length objection: refused before the wire, in the server's
  // words, the text kept for trimming
  if (overlongName(snym)) {
    banner(snymTooLongBanner);
    $('roster-input').classList.add('error');
    return '';
  }
  const live = seats.find((s) => s.snym === snym);
  if (live !== undefined) {
    // Typing an existing name is POINTING at that row (the hallway
    // test: "maybe i type in the name i want to make a bid for?" —
    // yes): a takeable seat is taken, with the editor readied.
    // Already you = nothing to do, quietly. A held/dibsed/locked
    // seat objects: red ring, text kept for fixing — never silently
    // swallowing what you typed.
    const trow = rowNodes[live.usid];
    if (live.usid === myUsid()) {
      $('roster-input').value = '';
      return '';
    }
    // (.taken keeps the + row's pre-takeover reach: typing a HELD
    // name objects rather than usurps — takeover of a bidless seat
    // is star-only, and a BOUND seat's star is dead too)
    if (trow && !trow.querySelector('.tu').disabled
        && !trow.querySelector('.tu').classList.contains('taken')) {
      $('roster-input').value = '';
      toggleTu(live.usid);  // claims the seat and focuses the editor
      return live.usid;
    }
    $('roster-input').classList.add('error');
    return '';
  }
  $('roster-input').value = '';
  delete $('roster-input').dataset.retryName;
  const usid = crypto.randomUUID();
  seats.push({ usid: usid, snym: snym });
  // Disclosed if: a FRESH add is yours when you are nobody here yet
  // and either this browser has no name hint at all (dreev's
  // expectata: "load a new auction, add a name = i've added myself")
  // or the typed name IS your remembered name (alice, nobody yet on
  // a fresh ledger, puts her own name down — that's her; dee and evy
  // are guests). This is the usid spec's option (b): auto-claim only
  // rows you just added yourself — a matching LABEL on a row someone
  // else created proves nothing and claims nothing. Locally only: no
  // server claim is registered, so a real person claiming this seat
  // from their own device unseats the assumption cleanly; your first
  // bid stakes it for real.
  const hint = localStorage.getItem('tauction-snym');
  // myUsid(), not the raw ledger: a usid whose seat you ×ed away means
  // you are nobody here again, and re-adding your name re-latches
  if (myUsid() === '' && (hint === null || hint === snym)) {
    if (hint === null) localStorage.setItem('tauction-snym', snym);
    storeMyPid(usid);
  }
  flashCommit($('roster-input'));  // yours is away
  queueOp({ action: 'add', slug: slug, snym: snym, usid: usid },
          () => {
            settleCommit($('roster-input'));
            // the add didn't land: the typed name returns to the
            // + row for retrying — unless newer typing owns it (the
            // staleness guard every recovery wears)
            if ($('roster-input').value === '') {
              $('roster-input').value = snym;
              $('roster-input').dataset.retryName = snym;
              syncHot($('roster-input'));
            }
          },
          () => settleCommit($('roster-input')));
  return usid;
}

// Instant paint from the last-known state of this auction, grayed until
// the live fetch confirms — a page must never flash what looks like a
// confirmed-empty roster while loading
function paintCached() {
  // The page holds this slug's VIRGIN state before the cache gets a
  // say, so the optimistic paint works from the first keystroke
  // instead of waiting out the arrival GET (seconds, on live Apps
  // Script). Seeded, not ingested: no narration, no cache write,
  // and the arrival edge (adopted) stays unconsumed for the first
  // real snapshot.
  state = virginState(slug);
  const key = 'tauction-state:' + slug;
  try {
    const cached = JSON.parse(localStorage.getItem(key) || 'null');
    if (cached) { ingest(cached); render(); }
  } catch (e) {
    localStorage.removeItem(key);  // cache from an old schema: purge
  }
  $('status').classList.add('stale');
}

// A brand-new auction's truth, known without asking: the exact
// payload the server answers for a never-touched slug (claims and
// anyms already in their post-ingest umap shape). If the server's
// virgin ever grows a field, the eager-typist quals against fake-gas
// (which runs the real Code.gs) are the fence.
function virginState(a) {
  return { slug: a, exists: false, seats: [], bidders: [],
           revealed: false, tfin: '', blub: '', bver: 0,
           editors: [], arcs: [], sver: SVERMIN,
           // the one honest delta from the server's virgin answer:
           // which sheet to pulse-poll is wire truth this seed can't
           // know — and the '' is exactly what keeps the pulse gate
           // shut until a real snapshot lands
           sheet: '', wver: '0',
           claims: umap(), anyms: umap(), akas: umap(), bids: null };
}

// THE ONE OWNER of the unnamed-page freeze: five controls derive
// from slug === '', stamped at the page's only two slug moments
// (boot, and the typed name's commit) — renders never re-assert
// boot state. The pencil is DISABLED outright (the house gray
// pattern, like the stars and ×s): an editor for an auction that
// doesn't exist must be unrepresentable, keyboard included. The
// + row's post-reveal retirement is wholly CSS's
// (#status.revealed .addrow), both directions — the archive
// rebirth un-reveals it back into view with no JS hand on it.
// The nameplate's words derive here too (the 2026-12-01 round): the
// name it shows is slug itself, and body.unnamed swaps it with the
// naming card (CSS), so the two can never disagree. One provisional
// writer precedes this owner: index.html's inline cold-paint guess
// (the bare / is unnamed), which only shapes the first paint before
// app.js arrives; this function overwrites it at boot either way.
function syncNamed() {
  const idle = slug === '';
  document.body.classList.toggle('unnamed', idle);
  $('desctoggle').disabled = idle;
  $('roster-input').disabled = idle;
  $('descedit').disabled = idle;
  $('share').disabled = idle;
  $('nameplate').textContent = slug;
}

// Typed names CREATE auctions; joining an existing one is by URL or
// link only (every caller of this is the typed path — URL arrivals go
// through init). So a typed name that already has data is refused,
// and nobody stumbles into a stranger's auction by picking "pizza".
async function switchAuction(a) {
  // typed-path invariants, asserted not tolerated: commitAname
  // sends nonempty names only, and the field is disabled the moment
  // the page is named (slug is write-once)
  assert(a !== '', 'switchAuction: empty name');
  assert(slug === '', 'switchAuction: page already named "' + slug + '"');
  flashCommit($('slug'));  // yours is away: the tint rides the
                            // create probe, cleared in the finally
  $('status').classList.add('stale');  // busy while we look the name up
  $('namego').disabled = true;  // processing: the standard double-
                                // submit guard —
                                // the probe is a real round-trip
  try {
    const res = await apiGet({ action: 'state', slug: a });
    // the user kept typing: a newer probe owns the field now
    if (a !== sanAname($('slug').value)) return;
    if (res.error) { banner(refusalText(res.error)); return; }
    assertState(res);
    if (res.exists) {
      linkBanner(auctionExistsBanner('/' + a));
      return;
    }
    slug = a;
    setPath(slug);
    $('slug').defaultValue = a;  // the committed baseline...
    $('slug').disabled = true;   // ...and NAMES ARE CHOSEN ONCE
                                  // (dreev): the field's one job is
                                  // done; the URL is the navigation
    // (the naming card retires here and the name stands as the
    // nameplate, which wears the committed-name tip from birth — so
    // the dead-field glitch dreev reported, clicking the name mid-
    // blub and nothing happening, has no field left to happen in)
    syncNamed();  // the page is somewhere now: everything wakes
    $('banner').hidden = true;  // landing somewhere real clears any
                                // dead-end sign still standing
    seats = [];
    seen = umap();
    wasRevealed = false;
    adopted = false;  // the new auction gets its own arrival edge
    ingest(res);  // the probe IS a live snapshot: paint it, no refetch
    render();
  } catch (e) {
    banner(e2157(e.message));
  } finally {
    settleCommit($('slug'));  // the probe's ride is over, either way
    // on any non-commit path the old (or unnamed) page is back in
    // charge and isn't busy; after a commit render() already unstaled
    $('status').classList.remove('stale');
    syncHot($('slug'));  // the button re-derives from field truth:
                          // a refusal leaves a dirty field (re-armed
                          // for fixing), a commit a disabled one
  }
}

/* ------------------------------- wiring ------------------------------- */

function wireUp() {
  // the nameplate's tip: the committed-name words, once and for good
  // (the nameplate only shows on a named page). data-tip only:
  // setTip's aria-label would rename the heading itself.
  $('nameplate').setAttribute('data-tip', nameStoneTip);
  // the + row's field reuses its commit button's own words
  $('roster-input').setAttribute('aria-label', addCopy);

  // Universal button hygiene: an activated button doesn't keep
  // focus — you pressed it, you know what it is (none is a tab stop,
  // so focus on one serves nothing). This also drops any focus-tip
  // and, in capture phase, lands before showModal records its
  // focus-restore target (else dialog-close re-sticks the opener's
  // tip). Word-hosts (the auction label, the nameplate) keep their
  // tap-to-focus tips.
  // Buttons shed POINTER focus on activation (tooltip hygiene: a
  // clicked button must not park its focus-leg tip). Keyboard
  // activation keeps focus where the keyboard put it — e.detail is
  // the click count, 0 for Enter/Space-synthesized clicks. Disclosed
  // if: was unconditional until buttons joined the tab ring
  // (the conventions audit).
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && e.detail > 0) b.blur();
  }, true);

  // Universal field hygiene, part two: Escape means "never mind" —
  // revert to the baseline and leave. defaultValue IS the committed
  // truth in every field (the never-clobber convention), so ONE rule
  // covers them all; the blur that follows finds a clean field and
  // commits nothing. No per-field Escape wiring anywhere.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const f = e.target.closest('input, textarea');
    // ...and an objection ring goes with the words it objected to
    // (the 2026-12-02 decisions: it outlived them until some later
    // render; only CSS reads the class)
    if (f) { f.value = f.defaultValue; f.classList.remove('error'); f.blur(); }
  }, true);

  // The singleton tip's reasons: pointer and focus, tracked globally.
  // Pointer via mousemove + elementFromPoint, NOT mouseover: Chrome
  // does not dispatch mouse events on disabled form controls, and the
  // grayed stars/×s wear load-bearing tips ("Too late to..."). Hit-
  // testing sees disabled elements fine, and it respects
  // pointer-events:none, so the tip and the confetti canvas never
  // block the probe.
  document.addEventListener('mousemove', (e) => {
    const over = document.elementFromPoint(e.clientX, e.clientY);
    const host = (over && over.closest('[data-tip]')) || null;
    if (host === hoverHost) return;
    hoverHost = host;
    showTip();
  });
  document.addEventListener('focusin', (e) => {
    focusHost = e.target.closest('[data-tip]');
    showTip();
  });
  document.addEventListener('focusout', () => {
    focusHost = null;
    showTip();
  });

  // Returning to a tab refreshes AT ONCE: the glance meets current
  // truth instead of up-to-POLL_MS-stale state — and it is the
  // moment a reveal that happened while hidden gets WITNESSED (the
  // peek never ingests, so the ceremony fires here, seen)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh();
  });

  // the sticky banner's ×: bad news leaves when YOU say so (or when
  // newer news or a successful settle replaces it) — never a timer
  $('banner-x').addEventListener('click', () => {
    $('banner').hidden = true;
  });
  // THE PENDING GAVEL (dreev picked option A, 2026-08-10): the
  // desc card carries its own mini gavel, shown by CSS while a
  // save is aloft (#desc.committed) — the optimistic pane is
  // LEGIBLY an untrusted picture until the ack, in the gavel's
  // existing vocabulary. One clone of the status gavel's anatomy,
  // appended once here (slotGavel, the war slot's own builder).
  $('desc').append(slotGavel());
  $('reveal').addEventListener('click', pressReveal);
  // the Archive control (label from stringles; shown with the
  // Closed stamp by CSS, grayed on an archive page by init)
  $('archive').textContent = archiveCopy;
  $('archive').addEventListener('click', pressArchive);
  $('desctoggle').addEventListener('click', editDesc);
  // the empty pane's invitation = the textarea's own placeholder,
  // single-sourced (the empty-state CSS label reads this attribute)
  $('desctoggle').dataset.hint = $('descedit').placeholder;
  // the commit buttons wear dreev's copy, single-sourced from
  // stringles (their dynamic row siblings are built with the same
  // constants)
  $('descgo').textContent = saveCopy;
  $('descgo').addEventListener('click', commitDesc);
  $('descdiscard').textContent = discardCopy;
  $('descdiscard').addEventListener('click', discardDesc);
  // the war's two resolutions (README item 11); dismissal — the ×,
  // the backdrop, Escape — is wired with every other dialog and
  // decides nothing (item 12)
  $('war-keep').textContent = keepTheirsCopy;
  $('war-keep').addEventListener('click', () => {
    $('war-dlg').close();
    discardDesc();
  });
  $('war-mine').textContent = overwriteCopy;
  $('war-mine').addEventListener('click', () => {
    $('war-dlg').close();
    setBlubBase(state.bver);  // informed now: the version the
                                   // war's own fetch brought home
    commitDesc();
  });
  $('roster-go').textContent = addCopy;
  $('reveal').textContent = revealCopy;
  // The blub's compare-and-swap base is BORN 0 (pencil tip
  // included), matching the server's bver for a never-described
  // auction: a page that has adopted no snapshot and a blub nobody
  // ever described are the same virgin state, and the two spellings
  // must agree — a foreign-looking base would cry simultaneous-edits
  // at whoever typed before the first snapshot landed (dreev's
  // fresh-URL report).
  setBlubBase(0);
  // Disclosed if: leaving a CLEAN editor discards — a pure mode
  // flip, no write, undone by the ✎ (and this is how Escape's
  // revert-then-blur lands as DISCARD, README blub spec item 6).
  // A dirty editor stays open: unsaved work stays visibly unsaved,
  // its SAVE standing, until a deliberate SAVE or DISCARD.
  $('descedit').addEventListener('blur', () => {
    const edit = $('descedit');
    // a blur AFTER the mode closed (SAVE closes it, then focus moves
    // on) means nothing — without this, the post-SAVE blur repainted
    // the pane with pre-save truth over the optimistic paint
    if ($('desc').classList.contains('viewing')) return;
    if (edit.value === edit.defaultValue) discardDesc();
  });
  $('descedit').addEventListener('input', () => {
    // one toggle: the live length ring past 2000 (no silent
    // maxlength clamp), and any acknowledged
    // objection clears on the next keystroke, as before
    $('descedit').classList.toggle('error',
      overlongBlub($('descedit').value));
    // ...and the pane previews every keystroke, rendered (README
    // blub spec item 5); renderDesc leaves it alone while editing
    const view = $('descview');
    view.dataset.md = $('descedit').value;
    view.innerHTML = mdRender($('descedit').value);
  });
  // Cmd/Ctrl+Enter commits from the keyboard — the textarea
  // convention (plain Enter stays a newline)
  $('descedit').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    commitDesc();
  });

  // Hotness listens once, delegated: typing (bubble phase, so the
  // per-field sanitizers have already rewritten the value) and every
  // focus move re-derive the one field they touched; renders sweep
  // the rest (programmatic writes fire no events)
  document.addEventListener('input', (e) => {
    if (e.target.matches('input, textarea')) syncHot(e.target);
  });
  document.addEventListener('focusin', (e) => {
    if (e.target.matches('input, textarea')) syncHot(e.target);
  });
  document.addEventListener('focusout', (e) => {
    if (e.target.matches('input, textarea')) syncHot(e.target);
  });

  $('share').addEventListener('click', openShare);
  $('copy').addEventListener('click', copyUrl);
  $('help').addEventListener('click', () => $('help-dlg').showModal());
  document.querySelectorAll('.dlg-x').forEach((x) =>
    x.addEventListener('click', () => x.closest('dialog').close()));
  document.querySelectorAll('dialog').forEach((d) =>
    d.addEventListener('click', (e) => {  // click the backdrop to dismiss
      if (e.target === d) d.close();
    }));

  $('slug').addEventListener('input', () => {
    const v = sanAname($('slug').value);
    if (v !== $('slug').value) $('slug').value = v;
    $('namego').textContent = startCopy(v);  // the deed, narrated live
    // the live objections, the bid editor's exact pattern: length,
    // and the reserved archive shape (mintable only by archiving)
    $('slug').classList.toggle('error',
      overlongName(v) || ARCHIVE_RE.test(v));
  });
  // NAMES COMMIT ON ENTER OR THEIR BUTTON — nothing else. Never a
  // timer (dreev's mid-typing lockout report: a 500ms debounce
  // committed his half-typed name and froze the field), never blur
  // (a stray tap must not name an auction), never Tab (navigation,
  // everywhere). Committing a name is
  // IRREVERSIBLE (names are chosen once), so a thinking pause or a
  // wandering click costs nothing: the typed text just waits, its
  // button standing. Tab from a hot name lands ON the button (the
  // next control), so name-tab-enter commits by pure convention.
  // Disclosed ifs: only a nonempty name commits, and the pulse fires
  // only if the name TOOK (a gate refusal keeps the field pulseless
  // beside its banner).
  const commitAname = async () => {
    // reachable only through the button (Enter CLICKS it, below): a
    // disabled button — blank name, or a probe already in flight —
    // swallows the gesture natively, keyboard and pointer alike, so
    // no guards here, just the assert that the invariant held
    assert($('slug').value !== '', 'commitAname on a blank name');
    const want = sanAname($('slug').value);
    // the reserved-name gate FIRST (server truth: the length rule
    // judges the BASE, so an overlong archive-shaped name is a
    // squat, not a too-long name — gate order keeps the client's
    // words the server's words in every case): archive-shaped
    // names are mintable only by archiving (ensureAuction's
    // archiveSquat refusal is the backstop)
    if (ARCHIVE_RE.test(want)) {
      banner(archiveSquatBanner);
      $('slug').classList.add('error');
      return;
    }
    // refused before the wire, in the server's words, text kept
    if (overlongName(want)) {
      banner(slugTooLongBanner);
      $('slug').classList.add('error');
      return;
    }
    await switchAuction(want);
  };
  $('namego').textContent = startCopy(sanAname($('slug').value));
  $('namego').addEventListener('click', commitAname);
  // the touched-validation mark (research convention: a field may
  // only object AFTER the user has been and gone — never on arrival;
  // and :user-invalid won't do, it needs an actual edit, missing the
  // visited-blank case dreev named): one class, stamped at the first
  // leave, drives the pure-CSS blank-name objection
  $('slug').addEventListener('focusout', () => {
    $('slug').classList.add('visited');
    $('namego').textContent = startCopy(sanAname($('slug').value));
  });
  $('slug').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    $('namego').click();  // ONE gesture funnel: the button is the
                          // commit, and its disabled state gates
                          // every path to it (a synthetic click has
                          // e.detail 0, so the pointer-blur hygiene
                          // rule leaves focus alone, as for any
                          // keyboard activation)
  });

  // Enter or SAVE commit — nothing else (dreev's ruling,
  // uniformity): no blur (a side effect of every other gesture), no
  // Tab (navigation — it wrote alice to the database), and no
  // comma/space separators anymore either (the live charset
  // constraint just declines those characters, exactly as the
  // rename fields always have). A tapped-away name stays visible in
  // the + row, its SAVE standing (the hallway fumble — type, tap
  // away, expect it added — is answered by the visible button).
  // Commit the + row and — iff the fresh row is YOURS (the gold
  // star: you just added yourself) — land in its bid editor: name,
  // enter (or SAVE), bid. Frictionless self-add is the whole game
  // (dreev's hallway test); adding someone ELSE keeps the caret
  // here for the next name.
  const commitAdd = () => {
    const added = addName();
    // (the away-tint rides addName's own add write; the taken-seat
    // claim path moves your attention to the readied editor instead)
    syncHot($('roster-input'));  // a landed name cools the field
    const t = rowNodes[added];
    if (t && t.classList.contains('mine')) {
      t.querySelector('.rebid textarea').focus();
    }
  };
  $('roster-go').addEventListener('click', commitAdd);
  $('roster-input').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    commitAdd();
  });
  $('roster-input').addEventListener('input', () => {
    delete $('roster-input').dataset.retryName;
    const v = $('roster-input').value;
    const s = sanSnym(v);
    if (s !== v) $('roster-input').value = s;
    // one toggle: the live length ring, and any acknowledged
    // objection clears on the next keystroke, as before
    $('roster-input').classList.toggle('error', overlongName(s));
  });
}

async function init() {
  if (!document.querySelector('script[src="app.js?nameplate"]') ||
      !document.querySelector('h1#nameplate.nameplate')) {
    $('banner').setAttribute('role', 'alert');
    $('banner-x').hidden = true;
    document.querySelectorAll('main > :not(#banner)').forEach(e => { e.inert = true; });
    // Historic stringles predates these words. A module has its own scope
    // so the old classic script's const declarations can stay in place.
    if (!globalThis.staleVersionBanner) {
      await import('./stringles.js?nameplate');
    }
    banner(globalThis.staleVersionBanner);
    return;
  }
  wireUp();
  // the chronicle's first line: which build (dreev hand-bumps the
  // footer version) — question zero of any console session
  console.log('tauction ' + document.querySelector('.version').textContent);

  // An EXACT mirror of the server's cleanSlug verdict, arm for arm:
  // charset first, then the ARCHIVE_RE suffix strips and the BASE
  // alone answers for length (20) and nonemptiness — so /-archive1,
  // which the server refuses as an empty base, adopts no slug here
  // either (a slug the server refuses would be a dead page). The
  // path is lowercased first, matching cleanSlug's own toLowerCase:
  // case tolerance is total, base and suffix alike.
  const p = (location.pathname.toLowerCase()
    .match(/^\/([a-z0-9-]+)\/?$/) || [])[1];
  if (p !== undefined) {
    const base = p.replace(ARCHIVE_RE, '');
    if (base !== '' && base.length <= 20) slug = p;
  }
  $('slug').value = slug;
  $('slug').defaultValue = slug;  // the baseline Escape reverts to
  syncNamed();  // the unnamed freeze, stamped by its one owner
  // an archive page's Archive control rests GRAYED, its tip
  // explaining (archiving an archive forks history — dreev: too
  // gross); the slug is fixed for the page's whole life, so once
  // is enough
  if (ARCHIVE_RE.test(slug)) {
    $('archive').disabled = true;
    setTip($('archive'), archivedTip);
  }

  if (!configured) {
    banner(e2156);
    return;
  }

  // Disclosed if: a bare visit invents no name (the particle list is
  // gone) — the ledger idles with the + row disabled and the caret
  // waiting in the empty auction field; switchAuction wakes
  // everything when the user picks. NOT marked stale: stale means
  // busy (the gavel hammers), and an unnamed page is idle, not busy.
  // geography first (fire-and-forget): the earlier it resolves, the
  // more claims and bids carry it in their anym
  locate();
  if (!slug) {
    $('slug').focus();
    // The resting truth of an empty page (dreev caught the padlock
    // resting on the HTML's old "Reveal bids!"): first a name, then
    // bidders. Stamped on THIS leg only since the 2026-12-01 round:
    // the words now also print under the grayed REVEAL! as its
    // caption, and on a named page they'd be a lie for the whole
    // arrival read, so a named page wears nothing until its first
    // render knows the roster. (An unconfigured page, which returned
    // above, rests tipless: silent, never wrong.) data-tip alone, as
    // in renderStatus: the printed REVEAL! stays in the spoken name.
    $('reveal').setAttribute('data-tip', needNameTip);
  } else {
    setPath(slug);
    $('slug').disabled = true;  // arrived named: the name is stone
    paintCached();
    await refresh();
  }
  setInterval(() => {
    if (document.visibilityState === 'visible' && !refreshing) refresh();
  }, POLL_MS);
  // the hidden sibling: the minute-scale title peek (each cadence
  // self-gates on visibility, so each fires only in its own regime)
  setInterval(() => {
    if (document.visibilityState === 'hidden') peekTitle();
  }, PEEK_MS);
}

init();
