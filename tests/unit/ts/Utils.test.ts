import { describe, test, expect, vi, beforeEach } from 'vitest';
import * as YAML from 'js-yaml';
import {
  scrapeModule,
  parseClassroom,
  normalizeClassroom,
  sameKey,
  isMember,
  validateUrl,
  infoHash,
  deepEqual,
  compareCommunicationConfig,
  extractCommunicationConfigFromUrl,
  updateUrlWithCommConfig,
  cleanUrlAfterCommConfigExtraction,
  encodeCommConfig,
  decodeCommConfig,
  stripPubKey,
  removeKeysStartingWithSecret,
  roomSlot,
  localized,
} from '../../../src/ts/Utils';

vi.mock('js-yaml', () => ({
  load: vi.fn(),
  dump: vi.fn(),
}));

vi.mock('secure-ls', () => {
  return {
    default: vi.fn().mockImplementation(() => ({
      get: vi.fn(),
      set: vi.fn(),
    }))
  };
});

describe('Utils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Basic Utilities', () => {
    test('stripPubKey removes padding characters', () => {
      expect(stripPubKey('ABCdef==')).toBe('ABCdef')
      expect(stripPubKey('ABCdef=')).toBe('ABCdef')
      expect(stripPubKey('ABCdef')).toBe('ABCdef')
      expect(stripPubKey('AB+C/def=')).toBe('AB+C/def')
    });

    test('validateUrl should work for valid and invalid URLs', () => {
      expect(validateUrl('https://example.com')).toBe(true);
      expect(validateUrl('invalid-url')).toBe(false);
    });

    test('infoHash should generate unique strings of specified length', () => {
      const hash = infoHash(20);
      expect(hash).toHaveLength(20);
      expect(typeof hash).toBe('string');
      
      // Test uniqueness
      const hashes = new Set();
      for (let i = 0; i < 10; i++) {
        hashes.add(infoHash());
      }
      expect(hashes.size).toBe(10);
    });

    test('deepEqual should correctly compare objects', () => {
      expect(deepEqual({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } })).toBe(true);
      expect(deepEqual({ a: 1 }, { a: 2 })).toBe(false);
    });
  });

  describe('room colors', () => {
    const rooms = ['Lobby', 'Room 1', 'Room 2', 'Station abc'];

    test('the Lobby and "all rooms" are neutral', () => {
      expect(roomSlot('Lobby', rooms)).toBeNull();
      expect(roomSlot('*', rooms)).toBeNull();
    });

    test('rooms take palette slots by position, without a slot for the Lobby', () => {
      expect(roomSlot('Room 1', rooms)).toBe(roomSlot('Room 1', ['Room 1']));
      expect(new Set(rooms.slice(1).map(r => roomSlot(r, rooms))).size).toBe(3);
    });
  });

  // Forking someone else's classroom runs this, so their secrets don't leak.
  describe('comparing keys', () => {
    test('ignores base64 padding, as signature checks do', () => {
      expect(sameKey('abc=', 'abc')).toBe(true);
      expect(sameKey('abc', 'abd')).toBe(false);
      expect(sameKey('', '')).toBe(false);
      expect(sameKey(undefined, 'abc')).toBe(false);
      expect(isMember(['x', 'abc=='], 'abc')).toBe(true);
      expect(isMember(['x'], 'abc')).toBe(false);
      expect(isMember(undefined, 'abc')).toBe(false);
    });
  });

  describe('importing a classroom', () => {
    test('fills in missing meta, members and modules', () => {
      const classroom = parseClassroom(JSON.stringify({ name: 'Bare' }));

      expect(classroom.members).toEqual({ teacher: [], student: [] });
      expect(classroom.modules).toEqual([]);
      expect(classroom.meta).toMatchObject({ description: '', defaultNumberOfRooms: 0 });
    });

    test('keeps what is there, and gives older modules a showInCustom', () => {
      const classroom = parseClassroom(JSON.stringify({
        meta: { description: 'kept', defaultNumberOfRooms: 2 },
        members: { teacher: ['t1', 42], student: ['*'] },
        modules: [
          { url: 'a', showIn: ['lobby', 'station'] },
          { url: 'b', showIn: 'Room 1' },
          { url: 'c', showInCustom: 'teacher-only', showIn: ['*'] },
        ],
      }));

      expect(classroom.meta).toMatchObject({ description: 'kept', defaultNumberOfRooms: 2 });
      expect(classroom.modules.map((m: any) => m.showInCustom)).toEqual(['lobby, station', 'Room 1', 'teacher-only']);
    });

    test('brings its setup only: no members, owner or setup signature', () => {
      const classroom = parseClassroom(JSON.stringify({
        name: 'From elsewhere',
        createdBy: 'their-key',
        setupSigner: 'their-key',
        setupSignature: 'sig',
        members: { teacher: ['t1'], student: ['s1'] },
        modules: [{ url: 'a' }],
      }));

      expect(classroom.members).toEqual({ teacher: [], student: [] });
      expect(classroom).not.toHaveProperty('createdBy');
      expect(classroom).not.toHaveProperty('setupSigner');
      expect(classroom).not.toHaveProperty('setupSignature');
      expect(classroom.name).toBe('From elsewhere');
      expect(classroom.modules).toHaveLength(1);
    });

    test('normalizing alone keeps the members (a class of your own)', () => {
      const data = normalizeClassroom({ members: { teacher: ['t1', 42], student: ['*'] } });
      expect(data.members).toEqual({ teacher: ['t1'], student: ['*'] });
    });

    test('a class without a design gets Standard, one with a design keeps it', () => {
      expect(normalizeClassroom({}).meta.design).toBe('standard');
      expect(normalizeClassroom({ meta: { design: 'compact' } }).meta.design).toBe('compact');
    });

    test('drops the unused selfAssign setting of older files', () => {
      expect(normalizeClassroom({ meta: { selfAssign: true } }).meta).not.toHaveProperty('selfAssign');
      expect(normalizeClassroom({}).meta).not.toHaveProperty('selfAssign');
    });

    test('is undefined for text that is not a classroom', () => {
      expect(parseClassroom('"just a string"')).toBeUndefined();
      expect(parseClassroom('[1, 2]')).toBeUndefined();
      expect(normalizeClassroom(null)).toBeUndefined();
    });
  });

  describe('scrapeModule', () => {
    test("applies a YAML module's style (a typed <style> would be ignored)", async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: () => Promise.resolve('yaml') }));
      (YAML.load as any).mockReturnValue({ name: 'Y', style: 'body { color: red }', main: '', body: '' });

      const module = await scrapeModule({ url: 'https://example.com/module.yml' });
      const html = decodeURIComponent(module.srcdoc.replace('data:text/html;charset=utf-8,', ''));

      expect(html).toContain('<style>body { color: red }</style>');
      vi.unstubAllGlobals();
    });

    test('an inlined page keeps non-ASCII text (umlauts, Cyrillic, Arabic, …)', async () => {
      const page = '<!doctype html><html><head><title>M</title><meta name="fetch" content="true"><script>const T = "Wird geladen… prüfe Завантаження جارٍ"</script></head><body></body></html>';
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: () => Promise.resolve(page) }));

      const module = await scrapeModule({ url: 'https://example.com/m/index.html' });

      expect(module.srcdoc.startsWith('data:text/html;charset=utf-8,')).toBe(true);
      expect(module.srcdoc).not.toContain('%u');
      expect(decodeURIComponent(module.srcdoc.split(',').slice(1).join(','))).toContain('Wird geladen… prüfe Завантаження جارٍ');
      vi.unstubAllGlobals();
    });

    test('a URL that answers with an error page is no module', async () => {
      const notFound = '<!doctype html><title>404 Not Found</title><h1>404</h1>';
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: () => Promise.resolve(notFound),
      }));

      const module = await scrapeModule({ url: 'https://example.com/typo/index.html' });

      expect(module.name).toBe('<Error: exception scraping module>');
      expect(String(module.description)).toBe('Error: 404 Not Found');
      vi.unstubAllGlobals();
    });

    const htmlModule = (head: string) =>
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(`<!doctype html><html><head><title>M</title>${head}</head></html>`),
      }));

    test('a description per language: the one without lang is en', async () => {
      htmlModule(
        '<meta name="description" content="A code editor" />' +
        '<meta name="description" lang="de" content="Ein Code-Editor" />'
      );
      const module = await scrapeModule({ url: 'https://example.com/m/index.html' });
      expect(module.description).toEqual({ en: 'A code editor', de: 'Ein Code-Editor' });
      vi.unstubAllGlobals();
    });

    test('a single description stays plain text, none stays undefined', async () => {
      htmlModule('<meta name="description" content="A code editor" />');
      expect((await scrapeModule({ url: 'https://example.com/m/index.html' })).description).toBe('A code editor');
      htmlModule('');
      expect((await scrapeModule({ url: 'https://example.com/m/index.html' })).description).toBeUndefined();
      vi.unstubAllGlobals();
    });
  });

  describe('localized', () => {
    test("picks the locale, else en, else any text; plain text as is", () => {
      const text = { en: 'Editor', de: 'Editor (de)', es: 'Editor (es)' };
      expect(localized(text, 'de')).toBe('Editor (de)');
      expect(localized(text, 'uk')).toBe('Editor');
      expect(localized({ es: 'Editor (es)' }, 'uk')).toBe('Editor (es)');
      expect(localized('plain', 'de')).toBe('plain');
      expect(localized({ en: 42 }, 'en')).toBeUndefined();
      expect(localized(undefined, 'en')).toBeUndefined();
    });
  });

  describe('removeKeysStartingWithSecret', () => {
    test('removes secret keys at any depth, ignoring case', () => {
      const classroom = {
        id: 'c1',
        secretToken: 't',
        data: {
          name: 'Lab',
          modules: [
            { url: 'm1', config: { SecretKey: 'k', host: 'h' } },
            { url: 'm2', stationConfig: { secret: { nested: 1 }, port: 22 } },
          ],
        },
      };

      removeKeysStartingWithSecret(classroom);

      expect(classroom).toEqual({
        id: 'c1',
        data: {
          name: 'Lab',
          modules: [
            { url: 'm1', config: { host: 'h' } },
            { url: 'm2', stationConfig: { port: 22 } },
          ],
        },
      });
    });

    test('drops an object that held nothing but secrets', () => {
      const data: any = { modules: [{ url: 'm1', teacherConfig: { secretPassword: 'p' } }] };
      removeKeysStartingWithSecret(data);
      expect(data.modules[0]).toEqual({ url: 'm1' });
    });

    test('keeps keys that merely contain "secret" later in the name', () => {
      const data = { mySecret: 1, notsecret: 2 };
      removeKeysStartingWithSecret(data);
      expect(data).toEqual({ mySecret: 1, notsecret: 2 });
    });
  });

    describe('Communication Configuration', () => {
    describe('compareCommunicationConfig', () => {
      test('should compare different communication configs correctly', () => {
        expect(compareCommunicationConfig(null, null)).toBe(true);
        expect(compareCommunicationConfig(null, {})).toBe(false);
        
        const wsConfig = { communicationMethod: 'Websocket', websocketUrl: 'wss://test.com' };
        const rtcConfig = { communicationMethod: 'WebRTC', signalingServer: ['wss://signal.com'] };
        
        expect(compareCommunicationConfig(wsConfig, wsConfig)).toBe(true);
        expect(compareCommunicationConfig(wsConfig, rtcConfig)).toBe(false);
      });

      // A "changed" result reloads every peer, so false positives matter as much.
      test('compares WebRTC configs by content, not by encoding', () => {
        const ice = { iceServers: [{ urls: 'stun:a' }] };
        const asObject = { communicationMethod: 'WebRTC', signalingServer: ['wss://s'], webrtcConfig: ice };
        // Formatted differently, as an owner might paste it.
        const asString = { communicationMethod: 'WebRTC', signalingServer: 'wss://s', webrtcConfig: JSON.stringify(ice, null, 2) };

        expect(compareCommunicationConfig(asObject, asString)).toBe(true);
      });

      test('detects a changed signaling server or ICE config', () => {
        const base = { communicationMethod: 'WebRTC', signalingServer: ['wss://s'], webrtcConfig: { iceServers: [] } };

        expect(compareCommunicationConfig(base, { ...base, signalingServer: ['wss://other'] })).toBe(false);
        expect(compareCommunicationConfig(base, { ...base, webrtcConfig: { iceServers: [{ urls: 'stun:b' }] } })).toBe(false);
      });

      test('detects a changed WebSocket server', () => {
        const ws = { communicationMethod: 'Websocket', websocketUrl: 'wss://a' };
        expect(compareCommunicationConfig(ws, { ...ws, websocketUrl: 'wss://b' })).toBe(false);
      });
    });

    describe('extractCommunicationConfigFromUrl', () => {
      test('should extract config from URL hash and query parameters', () => {
        const mockConfig = { communicationMethod: 'WebRTC', signalingServer: ['wss://test.com'] };
        const encodedConfig = encodeCommConfig(mockConfig);

        Object.defineProperty(window, 'location', {
          value: { search: `?comm=${encodedConfig}`, hash: '' },
          writable: true
        });
        expect(extractCommunicationConfigFromUrl()).toEqual(mockConfig);

        Object.defineProperty(window, 'location', {
          value: { search: '', hash: `#comm=${encodedConfig}` },
          writable: true
        });
        expect(extractCommunicationConfigFromUrl()).toEqual(mockConfig);
      });

      test('should handle "ws" shorthand', () => {
        Object.defineProperty(window, 'location', {
          value: { search: '?comm=ws', hash: '' },
          writable: true
        });
        
        expect(extractCommunicationConfigFromUrl()).toEqual({
          communicationMethod: 'Websocket'
        });
      });
    });

    describe('URL Management', () => {
      test('updateUrlWithCommConfig should update URL with encoded config', () => {
        const config = { communicationMethod: 'WebRTC', signalingServer: ['wss://custom.com'] };
        const mockReplaceState = vi.fn();
        
        Object.defineProperty(window, 'history', {
          value: { replaceState: mockReplaceState },
          writable: true
        });
        Object.defineProperty(window, 'location', {
          value: { href: 'http://localhost/test', origin: 'http://localhost', pathname: '/test', search: '' },
          writable: true
        });

        updateUrlWithCommConfig(config);
        expect(mockReplaceState).toHaveBeenCalledWith(null, '', expect.stringContaining('#comm='));
      });

      test('cleanUrlAfterCommConfigExtraction should clean URL when shouldClean is true', () => {
        const mockReplaceState = vi.fn();
        
        Object.defineProperty(window, 'location', {
          value: { href: 'http://localhost/test#comm=abc', hash: '#comm=abc', pathname: '/test', search: '' },
          writable: true, configurable: true
        });
        Object.defineProperty(window, 'history', {
          value: { replaceState: mockReplaceState },
          writable: true, configurable: true
        });
        
        cleanUrlAfterCommConfigExtraction(true);
        expect(mockReplaceState).toHaveBeenCalledWith({}, document.title, '/test');
        
        vi.clearAllMocks();
        cleanUrlAfterCommConfigExtraction(false);
        expect(mockReplaceState).not.toHaveBeenCalled();
      });
    });

    describe('Config Encoding/Decoding', () => {
      test('should encode and decode communication configs correctly', () => {
        const config = {
          communicationMethod: 'WebRTC',
          signalingServer: ['wss://test.server'],
          webrtcConfig: { iceServers: [{ urls: 'stun:test.stun' }] }
        };
        
        const encoded = encodeCommConfig(config);
        const decoded = decodeCommConfig(encoded as string);
        expect(decoded).toEqual(config);
      });
      
      test('should handle null/undefined and invalid inputs', () => {
        expect(encodeCommConfig(null)).toBeNull();
        expect(decodeCommConfig('invalid-base64!')).toBeNull();
        expect(decodeCommConfig('')).toBeNull();
      });

      test('should use shorthand encoding for default configs', () => {
        // Default WebSocket -> "ws"
        expect(encodeCommConfig({ communicationMethod: 'Websocket' })).toBe('ws');
        expect(encodeCommConfig({ communicationMethod: 'Websocket', websocketUrl: 'wss://demos.yjs.dev' })).toBe('ws');
        
        // Default WebRTC -> null
        expect(encodeCommConfig({ communicationMethod: 'WebRTC' })).toBeNull();
        expect(encodeCommConfig({ 
          communicationMethod: 'WebRTC', 
          signalingServer: ['wss://rooms.deno.dev'] 
        })).toBeNull();
      });

      test('should decode "ws" shorthand correctly', () => {
        expect(decodeCommConfig('ws')).toEqual({ communicationMethod: 'Websocket' });
      });

      test('should encode custom configs normally', () => {
        const customWs = { communicationMethod: 'Websocket', websocketUrl: 'wss://custom.com' };
        const customRtc = { communicationMethod: 'WebRTC', signalingServer: ['wss://custom-signal.com'] };
        
        const encodedWs = encodeCommConfig(customWs);
        const encodedRtc = encodeCommConfig(customRtc);
        
        expect(encodedWs).not.toBe('ws');
        expect(encodedRtc).not.toBeNull();
        expect(typeof encodedWs).toBe('string');
        expect(typeof encodedRtc).toBe('string');
        
        expect(decodeCommConfig(encodedWs as string)).toEqual(customWs);
        expect(decodeCommConfig(encodedRtc as string)).toEqual(customRtc);
      });
    });
  });
});

