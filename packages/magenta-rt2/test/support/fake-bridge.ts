// A scripted mrt2-bridge, faithful to PROTOCOL.md and the bridge's session code.
// Each socket the connector opens is recorded. Replies are computed the way the
// bridge computes them and delivered in order, either at once (`autoAnswer`) or
// one at a time by `reply()`, so a test controls timing but never the verdict.
// Anything a protocol-1 bridge never sends goes through `receiveRaw`.
import type { ClockTimer, MonotonicClock } from '@luna-estelar/gas/protocol';
import type { BridgeSocket } from '../../src/transport.js';
import { AUDIO_HEADER_BYTES, FRAMES_PER_PACKET } from '../../src/protocol.js';

export const SERVER_HELLO = {
  type: 'hello',
  protocol: 1,
  engine: { name: 'fake', revision: 'fake', model: 'fake' },
  audio: { encoding: 'pcm_s16le', sampleRate: 48_000, channels: 2, framesPerPacket: 7680 },
  maxPrompts: 6,
  controls: ['style', 'pause', 'temperature', 'topK', 'keepalive'],
  input: { notes: true }
};

type Message = Record<string, unknown>;

const encoder = new TextEncoder();

/** The bridge's prompt rules: 1–6 entries, 1–512 bytes of text, finite non-negative weights with a positive sum. */
function validPrompts(prompts: unknown): boolean {
  if (!Array.isArray(prompts) || prompts.length < 1 || prompts.length > 6) return false;
  let largest = 0;
  for (const prompt of prompts as Message[]) {
    if (typeof prompt.text !== 'string' || typeof prompt.weight !== 'number') return false;
    const bytes = encoder.encode(prompt.text).byteLength;
    if (bytes < 1 || bytes > 512 || !Number.isFinite(prompt.weight) || prompt.weight < 0) {
      return false;
    }
    largest = Math.max(largest, prompt.weight);
  }
  return largest > 0;
}

/** Up to 256 `[pitch, on]` pairs. */
function validNotes(notes: unknown): notes is readonly (readonly [number, number])[] {
  return (
    Array.isArray(notes) &&
    notes.length <= 256 &&
    notes.every(
      (note) =>
        Array.isArray(note) &&
        note.length === 2 &&
        Number.isInteger(note[0]) &&
        note[0] >= 0 &&
        note[0] <= 127 &&
        (note[1] === 0 || note[1] === 1)
    )
  );
}

