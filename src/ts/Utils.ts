import * as YAML from 'js-yaml'
import LZString from 'lz-string'
import SecureLS from 'secure-ls'
import { Database } from './Database'
import { ROOM_COLORS } from './Theme'

function loadResource(type, url, base) {
  if (url.match(/(https?)?:\/\//i)) {
    if (type === 'script') {
      return `<script src="${url}"></script>`
    } else {
      return `<link rel="stylesheet" href="${url}" />`
    }
  }

  const absoluteURL = new URL(url, base).toString()

  return `<script>
        fetch("${absoluteURL}")
        .then((response) => response.text())
        .then((code) => {
            const blob = new Blob([code], { type: "text/${type}" })
            const blobUrl = window.URL.createObjectURL(blob)

            switch("${type}") {
                case "script": {
                    const tag = document.createElement('script')
                    tag.setAttribute('src', blobUrl)
                    document.head.appendChild(tag)
                    break
                }
                case "css": {
                    const tag = document.createElement('link')
                    tag.setAttribute('rel', 'stylesheet')
                    tag.setAttribute('href', blobUrl)
                    document.head.appendChild(tag)
                    break
                }
                default: {
                    console.warn("Unknown type: ${type}")
                }
            }
        })
        .catch((e) => {
            console.warn("failed to fetch: ${absoluteURL}")
        })
    </script>
    `
}

function replace(code, baseURL) {
  try {
    let head = code.match(/<head>.*?<\/head>/is)[0]

    head = head.replace(
      /<script.*?src=(?:'|")([^"']+)(?:'|").*?>.*?<\/script>/gims,
      (pat) => {
        let url = pat.match(/src=(?:'|")([^"']+)(?:'|")/is)

        if (url) {
          url = url[1]

          if (!(url.startsWith('https://') || url.startsWith('http://'))) {
            return loadResource('script', url, baseURL)
          }
        }

        return pat
      }
    )

    head = head.replace(
      /<link.*?href=(?:'|")([^"']+)(?:'|").*?>/gims,
      (pat) => {
        let url = pat.match(/href=(?:'|")([^"']+)(?:'|")/is)

        if (url) {
          url = url[1]

          if (!(url.startsWith('https://') || url.startsWith('http://'))) {
            return loadResource('css', url, baseURL)
          }
        }

        return pat
      }
    )

    return code.replace(/<head>.*?<\/head>/is, head)
  } catch (e) {
    console.warn('problems parsing html:', e)
  }
}

export function copyToClipboard(str: string) {
  navigator.clipboard.writeText(str)
}

/** Lets the browser save a text as a file. */
export function downloadText(fileName: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

/**
 * A classroom from a YAML/JSON text (deploy link, restored file or URL),
 * normalized; undefined if it isn't one. It brings its setup only: who may
 * join, who owns it and who signed it stay with the class it is loaded into,
 * so a file from elsewhere can't make anyone a teacher.
 */
export function parseClassroom(config: string) {
  try {
    const data = normalizeClassroom(parse(config))
    if (!data) return undefined

    data.members = { teacher: [], student: [] }
    delete data.createdBy
    delete data.setupSigner
    delete data.setupSignature
    return data
  } catch (e) {
    console.warn('could not parse classroom', e.message)
  }
}

/**
 * Fills in what an imported classroom may lack, so the rest of the app can
 * rely on `meta`, `members` and `modules`. Undefined if `data` isn't an object.
 */
export function normalizeClassroom(data: any) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined

  const strings = (list: any) =>
    Array.isArray(list) ? list.filter((s) => typeof s === 'string') : []

  data.meta = {
    logo: '',
    description: '',
    teacherMovesStudents: false,
    defaultNumberOfRooms: 0,
    design: 'standard',
    ...(data.meta && typeof data.meta === 'object' ? data.meta : {}),
  }
  // older files carry an unused setting from the first version
  delete data.meta.selfAssign
  data.members = {
    teacher: strings(data.members?.teacher),
    student: strings(data.members?.student),
  }
  data.modules = (Array.isArray(data.modules) ? data.modules : [])
    .filter((m: any) => m && typeof m === 'object')
    .map((m: any) => ({
      ...m,
      // older modules only have showIn (a list, or a comma separated string)
      showInCustom:
        m.showInCustom || (Array.isArray(m.showIn) ? m.showIn.join(', ') : m.showIn) || '',
    }))

  return data
}

export function parse(config: string): any {
  let data: any = undefined

  try {
    data = JSON.parse(config)
  } catch (e) {
    data = YAML.load(config)
  }

  return data
}

export function stringify(config: any): string {
  return YAML.dump(config)
}

/**
 * A module text that is plain, or one per language ({ en: "…", de: "…" }),
 * in `locale`: else en, else any. Anything else gives undefined.
 */
export function localized(text: any, locale: string): string | undefined {
  if (typeof text === 'string') return text
  if (!text || typeof text !== 'object') return undefined
  const values = Object.values(text).filter((v) => typeof v === 'string') as string[]
  const pick = text[locale] ?? text.en
  return typeof pick === 'string' ? pick : values[0]
}

// <meta name="description"> without lang is the default (en), one with
// lang="de" the German one. Plain text when there is only the default.
function moduleDescription(moduleEl: Document): any {
  const texts: Record<string, string> = {}
  for (const m of Array.from(moduleEl.querySelectorAll('meta[name="description"]'))) {
    texts[m.getAttribute('lang') || 'en'] = m.getAttribute('content') || ''
  }
  const langs = Object.keys(texts)
  return langs.length === 1 && langs[0] === 'en' ? texts.en : langs.length ? texts : undefined
}

// A page as a data: URL. UTF-8 percent-encoding, not escape(): escape() turns
// every non-ASCII character into %u…, which the page shows literally.
function dataUrl(html: string): string {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html)
}

export async function scrapeModule(module) {
  try {
    const response = await fetch(module.url)
    // a 404 page has a <title> too, and would load as a module named after it
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim())
    const content = await response.text()

    if (module.url.match(/\.ya?ml$/i)) {
      try {
        const yaml = YAML.load(content)

        const links = yaml.load?.links || []
        const scripts = yaml.load?.scripts || []

        const code = `<!DOCTYPE html>
                      <html>
                      <head>
                      ${links
                        .map((url) => {
                          return loadResource('css', url, module.url)
                        })
                        .join('\n')}
                      
                          ${scripts
                            .map((url) => {
                              return loadResource('script', url, module.url)
                            })
                            .join('\n')}

                          <style>${yaml.style || ''}</style>
                          <script>${yaml.main}</script>
                          </head>
                          <body>
                          ${yaml.body || ''}
                          </body>
                          </html>
                          `

        return initialShow({
          ...module,
          name: yaml.name,
          description: yaml.description,
          icon: yaml.icon || 'mdi-widgets-outline',
          showIn: yaml['show-in'] || ['*'],
          srcdoc: dataUrl(code),
          origin: '*',
          moduleConfig: yaml['module-config'] || '',
        })
      } catch (error) {
        console.warn('loading yaml:', error)

        throw new Error('Could not load the YAML-declaration: ' + error.message)
      }
    } else {
      const moduleEl = new DOMParser().parseFromString(content, 'text/html')
      const meta = Object.fromEntries(
        Object.values(moduleEl.getElementsByTagName('meta')).map((m) => [
          m.name,
          m.content,
        ])
      )

      if (meta['fetch'] && meta['fetch'] !== 'false') {
        return initialShow({
          ...module,
          name:
            moduleEl.getElementsByTagName('title')[0].innerText || meta['name'],
          description: moduleDescription(moduleEl),
          icon: meta['icon'] || 'mdi-widgets-outline',
          showIn: (meta['show-in'] || '*').replace(/\s+/g, '').split(','), // or 'station'
          srcdoc: dataUrl(replace(content, module.url)),
          origin: '*',
          moduleConfig: meta['module-config'] || '',
        })
      }

      try {
        return initialShow({
          ...module,
          name:
            moduleEl.getElementsByTagName('title')[0].innerText || meta['name'],
          description: moduleDescription(moduleEl),
          icon: meta['icon'] || 'mdi-widgets-outline',
          showIn: (meta['show-in'] || '*').replace(/\s+/g, '').split(','), // or 'station'
          moduleConfig: meta['module-config'] || '',
        })
      } catch (error) {
        throw new Error(
          'This does not seem to be a valid module declaration, check the URL manually.'
        )
      }
    }
  } catch (error) {
    return {
      ...module,
      name: '<Error: exception scraping module>',
      description: error,
      icon: 'mdi-alert',
      showIn: '',
    }
  }
}

function initialShow(module: any) {
  if (module.showInCustom) return module

  if (!module.showIn) return module

  module.showInCustom = module.showIn.join(', ')

  return module
}

export function throttle(func, limit, options = { trailing: true }) {
  let lastFunc
  let lastRan
  let leading = true

  return function () {
    const context = this
    const args = arguments

    if (leading) {
      func.apply(context, args)
      lastRan = Date.now()
      leading = false
    } else {
      clearTimeout(lastFunc)

      if (options.trailing) {
        lastFunc = setTimeout(function () {
          if (Date.now() - lastRan >= limit) {
            func.apply(context, args)
            lastRan = Date.now()
          }
        }, limit - (Date.now() - lastRan))
      }
    }
  }
}


// The Lobby and "all rooms" have no palette slot.
const NEUTRAL_ROOMS = new Set(["lobby", "*"]);

/** A room's slot in the colour palette, or null for the neutral ones (Lobby, all rooms). */
export function roomSlot(name: string, orderedRooms: string[]): number | null {
  const key = (name || "*").toLowerCase();
  if (NEUTRAL_ROOMS.has(key)) return null;
  // Colour by position among the non-neutral rooms only, so a neutral Lobby
  // doesn't consume (and shift) a palette slot.
  const idx = orderedRooms
    .map(r => (r || "*").toLowerCase())
    .filter(r => !NEUTRAL_ROOMS.has(r))
    .indexOf(key);
  return Math.max(0, idx) % ROOM_COLORS.length;
}

export function validateUrl(string: string) {
  try {
    const url = new URL(string)

    // URL: allows to define protocols such as `abc:` or `bla:`
    const protocols = [
      'http:',
      'https:',
      'file:',
      'ipfs:',
      'ipns:',
      'blob:',
      'dat:',
      'hyper:',
    ]
    if (protocols.includes(url.protocol)) {
      return true
    }
  } catch (err) {}

  return false
}

export function infoHash(length = 20) {
  let chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

  // Pick characters randomly
  let str = ''
  for (let i = 0; i < length; i++) {
    str += chars.charAt(Math.floor(Math.random() * chars.length))
  }

  return str
}

var SessionID: string | null = null

let _publicKeyBase64: string | null = null
let _shortPeerID: string | null = null
let _privateKey: CryptoKey | null = null
let _cryptoReady: Promise<void> | null = null
let _cryptoDB: Database | null = null

function getCryptoDB(): Database {
  if (!_cryptoDB) _cryptoDB = new Database()
  return _cryptoDB
}

function _computeShortID(pubBase64: string): string {
  try {
    const bytes = Uint8Array.from(atob(pubBase64), (c) => c.charCodeAt(0))
    // Byte 0 of a raw P-256 key is always 0x04; skip it so all 8 hex digits vary.
    return Array.from(bytes.slice(1, 5)).map((b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    // Not a base64 public key (e.g. station IDs) — fall back to first 8 alphanumeric chars
    return pubBase64.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || pubBase64.slice(0, 8)
  }
}

export function getDisplayPeerID(): string {
  return _shortPeerID ?? '…'
}

export function initCryptoIdentity(): Promise<void> {
  if (_cryptoReady) return _cryptoReady

  _cryptoReady = (async () => {
    const db = getCryptoDB()

    const storedPub = await db.getPublicKeyRaw()
    const storedPriv = await db.getPrivateKey()

    if (storedPub && storedPriv) {
      _publicKeyBase64 = storedPub
      _privateKey = storedPriv
      _shortPeerID = _computeShortID(storedPub)
      return
    }

    const keyPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false, // private key is non-exportable
      ['sign', 'verify']
    )

    const pubRaw = await crypto.subtle.exportKey('raw', keyPair.publicKey)
    const pubBase64 = btoa(String.fromCharCode(...new Uint8Array(pubRaw)))

    await db.setPublicKeyRaw(pubBase64)
    await db.setPrivateKey(keyPair.privateKey)

    _publicKeyBase64 = pubBase64
    _privateKey = keyPair.privateKey
    _shortPeerID = _computeShortID(pubBase64)
  })()

  return _cryptoReady
}

/**
 * Sign `classroomId:userid:30s-window`: proves we hold the key behind `userid`
 * in this class right now. Valid for the current window and both neighbours.
 */
export function signChallenge(classroomId: string, userid: string): Promise<string> {
  return signHandshake(`${classroomId}:${userid}:${Math.floor(Date.now() / 30000)}`)
}

export async function verifyChallenge(
  classroomId: string,
  userid: string,
  publicKeyBase64: string,
  signatureBase64: string
): Promise<boolean> {
  const now = Math.floor(Date.now() / 30000)
  // Accept the neighbouring 30-second windows: a signer's clock may run fast or slow.
  for (const ts of [now, now - 1, now + 1]) {
    if (await verifyHandshake(publicKeyBase64, signatureBase64, `${classroomId}:${userid}:${ts}`)) {
      return true
    }
  }
  return false
}

/** Sign `payload` with our identity key (base64 ECDSA P-256 / SHA-256). */
export async function signHandshake(payload: string): Promise<string> {
  await initCryptoIdentity()
  if (!_privateKey) throw new Error('Crypto identity not initialized')
  const data = new TextEncoder().encode(payload)
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, _privateKey, data)
  return _bytesToB64(sig)
}

/** Check a signHandshake() signature over exactly `payload`. */
export async function verifyHandshake(
  publicKeyBase64: string,
  signatureBase64: string,
  payload: string
): Promise<boolean> {
  try {
    const pubKey = await crypto.subtle.importKey(
      'raw',
      _b64ToBytes(publicKeyBase64),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
    const data = new TextEncoder().encode(payload)
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pubKey, _b64ToBytes(signatureBase64), data)
  } catch {
    return false
  }
}

export function getPeerID(withSession = true) {
  if (!SessionID) {
    SessionID = infoHash(6)
  }

  if (!_publicKeyBase64) {
    throw new Error('getPeerID called before initCryptoIdentity resolved')
  }

  return withSession ? _publicKeyBase64 + '_' + SessionID : _publicKeyBase64
}

export function getShortPeerID(id: string) {
  const base = getBasePeerID(id)
  return _computeShortID(base)
}

export function getBasePeerID(id: string) {
  const sepIdx = id.lastIndexOf('_')
  if (sepIdx > 0) return id.slice(0, sepIdx)
  return id
}

function b64ToB64Url(b64: string): string {
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}

export function stripPubKey(key: string): string {
  return key.replace(/=/g, '')
}

/** Whether two keys are the same, ignoring base64 padding (as signature checks do). */
export function sameKey(a: string | undefined | null, b: string | undefined | null): boolean {
  return !!a && !!b && stripPubKey(a) === stripPubKey(b)
}

/** Whether `key` is in a members list, ignoring base64 padding (as signature checks do). */
export function isMember(list: string[] | undefined | null, key: string): boolean {
  return (list || []).some((m) => typeof m === 'string' && sameKey(m, key))
}

/** Decode base64 or base64url, with or without padding. Throws on invalid input. */
function _pubKeyBytes(pubKeyBase64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(pubKeyBase64.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(pubKeyBase64.length / 4) * 4, '=')), c => c.charCodeAt(0))
}

