import { readRecordSyncPage } from '../../lib/record-sync.js'
import { pathToFileURL } from 'node:url'

export async function readFixtureRecords(origin, id) {
  const request = async params => {
    const response = await fetch(new URL('/records/sync?' + params, origin))
    if (!response.ok) throw Error('Record sync fixture HTTP ' + response.status)
    return response.json()
  }
  if (id) return (await request(new URLSearchParams({ id }))).records[0]
  const records = []
  let cursor
  for (let count = 0; count < 100; count++) {
    const page = await readRecordSyncPage(request, cursor)
    records.push(...page.records)
    cursor = page.cursor
    if (!page.more) return records
  }
  throw Error('Record sync fixture exceeded its page limit')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , origin, id] = process.argv
  const records = await readFixtureRecords(origin, id)
  if (!records) process.exitCode = 1
  else console.log(JSON.stringify(records))
}
