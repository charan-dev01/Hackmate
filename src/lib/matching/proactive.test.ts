import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://postgres@127.0.0.1:5432/hackmate";

test("digest match eligibility matches recruiting, role, and hackathon conditions", async () => {
  const { isConfirmedDigestMatchEligible } = await import("./proactive");
  const now = new Date("2026-11-28T10:00:00.000Z");
  const claimCutoff = new Date("2026-11-28T09:45:00.000Z");

  assert.equal(isConfirmedDigestMatchEligible({
    active: true,
    teamStatus: "recruiting",
    roleExists: true,
    roleExpiresAt: null,
    hackathonEndsAt: null,
    now,
  }), true);

  assert.equal(isConfirmedDigestMatchEligible({
    active: true,
    teamStatus: "recruiting",
    roleExists: true,
    roleExpiresAt: new Date("2026-11-28T11:00:00.000Z"),
    hackathonEndsAt: new Date("2026-11-28T12:00:00.000Z"),
    now,
  }), true);

  assert.equal(isConfirmedDigestMatchEligible({
    active: true,
    teamStatus: "recruiting",
    roleExists: true,
    roleExpiresAt: null,
    hackathonEndsAt: null,
    digestSentAt: new Date("2026-11-28T09:50:00.000Z"),
    now,
  }), false);

  assert.equal(isConfirmedDigestMatchEligible({
    active: true,
    teamStatus: "recruiting",
    roleExists: true,
    roleExpiresAt: null,
    hackathonEndsAt: null,
    digestClaimedAt: new Date("2026-11-28T09:50:00.000Z"),
    claimCutoff,
    now,
  }), false);

  assert.equal(isConfirmedDigestMatchEligible({
    active: true,
    teamStatus: "recruiting",
    roleExists: true,
    roleExpiresAt: null,
    hackathonEndsAt: null,
    digestClaimedAt: new Date("2026-11-28T09:40:00.000Z"),
    claimCutoff,
    now,
  }), true);

  assert.equal(isConfirmedDigestMatchEligible({
    active: true,
    teamStatus: "full",
    roleExists: true,
    roleExpiresAt: null,
    hackathonEndsAt: null,
    now,
  }), false);

  assert.equal(isConfirmedDigestMatchEligible({
    active: true,
    teamStatus: "recruiting",
    roleExists: false,
    roleExpiresAt: null,
    hackathonEndsAt: null,
    now,
  }), false);

  assert.equal(isConfirmedDigestMatchEligible({
    active: true,
    teamStatus: "recruiting",
    roleExists: true,
    roleExpiresAt: new Date("2026-11-28T09:59:59.000Z"),
    hackathonEndsAt: null,
    now,
  }), false);

  assert.equal(isConfirmedDigestMatchEligible({
    active: true,
    teamStatus: "recruiting",
    roleExists: true,
    roleExpiresAt: null,
    hackathonEndsAt: new Date("2026-11-28T09:59:59.000Z"),
    now,
  }), false);

  assert.equal(isConfirmedDigestMatchEligible({
    active: false,
    teamStatus: "recruiting",
    roleExists: true,
    roleExpiresAt: null,
    hackathonEndsAt: null,
    now,
  }), false);
});

test("matching identity lookup distinguishes user, team, and role", async () => {
  const { matchingIdentityKey } = await import("./proactive");
  const lookup = new Map([
    [matchingIdentityKey("user-a", "team-a", "role-a"), "match-a"],
  ]);

  assert.equal(lookup.get(matchingIdentityKey("user-a", "team-a", "role-a")), "match-a");
  assert.equal(lookup.get(matchingIdentityKey("user-a", "team-a", "role-b")), undefined);
  assert.equal(lookup.get(matchingIdentityKey("user-b", "team-a", "role-a")), undefined);
});

test("targeted deactivation preserves still-eligible identities and deactivates stale matches", async () => {
  const { getStaleMatchIds } = await import("./proactive");
  const activeMatches = [
    { id: "still-active", userId: "user-a", teamId: "team-a", roleId: "role-a" },
    { id: "stale-role", userId: "user-a", teamId: "team-a", roleId: "role-b" },
    { id: "stale-team", userId: "user-a", teamId: "team-b", roleId: "role-a" },
    { id: "other-user", userId: "user-b", teamId: "team-a", roleId: "role-a" },
  ];
  const staged = new Map([
    ["user-a", [{ teamId: "team-a", roleId: "role-a", score: 90, reasons: [] }]],
    ["user-b", []],
  ]);

  assert.deepEqual(getStaleMatchIds(activeMatches, staged), ["stale-role", "stale-team", "other-user"]);
});

