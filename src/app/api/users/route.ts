import { NextRequest } from "next/server";
import { decodePeopleCursor, peoplePage } from "@/lib/queries/people";
import { fail, ok, withPublic } from "@/lib/api";
import { rateLimit, tooManyRequests } from "@/lib/rate-limit";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/users - people directory with structured filters.
 * Query: q, skillIds (csv), categories (csv), experience, commitment,
 *        collegeId, hackathonId, emergency=true, limit (1–100), cursor
 * The next keyset cursor is returned in the x-next-cursor response header.
 *
 * Public by design (discovery works before sign-in) but rate-limited and
 * hard-capped: an anonymous scraper asking for ?limit=1000000 used to get
 * the whole user table in one response.
 */
export async function GET(req: NextRequest) {
  const rl = rateLimit(req, { key: "users", limit: 30, windowMs: 60_000 });
  if (!rl.ok) return tooManyRequests(rl.retryAfterSec);

  return withPublic(async () => {
    const p = req.nextUrl.searchParams;
    const csv = (key: string) =>
      p.get(key)?.split(",").map((s) => s.trim()).filter(Boolean) ?? undefined;
    const skillIds = csv("skillIds");
    const categories = csv("categories");
    const maximumFilterCount = 1000;
    if ((skillIds?.length ?? 0) > maximumFilterCount || (categories?.length ?? 0) > maximumFilterCount) {
      return fail(`At most ${maximumFilterCount} values are allowed per list filter`, 400);
    }

    const rawCursor = p.get("cursor");
    const cursor = rawCursor ? decodePeopleCursor(rawCursor) : undefined;
    if (rawCursor && cursor === null) return fail("Invalid cursor", 400);

    /* Clamp limit: default 60, floor 1, ceiling 100. */
    const limitRaw = Number(p.get("limit") ?? 60);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(Math.trunc(limitRaw), 1), 100)
      : 60;

    /* UUID-shaped filters must actually be UUIDs, otherwise a malformed
       value would surface as a driver 500 instead of being ignored. */
    const uuidParam = (key: string) => {
      const v = p.get(key);
      return v && UUID_RE.test(v) ? v : undefined;
    };

    const result = await peoplePage({
      q: p.get("q") ?? undefined,
      skillIds,
      categories,
      experienceLevel: p.get("experience") ?? undefined,
      commitment: p.get("commitment") ?? undefined,
      collegeId: uuidParam("collegeId"),
      hackathonId: uuidParam("hackathonId"),
      emergencyOnly: p.get("emergency") === "true",
      limit,
      cursor: cursor ?? undefined,
    });
    const headers = result.nextCursor ? { "x-next-cursor": result.nextCursor } : undefined;
    return ok(result.people, headers ? { headers } : undefined);
  });
}
