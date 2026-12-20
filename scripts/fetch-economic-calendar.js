#!/usr/bin/env node

// Fetches Forex Factory's economic calendar into economic_events - see
// .github/workflows/refresh-economic-calendar.yml (the hourly schedule)
// and schema.sql's comment above `create table economic_events`.
//
// SOURCE: forexfactory.com/calendar's own HTML, parsed by
// lib/econCalendarHtml.mjs. This used to read FF's published JSON feed
// instead; that feed is still used as a fallback below, but it cannot be
// the primary source because it carries exactly one week and no `actual`
// column at all - both confirmed live. The page carries actual values,
// FF's own beat/miss marking, revised-previous flags, FF's own event ids,
// and several months either side of today rather than one week.
//
// ON ACCESS, stated plainly because "scrape Forex Factory" usually means
// something worse: the page is served to this script's honest,
// self-identifying User-Agent. A stock browser User-Agent is what gets a
// Cloudflare challenge - verified in both directions by
// scripts/probe-forexfactory-sources.js. So nothing here circumvents an
// access control, and nothing here pretends to be a browser, solves a
// challenge, or evades a bot check. If the honest request ever stops being
// served, the fix is a different source, not a sneakier request.
//
// TIMEZONE: never assumed. FF prints wall-clock times in its own display
// timezone, but each day's first row carries data-day-dateline, the Unix
// epoch of midnight in that timezone. Midnight plus the row's clock time
// is the exact instant, so a change to FF's display timezone (or a DST
// boundary) cannot silently shift every stored timestamp.
//
// SCOPE, chosen by env so one script serves all three jobs:
//   - default (both vars unset): this week only. One ~400KB page, which is
//     what the hourly schedule runs - enough to pick up actuals as they
//     print and any reschedule within the week.
//   - CALENDAR_MONTHS_BACK / CALENDAR_MONTHS_FORWARD: month pages across
//     that span instead. A month page is ~1.6MB and covers 4-5 weeks, so
//     it is the cheaper unit per event for anything wider than a week.
//     Used by the daily forward-fill and by a manual backfill.
//
// HOW FAR BACK IT REACHES: not yet known, and NOT the "about two months"
// this comment claimed between 2026-09-12 and 2026-09-13. That figure came
// from ?month=jun.2026 returning 403 on two runs while newer months
// returned 200 - which looked like an archive horizon and was not one.
// June had simply led both runs, and the first request of a run is the one
// that gets a cold-connection 403 (see fetchPage). With that retried, no
// horizon has actually been measured. Do not restate one until it has.
//
// Rows upsert on event_key (FF's own event id), so a re-fetch updates the
// release it already has - filling in an actual, moving a rescheduled time -
// rather than inserting a second copy.
//
// It DOES delete, in one narrow case: an event that has disappeared from a
// page which spoke for its day. FF withdraws releases and cancels speeches,
// and an upsert-only pipeline kept those on the card forever. The rails
// that keep this from becoming data loss are in
// lib/econCalendarRemoval.mjs and at the call site - a page that failed its
// own sanity checks never gets to speak for what is absent, and the JSON
// fallback never does either.
//
// Usage:
//   node scripts/fetch-economic-calendar.js
//   CALENDAR_MONTHS_BACK=2 node scripts/fetch-economic-calendar.js
// Env: SUPABASE_SERVICE_ROLE_KEY, NEXT_PUBLIC_SUPABASE_URL

const { createClient } = require('@supabase/supabase-js')
const Sentry = require('@sentry/node')

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  tracesSampleRate: 0,
  enabled: !!process.env.NEXT_PUBLIC_SENTRY_DSN,
})

// Identifies this app rather than pretending to be a browser - see the
// header. This is the User-Agent that actually gets served.
const USER_AGENT = 'EdgeLog/1.0 (trading journal; +https://github.com/gemgem-dotcom/edge-log-app)'
const JSON_FEED = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json'
const FETCH_TIMEOUT_MS = 30000
const FETCH_ATTEMPTS = 3
const UPSERT_CHUNK = 200
// Spacing between page fetches. A backfill walks a lot of months, and
// there is no reason for it to look like a burst against someone else's
// site; nothing downstream cares whether a backfill takes a few minutes.
const PAGE_GAP_MS = 1500
// Below this many distinct days, a month page did not really come through.
// Even a quiet holiday month carries events on most weekdays; 20 is well
// under any real month and well over any truncated one.
const MIN_DAYS_PER_MONTH_PAGE = 20
const MAX_ANCHOR_FETCHES = 2

// Removing events FF has removed. The decision - which rows count as
// vanished, and how many is too many to be believable - lives in
// lib/econCalendarRemoval.mjs so it can be tested directly; this file owns
// the range, the read and the delete. See that module's header.

