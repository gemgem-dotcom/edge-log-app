// Shape and vocabulary of a Forex Factory calendar event, plus the pure
// functions that turn one raw feed record into a row we store.
//
// .mjs, not .js, on purpose - this is the one module that has to be read
// from BOTH sides of this repo's module divide. The app imports it like
// any other lib file, and scripts/fetch-economic-calendar.js (a plain
// `node scripts/...` CommonJS file, like every other script here) pulls it
// in with a dynamic import(). package.json has no "type": "module", so a
// bare .js file with `export` in it is parsed as CommonJS by Node and
// throws; the .mjs extension is what makes Node read it as ESM without
// that ambiguity. That's what lets the classifier below exist once instead
// of being duplicated into the script the way the other scripts duplicate
// their small bits of shared logic (see fetch-daily-market-stats.js's
// header) - a ten-category keyword classifier is far too much surface to
// keep in sync by hand across two copies.

// Forex Factory's own four impact levels, in its own colour order: red,
// orange, yellow, grey. The fourth covers both "Holiday" and
// "Non-Economic" in the feed - FF paints them the same grey and they mean
// the same thing to a trader (nothing is being released), so they collapse
// into one filterable level here rather than two that always travel
// together.
export const IMPACT_LEVELS = [
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
  { value: 'holiday', label: 'Non-economic' },
]

// FF's own event-type taxonomy, in the order its own filter panel lists
// them. Stored per row by classifyEventType below, so the filter is a
// plain equality check against a column rather than re-deriving a category
// from the title on every render.
export const EVENT_TYPES = [
  'Growth',
  'Inflation',
  'Employment',
  'Central Bank',
  'Bonds',
  'Housing',
  'Consumer Surveys',
  'Business Surveys',
  'Speeches',
  'Misc',
]

// The nine currencies FF's calendar covers. Not derived from whatever
// happens to be in the table, so the filter list stays put across a quiet
// week that happens to carry no CHF events at all.
export const CURRENCIES = ['AUD', 'CAD', 'CHF', 'CNY', 'EUR', 'GBP', 'JPY', 'NZD', 'USD']

// FF files events with no single home currency - OPEC meetings, G20
// summits - under country "All", which normalizeFeedEvent upper-cases
// along with every other code. Confirmed live: one showed up in the first
// week's payload.
//
// It is deliberately NOT in CURRENCIES above. It briefly was, and reading
// "ALL" at the top of a list of currency checkboxes made it look like a
// select-all toggle rather than a value in its own right. The card instead
// exempts these events from the currency filter entirely (see its own
// comment) - which is also the truer behaviour, since a global event isn't
// one currency's news and shouldn't disappear because you unticked EUR.
export const GLOBAL_CURRENCY = 'ALL'

