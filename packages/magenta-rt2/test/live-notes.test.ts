import { describe, expect, it } from 'vitest';
import type {
  Connection,
  ConnectorTiming,
  ConnectorWarning,
  EffectiveState
} from '@luna-estelar/gas/protocol';
import { createMagentaRt2ConnectorWithDependencies } from '../src/connector.js';
import { flushAsync } from '../../../test/support/deferred.js';
import { VirtualClock } from '../../../test/support/virtual-clock.js';
import { FakeBridge } from './support/fake-bridge.js';

const PLAYING: EffectiveState = {
  globals: {},
  tracks: [{ trackId: 'pad', name: 'pad', description: 'warm pads', active: true }]
};
const RESTING: EffectiveState = {
  globals: {},
  tracks: PLAYING.tracks.map((track) => ({ ...track, active: false }))
};
const TIMING: ConnectorTiming = {
  tempo: 120,
  quarterNoteTempo: 120,
  timeSignature: { beatsPerBar: 4, beatUnit: 4 },
  secondsPerBar: 2
};

async function connected(state = PLAYING, prepare: (bridge: FakeBridge) => void = () => undefined) {
  const bridge = new FakeBridge();
  bridge.autoAnswer = true;
  prepare(bridge);
  const warnings: ConnectorWarning[] = [];
  const errors: unknown[] = [];
  const connection: Connection = await createMagentaRt2ConnectorWithDependencies(
    { endpoint: 'ws://127.0.0.1:8765' },
    { clock: new VirtualClock(), createSocket: bridge.createSocket }
  ).connect({
    config: {},
    state,
    timing: TIMING,
    signal: new AbortController().signal,
    onAudio: () => undefined,
    onWarning: (warning) => warnings.push(warning),
    onError: (error) => errors.push(error)
  });
  const play = (...data: number[]) =>
    connection.input!({ kind: 'midi1', data: new Uint8Array(data), time: 0 });
  const notes = () =>
    bridge.last
      .commands()
      .filter((message) => message.type === 'input')
      .map((message) => message.notes);
  return { bridge, connection, warnings, errors, play, notes };
}

describe('Magenta RT2 live notes', () => {
  it('sends each note as it comes', async () => {
    const h = await connected();
    h.play(0x90, 60, 100);
    h.play(0x90, 64, 80);
    h.play(0x80, 60, 0);
    h.play(0x90, 64, 0);
    expect(h.notes()).toEqual([[[60, 1]], [[64, 1]], [[60, 0]], [[64, 0]]]);
    expect(h.bridge.last.heldNotes.size).toBe(0);
  });

  it('keeps a pitch on until every channel holding it lets go', async () => {
    const h = await connected();
    h.play(0x90, 60, 100);
    h.play(0x91, 60, 100);
    h.play(0x80, 60, 0);
    expect([...h.bridge.last.heldNotes]).toEqual([60]);
    h.play(0x81, 60, 0);
    expect(h.notes()).toEqual([[[60, 1]], [[60, 0]]]);
  });

  it('holds notes played in an opening rest until the bridge starts', async () => {
    const h = await connected(RESTING);
    h.play(0x90, 60, 100);
    h.play(0x90, 64, 100);
    h.play(0x80, 64, 0);
    expect(h.notes()).toEqual([]);

    await h.connection.update({ state: PLAYING }, { bar: 2 });
    expect(h.notes()).toEqual([[[60, 1]]]);
    expect(h.warnings).toEqual([]);
  });

  it('waits for the bridge to accept the start', async () => {
    const h = await connected(RESTING);
    h.bridge.autoAnswer = false;
    const update = h.connection.update({ state: PLAYING }, { bar: 2 });
    await flushAsync();
    h.play(0x90, 60, 100);
    expect(h.notes()).toEqual([]);

    h.bridge.last.reply();
    await update;
    expect([...h.bridge.last.heldNotes]).toEqual([60]);
  });

  it('keeps sending while GAS has paused the model', async () => {
    const h = await connected();
    await h.connection.pause();
    h.play(0x90, 60, 100);
    expect([...h.bridge.last.heldNotes]).toEqual([60]);
  });

  it('warns once when the bridge rejects notes, and plays on', async () => {
    const h = await connected();
    for (let index = 0; index < 2; index += 1) {
      h.bridge.last.receiveRaw({ type: 'inputRejected', code: 'invalid-input', message: 'x' });
    }
    expect(h.warnings.map((warning) => warning.code)).toEqual(['magenta-rt2-notes-rejected']);
    expect(h.errors).toEqual([]);
    expect(h.bridge.last.generating).toBe(true);
  });

  it('warns once and sends nothing to a bridge that takes no notes', async () => {
    const h = await connected(PLAYING, (bridge) => {
      bridge.notes = false;
    });
    expect(h.warnings).toEqual([]);
    h.play(0x90, 60, 100);
    h.play(0x90, 64, 100);
    expect(h.notes()).toEqual([]);
    expect(h.warnings.map((warning) => warning.code)).toEqual(['magenta-rt2-no-live-notes']);
  });

  it('sends nothing after close()', async () => {
    const h = await connected();
    await h.connection.close();
    h.play(0x90, 60, 100);
    expect(h.notes()).toEqual([]);
    expect(h.errors).toEqual([]);
  });
});