export class FakeSocket implements BridgeSocket {
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: ((event: { readonly code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: Message[] = [];
  readonly heldNotes = new Set<number>();
  closedByClient: number | undefined;
  private readyState: 'connecting' | 'open' | 'closed' = 'connecting';
  private readonly unanswered: Message[] = [];
  greeted = false;
  private streaming = false;
  private paused = false;
  private position = 0;
  private pendingClose: (() => void) | undefined;
  private sequence = 0;
  private idleTimer: ClockTimer | undefined;

  constructor(
    readonly url: string,
    private readonly bridge: FakeBridge
  ) {}

  send(data: string): void {
    // WebSocket.send throws while connecting and drops silently once closing.
    if (this.readyState === 'connecting') throw new Error('InvalidStateError');
    if (this.readyState === 'closed') return;
    const message = JSON.parse(data) as Message;
    this.sent.push(message);
    // The bridge counts idle time from the last text frame the client sent.
    this.watchIdle();
    if (this.greeted && message.type === 'input' && this.bridge.notes) {
      this.takeInput(message);
      return;
    }
    this.unanswered.push(message);
    if (this.bridge.autoAnswer) queueMicrotask(() => this.reply());
  }

  close(code = 1005): void {
    if (this.readyState === 'closed') return;
    this.closedByClient = code;
    this.end(code);
  }

  get released(): boolean {
    return this.closedByClient !== undefined;
  }

  /** Not yet closed by either side. */
  get live(): boolean {
    return this.readyState !== 'closed';
  }

  /** Started and not paused, so the engine is producing audio. */
  get generating(): boolean {
    return this.streaming && !this.paused;
  }

  /** Commands sent after the hello, without their ids. */
  commands(): Message[] {
    return this.sent
      .filter((message) => message.type !== 'hello')
      .map(({ id: _id, ...rest }) => rest);
  }

  open(): void {
    // A socket the client already closed never opens.
    if (this.readyState !== 'connecting') return;
    this.readyState = 'open';
    this.onopen?.();
  }

  /** Answer the oldest unanswered message as the bridge would. */
  reply(): void {
    const message = this.unanswered.shift();
    if (message === undefined || this.readyState !== 'open') return;
    if (!this.greeted) {
      this.answerHello(message);
      return;
    }
    // Parsing rejects a bad field before the session sees the command's state.
    const id = Number.isInteger(message.id) && (message.id as number) > 0 ? message.id : undefined;
    const error = (code: string, retryable = false) =>
      this.receive({ type: 'error', id, code, message: 'x', retryable });
    if (id === undefined) return error('invalid-command');
    switch (message.type) {
      case 'start': {
        const { temperature, topK } = message as { temperature?: unknown; topK?: unknown };
        if (
          !validPrompts(message.prompts) ||
          (temperature !== undefined &&
            !(typeof temperature === 'number' && temperature >= 0 && temperature <= 4)) ||
          (topK !== undefined &&
            !(Number.isInteger(topK) && (topK as number) >= 1 && (topK as number) <= 1024))
        ) {
          return error('invalid-command');
        }
        if (this.streaming) return error('invalid-state');
        this.streaming = true;
        this.paused = false;
        this.position = 0;
        this.sequence = 0;
        break;
      }
      case 'style':
        if (!validPrompts(message.prompts)) return error('invalid-command');
        if (!this.streaming) return error('invalid-state');
        break;
      case 'pause':
        if (typeof message.paused !== 'boolean') return error('invalid-command');
        if (!this.streaming) return error('invalid-state');
        this.paused = message.paused;
        break;
      case 'stop':
        this.streaming = false;
        this.heldNotes.clear();
        break;
      case 'keepalive':
        if (!this.bridge.controls.includes('keepalive')) return error('invalid-command');
        break;
      default:
        return error('invalid-command');
    }
    this.receive({ type: 'ack', id });
  }

  /** Answer the oldest unanswered `start` or `style` with the encoder failing. */
  failEncoding(): void {
    const message = this.unanswered.shift();
    if (message?.type !== 'start' && message?.type !== 'style') {
      throw new Error('Only start and style encode prompts.');
    }
    this.receive({
      type: 'error',
      id: message.id,
      code: 'prompt-encode-failed',
      message: 'x',
      retryable: true
    });
  }

  /** One packet, contiguous with the last; only while generating and not paused. */
  audio(frames = FRAMES_PER_PACKET): void {
    if (this.readyState === 'closed') return;
    if (!this.streaming || this.paused) throw new Error('The bridge sends no audio now.');
    const bytes = new Uint8Array(AUDIO_HEADER_BYTES + frames * 4);
    bytes.set([0x4d, 0x52, 0x54, 0x31]);
    const view = new DataView(bytes.buffer);
    view.setUint32(4, this.sequence++, true);
    view.setBigUint64(8, BigInt(this.position), true);
    this.position += frames;
    this.onmessage?.({ data: bytes.buffer });
  }

  /** The engine stopped producing audio: an unsolicited error, then close 4500. */
  engineFailure(): void {
    this.receive({
      type: 'error',
      code: 'engine-failure',
      message: 'The engine stopped producing audio.',
      retryable: true
    });
    this.end(4500);
  }

  /** The bridge's idle watchdog: greeted, never started. */
  idle(): void {
    if (!this.greeted || this.streaming) throw new Error('Only an idle connection times out.');
    this.end(4408);
  }

  /** The connection drops without a close frame. */
  drop(): void {
    this.onerror?.();
    this.end(1006);
  }

  /** Something no protocol-1 bridge sends, for the connector's own defences. */
  receiveRaw(message: unknown): void {
    this.receive(message);
  }

  /** Applied on receipt. Only a rejection gets a reply. */
  private takeInput(message: Message): void {
    const reject = (code: string) => this.receive({ type: 'inputRejected', code, message: 'x' });
    if (!validNotes(message.notes ?? [])) return reject('invalid-input');
    if (!this.streaming) return reject('invalid-state');
    if (message.release === true) this.heldNotes.clear();
    for (const [pitch, on] of (message.notes ?? []) as [number, number][]) {
      if (on === 1) this.heldNotes.add(pitch);
      else this.heldNotes.delete(pitch);
    }
  }

  private answerHello(message: Message): void {
    const refuse = (code: string, closeCode: number) => {
      this.receive({ type: 'error', code, message: 'x', retryable: false });
      this.end(closeCode);
    };
    if (message.type !== 'hello') return refuse('invalid-command', 4400);
    if (message.protocol !== 1) return refuse('unsupported-protocol', 4400);
    if (this.bridge.token !== undefined && message.token !== this.bridge.token) {
      return refuse('unauthorized', 4401);
    }
    const othersActive =
      !this.bridge.manySessions &&
      this.bridge.sockets.some((other) => other !== this && other.active);
    if (this.bridge.busy || othersActive) {
      return refuse('busy', 4409);
    }
    this.greeted = true;
    const { input, ...hello } = SERVER_HELLO;
    this.receive({
      ...hello,
      controls: this.bridge.controls,
      ...(this.bridge.notes ? { input } : {})
    });
  }

  /** The bridge's idle watchdog, when the test gave the bridge a clock. */
  private watchIdle(): void {
    const watch = this.bridge.idleWatch;
    if (watch === undefined) return;
    if (this.idleTimer !== undefined) watch.clock.cancel(this.idleTimer);
    this.idleTimer = watch.clock.schedule(watch.clock.now() + watch.seconds, () => {
      this.idleTimer = undefined;
      if (this.greeted && !this.streaming) this.end(4408);
    });
  }

  private get active(): boolean {
    return this.greeted && this.readyState === 'open';
  }

  private receive(message: unknown): void {
    if (this.readyState === 'closed') return;
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  private end(code: number): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.streaming = false;
    this.heldNotes.clear();
    this.pendingClose = () => this.onclose?.({ code });
    if (!this.bridge.slowCloses) queueMicrotask(() => this.finishClose());
  }

  /** The close event, which `slowCloses` holds back until now. */
  finishClose(): void {
    const close = this.pendingClose;
    this.pendingClose = undefined;
    close?.();
  }
}

export class FakeBridge {
  readonly sockets: FakeSocket[] = [];
  autoAnswer = false;
  /** The bridge was started with `--token`. */
  token: string | undefined;
  /** A session this fake does not model, such as another client's, holds the engine. */
  busy = false;
  /**
   * Serve more than one client at once. The real bridge serves one session at a
   * time; this lets a test hold two connections to check they share nothing.
   */
  manySessions = false;
  /** Close events wait for `finishClose()`, as a slow closing handshake can. */
  slowCloses = false;
  /** What the bridge's hello advertises. An older bridge has no `keepalive`. */
  controls: readonly string[] = SERVER_HELLO.controls;
  /** Off for an older bridge without live notes. */
  notes = true;
  /** Set it to close idle sockets with 4408, as the real bridge does after 30 s. */
  idleWatch: { readonly clock: MonotonicClock; readonly seconds: number } | undefined;

  readonly createSocket = (url: string): BridgeSocket => {
    const socket = new FakeSocket(url, this);
    this.sockets.push(socket);
    if (this.autoAnswer) queueMicrotask(() => socket.open());
    return socket;
  };

  get last(): FakeSocket {
    return this.sockets.at(-1)!;
  }
}
