import type { PrismaClient } from "@foryour-fans/database";

/**
 * Where a creator's new gated posts go, from their persisted migration
 * state (step 04c), never from a flag alone:
 *
 * - `spaces`: cut over (SPACES_PRIMARY), or retired after the rollback window;
 * - `private`: a migration is copying, verified, blocked, fenced or rolling
 *   back. New content stays in Postgres, where the journal sees it and the
 *   next copy pass picks it up;
 * - `default`: no migration. A cohort creator on a supported host writes
 *   into spaces as in step 03.
 *
 * The cohort and host checks still apply on top (server.ts).
 */
export type SpacesRouting = "spaces" | "private" | "default";

export async function spacesRoutingFor(prisma: PrismaClient, creatorId: string): Promise<SpacesRouting> {
  const migration = await prisma.spacesCreatorMigration.findUnique({
    where: { creatorId },
    select: { state: true },
  });
  if (!migration) return "default";
  // RETIRED is a finished migration (step 06f): the creator stays on Spaces.
  return migration.state === "SPACES_PRIMARY" || migration.state === "RETIRED" ? "spaces" : "private";
}

/**
 * True for the error the database raises when a write hits a creator whose
 * content is fenced for cutover or rollback (the journal trigger). Callers
 * answer "temporarily unavailable, try again" rather than 500.
 */
export function isSpacesMigrationFenceError(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth++) {
    const message = (e as { message?: unknown }).message;
    if (typeof message === "string" && message.includes("spaces-migration-fence")) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