/** True for a raw P-256 public key (65 bytes, 0x04 prefix); false for legacy peer IDs. */
export function isPubKey(value: string): boolean {
  try {
    const bytes = _pubKeyBytes(value)
    return bytes.length === 65 && bytes[0] === 0x04
  } catch {
    return false
  }
}

/** SHA-256 hash of a public key (base64), returns first 16 base64url chars (~96 bits). */
export async function hashPubKey(pubKeyBase64: string): Promise<string> {
  const bytes = _pubKeyBytes(pubKeyBase64)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return b64ToB64Url(btoa(String.fromCharCode(...new Uint8Array(digest)))).slice(0, 16)
}

function _b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

function _bytesToB64(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
}

/** Sign classroom setup data. Returns base64 signature. */
export async function signSetup(data: {
  name: any
  meta: any
  modules: any
  members: any
  createdBy: string
  timestamp: number
  communicationConfig?: any
}): Promise<string> {
  if (!_privateKey) throw new Error('Crypto identity not initialized')
  const payload = new TextEncoder().encode(
    JSON.stringify({ name: data.name, meta: data.meta, modules: data.modules, members: data.members, createdBy: data.createdBy, timestamp: data.timestamp, communicationConfig: data.communicationConfig })
  )
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, _privateKey, payload)
  return _bytesToB64(sig)
}

