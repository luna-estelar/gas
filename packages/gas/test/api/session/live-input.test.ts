import { describe, expect, it } from 'vitest';
import { ConnectorError } from '../../../src/protocol/index.js';
import type { ControlInput, InputCapabilities } from '../../../src/protocol/index.js';
import { flushAsync } from '../../../../../test/support/deferred.js';
import { FakeConnector } from '../../../../../test/support/fake-connection.js';
import {
  barTime,
  harness,
  playing,
  PLAYS_AT_ONCE,
  type Harness,
  type HarnessOptions
} from './support/harness.js';

const NOTES: InputCapabilities = { midi1: { messages: ['noteOn', 'noteOff'] } };
const NOTES_AND_CONTROLS: InputCapabilities = {
  midi1: { messages: ['noteOn', 'noteOff', 'controlChange'] }
};

const taking = (inputs: InputCapabilities, options: HarnessOptions = {}): HarnessOptions => ({
  ...options,
  connector: { ...options.connector, description: { inputs } }
});

const sent = (h: Harness) => h.connector.latest().inputs.map((event) => [...event.data]);
const codes = (h: Harness) => h.warnings.map((warning) => warning.code);

describe('live input while playing', () => {
  it('forwards notes in order, with the time they happened', async () => {
    const h = await playing(taking(NOTES));
    await h.advanceTo(1);
    h.session.sendMidi([0x90, 60, 100]);
    h.session.sendMidi(new Uint8Array([0x90, 64, 90]), 0.75);
    h.session.input({ kind: 'midi1', data: new Uint8Array([0x80, 60, 0]) });

    expect(h.connector.latest().inputs).toEqual([
      { kind: 'midi1', data: new Uint8Array([0x90, 60, 100]), time: 1 },
      { kind: 'midi1', data: new Uint8Array([0x90, 64, 90]), time: 0.75 },
      { kind: 'midi1', data: new Uint8Array([0x80, 60, 0]), time: 1 }
    ]);
    expect(h.warnings).toEqual([]);
  });

  it('changes no state and sends no update', async () => {
    const h = await playing(taking(NOTES));
    const states = h.states.length;
    const before = h.session.getState();
    h.session.sendMidi([0x90, 60, 100]);
    await flushAsync();

    expect(h.states).toHaveLength(states);
    expect(h.session.getState()).toEqual(before);
    expect(h.connector.latest().updates).toEqual([]);
  });

  it('drops message types the connector does not use, without a warning', async () => {
    const h = await playing(taking(NOTES));
    h.session.sendMidi([0xe0, 0, 64]);
    h.session.sendMidi([0xb0, 1, 64]);
    expect(sent(h)).toEqual([]);
    expect(h.warnings).toEqual([]);
  });

  it('keeps playing if the connector throws', async () => {
    const h = await playing(taking(NOTES));
    h.connector.latest().inputFailure = new Error('broken');
    h.session.sendMidi([0x90, 60, 100]);
    h.session.sendMidi([0x90, 64, 100]);
    expect(h.session.getState().status).toBe('playing');

    await h.session.stop();
    expect(sent(h).slice(2)).toEqual([
      [0x80, 60, 0],
      [0x80, 64, 0]
    ]);
    expect(h.connector.latest().closed).toBe(true);
  });
});

describe('live input the session drops', () => {
  it.each<[string, (h: Harness) => void]>([
    ['a short note', (h) => h.session.sendMidi([0x90, 60])],
    ['no status byte', (h) => h.session.sendMidi([60, 100])],
    ['a data byte over 127', (h) => h.session.sendMidi([0x90, 200, 100])],
    // Uint8Array.from would turn 316 into 60.
    ['a number that is not a byte', (h) => h.session.sendMidi([0x90, 316, 100])],
    ['a fraction', (h) => h.session.sendMidi([0x90, 60.5, 100])],
    ['a time that is not finite', (h) => h.session.sendMidi([0x90, 60, 100], Number.NaN)],
    [
      'data that is not bytes',
      (h) => h.session.input({ kind: 'midi1', data: [0x90, 60, 100] } as unknown as ControlInput)
    ]
  ])('warns input-invalid for %s', async (_name, send) => {
    const h = await playing(taking(NOTES));
    send(h);
    expect(sent(h)).toEqual([]);
    expect(codes(h)).toEqual(['input-invalid']);
  });

  it.each<[string, (h: Harness) => void]>([
    ['clock', (h) => h.session.sendMidi([0xf8])],
    ['SysEx', (h) => h.session.sendMidi([0xf0, 1, 0xf7])],
    ['an unknown kind', (h) => h.session.input({ kind: 'osc' } as unknown as ControlInput)]
  ])('warns input-unsupported for %s', async (_name, send) => {
    const h = await playing(taking(NOTES));
    send(h);
    expect(sent(h)).toEqual([]);
    expect(codes(h)).toEqual(['input-unsupported']);
  });

  it('warns input-not-accepted when the connector takes none', async () => {
    const h = await playing();
    h.session.sendMidi([0x90, 60, 100]);
    expect(sent(h)).toEqual([]);
    expect(codes(h)).toEqual(['input-not-accepted']);
  });

  it('gives each warning once per Play', async () => {
    const h = await playing();
    const flood = () => {
      for (let index = 0; index < 5; index += 1) {
        h.session.sendMidi([0x90]);
        h.session.sendMidi([0xf8]);
        h.session.sendMidi([0x90, 60, 100]);
      }
    };
    flood();
    const once = ['input-invalid', 'input-unsupported', 'input-not-accepted'];
    expect(codes(h)).toEqual(once);

    await h.session.stop();
    await h.session.play();
    flood();
    expect(codes(h)).toEqual([...once, ...once]);
  });

  it('is silent while stopped, starting or closed', async () => {
    const h = await harness(taking(NOTES));
    const send = () => {
      h.session.sendMidi([0x90, 60, 100]);
      h.session.sendMidi([0x90]);
      h.session.releaseInput();
    };
    send();
    h.connector.autoConnect = false;
    const starting = h.session.play();
    expect(h.session.getState().status).toBe('starting');
    send();
    h.connector.resolveConnect();
    await starting;
    expect(sent(h)).toEqual([]);
    await h.session.stop();
    send();
    await h.session.close();
    send();

    expect(sent(h)).toEqual([]);
    expect(h.warnings).toEqual([]);
  });
});

