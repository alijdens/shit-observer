// Who made a version of the doc, in the lists of them.
import { agentLabel } from '../agentName';
import type { DocVersionInfo } from '../api/reviews';
import { useAgentName } from './agentNameContext';

export function VersionBy({ info: { author } }: { info: DocVersionInfo }) {
  const agent = useAgentName();
  if (author?.by === 'owner') {
    return (
      <>
        <span className="version-by">You edited</span>
        {author.device?.description && <span className="version-device">{author.device.description}</span>}
      </>
    );
  }
  // An author only a newer app knows.
  if (author && author.by !== 'agent') return null;
  return <span className="version-by">{agentLabel(agent)}</span>;
}
