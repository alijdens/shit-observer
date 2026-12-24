// The device's side of the envelope every endpoint shares:
// requests to the instance and their responses, over the channel's
// deliveries, and the instance's events by scope. Endpoints only add methods and messages. The Go side
// is internal/appapi.
import { create, type DescMessage, type DescMethod, type MessageInitShape, type MessageShape } from '@bufbuild/protobuf';
import { anyIs, anyPack, anyUnpack, MethodOptions_IdempotencyLevel, type Any } from '@bufbuild/protobuf/wkt';

import { Deliveries, type DeliveriesOptions, type Handler } from '../channel/delivery';
import type { Session } from '../channel/session';
import {
  ErrorCode,
  EventSchema,
  RequestSchema,
  ResponseSchema,
  type Event,
  type Request,
  type Response,
  type Scope,
  type ScopeSchema,
} from '../protogen/shit/app/v1/envelope_pb';

// An endpoint: its method, its request and response messages, and whether it is a command, which
// changes state and so travels as a delivery: kept until the instance acknowledges it, across reloads,
// and taking effect once.
export interface Method<I extends DescMessage, O extends DescMessage> {
  name: string;
  input: I;
  output: O;
  command: boolean;
}

export function query<I extends DescMessage, O extends DescMessage>(name: string, input: I, output: O): Method<I, O> {
  return { name, input, output, command: false };
}

export function command<I extends DescMessage, O extends DescMessage>(name: string, input: I, output: O): Method<I, O> {
  return { name, input, output, command: true };
}

// The method an rpc declares (proto/shit/app/v1/api.proto): marked NO_SIDE_EFFECTS, it is a query.
export function declared<I extends DescMessage, O extends DescMessage>(rpc: DescMethod & { input: I; output: O }): Method<I, O> {
  return {
    name: rpc.name,
    input: rpc.input,
    output: rpc.output,
    command: rpc.idempotency !== MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS,
  };
}

// How methods differ from those rpcs declare, the app API's declaration in the protos, which the comparison
// with the last release reads. A request names its method
// by the rpc's name alone. An rpc marked NO_SIDE_EFFECTS is a query, one with no mark a command.
export function mismatches(
  rpcs: readonly Pick<DescMethod, 'name' | 'input' | 'output' | 'idempotency' | 'methodKind'>[],
  methods: readonly Method<DescMessage, DescMessage>[],
): string[] {
  const out: string[] = [];
  const byName = new Map<string, Method<DescMessage, DescMessage>>();
  for (const m of methods) {
    const other = byName.get(m.name);
    if (other && other !== m) out.push(`${m.name} is defined twice`);
    byName.set(m.name, m);
  }
  const kind = (command: boolean) => (command ? 'a command' : 'a query');
  const declaredNames = new Set<string>();
  for (const rpc of rpcs) {
    if (declaredNames.has(rpc.name)) {
      out.push(`${rpc.name} is declared twice`);
      continue;
    }
    declaredNames.add(rpc.name);
    if (rpc.methodKind !== 'unary') out.push(`${rpc.name} is declared streaming, which the envelope doesn't carry`);
    let command: boolean | undefined;
    if (rpc.idempotency === MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS) command = false;
    else if (rpc.idempotency === MethodOptions_IdempotencyLevel.IDEMPOTENCY_UNKNOWN) command = true;
    else out.push(`${rpc.name} is declared ${MethodOptions_IdempotencyLevel[rpc.idempotency]}, which is neither a query nor a command`);
    const m = byName.get(rpc.name);
    if (!m) {
      out.push(`${rpc.name} is declared but not defined`);
      continue;
    }
    if (m.input.typeName !== rpc.input.typeName) {
      out.push(`${rpc.name} takes ${m.input.typeName}, but is declared taking ${rpc.input.typeName}`);
    }
    if (m.output.typeName !== rpc.output.typeName) {
      out.push(`${rpc.name} answers ${m.output.typeName}, but is declared answering ${rpc.output.typeName}`);
    }
    if (command !== undefined && m.command !== command) {
      out.push(`${rpc.name} is defined as ${kind(m.command)}, but declared as ${kind(command)}`);
    }
  }
  for (const name of byName.keys()) if (!declaredNames.has(name)) out.push(`${name} is defined but not declared`);
  return out;
}

// The instance answered a request with an error.
export class RequestError extends Error {
  name = 'RequestError';

  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// The instance answered with an outcome this app doesn't know, which a newer shit of its line may answer
// with: its code matches no error a caller knows, and what can't use the answer says a newer app is needed.
export class NewerAnswerError extends RequestError {
  name = 'NewerAnswerError';

