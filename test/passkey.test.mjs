// The dashboard's signed yes: what counts as the user's Windows Hello signature, and how a key gets in.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { confirmPasskey, makeAsks, offerPasskey, passkeyId } from '../src/passkey.js'

const ORIGIN = 'http://localhost:7311'
const sha = (d) => createHash('sha256').update(d).digest()
const home = () => mkdtempSync(join(tmpdir(), 'ardhan-passkey-'))
const pair = (kind = 'ec') => (kind === 'ec' ? generateKeyPairSync('ec', { namedCurve: 'P-256' }) : generateKeyPairSync('rsa', { modulusLength: 2048 }))
const offerOf = (k, id = 'aWQ=') => ({ id, publicKey: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') })
/** What a browser sends for a signature; `over` bends one part. */
function signed(k, challenge, { origin = ORIGIN, type = 'webauthn.get', rp = 'localhost', flags = 5, crossOrigin = false } = {}) {
  const clientData = Buffer.from(JSON.stringify({ type, challenge: Buffer.from(challenge, 'base64').toString('base64url'), origin, crossOrigin }))
  const authData = Buffer.concat([sha(rp), Buffer.from([flags, 0, 0, 0, 1])])
  return { clientData: clientData.toString('base64'), authData: authData.toString('base64'), signature: sign('sha256', Buffer.concat([authData, sha(clientData)]), k.privateKey).toString('base64') }
}

for (const kind of ['ec', 'rsa']) {
  test(`${kind}: the confirmed key says yes to one decision, once`, () => {
    const h = home(), k = pair(kind), asks = makeAsks(), decision = { action: 'ship', run: 'A-1', sha: 'x' }
    confirmPasskey(h, offerPasskey(h, offerOf(k)))
    assert.equal(passkeyId(h), 'aWQ=')
    const reply = signed(k, asks.ask(decision))
    assert.deepEqual(asks.answer(h, reply, ORIGIN), decision)
    assert.throws(() => asks.answer(h, reply, ORIGIN), /not confirmed/) // replayed
  })
}

test('no yes: another key, page, site, kind of signature, no face/finger/PIN, too late, an unknown challenge, junk', () => {
  const h = home(), k = pair(), asks = makeAsks()
  confirmPasskey(h, offerPasskey(h, offerOf(k)))
  const refuse = (reply, now) => assert.throws(() => asks.answer(h, reply, ORIGIN, now))
  refuse(signed(pair(), asks.ask({})))
  for (const over of [{ origin: 'http://localhost:3000' }, { origin: 'http://127.0.0.1:7311' }, { rp: 'evil.example' }, { type: 'webauthn.create' }, { flags: 1 }, { flags: 4 }, { flags: 0 }, { crossOrigin: true }]) refuse(signed(k, asks.ask({}), over))
  refuse(signed(k, asks.ask({})), Date.now() + 121_000)
  refuse(signed(k, Buffer.alloc(32).toString('base64')))
  const good = signed(k, asks.ask({}))
  refuse({ ...good, authData: Buffer.concat([Buffer.from(good.authData, 'base64'), Buffer.from([1])]).toString('base64') })
  for (const junk of [undefined, {}, { clientData: 'e30=' }, { clientData: 5, authData: [], signature: null }]) refuse(junk)
})

test('an offered key does nothing until its code is confirmed: in time, and only the last offer', () => {
  const h = home(), k = pair(), asks = makeAsks(), now = Date.now()
  const first = offerPasskey(h, offerOf(k), now)
  assert.equal(passkeyId(h), null)
  assert.throws(() => asks.answer(h, signed(k, asks.ask({})), ORIGIN))
  assert.throws(() => confirmPasskey(h, first, now + 601_000), /no key with this code/)
  assert.throws(() => confirmPasskey(h, ''), /no key/)
  confirmPasskey(h, first, now)
  const other = pair()
  const second = offerPasskey(h, offerOf(other, 'Yg=='))
  assert.equal(passkeyId(h), 'aWQ=') // the working key stays until the new one is confirmed
  assert.throws(() => confirmPasskey(h, first), /no key/)
  confirmPasskey(h, second)
  assert.throws(() => asks.answer(h, signed(k, asks.ask({})), ORIGIN)) // replaced
  assert.throws(() => offerPasskey(h, offerOf(generateKeyPairSync('ec', { namedCurve: 'secp256k1' }))))
  assert.throws(() => offerPasskey(h, { id: 'aWQ=', publicKey: 'nope' }))
})