/** Verify a setup signature against a given public key (base64 raw). */
export async function verifySetup(
  data: { name: any; meta: any; modules: any; members: any; createdBy: string; timestamp: number; communicationConfig?: any },
  signatureBase64: string,
  signerPubKeyBase64: string
): Promise<boolean> {
  try {
    const pubKey = await crypto.subtle.importKey(
      'raw',
      _b64ToBytes(signerPubKeyBase64),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
    const payload = new TextEncoder().encode(
      JSON.stringify({ name: data.name, meta: data.meta, modules: data.modules, members: data.members, createdBy: data.createdBy, timestamp: data.timestamp, communicationConfig: data.communicationConfig })
    )
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pubKey, _b64ToBytes(signatureBase64), payload)
  } catch {
    return false
  }
}

// --- Signed live-state primitives (presence, room records, chat) ---

// Bound into signed bodies so a signature for `users[k]` can't be replayed as `rooms[k]`.
export type SignedContainer = 'users' | 'rooms' | 'chat' | 'messages'

export interface Envelope {
  signer: string
  nonce: number
  signature: string
}

// Deterministic JSON: keys sorted recursively, arrays preserve order. Must be
// byte-identical across peers so signatures verify.
export function canonicalize(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalize(v === undefined ? null : v)).join(',') + ']'
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}'
}

