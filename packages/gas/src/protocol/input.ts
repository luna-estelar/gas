// Live input, such as notes from a keyboard. It goes to the connection without
// touching session state. To add a kind, extend `ControlInput` and
// `InputCapabilities`.

export type ControlInput = Midi1Input;

export type InputKind = ControlInput['kind'];

export interface Midi1Input {
  readonly kind: 'midi1';
  /** One MIDI 1.0 channel message, no running status. */
  readonly data: Uint8Array;
  /** Session clock seconds. Defaults to now. */
  readonly time?: number;
}

export type Midi1MessageType =
  | 'noteOff'
  | 'noteOn'
  | 'polyPressure'
  | 'controlChange'
  | 'programChange'
  | 'channelPressure'
  | 'pitchBend';

/** The live input a connector takes. A missing member means that kind isn't taken. */
export interface InputCapabilities {
  readonly midi1?: {
    /** Other message types are dropped without a warning. */
    readonly messages: readonly Midi1MessageType[];
  };
}

/** Channels are 0 to 15. */
export type Midi1Message =
  | {
      readonly type: 'noteOff' | 'noteOn';
      readonly channel: number;
      readonly note: number;
      readonly velocity: number;
    }
  | {
      readonly type: 'polyPressure';
      readonly channel: number;
      readonly note: number;
      readonly pressure: number;
    }
  | {
      readonly type: 'controlChange';
      readonly channel: number;
      readonly controller: number;
      readonly value: number;
    }
  | { readonly type: 'programChange'; readonly channel: number; readonly program: number }
  | { readonly type: 'channelPressure'; readonly channel: number; readonly pressure: number }
  | {
      readonly type: 'pitchBend';
      readonly channel: number;
      /** -8192 to 8191. */
      readonly value: number;
    };

/**
 * Parses one MIDI 1.0 channel message, or returns undefined if it isn't valid.
 * Note-on with velocity 0 is a `noteOff`.
 */
export function parseMidi1(data: Uint8Array): Midi1Message | undefined {
  const status = data[0];
  if (status === undefined || status < 0x80 || status > 0xef) return undefined;
  const high = status & 0xf0;
  const channel = status & 0x0f;
  const length = high === 0xc0 || high === 0xd0 ? 2 : 3;
  if (data.length !== length) return undefined;
  const first = data[1]!;
  const second = length === 3 ? data[2]! : 0;
  if (first > 0x7f || second > 0x7f) return undefined;
  switch (high) {
    case 0x80:
      return { type: 'noteOff', channel, note: first, velocity: second };
    case 0x90:
      return second === 0
        ? { type: 'noteOff', channel, note: first, velocity: 0 }
        : { type: 'noteOn', channel, note: first, velocity: second };
    case 0xa0:
      return { type: 'polyPressure', channel, note: first, pressure: second };
    case 0xb0:
      return { type: 'controlChange', channel, controller: first, value: second };
    case 0xc0:
      return { type: 'programChange', channel, program: first };
    case 0xd0:
      return { type: 'channelPressure', channel, pressure: first };
    default:
      // LSB first.
      return { type: 'pitchBend', channel, value: ((second << 7) | first) - 0x2000 };
  }
}
