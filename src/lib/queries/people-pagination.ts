export interface PeopleCursor {
  emergencyUntil: string | null;
  createdAt: string;
  id: string;
}

const PEOPLE_CURSOR_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PEOPLE_CURSOR_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

export function encodePeopleCursor(cursor: PeopleCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

export function decodePeopleCursor(value: string): PeopleCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      typeof parsed !== "object" || parsed === null ||
      !("emergencyUntil" in parsed) || !("createdAt" in parsed) || !("id" in parsed)
    ) return null;
    const emergencyUntil = parsed.emergencyUntil;
    const createdAt = parsed.createdAt;
    const id = parsed.id;
    if (
      (emergencyUntil !== null &&
        (typeof emergencyUntil !== "string" ||
          !PEOPLE_CURSOR_TIMESTAMP_RE.test(emergencyUntil) ||
          !Number.isFinite(Date.parse(emergencyUntil)))) ||
      typeof createdAt !== "string" ||
      !PEOPLE_CURSOR_TIMESTAMP_RE.test(createdAt) ||
      !Number.isFinite(Date.parse(createdAt)) ||
      typeof id !== "string" || !PEOPLE_CURSOR_ID_RE.test(id)
    ) return null;
    return {
      emergencyUntil,
      createdAt,
      id,
    };
  } catch {
    return null;
  }
}
