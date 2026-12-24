// Doc edits: the owner's edit of the shared doc and telling the agent about the
// edits, commands that travel as deliveries and take effect once. Only a shit whose snapshot says
// takesEdits takes them; an older one rejects them as an unknown method (lacksMethod). The Go side is
// internal/reviews.
import { AppService } from '../protogen/shit/app/v1/api_pb';
import type { EditDocResponse } from '../protogen/shit/app/v1/edit_pb';
import { declared, type Client } from './client';

export const EditDoc = declared(AppService.method.editDoc);
export const TellAgent = declared(AppService.method.tellAgent);

// A passage's range of a version's markdown source, in UTF-16 code units, as JavaScript strings count.
export interface SourceRange {
  start: number;
  end: number;
}

export interface Edit {
  // The version the owner edited.
  baseVersion: bigint;
  // The edited passage in the base version; an empty range adds text at its start.
  range: SourceRange;
  // The range's text in the base version.
  oldText: string;
  newText: string;
  // A conflict thread the edit settles, resolved with it.
  resolves?: bigint;
}

export type EditOutcome =
  // Merged and written as the owner's version.
  | { kind: 'saved'; version: bigint }
  // It conflicted, and went to the agent as this conflict thread.
  | { kind: 'sentToAgent'; thread: bigint }
  // It conflicted, and nothing was written: the passage is at range in version, whose text GetDocVersion
  // reads.
  | { kind: 'conflict'; version: bigint; range: SourceRange }
  // An outcome this app doesn't know, which a newer shit of its line may answer with.
  | { kind: 'newer' };

function range(m: { start: bigint; end: bigint } | undefined): SourceRange {
  return { start: Number(m?.start ?? 0n), end: Number(m?.end ?? 0n) };
}

export function editOutcome({ outcome }: EditDocResponse): EditOutcome {
  switch (outcome.case) {
    case 'saved':
      return { kind: 'saved', version: outcome.value.version };
    case 'sentToAgent':
      return { kind: 'sentToAgent', thread: outcome.value.thread };
    case 'conflict':
      return { kind: 'conflict', version: outcome.value.version, range: range(outcome.value.range) };
    default:
      return { kind: 'newer' };
  }
}

// Saves the owner's edit, which the instance merges into the latest version. Resolves once the instance
// handled it, with the outcome and the review's revision; rejects with a RequestError for a refusal other
// than a conflict, as the thread commands do.
export async function editDoc(client: Client, review: string, edit: Edit): Promise<{ outcome: EditOutcome; revision: bigint }> {
  const res = await client.request(EditDoc, {
    review,
    baseVersion: edit.baseVersion,
    range: { start: BigInt(edit.range.start), end: BigInt(edit.range.end) },
    oldText: edit.oldText,
    newText: edit.newText,
    resolves: edit.resolves,
  });
  return { outcome: editOutcome(res), revision: res.revision };
}

// Wakes the agent about the owner's edits it hasn't picked up. Resolves with how many it told it about, 0
// when there were none, and the review's revision.
export async function tellAgent(client: Client, review: string): Promise<{ edits: number; revision: bigint }> {
  const { edits, revision } = await client.request(TellAgent, { review });
  return { edits, revision };
}
