import { AppShell } from '../../components/board/app-shell';
import { withOrgTx } from '../../domain/kernel';
import { getOwnerProfileInTx } from '../../domain/orghome';
import { listProjectsInTx } from '../../domain/projects';
import { ownerPrincipal, raiseDomain } from './session';

export const dynamic = 'force-dynamic';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const principal = await ownerPrincipal();
  let name = 'Member';
  let projects: Awaited<ReturnType<typeof listProjectsInTx>> = [];
  let canCreateProjects = principal.role === 'owner';
  try {
    // Profile, project list, and the create flag share one org transaction (D-045).
    const loaded = await withOrgTx(principal, async (tx, ctx) => {
      const profile = await getOwnerProfileInTx(tx, ctx);
      const projectRows = await listProjectsInTx(tx, ctx);
      return { name: profile.name, projects: projectRows, canCreateProjects: ctx.canCreateProjects };
    });
    name = loaded.name;
    projects = loaded.projects;
    canCreateProjects = loaded.canCreateProjects;
  } catch (error) {
    raiseDomain(error);
  }
  const role = principal.role === 'member' ? 'member' : 'owner';
  return <AppShell name={name} siteAdmin={principal.siteAdmin} role={role} canCreateProjects={canCreateProjects}
    projects={projects.filter((project) => project.status === 'active').map((project) => ({ slug: project.slug, name: project.name }))}>
    {children}
  </AppShell>;
}