// Checked in order, first match wins - the order matters as much as the
// keywords do:
//
// - Speeches sits above Central Bank because almost every speech title
//   also names a central bank ("FOMC Member Williams Speaks", "BOE Gov
//   Bailey Speaks"), and the speech is the more specific fact about it.
// - Inflation sits above Consumer Surveys because "Consumer Price Index"
//   would otherwise read as a consumer survey. The survey patterns below
//   are deliberately whole phrases ("Consumer Confidence") rather than a
//   bare "Consumer" for the same reason - "Consumer Credit" is neither.
// - Growth sits last of the real categories because its members are the
//   broadest ("Sales", "Production", "Orders") and would otherwise
//   swallow more specific ones like Retail-adjacent housing releases.
const TYPE_PATTERNS = [
  ['Speeches', [/\bspeaks?\b/i, /\btestifies\b/i, /\btestimony\b/i, /\bpress conference\b/i, /\bspeech\b/i]],
  ['Central Bank', [
    /\bfomc\b/i, /\brate statement\b/i, /\bmonetary policy\b/i, /\bbank rate\b/i,
    /\bfederal funds rate\b/i, /\bcash rate\b/i, /\binterest rate\b/i, /\brate decision\b/i,
    /\bbeige book\b/i, /\bmeeting minutes\b/i, /\bpolicy rate\b/i, /\brefinancing rate\b/i,
    /\bmpc\b/i, /\beconomic projections\b/i,
  ]],
  ['Inflation', [
    /\bcpi\b/i, /\bppi\b/i, /\brpi\b/i, /\bhicp\b/i, /\bpce\b/i, /\binflation\b/i,
    /\bprice index\b/i, /\bimport prices\b/i, /\bexport prices\b/i, /\bdeflator\b/i,
    /\bwage price\b/i,
  ]],
  ['Employment', [
    /\bemployment\b/i, /\bunemployment\b/i, /\bjobless\b/i, /\bpayrolls?\b/i, /\bjobs?\b/i,
    /\bnon-farm\b/i, /\bnonfarm\b/i, /\badp\b/i, /\bjolts\b/i, /\bclaimant count\b/i,
    /\bhourly earnings\b/i, /\blabor cost\b/i, /\blabour cost\b/i, /\bparticipation rate\b/i,
    /\bjob cuts\b/i,
  ]],
  ['Housing', [
    /\bhousing\b/i, /\bhome sales\b/i, /\bbuilding permits\b/i, /\bbuilding approvals\b/i,
    /\bhouse price\b/i, /\bhpi\b/i, /\bmortgage\b/i, /\bconstruction spending\b/i,
    /\bnahb\b/i, /\bcase-?shiller\b/i,
  ]],
  ['Bonds', [/\bauction\b/i, /\bbond purchases\b/i, /\bgilt\b/i, /\bbund\b/i, /\bjgb\b/i]],
  ['Consumer Surveys', [
    /\bconsumer confidence\b/i, /\bconsumer sentiment\b/i, /\bconsumer climate\b/i,
    /\bconsumer survey\b/i, /\bconsumer expectations\b/i,
  ]],
  ['Business Surveys', [
    /\bpmi\b/i, /\bism\b/i, /\bbusiness confidence\b/i, /\bbusiness climate\b/i,
    /\bbusiness survey\b/i, /\bbusiness outlook\b/i, /\bmanufacturing index\b/i,
    /\bempire state\b/i, /\bphilly fed\b/i, /\bzew\b/i, /\bifo\b/i, /\btankan\b/i,
    /\bsentix\b/i, /\bnfib\b/i, /\bbusiness barometer\b/i,
  ]],
  ['Growth', [
    /\bgdp\b/i, /\bretail sales\b/i, /\bindustrial production\b/i, /\btrade balance\b/i,
    /\bcurrent account\b/i, /\bfactory orders\b/i, /\bdurable goods\b/i, /\bmachinery orders\b/i,
    // Qualified rather than a bare /inventories/: "Crude Oil Inventories"
    // and "Natural Gas Storage" are energy reports that happen to share
    // the word, and belong in Misc alongside the rest of the weekly
    // energy numbers rather than being read as growth indicators.
    /\b(business|wholesale|retail) inventories\b/i,
    // "leading indicat" rather than "leading index" - FF ships both
    // "Leading Index" and "Leading Indicators", and the narrower pattern
    // was dropping the plural into Misc (caught live, in the first real
    // payload).
    /\bproduction\b/i, /\bleading indic/i, /\bleading index\b/i, /\beconomic activity\b/i,
  ]],
]

// Which of EVENT_TYPES a title belongs to. Always returns one of them -
// anything unmatched is 'Misc', which is a real category in FF's own
// filter, not a failure case.
export function classifyEventType(title) {
  if (typeof title !== 'string') return 'Misc'
  for (const [type, patterns] of TYPE_PATTERNS) {
    if (patterns.some((p) => p.test(title))) return type
  }
  return 'Misc'
}

// The feed's impact strings ("High"/"Medium"/"Low"/"Holiday"/
// "Non-Economic") down to one of IMPACT_LEVELS' values. Anything
// unrecognised is treated as 'holiday' rather than dropped or guessed
// upward: the grey level is the one that says "nothing is being released
// here", which is the safer reading of a value we don't understand than
// claiming it's market-moving.
export function normalizeImpact(raw) {
  const value = String(raw || '').trim().toLowerCase()
  if (value === 'high') return 'high'
  if (value === 'medium') return 'medium'
  if (value === 'low') return 'low'
  return 'holiday'
}

// A blank string and a literal "N/A" both mean "this release has no such
// figure" in the feed, and both should read as an em dash rather than as
// text. Stored as null so the UI has one empty case to handle, not three.
export function cleanFigure(raw) {
  if (raw === null || raw === undefined) return null
  const value = String(raw).trim()
  if (value === '' || value.toLowerCase() === 'n/a') return null
  return value
}

