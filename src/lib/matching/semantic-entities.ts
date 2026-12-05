import { and, eq } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { hashEmbeddingText } from "./semantic";

export async function invalidateEntityEmbeddingIfChanged(
  entityType: "team" | "hackathon",
  entityId: string,
  previousText: string,
  currentText: string,
): Promise<void> {
  const previousHash = hashEmbeddingText(previousText);
  if (previousHash === hashEmbeddingText(currentText)) return;

  await db.update(schema.searchEmbeddings)
    .set({ status: "stale", updatedAt: new Date() })
    .where(and(
      eq(schema.searchEmbeddings.entityType, entityType),
      eq(schema.searchEmbeddings.entityId, entityId),
      eq(schema.searchEmbeddings.sourceHash, previousHash),
      eq(schema.searchEmbeddings.status, "ready"),
    ));
}
