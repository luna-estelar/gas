// Held notes. MRT2 has no channels, so a pitch stays on until every channel has
// released it.
import { parseMidi1, type ControlInput } from '@luna-estelar/gas/protocol';

/** The bridge's note format. */
export type NoteChange = readonly [pitch: number, on: 0 | 1];

export class HeldNotes {
  private readonly channels = new Map<number, Set<number>>();

  /** Returns the change to send, if any. */
  apply(event: ControlInput): NoteChange | undefined {
    if (event.kind !== 'midi1') return undefined;
    const message = parseMidi1(event.data);
    if (message?.type === 'noteOn') {
      const holding = this.channels.get(message.note);
      if (holding !== undefined) {
        holding.add(message.channel);
        return undefined;
      }
      this.channels.set(message.note, new Set([message.channel]));
      return [message.note, 1];
    }
    if (message?.type === 'noteOff') {
      const holding = this.channels.get(message.note);
      if (holding === undefined || !holding.delete(message.channel) || holding.size > 0) {
        return undefined;
      }
      this.channels.delete(message.note);
      return [message.note, 0];
    }
    return undefined;
  }

  /** A note-on for every held pitch. */
  all(): readonly NoteChange[] {
    return [...this.channels.keys()].map((pitch) => [pitch, 1] as const);
  }
}
