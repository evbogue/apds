// Order only records already admitted for public replication.
export function pageRecords(entries, { cursor = null, limit, encodeCursor }) {
  const unique = [...new Map(entries.map(entry => [entry.record.id, entry])).values()]
  const compare = (timestamp, id, otherTime, otherId) =>
    timestamp - otherTime || (id < otherId ? -1 : id > otherId ? 1 : 0)
  unique.sort((a, b) => compare(a.timestamp, a.record.id, b.timestamp, b.record.id))
  const page = (cursor
    ? unique.filter(({ record, timestamp }) => compare(timestamp, record.id, ...cursor) > 0)
    : unique).slice(0, limit)
  const last = page.at(-1)
  return { records: page.map(({ record }) => record),
    nextSince: last ? encodeCursor(last.timestamp, last.record.id) : null }
}