function buildSignedBody(
  payload: any,
  signer: string,
  nonce: number,
  key: string,
  container: SignedContainer
): Uint8Array<ArrayBuffer> {
  const body = canonicalize({ payload, signer, nonce, key, container })
  return new TextEncoder().encode(body)
}

export async function signEntry(
  container: SignedContainer,
  key: string,
  payload: any,
  nonce: number = Date.now()
): Promise<Envelope> {
  if (!_privateKey) throw new Error('Crypto identity not initialized')
  if (!_publicKeyBase64) throw new Error('Crypto identity not initialized')
  const signer = _publicKeyBase64
  const body = buildSignedBody(payload, signer, nonce, key, container)
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, _privateKey, body)
  return { signer, nonce, signature: _bytesToB64(sig) }
}

// Proves integrity only. Freshness (newest nonce wins, stale presence) and
// authorization (may this signer write this entry?) are the caller's job.
export async function verifyEntry(
  container: SignedContainer,
  key: string,
  payload: any,
  envelope: Envelope | null | undefined
): Promise<boolean> {
  if (!envelope || typeof envelope !== 'object') return false
  if (typeof envelope.signer !== 'string' || typeof envelope.signature !== 'string') return false
  if (typeof envelope.nonce !== 'number' || !Number.isFinite(envelope.nonce)) return false
  try {
    const pubKey = await crypto.subtle.importKey(
      'raw',
      _b64ToBytes(envelope.signer),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
    const body = buildSignedBody(payload, envelope.signer, envelope.nonce, key, container)
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pubKey,
      _b64ToBytes(envelope.signature),
      body
    )
  } catch {
    return false
  }
}

