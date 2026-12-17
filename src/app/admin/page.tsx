import Link from 'next/link';
import { requireAdmin } from '../../auth/web';
import { relativeTime } from '../../components/board/time';
import { listOrganizationsForAdmin } from '../../domain/organizations';
import { NewOrganizationForm } from './new-form';
import { StatusPill } from './status-pill';

function CreatedAt({ date }: { date: Date }) {
  const iso = date.toISOString();
  const full = new Intl.DateTimeFormat('en', { dateStyle: 'full', timeStyle: 'short', timeZone: 'UTC' }).format(date);
  return <time dateTime={iso} title={full} className="self-center justify-self-end whitespace-nowrap text-xs text-stone-500">{relativeTime(iso)}</time>;
}

export default async function Admin() {
  const principal = await requireAdmin();
  const orgs = await listOrganizationsForAdmin(principal);
  return <div className="min-w-0 space-y-3">
    <h1 id="organizations-heading" className="text-2xl font-semibold text-stone-950">Organizations</h1>
    <details className="min-w-0 rounded-lg border border-stone-200 bg-white">
      <summary className="cursor-pointer rounded-lg px-3 py-2 text-sm font-semibold text-stone-950">New organization</summary>
      <NewOrganizationForm />
    </details>
    {orgs.length === 0 ? <p>No organizations yet.</p> : <ul aria-labelledby="organizations-heading" className="min-w-0 divide-y divide-stone-200 overflow-hidden rounded-lg border border-stone-200 bg-white">
      {orgs.map((org) => <li key={org.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-2 md:grid-cols-[minmax(0,3fr)_5.5rem_minmax(0,2fr)_minmax(0,2fr)_6rem]">
        <Link href={`/admin/organizations/${org.id}`} className="wrap-anywhere font-medium text-stone-950 underline">{org.name}</Link>
        <div className="justify-self-end md:justify-self-start"><StatusPill status={org.status} /></div>
        <p title={org.ownerEmail ?? undefined} className="col-span-2 wrap-anywhere text-sm text-stone-700 md:col-span-1 md:truncate">{org.ownerEmail ?? 'No owner'}</p>
        <p className="min-w-0 text-sm text-stone-700 md:truncate">{org.slug
          ? <Link href={`/${org.slug}`} title={`/${org.slug}`} className="wrap-anywhere underline">/{org.slug}</Link>
          : 'Not set'}</p>
        <CreatedAt date={org.createdAt} />
      </li>)}
    </ul>}
  </div>;
}
