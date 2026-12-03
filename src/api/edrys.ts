/**
 * This the Edrys javascript client library.
 * Properties:
 *  Edrys.ready
 *  Edrys.role
 *  Edrys.username
 *  Edrys.module
 *  Edrys.debug (set to true/false to enable/disable module debugging)
 *  Edrys.liveClass (read-only snapshot, rebuilt on every update; use Edrys.getState to share data)
 *  Edrys.liveRoom
 *  Edrys.liveUser (displayName is the short ID; username is the name the user chose, or null, and isn't unique)
 *  Edrys.roomLabel (the room's name for display; key data on Edrys.liveUser.room, which a rename doesn't change)
 *  Edrys.theme ('light' or 'dark', the classroom's theme; also on <html data-theme>)
 *  Edrys.language (the user's UI language, e.g. 'en', 'de', 'ar'; also on <html lang>)
 * Functions:
 *  Edrys.sendMessage(subject, body)
 *  Edrys.onMessage(({from, subject, body}) => { // Called when a message is received in your room })
 *  Edrys.onUpdate(() => { // Called when any Edrys properties change })
 *  Edrys.onReady(() => { // Called when Edrys is ready })
 *  Edrys.onTheme((theme) => { // Called when the classroom's theme changes }), returns an unsubscribe function
 *  Edrys.onLanguage((language) => { // Called when the user picks another language }), returns an unsubscribe function
 *  Edrys.getState(key, type, value) // Get a state from the live class
 *  Edrys.updateState(() => { // Update the state of the live class })
 *  Edrys.clearState(key) // Clear a state from the live class
 *  Edrys.sendStream(stream, options) // Send a MediaStream, returns { stop(), updateStream(newStream) }
 *  Edrys.onStream(handler, options) // Receive a MediaStream, returns { stop() }
 */

import * as Y from 'yjs'
;(window as any).Y = Y
import * as YP from 'y-protocols/awareness'
import { RoomAwarenessManager } from './awarenessManager'
import { unpack, pack } from 'msgpackr'
import {
  StreamServer,
  StreamClient,
  WebSocketStreamServer,
  WebSocketStreamClient,
} from './streamHandler'
import { debug, enableDebug, disableDebug, disableSpecificDebug } from './debugHandler'

const EXTERN = 'extern'
var awareness: any
var awarenessManager: any
var liveClass = false
var doc: any
var callback = { onReady: false, onUpdate: false }
// Latched when the $Edrys.ready dispatch is scheduled, so concurrent EXTERN
// updates can't each queue their own.
var readyScheduled = false
var rtcConfig: RTCConfiguration | null = null

function LOG(...args) {
  if (window['Edrys'].debug)
    debug.api.general(
      `Edrys (${window['Edrys'].module.name || 'not ready'}):`,
      ...args
    )
}

function WARN(...args) {
  const moduleName = window['Edrys']?.module?.name || 'not ready';
  debug.api.general(`Edrys (${moduleName}):`, ...args);
}

function encode(value: any): string {
  try {
    // Convert MessagePack binary data to Base64 string
    const packed = pack(value)
    const binaryString = Array.from(packed, byte => String.fromCharCode(byte)).join('')
    
    return btoa(binaryString)
  } catch (error) {
    console.error('[Edrys] Encoding failed:', error)
    throw error
  }
}

function decode(value: string): any {
  try {
    // Convert Base64 string back to binary data then unpack
    const binary = atob(value)
    const bytes = new Uint8Array([...binary].map((c) => c.charCodeAt(0)))
    return unpack(bytes)
  } catch (error) {
    throw error
  }
}

// Only the edrys-Lite page that embeds the module talks to it. Any other window
// holding a reference to this one (a child frame of the module, an opener) can
// post here too and must neither be trusted nor pin the origin. Inlined
// (data:/srcdoc) modules have the same parent, so this holds for them as well.
function isFromParent(e: MessageEvent): boolean {
  return e.source !== null && e.source === window.parent
}