/**
 * One-time migration from legacy random peerIDs to cryptographic pubkey identities.
 * Runs only once per browser (guarded by migrationV2Done flag in IndexedDB).
 * Detection: presence of the old 'peerID_' key in LocalStorage means this browser
 * has a legacy identity. All locally stored classrooms are claimed by the new pubkey,
 * teacher lists are wiped, and the old LocalStorage key is removed.
 * Returns true if migration ran.
 */
export async function runMigrationIfNeeded(): Promise<boolean> {
  const db = getCryptoDB()

  if (await db.getMigrationDone()) return false

  // Old version stored peerID_ via SecureLS (AES-encrypted)
  let legacyID: string | null = null
  try {
    const ls = new SecureLS({ encodingType: 'aes' })
    legacyID = ls.get('peerID_') || null
  } catch {
    // SecureLS throws if the key doesn't exist or decryption fails
  }

  if (!legacyID) {
    await db.setMigrationDone()
    return false
  }

  const myPubKey = getPeerID(false)
  const classrooms = await db.getAll()

  for (const classroom of classrooms) {
    // Only claim classrooms that belonged to this user's old identity
    if (classroom.data?.createdBy !== legacyID) continue

    const timestamp = Date.now()
    const data = {
      ...classroom.data,
      createdBy: myPubKey,
      members: { ...classroom.data.members, teacher: [] },
    }

    const signature = await signSetup({
      name: data.name,
      meta: data.meta,
      modules: data.modules,
      members: data.members,
      createdBy: data.createdBy,
      timestamp,
      communicationConfig: data.communicationConfig,
    })

    data.setupSigner = myPubKey
    data.setupSignature = signature

    await db.put({ id: classroom.id, data, timestamp, hash: null })
  }

  try {
    const ls = new SecureLS({ encodingType: 'aes' })
    ls.remove('peerID_')
  } catch {
    localStorage.removeItem('peerID_')
  }
  await db.setMigrationDone()
  return true
}