const FF_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

// The timezone forexfactory.com renders its calendar in for an anonymous
// visitor. Every "which day is this event on" question below is answered
// in this zone rather than in UTC, because FF's own day boundaries are
// what the page is laid out by: a 7:30pm Chicago release sits under
// Thursday on the page while already being Friday in UTC.
//
// READ THIS BEFORE USING IT. The HTML parser no longer imports this at
// all - it derives everything from the page's own datelines, and the guard
// this comment used to describe was deleted with it. What remains is a
// fallback inside eventKey and detailUrlFor, reached only when no explicit
// day is passed: in practice a feed record whose timestamp carries no UTC
// offset, which no observed payload has done.
//
// It is wrong for most callers and cannot be otherwise - FF picks its zone
// from the client's IP (see CLAUDE.md, "Don't reintroduce a named zone").
// It survives only because a wrong day on a feed row with no offset beats
// no day at all. Do not reach for it anywhere else.
export const FF_DISPLAY_TIMEZONE = 'America/Chicago'

// How far ahead of UTC `zone` is at `date`, in seconds. Negative west of
// Greenwich. Derived from the platform's own tz database via Intl rather
// than from a hardcoded offset, so DST transitions are handled by the only
// thing that actually knows when they happen.
export function zoneOffsetSeconds(date, zone = FF_DISPLAY_TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date)
  const f = {}
  for (const p of parts) if (p.type !== 'literal') f[p.type] = Number(p.value)
  // hour24 % 24 because some ICU versions render midnight as hour 24.
  const asUtc = Date.UTC(f.year, f.month - 1, f.day, f.hour % 24, f.minute, f.second)
  return (asUtc - date.getTime()) / 1000
}

// The calendar date an instant falls on in FF's display timezone, as
// YYYY-MM-DD. This is the day FF itself files the event under, which is
// the day both eventKey and detailUrlFor have to agree on.
export function ffLocalDay(date, zone = FF_DISPLAY_TIMEZONE) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return null
  const shifted = new Date(d.getTime() + zoneOffsetSeconds(d, zone) * 1000)
  return shifted.toISOString().slice(0, 10)
}

// Forex Factory's own calendar URL for the day an event falls on, in the
// `?day=sep7.2026` form its site uses. Built rather than read from the
// feed: the feed carries no url field at all (confirmed live), so the
// alternative is a column that is null on every row forever. This at least
// lands the reader on the right day of the real calendar, where the
// per-event detail popup (source, usual effect, revision history) lives.
//
// Built from FF's own day for the event, matching the day half of
// eventKey below, so the two never disagree about which day a row is on.
// `day` may be passed when the caller already knows it (the HTML parser
// has each day's dateline and should not re-derive it).
export function detailUrlFor(eventTime, day = null) {
  const ymd = day || ffLocalDay(eventTime)
  if (!ymd) return null
  const [y, m, d] = ymd.split('-').map(Number)
  return `https://www.forexfactory.com/calendar?day=${FF_MONTHS[m - 1]}${d}.${y}`
}

