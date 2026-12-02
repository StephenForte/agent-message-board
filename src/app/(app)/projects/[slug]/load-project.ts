import { cache } from 'react';
import { notFound, redirect } from 'next/navigation';
import { requireHuman } from '../../../../auth/web';
import { DomainError, type HumanPrincipal } from '../../../../domain/kernel';
import { requestHumanLanding } from '../../session';
import { getProjectBySlug } from '../../../../domain/projects';

export const requestProjectBySlug = cache(getProjectBySlug);

export const loadHumanProject = cache(async function loadHumanProject(slug: string): Promise<{
  principal: HumanPrincipal;
  project: Awaited<ReturnType<typeof getProjectBySlug>>;
}> {
  const principal = await requireHuman();
  const landing = await requestHumanLanding(principal);
  if (landing !== '/') redirect(landing);
  try {
    const project = await requestProjectBySlug(principal, slug);
    return { principal, project };
  } catch (error) {
    if (error instanceof DomainError && error.code === 'forbidden_or_not_found') notFound();
    if (error instanceof DomainError && error.code === 'org_suspended') redirect('/suspended');
    throw error;
  }
});
