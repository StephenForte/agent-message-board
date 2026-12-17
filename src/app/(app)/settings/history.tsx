import { TimeStamp } from '../../../components/board/time';
import { Markdown } from '../../../components/markdown/Markdown';

export type RevisionView = {
  version: number;
  title: string;
  body: string;
  authorDisplayName: string;
  createdAt: string;
  clearedAt: string | null;
};

export function RevisionHistory({ revisions }: { revisions: RevisionView[] }) {
  return <section aria-labelledby="revision-history" className="min-w-0 space-y-2 rounded-lg border border-stone-200 bg-white p-4">
    <h2 id="revision-history" className="text-lg font-semibold text-stone-950">Revision history</h2>
    {revisions.length === 0 ? <p>No revisions yet.</p> : <ol className="divide-y divide-stone-200">{revisions.map((revision) => <li key={revision.version} className="min-w-0 space-y-1 wrap-anywhere py-2">
      <p className="wrap-anywhere text-sm text-stone-700">Version {revision.version} · {revision.clearedAt ? 'Cleared' : 'Published'} · Human, {revision.authorDisplayName} · <TimeStamp iso={revision.createdAt} /></p>
      <h3 className="wrap-anywhere font-medium text-stone-950">{revision.title}</h3>
      {revision.body ? <Markdown>{revision.body}</Markdown> : <p>No body.</p>}
    </li>)}</ol>}
  </section>;
}
