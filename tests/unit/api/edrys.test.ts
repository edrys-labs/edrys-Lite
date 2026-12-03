import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';

// edrys.ts registers its 'message' listener and side effects at import time,
// and keeps its state in module-scope closures (not exported) — so it can
// only be driven end-to-end, the same way the real parent frame drives it:
// via window.postMessage, asserting on window['Edrys'] and outbound postMessage calls.

vi.mock('../../../src/api/streamHandler', () => ({
  StreamServer: vi.fn(),
  StreamClient: vi.fn(),
  WebSocketStreamServer: vi.fn(),
  WebSocketStreamClient: vi.fn(),
}));

vi.mock('../../../src/api/debugHandler', () => ({
  debug: { api: { general: vi.fn() } },
  enableDebug: vi.fn(),
  disableDebug: vi.fn(),
  disableSpecificDebug: vi.fn(),
}));

const ORIGIN = 'http://parent.example';

function buildLiveClassUpdate(build: (doc: Y.Doc) => void): Uint8Array {
  const doc = new Y.Doc();
  build(doc);
  return Y.encodeStateAsUpdate(doc);
}

function sendFromParent(data: any, origin = ORIGIN, source: Window = window.parent) {
  window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
}

// A frame nested inside the module (sandboxed preview, widget, ...).
function childFrameWindow(): Window {
  const iframe = document.createElement('iframe');
  document.body.appendChild(iframe);
  return iframe.contentWindow!;
}

function sendInitialUpdate(overrides: any = {}) {
  const liveClass = buildLiveClassUpdate((doc) => {
    // Users in the doc are ignored; present users come with the message.
    doc.getMap('users').set('mallory', { room: 'Room A' });
    const rooms = doc.getMap('rooms');
    rooms.set('Room A', new Y.Map());
  });

  sendFromParent({
    event: 'update',
    role: 'student',
    username: 'alice',
    module: {
      url: 'https://module.example/index.html',
      name: 'Test Module',
      config: '{}',
      studentConfig: '{}',
      teacherConfig: '{}',
      stationConfig: '{}',
    },
    class_id: 'class-1',
    liveClass,
    users: { alice: { room: 'Room A' } },
    ...overrides,
  });
}

