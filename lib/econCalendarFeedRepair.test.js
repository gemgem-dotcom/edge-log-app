import { describe, it, expect } from 'vitest'
import { normalizeFeedEvent, adoptStoredKeys, planFeedTwinRemoval } from './econCalendarEvents.mjs'

// A real feed record's shape (thisweek.json: country, date, forecast,
// impact, previous, title) and the page row the parser stores for the same
// release, keyed by FF's own event id. The instant is spelled differently
// by the two sources - "-05:00" offset vs "Z" - on purpose: that is what
// the database actually holds.
const feedRaw = { title: 'CPI m/m', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High', forecast: '0.3%', previous: '0.2%' }
const pageRow = { event_key: 'ff|151200', event_time: '2026-12-10T13:30:00+00:00', currency: 'USD', title: 'CPI m/m' }

describe('adoptStoredKeys', () => {
  it('writes a feed row onto the row the page stored for the same release', () => {
    const feed = normalizeFeedEvent(feedRaw)
    expect(feed.event_key.startsWith('ff|')).toBe(false)
    const [out] = adoptStoredKeys([feed], [pageRow])
    expect(out.event_key).toBe('ff|151200')
    expect(out.forecast).toBe('0.3%')
  })

  it('keeps its own key when the page never stored that release', () => {
    const feed = normalizeFeedEvent({ ...feedRaw, title: 'PPI m/m' })
    expect(adoptStoredKeys([feed], [pageRow])[0].event_key).toBe(feed.event_key)
  })

  it('never adopts another feed row, only a page row', () => {
    const feed = normalizeFeedEvent(feedRaw)
    const otherFeed = { ...pageRow, event_key: '2026-12-10|USD|CPI m/m|#1' }
    expect(adoptStoredKeys([feed], [otherFeed])[0].event_key).toBe(feed.event_key)
  })

  it('picks the lower key when FF listed the release twice, the same row the card shows', () => {
    const feed = normalizeFeedEvent(feedRaw)
    const twin = { ...pageRow, event_key: 'ff|153000' }
    expect(adoptStoredKeys([feed], [twin, pageRow])[0].event_key).toBe('ff|151200')
  })

  // Postgres rejects an upsert batch that names one key twice.
  it('never hands one stored row to two feed rows in the same batch', () => {
    const a = normalizeFeedEvent(feedRaw)
    const b = { ...a, event_key: `${a.event_key}|#2` }
    const keys = adoptStoredKeys([a, b], [pageRow]).map((e) => e.event_key)
    expect(new Set(keys).size).toBe(2)
  })
})

describe('planFeedTwinRemoval', () => {
  const feedRow = { ...normalizeFeedEvent(feedRaw) }

  it('removes the feed row that duplicates a page row, and nothing else', () => {
    const lone = { ...feedRow, title: 'PPI m/m', event_key: '2026-12-10|USD|PPI m/m' }
    expect(planFeedTwinRemoval([pageRow, feedRow, lone])).toEqual([feedRow.event_key])
  })

  it("leaves FF's own double listing alone - both rows are the page's", () => {
    expect(planFeedTwinRemoval([pageRow, { ...pageRow, event_key: 'ff|153000' }])).toEqual([])
  })

  it('never removes a feed row that is the only record of its release', () => {
    expect(planFeedTwinRemoval([feedRow])).toEqual([])
  })

  it('ignores rows missing what identifies them', () => {
    expect(planFeedTwinRemoval([pageRow, { ...feedRow, title: '' }, null])).toEqual([])
  })
})
