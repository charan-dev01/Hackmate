import { and, desc, eq, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { sendEmailWithResult, emailTemplates } from "@/lib/email";
import { getTeamMatchesForUser } from "@/lib/queries/teams";
import { cosineSimilarity, hasUsableStoredEmbedding } from "./semantic";
import { createHash } from "node:crypto";

const DIGEST_THRESHOLD = 5;
const DIGEST_INTERVAL_MS = 72 * 60 * 60 * 1000;
const DIGEST_CLAIM_TIMEOUT_MS = 15 * 60 * 1000;
const MONTHLY_EMAIL_QUOTA = Number(process.env.MATCH_EMAIL_MONTHLY_QUOTA ?? 3000);
const INVITE_EXPIRY_MS = Number(process.env.INVITE_EXPIRY_DAYS ?? 7) * 24 * 60 * 60 * 1000;
const MATCH_WRITE_BATCH_SIZE = 250;
let proactiveRunPromise: Promise<{ created: number; digestsSent: number }> | null = null;

type MatchReplacement = {
  existingId?: string;
  teamId: string;
  roleId: string;
  score: number;
  reasons: string[];
};

type ExistingMatchReplacement = MatchReplacement & { existingId: string };

type StagedMatches = Map<string, MatchReplacement[]>;

type InsertedMatch = { userId: string };

type MatchPersistenceWriter = {
  updateExisting: (matches: ExistingMatchReplacement[]) => Promise<void>;
  insertNew: (matches: Array<MatchReplacement & { userId: string }>) => Promise<InsertedMatch[]>;
  insertNotifications: (matches: InsertedMatch[]) => Promise<void>;
};

function chunkItems<T>(items: T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError("Batch size must be a positive integer");
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

export async function persistMatchBatches(
  staged: StagedMatches,
  writer: MatchPersistenceWriter,
  batchSize = MATCH_WRITE_BATCH_SIZE,
): Promise<number> {
  let created = 0;
  for (const [userId, replacements] of staged) {
    const existing = replacements.filter(
      (replacement): replacement is ExistingMatchReplacement => Boolean(replacement.existingId),
    );
    for (const batch of chunkItems(existing, batchSize)) {
      await writer.updateExisting(batch);
    }

    const newMatches = replacements
      .filter((replacement) => !replacement.existingId)
      .map((replacement) => ({ ...replacement, userId }));
    for (const batch of chunkItems(newMatches, batchSize)) {
      const inserted = await writer.insertNew(batch);
      if (inserted.length === 0) continue;
      await writer.insertNotifications(inserted);
      created += inserted.length;
    }
  }
  return created;
}

export function matchingIdentityKey(userId: string, teamId: string, roleId: string): string {
  return `${userId}:${teamId}:${roleId}`;
}

export function getStaleMatchIds(
  activeMatches: Array<{ id: string; userId: string; teamId: string; roleId: string }>,
  staged: StagedMatches,
): string[] {
  const currentByUser = new Map(
    [...staged].map(([userId, matches]) => [
      userId,
      new Set(matches.map((match) => matchingIdentityKey(userId, match.teamId, match.roleId))),
    ]),
  );
  return activeMatches
    .filter((match) => !currentByUser.get(match.userId)?.has(
      matchingIdentityKey(match.userId, match.teamId, match.roleId),
    ))
    .map((match) => match.id);
}

export function calculateMatchScore(
  candidateScore: number | null | undefined,
  candidateReasons: string[] | null | undefined,
  semantic: number | null,
): { score: number; reasons: string[] } {
  return semantic === null
    ? { score: candidateScore ?? 0, reasons: candidateReasons ?? [] }
    : {
        score: Math.round((candidateScore ?? 0) * 0.7 + ((semantic + 1) / 2) * 30),
        reasons: [...(candidateReasons ?? []), "Semantic profile and role relevance"],
      };
}

export function isConfirmedDigestMatchEligible(input: {
  active: boolean;
  teamStatus: "recruiting" | "full" | "disbanded";
  roleExists: boolean;
  roleExpiresAt: Date | null;
  hackathonEndsAt: Date | null;
  digestSentAt?: Date | null;
  digestClaimedAt?: Date | null;
  claimCutoff?: Date;
  now: Date;
}): boolean {
  return input.active &&
    input.teamStatus === "recruiting" &&
    input.roleExists &&
    (!input.roleExpiresAt || input.roleExpiresAt > input.now) &&
    (!input.hackathonEndsAt || input.hackathonEndsAt > input.now) &&
    (!input.digestSentAt) &&
    (!!input.claimCutoff
      ? (!input.digestClaimedAt || input.digestClaimedAt < input.claimCutoff)
      : true);
}

export function isConfirmedDigestInviteEligible(input: {
  status: "pending" | "accepted" | "declined" | "revoked" | "expired";
  teamStatus: "recruiting" | "full" | "disbanded" | null;
  expiresAt: Date | null;
  hackathonEndsAt: Date | null;
  digestSentAt: Date | null;
  digestClaimedAt: Date | null;
  claimCutoff: Date;
  now: Date;
}): boolean {
  return input.status === "pending" &&
    input.teamStatus === "recruiting" &&
    (!input.expiresAt || input.expiresAt > input.now) &&
    (!input.hackathonEndsAt || input.hackathonEndsAt > input.now) &&
    !input.digestSentAt &&
    (!input.digestClaimedAt || input.digestClaimedAt < input.claimCutoff);
}

export function onlyValidatedReservedInviteIds(
  validatedIds: string[],
  reservedIds: string[],
): string[] {
  const validated = new Set(validatedIds);
  return reservedIds.filter((id) => validated.has(id));
}

export async function cleanupStaleInvitations() {
  const now = new Date();
  const pending = await db
    .select({
      id: schema.invites.id,
      createdAt: schema.invites.createdAt,
      expiresAt: schema.invites.expiresAt,
      teamStatus: schema.teams.status,
      targetSize: schema.teams.targetSize,
      hackathonStatus: schema.hackathons.status,
      hackathonEndsAt: schema.hackathons.endsAt,
      memberCount: sql<number>`count(${schema.teamMembers.userId})`,
      recipientMemberCount: sql<number>`count(case when ${schema.teamMembers.userId} = ${schema.invites.userId} then 1 end)`,
    })
    .from(schema.invites)
    .leftJoin(schema.teams, eq(schema.invites.teamId, schema.teams.id))
    .leftJoin(schema.hackathons, eq(schema.teams.hackathonId, schema.hackathons.id))
    .leftJoin(schema.teamMembers, eq(schema.teamMembers.teamId, schema.invites.teamId))
    .where(eq(schema.invites.status, "pending"))
    .groupBy(
      schema.invites.id,
      schema.invites.createdAt,
      schema.invites.expiresAt,
      schema.teams.status,
      schema.teams.targetSize,
      schema.hackathons.status,
      schema.hackathons.endsAt,
    );

  let expired = 0;
  for (const invite of pending) {
    const deadline = invite.expiresAt ?? new Date(invite.createdAt.getTime() + INVITE_EXPIRY_MS);
    const invalid =
      deadline <= now ||
      invite.teamStatus !== "recruiting" ||
      invite.memberCount >= (invite.targetSize ?? 0) ||
      invite.hackathonStatus === "completed" ||
      (!!invite.hackathonEndsAt && invite.hackathonEndsAt <= now);
    if (!invalid && invite.recipientMemberCount <= 0) continue;

    await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: schema.invites.id })
        .from(schema.invites)
        .where(and(eq(schema.invites.id, invite.id), eq(schema.invites.status, "pending")))
        .for("update");
      if (!locked) return;
      await tx.update(schema.invites).set({
        status: invite.teamStatus === "recruiting" && deadline <= now ? "expired" : "revoked",
        expiresAt: invite.expiresAt ?? deadline,
      }).where(eq(schema.invites.id, invite.id));
      await tx.update(schema.notifications)
        .set({ read: true })
        .where(eq(schema.notifications.inviteId, invite.id));
      expired += 1;
    });
  }
  return expired;
}

