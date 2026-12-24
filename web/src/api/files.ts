// The files a review's links name, which the instance resolves and decides on.
import { timestampDate } from '@bufbuild/protobuf/wkt';

import { AccessRequest_Reason, type AccessRequest as AccessRequestMessage } from '../protogen/shit/app/v1/access_pb';
import { AppService } from '../protogen/shit/app/v1/api_pb';
import { OpenFileRefusal_Reason, type MarkdownFile, type OpenFileResponse, type TextFile } from '../protogen/shit/app/v1/open_file_pb';
import { declared, NewerAnswerError, type Client } from './client';
import { versionInfo, type DocVersionInfo } from './reviews';
import { passagePlacement, threadPlacement, type PassagePlacement, type ThreadPlacement } from './threads';

export { AccessRequest_Reason, OpenFileRefusal_Reason };

// A file that waits for the owner's approval, which only the owner gives where the agent runs.
// The review's events say how it's answered.
export interface AccessRequest {
  id: string;
  // The short number the owner and the agent name it by.
  number: number;
  path: string;
  // Why it asks, which the page words: with the files.ask pattern it matched, or the file's extension.
  reason: AccessRequest_Reason;
  pattern: string;
  extension: string;
  // Where the owner answers it, on the machine the instance runs on; the page links to it as it is.
  approvalUrl: string;
  expiresAt: Date;
}

export function accessRequest(m: AccessRequestMessage): AccessRequest {
  const { id, number, path, reason, pattern, extension, approvalUrl, expiresAt } = m;
  return { id, number, path, reason, pattern, extension, approvalUrl, expiresAt: expiresAt ? timestampDate(expiresAt) : new Date(0) };
}

export const OpenFile = declared(AppService.method.openFile);

// A markdown or text file joined the review as it opened: its content
// is its latest version, version, and placements and passages are its threads' and its passages' in it. Unset
// from a shit older than files of a review.
export interface Joined {
  version: DocVersionInfo;
  placements: ThreadPlacement[];
  // Empty from a shit older than passages.
  passages: PassagePlacement[];
}

// Every path is the file as the owner sees it: from the project's root inside it, ~/… or absolute outside.
export type FileOutcome =
  | {
      kind: 'markdown';
      path: string;
      // Decoded as UTF-8, with invalid bytes replaced.
      content: string;
      sharedDoc: boolean;
      // The link's fragment, decoded and without its #, or ''.
      fragment: string;
      // The line the link names, from 1, or 0.
      line: number;
      joined?: Joined;
    }
  | { kind: 'text'; path: string; content: string; line: number; joined?: Joined }
  | { kind: 'image'; path: string; mediaType: string; content: Uint8Array }
  | { kind: 'refused'; reason: OpenFileRefusal_Reason; message: string; path: string }
  // The file waits for the owner's approval, whether or not it exists.
  | { kind: 'waiting'; request: AccessRequest }
  // An outcome this app doesn't know, which a newer shit of its line may answer with.
  | { kind: 'newer' };

const utf8 = new TextDecoder();

function joined({ version, placements, passages }: MarkdownFile | TextFile): { joined?: Joined } {
  return version
    ? { joined: { version: versionInfo(version), placements: placements.map(threadPlacement), passages: passages.map(passagePlacement) } }
    : {};
}

export function fileOutcome({ outcome }: OpenFileResponse): FileOutcome {
  switch (outcome.case) {
    case 'markdown': {
      const { path, content, sharedDoc, fragment, line } = outcome.value;
      return { kind: 'markdown', path, content: utf8.decode(content), sharedDoc, fragment, line, ...joined(outcome.value) };
    }
    case 'text': {
      const { path, content, line } = outcome.value;
      return { kind: 'text', path, content, line, ...joined(outcome.value) };
    }
    case 'image':
      return { kind: 'image', path: outcome.value.path, mediaType: outcome.value.mediaType, content: outcome.value.content };
    case 'refusal':
      return { kind: 'refused', reason: outcome.value.reason, message: outcome.value.message, path: outcome.value.path };
    case 'waiting':
      return { kind: 'waiting', request: accessRequest(outcome.value) };
    default:
      return { kind: 'newer' };
  }
}

// Opens the file link names, as written in the file from (a path an earlier answer gave; '' for the shared
// doc), as the instance's file rules allow. A file that asks makes an access request unless noRequest,
// which refuses it as NEEDS_APPROVAL instead. Rejects with a RequestError (NOT_FOUND for an unknown review,
// UNKNOWN_METHOD from a shit older than OpenFile: lacksMethod) or NotConnectedError, as any query.
export async function openFile(client: Client, review: string, from: string, link: string, noRequest = false): Promise<FileOutcome> {
  try {
    return fileOutcome(await client.request(OpenFile, { review, from, link, noRequest }));
  } catch (err) {
    if (err instanceof NewerAnswerError) return { kind: 'newer' };
    throw err;
  }
}
