// The dashboard's yes: a Windows Hello (WebAuthn) signature, so a page request alone never approves. An agent on this machine can call the
// page's server, but it cannot sign: the private key stays in the system's authenticator, which asks for the user's face, finger or PIN.
// One key, for http://localhost only. A key the page offers does nothing until the user's own chat message names its code (`ardhan passkey
// CODE`, guarded by hook.js), else an agent could offer a key of its own.
// shortcut: no attestation; a program that can write ~/.ardhan can also write the run records, as with every other approval.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './store.js'

const RP_ID = 'localhost'
const OFFER_MS = 10 * 60_000
const ASK_MS = 2 * 60_000
const MAX_ASKS = 50
const sha = (data) => createHash('sha256').update(data).digest()
const bytes = (s) => (typeof s === 'string' ? Buffer.from(s, 'base64') : Buffer.alloc(0))
const read = (home) => { try { return JSON.parse(readFileSync(join(home, 'passkey.json'), 'utf8')) ?? {} } catch (e) { if (e.code === 'ENOENT') return {}; throw e } }
const write = (home, v) => { mkdirSync(home, { recursive: true }); atomicWrite(join(home, 'passkey.json'), `${JSON.stringify(v, null, 2)}\n`) }

/** The id of the confirmed key, or null. */
export const passkeyId = (home) => read(home).key?.id ?? null

/** Keep the key a page offers (`id` and SPKI `publicKey`, base64) for 10 minutes. → the code the user confirms; throws on another kind of key. */
export function offerPasskey(home, { id, publicKey } = {}, now = Date.now()) {
  const key = createPublicKey({ key: bytes(publicKey), format: 'der', type: 'spki' })
  const { namedCurve, modulusLength } = key.asymmetricKeyDetails
  if (!bytes(id).length || !((key.asymmetricKeyType === 'ec' && namedCurve === 'prime256v1') || (key.asymmetricKeyType === 'rsa' && modulusLength >= 2048))) throw new Error('not a key Windows Hello makes')
  const code = sha(`${id} ${publicKey}`).toString('hex').slice(0, 12)
  write(home, { ...read(home), offer: { code, id, publicKey, at: now } })
  return code
}

/** `ardhan passkey CODE`: the offered key becomes the one key (it replaces an earlier one). */
export function confirmPasskey(home, code, now = Date.now()) {
  const { offer } = read(home)
  if (!offer || offer.code !== code || now - offer.at > OFFER_MS) throw new Error('no key with this code waits (an offer lasts 10 minutes): start the setup on the page again')
  write(home, { key: { id: offer.id, publicKey: offer.publicKey, at: now } })
}

/** The questions a server put to the user: each challenge stands for one exact decision, once, for two minutes. */
export function makeAsks() {
  const open = new Map()
  return {
    /** @param {object} decision what a signature will mean @returns {string} the challenge, base64 */
    ask(decision, now = Date.now()) {
      for (const [c, a] of open) if (now > a.until || open.size >= MAX_ASKS) open.delete(c)
      const challenge = randomBytes(32).toString('base64')
      open.set(challenge, { decision, until: now + ASK_MS })
      return challenge
    },
    /** The decision this signature says yes to; throws when it is not the user's key, page or an open question. */
    answer(home, { clientData, authData, signature } = {}, origin, now = Date.now()) {
      const client = JSON.parse(bytes(clientData).toString('utf8'))
      const challenge = Buffer.from(String(client.challenge), 'base64url').toString('base64')
      const asked = open.get(challenge)
      open.delete(challenge)
      const { key } = read(home)
      const auth = bytes(authData)
      const present = (auth[32] & 0b101) === 0b101 // the user was there (bit 0) and verified by face, finger or PIN (bit 2)
      if (!asked || now > asked.until || !key || client.type !== 'webauthn.get' || client.origin !== origin || client.crossOrigin === true
        || auth.length < 37 || !auth.subarray(0, 32).equals(sha(RP_ID)) || !present
        || !verify('sha256', Buffer.concat([auth, sha(bytes(clientData))]), createPublicKey({ key: bytes(key.publicKey), format: 'der', type: 'spki' }), bytes(signature))) throw new Error('not confirmed')
      return asked.decision
    },
  }
}