// Stable identity for an event across refetches, so the hourly job
// upserts rather than duplicating. Two deliberate choices here:
//
// Keyed on a calendar DAY, not the full timestamp, because FF revises an
// event's scheduled time fairly often (and moves it by minutes when a
// release slips); keying on the exact instant would turn each of those
// revisions into a second row for the same release rather than an update
// of the first.
//
// And that day is FF's OWN day, not the UTC day. The two differ for every
// evening release: a 7:30pm Chicago event is already the next day in UTC,
// so a UTC key gave a Thursday-evening speech and a Friday-morning one by
// the same speaker the same identity - the second silently overwrote the
// first, and a release that merely slipped from 6:55pm to 7:05pm changed
// key and duplicated instead. `day` may be passed directly when the
// caller already knows FF's day for the row.
// `seq` distinguishes genuine same-day repeats. FF routinely lists one
// title twice in a day - the standard case being a central banker speaking
// morning and evening - and day|currency|title alone gave both the same
// identity, so the second silently overwrote the first and the run still
// reported a clean count. Worse on a refetch: the surviving row's time was
// rewritten to the later event, so a release already on screen moved.
//
// The first occurrence keeps the bare key, which is what every row stored
// before this existed has, so nothing needs re-keying. Only the second and
// later occurrences of a repeated title take a suffix.
//
// Caveat worth knowing: the sequence is by time, the one ordering the page
// and the feed both have. If FF cancels the earlier of a pair, the later
// one inherits the bare key and the `|#1` row is left behind holding a
// stale copy. Bounded and rare, and the alternative - keying on FF's own
// event id - is not available on the feed, which would then duplicate
// every row the page had already stored.
// FF's own event id, when the row has one, in preference to any of the
// above. It is the only identity on the page that survives the thing that
// broke every day-based key: FF picks its display timezone from the
// CALLER'S IP, and the runners that fetch the calendar do not always land
// in the same region. A release near local midnight therefore has no
// single correct day -
//
//   one instant, 2026-08-03T06:00:00Z, German Retail Sales m/m
//     FF served Mountain (UTC-6)   local 00:00  -> Aug 3
//     FF served Pacific  (UTC-7)   local 23:00  -> Aug 2
//
// - and since the day is a third of the key, the next run INSERTED rather
// than updated. Measured in production: 174 releases stored twice, still
// climbing by roughly sixteen per fetch, and a `+1 day` bucket appearing
// in the diagnostic once a run came from a region east of Greenwich.
//
// That is not an implementation flaw a better day derivation could fix.
// Both days are genuinely what FF showed the caller. The identity has to
// come from something that is not the calendar day at all.
//
// The day-based form below is kept for the JSON fallback feed, which
// carries no event id. See ID_KEY_PREFIX's comment for what that costs.
export const ID_KEY_PREFIX = 'ff|'

export function eventKey({ eventTime, currency, title, day = null, seq = 0, ffEventId = null }) {
  if (ffEventId) return `${ID_KEY_PREFIX}${ffEventId}`
  const ymd = day || ffLocalDay(eventTime) || String(eventTime).slice(0, 10)
  const base = `${ymd}|${String(currency || '').toUpperCase()}|${String(title || '').trim()}`
  return seq > 0 ? `${base}|#${seq}` : base
}

// True for a key that identifies its row by FF's event id rather than by
// day, currency and title.
export function isIdKey(key) {
  return typeof key === 'string' && key.startsWith(ID_KEY_PREFIX)
}

// Assigns `seq` across a set of rows that already carry a bare event_key,
// and rewrites each row's key in place. Shared by both sources so a page
// and the feed produce identical keys for the same underlying events.
//
// Two rows of the same title on the same day are the SAME event only if
// FF gives them the same event id (a month page can list one event twice
// when it was rescheduled within the month). Same id collapses, last wins
// - that is the de-duplication an upsert batch requires, since naming one
// key twice fails the whole statement. Different ids are different events
// and both are kept.
//
// The feed carries no event id, so it falls back to the instant, which is
// the same test one source further on.
export function sequenceEventKeys(rows) {
  const groups = new Map()
  for (const row of rows) {
    const bare = row.event_key
    if (!groups.has(bare)) groups.set(bare, new Map())
    // Identity within the group: FF's own id where we have one, the
    // instant otherwise. Setting rather than pushing is the collapse.
    groups.get(bare).set(row.ff_event_id || row.event_time, row)
  }

  const out = []
  for (const [bare, byIdentity] of groups) {
    const members = [...byIdentity.values()].sort((a, b) => (
      a.event_time < b.event_time ? -1
        : a.event_time > b.event_time ? 1
          : String(a.ff_event_id || '').localeCompare(String(b.ff_event_id || ''))
    ))
    members.forEach((row, i) => {
      out.push(i === 0 ? row : { ...row, event_key: `${bare}|#${i}` })
    })
  }
  return out
}

// FF's own calendar day for a feed record, read straight off the record's
// own timestamp string rather than converted through a named zone.
//
// The feed prints an ISO timestamp carrying FF's offset at that instant -
// "2026-03-11T08:30:00-04:00" - so the date component of that string is
// already FF's day, whatever zone produced it. Going through a hardcoded
// zone instead (which is what this used to do) made the feed disagree with
// the page for every release in the hours either side of local midnight,
// and a disagreement about the day is a disagreement about the key: the
// same release came back as a SECOND row, the one without an actual.
//
// Returns null when the string carries no offset, leaving the caller to
// fall back rather than inventing a day from an ambiguous instant.
export function ffDayFromStamp(raw) {
  if (typeof raw !== 'string') return null
  const m = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.exec(raw.trim())
  return m ? m[1] : null
}

