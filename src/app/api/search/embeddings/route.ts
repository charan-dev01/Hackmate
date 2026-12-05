import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { fail, ok, withUser } from "@/lib/api";
import { getTeamDetail } from "@/lib/queries/teams";
import {
  hackathonRepresentationText,
  isPreparedSemanticText,
  teamRepresentationText,
} from "@/lib/matching/taxonomy";
import {
  hashEmbeddingText,
  isCurrentEmbedding,
  SEMANTIC_MODEL_VERSION,
  SEMANTIC_TAXONOMY_VERSION,
  SEMANTIC_TEXT_PREPARATION_VERSION,
  validateEmbedding,
} from "@/lib/matching/semantic";

export async function GET(req: NextRequest) {
  return withUser(async (user) => {
    const params = req.nextUrl.searchParams;
    const entityType = params.get("entityType");
    const entityId = params.get("entityId");
    if ((entityType !== "team" && entityType !== "hackathon") || !entityId) {
      return fail("A valid entity type and ID are required", 400);
    }

    let sourceText: string;
    if (entityType === "team") {
      const [membership] = await db.select({ teamId: schema.teamMembers.teamId })
        .from(schema.teamMembers)
        .where(and(
          eq(schema.teamMembers.teamId, entityId),
          eq(schema.teamMembers.userId, user.id),
          eq(schema.teamMembers.isAdmin, true),
        )).limit(1);
      if (!membership) return fail("You cannot inspect this entity embedding", 403);
      const team = await getTeamDetail(entityId, user.id);
      if (!team) return fail("Team not found", 404);
      sourceText = teamRepresentationText(team);
    } else {
      const [hackathon] = await db.select()
        .from(schema.hackathons)
        .where(eq(schema.hackathons.id, entityId))
        .limit(1);
      if (!hackathon) return fail("Hackathon not found", 404);
      if (hackathon.createdBy !== user.id) return fail("You cannot inspect this entity embedding", 403);
      sourceText = hackathonRepresentationText(hackathon);
    }

    const [embedding] = await db.select({
      vector: schema.searchEmbeddings.vector,
      modelVersion: schema.searchEmbeddings.modelVersion,
      taxonomyVersion: schema.searchEmbeddings.taxonomyVersion,
      preparationVersion: schema.searchEmbeddings.preparationVersion,
      sourceHash: schema.searchEmbeddings.sourceHash,
      status: schema.searchEmbeddings.status,
    }).from(schema.searchEmbeddings).where(and(
      eq(schema.searchEmbeddings.entityType, entityType),
      eq(schema.searchEmbeddings.entityId, entityId),
    )).limit(1);

    return ok({
      current: Boolean(embedding && isCurrentEmbedding(embedding, sourceText)),
    });
  });
}

export async function PUT(req: NextRequest) {
  return withUser(async (user) => {
    const body = await req.json().catch(() => null) as {
      entityType?: unknown;
      entityId?: unknown;
      vector?: unknown;
      sourceText?: unknown;
    } | null;
    if (
      !body ||
      (body.entityType !== "team" && body.entityType !== "hackathon") ||
      typeof body.entityId !== "string" ||
      typeof body.sourceText !== "string" ||
      !isPreparedSemanticText(body.sourceText) ||
      !validateEmbedding(body.vector)
    ) {
      return fail("A valid entity embedding and source text are required", 422);
    }

    let allowed = false;
    if (body.entityType === "team") {
      const [membership] = await db.select({ teamId: schema.teamMembers.teamId })
        .from(schema.teamMembers)
        .where(and(
          eq(schema.teamMembers.teamId, body.entityId),
          eq(schema.teamMembers.userId, user.id),
          eq(schema.teamMembers.isAdmin, true),
        )).limit(1);
      allowed ||= Boolean(membership);
    } else {
      const [hackathon] = await db.select({ createdBy: schema.hackathons.createdBy })
        .from(schema.hackathons)
        .where(eq(schema.hackathons.id, body.entityId))
        .limit(1);
      allowed ||= hackathon?.createdBy === user.id;
    }
    if (!allowed) return fail("You cannot update this entity embedding", 403);

    await db.insert(schema.searchEmbeddings).values({
      entityType: body.entityType,
      entityId: body.entityId,
      vector: body.vector,
      modelVersion: SEMANTIC_MODEL_VERSION,
      taxonomyVersion: SEMANTIC_TAXONOMY_VERSION,
      preparationVersion: SEMANTIC_TEXT_PREPARATION_VERSION,
      sourceHash: hashEmbeddingText(body.sourceText),
      status: "ready",
      updatedAt: new Date(),
    }).onConflictDoUpdate({
      target: [schema.searchEmbeddings.entityType, schema.searchEmbeddings.entityId],
      set: {
        vector: body.vector,
        modelVersion: SEMANTIC_MODEL_VERSION,
        taxonomyVersion: SEMANTIC_TAXONOMY_VERSION,
        preparationVersion: SEMANTIC_TEXT_PREPARATION_VERSION,
        sourceHash: hashEmbeddingText(body.sourceText),
        status: "ready",
        updatedAt: new Date(),
      },
    });
    return ok({ saved: true, model: SEMANTIC_MODEL_VERSION });
  });
}
