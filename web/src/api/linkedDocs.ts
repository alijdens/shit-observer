// The markdown docs a review's shared doc links to, read-only.
import { AppService } from '../protogen/shit/app/v1/api_pb';
import { LinkedDocRefusal_Reason, type OpenLinkedDocResponse } from '../protogen/shit/app/v1/linked_doc_pb';
import { declared, NewerAnswerError, type Client } from './client';

export { LinkedDocRefusal_Reason };

export const OpenLinkedDoc = declared(AppService.method.openLinkedDoc);

export type LinkedDocOutcome =
  | {
      kind: 'doc';
      // The file's real path, relative to the review's root.
      path: string;
      // Decoded as UTF-8, with invalid bytes replaced.
      content: string;
      // Whether the link led back to the review's shared doc.
      sharedDoc: boolean;
    }
  | { kind: 'refused'; reason: LinkedDocRefusal_Reason; message: string }
  // An outcome this app doesn't know, which a newer shit of its line may answer with.
  | { kind: 'newer' };

const utf8 = new TextDecoder();

export function linkedDocOutcome({ outcome }: OpenLinkedDocResponse): LinkedDocOutcome {
  switch (outcome.case) {
    case 'doc':
      return { kind: 'doc', path: outcome.value.path, content: utf8.decode(outcome.value.content), sharedDoc: outcome.value.sharedDoc };
    case 'refusal':
      return { kind: 'refused', reason: outcome.value.reason, message: outcome.value.message };
    default:
      return { kind: 'newer' };
  }
}

// Opens the file at path, relative to the shared doc's directory, as the instance's file rules allow.
// Rejects with a RequestError (NOT_FOUND for an unknown review) or NotConnectedError, as any query.
export async function openLinkedDoc(client: Client, review: string, path: string): Promise<LinkedDocOutcome> {
  try {
    return linkedDocOutcome(await client.request(OpenLinkedDoc, { review, path }));
  } catch (err) {
    if (err instanceof NewerAnswerError) return { kind: 'newer' };
    throw err;
  }
}