function log(...args) {
  console.log(new Date().toISOString(), ...args)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Retries network errors and 5xx, and a 403 exactly once. Never any other
// 4xx.
//
// The 403 exception is narrow and is there because of what seven runs on
// 2026-09-12/13 actually showed: the FIRST request of every run came back
// 403, and every later request in the same process came back 200. Not a
// particular URL - whichever page happened to be asked for first. June
// 403'd when it led a backfill, then August did, then September, then the
// current week. It read like "FF declines months older than two" and like
// "FF is rate-limiting us", and it was neither; both of those readings are
// now corrected in the docs.
//
// So this is not a considered refusal being argued with. FF serves this
// app's honest User-Agent perfectly well - it does so on the second
// request, every time - and the first-request 403 is an artifact of a cold
// connection at their edge. Asking a second time is what a normal HTTP
// client does with a transient rejection, and the comment that used to sit
// here ("asking three times over neither changes that answer") was simply
// wrong on the facts: it demonstrably does.
//
// What has NOT changed, and must not: nothing here varies the User-Agent,
// pretends to be a browser, solves a challenge, or routes around a block.
// One polite retry, then we take no for an answer - and every other 4xx is
// still taken at face value on the first try. If FF ever starts refusing
// the second request too, that is a real no, and the answer is a different
// source rather than a third attempt.
//
// This matters most for the single-page callers - the hourly week fetch
// and the on-demand refresh route - whose one and only request was always
// the first one, and so always the one that got refused. That is why the
// live path had never once succeeded.
const FORBIDDEN_RETRIES = 1
const FORBIDDEN_RETRY_DELAY_MS = 2000

async function fetchPage(url, accept) {
  let lastError = null
  let forbiddenRetriesLeft = FORBIDDEN_RETRIES
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: accept },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (res.status === 403 && forbiddenRetriesLeft > 0) {
        forbiddenRetriesLeft--
        log(`  ${url} returned 403 on a cold connection - retrying once in ${FORBIDDEN_RETRY_DELAY_MS}ms`)
        await sleep(FORBIDDEN_RETRY_DELAY_MS)
        continue
      }
      if (res.status >= 400 && res.status < 500) {
        throw new Error(`${url} returned ${res.status} (not retried)`)
      }
      if (!res.ok) throw new Error(`${url} returned ${res.status}`)
      return await res.text()
    } catch (err) {
      lastError = err
      if (/not retried/.test(err.message) || attempt === FETCH_ATTEMPTS) break
      const backoffMs = 1000 * 2 ** (attempt - 1)
      log(`  attempt ${attempt} failed (${err.message}) - retrying in ${backoffMs}ms`)
      await sleep(backoffMs)
    }
  }
  throw lastError
}

// A 403 that survived fetchPage's one polite retry: FF's answer, taken at
// face value. Nothing anywhere retries it further or disguises a request.
function isDeclined(err) {
  return /returned 403\b/.test(String(err && err.message))
}

// SELF-HEALING: remove every feed-written row that duplicates a row the
// page stored. Runs on EVERY run, whether or not FF answered - it reads
// and writes only our own table - so duplicates from any cause are gone
// within one run instead of turning the daily health check red until a
// person cleans up by hand. See planFeedTwinRemoval for why each removal
// loses nothing. Whole table, paged: about 3,500 rows, and twins are not
// confined to whichever week this run happened to fetch.
async function healFeedTwins(admin, planFeedTwinRemoval, { dryRun }) {
  const SCAN_PAGE = 1000
  const rows = []
  for (let from = 0; ; from += SCAN_PAGE) {
    const { data, error } = await admin
      .from('economic_events')
      .select('event_key, title, currency, event_time')
      .order('event_key')
      .range(from, from + SCAN_PAGE - 1)
    if (error) throw new Error(`duplicate repair scan failed: ${error.message}`)
    rows.push(...(data || []))
    if (!data || data.length < SCAN_PAGE) break
  }
  const keys = planFeedTwinRemoval(rows)
  if (keys.length === 0) return 0
  if (dryRun) {
    log(`  would remove ${keys.length} feed row(s) that duplicate a row the page stored`)
    return 0
  }
  for (let i = 0; i < keys.length; i += UPSERT_CHUNK) {
    const { error } = await admin.from('economic_events').delete().in('event_key', keys.slice(i, i + UPSERT_CHUNK))
    if (error) throw new Error(`duplicate repair failed: ${error.message}`)
  }
  log(`  removed ${keys.length} feed row(s) that duplicated a row the page stored`)
  return keys.length
}

