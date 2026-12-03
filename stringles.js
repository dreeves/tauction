// All UI/microcopy that app.js generates. Parameterized copy is an arrow function
// See also static copy in index.html (placeholders, help text, HTML tooltips).
// The server sends no user-visible English: Code.gs refuses in CODES
// ({ code, ...args }) and the refusalCopy table at the bottom of this
// file turns them into copy. The quals derive copy
// from here, so edits here never break them.
'use strict';

// The committed name's tooltip (dreev's copy; its editable-state
// sibling lives on the label in index.html). Once the name commits,
// the name is the page's nameplate and its URL — no longer a place to
// type — and the nameplate wears these words (since the 2026-12-01
// round; before it, the label's tip flipped to them) rather than
// cluttering the UI with a second tip. Alea iacta est.
const nameStoneTip = `Name of this auction; also its URL`;

// Available to a cached page even when it must load this file as a module.
globalThis.staleVersionBanner = 'Oops, you seem to have a stale version of this app. Try refreshing.';

// The star radio's tooltips: yours, locked yours, someone else's
// (with their self-reported anym), too-late, and claimable.
// "You" carries YOUR anym the same way "someone" carries theirs
// (dreev 2026-08-15) — so a two-device person can tell which of
// their devices a star belongs to, and the anym vocabulary reads
// the same whoever it names.
const disclaimTip = (blub) => `Disclaim as you (${blub})`;
const lockedTip = (blub) => `Locked in as you (${blub})`;
const tooLateTip = `Too late to claim as you`;
const claimTip = (blub) => `Claim as you (${blub})`;
const claimedByTip = (blub) => `Claimed by someone (${blub})`;
// ...and its BIDLESS sibling (dreev's copy, 2026-08-14): a claim
// with no bid behind it is still usurpable — one tap takes the seat
// — so the tip says the claim is only tentative. Once their bid
// lands, the bond makes it permanent and the plain words above
// serve.
const tentativeTip = (blub) => `Tentatively claimed by someone (${blub})`;

// The ×'s tooltips: live and grayed
const removeTip = (snym) => `Remove @${snym}`;
const tooLateRemoveTip = (snym) => `Too late to remove @${snym}`;

// The REVEAL button's tooltips — they explain the GRAY, nothing
// else (armed and revealed wear none — dreev: obvious is obvious);
// the resting page wears needTwoTip (the truth of an empty roster).
// Since the 2026-12-01 round each also prints under the grayed
// button as its caption (style.css, off the same data-tip).
// the resting (unnamed-page) button: name first, then bidders
const needNameTip = `Auction needs a name, then at least two bidders`;
const needTwoTip = `Need at least two bidders`;
const needOneMoreTip = `Need at least one more bidder`;
const waitingTip = (roll) => `Waiting for ${roll} to bid...`;
const youTag = ' (you)';

// The bid cell's tooltips: submitted once (yours/theirs), and
// resubmitted. A bidless cell wears no tooltip at all (2026-08-11):
// the empty card says it, and on a phone the summoned tip parked
// under the thumb.
// const awaitingTip = `Awaiting bid...`;
const submittedTip = (whose, ago) => `${whose} submitted ${ago} ago`;
const yourBidWord = 'your bid';
const bidWord = 'bid';
const resubmittedTip = (tini, tmod) =>
  `First submitted ${tini} ago, resubmitted ${tmod} ago`;

// The REVEAL button: the auction's one big switch, under the ledger.
// It wears every tooltip above (the padlock beside BIDS is a passive
// lamp, tipless and unclickable) and the Closed line replaces it once
// thrown. Copy is dreev's, exclamation point and all.
const revealCopy = `REVEAL!`;

// The Closed line under a finished auction
const closedLine = (stamp) => `Closed ${stamp}`;

// The Archive control beside the Closed line (dreev's copy): one
// click renames this closed auction to its numbered archive slug
// and the URL is reborn as a fresh auction, its blub riding along
// unchanged (the kill-the-pointer ruling, 2026-08-09)
const archiveCopy = `Archive`;

const archivedTip = `Can't archive an archive`;

const arcPrevTip = `Previous incarnation of this auction`;
const arcNextTip = `Next incarnation of this auction`;
const arcJumpTip = `Current incarnation of this auction`;