  constructor(method: string) {
    super(ErrorCode.UNSPECIFIED, `shit answered ${method} in a way this app doesn't know: reload the page for a newer app`);
  }
}

// Whether err is the instance saying it has no such method: its shit is older than the feature that
// called it, which then hides or says it needs a newer shit.
export function lacksMethod(err: unknown): boolean {
  return err instanceof RequestError && err.code === ErrorCode.UNKNOWN_METHOD;
}

// What a response to method resolves with: its result, or else a RequestError, a NewerAnswerError for an
// outcome this app doesn't know.
export function responseResult<I extends DescMessage, O extends DescMessage>(method: Method<I, O>, response: Response): MessageShape<O> {
  switch (response.outcome.case) {
    case 'error':
      throw new RequestError(response.outcome.value.code, response.outcome.value.message);
    case 'result':
      break;
    default:
      throw new NewerAnswerError(method.name);
  }
  const result = response.outcome.value;
  if (!anyIs(result, method.output)) throw new RequestError(ErrorCode.INTERNAL, `${method.name} answered with ${result.typeUrl}`);
  return anyUnpack(result, method.output)!;
}

// The response a command's acknowledgement carries, or an internal error when it carries none.
function replyResponse(reply: Any | undefined): Response {
  return (
    (reply && anyUnpack(reply, ResponseSchema)) ??
    create(ResponseSchema, {
      outcome: { case: 'error', value: { code: ErrorCode.INTERNAL, message: `reply ${reply?.typeUrl ?? 'missing'}` } },
    })
  );
}

// A query found no open connection to the instance, or the connection ended before its response came.
// Commands never fail this way: they wait for the next connection.
export class NotConnectedError extends Error {
  name = 'NotConnectedError';
}

export type EventListener = (event: Event) => void;

export interface ClientOptions extends DeliveriesOptions {
  // Handles what the instance delivers outside the envelope, as Deliveries' handler does.
  onDelivery?: Handler;
}

// The listeners' key for a scope; undefined for one this app doesn't know, whose events nothing listens to.
export function scopeKey(scope: Scope | MessageInitShape<typeof ScopeSchema> | undefined): string | undefined {
  const kind = scope?.kind;
  if (kind?.case === 'review' && kind.value) return `review/${kind.value}`;
  return undefined;
}

// A command this device sent and the instance hadn't acknowledged when this client opened or since: its
// delivery id, its request, and the instance's response once it acknowledged it.
export interface SentCommand {
  delivery: string;
  request: Request;
  response?: Response;
  // Sent from another tab of the browser, which recorded what goes with sending it.
  elsewhere?: boolean;
}

interface PendingQuery {
  session: Session;
  resolve: (r: Response) => void;
  reject: (err: Error) => void;
}

// The requests and events between this device and one instance.
export class Client {
  private session: Session | undefined;
  private readonly queries = new Map<string, PendingQuery>();
  // By delivery id.
  private readonly commands = new Map<string, (r: Response) => void>();
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly connectionListeners = new Set<(connected: boolean) => void>();
  // The commands not acknowledged yet, by delivery id, in the order they were sent.
  private readonly sent = new Map<string, Request>();
  private readonly commandListeners = new Set<(c: SentCommand) => void>();
  private readonly acknowledgingListeners = new Set<(c: SentCommand & { response: Response }) => Promise<void>>();
  private deliveries!: Deliveries;

  private constructor(private readonly onDelivery?: Handler) {}

  // Opens the client of the instance whose key the device pinned.
  static async open(instanceKey: Uint8Array, opts: ClientOptions = {}): Promise<Client> {
    const c = new Client(opts.onDelivery);
    c.deliveries = await Deliveries.open(instanceKey, (m, d) => c.handle(m, d), opts);
    // Before reading the outbox, so no command another tab sends meanwhile is missed.
    c.deliveries.subscribe((id, state, reply) => {
      if (state === 'acknowledged') c.replied(id, reply);
    });
    c.deliveries.onAcknowledging((id, reply) => c.acknowledging(id, reply));
    c.deliveries.onSentElsewhere((id, message) => {
      if (!anyIs(message, RequestSchema) || c.sent.has(id)) return;
      const request = anyUnpack(message, RequestSchema)!;
      c.sent.set(id, request);
      c.notifyCommand({ delivery: id, request, elsewhere: true });
    });
    const stored = await c.deliveries.pendingMessages();
    const told = new Map(c.sent);
    c.sent.clear();
    for (const { id, message } of stored) {
      if (anyIs(message, RequestSchema)) c.sent.set(id, anyUnpack(message, RequestSchema)!);
    }
    for (const [id, request] of told) if (!c.sent.has(id)) c.sent.set(id, request);
    return c;
  }

  // The commands this device sent, and their state, such as for showing a comment not yet received.
  get outbox(): Deliveries {
    return this.deliveries;
  }

  // The commands the instance hasn't acknowledged, sent from this tab, from the browser's other tabs or
  // from an earlier page, such as before a reload, in the order they were sent.
  pendingCommands(): SentCommand[] {
    return Array.from(this.sent, ([delivery, request]) => ({ delivery, request }));
  }

  // Calls listener with every command as it is stored, and again with the response once the instance
  // acknowledged it, until the returned function is called.
  onCommand(listener: (c: SentCommand) => void): () => void {
    this.commandListeners.add(listener);
    return () => this.commandListeners.delete(listener);
  }