// Crypto identity tests use real crypto.subtle and a mocked Database.
// vi.resetModules() per test ensures the module-level _cryptoReady singleton is cleared.
describe('Crypto Identity', () => {
  let mockDb: any;

  beforeEach(() => {
    vi.resetModules();
    mockDb = {
      getPublicKeyRaw: vi.fn().mockResolvedValue(null),
      getPrivateKey: vi.fn().mockResolvedValue(null),
      setPublicKeyRaw: vi.fn().mockResolvedValue(undefined),
      setPrivateKey: vi.fn().mockResolvedValue(undefined),
    };
    vi.doMock('../../../src/ts/Database', () => ({ Database: vi.fn(() => mockDb) }));
  });

  async function freshUtils() {
    return import('../../../src/ts/Utils');
  }

  test('initCryptoIdentity generates a key pair and stores it', async () => {
    const { initCryptoIdentity, getPeerID, getDisplayPeerID } = await freshUtils();
    await initCryptoIdentity();

    expect(mockDb.setPublicKeyRaw).toHaveBeenCalledWith(expect.any(String));
    expect(mockDb.setPrivateKey).toHaveBeenCalledWith(expect.any(Object));

    const id = getPeerID(false);
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(10);

    expect(getDisplayPeerID()).not.toBe('…');
  });

  test('initCryptoIdentity is idempotent — returns the same promise', async () => {
    const { initCryptoIdentity } = await freshUtils();
    const p1 = initCryptoIdentity();
    const p2 = initCryptoIdentity();
    expect(p1).toBe(p2);
  });

  test('initCryptoIdentity reuses stored keys from DB', async () => {
    // Simulate a stored key pair by running a full init first, then re-importing
    const { initCryptoIdentity: init1 } = await freshUtils();
    await init1();
    const storedPub = mockDb.setPublicKeyRaw.mock.calls[0][0];
    const storedPriv = mockDb.setPrivateKey.mock.calls[0][0];

    // Reset module, make DB return the stored values
    vi.resetModules();
    mockDb.getPublicKeyRaw.mockResolvedValue(storedPub);
    mockDb.getPrivateKey.mockResolvedValue(storedPriv);
    vi.doMock('../../../src/ts/Database', () => ({ Database: vi.fn(() => mockDb) }));

    const { initCryptoIdentity: init2, getPeerID: id2 } = await freshUtils();
    await init2();

    // Should not generate new keys
    expect(mockDb.setPublicKeyRaw).toHaveBeenCalledTimes(1); // only from init1
    expect(id2(false)).toBe(storedPub);
  });

  test('getPeerID throws before initCryptoIdentity resolves', async () => {
    const { getPeerID } = await freshUtils();
    expect(() => getPeerID()).toThrow('getPeerID called before initCryptoIdentity resolved');
  });

  test('getDisplayPeerID returns "…" before init and short ID after', async () => {
    const { getDisplayPeerID, initCryptoIdentity } = await freshUtils();
    expect(getDisplayPeerID()).toBe('…');
    await initCryptoIdentity();
    expect(getDisplayPeerID()).not.toBe('…');
    expect(getDisplayPeerID().length).toBeGreaterThan(0);
  });

  test("the short ID skips the key's constant 0x04 byte", async () => {
    const { getShortPeerID } = await freshUtils();
    const key = new Uint8Array(65);
    key.set([0x04, 0xab, 0xcd, 0xef, 0x01, 0x23]);
    const pub = btoa(String.fromCharCode(...key));

    expect(getShortPeerID(pub + '_session')).toBe('abcdef01');
  });

  test('signChallenge and verifyChallenge round-trip', async () => {
    const { initCryptoIdentity, signChallenge, verifyChallenge, getPeerID } = await freshUtils();
    await initCryptoIdentity();

    const classroomId = 'test-classroom-123';
    const signature = await signChallenge(classroomId, 'pub_s1');
    const pubKey = getPeerID(false);

    const valid = await verifyChallenge(classroomId, 'pub_s1', pubKey, signature);
    expect(valid).toBe(true);
  });

  test('verifyChallenge rejects a signature for a different classroom', async () => {
    const { initCryptoIdentity, signChallenge, verifyChallenge, getPeerID } = await freshUtils();
    await initCryptoIdentity();

    const signature = await signChallenge('room-A', 'pub_s1');
    const pubKey = getPeerID(false);

    const valid = await verifyChallenge('room-B', 'pub_s1', pubKey, signature);
    expect(valid).toBe(false);
  });

  test('verifyChallenge rejects a tampered signature', async () => {
    const { initCryptoIdentity, signChallenge, verifyChallenge, getPeerID } = await freshUtils();
    await initCryptoIdentity();

    const signature = await signChallenge('room-A', 'pub_s1');
    const pubKey = getPeerID(false);
    const tampered = signature.slice(0, -4) + 'AAAA';

    const valid = await verifyChallenge('room-A', 'pub_s1', pubKey, tampered);
    expect(valid).toBe(false);
  });

  test('signHandshake verifies only for the exact payload it signed', async () => {
    const { initCryptoIdentity, signHandshake, verifyHandshake, getPeerID } = await freshUtils();
    await initCryptoIdentity();
    const pubKey = getPeerID(false);

    const payload = JSON.stringify(['edrys-handshake-v2', 'room-A', 'nonce-1', 'a', 'b', 'fa', 'fb']);
    const signature = await signHandshake(payload);

    expect(await verifyHandshake(pubKey, signature, payload)).toBe(true);
    expect(await verifyHandshake(pubKey, signature, payload.replace('nonce-1', 'nonce-2'))).toBe(false);
    expect(await verifyHandshake(pubKey, signature.slice(0, -4) + 'AAAA', payload)).toBe(false);
    expect(await verifyHandshake('not base64!', signature, payload)).toBe(false);
  });

  test('verifyChallenge rejects a signature presented for another userid', async () => {
    const { initCryptoIdentity, signChallenge, verifyChallenge, getPeerID } = await freshUtils();
    await initCryptoIdentity();
    const pubKey = getPeerID(false);

    const signature = await signChallenge('room-A', `${pubKey}_s1`);
    expect(await verifyChallenge('room-A', `${pubKey}_s1`, pubKey, signature)).toBe(true);
    expect(await verifyChallenge('room-A', `${pubKey}_other`, pubKey, signature)).toBe(false);
  });

  // The WebSocket adapter publishes this signature in awareness.
  test('a challenge signature stays valid for up to 60 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { initCryptoIdentity, signChallenge, verifyChallenge, getPeerID } = await freshUtils();
      await initCryptoIdentity();
      const pubKey = getPeerID(false);

      vi.setSystemTime(1000 * 30000); // start of a 30 s window
      const signature = await signChallenge('room-A', 'pub_s1');

      vi.setSystemTime(1000 * 30000 + 59_999);
      expect(await verifyChallenge('room-A', 'pub_s1', pubKey, signature)).toBe(true);

      vi.setSystemTime(1002 * 30000);
      expect(await verifyChallenge('room-A', 'pub_s1', pubKey, signature)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // A fast clock must not fail heartbeats, or WS peers time out and rejoin.
  test('a challenge signed by a clock 20 s ahead still verifies', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { initCryptoIdentity, signChallenge, verifyChallenge, getPeerID } = await freshUtils();
      await initCryptoIdentity();
      const pubKey = getPeerID(false);

      vi.setSystemTime(1000 * 30000 + 10_000 + 20_000); // signer: next window
      const signature = await signChallenge('room-A', 'pub_s1');

      vi.setSystemTime(1000 * 30000 + 10_000); // verifier: 20 s behind
      expect(await verifyChallenge('room-A', 'pub_s1', pubKey, signature)).toBe(true);

      vi.setSystemTime(999 * 30000); // two windows behind
      expect(await verifyChallenge('room-A', 'pub_s1', pubKey, signature)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('signSetup and verifySetup round-trip', async () => {
    const { initCryptoIdentity, signSetup, verifySetup, getPeerID } = await freshUtils();
    await initCryptoIdentity();

    const data = {
      name: 'Test Classroom',
      meta: {},
      modules: [{ url: 'https://example.com/mod' }],
      members: { teacher: [], student: [] },
      createdBy: getPeerID(false),
      timestamp: Date.now(),
    };

    const sig = await signSetup(data);
    const valid = await verifySetup(data, sig, getPeerID(false));
    expect(valid).toBe(true);
  });

  test('verifySetup rejects a signature over tampered data', async () => {
    const { initCryptoIdentity, signSetup, verifySetup, getPeerID } = await freshUtils();
    await initCryptoIdentity();

    const data = {
      name: 'Test Classroom',
      meta: {},
      modules: [{ url: 'https://example.com/mod' }],
      members: { teacher: [], student: [] },
      createdBy: getPeerID(false),
      timestamp: Date.now(),
    };

    const sig = await signSetup(data);
    const tampered = { ...data, members: { teacher: ['attacker'], student: [] } };

    const valid = await verifySetup(tampered, sig, getPeerID(false));
    expect(valid).toBe(false);
  });

  test('verifySetup rejects a signature from a different key', async () => {
    const { initCryptoIdentity, signSetup, verifySetup, getPeerID } = await freshUtils();
    await initCryptoIdentity();

    const data = {
      name: 'Test Classroom',
      meta: {},
      modules: [],
      members: { teacher: [], student: [] },
      createdBy: getPeerID(false),
      timestamp: Date.now(),
    };
    const sig = await signSetup(data);

    // Generate a second identity
    vi.resetModules();
    mockDb.getPublicKeyRaw.mockResolvedValue(null);
    mockDb.getPrivateKey.mockResolvedValue(null);
    vi.doMock('../../../src/ts/Database', () => ({ Database: vi.fn(() => mockDb) }));
    const { initCryptoIdentity: init2, getPeerID: id2 } = await freshUtils();
    await init2();
    const otherPubKey = id2(false);

    const valid = await verifySetup(data, sig, otherPubKey);
    expect(valid).toBe(false);
  });

  test('hashPubKey returns a 16-char base64url string', async () => {
    const { initCryptoIdentity, getPeerID, hashPubKey } = await freshUtils();
    await initCryptoIdentity();

    const pubKey = getPeerID(false);
    const hash = await hashPubKey(pubKey);

    expect(typeof hash).toBe('string');
    expect(hash).toHaveLength(16);
    // base64url: no +, /, or =
    expect(hash).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test('hashPubKey is deterministic', async () => {
    const { initCryptoIdentity, getPeerID, hashPubKey } = await freshUtils();
    await initCryptoIdentity();
    const pubKey = getPeerID(false);

    const h1 = await hashPubKey(pubKey);
    const h2 = await hashPubKey(pubKey);
    expect(h1).toBe(h2);
  });

  test('hashPubKey produces different hashes for different keys', async () => {
    const { initCryptoIdentity, getPeerID, hashPubKey } = await freshUtils();
    await initCryptoIdentity();
    const pubKey1 = getPeerID(false);
    const hash1 = await hashPubKey(pubKey1);

    vi.resetModules();
    mockDb.getPublicKeyRaw.mockResolvedValue(null);
    mockDb.getPrivateKey.mockResolvedValue(null);
    vi.doMock('../../../src/ts/Database', () => ({ Database: vi.fn(() => mockDb) }));
    const { initCryptoIdentity: init2, getPeerID: id2, hashPubKey: hash2fn } = await freshUtils();
    await init2();
    const hash2 = await hash2fn(id2(false));

    expect(hash1).not.toBe(hash2);
  });

  test('isPubKey accepts a public key in base64, stripped and base64url form', async () => {
    const { initCryptoIdentity, getPeerID, isPubKey, stripPubKey } = await freshUtils();
    await initCryptoIdentity();
    const pubKey = getPeerID(false);

    expect(isPubKey(pubKey)).toBe(true);
    expect(isPubKey(stripPubKey(pubKey))).toBe(true);
    expect(isPubKey(pubKey.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, ''))).toBe(true);
  });

  test('isPubKey rejects legacy peer IDs without throwing', async () => {
    const { initCryptoIdentity, getPeerID, isPubKey } = await freshUtils();
    await initCryptoIdentity();

    // 13 chars: length % 4 == 1 makes atob throw (fingerprint-era IDs)
    expect(isPubKey('2a124n9Mps2qN')).toBe(false);
    // 12 chars: decodes, but is not a key
    expect(isPubKey('o3ff8o6DhNXC')).toBe(false);
    expect(isPubKey(getPeerID(true))).toBe(false);
    expect(isPubKey('')).toBe(false);
  });

  // Signed live-state primitives

  test('canonicalize sorts keys deterministically', async () => {
    const { canonicalize } = await freshUtils();
    const a = canonicalize({ b: 1, a: 2, c: { y: 1, x: 2 } });
    const b = canonicalize({ c: { x: 2, y: 1 }, a: 2, b: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":2,"b":1,"c":{"x":2,"y":1}}');
  });

  test('canonicalize preserves array order and handles primitives', async () => {
    const { canonicalize } = await freshUtils();
    expect(canonicalize([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalize(null)).toBe('null');
    expect(canonicalize('s')).toBe('"s"');
    expect(canonicalize(42)).toBe('42');
    expect(canonicalize(true)).toBe('true');
  });

  test('signEntry/verifyEntry round-trip on a user payload', async () => {
    const { initCryptoIdentity, signEntry, verifyEntry } = await freshUtils();
    await initCryptoIdentity();

    const payload = { room: 'Lobby', role: 'student', displayName: 'Alice' };
    const env = await signEntry('users', 'pubkey_abc', payload);

    const valid = await verifyEntry('users', 'pubkey_abc', payload, env);
    expect(valid).toBe(true);
  });

  test('verifyEntry rejects tampered payload', async () => {
    const { initCryptoIdentity, signEntry, verifyEntry } = await freshUtils();
    await initCryptoIdentity();

    const env = await signEntry('users', 'pubkey_abc', { room: 'Lobby' });
    const tampered = await verifyEntry('users', 'pubkey_abc', { room: 'Room1' }, env);
    expect(tampered).toBe(false);
  });

  test('verifyEntry rejects cross-container replay (users <-> rooms)', async () => {
    const { initCryptoIdentity, signEntry, verifyEntry } = await freshUtils();
    await initCryptoIdentity();

    const env = await signEntry('users', 'name_x', { foo: 1 });
    const replay = await verifyEntry('rooms', 'name_x', { foo: 1 }, env);
    expect(replay).toBe(false);
  });

  test('verifyEntry rejects cross-key replay', async () => {
    const { initCryptoIdentity, signEntry, verifyEntry } = await freshUtils();
    await initCryptoIdentity();

    const env = await signEntry('users', 'key-A', { foo: 1 });
    const replay = await verifyEntry('users', 'key-B', { foo: 1 }, env);
    expect(replay).toBe(false);
  });

  test('verifyEntry accepts an old nonce (freshness is the caller\'s job)', async () => {
    const { initCryptoIdentity, signEntry, verifyEntry } = await freshUtils();
    await initCryptoIdentity();

    const env = await signEntry('users', 'k', { x: 1 }, Date.now() - 24 * 3600_000);
    expect(await verifyEntry('users', 'k', { x: 1 }, env)).toBe(true);
  });

  test('verifyEntry rejects malformed envelopes', async () => {
    const { verifyEntry } = await freshUtils();
    expect(await verifyEntry('users', 'k', {}, null as any)).toBe(false);
    expect(await verifyEntry('users', 'k', {}, undefined as any)).toBe(false);
    expect(await verifyEntry('users', 'k', {}, { signer: 'a', signature: 'b' } as any)).toBe(false);
    expect(await verifyEntry('users', 'k', {}, { signer: 'a', nonce: NaN, signature: 'b' } as any)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Migration tests
// ---------------------------------------------------------------------------
describe('runMigrationIfNeeded', () => {
  let mockDb: any
  let mockLsGet: ReturnType<typeof vi.fn>
  let mockLsRemove: ReturnType<typeof vi.fn>
  const LEGACY_ID = 'ᕡᠸ䆼ʀ焣⠺怭ĸ'

  const makeClassroom = (id: string, createdBy: string, teachers: string[] = []) => ({
    id,
    timestamp: 1000,
    hash: null,
    data: {
      id,
      createdBy,
      name: 'Test Class',
      meta: { logo: '', description: '', teacherMovesStudents: false, defaultNumberOfRooms: 0 },
      members: { teacher: teachers, student: [] },
      modules: [],
    },
  })

  beforeEach(() => {
    vi.resetModules()
    localStorage.clear()

    mockLsGet = vi.fn().mockReturnValue(null)
    mockLsRemove = vi.fn()
    vi.doMock('secure-ls', () => ({
      default: vi.fn().mockImplementation(() => ({
        get: mockLsGet,
        set: vi.fn(),
        remove: mockLsRemove,
      }))
    }))

    mockDb = {
      getPublicKeyRaw: vi.fn().mockResolvedValue(null),
      getPrivateKey: vi.fn().mockResolvedValue(null),
      setPublicKeyRaw: vi.fn().mockResolvedValue(undefined),
      setPrivateKey: vi.fn().mockResolvedValue(undefined),
      getMigrationDone: vi.fn().mockResolvedValue(false),
      setMigrationDone: vi.fn().mockResolvedValue(undefined),
      getAll: vi.fn().mockResolvedValue([]),
      put: vi.fn().mockResolvedValue(undefined),
    }
    vi.doMock('../../../src/ts/Database', () => ({ Database: vi.fn(() => mockDb) }))
  })

  async function freshUtils() {
    return import('../../../src/ts/Utils')
  }

  test('returns false and marks done when no legacy peerID_ in localStorage', async () => {
    const { initCryptoIdentity, runMigrationIfNeeded } = await freshUtils()
    await initCryptoIdentity()

    const result = await runMigrationIfNeeded()

    expect(result).toBe(false)
    expect(mockDb.getAll).not.toHaveBeenCalled()
    expect(mockDb.setMigrationDone).toHaveBeenCalledOnce()
  })

  test('returns false immediately when migration already done', async () => {
    mockDb.getMigrationDone.mockResolvedValue(true)
    mockLsGet.mockReturnValue(LEGACY_ID)

    const { initCryptoIdentity, runMigrationIfNeeded } = await freshUtils()
    await initCryptoIdentity()

    const result = await runMigrationIfNeeded()

    expect(result).toBe(false)
    expect(mockDb.getAll).not.toHaveBeenCalled()
    expect(mockDb.setMigrationDone).not.toHaveBeenCalled()
  })

  test('migrates own classrooms and returns true', async () => {
    mockLsGet.mockReturnValue(LEGACY_ID)
    mockDb.getAll.mockResolvedValue([
      makeClassroom('class-1', LEGACY_ID, ['some-old-teacher']),
    ])

    const { initCryptoIdentity, runMigrationIfNeeded, getPeerID } = await freshUtils()
    await initCryptoIdentity()
    const myPubKey = getPeerID(false)

    const result = await runMigrationIfNeeded()

    expect(result).toBe(true)
    expect(mockDb.put).toHaveBeenCalledOnce()

    const written = mockDb.put.mock.calls[0][0]
    expect(written.data.createdBy).toBe(myPubKey)
    expect(written.data.members.teacher).toEqual([])
    expect(written.data.setupSigner).toBe(myPubKey)
    expect(typeof written.data.setupSignature).toBe('string')
    expect(written.hash).toBeNull()
  })

  test('does not touch classrooms owned by someone else', async () => {
    mockLsGet.mockReturnValue(LEGACY_ID)
    const othersClassroom = makeClassroom('class-other', 'some-other-user-id')
    mockDb.getAll.mockResolvedValue([othersClassroom])

    const { initCryptoIdentity, runMigrationIfNeeded } = await freshUtils()
    await initCryptoIdentity()

    const result = await runMigrationIfNeeded()

    expect(result).toBe(true) // migration ran (legacy key was present)
    expect(mockDb.put).not.toHaveBeenCalled() // but nothing was rewritten
  })

  test('migrates only own classrooms when mixed with others', async () => {
    mockLsGet.mockReturnValue(LEGACY_ID)
    mockDb.getAll.mockResolvedValue([
      makeClassroom('own-class', LEGACY_ID),
      makeClassroom('other-class', 'foreign-peer-id'),
    ])

    const { initCryptoIdentity, runMigrationIfNeeded, getPeerID } = await freshUtils()
    await initCryptoIdentity()
    const myPubKey = getPeerID(false)

    await runMigrationIfNeeded()

    expect(mockDb.put).toHaveBeenCalledOnce()
    expect(mockDb.put.mock.calls[0][0].id).toBe('own-class')
    expect(mockDb.put.mock.calls[0][0].data.createdBy).toBe(myPubKey)
  })

  test('removes peerID_ from localStorage after migration', async () => {
    mockLsGet.mockReturnValue(LEGACY_ID)
    mockDb.getAll.mockResolvedValue([makeClassroom('c1', LEGACY_ID)])

    const { initCryptoIdentity, runMigrationIfNeeded } = await freshUtils()
    await initCryptoIdentity()
    await runMigrationIfNeeded()

    expect(mockLsRemove).toHaveBeenCalledWith('peerID_')
  })

  test('marks migration done after running', async () => {
    mockLsGet.mockReturnValue(LEGACY_ID)
    mockDb.getAll.mockResolvedValue([])

    const { initCryptoIdentity, runMigrationIfNeeded } = await freshUtils()
    await initCryptoIdentity()
    await runMigrationIfNeeded()

    expect(mockDb.setMigrationDone).toHaveBeenCalledOnce()
  })

  test('migrated classroom has a valid re-signable signature', async () => {
    mockLsGet.mockReturnValue(LEGACY_ID)
    mockDb.getAll.mockResolvedValue([makeClassroom('c1', LEGACY_ID)])

    const { initCryptoIdentity, runMigrationIfNeeded, getPeerID, verifySetup } = await freshUtils()
    await initCryptoIdentity()
    const myPubKey = getPeerID(false)
    await runMigrationIfNeeded()

    const written = mockDb.put.mock.calls[0][0].data
    const valid = await verifySetup(
      {
        name: written.name,
        meta: written.meta,
        modules: written.modules,
        members: written.members,
        createdBy: written.createdBy,
        timestamp: mockDb.put.mock.calls[0][0].timestamp,
        communicationConfig: written.communicationConfig,
      },
      written.setupSignature,
      myPubKey
    )
    expect(valid).toBe(true)
  })
})
