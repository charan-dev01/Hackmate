import assert from "node:assert/strict";
import test from "node:test";
import {
  saveInviteNotification,
  type InviteNotification,
} from "./notifications";

function createStore(initial: Array<{ id: string; notification: InviteNotification }> = []) {
  const rows = [...initial];
  let nextId = rows.length;
  return {
    rows,
    store: {
      findForInvite: async (inviteId: string) =>
        rows.filter(({ notification }) => notification.inviteId === inviteId).map(({ id }) => ({ id })),
      insert: async (notification: InviteNotification) => {
        rows.push({ id: `notification-${++nextId}`, notification });
      },
      update: async (id: string, notification: InviteNotification) => {
        const index = rows.findIndex((row) => row.id === id);
        assert.notEqual(index, -1);
        rows[index] = { id, notification };
      },
      delete: async (ids: string[]) => {
        for (const id of ids) {
          const index = rows.findIndex((row) => row.id === id);
          if (index !== -1) rows.splice(index, 1);
        }
      },
    },
  };
}

function notification(inviteId: string, overrides: Partial<InviteNotification> = {}): InviteNotification {
  return {
    userId: "user-1",
    inviteId,
    type: "invite",
    title: "Invitation",
    body: "Join the team",
    link: "/notifications",
    read: false,
    createdAt: new Date("2026-12-05T10:00:00.000Z"),
    ...overrides,
  };
}

test("a new invitation creates its notification", async () => {
  const { rows, store } = createStore();
  await saveInviteNotification(store, notification("invite-1"));

  assert.equal(rows.length, 1);
  assert.equal(rows[0].notification.inviteId, "invite-1");
  assert.equal(rows[0].notification.read, false);
});

test("reissuing an invitation refreshes its notification without adding a row", async () => {
  const original = notification("invite-1", { read: true });
  const { rows, store } = createStore([{ id: "notification-1", notification: original }]);
  const reissued = notification("invite-1", {
    title: "A new invitation",
    body: "Updated message",
    createdAt: new Date("2026-12-05T11:00:00.000Z"),
  });

  await saveInviteNotification(store, reissued);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].notification.title, "A new invitation");
  assert.equal(rows[0].notification.read, false);
  assert.equal(rows[0].notification.createdAt, reissued.createdAt);
});

test("a genuinely new invitation has a distinct notification", async () => {
  const { rows, store } = createStore([{ id: "notification-1", notification: notification("invite-1") }]);
  await saveInviteNotification(store, notification("invite-2"));

  assert.deepEqual(rows.map(({ notification: row }) => row.inviteId), ["invite-1", "invite-2"]);
});

test("retrying the same invitation event and legacy duplicate rows remain idempotent", async () => {
  const { rows, store } = createStore([
    { id: "notification-1", notification: notification("invite-1") },
    { id: "notification-2", notification: notification("invite-1", { title: "Duplicate" }) },
  ]);
  const updated = notification("invite-1", { title: "Reissued" });

  await saveInviteNotification(store, updated);
  await saveInviteNotification(store, updated);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].notification.title, "Reissued");
});