export async function getActiveMatches(userId: string, excludedTeamIds: string[] = []) {
  const now = new Date();
  return db
    .select({
      id: schema.userMatches.id,
      teamId: schema.userMatches.teamId,
      teamName: schema.teams.name,
      hackathonId: schema.hackathons.id,
      hackathonName: schema.hackathons.name,
      roleId: schema.userMatches.roleId,
      roleName: schema.roleTaxonomy.name,
      score: schema.userMatches.score,
      reasons: schema.userMatches.reasons,
      createdAt: schema.userMatches.createdAt,
    })
    .from(schema.userMatches)
    .innerJoin(schema.teams, eq(schema.userMatches.teamId, schema.teams.id))
    .leftJoin(schema.hackathons, eq(schema.teams.hackathonId, schema.hackathons.id))
    .innerJoin(schema.roleTaxonomy, eq(schema.userMatches.roleId, schema.roleTaxonomy.id))
    .innerJoin(schema.teamRolesNeeded, and(
      eq(schema.teamRolesNeeded.teamId, schema.userMatches.teamId),
      eq(schema.teamRolesNeeded.roleId, schema.userMatches.roleId),
    ))
    .where(and(
      eq(schema.userMatches.userId, userId),
      eq(schema.userMatches.active, true),
      eq(schema.teams.status, "recruiting"),
      sql`(${schema.teamRolesNeeded.expiresAt} is null or ${schema.teamRolesNeeded.expiresAt} > ${now})`,
      sql`(${schema.hackathons.endsAt} is null or ${schema.hackathons.endsAt} > ${now})`,
      excludedTeamIds.length > 0 ? notInArray(schema.userMatches.teamId, excludedTeamIds) : undefined,
    ))
    .orderBy(desc(schema.userMatches.score), desc(schema.userMatches.createdAt));
}

