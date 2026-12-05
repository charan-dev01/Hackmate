export type InviteNotification = {
  userId: string;
  inviteId: string;
  type: "invite";
  title: string;
  body: string;
  link: string;
  read: boolean;
  createdAt: Date;
};

export type InviteNotificationStore = {
  findForInvite: (inviteId: string) => Promise<Array<{ id: string }>>;
  insert: (notification: InviteNotification) => Promise<void>;
  update: (id: string, notification: InviteNotification) => Promise<void>;
  delete: (ids: string[]) => Promise<void>;
};

export async function saveInviteNotification(
  store: InviteNotificationStore,
  notification: InviteNotification,
): Promise<void> {
  const existing = await store.findForInvite(notification.inviteId);
  const [current, ...duplicates] = existing;

  if (current) {
    await store.update(current.id, notification);
    if (duplicates.length > 0) await store.delete(duplicates.map(({ id }) => id));
    return;
  }

  await store.insert(notification);
}