export function clone(object: any) {
  if (object !== undefined) return JSON.parse(JSON.stringify(object))
}

export function removeKeysStartingWithSecret(obj: any) {
  if (obj === null || obj === undefined) return

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      if (obj[i] !== null && typeof obj[i] === 'object') {
        removeKeysStartingWithSecret(obj[i])
      }
    }
    return
  }

  for (let key in obj) {
    // Only process non-null objects
    if (obj[key] !== null && typeof obj[key] === 'object') {
      removeKeysStartingWithSecret(obj[key])
      if (Array.isArray(obj[key])) {
        obj[key] = obj[key].filter((item) => item !== undefined)
      } else if (Object.keys(obj[key]).length === 0) {
        delete obj[key]
      }
    }
    if (key.toLowerCase().startsWith('secret')) {
      delete obj[key]
    }
  }
}

export function deepEqual(object1, object2) {
  const keys1 = Object.keys(object1)
  const keys2 = Object.keys(object2)
  if (keys1.length !== keys2.length) {
    return false
  }
  for (const key of keys1) {
    const val1 = object1[key]
    const val2 = object2[key]
    const areObjects = isObject(val1) && isObject(val2)
    if (
      (areObjects && !deepEqual(val1, val2)) ||
      (!areObjects && val1 !== val2)
    ) {
      return false
    }
  }
  return true
}
function isObject(object) {
  return object != null && typeof object === 'object'
}