// The reserved-name objection, both homes (the nameTakenBanner
// pattern): the typed-name gate refuses archive-shaped names
// pre-wire, and the server's archiveSquat refusal — the backstop
// for URL and hand-rolled paths — renders through this same
// constant, so both read as one message.
const archiveSquatBanner = `Names like *-archive* are reserved`;

// The tab's title once an auction is on screen (the unnamed page
// keeps the HTML's static title): the auction's own name leads —
// tabs truncate from the right, so the distinctive word goes first —
// and a state glyph tells the state of play across a row of tabs at
// a glance. The glyph quadruple is dreev's ruling:
// waiting on bidders, everyone-waiting-on-YOU (the standout — you
// are the blocker), all-in-awaiting-the-press (🔓 lives here: on the
// page the armed REVEAL button says press-me, but a title needs a
// glyph), and revealed. (No generated English here: the name is the
// user's, "tauction" is the product's, the glyphs are glyphs.)
const waitingGlyph = '🔒';
const yourMoveGlyph = '⭐';
const readyGlyph = '🔓';
const revealedGlyph = '🎉';
const tabTitle = (glyph, slug) => `${glyph} ${slug} · tauction`;

// Rubber stamp copy for the reveal, plus confetti characters
const stampCopy = 'VOILÀ';
const moneyGlyphs = ['¥', '🪙', '⚖️', '£', '€', '$'];
// Or if all the bids are identical:
const consensusStamp = `JINX`;

// The commit buttons (dreev's copy; one constant per button, so a
// rename of one can never leak onto another): SAVE rides the blub,
// ADD PARTICIPANT rides the + row, SUBMIT rides the bid editor.
// They appear only while a field is HOT (holding an uncommitted
// draft). Renames have no button: snyms commit on blur.
const saveCopy = `SAVE`;
const addCopy = `ADD PARTICIPANT`;
// SUBMIT names the seat it commits as (dreev's "SUBMIT AS $USER",
// 2026-08-14 — the pear postmortem's identity fix: people bid from
// seats that weren't theirs without reading whose name the row
// wore, so the moment of commitment says who you're bidding as).
// The pill's caps come from CSS; the snym's characters ride
// untouched.
const submitCopy = (snym) => `SUBMIT AS ${snym}`;

// The blub editor's never-mind button (dreev's copy, README blub
// spec item 6): the blub is the one field with an editing MODE, and
// DISCARD is its exit (Escape works too)
const discardCopy = `DISCARD`;

// The edit-war popup (dreev's copy, README blub spec items 10-13):
// the title escalates with the take — the count of refusals since
// this editing session opened
const warTitle = (take) => take <= 1
  ? `💥 Edit war! Stash your changes and reload the page`
  : `💥 Edit war, take ${take}! Stash your changes (again) and reload the page`;
// ...and its two resolutions: surrender, or informed overwrite
const keepTheirsCopy = `Keep theirs`;
const overwriteCopy = `Overwrite with mine`;

// The ✎ pencil's tooltip (doubling as its accessible name): the
// blub's version counter — 0 = never described; every committed
// SAVE or Overwrite increments it. Copy is dreev's.
const descVerTip = (v) => `Auction description (v${v})`;

// ...and its editing-presence suffix (dreev's copy): appended while
// someone ELSE's editor is open on this blub — their snym if
// seated, else someoneOn(their device blub, mysteryDevice-backed)
const editingBy = (who) => `— currently being edited by ${who}`;
const someoneOn = (blub) => `someone (${blub})`;
// The following might be dumb if we don't have names for the people editing:
const editingByMany = (whos) =>
  `— currently being edited by {${whos.join(', ')}}`;

const startCopy = (slug) => slug === '' ? `Create the auction`
                                          : `Create the ${slug} auction`;

const tooLateGoTip = `Auction closed — too late to submit a revised bid`;

// The blub's unknown-device fallback (when user-agent comes up empty)
const mysteryDevice = `mystery device`;

// The anym's crammed location tail (dreev's copy, 2026-08-05):
// "Portland, OR or, by timezone, Los Angeles" — IP-lookup city on the
// left (precise, but off wifi it names the carrier's gateway town),
// timezone city on the right (coarse but truthful). Both crammed in;
// trimming is a later call.
const orByTimezone = ` or, by timezone, `;

