import { notFound } from 'next/navigation';
import { requireAdmin } from '../../auth/web';
import { AdminShell } from '../../components/board/admin-shell';
import { DomainError } from '../../domain/kernel';
import { getSiteAdminProfile } from '../../domain/organizations';

export const dynamic = 'force-dynamic';

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const principal = await requireAdmin();
  const { name } = await getSiteAdminProfile(principal).catch((error: unknown) => {
    if (error instanceof DomainError && error.code === 'forbidden_or_not_found') notFound();
    throw error;
  });
  return <AdminShell name={name}>{children}</AdminShell>;
}
