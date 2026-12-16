// Live input for one Play. Checks and forwards it, and tracks held notes so they
// can be released when the Play ends.
import { parseMidi1 } from '../protocol/index.js';
import type {
  Connection,
  ControlInput,
  InputCapabilities,
  Midi1Message,
  MonotonicClock
} from '../protocol/index.js';
import type { RendererWarning } from './types.js';

const ALL_SOUND_OFF = 120;
const ALL_NOTES_OFF = 123;

const WARNINGS = {
  'input-invalid': 'Dropped live input that is not a valid MIDI 1.0 channel message.',
  'input-unsupported': 'Dropped a kind of live input that GAS does not support.',
  'input-not-accepted': 'Dropped live input because this connector does not take it.'
} as const;

export interface LiveInputOptions {
  readonly connection: Connection;
  readonly inputs: InputCapabilities | undefined;
  readonly clock: MonotonicClock;
  warn(warning: RendererWarning): void;
}

export class LiveInput {
  /** `channel * 128 + note`. */
  private readonly held = new Set<number>();
  private readonly warned = new Set<keyof typeof WARNINGS>();

  constructor(private readonly options: LiveInputOptions) {}

  send(event: ControlInput): void {
    if (event?.kind !== 'midi1') return this.warn('input-unsupported');
    const { data, time } = event;
    if (!(data instanceof Uint8Array)) return this.warn('input-invalid');
    // SysEx, clock and transport.
    if (data[0] !== undefined && data[0] >= 0xf0) return this.warn('input-unsupported');
    const message = parseMidi1(data);
    if (message === undefined) return this.warn('input-invalid');
    if (time !== undefined && !Number.isFinite(time)) return this.warn('input-invalid');
    if (
      this.options.inputs?.midi1 === undefined ||
      typeof this.options.connection.input !== 'function'
    ) {
      return this.warn('input-not-accepted');
    }
    this.forward(message, data, time ?? this.options.clock.now());
  }

  /** Sends a note-off for every held note, on one channel if given. */
  release(time = this.options.clock.now(), channel?: number): void {
    for (const key of [...this.held]) {
      const noteChannel = key >> 7;
      if (channel !== undefined && channel !== noteChannel) continue;
      this.held.delete(key);
      this.deliver('noteOff', new Uint8Array([0x80 | noteChannel, key & 0x7f, 0]), time);
    }
  }

  private forward(message: Midi1Message, data: Uint8Array, time: number): void {
    switch (message.type) {
      case 'noteOn':
        this.held.add(noteKey(message.channel, message.note));
        break;
      case 'noteOff':
        // Pressed before Play, so the connection never got the note-on.
        if (!this.held.delete(noteKey(message.channel, message.note))) return;
        break;
      case 'controlChange':
        // The connector may not take controllers, so send note-offs as well.
        if (message.controller === ALL_SOUND_OFF || message.controller === ALL_NOTES_OFF) {
          this.release(time, message.channel);
        }
        break;
    }
    this.deliver(message.type, data, time);
  }

  private deliver(type: Midi1Message['type'], data: Uint8Array, time: number): void {
    const { connection, inputs } = this.options;
    if (!inputs?.midi1?.messages.includes(type)) return;
    try {
      connection.input?.({ kind: 'midi1', data, time });
    } catch {
      // `input` must not throw. If it does, drop this message and keep playing.
    }
  }

  private warn(code: keyof typeof WARNINGS): void {
    if (this.warned.has(code)) return;
    this.warned.add(code);
    this.options.warn({ code, message: WARNINGS[code] });
  }
}

function noteKey(channel: number, note: number): number {
  return (channel << 7) | note;
}