  // Calls listener with a command this device sent and the response, when a connection this client
  // serves receives its acknowledgement, and waits on it before the outbox forgets the command:
  // onCommand's listeners are told after, so what they record is lost to a reload in between. Until the
  // returned function is called.
  onAcknowledging(listener: (c: SentCommand & { response: Response }) => Promise<void>): () => void {
    this.acknowledgingListeners.add(listener);
    return () => this.acknowledgingListeners.delete(listener);
  }

  close(): void {
    this.deliveries.close();
  }

  // Carries requests, responses and events over session until it ends, and returns why. Queries
  // waiting on it fail with NotConnectedError; commands are sent again on the next one.
  async serve(session: Session): Promise<Error> {
    this.session = session;
    this.notifyConnection(true);
    try {
      return await this.deliveries.serve(session);
    } finally {
      for (const [id, q] of this.queries) {
        if (q.session !== session) continue;
        this.queries.delete(id);
        q.reject(new NotConnectedError('the connection to shit ended'));
      }
      if (this.session === session) {
        this.session = undefined;
        this.notifyConnection(false);
      }
    }
  }

  // Whether a connection is being served, so queries can be sent.
  get connected(): boolean {
    return this.session?.state === 'open';
  }

  // Calls listener whenever a connection starts being served, with true, or the last one ends, with
  // false, until the returned function is called.
  onConnection(listener: (connected: boolean) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  private notifyConnection(connected: boolean): void {
    for (const l of [...this.connectionListeners]) {
      try {
        l(connected);
      } catch (err) {
        console.error('connection listener failed', err);
      }
    }
  }

  // Sends a request to method's endpoint and resolves with its response, or rejects with a
  // RequestError. A query needs a connection being served; a command is stored first, and resolves
  // once the instance acknowledged it, on this connection or a later one.
  async request<I extends DescMessage, O extends DescMessage>(
    method: Method<I, O>,
    params: MessageInitShape<I>,
  ): Promise<MessageShape<O>> {
    const request = create(RequestSchema, {
      id: crypto.randomUUID(),
      method: method.name,
      params: anyPack(method.input, create(method.input, params)),
    });
    return responseResult(method, method.command ? await this.sendCommand(request) : await this.sendQuery(request));
  }

  // Calls listener with every event of scope until the returned function is called. Having the
  // instance send them is the job of the endpoint that subscribes, such as SubscribeReview.
  subscribe(scope: MessageInitShape<typeof ScopeSchema>, listener: EventListener): () => void {
    const key = scopeKey(scope);
    if (!key) throw new Error('invalid scope');
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(key);
    };
  }

  private sendQuery(request: Request): Promise<Response> {
    const session = this.session;
    if (!session || session.state !== 'open') return Promise.reject(new NotConnectedError('not connected to shit'));
    return new Promise((resolve, reject) => {
      this.queries.set(request.id, { session, resolve, reject });
      // A send that fails ends the session, which rejects the query.
      session.send(RequestSchema, request).catch(() => {});
    });
  }

  private async sendCommand(request: Request): Promise<Response> {
    const id = await this.deliveries.send(RequestSchema, request);
    // Registered before the instance can answer: sending only starts once send has resolved.
    this.sent.set(id, request);
    this.notifyCommand({ delivery: id, request });
    return new Promise((resolve) => this.commands.set(id, resolve));
  }

  private async acknowledging(id: string, reply: Any | undefined): Promise<void> {
    const request = this.sent.get(id);
    if (!request) return;
    const c = { delivery: id, request, response: replyResponse(reply) };
    await Promise.all(
      [...this.acknowledgingListeners].map((l) => l(c).catch((err: unknown) => console.error('acknowledgement listener failed', err))),
    );
  }

  private replied(id: string, reply: Any | undefined): void {
    const resolve = this.commands.get(id);
    const request = this.sent.get(id);
    if (!resolve && !request) return;
    const response = replyResponse(reply);
    this.commands.delete(id);
    this.sent.delete(id);
    resolve?.(response);
    if (request) this.notifyCommand({ delivery: id, request, response });
  }

  private notifyCommand(c: SentCommand): void {
    for (const l of [...this.commandListeners]) {
      try {
        l(c);
      } catch (err) {
        console.error('command listener failed', err);
      }
    }
  }

  private async handle(m: Any, delivery?: Parameters<Handler>[1]): Promise<void> {
    if (!delivery && anyIs(m, ResponseSchema)) {
      const r = anyUnpack(m, ResponseSchema)!;
      const q = this.queries.get(r.id);
      if (q) {
        this.queries.delete(r.id);
        q.resolve(r);
      }
    } else if (!delivery && anyIs(m, EventSchema)) {
      const e = anyUnpack(m, EventSchema)!;
      const key = scopeKey(e.scope);
      for (const l of key ? [...(this.listeners.get(key) ?? [])] : []) {
        try {
          l(e);
        } catch (err) {
          console.error('event listener failed', err);
        }
      }
    } else if (this.onDelivery) {
      await this.onDelivery(m, delivery);
    }
  }
}