// The anym's also-known-as tail (dreev's phrase, 2026-08-15): the
// names a device has bid under in OTHER auctions — the server derives
// them from the bids log (Code.gs akasOf) and hands them beside every
// anym it sends — so a returning device is recognizable across
// auctions and incarnations. Composed here, once, for everywhere a
// RIVAL's anym renders: the star tips, the pencil's someone-(anym),
// the bidSeatHeld/seatTaken banners. Your own tips carry the bare
// ANYM — provisional, not a ruling: the client learns its own akas
// only through a settled claim of its own (see updateRow), so parity
// with "someone" needs a branch dreev hasn't been asked for. No akas,
// no tail — an akas-less device reads exactly as before.
const previouslyAs = `; previously bidding as `;
const withAkas = (anym, akas) =>
  anym + (akas.length === 0 ? '' : previouslyAs + akas.join(', '));

// The typed-name gate: names you type CREATE auctions; occupied ones
// point you at the URL — which is a real link, because an installed
// PWA has no URL bar to fall back on (dreev). Renders via innerHTML:
// the url is app-built from a sanitized slug, never user text.
const auctionExistsBanner = (url) =>
  `Auction exists — use <a href="${url}">the URL</a> to join it`;

// renaming onto a name that's already seated: the client pre-checks
// its own roster, the server refuses stale-roster races — and the
// refusalCopy table below reuses this very constant, so both read
// as one message
const nameTakenBanner = `That name is taken`;

// The overlong-bid objection: the field reddens live past 160 and a
// submit is refused before the wire (Code.gs clamps too, for races
// and hand-rolled requests; its refusal renders through this same
// constant, so both read as one message)
const bidTooLongBanner = `bid too long (160 characters max)`;

const slugTooLongBanner = `Auction name too long (max 20 characters)`;
const snymTooLongBanner = `Name too long (max 20 characters)`;
const blubTooLongBanner = `Description too long (max 2000 characters)`;

// Someone took the seat you were holding while your bid sat unsent
// in the field (dreev's item 5 and his copy, 2026-08-14). The words
// are the BROWSER's draft, not the seat's, so they follow you to
// your next seat — but the editor vanishing under them must not read
// as "my typing was thrown away", so the banner hands them back in
// full. Only spoken when there ARE words at stake, and only into an
// empty banner slot: a raced stake's own refusal names the winner,
// and these words must not clobber it.
const unseatedBanner = (snym, xbid) =>
  `Oops, someone else claimed to be ${snym} before you submitted your bid: ${xbid}`;

// The gavel caught words you never sent (dreev's ruling and his
// copy, 2026-08-15, the schelling postmortem: an unsent draft typed
// over a committed bid kept displaying post-reveal as if it were
// the revealed bid, and the real standing bid appeared nowhere on
// that person's own screen). The banner hands the draft back and
// names the official bid — spoken once, whether the tab witnessed
// the gavel or arrived/reloaded after it.
const missedGavelBanner = (draft, xbid) =>
  `You didn't submit "${draft}" in time so your official bid got revealed as "${xbid}"`;

// Someone saved the description while you were editing yours (also
// how the server's compare-and-swap refusal renders — the refusalCopy
// table reuses this constant — so the back-to-back banners read as one)
const simulEditsBanner =
  `Edit war! Copy your changes elsewhere for safekeeping and reload the page`;

// Plumbing failures we expect to never see
const e2152 = (msg) => `ERROR2152: ${msg}`;  // poll fetch failed
const e2153 = (msg) => `ERROR2153: ${msg}`;  // bid POST failed
const e2154 = (msg) => `ERROR2154: ${msg}`;  // roster op POST failed
const e2155 = (msg) => `ERROR2155: ${msg}`;  // reveal POST failed
const e2156 = 'ERROR2156: Missing API constant in app.js';
const e2157 = (msg) => `ERROR2157: ${msg}`;  // auction-name probe failed
const e2158 = (msg) => `ERROR2158: ${msg}`;  // editing-presence beat failed
const e2159 = (msg) => `ERROR2159: ${msg}`;  // CSV pulse fetch failed
const copyFailBanner = (msg) => `Could not copy: ${msg}`;

// The server's refusals, one entry per code Code.gs can send (a qual
// pins the two vocabularies equal, both directions). Every deliberate
// "no" arrives as { code, ...args } and renders here — the words'
// ONE home; the throw strings left in Code.gs are assert-style
// operator diagnostics (broken sheet, drifted schema), not copy.
// Uniformly arrow fns of the error object; parameterless codes
// ignore it. TWO tables by reachability, merged at the bottom — and
// a qual pins the ERROR-number convention to the membership, so
// reclassifying a refusal means moving it between tables.