// One raw feed record -> the row shape economic_events stores, or null if
// the record is unusable (no title, no parseable date). Returning null
// rather than throwing is what lets one malformed record be skipped and
// counted without losing the rest of the week's fetch.
//
// Field names are read defensively - `country` is what the feed calls the
// currency column, confirmed live, but reading `currency` as a fallback
// costs nothing if that ever changes.
//
// `actual` is NOT in this feed. Confirmed against a real payload: the only
// keys present are country, date, forecast, impact, previous and title,
// and zero records carried an actual even for releases that had already
// printed. It's still read here (and still a nullable column) because the
// cost is one line and the alternative - a schema change - is the
// expensive way to find out FF added it later. Nothing in the app should
// claim an actual will appear.
export function normalizeFeedEvent(raw) {
  if (!raw || typeof raw !== 'object') return null
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  if (!title) return null

  const parsed = new Date(raw.date)
  if (Number.isNaN(parsed.getTime())) return null

  const currency = String(raw.country ?? raw.currency ?? '').trim().toUpperCase()
  // FF's day from the record's own offset, not from a named zone - see
  // ffDayFromStamp. Falling back to ffLocalDay only when the stamp carries
  // no offset at all, which no observed payload has done.
  const day = ffDayFromStamp(raw.date)

  return {
    event_key: eventKey({ eventTime: parsed, currency, title, day }),
    title,
    currency,
    event_time: parsed.toISOString(),
    impact: normalizeImpact(raw.impact),
    event_type: classifyEventType(title),
    forecast: cleanFigure(raw.forecast),
    previous: cleanFigure(raw.previous),
    actual: cleanFigure(raw.actual),
    detail_url: safeDetailUrl(raw.url) || detailUrlFor(parsed, day),
  }
}

// A feed-supplied url is third-party text on its way into a column that is
// one `<a href>` away from being live. Nothing renders it today, which is
// exactly why this belongs here rather than at the render site: the day
// someone links it, a `javascript:` value in this column would be stored
// XSS, and that day is not the day to remember this was unchecked. Only an
// https URL on forexfactory.com itself survives; anything else falls back
// to the day link derived from the event's own timestamp.
function safeDetailUrl(value) {
  if (typeof value !== 'string' || !value) return null
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  return parsed.hostname === 'forexfactory.com' || parsed.hostname.endsWith('.forexfactory.com')
    ? parsed.href
    : null
}

// Every usable row from one feed payload, de-duplicated by event_key so a
// single upsert call can't fail on "ON CONFLICT DO UPDATE command cannot
// affect row a second time" - the week feeds overlap at their edges, and
// Postgres rejects a batch that names the same key twice.
export function normalizeFeed(rawList) {
  if (!Array.isArray(rawList)) return { events: [], skipped: 0 }
  const rows = []
  let skipped = 0
  for (const raw of rawList) {
    const row = normalizeFeedEvent(raw)
    if (!row) { skipped++; continue }
    rows.push(row)
  }
  // Sequencing both collapses the true duplicates an upsert batch can't
  // name twice and keeps genuine same-day repeats apart - the same pass
  // the HTML path runs, so the two sources agree on every key.
  return { events: sequenceEventKeys(rows), skipped }
}

// One row per release for DISPLAY, when Forex Factory itself lists one
// twice.
//
// FF sometimes carries the same release under two event ids at once - on
// 2026-11-10 `ADP Weekly Employment Change` for Dec 8 was ff|151055 and
// ff|153366, same instant, same currency, both served on every fetch.
// The database keeps both, on purpose: they are FF's rows, and the fetch
// job deleting one of them is how the calendar came to send 21 "removed a
// duplicate" warnings about a single row that was always back by the next
// run (see planIdentityDedupe). But a trader reading the card should see
// one line, not two.
//
// So this collapses at read time, and only what is indistinguishable to a
// reader: the same instant, currency and title. It keeps the row that
// says the most - a printed actual beats a forecast beats neither - so
// collapsing can never hide a figure that one of the twins carried. Ties
// go to the lower event_key, so the same row wins on every render and the
// list does not reorder itself between polls.
//
// Order is preserved, and a row missing any of the three fields is never
// merged with anything: it cannot be shown to be a twin.
export function collapseTwins(rows) {
  if (!Array.isArray(rows)) return []
  const weight = (r) => (r.actual != null && r.actual !== '' ? 2 : 0) + (r.forecast != null && r.forecast !== '' ? 1 : 0)
  const best = new Map()
  for (const row of rows) {
    if (!row || !row.event_time || !row.currency || !row.title) continue
    // By instant, not by spelling: one source writes "…Z" and another
    // "…+00:00" for the same moment.
    const at = Date.parse(row.event_time)
    if (Number.isNaN(at)) continue
    const id = `${at}|${row.currency}|${row.title}`
    const held = best.get(id)
    if (!held) { best.set(id, row); continue }
    const better = weight(row) - weight(held) || (String(row.event_key) < String(held.event_key) ? 1 : -1)
    if (better > 0) best.set(id, row)
  }
  const kept = new Set(best.values())
  return rows.filter((row) => {
    if (!row) return false
    if (!row.event_time || !row.currency || !row.title || Number.isNaN(Date.parse(row.event_time))) return true
    return kept.has(row)
  })
}