/**
 * Compares two communication config objects for equality
 * @param oldConfig The old communication config
 * @param newConfig The new communication config
 * @returns True if the configs are equal, false otherwise
 */
export function compareCommunicationConfig(
  oldConfig: any,
  newConfig: any
): boolean {
  if (!oldConfig && !newConfig) return true

  if (!oldConfig || !newConfig) return false

  if (oldConfig.communicationMethod !== newConfig.communicationMethod)
    return false

  // Compare websocket URL for websocket method
  if (
    oldConfig.communicationMethod === 'Websocket' &&
    oldConfig.websocketUrl !== newConfig.websocketUrl
  ) {
    return false
  }

  // Compare signaling server for WebRTC method
  if (oldConfig.communicationMethod === 'WebRTC') {
    const oldSignaling = Array.isArray(oldConfig.signalingServer)
      ? oldConfig.signalingServer
      : [oldConfig.signalingServer]
    const newSignaling = Array.isArray(newConfig.signalingServer)
      ? newConfig.signalingServer
      : [newConfig.signalingServer]

    if (oldSignaling[0] !== newSignaling[0]) return false

    const oldConfigStr =
      typeof oldConfig.webrtcConfig === 'string'
        ? oldConfig.webrtcConfig
        : JSON.stringify(oldConfig.webrtcConfig)
    const newConfigStr =
      typeof newConfig.webrtcConfig === 'string'
        ? newConfig.webrtcConfig
        : JSON.stringify(newConfig.webrtcConfig)

    try {
      const oldParsed =
        typeof oldConfig.webrtcConfig === 'string'
          ? JSON.parse(oldConfig.webrtcConfig)
          : oldConfig.webrtcConfig
      const newParsed =
        typeof newConfig.webrtcConfig === 'string'
          ? JSON.parse(newConfig.webrtcConfig)
          : newConfig.webrtcConfig

      return deepEqual(oldParsed, newParsed)
    } catch (e) {
      // If JSON parsing fails, fall back to string comparison
      return oldConfigStr === newConfigStr
    }
  }

  return true
}

/*
 * Extracts the communication configuration from the URL.
 * @returns {Object|null} The parsed communication configuration object, or null if not found.
 */
export function extractCommunicationConfigFromUrl() {
  const urlParams = new URLSearchParams(window.location.search)
  let commParam = urlParams.get('comm')

  if (!commParam) {
    // If not found, check if it's embedded in the path
    // The URL format might be /?/classroom/id?comm=xyz
    const searchPath = window.location.search.slice(1)
    const pathQuerySplit = searchPath.split('?')

    if (pathQuerySplit.length > 1) {
      const embeddedParams = new URLSearchParams('?' + pathQuerySplit[1])
      commParam = embeddedParams.get('comm')
    }
  }

  // If still not found, check for hash fragments
  if (!commParam && window.location.hash) {
    const hashParams = new URLSearchParams(window.location.hash.substring(1))
    commParam = hashParams.get('comm')
  }

  if (commParam) {
    try {
      const decodedConfig = decodeCommConfig(commParam)
      return decodedConfig
    } catch (e) {
      console.error('Failed to decode communication config from URL:', e)
    }
  }
  return null
}

/**
 * Updates the URL hash with the current communication config
 */
export function updateUrlWithCommConfig(commConfig: any) {
  try {
    const configToEncode = { ...commConfig }
    const encodedConfig = encodeCommConfig(configToEncode)

    if (!encodedConfig) {
      // If encoding returns null (default config), clean the URL instead
      cleanUrlAfterCommConfigExtraction(true)
      return
    }

    const url = new URL(window.location.href)
    url.hash = `comm=${encodedConfig}`

    window.history.replaceState(null, '', url.toString())
  } catch (e) {
    console.error('Error updating URL with comm config:', e)
  }
}