describe('edrys.ts (module API bridge)', () => {
  // Each test imports a fresh edrys.ts; drop the window listeners the previous
  // copy (and its handlers) added, or every old copy reacts to new messages.
  let listeners: Array<[string, any]> = [];

  beforeEach(async () => {
    vi.resetModules();
    delete (window as any).Edrys;
    delete (window as any).Y;
    const add = window.addEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: any, options?: any) => {
      listeners.push([type, listener]);
      add(type, listener, options);
    });
    await import('../../../src/api/edrys');
  });

  afterEach(() => {
    vi.mocked(window.addEventListener).mockRestore();
    for (const [type, listener] of listeners) window.removeEventListener(type, listener);
    listeners = [];
  });

  test('locks trusted origin to the first message received', () => {
    sendFromParent({ event: 'echo' }, ORIGIN);
    sendInitialUpdate();

    expect(window['Edrys'].origin).toBe(ORIGIN);
    expect(window['Edrys'].username).toBe('alice');
  });

  test('rejects messages from an origin other than the first-trusted one', () => {
    sendFromParent({ event: 'echo' }, ORIGIN);
    sendInitialUpdate();

    sendFromParent(
      {
        event: 'update',
        role: 'student',
        username: 'mallory',
        module: { url: 'x', config: '{}', studentConfig: '{}', teacherConfig: '{}', stationConfig: '{}' },
        class_id: 'class-1',
      },
      'http://evil.example'
    );

    expect(window['Edrys'].username).toBe('alice');
  });

  test('a child frame posting first neither pins the origin nor blocks the parent', () => {
    sendFromParent({ event: 'ready' }, 'null', childFrameWindow());
    expect(window['Edrys'].origin).toBeNull();

    sendInitialUpdate();

    expect(window['Edrys'].origin).toBe(ORIGIN);
    expect(window['Edrys'].username).toBe('alice');
  });

  test('ignores messages from a non-parent window even with the trusted origin', () => {
    sendInitialUpdate();
    const seen = vi.fn();
    window.addEventListener('$Edrys.message', seen);

    sendFromParent(
      {
        event: 'update',
        role: 'teacher',
        username: 'mallory',
        module: { url: 'x', config: '{}', studentConfig: '{}', teacherConfig: '{}', stationConfig: '{}' },
        class_id: 'class-1',
      },
      ORIGIN,
      childFrameWindow()
    );
    sendFromParent({ event: 'message', subject: 's', body: 'b' }, ORIGIN, childFrameWindow());

    expect(window['Edrys'].username).toBe('alice');
    expect(window['Edrys'].role).toBe('student');
    expect(seen).not.toHaveBeenCalled();
  });

  test('applies the initial liveClass Yjs update and populates liveUser/liveRoom', async () => {
    sendInitialUpdate();

    // update() runs synchronously inside doc.on('update'); onReady/onUpdate
    // dispatch is scheduled behind a 1s timeout, but liveClass/liveUser are set immediately.
    expect(window['Edrys'].liveUser).toEqual({ room: 'Room A', name: 'alice' });
    expect(window['Edrys'].liveRoom).toEqual({});
    expect(Object.keys(window['Edrys'].liveClass.users)).toEqual(['alice']);
  });

  test('a users-only update from the parent refreshes liveClass', () => {
    sendInitialUpdate();
    sendInitialUpdate({ liveClass: undefined, users: { alice: { room: 'Room A' }, bob: { room: 'Lobby' } } });

    expect(Object.keys(window['Edrys'].liveClass.users)).toEqual(['alice', 'bob']);
  });

  test('roomLabel is the label from the parent, else the internal room name', () => {
    sendInitialUpdate();
    expect(window['Edrys'].roomLabel).toBe('Room A');

    sendInitialUpdate({ liveClass: undefined, roomLabel: 'Group B' });
    expect(window['Edrys'].roomLabel).toBe('Group B');
    expect(window['Edrys'].liveUser.room).toBe('Room A');

    sendInitialUpdate({ liveClass: undefined });
    expect(window['Edrys'].roomLabel).toBe('Room A');
  });

  test('sendMessage encodes the body and posts to the trusted parent origin', () => {
    sendInitialUpdate();
    const postSpy = vi.spyOn(window.parent, 'postMessage');

    window['Edrys'].sendMessage('greet', { hello: 'world' });

    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'message',
        subject: 'greet',
        module: 'https://module.example/index.html',
      }),
      ORIGIN
    );
  });

  test('onMessage decodes and delivers messages scoped to this module URL', () => {
    sendInitialUpdate();
    const handler = vi.fn();
    const unsub = window['Edrys'].onMessage(handler);

    const encoded = (() => {
      // Round-trip through the real sendMessage encoder by capturing the post call.
      const spy = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
      window['Edrys'].sendMessage('subj', { x: 1 });
      const [msg] = spy.mock.calls[0];
      spy.mockRestore();
      return msg.body;
    })();

    dispatchEvent(
      new CustomEvent('$Edrys.message', {
        detail: {
          module: 'https://module.example/index.html',
          subject: 'subj',
          body: encoded,
        },
      })
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].body).toEqual({ x: 1 });
    unsub();
  });

  test('getState throws a clear error for Awareness before the module is ready', () => {
    sendFromParent({ event: 'echo' }, ORIGIN); // sets origin, but doc not yet created
    expect(() => window['Edrys'].getState('cursors', 'Awareness')).toThrow(
      /from within onReady/
    );
  });

  test('inbound "state" event applies a remote Yjs update without echoing it back out', () => {
    sendInitialUpdate();
    const postSpy = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => {});

    const remoteDoc = new Y.Doc();
    remoteDoc.getMap('rooms').set('Room B', { extra: true });
    const remoteUpdate = Array.from(Y.encodeStateAsUpdate(remoteDoc));

    sendFromParent({ event: 'state', data: remoteUpdate });

    // Applied locally...
    expect(Object.keys(window['Edrys'].liveClass.rooms)).toContain('Room B');
    // ...but no outbound 'state' postMessage for an EXTERN-applied update.
    expect(
      postSpy.mock.calls.some(([msg]: any) => msg.event === 'state')
    ).toBe(false);
  });

  test('takes the theme from the update and puts it on <html>', () => {
    sendInitialUpdate({ theme: 'dark' });

    expect(window['Edrys'].theme).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  test('a theme event switches the theme and calls onTheme once per change', () => {
    const changed = vi.fn();
    window['Edrys'].onTheme(changed);
    sendInitialUpdate({ theme: 'light' });
    changed.mockClear();

    sendFromParent({ event: 'theme', theme: 'dark' });
    sendFromParent({ event: 'theme', theme: 'dark' });
    sendInitialUpdate({ theme: 'dark' });

    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  test('ignores unknown themes and themes from other windows', () => {
    sendInitialUpdate({ theme: 'light' });
    const changed = vi.fn();
    const stop = window['Edrys'].onTheme(changed);

    sendFromParent({ event: 'theme', theme: 'url(evil)' });
    sendFromParent({ event: 'theme', theme: 'dark' }, 'null', childFrameWindow());
    expect(window['Edrys'].theme).toBe('light');

    stop();
    sendFromParent({ event: 'theme', theme: 'dark' });
    expect(window['Edrys'].theme).toBe('dark');
    expect(changed).not.toHaveBeenCalled();
  });

  test('defaults to en and takes the language from the update onto <html lang>', () => {
    expect(window['Edrys'].language).toBe('en');
    sendInitialUpdate({ language: 'de' });

    expect(window['Edrys'].language).toBe('de');
    expect(document.documentElement.lang).toBe('de');
    expect(document.documentElement.dir).toBe('');
  });

  test('a language event switches the language and calls onLanguage once per change', () => {
    const changed = vi.fn();
    window['Edrys'].onLanguage(changed);
    sendInitialUpdate({ language: 'en' });

    sendFromParent({ event: 'language', language: 'ar' });
    sendFromParent({ event: 'language', language: 'ar' });
    sendInitialUpdate({ language: 'ar' });

    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith('ar');
  });

  test('ignores bad languages, languages from other windows, and updates without one', () => {
    sendInitialUpdate({ language: 'uk' });
    const changed = vi.fn();
    const stop = window['Edrys'].onLanguage(changed);

    for (const bad of ['"><script>', 'english', '', 42, null]) {
      sendFromParent({ event: 'language', language: bad });
    }
    sendFromParent({ event: 'language', language: 'es' }, 'null', childFrameWindow());
    sendInitialUpdate({});
    expect(window['Edrys'].language).toBe('uk');
    expect(document.documentElement.lang).toBe('uk');
    expect(changed).not.toHaveBeenCalled();

    stop();
    sendFromParent({ event: 'language', language: 'es' });
    expect(window['Edrys'].language).toBe('es');
    expect(changed).not.toHaveBeenCalled();
  });

  test("sets the class design's accent on <html> and clears it when none or a bad one comes", () => {
    const style = document.documentElement.style;
    const accent = () => [style.getPropertyValue('--edrys-primary'), style.getPropertyValue('--edrys-on-primary')];

    sendInitialUpdate({ theme: 'light', accent: { primary: '#3d5a80', onPrimary: '#ffffff' } });
    expect(accent()).toEqual(['#3d5a80', '#ffffff']);

    sendFromParent({ event: 'theme', theme: 'dark', accent: { primary: '#4A6A94', onPrimary: '#000000' } });
    expect(accent()).toEqual(['#4A6A94', '#000000']);

    // from another window: nothing changes
    sendFromParent({ event: 'theme', theme: 'dark', accent: { primary: '#ff0000', onPrimary: '#000000' } }, 'null', childFrameWindow());
    expect(accent()).toEqual(['#4A6A94', '#000000']);

    for (const bad of [
      { primary: 'red', onPrimary: '#000000' },
      { primary: '#112233; color: red', onPrimary: '#000000' },
      { primary: 'url(https://evil.example)', onPrimary: '#000000' },
      { primary: '#112233' },
      'nope',
    ]) {
      sendFromParent({ event: 'theme', theme: 'dark', accent: { primary: '#123456', onPrimary: '#ffffff' } });
      sendFromParent({ event: 'theme', theme: 'dark', accent: bad });
      expect(accent()).toEqual(['', '']);
    }

    // onTheme handlers already see the new accent
    let seen = '';
    window['Edrys'].onTheme(() => (seen = style.getPropertyValue('--edrys-primary')));
    sendFromParent({ event: 'theme', theme: 'light', accent: { primary: '#abcdef', onPrimary: '#000000' } });
    expect(seen).toBe('#abcdef');

    // an update without one (the Standard design) clears it too
    sendFromParent({ event: 'theme', theme: 'dark', accent: { primary: '#123456', onPrimary: '#ffffff' } });
    sendInitialUpdate({ theme: 'dark' });
    expect(accent()).toEqual(['', '']);
  });

  test('init runs once and each change fires onUpdate once, however many updates arrive first', () => {
    vi.useFakeTimers();
    try {
      const ready = vi.fn();
      const updated = vi.fn();
      window['Edrys'].onReady(ready);
      window['Edrys'].onUpdate(updated);

      const roomUpdate = (name: string) =>
        Array.from(buildLiveClassUpdate((doc) => doc.getMap('rooms').set(name, new Y.Map())));

      // Several parent updates land before the 1s ready delay elapses.
      sendInitialUpdate();
      sendFromParent({ event: 'state', data: roomUpdate('Room B') });
      sendFromParent({ event: 'state', data: roomUpdate('Room C') });
      vi.advanceTimersByTime(1500);

      expect(ready).toHaveBeenCalledTimes(1);

      updated.mockClear();
      sendFromParent({ event: 'state', data: roomUpdate('Room D') });
      expect(updated).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