// Refusals an honest end user can hit in normal play — losing a race,
// mostly (a rival's bid mid-flight, a simultaneous save, the gavel
// beating your revision), plus the length limits' server backstop.
const gameRefusals = {
  slugTooLong: () => slugTooLongBanner,
  snymTooLong: () => snymTooLongBanner,
  blubTooLong: () => blubTooLongBanner,
  bidTooLong: () => bidTooLongBanner,
  nameTaken: () => nameTakenBanner,
  simulEdits: () => simulEditsBanner,
  gavelFell: () => `Womp Womp! The auction closed before your bid got through`,
  bidSeatHeld: (e) =>
 `Someone else (${withAkas(e.anym || mysteryDevice, e.akas)}) already placed a bid as ${e.snym}!`,
  seatTaken: (e) =>
 `Doh, someone else (${withAkas(e.anym || mysteryDevice, e.akas)}) claimed to be ${e.snym} before your bid was received!`,
  quotaChoke: () => 
    `Apparently we're too popular for Google Sheets to be a reasonable choice `
    + `as a database; but hang tight and this should resolve on its own`,
  archiveSquat: () => archiveSquatBanner,
};

// These ERRORXXXX errors are things we don't expect an end user to ever be able
// to see. But various race conditions could trigger them maybe. Or in theory
// someone tampering with their client? Or bugs of our own, of course.
const bugblurb = `(You seeing this is a bug; if you could let me (dreev) know you saw this, I'll be grateful.)`;
const plumbingRefusals = {
  badJson: () => `ERROR1509: Request body not valid JSON. ${bugblurb}`,
  unknownAction: (e) => `ERROR1510: unknown action: ${e.action}. ${bugblurb}`,
  badSlug: () => `ERROR1511: Auction name must be alphanumeric/dashes and the UI was supposed to enforce that. ${bugblurb}`,
  badSnym: () =>
            `ERROR1512: Participant name must be alphanumeric and start with a letter and the UI was supposed to enforce that. ${bugblurb}`,
  badDvid: () => `ERROR1513: Bad device ID. ${bugblurb}`,
  badUsid: () => `ERROR1514: Bad user/seat ID. ${bugblurb}`,
  badAnym: () => `ERROR1515: Bad signalment aka device blurb. ${bugblurb}`,
  notReady: () => `ERROR1516: Not ready to reveal: everyone on the roster`
    + ` (at least two people) must bid first. The UI shouldn't have let you try to reveal till then. ${bugblurb}`,
  rosterClosed: () => `ERROR1517: Auction complete — no new participants. The UI should enforce this. ${bugblurb}`,
  auctionClosed: () => `ERROR1518: Auction closed, no editing. ${bugblurb}`,
  noSuchOne: (e) => `ERROR1519: No such participant: ${e.usid}. ${bugblurb}`,
  claimNeedsDevice: () => `ERROR1520: Claim requires a device ID. ${bugblurb}`,
  releaseNeedsDevice: () => `ERROR1521: Release requires a device ID. ${bugblurb}`,
  editingNeedsDevice: () => `ERROR1525: Editing requires a device ID. ${bugblurb}`,
  notYourSeat: () => `ERROR1522: Disclaiming yourself as a participant failed. ${bugblurb}`,
  emptyBid: () => `ERROR1523: Bid is empty. UI shouldn't let it be. ${bugblurb}`,
  // UI prevents removing someone who already bid, but race conditions?
  removeBidder: () => `ERROR1524: Too late to remove, bid sealed. ${bugblurb}`,
  // hand-rolled only: the client grays the Archive control on an
  // archive page (dreev: archiving an archive forks history).
  archiveArchive: () => `ERROR1526: You tried to archive an archived auction? ${bugblurb}`,
  bidderBound: () => `ERROR1527: Did you try to change who you're bidding as after already placing a bid? The UI should prevent this but maybe you managed it with multiple tabs of the same browser? ${bugblurb}`,
  // the raced double-archive (dreev's copy names the race; his
  // ERROR number placed it in this table — the number IS the
  // membership, per the weld)
  archiveUnclosed: () => `ERROR2107: Race condition? Maybe someone else hit `
    + `Archive a split-second before you? ${bugblurb}`,
};

const refusalCopy = { ...gameRefusals, ...plumbingRefusals };
