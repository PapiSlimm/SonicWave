/** Current owner-or-accepted-collaborator check, shared by the HTTP routes and the render worker. */
import { makeProjectAuthz, type Db } from "./pg.ts";

export async function canUseProject(db: Db, projectId: string, uid: string): Promise<boolean> {
  const authz = makeProjectAuthz(db);
  const owner = await authz.getProjectOwner(projectId);
  if (!owner) return false;
  return owner === uid || (await authz.isCollaborator(projectId, uid));
}
