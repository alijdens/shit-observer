// The page's own words for the refusals the instance sends as a reason.
import { AccessRequest_Reason } from './protogen/shit/app/v1/access_pb';
import { ErrorCode } from './protogen/shit/app/v1/envelope_pb';
import { LinkedDocRefusal_Reason } from './protogen/shit/app/v1/linked_doc_pb';
import { OpenFileRefusal_Reason } from './protogen/shit/app/v1/open_file_pb';
import { PairingRefused_Reason } from './protogen/shit/channel/v1/channel_pb';

// Why the instance ended a pairing request.
export function pairingRefusal(reason: PairingRefused_Reason): string {
  switch (reason) {
    case PairingRefused_Reason.EXPIRED:
      return 'It expired.';
    case PairingRefused_Reason.USED:
      return 'It was already used to pair a browser.';
    case PairingRefused_Reason.BUSY:
      return 'Too many browsers are asking to pair with it.';
    case PairingRefused_Reason.CODE_TAKEN:
      return 'Another browser showed the same code with it.';
    default:
      return 'shit ended the request.';
  }
}

const LINKED_DOC_REFUSALS: Record<LinkedDocRefusal_Reason, string | undefined> = {
  [LinkedDocRefusal_Reason.UNSPECIFIED]: undefined,
  [LinkedDocRefusal_Reason.MISSING]: "it doesn't exist",
  [LinkedDocRefusal_Reason.OUTSIDE_ROOT]: "it's outside the agent's working directory",
  [LinkedDocRefusal_Reason.NOT_MARKDOWN]: "it isn't a markdown file",
  [LinkedDocRefusal_Reason.NOT_REGULAR]: "it isn't a regular file",
  [LinkedDocRefusal_Reason.TOO_LARGE]: "it's larger than shit serves",
  [LinkedDocRefusal_Reason.UNREADABLE]: "it can't be read",
  [LinkedDocRefusal_Reason.NEEDS_APPROVAL]: 'it needs your approval; reload the page to ask for it',
};

// Why shit won't open a linked doc: the instance's own words for a reason the page doesn't know.
export function linkedDocRefusal(r: { reason: LinkedDocRefusal_Reason; message: string }): string {
  return LINKED_DOC_REFUSALS[r.reason] ?? r.message;
}

const FILE_REFUSALS: Record<OpenFileRefusal_Reason, string | undefined> = {
  [OpenFileRefusal_Reason.UNSPECIFIED]: undefined,
  [OpenFileRefusal_Reason.MISSING]: "it doesn't exist",
  [OpenFileRefusal_Reason.FOLDER]: "it's a folder",
  [OpenFileRefusal_Reason.TOO_LARGE]: "it's larger than shit opens",
  [OpenFileRefusal_Reason.BINARY]: "it's neither text nor an image",
  [OpenFileRefusal_Reason.UNREADABLE]: "it can't be read right now",
  [OpenFileRefusal_Reason.NEEDS_APPROVAL]: 'it needs your approval where the agent runs',
  [OpenFileRefusal_Reason.TOO_MANY_REQUESTS]: 'this browser already has 3 files waiting for your approval where the agent runs',
};

// Why shit won't open a file a link names: the instance's own words for a reason the page doesn't know.
export function fileRefusal(r: { reason: OpenFileRefusal_Reason; message: string }): string {
  return FILE_REFUSALS[r.reason] ?? r.message;
}

// Why a file waits for the owner's approval, as a sentence: the reason with the files.ask pattern it
// matched or its extension, as the instance sends them.
export function accessReason(r: { reason: AccessRequest_Reason; pattern: string; extension: string }): string {
  switch (r.reason) {
    case AccessRequest_Reason.MATCHES_ASK:
      return `Its name or a folder it's in matches “${r.pattern}”, which your settings ask about.`;
    case AccessRequest_Reason.OUTSIDE:
      return "It's outside the project.";
    case AccessRequest_Reason.NOT_IN_OPEN:
      return r.extension ? `Your settings ask before opening ${r.extension} files.` : 'Your settings ask before opening files without an extension.';
    default:
      return 'Your settings ask before opening it.';
  }
}

// Why the instance refused a comment or a report, as a sentence. The instance words its refusals for the
// owner, but not an ended review's or a missing thread's or review's, which the page words itself.
// gone: what a NOT_FOUND says no longer exists.
export function commandRefusal(r: { code: ErrorCode; message: string }, ended: boolean, gone: string): string {
  if (r.code === ErrorCode.FAILED_PRECONDITION && ended) return 'the review ended before shit got it.';
  if (r.code === ErrorCode.NOT_FOUND) return `${gone} no longer exists.`;
  const message = r.message.trim();
  if (!message) return 'shit refused it.';
  return /[.!?]$/.test(message) ? message : `${message}.`;
}