async function storeEvents(admin, events) {
  let stored = 0
  for (let i = 0; i < events.length; i += UPSERT_CHUNK) {
    const chunk = events.slice(i, i + UPSERT_CHUNK)
    const { error } = await admin
      .from('economic_events')
      .upsert(chunk.map((e) => ({ ...e, fetched_at: new Date().toISOString() })), { onConflict: 'event_key' })
    if (error) throw new Error(`Supabase upsert failed: ${error.message}`)
    stored += chunk.length
  }
  return stored
}

// Drop the rows FF has stopped listing inside a range it just spoke for.
// See MAX_REMOVAL_FRACTION's comment for why this exists and what stops it
// running away.
//
// `since` is the instant the page's own upsert began. Every row FF still
// lists carries a fetched_at at or after it; anything older in the same
// range was not on the page. Passing it in rather than reading the clock
// here keeps a slow store from making its own rows look stale.
async function removeVanishedEvents(admin, planRemoval, { label, coveredFrom, coveredTo, coveredDays, since }) {
  if (!coveredFrom || !coveredTo) return 0

  // Read first, decide, then delete. A conditional delete would be one
  // round trip, but it would also be unbounded: there would be no count to
  // check against the threshold until after the rows were gone.
  // Paged. PostgREST caps an unbounded select at 1000 rows and returns
  // that first page with no error and no flag - the trap lib/fetchAllRows
  // exists for. A busy month's range is near that cap, and a silently
  // truncated scan would make the denominator the whole threshold rests on
  // quietly wrong, over an arbitrary unordered subset.
  const inRange = []
  const SCAN_PAGE = 1000
  for (let page = 0; page < 50; page++) {
    const from = page * SCAN_PAGE
    const { data, error: readErr } = await admin
      .from('economic_events')
      // ff_event_id is read for the decision, not for display: its absence
      // is what marks a row as JSON-feed-written, and isFeedWritten exempts
      // those from the allowance. Leave it out of the select and every row
      // looks feed-written, which would hand the removal pass an unlimited
      // budget over the whole range.
      .select('event_key, ff_event_id, title, currency, event_time, fetched_at')
      .gte('event_time', coveredFrom)
      .lt('event_time', coveredTo)
      .order('event_time', { ascending: true })
      .order('event_key', { ascending: true })
      .range(from, from + SCAN_PAGE - 1)
    if (readErr) throw new Error(`removal scan failed: ${readErr.message}`)
    const rows = data || []
    inRange.push(...rows)
    if (rows.length < SCAN_PAGE) break
  }

  const { vanished, orphans, gated, allowance, inRangeCount, allowed, removable } = planRemoval(inRange, since, coveredDays)
  if (vanished.length === 0) return 0

  if (!allowed && gated.length > 0) {
    // Refuse, loudly, and keep them. Deleting this many means the page did
    // not say what we think it said - and a table missing a third of its
    // events is a far worse outcome than one holding a few stale ones.
    //
    // 'error', not 'warning'. A refusal changes nothing, so the next run
    // computes the same set and refuses again - every few hours, forever,
    // with no escape but manual SQL. That is a wedge, not a blip, and the
    // diagnostic's STALENESS section is where it shows as a number that
    // stops going down.
    log(`  ${label}: REFUSING to remove ${gated.length} of ${inRangeCount} row(s) - over the ${allowance} allowed`)
    Sentry.captureMessage(
      `Economic calendar: ${label} would have removed ${gated.length}/${inRangeCount} rows - refused`,
      'error',
    )
  }

  // Feed orphans are not gated - see isFeedWritten. They go whether or not
  // the rest was believable.
  if (removable.length === 0) return 0
  if (orphans.length > 0) {
    log(`  ${label}: ${orphans.length} of these were JSON-feed rows the page has now replaced`)
  }

  const keys = removable.map((r) => r.event_key)
  // Conditioned on fetched_at as well as the key. Between the scan and
  // this delete another writer can legitimately refresh one of these rows -
  // the on-demand refresh route upserts the current week whenever a
  // dashboard mounts - and an unconditional delete would remove a row that
  // had just been confirmed present on FF. The predicate costs nothing and
  // makes the delete self-verifying.
  const { error: delErr } = await admin
    .from('economic_events')
    .delete()
    .in('event_key', keys)
    .lt('fetched_at', since)
  if (delErr) throw new Error(`removal failed: ${delErr.message}`)

  // Named, not just counted. A removal is the one thing here that destroys
  // data, so the log has to be enough to tell a cancelled speech from a
  // parser that started missing a row type.
  log(`  ${label}: removed ${removable.length} event(s) FF no longer lists`)
  for (const r of removable.slice(0, 10)) {
    log(`      ${r.event_time}  ${r.currency}  ${r.title}`)
  }
  if (removable.length > 10) log(`      ...and ${removable.length - 10} more`)
  return removable.length
}