/**
 * Cleans the URL by removing the communication config hash parameter
 * and updates browser history without causing a page reload
 * @param shouldClean Whether to actually clean the URL (default: true)
 */
export function cleanUrlAfterCommConfigExtraction(shouldClean: boolean = true) {
  if (!shouldClean) {
    return // Don't clean if user prefers to keep config in URL
  }

  if (window.location.hash && window.location.hash.includes('comm=')) {
    const url = new URL(window.location.href)

    url.hash = ''

    window.history.replaceState({}, document.title, url.pathname + url.search)
  }
}

/**
 * Checks if a WebRTC configuration is using default settings
 */
function isDefaultWebRTCConfig(config: any): boolean {
  const defaultSignalingServer = 'wss://rooms.deno.dev'
  const defaultWebRTCConfig = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun3.l.google.com:19302' },
      { urls: 'stun:stun4.l.google.com:19302' },
    ],
    iceTransportPolicy: 'all',
    iceCandidatePoolSize: 10,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  }

  // Check signaling server
  const hasDefaultSignaling =
    !config.signalingServer ||
    (Array.isArray(config.signalingServer) &&
      config.signalingServer.length === 1 &&
      config.signalingServer[0] === defaultSignalingServer)

  // Check WebRTC config
  const hasDefaultConfig =
    !config.webrtcConfig || deepEqual(config.webrtcConfig, defaultWebRTCConfig)

  return hasDefaultSignaling && hasDefaultConfig
}

/**
 * Encodes a communication config object for secure storage
 * @param config The communication configuration object
 * @returns Base64 encoded string of the config or "ws" for default websocket
 */
export function encodeCommConfig(config: any) {
  try {
    if (!config) return null

    // Special case: if using WebSocket with default server, return "ws"
    if (
      config.communicationMethod === 'Websocket' &&
      (!config.websocketUrl ||
        config.websocketUrl === process.env.WEBSOCKET_SERVER ||
        config.websocketUrl === 'wss://demos.yjs.dev')
    ) {
      return 'ws'
    }

    // Special case: if using WebRTC with default configuration, return null (no encoding needed)
    if (
      config.communicationMethod === 'WebRTC' &&
      isDefaultWebRTCConfig(config)
    ) {
      return null
    }

    // Map long keys to short ones
    const shortConfig: any = {}
    if (config.communicationMethod) {
      shortConfig.m = config.communicationMethod
    }
    if (config.websocketUrl) {
      shortConfig.w = config.websocketUrl
    }
    if (config.webrtcConfig) {
      shortConfig.c = config.webrtcConfig
    }
    if (config.signalingServer) {
      shortConfig.s = config.signalingServer
    }

    const jsonConfig = JSON.stringify(shortConfig)
    // Compress and encode for URL safety
    return LZString.compressToEncodedURIComponent(jsonConfig)
  } catch (e) {
    console.error('Failed to encode communication config:', e)
    return null
  }
}

/**
 * Decodes a communication config string back to an object
 * @param encodedConfig The encoded config string
 * @returns Decoded configuration object, or null if invalid
 */
export function decodeCommConfig(encodedConfig: string) {
  try {
    if (!encodedConfig) return null

    // Special case: handle "ws" shorthand for default websocket
    if (encodedConfig === 'ws') {
      return {
        communicationMethod: 'Websocket',
      }
    }

    const jsonConfig = LZString.decompressFromEncodedURIComponent(encodedConfig)
    const shortConfig = JSON.parse(jsonConfig)
    // Reverse the key mapping
    const config: any = {}
    if (shortConfig.m) {
      config.communicationMethod = shortConfig.m
    }
    if (shortConfig.w) {
      config.websocketUrl = shortConfig.w
    }
    if (shortConfig.c) {
      config.webrtcConfig = shortConfig.c
    }
    if (shortConfig.s) {
      config.signalingServer = shortConfig.s
    }
    return config
  } catch (e) {
    console.error('Failed to decode communication config:', e)
    return null
  }
}
