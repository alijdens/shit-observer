import type { DescMessage, DescMethod } from '@bufbuild/protobuf';
import { BytesValueSchema, MethodOptions_IdempotencyLevel, StringValueSchema } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';

import { AppService, GuestService } from '../protogen/shit/app/v1/api_pb';
import { command, mismatches, query, type Method } from './client';

// Every method the browser calls is defined in a module of web/src/api.
const modules = import.meta.glob<Record<string, unknown>>(['./*.ts', '!./*.test.ts'], { eager: true });

function isMethod(v: unknown): v is Method<DescMessage, DescMessage> {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Partial<Method<DescMessage, DescMessage>>;
  return typeof m.name === 'string' && typeof m.command === 'boolean' && m.input?.kind === 'message' && m.output?.kind === 'message';
}

// The comparison with the last release reads the methods the protos declare,
// so the browser calls exactly those.
it('the browser defines the methods the protos declare', () => {
  const methods = new Set(Object.values(modules).flatMap((m) => Object.values(m).filter(isMethod)));
  expect(methods.size).toBeGreaterThan(0);
  expect(mismatches([...AppService.methods, ...GuestService.methods], [...methods])).toEqual([]);
});

describe('mismatches', () => {
  const { NO_SIDE_EFFECTS, IDEMPOTENCY_UNKNOWN, IDEMPOTENT } = MethodOptions_IdempotencyLevel;
  type RPC = Pick<DescMethod, 'name' | 'input' | 'output' | 'idempotency' | 'methodKind'>;
  const rpc = (name: string, input: DescMessage, output: DescMessage, idempotency: MethodOptions_IdempotencyLevel): RPC => ({
    name,
    input,
    output,
    idempotency,
    methodKind: 'unary',
  });
  const echoRPC = rpc('Echo', StringValueSchema, StringValueSchema, NO_SIDE_EFFECTS);
  const addRPC = rpc('Add', StringValueSchema, BytesValueSchema, IDEMPOTENCY_UNKNOWN);
  const echo = query('Echo', StringValueSchema, StringValueSchema);
  const add = command('Add', StringValueSchema, BytesValueSchema);

  it.each<[string, RPC[], Method<DescMessage, DescMessage>[], string[]]>([
    ['the same methods', [echoRPC, addRPC], [echo, add], []],
    ['the same method twice', [echoRPC, addRPC], [echo, add, echo], []],
    ['a method defined but not declared', [echoRPC, addRPC], [echo, add, query('Nope', StringValueSchema, StringValueSchema)], [
      'Nope is defined but not declared',
    ]],
    ['a method declared but not defined', [echoRPC, addRPC], [echo], ['Add is declared but not defined']],
    ['another request type', [rpc('Echo', BytesValueSchema, StringValueSchema, NO_SIDE_EFFECTS), addRPC], [echo, add], [
      'Echo takes google.protobuf.StringValue, but is declared taking google.protobuf.BytesValue',
    ]],
    ['another response type', [echoRPC, rpc('Add', StringValueSchema, StringValueSchema, IDEMPOTENCY_UNKNOWN)], [echo, add], [
      'Add answers google.protobuf.BytesValue, but is declared answering google.protobuf.StringValue',
    ]],
    ['a query declared as a command', [rpc('Echo', StringValueSchema, StringValueSchema, IDEMPOTENCY_UNKNOWN), addRPC], [echo, add], [
      'Echo is defined as a query, but declared as a command',
    ]],
    ['a command declared as a query', [echoRPC, rpc('Add', StringValueSchema, BytesValueSchema, NO_SIDE_EFFECTS)], [echo, add], [
      'Add is defined as a command, but declared as a query',
    ]],
    ['an idempotency level that is no kind', [echoRPC, rpc('Add', StringValueSchema, BytesValueSchema, IDEMPOTENT)], [echo, add], [
      'Add is declared IDEMPOTENT, which is neither a query nor a command',
    ]],
    ['a method declared twice', [echoRPC, addRPC, echoRPC], [echo, add], ['Echo is declared twice']],
    ['a method defined twice', [echoRPC, addRPC], [echo, add, command('Echo', StringValueSchema, StringValueSchema)], [
      'Echo is defined twice',
      'Echo is defined as a command, but declared as a query',
    ]],
    ['a streaming declaration', [{ ...echoRPC, methodKind: 'server_streaming' }, addRPC], [echo, add], [
      "Echo is declared streaming, which the envelope doesn't carry",
    ]],
  ])('%s', (_, rpcs, methods, want) => {
    expect(mismatches(rpcs, methods)).toEqual(want);
  });
});