// Catch one release stored under two FF event ids, in the range just
// written. See planIdentityDedupe for what this is and why it is not the
// "day is not an identity" mistake NOTES.md warns about.
//
// Runs after the upsert, on the same range, so a re-listed event is caught
// on the run that introduces it rather than after it has been compounding
// for weeks - which is how the ADP duplicate reached production and sat
// there.
async function dedupeIdentityDuplicates(admin, planIdentityDedupe, { label, coveredFrom, coveredTo, cap, liveSince }) {
  if (!coveredFrom || !coveredTo) return 0

  // Paged for the same reason the removal scan is: PostgREST silently caps
  // an unbounded select at 1000 rows, and a truncated scan would simply
  // miss collisions rather than report a problem.
  const inRange = []
  const SCAN_PAGE = 1000
  for (let page = 0; page < 50; page++) {
    const from = page * SCAN_PAGE
    const { data, error } = await admin
      .from('economic_events')
      .select('event_key, title, currency, event_time, fetched_at')
      .gte('event_time', coveredFrom)
      .lt('event_time', coveredTo)
      .order('event_time', { ascending: true })
      .order('event_key', { ascending: true })
      .range(from, from + SCAN_PAGE - 1)
    if (error) throw new Error(`duplicate scan failed: ${error.message}`)
    const rows = data || []
    inRange.push(...rows)
    if (rows.length < SCAN_PAGE) break
  }

  const { pairs, duplicateCount, allowed, removable } = planIdentityDedupe(inRange, liveSince)
  if (duplicateCount === 0) return 0

  if (!allowed) {
    // Over the bound: keep everything and go loud. Dozens of collisions at
    // once is a parser fault, not dozens of re-listings, and deleting on
    // that reading would destroy real events.
    log(`  ${label}: REFUSING to de-duplicate ${duplicateCount} row(s) - over the ${cap} allowed`)
    Sentry.captureMessage(
      `Economic calendar: ${label} found ${duplicateCount} identity duplicates - refused to act`,
      'error',
    )
    return 0
  }

  const keys = removable.map((r) => r.event_key)
  // Conditioned on fetched_at as well as the key, for the same reason the
  // removal pass is: a row another writer refreshed between the scan and
  // this delete has just been confirmed present on FF.
  let del = admin.from('economic_events').delete().in('event_key', keys)
  if (liveSince) del = del.lt('fetched_at', liveSince)
  const { error: delErr } = await del
  if (delErr) throw new Error(`de-duplication failed: ${delErr.message}`)

  // Named, like the removal pass: this destroys data, so the log has to be
  // enough to tell a genuine re-listing from a parser that has started
  // collapsing distinct events onto one identity.
  log(`  ${label}: removed ${removable.length} duplicate row(s) - one release under two FF ids`)
  for (const p of pairs.slice(0, 10)) {
    log(`      ${p.identity}`)
    log(`        kept ${p.keep}, removed ${p.remove.join(', ')}`)
  }
  if (pairs.length > 10) log(`      ...and ${pairs.length - 10} more`)
  // 'warning', not 'error': this is the guard working as designed. It is
  // still reported because a healthy week produces none, so a steady trickle
  // means FF has changed how it re-lists events.
  Sentry.captureMessage(
    `Economic calendar: removed ${removable.length} identity duplicate(s) in ${label}`,
    'warning',
  )
  return removable.length
}

// What a run WOULD change, without changing it.
//
// Reads the stored instant of every row the page parsed and reports how
// many would be new, how many would stay put and how many would MOVE,
// naming the first few. It exists because the alternative is finding out
// in production: the fix for the clock-change datelines rewrote the
// instant of several hundred rows, and "it passes its tests" is not the
// same as "it moves the right rows to the right place".
async function reportDryRun(admin, label, events) {
  const stored = new Map()
  for (let i = 0; i < events.length; i += UPSERT_CHUNK) {
    const keys = events.slice(i, i + UPSERT_CHUNK).map((e) => e.event_key)
    const { data, error } = await admin.from('economic_events').select('event_key, event_time').in('event_key', keys)
    if (error) throw new Error(`dry-run read failed: ${error.message}`)
    for (const row of data || []) stored.set(row.event_key, row.event_time)
  }
  let fresh = 0
  let same = 0
  const moved = []
  for (const e of events) {
    if (!stored.has(e.event_key)) { fresh++; continue }
    const was = Date.parse(stored.get(e.event_key))
    const now = Date.parse(e.event_time)
    if (was === now) same++
    else moved.push({ e, hours: (now - was) / 3600000, was: stored.get(e.event_key) })
  }
  log(`  ${label}: DRY RUN - ${events.length} parsed: ${same} unchanged, ${moved.length} would move, ${fresh} new`)
  const byShift = new Map()
  for (const m of moved) byShift.set(m.hours, (byShift.get(m.hours) || 0) + 1)
  for (const [hours, n] of [...byShift].sort((a, b) => b[1] - a[1])) {
    log(`      ${n} row(s) by ${hours > 0 ? '+' : ''}${hours}h`)
  }
  for (const m of moved.slice(0, 6)) {
    log(`      ${m.was} -> ${m.e.event_time}  ${m.e.currency}  ${m.e.title}`)
  }
  return moved.length
}