async function claimQuota(month: string): Promise<boolean> {
  await db.insert(schema.emailQuota).values({ month }).onConflictDoNothing();
  const rows = await db
    .update(schema.emailQuota)
    .set({ successfulSends: sql`${schema.emailQuota.successfulSends} + 1`, updatedAt: new Date() })
    .where(and(eq(schema.emailQuota.month, month), lt(schema.emailQuota.successfulSends, MONTHLY_EMAIL_QUOTA)))
    .returning({ month: schema.emailQuota.month });
  return rows.length > 0;
}

async function releaseQuota(month: string) {
  await db
    .update(schema.emailQuota)
    .set({ successfulSends: sql`greatest(${schema.emailQuota.successfulSends} - 1, 0)`, updatedAt: new Date() })
    .where(eq(schema.emailQuota.month, month));
}

async function processDigests() {
  const now = new Date();
  const claimCutoff = new Date(now.getTime() - DIGEST_CLAIM_TIMEOUT_MS);
  const month = now.toISOString().slice(0, 7);
  const users = await db.select({
    id: schema.users.id,
    email: schema.users.email,
    lastDigestAt: schema.users.lastMatchDigestAt,
  }).from(schema.users).where(and(
    eq(schema.users.openToOpportunities, true),
    eq(schema.users.matchDigestEmails, true),
  ));
  let sent = 0;

  for (const user of users) {
    if (user.lastDigestAt && now.getTime() - user.lastDigestAt.getTime() < DIGEST_INTERVAL_MS) continue;
    const pendingInvites = await db.select({
      id: schema.invites.id,
      status: schema.invites.status,
      expiresAt: schema.invites.expiresAt,
      teamStatus: schema.teams.status,
      hackathonEndsAt: schema.hackathons.endsAt,
      digestSentAt: schema.invites.digestSentAt,
      digestClaimedAt: schema.invites.digestClaimedAt,
    }).from(schema.invites)
      .innerJoin(schema.teams, eq(schema.invites.teamId, schema.teams.id))
      .leftJoin(schema.hackathons, eq(schema.teams.hackathonId, schema.hackathons.id))
      .where(and(
        eq(schema.invites.userId, user.id),
        eq(schema.invites.status, "pending"),
        isNull(schema.invites.digestSentAt),
        or(isNull(schema.invites.digestClaimedAt), lt(schema.invites.digestClaimedAt, claimCutoff)),
        eq(schema.teams.status, "recruiting"),
        sql`(${schema.invites.expiresAt} is null or ${schema.invites.expiresAt} > ${now})`,
        sql`(${schema.hackathons.endsAt} is null or ${schema.hackathons.endsAt} > ${now})`,
      ));
    const confirmedPendingInvites = pendingInvites.filter((invite) => isConfirmedDigestInviteEligible({
      status: invite.status,
      teamStatus: invite.teamStatus,
      expiresAt: invite.expiresAt,
      hackathonEndsAt: invite.hackathonEndsAt,
      digestSentAt: invite.digestSentAt,
      digestClaimedAt: invite.digestClaimedAt,
      claimCutoff,
      now,
    }));
    const pending = await db.select({
      id: schema.userMatches.id,
      roleName: schema.roleTaxonomy.name,
      active: schema.userMatches.active,
      teamStatus: schema.teams.status,
      roleExpiresAt: schema.teamRolesNeeded.expiresAt,
      hackathonEndsAt: schema.hackathons.endsAt,
      digestSentAt: schema.userMatches.digestSentAt,
      digestClaimedAt: schema.userMatches.digestClaimedAt,
    }).from(schema.userMatches)
      .innerJoin(schema.roleTaxonomy, eq(schema.userMatches.roleId, schema.roleTaxonomy.id))
      .innerJoin(schema.teams, eq(schema.userMatches.teamId, schema.teams.id))
      .leftJoin(schema.hackathons, eq(schema.teams.hackathonId, schema.hackathons.id))
      .innerJoin(schema.teamRolesNeeded, and(
        eq(schema.teamRolesNeeded.teamId, schema.userMatches.teamId),
        eq(schema.teamRolesNeeded.roleId, schema.userMatches.roleId),
      ))
      .where(and(
        eq(schema.userMatches.userId, user.id),
        eq(schema.userMatches.active, true),
        eq(schema.teams.status, "recruiting"),
        sql`(${schema.teamRolesNeeded.expiresAt} is null or ${schema.teamRolesNeeded.expiresAt} > ${now})`,
        sql`(${schema.hackathons.endsAt} is null or ${schema.hackathons.endsAt} > ${now})`,
        isNull(schema.userMatches.digestSentAt),
        or(isNull(schema.userMatches.digestClaimedAt), lt(schema.userMatches.digestClaimedAt, claimCutoff)),
      ));
    const confirmedPending = pending.filter((match) => isConfirmedDigestMatchEligible({
      active: match.active,
      teamStatus: match.teamStatus,
      roleExists: true,
      roleExpiresAt: match.roleExpiresAt,
      hackathonEndsAt: match.hackathonEndsAt,
      digestSentAt: match.digestSentAt,
      digestClaimedAt: match.digestClaimedAt,
      claimCutoff,
      now,
    }));
    if (confirmedPending.length < DIGEST_THRESHOLD && confirmedPendingInvites.length === 0) continue;

    const claimed = await db.update(schema.userMatches)
      .set({ digestClaimedAt: now })
      .where(and(
        eq(schema.userMatches.userId, user.id),
        eq(schema.userMatches.active, true),
        inArray(schema.userMatches.id, confirmedPending.map((match) => match.id)),
        isNull(schema.userMatches.digestSentAt),
        or(isNull(schema.userMatches.digestClaimedAt), lt(schema.userMatches.digestClaimedAt, claimCutoff)),
        sql`exists (
          select 1 from "team" t
          where t.id = ${schema.userMatches.teamId}
            and t.status = 'recruiting'
        )`,
        sql`exists (
          select 1 from "team_role_needed" trn
          where trn.team_id = ${schema.userMatches.teamId}
            and trn.role_id = ${schema.userMatches.roleId}
            and (trn.expires_at is null or trn.expires_at > ${now})
        )`,
        sql`not exists (
          select 1 from "team" t
          inner join "hackathon" h on h.id = t.hackathon_id
          where t.id = ${schema.userMatches.teamId}
            and h.ends_at is not null
            and h.ends_at <= ${now}
        )`,
      ))
      .returning({ id: schema.userMatches.id });
    const claimedInvites = await db.update(schema.invites)
      .set({ digestClaimedAt: now })
      .where(and(
        eq(schema.invites.userId, user.id),
        eq(schema.invites.status, "pending"),
        inArray(schema.invites.id, confirmedPendingInvites.map((invite) => invite.id)),
        isNull(schema.invites.digestSentAt),
        or(isNull(schema.invites.digestClaimedAt), lt(schema.invites.digestClaimedAt, claimCutoff)),
        sql`(${schema.invites.expiresAt} is null or ${schema.invites.expiresAt} > ${now})`,
        sql`exists (
          select 1
          from "team" t
          left join "hackathon" h on h.id = t.hackathon_id
          where t.id = ${schema.invites.teamId}
            and t.status = 'recruiting'
            and (h.ends_at is null or h.ends_at > ${now})
        )`,
      )).returning({ id: schema.invites.id });
    const claimedInviteIds = onlyValidatedReservedInviteIds(
      confirmedPendingInvites.map((invite) => invite.id),
      claimedInvites.map((invite) => invite.id),
    );
    if (claimed.length < DIGEST_THRESHOLD && claimedInviteIds.length === 0) {
      await db.update(schema.userMatches).set({ digestClaimedAt: null }).where(inArray(schema.userMatches.id, claimed.map((match) => match.id)));
      continue;
    }

    const [currentUser] = await db.select({
      openToOpportunities: schema.users.openToOpportunities,
      matchDigestEmails: schema.users.matchDigestEmails,
      email: schema.users.email,
    }).from(schema.users).where(eq(schema.users.id, user.id)).limit(1);
    if (!currentUser?.openToOpportunities || !currentUser.matchDigestEmails) {
      await db.update(schema.userMatches).set({ digestClaimedAt: null }).where(inArray(schema.userMatches.id, claimed.map((m) => m.id)));
      await db.update(schema.invites).set({ digestClaimedAt: null }).where(and(
        inArray(schema.invites.id, claimedInviteIds),
        eq(schema.invites.digestClaimedAt, now),
      ));
      continue;
    }

    const finalEligibleInvites = claimedInviteIds.length === 0
      ? []
      : await db.select({ id: schema.invites.id }).from(schema.invites)
        .innerJoin(schema.teams, eq(schema.invites.teamId, schema.teams.id))
        .leftJoin(schema.hackathons, eq(schema.teams.hackathonId, schema.hackathons.id))
        .where(and(
          eq(schema.invites.userId, user.id),
          inArray(schema.invites.id, claimedInviteIds),
          eq(schema.invites.status, "pending"),
          eq(schema.invites.digestClaimedAt, now),
          isNull(schema.invites.digestSentAt),
          eq(schema.teams.status, "recruiting"),
          sql`(${schema.invites.expiresAt} is null or ${schema.invites.expiresAt} > ${now})`,
          sql`(${schema.hackathons.endsAt} is null or ${schema.hackathons.endsAt} > ${now})`,
        ));
    const finalEligibleInviteIds = finalEligibleInvites.map((invite) => invite.id);
    const noLongerEligibleInviteIds = claimedInviteIds.filter((id) => !finalEligibleInviteIds.includes(id));
    if (noLongerEligibleInviteIds.length > 0) {
      await db.update(schema.invites).set({ digestClaimedAt: null }).where(and(
        inArray(schema.invites.id, noLongerEligibleInviteIds),
        eq(schema.invites.digestClaimedAt, now),
        isNull(schema.invites.digestSentAt),
      ));
    }

    const finalEligibleMatches = await db.select({
      id: schema.userMatches.id,
      roleName: schema.roleTaxonomy.name,
      active: schema.userMatches.active,
      teamStatus: schema.teams.status,
      roleExpiresAt: schema.teamRolesNeeded.expiresAt,
      hackathonEndsAt: schema.hackathons.endsAt,
      digestSentAt: schema.userMatches.digestSentAt,
      digestClaimedAt: schema.userMatches.digestClaimedAt,
    }).from(schema.userMatches)
      .innerJoin(schema.roleTaxonomy, eq(schema.userMatches.roleId, schema.roleTaxonomy.id))
      .innerJoin(schema.teams, eq(schema.userMatches.teamId, schema.teams.id))
      .leftJoin(schema.hackathons, eq(schema.teams.hackathonId, schema.hackathons.id))
      .innerJoin(schema.teamRolesNeeded, and(
        eq(schema.teamRolesNeeded.teamId, schema.userMatches.teamId),
        eq(schema.teamRolesNeeded.roleId, schema.userMatches.roleId),
      ))
      .where(and(
        eq(schema.userMatches.userId, user.id),
        eq(schema.userMatches.active, true),
        inArray(schema.userMatches.id, claimed.map((match) => match.id)),
        eq(schema.userMatches.digestClaimedAt, now),
        isNull(schema.userMatches.digestSentAt),
        eq(schema.teams.status, "recruiting"),
        sql`(${schema.teamRolesNeeded.expiresAt} is null or ${schema.teamRolesNeeded.expiresAt} > ${now})`,
        sql`(${schema.hackathons.endsAt} is null or ${schema.hackathons.endsAt} > ${now})`,
      ));
    const confirmedFinalMatches = finalEligibleMatches.filter((match) => isConfirmedDigestMatchEligible({
      active: match.active,
      teamStatus: match.teamStatus,
      roleExists: true,
      roleExpiresAt: match.roleExpiresAt,
      hackathonEndsAt: match.hackathonEndsAt,
      digestSentAt: match.digestSentAt,
      digestClaimedAt: match.digestClaimedAt,
      now,
    }));
    if (confirmedFinalMatches.length < DIGEST_THRESHOLD && finalEligibleInviteIds.length === 0) {
      await db.update(schema.userMatches).set({ digestClaimedAt: null }).where(and(
        inArray(schema.userMatches.id, claimed.map((match) => match.id)),
        eq(schema.userMatches.digestClaimedAt, now),
      ));
      if (claimedInviteIds.length > 0) {
        await db.update(schema.invites).set({ digestClaimedAt: null }).where(and(
          inArray(schema.invites.id, claimedInviteIds),
          eq(schema.invites.digestClaimedAt, now),
          isNull(schema.invites.digestSentAt),
        ));
      }
      continue;
    }

    if (!(await claimQuota(month))) {
      console.warn("[matching:quota-exhausted]", { month, userId: user.id });
      await db.update(schema.userMatches).set({ digestClaimedAt: null }).where(inArray(schema.userMatches.id, claimed.map((m) => m.id)));
      await db.update(schema.invites).set({ digestClaimedAt: null }).where(and(
        inArray(schema.invites.id, claimedInviteIds),
        eq(schema.invites.digestClaimedAt, now),
      ));
      continue;
    }

    const groups = [...new Map(confirmedFinalMatches.map((match) => [
      match.roleName,
      confirmedFinalMatches.filter((candidate) => candidate.roleName === match.roleName).length,
    ])).entries()].map(([role, count]) => ({ role, count }));
    const delivery = await sendEmailWithResult({
      to: currentUser.email,
      ...emailTemplates.matchDigest(groups, finalEligibleInviteIds.length),
      idempotencyKey: `match-digest:${user.id}:${createHash("sha256")
        .update([...confirmedFinalMatches.map((match) => match.id), ...finalEligibleInviteIds].sort().join(","))
        .digest("hex")}`,
    });
    if (delivery.delivered) {
      const markedMatches = await db.update(schema.userMatches).set({
        digestSentAt: now,
        digestProviderId: delivery.providerMessageId,
      }).where(and(
        eq(schema.userMatches.userId, user.id),
        eq(schema.userMatches.active, true),
        inArray(schema.userMatches.id, confirmedFinalMatches.map((match) => match.id)),
        eq(schema.userMatches.digestClaimedAt, now),
        isNull(schema.userMatches.digestSentAt),
        sql`exists (
          select 1 from "team" t
          where t.id = ${schema.userMatches.teamId}
            and t.status = 'recruiting'
        )`,
        sql`exists (
          select 1 from "team_role_needed" trn
          where trn.team_id = ${schema.userMatches.teamId}
            and trn.role_id = ${schema.userMatches.roleId}
            and (trn.expires_at is null or trn.expires_at > ${now})
        )`,
        sql`not exists (
          select 1 from "team" t
          inner join "hackathon" h on h.id = t.hackathon_id
          where t.id = ${schema.userMatches.teamId}
            and h.ends_at is not null
            and h.ends_at <= ${now}
        )`,
      )).returning({ id: schema.userMatches.id });
      const markedInvites = await db.update(schema.invites)
        .set({ digestSentAt: now, digestProviderId: delivery.providerMessageId })
        .where(and(
          inArray(schema.invites.id, finalEligibleInviteIds),
          eq(schema.invites.status, "pending"),
          eq(schema.invites.digestClaimedAt, now),
          isNull(schema.invites.digestSentAt),
          sql`(${schema.invites.expiresAt} is null or ${schema.invites.expiresAt} > ${now})`,
          sql`exists (
            select 1
            from "team" t
            left join "hackathon" h on h.id = t.hackathon_id
            where t.id = ${schema.invites.teamId}
              and t.status = 'recruiting'
              and (h.ends_at is null or h.ends_at > ${now})
          )`,
        ))
        .returning({ id: schema.invites.id });
      if (markedMatches.length > 0 || markedInvites.length > 0) {
        await db.update(schema.users).set({ lastMatchDigestAt: now }).where(eq(schema.users.id, user.id));
        sent += 1;
      }
      const unmarkedClaimedInviteIds = claimedInviteIds.filter((id) =>
        !markedInvites.some((invite) => invite.id === id),
      );
      if (unmarkedClaimedInviteIds.length > 0) {
        await db.update(schema.invites).set({ digestClaimedAt: null }).where(and(
          inArray(schema.invites.id, unmarkedClaimedInviteIds),
          eq(schema.invites.digestClaimedAt, now),
          isNull(schema.invites.digestSentAt),
        ));
      }
    } else {
      await releaseQuota(month);
      await db.update(schema.userMatches).set({ digestClaimedAt: null }).where(inArray(schema.userMatches.id, claimed.map((m) => m.id)));
      await db.update(schema.invites).set({ digestClaimedAt: null }).where(and(
        inArray(schema.invites.id, claimedInviteIds),
        eq(schema.invites.status, "pending"),
        eq(schema.invites.digestClaimedAt, now),
      ));
    }
  }
  return sent;
}