// The parent sends its theme with every update and on each change. The
// attribute lets edrys-module.css follow it; the event is for modules that
// color things in JavaScript (editors, terminals).
function applyTheme(theme: any) {
  if (theme !== 'light' && theme !== 'dark') return
  if (window['Edrys'].theme === theme) return

  window['Edrys'].theme = theme
  document.documentElement.dataset.theme = theme
  dispatchEvent(
    new CustomEvent('$Edrys.theme', {
      bubbles: false,
      detail: { theme },
    })
  )
}

// The user's UI language, sent with every update and on each change. Only
// <html lang> is set, not dir: an untranslated module would get mirrored.
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/
function applyLanguage(language: any) {
  if (typeof language !== 'string' || !LANGUAGE.test(language)) return
  document.documentElement.lang = language
  if (window['Edrys'].language === language) return

  window['Edrys'].language = language
  dispatchEvent(
    new CustomEvent('$Edrys.language', {
      bubbles: false,
      detail: { language },
    })
  )
}

// The class design's main color and the text on it, sent with the theme.
// Set over edrys-module.css's own as inline variables on <html>; anything
// but two #rrggbb colors (the Standard design) clears them.
const HEX = /^#[0-9a-f]{6}$/i
function applyAccent(accent: any) {
  const style = document.documentElement.style
  if (HEX.test(accent?.primary) && HEX.test(accent?.onPrimary)) {
    style.setProperty('--edrys-primary', accent.primary)
    style.setProperty('--edrys-on-primary', accent.onPrimary)
  } else {
    style.removeProperty('--edrys-primary')
    style.removeProperty('--edrys-on-primary')
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Internal function to get WebRTC config
async function getWebRTCConfig(origin: string): Promise<RTCConfiguration> {
  // Request WebRTC config if not already available
  if (!rtcConfig) {
    window.parent.postMessage(
      {
        event: 'requestWebRTCConfig',
      },
      origin
    )

    // Wait for config response
    rtcConfig = await new Promise<RTCConfiguration>((resolve) => {
      const handler = (e: MessageEvent) => {
        if (isFromParent(e) && e.data?.event === 'webrtcConfig') {
          window.removeEventListener('message', handler)
          resolve(e.data.config)
        }
      }
      window.addEventListener('message', handler)
    })
  }
  return rtcConfig
}

// pagehide, not unload: unload is being phased out (Chrome) and fires
// unreliably on mobile.
window.addEventListener('pagehide', () => {
  window.parent.postMessage(
  {
    event: 'reload',
    module: window['Edrys']?.module?.url || '*',
  },
  window['Edrys']?.origin
)
})


window['Edrys'] = {
  origin: null,
  ready: false,
  role: undefined,
  username: undefined,
  liveClass: undefined,
  liveRoom: undefined,
  liveUser: undefined,
  roomLabel: undefined,
  module: undefined,
  class_id: undefined,
  theme: undefined,
  language: 'en',
  _debug: false,

  get debug() {
    return this._debug;
  },

  set debug(value) {
    this._debug = value;
    if (value) {
      enableDebug('edrysModule,api:*');
    } else {
      disableSpecificDebug('edrysModule,api:*');
    }
  },

  onReady(handler) {
    callback.onReady = true

    if (window['Edrys'].ready) {
      LOG('READY')
      handler(window['Edrys'])
    } else
      // `once`: onReady is one-shot init (e.g. monaco.editor.create(), which
      // throws on a second run against the same element).
      window.addEventListener(
        '$Edrys.ready',
        (e) => {
          LOG('READY')
          handler(window['Edrys'])
        },
        { once: true }
      )
  },
  onUpdate(handler) {
    callback.onUpdate = true
    window.addEventListener('$Edrys.update', (e) => {
      if (window['Edrys'].ready) {
        LOG('UPDATE')
        handler(window['Edrys'])
      }
    })
  },

  onTheme(handler) {
    const listener = (e: Event) => handler((e as CustomEvent).detail.theme)
    window.addEventListener('$Edrys.theme', listener)
    return () => window.removeEventListener('$Edrys.theme', listener)
  },

  onLanguage(handler) {
    const listener = (e: Event) => handler((e as CustomEvent).detail.language)
    window.addEventListener('$Edrys.language', listener)
    return () => window.removeEventListener('$Edrys.language', listener)
  },

  onMessage(handler, promiscuous = false) {
    const listener = (e: Event) => {
      const customEvent = e as CustomEvent
      if (
        !promiscuous &&
        customEvent.detail.module != window['Edrys'].module?.url
      )
        return

      const message = customEvent.detail

      if (!message?._decoded) {
        try {
          message.body = decode(message.body)
          message._decoded = true
        } catch (e) {
          WARN('Error decoding message =>', message, e)
          return
        }
      }

      LOG('RECEIVED MESSAGE', message.subject, message.body)

      handler(message)
    }

    window.addEventListener('$Edrys.message', listener)

    return () => window.removeEventListener('$Edrys.message', listener)
  },
  sendMessage: (subject: any, body: any, user?: string) => {
    if (typeof subject !== 'string') subject = JSON.stringify(subject)

    LOG('SENDING MESSAGE', subject, body)

    try {
      body = encode(body)
    } catch (e) {
      debug.api.general('Edrys: Error encoding message =>', body, e)
      return
    }

    window.parent.postMessage(
      {
        event: 'message',
        subject,
        body,
        module: window['Edrys'].module.url,
        user,
      },
      window['Edrys'].origin
    )
  },

  setItem(key, value) {
    localStorage.setItem(
      `${window['Edrys'].class_id}.${window['Edrys'].liveUser.room}.${key}`,
      value
    )
  },
  getItem(key) {
    return localStorage.getItem(
      `${window['Edrys'].class_id}.${window['Edrys'].liveUser.room}.${key}`
    )
  },

  clearState(key: string) {
    doc.getMap('rooms').get(window['Edrys'].liveUser.room).delete(key)
  },
  updateState(callback: () => void, origin: any) {
    doc.transact(callback, origin)
  },
  getState(
    key?: string,
    type?:
      | 'Map'
      | 'Array'
      | 'Text'
      | 'XmlFragment'
      | 'XmlText'
      | 'XmlElement'
      | 'Value'
      | 'Awareness',
    value?: any
  ) {
    if (type === 'Awareness') {
      if (!awarenessManager) {
        throw new Error(
          "Edrys: awareness is not available yet — call getState(…, 'Awareness') from within onReady()."
        )
      }
      return awarenessManager.getAwareness(
        window['Edrys'].liveUser.room + '.' + key
      )
    }

    const map = doc.getMap('rooms').get(window['Edrys'].liveUser.room)

    if (!key) {
      return map
    }

    if (
      map.has(key) &&
      (type !== 'Value' || (type === 'Value' && value === undefined))
    ) {
      return map.get(key)
    }

    let state: any

    switch (type) {
      case 'Map':
        state = new Y.Map()
        break
      case 'Array':
        state = new Y.Array()
        break
      case 'Text':
        state = new Y.Text()
        break
      case 'XmlFragment':
        state = new Y.XmlFragment()
        break
      case 'XmlText':
        state = new Y.XmlText()
        break
      case 'XmlElement':
        state = new Y.XmlElement()
        break

      case 'Value':
        if (value === undefined) {
          return
        }

        const oldState = map.get(key)

        if (JSON.stringify(oldState) === JSON.stringify(value)) {
          return oldState
        }

        state = value
        break

      default:
        WARN('Unknown type =>', type)
        return
    }

    map.set(key, state)

    return state
  },

  async sendStream(stream: MediaStream, options: any = {}) {
    const method = options.method || 'webrtc'

    debug.api.general(`Streaming using method: ${method}`)

    if (method === 'websocket') {
      const streamName = options.streamName || this.module.stationConfig?.streamName || 'Camera 1'
      const wsServer = new WebSocketStreamServer(this, stream, { ...options, streamName })
      return {
        stop: () => wsServer.stop(),
        updateStream: (newStream: MediaStream) => wsServer.updateStream(newStream),
      }
    } else {
      const config = await getWebRTCConfig(this.origin)

      const streamName = options.streamName || this.module.stationConfig?.streamName
      const peerServerConfig = options.peerServerConfig || this.module.stationConfig?.peerServerConfig

      const streamServer = new StreamServer(this, stream, config, streamName, peerServerConfig)
      return {
        stop: () => streamServer.stop(),
        updateStream: (newStream: MediaStream) => streamServer.updateStream(newStream),
      }
    }
  },
  onStream(handler, options: any = {}) {
    const method = options.method || 'webrtc'

    debug.api.general(`Receiving stream using method: ${method}`)

    if (method === 'websocket') {
      const streamName = options.streamName || this.module.stationConfig?.streamName || 'Camera 1'
      const wsClient = new WebSocketStreamClient(this, handler, { ...options, streamName })
      return Promise.resolve({
        stop: () => wsClient.stop(),
      })
    } else {
      return getWebRTCConfig(this.origin).then(async (config) => {
        const defaultStreamName = options.streamName || this.module.stationConfig?.streamName || "Camera 1"
        const peerServerConfig = options.peerServerConfig || this.module.stationConfig?.peerServerConfig
        
        const streamClient = new StreamClient(this, handler, config, defaultStreamName, peerServerConfig)
        
        return {
          stop: () => streamClient.stop(),
        }
      })
    }
  },

  importDebug() {
    return debug.edrysModule
  },
}

// Present users, as last handed over by the parent (not part of the doc).
var liveUsers: Record<string, any> = {}
var givenRoomLabel: string | undefined

function update() {
  const liveClass = {
    users: JSON.parse(JSON.stringify(liveUsers)),
    rooms: doc.getMap('rooms').toJSON(),
  }

  Object.entries(liveClass.rooms).forEach(([name, data]) => {
    return { name, data }
  })

  Object.entries(liveClass.users).forEach(([n, u]) => {
    ;(u as any).name = n
  })

  window['Edrys'].liveClass = liveClass
  window['Edrys'].liveUser = liveClass.users[window['Edrys'].username]
  window['Edrys'].liveRoom = window['Edrys'].liveUser
    ? liveClass.rooms[window['Edrys'].liveUser.room]
    : undefined
  //window['Edrys'].liveRoom.name = window['Edrys'].liveUser.room
  window['Edrys'].roomLabel = givenRoomLabel ?? window['Edrys'].liveUser?.room
}

function dispatchUpdate() {
  update()
  dispatchEvent(
    new CustomEvent('$Edrys.update', {
      bubbles: false,
    })
  )
}

window.addEventListener(
  'message',
  function (e) {
    if (!isFromParent(e)) {
      debug.api.general('[Edrys Security] Rejected message from a non-parent window:', e.origin);
      return;
    }

    if (!window['Edrys'].origin) {
      window['Edrys'].origin = e.origin;
      debug.api.general('[Edrys Security] Trusted origin set to:', e.origin);
    } else if (window['Edrys'].origin !== e.origin) {
      debug.api.general('[Edrys Security] Rejected message from:', e.origin);
      return;
    }

    switch (e.data.event) {
      case 'update':
        window['Edrys'].role = e.data.role
        window['Edrys'].username = e.data.username
        window['Edrys'].module = e.data.module

        if (!doc) {
          doc = new Y.Doc()
          awareness = new YP.Awareness(doc)
          awarenessManager = new RoomAwarenessManager(awareness)

          doc.getMap('rooms')

          doc.on('update', (state, origin) => {
            update()

            LOG('DOC', state, origin)
            if (origin === EXTERN) {
              // onReady can only be sent if it has been updated by the parent
              if (!window['Edrys'].ready && !readyScheduled && liveClass) {
                // Latch synchronously: `ready` is only set inside the timeout
                // below, so every EXTERN update in that 1s window would
                // otherwise pass the guard and re-run module init.
                readyScheduled = true
                this.setTimeout(() => {
                  window['Edrys'].ready = true

                  if (callback.onReady) {
                    dispatchEvent(
                      new CustomEvent('$Edrys.ready', {
                        bubbles: false,
                        detail: e.data,
                      })
                    )
                  } else if (callback.onUpdate) {
                    dispatchUpdate()
                  }
                }, 1000)

                // onUpdate is called only on changes within the room
                doc
                  .getMap('rooms')
                  //.get(window['Edrys'].liveUser.room)
                  .observeDeep((_event, _transact) => {
                    // debug.api.general('ROOM UPDATE')
                    dispatchUpdate()
                  })

                // needs to be called initially
                setTimeout(function () {
                  dispatchUpdate()
                }, 500)
              }

              return
            }

            window.parent.postMessage(
              {
                event: 'state',
                data: state,
              },
              window['Edrys'].origin
            )
          })

          awareness.on('update', ({ added, updated, removed }, origin) => {
            if (origin === EXTERN) return
            const changedClients = added.concat(updated, removed)
            window.parent.postMessage(
              {
                event: 'awareness',
                data: YP.encodeAwarenessUpdate(awareness, changedClients),
              },
              window['Edrys'].origin
            )
          })

        }

        try {
          window['Edrys'].module.config = JSON.parse(e.data.module.config)
        } catch (e) {}
        try {
          window['Edrys'].module.studentConfig = JSON.parse(
            e.data.module.studentConfig
          )
        } catch (e) {}
        try {
          window['Edrys'].module.teacherConfig = JSON.parse(
            e.data.module.teacherConfig
          )
        } catch (e) {}
        try {
          window['Edrys'].module.stationConfig = JSON.parse(
            e.data.module.stationConfig
          )
        } catch (e) {}

        window['Edrys'].class_id = e.data.class_id
        // first: onTheme handlers read the colors
        applyAccent(e.data.accent)
        applyTheme(e.data.theme)
        applyLanguage(e.data.language)

        if (e.data.users) {
          const changed =
            JSON.stringify(e.data.users) !== JSON.stringify(liveUsers) ||
            e.data.roomLabel !== givenRoomLabel
          liveUsers = e.data.users
          givenRoomLabel = e.data.roomLabel
          if (changed && window['Edrys'].ready) dispatchUpdate()
          else if (changed && liveClass) update()
        }

        if (e.data.liveClass) {
          liveClass = true
          Y.applyUpdate(doc, e.data.liveClass, EXTERN)
        }

        break
      case 'state':
        // Remote peer update relayed by the parent. EXTERN stops
        // doc.on('update') posting it straight back.
        if (e.data.data && doc) {
          Y.applyUpdate(doc, new Uint8Array(e.data.data), EXTERN)
        }
        break
      case 'awareness':
        if (e.data.data && awareness) {
          YP.applyAwarenessUpdate(awareness, new Uint8Array(e.data.data), EXTERN)
        }
        break
      case 'message':
        // available: e.data.from, e.data.subject, e.data.body
        break
      case 'echo':
        debug.api.general('ECHO:', e.data)
        break
      case 'webrtcConfig':
        rtcConfig = e.data.config
        break
      case 'theme':
        // first: onTheme handlers read the colors
        applyAccent(e.data.accent)
        applyTheme(e.data.theme)
        break
      case 'language':
        applyLanguage(e.data.language)
        break
      default:
        break
    }

    // update events are only triggered internally, if the state changes;
    // theme and language events only by applyTheme/applyLanguage, on a change.
    if (e.data.event !== 'update' && e.data.event !== 'theme' && e.data.event !== 'language') {
      dispatchEvent(
        new CustomEvent('$Edrys.' + e.data.event, {
          bubbles: false,
          detail: {
            ...e.data,
            _validatedOrigin: e.origin
          }
        })
      )
    }
  },
  false
)

function checkReady() {
  if (!window['Edrys'].ready) {
    WARN('Module not ready yet ...')
    window.parent.postMessage(
      {
        event: 'reload',
        module: window['Edrys']?.module?.url || '*',
      },
      window['Edrys']?.origin
    )

    setTimeout(function () {
      checkReady()
    }, 5000)
  }
}

//setTimeout(() => {
//  checkReady()
//}, 8000)

// add an addEventListener for the onload event if everything has been loaded, included all scripts
window.addEventListener('load', () => {
  setTimeout(function () {
    checkReady()
  }, 2000)
});