// Point each feed row at the row the page already stored for the same
// release, so the feed UPDATES that row instead of inserting a second one.
//
// The feed carries no FF event id, so it can only key on
// day|currency|title, while the page keys on ff|<id>. Left alone, every
// feed write during a page outage adds a second row beside the page's own
// for the same release. That was "bounded and rare" while the feed was a
// once-in-a-while floor. From 2026-12-02 FF refused the page to GitHub's
// runners on every request, the feed became the only source, and it laid
// down 321 such twins in two and a half weeks - which is also what turned
// the daily health check red.
//
// A match is the same instant, currency and title: exactly what
// collapseTwins already treats as one release on screen. Where the page
// stored a release twice (FF does list some twice), the lower key wins,
// as it does on screen. A stored row is handed to at most one feed row,
// so one upsert batch can never name the same key twice. A feed row that
// matches nothing keeps its own key - a release the page never saw is
// still worth storing.
export function adoptStoredKeys(events, stored) {
  if (!Array.isArray(events)) return []
  const idOf = (r) => {
    if (!r || !r.event_time || !r.currency || !r.title) return null
    const at = Date.parse(r.event_time)
    return Number.isNaN(at) ? null : `${at}|${r.currency}|${r.title}`
  }
  const byIdentity = new Map()
  for (const row of Array.isArray(stored) ? stored : []) {
    const id = idOf(row)
    if (!id || typeof row.event_key !== 'string') continue
    // Only a page-written row is worth adopting. Another feed row under a
    // different key is not "the page's row", and redirecting onto it
    // would just trade one feed key for another.
    if (!row.event_key.startsWith('ff|')) continue
    const held = byIdentity.get(id)
    if (!held || row.event_key < held) byIdentity.set(id, row.event_key)
  }
  const claimed = new Set()
  return events.map((event) => {
    const key = byIdentity.get(idOf(event))
    if (!key || claimed.has(key)) return event
    claimed.add(key)
    return { ...event, event_key: key }
  })
}

// The feed-written rows that duplicate a row the page stored: same
// instant, currency and title, one keyed ff|<id> and this one not.
//
// These are the twins adoptStoredKeys stops the feed creating. This finds
// the ones already there - and any that arrive some other way - so the
// fetch job can remove them on every run and the table heals itself
// rather than waiting for someone to notice the health check is red.
//
// Removing one loses nothing. The feed carries no actual and no FF id, so
// the page's row already says everything the feed row does. Only a
// non-ff| row with an ff| twin is ever returned: two page rows are FF's
// own double listing and are left alone (see collapseTwins), and a feed
// row with no page twin is the only record of that release.
export function planFeedTwinRemoval(rows) {
  if (!Array.isArray(rows)) return []
  const idOf = (r) => {
    if (!r || !r.event_time || !r.currency || !r.title || typeof r.event_key !== 'string') return null
    const at = Date.parse(r.event_time)
    return Number.isNaN(at) ? null : `${at}|${r.currency}|${r.title}`
  }
  const pageIds = new Set()
  for (const r of rows) {
    const id = idOf(r)
    if (id && r.event_key.startsWith('ff|')) pageIds.add(id)
  }
  return rows
    .filter((r) => { const id = idOf(r); return id && !r.event_key.startsWith('ff|') && pageIds.has(id) })
    .map((r) => r.event_key)
}