function monthsAround(back, forward) {
  const out = []
  const now = new Date()
  for (let offset = -back; offset <= forward; offset++) {
    out.push(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1, 12)))
  }
  return out
}

// Columns the JSON feed cannot speak to. The feed carries no actual at
// all, so normalizeFeedEvent emits actual: null for every record - and an
// upsert writes that null over a figure the HTML path had already stored.
// This path runs exactly when the HTML parser is broken, so without this
// the fallback's first act would be to erase this week's printed actuals,
// leaving rows rendering a beat/miss colour against a blank figure.
// Dropping the keys entirely leaves the stored values alone.
const HTML_ONLY_COLUMNS = ['actual', 'actual_status', 'previous_revised', 'time_precision', 'ff_event_id']

function withoutHtmlOnlyColumns(event) {
  const out = { ...event }
  for (const column of HTML_ONLY_COLUMNS) delete out[column]
  return out
}

// The JSON feed, used only when the HTML yielded nothing for the current
// week. It has no actuals and only ever covers this week, so it is a floor
// rather than a source: if FF's markup changes under us, the card keeps
// showing a current, correct schedule while the parser is fixed, instead
// of silently going stale.
async function fallbackToJsonFeed(admin, normalizeFeed, adoptStoredKeys) {
  log('HTML yielded no events - falling back to the JSON feed for this week')
  const body = await fetchPage(JSON_FEED, 'application/json')
  const { events, skipped } = normalizeFeed(JSON.parse(body))
  if (skipped > 0) log(`  json feed: skipped ${skipped} unusable record(s)`)
  if (events.length === 0) throw new Error('JSON feed fallback also produced no events')

  // Write onto the rows the page already stored for these releases rather
  // than beside them - see adoptStoredKeys. A failed read is a fault of
  // ours, not FF's, so it fails the run rather than quietly writing twins.
  const times = events.map((e) => e.event_time).sort()
  const { data: storedRows, error: readErr } = await admin
    .from('economic_events')
    .select('event_key,event_time,currency,title')
    .gte('event_time', times[0])
    .lte('event_time', times[times.length - 1])
  if (readErr) throw new Error(`json feed: reading stored rows failed: ${readErr.message}`)
  const keyed = adoptStoredKeys(events, storedRows || [])
  const adopted = keyed.filter((e, i) => e.event_key !== events[i].event_key).length

  const stored = await storeEvents(admin, keyed.map(withoutHtmlOnlyColumns))
  log(`  json feed: stored ${stored} event(s) (schedule only - actuals left as they were)`
    + `, ${adopted} onto rows the page had already stored`)
  return stored
}