export async function runProactiveMatching() {
  if (proactiveRunPromise) return proactiveRunPromise;
  proactiveRunPromise = executeProactiveMatching();
  try {
    return await proactiveRunPromise;
  } finally {
    proactiveRunPromise = null;
  }
}

async function executeProactiveMatching(): Promise<{ created: number; digestsSent: number }> {
  const now = new Date();
  const users = await db.select({ id: schema.users.id }).from(schema.users)
    .where(eq(schema.users.openToOpportunities, true));
  let created = 0;
  const staged: StagedMatches = new Map();

  for (const user of users) {
    const replacements: MatchReplacement[] = [];
    staged.set(user.id, replacements);
    const candidates = await getTeamMatchesForUser(user.id, 500);
    const teamIds = candidates.map((candidate) => candidate.id);
    if (teamIds.length === 0) continue;
    const memberRows = await db.select({ teamId: schema.teamMembers.teamId })
      .from(schema.teamMembers).where(and(eq(schema.teamMembers.userId, user.id), inArray(schema.teamMembers.teamId, teamIds)));
    const memberTeams = new Set(memberRows.map((row) => row.teamId));
    const [userEmbedding] = await db.select({
      vector: schema.users.profileEmbedding,
      modelVersion: schema.users.profileEmbeddingModel,
      taxonomyVersion: schema.users.profileEmbeddingTaxonomy,
      preparationVersion: schema.users.profileEmbeddingPreparation,
      status: schema.users.profileEmbeddingStatus,
    }).from(schema.users).where(eq(schema.users.id, user.id)).limit(1);
    const roles = await db.select({
      teamId: schema.teamRolesNeeded.teamId,
      roleId: schema.teamRolesNeeded.roleId,
      expiresAt: schema.teamRolesNeeded.expiresAt,
      embedding: schema.teamRolesNeeded.embedding,
      embeddingModel: schema.teamRolesNeeded.embeddingModel,
      embeddingTaxonomy: schema.teamRolesNeeded.embeddingTaxonomy,
      embeddingPreparation: schema.teamRolesNeeded.embeddingPreparation,
      embeddingStatus: schema.teamRolesNeeded.embeddingStatus,
    }).from(schema.teamRolesNeeded)
      .innerJoin(schema.teams, eq(schema.teamRolesNeeded.teamId, schema.teams.id))
      .leftJoin(schema.hackathons, eq(schema.teams.hackathonId, schema.hackathons.id))
      .where(and(
        inArray(schema.teamRolesNeeded.teamId, teamIds),
        eq(schema.teams.status, "recruiting"),
        sql`(${schema.hackathons.endsAt} is null or ${schema.hackathons.endsAt} > ${now})`,
      ));
    const roleByTeam = new Map<string, typeof roles>();
    for (const role of roles) roleByTeam.set(role.teamId, [...(roleByTeam.get(role.teamId) ?? []), role]);
    const existingRows = await db.select({
      id: schema.userMatches.id,
      teamId: schema.userMatches.teamId,
      roleId: schema.userMatches.roleId,
    }).from(schema.userMatches).where(and(
      eq(schema.userMatches.userId, user.id),
      inArray(schema.userMatches.teamId, teamIds),
    ));
    const existingByIdentity = new Map(
      existingRows.map((match) => [
        matchingIdentityKey(user.id, match.teamId, match.roleId),
        match.id,
      ]),
    );

    for (const candidate of candidates) {
      if (memberTeams.has(candidate.id)) continue;
      for (const role of roleByTeam.get(candidate.id) ?? []) {
        if (role.expiresAt && role.expiresAt <= now) continue;
        const roleEmbedding = {
          vector: role.embedding,
          modelVersion: role.embeddingModel,
          taxonomyVersion: role.embeddingTaxonomy,
          preparationVersion: role.embeddingPreparation,
          status: role.embeddingStatus,
        } as const;
        const semantic = hasUsableStoredEmbedding(userEmbedding) && hasUsableStoredEmbedding(roleEmbedding)
          ? cosineSimilarity(userEmbedding.vector, roleEmbedding.vector) ?? 0
          : null;
        const { score: matchScore, reasons: matchReasons } = calculateMatchScore(
          candidate.matchScore,
          candidate.matchReasons,
          semantic,
        );
        const existingId = existingByIdentity.get(matchingIdentityKey(user.id, candidate.id, role.roleId));
        if (existingId) {
          replacements.push({
            existingId,
            teamId: candidate.id,
            roleId: role.roleId,
            score: matchScore,
            reasons: matchReasons,
          });
        } else {
          replacements.push({
            teamId: candidate.id,
            roleId: role.roleId,
            score: matchScore,
            reasons: matchReasons,
          });
        }
      }
    }
  }

  created = await db.transaction(async (tx) => {
    await tx.update(schema.userMatches).set({ active: false }).where(and(
      eq(schema.userMatches.active, true),
      sql`not exists (
        select 1 from ${schema.users} u
        where u.id = ${schema.userMatches.userId}
          and u.open_to_opportunities = true
      )`,
    ));

    const evaluatedUserIds = [...staged.keys()];
    for (const userIdBatch of chunkItems(evaluatedUserIds, MATCH_WRITE_BATCH_SIZE)) {
      const activeMatches = await tx.select({
        id: schema.userMatches.id,
        userId: schema.userMatches.userId,
        teamId: schema.userMatches.teamId,
        roleId: schema.userMatches.roleId,
      }).from(schema.userMatches).where(and(
        eq(schema.userMatches.active, true),
        inArray(schema.userMatches.userId, userIdBatch),
      ));
      const staleIds = getStaleMatchIds(activeMatches, staged);
      for (const staleIdBatch of chunkItems(staleIds, MATCH_WRITE_BATCH_SIZE)) {
        await tx.update(schema.userMatches)
          .set({ active: false })
          .where(inArray(schema.userMatches.id, staleIdBatch));
      }
    }

    return persistMatchBatches(staged, {
      updateExisting: async (batch) => {
        const updates = sql.join(batch.map((match) => sql`(
          ${match.existingId}::uuid,
          ${match.score},
          ${JSON.stringify(match.reasons)}::jsonb
        )`), sql`, `);
        await tx.execute(sql`
          update "user_match" as target
          set active = true,
              score = updates.score,
              reasons = updates.reasons,
              evaluated_at = ${now}
          from (values ${updates}) as updates(id, score, reasons)
          where target.id = updates.id
        `);
      },
      insertNew: async (batch) => tx.insert(schema.userMatches).values(
        batch.map(({ userId, teamId, roleId, score, reasons }) => ({
          userId,
          teamId,
          roleId,
          score,
          reasons,
        })),
      ).onConflictDoNothing().returning({ userId: schema.userMatches.userId }),
      insertNotifications: async (inserted) => {
        await tx.insert(schema.notifications).values(
          inserted.map(({ userId }) => ({
            userId,
            type: "system" as const,
            title: "New team match found",
            body: "A recruiting team matches your profile. Explore your active matches to learn more.",
            link: "/matches",
          })),
        );
      },
    });
  });

  const sent = await processDigests();
  return { created, digestsSent: sent };
}
