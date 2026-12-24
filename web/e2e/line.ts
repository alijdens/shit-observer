import { ProtocolVersion } from '../src/protogen/shit/channel/v1/version_pb';

// The path of the app the daemon serves: its line's, the protocol number it speaks.
export const LINE = `/v/${ProtocolVersion.CURRENT}`;