async function main() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!supabaseUrl || !serviceKey) throw new Error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set')
  const admin = createClient(supabaseUrl, serviceKey)

  // Dynamic import: these are .mjs so a CommonJS script can read them -
  // see lib/econCalendarEvents.mjs's own header for why they are shared
  // rather than duplicated.
  const { parseCalendarHtml, readPageAnchor, weekUrl, monthUrl } = await import('../lib/econCalendarHtml.mjs')
  const { normalizeFeed, adoptStoredKeys, planFeedTwinRemoval } = await import('../lib/econCalendarEvents.mjs')
  const { planRemoval, planIdentityDedupe, MAX_IDENTITY_DUPLICATES } = await import('../lib/econCalendarRemoval.mjs')

  const monthsBack = Number(process.env.CALENDAR_MONTHS_BACK || 0)
  const monthsForward = Number(process.env.CALENDAR_MONTHS_FORWARD || 0)
  if (!Number.isFinite(monthsBack) || !Number.isFinite(monthsForward) || monthsBack < 0 || monthsForward < 0) {
    throw new Error('CALENDAR_MONTHS_BACK / CALENDAR_MONTHS_FORWARD must be non-negative numbers')
  }

  const wide = monthsBack > 0 || monthsForward > 0
  // Parse and report; write and delete nothing. See reportDryRun.
  const dryRun = /^(1|true|yes)$/i.test(process.env.CALENDAR_DRY_RUN || '')
  if (dryRun) log('DRY RUN - nothing will be written or removed')
  const targets = wide
    ? monthsAround(monthsBack, monthsForward).map((d) => ({ label: `month ${d.toISOString().slice(0, 7)}`, url: monthUrl(d) }))
    : [{ label: 'this week', url: weekUrl(new Date()) }]

  log(`Fetching ${targets.length} page(s): ${wide ? `months -${monthsBack}..+${monthsForward}` : 'this week'}`)

  let totalStored = 0
  let totalEvents = 0
  let totalRemoved = 0
  let totalDeduped = 0
  let totalWithheld = 0
  let failures = 0
  // Pages FF refused (403 after the one polite retry). Counted apart from
  // failures because they are not one: see the exit at the end of main.
  let declined = 0
  // Stamped once, before anything is written. A row refreshed at or after
  // this was listed by FF somewhere in THIS run - see the de-duplication
  // pass for why that is the line between "re-listed" and "still listed".
  const runStartedAt = new Date().toISOString()

  // FETCH EVERYTHING FIRST, THEN PARSE.
  //
  // A page cannot always say which timezone FF rendered it in - see
  // lib/econCalendarZone.mjs. In the week the clocks change, New York and
  // Puerto Rico produce the same first day and differ by an hour from the
  // Monday. What settles it is the first day of ANOTHER page from the same
  // caller, and the daily sweep already fetches three. So every page is in
  // hand before any is interpreted, and each lends the others its anchor.
  const pages = []
  for (const [i, target] of targets.entries()) {
    if (i > 0) await sleep(PAGE_GAP_MS)
    try {
      pages.push({ target, html: await fetchPage(target.url, 'text/html') })
    } catch (err) {
      if (isDeclined(err)) {
        // FF said no. Not sent to Sentry: since 2026-12-02 it says no to
        // GitHub's runners on every request, and one warning per run per
        // page is exactly the noise that buried real issues there before.
        log(`  ${target.label}: DECLINED by Forex Factory - ${err.message}`)
        declined++
        continue
      }
      Sentry.captureMessage(`Economic calendar ${target.label} failed: ${err.message}`, 'warning')
      log(`  ${target.label}: FAILED - ${err.message}`)
      failures++
    }
  }

  const anchors = pages.map((p) => readPageAnchor(p.html)).filter(Boolean)

  // One more request, and only when a page says it needs it: the page
  // that starts the day after an undecidable one ends carries the offset
  // in force once any clock change inside it has happened. On fifty weeks
  // of the year this never runs. Bounded, because a zone that stays
  // undecidable after two extra pages will not be decided by a third.
  let extraFetches = 0
  for (const page of pages) {
    if (extraFetches >= MAX_ANCHOR_FETCHES) break
    const probe = parseCalendarHtml(page.html, { anchors })
    if (!probe.zoneAmbiguous || !probe.anchorAfter) continue
    const after = new Date(`${probe.anchorAfter}T12:00:00Z`)
    if (anchors.some((a) => a.date === probe.anchorAfter)) continue
    extraFetches++
    try {
      await sleep(PAGE_GAP_MS)
      log(`  ${page.target.label}: cannot tell which timezone it was rendered in - reading the page after it for its first day`)
      const anchor = readPageAnchor(await fetchPage(wide ? monthUrl(after) : weekUrl(after), 'text/html'))
      if (anchor) anchors.push(anchor)
    } catch (err) {
      // Not a failure of the run. The page is then stored for the days it
      // can place and the rest are withheld below, loudly.
      log(`  ${page.target.label}: the extra page failed (${err.message}) - undecidable days will be withheld`)
    }
  }

  for (const { target, html } of pages) {
    try {
      const {
        events, skipped, days, dstDays, oddDatelines, coveredFrom, coveredTo, coveredDays,
        untrustedDays, untrustedRows, unlabelledDays, zones,
      } = parseCalendarHtml(html, { anchors })
      if (skipped > 0) log(`  ${target.label}: skipped ${skipped} unusable row(s)`)
      if (dstDays > 0) log(`  ${target.label}: ${dstDays} clock-change day(s) placed with their real length`)
      if (oddDatelines > 0) {
        // A dateline is midnight somewhere, so it is always a whole number
        // of minutes from a UTC day. Anything else means the attribute
        // changed format, and every instant on the page is then suspect.
        log(`  ${target.label}: ${oddDatelines} dateline(s) are not a whole minute - format may have changed`)
        Sentry.captureMessage(`Economic calendar: ${target.label} had ${oddDatelines} odd dateline(s)`, 'warning')
      }
      if (untrustedDays.length > 0) {
        // WITHHELD, NOT STORED. These are days the page rendered whose
        // instants could not be established - the zone was undecidable, or
        // a dateline said something the parser does not understand. Their
        // rows keep whatever was stored before. That is deliberate: this
        // job stored November 2026 a day late for a week because it had no
        // way to say "I do not know", and a stale row is recoverable where
        // a confidently wrong one is not.
        totalWithheld += untrustedRows
        const reasons = [...new Set(untrustedDays.map((d) => d.reason))].join(', ')
        log(`  ${target.label}: WITHHELD ${untrustedRows} row(s) on ${untrustedDays.length} day(s) - ${reasons}`)
        for (const d of untrustedDays.slice(0, 5)) log(`      ${d.date}  "${d.label}"  ${d.reason}  (${d.rows} row(s))`)
        Sentry.captureMessage(
          `Economic calendar: ${target.label} withheld ${untrustedDays.length} day(s) - ${reasons}`,
          'warning',
        )
      }
      if (unlabelledDays > 0) {
        // Stored, but not cross-checked against FF's printed date. If this
        // is every day, the date cell's markup has moved.
        log(`  ${target.label}: ${unlabelledDays} day(s) carried no readable date label - placed by dateline alone`)
        Sentry.captureMessage(`Economic calendar: ${target.label} had ${unlabelledDays} unlabelled day(s)`, 'warning')
      }
      if (events.length === 0) {
        // A real calendar page always has events. Zero means the markup
        // moved - or every day was withheld - so say so loudly rather than
        // reporting a clean run that stored nothing.
        log(`  ${target.label}: NO EVENTS ${untrustedRows > 0 ? 'COULD BE PLACED' : 'PARSED'} (${html.length}b fetched)`)
        Sentry.captureMessage(`Economic calendar: ${target.label} parsed 0 events from ${html.length}b`, 'warning')
        failures++
        continue
      }
      // A month page that parses to three days is a truncated response or
      // a partial render, not a quiet month. It would store fine and
      // report a clean run, so it is called out - the events themselves
      // are still good, so they are kept rather than thrown away.
      if (wide && days < MIN_DAYS_PER_MONTH_PAGE) {
        log(`  ${target.label}: only ${days} day(s) parsed from a month page - likely truncated`)
        Sentry.captureMessage(`Economic calendar: ${target.label} parsed only ${days} day(s)`, 'warning')
      }
      // Counted BEFORE the write, because this number decides whether the
      // JSON fallback runs and that decision is about the PARSER, not the
      // database. Counting after storeEvents meant a failed upsert - the
      // four new columns not yet added by hand, say - logged "HTML yielded
      // no events", blamed the parser, and fell back to the JSON feed,
      // which omits exactly those columns and therefore succeeded. A green
      // run, a correct-looking schedule, and no actuals, forever.
      totalEvents += events.length
      if (dryRun) {
        await reportDryRun(admin, target.label, events)
        continue
      }
      // Stamped before the write, so a slow store cannot make its own rows
      // look older than the run that wrote them.
      const storeStartedAt = new Date().toISOString()
      const stored = await storeEvents(admin, events)
      totalStored += stored
      log(`  ${target.label}: ${events.length} event(s) across ${days} day(s), stored ${stored}${zones.length ? ` (rendered in ${zones[0]} or equivalent)` : ''}`)

      // Only a page that passed its own checks is allowed to speak for what
      // is NOT on it. A month page that came back thin already warned above;
      // letting it also delete would turn a truncated response into data
      // loss, which is the one outcome worth more than the staleness.
      // `skipped` counts rows the parser SAW and could not use, and those
      // are exactly the rows that will look vanished: they are in range,
      // they exist from earlier runs, and this run will not refresh them.
      // The relationship is one for one, so the clearest signal that the
      // parser is dropping real rows has to gate the destructive step.
      //
      // A withheld day gates it for the same reason and one more. Its rows
      // were not refreshed either - and if they were stored at the wrong
      // instant by an earlier run, they are sitting inside a NEIGHBOURING
      // day's window, where they read as events FF has removed. That is
      // precisely how November's rows came to be reported as seventeen
      // December removals.
      const trustedForRemoval = skipped === 0
        && untrustedDays.length === 0
        && (!wide || days >= MIN_DAYS_PER_MONTH_PAGE)
      if (trustedForRemoval) {
        totalRemoved += await removeVanishedEvents(admin, planRemoval, {
          label: target.label,
          coveredFrom,
          coveredTo,
          coveredDays,
          since: storeStartedAt,
        })
        // De-duplication runs under the same trust gate as removal. Both
        // delete, and both read absence-or-collision off a page this run
        // parsed - so if the parser dropped rows, neither decision is
        // safe to act on.
        totalDeduped += await dedupeIdentityDuplicates(admin, planIdentityDedupe, {
          label: target.label,
          coveredFrom,
          coveredTo,
          cap: MAX_IDENTITY_DUPLICATES,
          liveSince: runStartedAt,
        })
      } else {
        const why = skipped > 0
          ? `${skipped} row(s) were skipped`
          : untrustedDays.length > 0 ? `${untrustedDays.length} day(s) were withheld` : 'the page is too thin'
        log(`  ${target.label}: not removing anything - ${why}, so it cannot be trusted for absence`)
      }
    } catch (err) {
      Sentry.captureMessage(`Economic calendar ${target.label} failed: ${err.message}`, 'warning')
      log(`  ${target.label}: FAILED - ${err.message}`)
      failures++
    }
  }

  if (totalEvents === 0 && !wide && !dryRun) {
    // A floor, not a rescue: the feed keeps the schedule current while the
    // page is unavailable, but it carries no actuals, so the run is still
    // a failure of the thing this job exists to do.
    totalStored += await fallbackToJsonFeed(admin, normalizeFeed, adoptStoredKeys)
  }

  // After every write this run made, so it sees them too. A failure here
  // is ours (our own table), so it still fails the run - after the rest
  // of the report, not instead of it.
  let repairError = null
  try {
    totalDeduped += await healFeedTwins(admin, planFeedTwinRemoval, { dryRun })
  } catch (err) {
    Sentry.captureMessage(`Economic calendar: ${err.message}`, 'warning')
    log(`  FAILED - ${err.message}`)
    repairError = err
  }

  const pagesOk = targets.length - failures - declined
  log(`Done. ${pagesOk}/${targets.length} page(s) OK${declined > 0 ? `, ${declined} declined by FF` : ''}, ${totalStored} row(s) written`
    + `${totalRemoved > 0 ? `, ${totalRemoved} removed` : ''}`
    + `${totalDeduped > 0 ? `, ${totalDeduped} de-duplicated` : ''}`
    + `${totalWithheld > 0 ? `, ${totalWithheld} withheld` : ''}.`)

  // FF REFUSING US IS AN OUTCOME, NOT A FAULT - the same call the
  // on-demand route made in lib/econRefreshBackoff.mjs.
  //
  // This used to fail the run whenever the page gave nothing, on the
  // reasoning that a green check is how a lost source goes unnoticed. It
  // was right once. But from 2026-12-02 FF has refused the page to
  // GitHub's runners on every request, and from then on the job failed
  // every three hours for an outage nobody in this repo can fix by
  // re-running it: 70-odd red runs and failure emails in under three weeks,
  // each saying the same thing, so that a red run had stopped meaning
  // anything at all. That is the same way a lost source goes unnoticed.
  //
  // So a refusal is a workflow WARNING - an annotation on the run, visible
  // in the Actions list, no failure email - and the health check reports
  // the outage in its own words (how long since an actual arrived). The
  // run still fails for anything that IS ours: a page that arrived and
  // would not parse, a write that failed, the feed floor failing too.
  if (declined > 0) {
    const note = `Forex Factory declined ${declined} of ${targets.length} page(s)`
      + (totalStored > 0 ? ` - stored ${totalStored} row(s) (the schedule is current), but no actuals arrived from the declined page(s)` : ' - nothing was refreshed from them')
    console.log(`::warning title=Forex Factory declined the calendar page::${note}`)
  }

  // Red when the page gave us nothing at all for a reason of OURS,
  // whatever the fallback then salvaged.
  if (pagesOk === 0 && failures > 0) {
    throw new Error(
      `No events parsed from any of ${targets.length} page(s)`
      + `${totalStored > 0 ? ` - the JSON feed floor stored ${totalStored} row(s), so the schedule is current but no actuals arrived` : ''}`
      + ' - see the errors above',
    )
  }

  // Red when ANY page was lost, too. This used to pass a partial wide run,
  // on the reasoning that "FF declines month pages beyond about two months
  // back, so a backfill is expected to lose its oldest page" - a claim this
  // file's own header, CLAUDE.md and NOTES.md all record as WRONG and
  // retracted. The 403s it rested on were cold-connection rejections of
  // whichever page led the run, and fetchPage retries those now. So a lost
  // page is a real loss, and the daily sweep losing two of its three months
  // should not be a green check.
  if (failures > 0) {
    throw new Error(
      `${failures} of ${targets.length} page(s) failed - ${pagesOk} stored `
      + `${totalStored} row(s), but the rest of the range was not refreshed`,
    )
  }
  if (repairError) throw repairError
}

main()
  .then(() => Sentry.flush(2000))
  .catch(async (err) => {
    Sentry.captureException(err)
    await Sentry.flush(2000)
    console.error(err)
    process.exit(1)
  })
