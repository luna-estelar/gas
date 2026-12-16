import { describe, expect, it } from 'vitest';
import { parseMidi1 } from '../../src/protocol/index.js';

const parse = (...bytes: number[]) => parseMidi1(new Uint8Array(bytes));

describe('parseMidi1', () => {
  it.each([
    [[0x80, 60, 64], { type: 'noteOff', channel: 0, note: 60, velocity: 64 }],
    [[0x9f, 127, 100], { type: 'noteOn', channel: 15, note: 127, velocity: 100 }],
    [[0xa1, 60, 30], { type: 'polyPressure', channel: 1, note: 60, pressure: 30 }],
    [[0xb0, 1, 64], { type: 'controlChange', channel: 0, controller: 1, value: 64 }],
    [[0xc2, 5], { type: 'programChange', channel: 2, program: 5 }],
    [[0xd3, 90], { type: 'channelPressure', channel: 3, pressure: 90 }]
  ])('reads %j', (bytes, message) => {
    expect(parse(...bytes)).toEqual(message);
  });

  it('reads a note-on with velocity 0 as a note-off', () => {
    expect(parse(0x90, 60, 0)).toEqual({ type: 'noteOff', channel: 0, note: 60, velocity: 0 });
  });

  it('reads pitch bend low byte first, centred on 0', () => {
    const bend = (low: number, high: number) => parse(0xe0, low, high);
    expect(bend(0, 64)).toEqual({ type: 'pitchBend', channel: 0, value: 0 });
    expect(bend(0, 0)).toMatchObject({ value: -8192 });
    expect(bend(127, 127)).toMatchObject({ value: 8191 });
    expect(bend(1, 64)).toMatchObject({ value: 1 });
  });

  it.each([
    ['nothing', []],
    ['running status', [60, 100]],
    ['a short note', [0x90, 60]],
    ['two messages', [0x90, 60, 100, 0x80, 60, 0]],
    ['a long program change', [0xc0, 5, 0]],
    ['a data byte over 127', [0x90, 128, 100]],
    ['a velocity over 127', [0x90, 60, 200]],
    ['clock', [0xf8]],
    ['SysEx', [0xf0, 1, 0xf7]]
  ])('refuses %s', (_name, bytes) => {
    expect(parse(...bytes)).toBeUndefined();
  });
});