test("match persistence batches multiple candidates and roles and preserves score values", async () => {
  const { calculateMatchScore, matchingIdentityKey, persistMatchBatches } = await import("./proactive");
  const { score: lexicalScore, reasons: lexicalReasons } = calculateMatchScore(80, ["Role overlap"], null);
  const { score: semanticScore, reasons: semanticReasons } = calculateMatchScore(80, ["Role overlap"], 1);
  assert.equal(lexicalScore, 80);
  assert.deepEqual(lexicalReasons, ["Role overlap"]);
  assert.equal(semanticScore, 86);
  assert.deepEqual(semanticReasons, ["Role overlap", "Semantic profile and role relevance"]);

  const matches = new Map<string, { id: string; score: number; reasons: string[] }>();
  const matchById = new Map<string, { identity: string; score: number; reasons: string[] }>();
  const insertBatchSizes: number[] = [];
  const updateBatchSizes: number[] = [];
  const notificationUserIds: string[] = [];
  let nextId = 0;
  const writer = {
    updateExisting: async (batch: Array<{ existingId: string; teamId: string; roleId: string; score: number; reasons: string[] }>) => {
      updateBatchSizes.push(batch.length);
      for (const match of batch) {
        const stored = matchById.get(match.existingId);
        assert.ok(stored);
        stored.score = match.score;
        stored.reasons = match.reasons;
      }
    },
    insertNew: async (batch: Array<{ userId: string; teamId: string; roleId: string; score: number; reasons: string[] }>) => {
      insertBatchSizes.push(batch.length);
      const inserted: Array<{ userId: string }> = [];
      for (const match of batch) {
        const identity = matchingIdentityKey(match.userId, match.teamId, match.roleId);
        if (matches.has(identity)) continue;
        const id = `match-${++nextId}`;
        matches.set(identity, { id, score: match.score, reasons: match.reasons });
        matchById.set(id, { identity, score: match.score, reasons: match.reasons });
        inserted.push({ userId: match.userId });
      }
      return inserted;
    },
    insertNotifications: async (inserted: Array<{ userId: string }>) => {
      notificationUserIds.push(...inserted.map((match) => match.userId));
    },
  };
  const staged = new Map([
    ["user-a", [
      { teamId: "team-a", roleId: "role-1", score: lexicalScore, reasons: lexicalReasons },
      { teamId: "team-a", roleId: "role-2", score: semanticScore, reasons: semanticReasons },
      { teamId: "team-b", roleId: "role-1", score: 60, reasons: [] },
      { teamId: "team-b", roleId: "role-2", score: 70, reasons: [] },
      { teamId: "team-b", roleId: "role-2", score: 70, reasons: [] },
    ]],
  ]);

  assert.equal(await persistMatchBatches(staged, writer, 2), 4);
  assert.deepEqual(insertBatchSizes, [2, 2, 1]);
  assert.equal(matches.size, 4);
  assert.equal(notificationUserIds.length, 4);
  assert.equal(matches.get(matchingIdentityKey("user-a", "team-a", "role-2"))?.score, 86);

  const repeatedRun = new Map([
    ["user-a", [...matches.entries()].map(([identity, match]) => {
      const [userId, teamId, roleId] = identity.split(":");
      return {
        existingId: match.id,
        userId,
        teamId,
        roleId,
        score: match.score,
        reasons: match.reasons,
      };
    })],
  ]);
  assert.equal(await persistMatchBatches(repeatedRun, writer, 2), 0);
  assert.equal(matches.size, 4);
  assert.equal(notificationUserIds.length, 4);
  assert.deepEqual(updateBatchSizes, [2, 2]);
});

test("invite eligibility rejects invalid teams, expired invites, ended hackathons, and fresh claims", async () => {
  const { isConfirmedDigestInviteEligible } = await import("./proactive");
  const now = new Date("2026-11-28T10:00:00.000Z");
  const claimCutoff = new Date("2026-11-28T09:45:00.000Z");
  const eligible = {
    status: "pending" as const,
    teamStatus: "recruiting" as const,
    expiresAt: new Date("2026-11-28T11:00:00.000Z"),
    hackathonEndsAt: new Date("2026-11-28T12:00:00.000Z"),
    digestSentAt: null,
    digestClaimedAt: null,
    claimCutoff,
    now,
  };

  assert.equal(isConfirmedDigestInviteEligible(eligible), true);
  assert.equal(isConfirmedDigestInviteEligible({ ...eligible, teamStatus: "full" }), false);
  assert.equal(isConfirmedDigestInviteEligible({
    ...eligible,
    expiresAt: new Date("2026-11-28T09:59:59.000Z"),
  }), false);
  assert.equal(isConfirmedDigestInviteEligible({
    ...eligible,
    hackathonEndsAt: new Date("2026-11-28T09:59:59.000Z"),
  }), false);
  assert.equal(isConfirmedDigestInviteEligible({
    ...eligible,
    digestClaimedAt: new Date("2026-11-28T09:50:00.000Z"),
  }), false);
  assert.equal(isConfirmedDigestInviteEligible({
    ...eligible,
    digestSentAt: new Date("2026-11-28T09:50:00.000Z"),
  }), false);
});

test("eligibility changes after counting are rejected and only validated reserved IDs survive", async () => {
  const { isConfirmedDigestInviteEligible, onlyValidatedReservedInviteIds } = await import("./proactive");
  const now = new Date("2026-11-28T10:00:00.000Z");
  const snapshot = {
    status: "pending" as const,
    teamStatus: "recruiting" as const,
    expiresAt: null,
    hackathonEndsAt: null,
    digestSentAt: null,
    digestClaimedAt: null,
    claimCutoff: new Date("2026-11-28T09:45:00.000Z"),
    now,
  };
  assert.equal(isConfirmedDigestInviteEligible(snapshot), true);
  assert.equal(isConfirmedDigestInviteEligible({ ...snapshot, teamStatus: "disbanded" }), false);
  assert.equal(isConfirmedDigestInviteEligible({
    ...snapshot,
    expiresAt: new Date("2026-11-28T09:59:59.000Z"),
  }), false);

  assert.deepEqual(
    onlyValidatedReservedInviteIds(["validated-a", "validated-b"], ["validated-b", "raced-invalid"]),
    ["validated-b"],
  );
});
