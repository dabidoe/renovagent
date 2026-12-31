import { z } from 'zod';
import { DomainError, id } from '@renovagent/contracts';
import type { Aggregate, MongoWorkspaceRepository } from './repository.js';

export const organizationSchema = z
  .object({
    projectId: id,
    folder: z.string().trim().min(1).max(80).nullable().optional(),
    archived: z.boolean().optional(),
    privateName: z.string().trim().min(1).max(300).nullable().optional(),
  })
  .strict()
  .refine(
    (x) => x.folder !== undefined || x.archived !== undefined || x.privateName !== undefined,
    'Choose a name, folder or archive state',
  );

export function projectOrganization(doc: Aggregate, projectId: string) {
  return (
    doc.projectOrganization?.find((x) => x.projectId === projectId) ?? {
      projectId,
      folder: null,
      archived: false,
      privateName: null,
    }
  );
}

export async function organizeProject(repo: MongoWorkspaceRepository, raw: unknown) {
  const input = organizationSchema.parse(raw);
  return repo.update((doc) => {
    if (!Object.hasOwn(doc.workspace.projects, input.projectId))
      throw new DomainError('NOT_FOUND', 'Unknown project in this workspace');
    const prior = projectOrganization(doc, input.projectId);
    const next = {
      ...prior,
      ...(input.folder !== undefined ? { folder: input.folder } : {}),
      ...(input.archived !== undefined ? { archived: input.archived } : {}),
      ...(input.privateName !== undefined ? { privateName: input.privateName } : {}),
    };
    // CAS updates preserve concurrent note/design edits. No project content changes.
    doc.projectOrganization = [
      ...(doc.projectOrganization ?? []).filter((x) => x.projectId !== input.projectId),
      next,
    ];
    return { ...next, name: next.privateName ?? doc.workspace.projects[input.projectId]!.name };
  });
}
