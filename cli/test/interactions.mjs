import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadIdentity } from '../storage.mjs'
import { createMessage } from '../wiredove-content.mjs'
import { verifySocialRecord } from '../social.mjs'

test('signed social operations and quotes', async t => {
  const dir = await mkdtemp(join(tmpdir(),'interaction-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  const identity = await loadIdentity(dir,true)
  const target = (await createMessage(identity,{name:'Test'},'Original')).id
  for (const type of ['reaction','repost','quote']) {
    for (const active of [true,false]) {
      const meta = type === 'quote' ? {type,target} : {type,target,active,emoji:type === 'reaction' ? '❤️' : undefined}
      const record = await createMessage(identity,meta,type === 'quote' ? 'Comment' : '')
      const post = await verifySocialRecord(record)
      assert.equal(post.type,type)
      assert.equal(post.author,identity.author)
      assert.equal(post.target,target)
      await assert.rejects(verifySocialRecord({...record,content:record.content+'x'}))
    }
  }
  for (const emoji of ['text','👍❤️','']) {
    await assert.rejects(verifySocialRecord(await createMessage(identity,{ type:'reaction',target,active:true,emoji },'')))
  }
})