describe('held notes', () => {
  const ENDINGS: readonly [string, (h: Harness) => Promise<void>][] = [
    ['Stop', (h) => h.session.stop()],
    ['Close', (h) => h.session.close()],
    ['the end of the piece', (h) => h.advanceTo(barTime(5) + 1)],
    [
      'a failure',
      async (h) =>
        h.connector
          .latest()
          .fail(new ConnectorError({ code: 'x', reason: 'network', retryable: true }))
    ]
  ];

  it.each(ENDINGS)('are released before the connection closes on %s', async (_name, end) => {
    const h = await playing(taking(NOTES, { source: PLAYS_AT_ONCE }));
    const connection = h.connector.latest();
    connection.pushAudio(8);
    h.session.sendMidi([0x90, 60, 100]);
    h.session.sendMidi([0x93, 64, 100]);
    h.session.sendMidi([0x90, 67, 100]);
    h.session.sendMidi([0x80, 67, 0]);
    await end(h);

    expect(h.session.getState().status).not.toBe('playing');
    expect(sent(h).slice(4)).toEqual([
      [0x80, 60, 0],
      [0x83, 64, 0]
    ]);
    expect(connection.calls.lastIndexOf('input')).toBeLessThan(connection.calls.indexOf('close'));
    expect(connection.lateCalls).toEqual([]);
  });

  it('are released once by releaseInput', async () => {
    const h = await playing(taking(NOTES));
    h.session.sendMidi([0x90, 60, 100]);
    h.session.releaseInput();
    h.session.releaseInput();
    await h.session.stop();
    expect(sent(h)).toEqual([
      [0x90, 60, 100],
      [0x80, 60, 0]
    ]);
  });

  it('do not carry over to the next Play', async () => {
    const h = await playing(taking(NOTES));
    h.session.sendMidi([0x90, 60, 100]);
    await h.session.stop();
    await h.session.play();
    h.session.sendMidi([0x80, 60, 0]);
    await h.session.stop();
    expect(sent(h)).toEqual([]);
  });

  it('end on note-on with velocity 0', async () => {
    const h = await playing(taking(NOTES));
    h.session.sendMidi([0x90, 60, 100]);
    h.session.sendMidi([0x90, 60, 0]);
    h.session.sendMidi([0x80, 60, 0]);
    expect(sent(h)).toEqual([
      [0x90, 60, 100],
      [0x90, 60, 0]
    ]);
  });

  it.each([120, 123])('on one channel are released by controller %i', async (controller) => {
    const h = await playing(taking(NOTES));
    h.session.sendMidi([0x90, 60, 100]);
    h.session.sendMidi([0x91, 62, 100]);
    h.session.sendMidi([0xb0, controller, 0]);
    expect(sent(h).slice(2)).toEqual([[0x80, 60, 0]]);
  });

  it('are released before controller 123 is forwarded', async () => {
    const h = await playing(taking(NOTES_AND_CONTROLS));
    h.session.sendMidi([0x90, 60, 100]);
    h.session.sendMidi([0xb0, 123, 0]);
    expect(sent(h).slice(1)).toEqual([
      [0x80, 60, 0],
      [0xb0, 123, 0]
    ]);
  });
});

describe('session.inputs', () => {
  it('says what the current connector takes', async () => {
    const h = await harness(taking(NOTES));
    expect(h.session.inputs).toEqual(NOTES);
    await h.session.setConnector(new FakeConnector());
    expect(h.session.inputs).toEqual({});
  });
});
