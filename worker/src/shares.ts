import {
  type Env,
  type Account,
  type Item,
  all,
  check,
  input,
  iso,
  json,
  ok,
  sql,
  HttpError,
} from "./core";

export type ShareRole = "viewer" | "editor";
export type AccessRole = "owner" | ShareRole;

const ROLE_RANK: Record<AccessRole, number> = {
  viewer: 1,
  editor: 2,
  owner: 3,
};

export interface ShareRecipient {
  email: string;
  role: ShareRole;
  created: string;
}

export interface SharedItemView {
  item: Item;
  role: ShareRole;
  ownerEmail: string;
  sharedRoot: boolean;
  /** Parent folder ID within the shared view ("" for directly shared roots). */
  viewParent: string;
}

/**
 * Resolves the effective access role a user has on `item`, checking:
 * 1. Direct ownership (`item.account === u.id`).
 * 2. Active non-trashed item & ancestor chain (every ancestor must exist, match
 *    the same owner account, and have `trashed = 0`), with owner account enabled.
 * 3. Direct or inherited folder grant in `shares` for `recipient = u.id`.
 *
 * Fails closed (`null`) on any missing/trashed ancestor, disabled owner, or cycle.
 */
export async function resolveAccess(
  e: Env,
  u: Account,
  item: Item,
): Promise<AccessRole | null> {
  if (item.account === u.id) return "owner";
  if (item.trashed || !item.account) return null;

  // Verify the item's owner account is still enabled.
  const owner = await sql(
    e,
    "SELECT id FROM accounts WHERE id = ? AND enabled = 1",
    item.account,
  ).first<{ id: string }>();
  if (!owner) return null;

  // Walk parent chain up to root, ensuring no ancestor is trashed or looped.
  const chain: string[] = [item.id];
  const seen = new Set<string>([item.id]);
  let parentId = item.parent;
  while (parentId && chain.length < 64) {
    if (seen.has(parentId)) return null;
    seen.add(parentId);
    const parent = await sql(
      e,
      "SELECT id, parent, account, kind, trashed FROM items WHERE id = ?",
      parentId,
    ).first<{
      id: string;
      parent: string;
      account: string;
      kind: string;
      trashed: number;
    }>();
    if (
      !parent ||
      parent.trashed ||
      parent.kind !== "folder" ||
      parent.account !== item.account
    ) {
      return null;
    }
    chain.push(parent.id);
    parentId = parent.parent;
  }
  if (parentId) return null; // Exceeded max folder nesting depth.

  const grants = await all<{ role: ShareRole }>(
    e,
    `SELECT role FROM shares
     WHERE recipient = ? AND item IN (SELECT value FROM json_each(?))`,
    u.id,
    JSON.stringify(chain),
  );
  if (!grants.length) return null;
  if (grants.some((g) => g.role === "editor")) return "editor";
  return "viewer";
}

/**
 * Authorizes `u` to access item `itemId` with at least `minRole`.
 * Returns 404 when the user has no access (preventing existence oracle) and
 * 403 when the user has read access (`viewer`) but lacks write (`editor`/`owner`).
 */
export async function authorizeItem(
  e: Env,
  u: Account,
  itemId: string,
  minRole: AccessRole = "viewer",
): Promise<{ item: Item; role: AccessRole }> {
  const item = await sql(e, "SELECT * FROM items WHERE id = ?", itemId).first<Item>();
  if (!item) throw new HttpError(404, "Not found.");
  const role = await resolveAccess(e, u, item);
  if (!role) throw new HttpError(404, "Not found.");
  if (ROLE_RANK[role] < ROLE_RANK[minRole]) {
    throw new HttpError(403, "You do not have permission to modify this item.");
  }
  return { item, role };
}

/**
 * Returns outgoing shares for all items owned by `u`.
 */
export async function listOutgoingShares(
  e: Env,
  u: Account,
): Promise<Map<string, ShareRecipient[]>> {
  const rows = await all<{
    item: string;
    email: string;
    role: ShareRole;
    created: string;
  }>(
    e,
    `SELECT s.item, a.email, s.role, s.created
     FROM shares s
     JOIN items i ON i.id = s.item
     JOIN accounts a ON a.id = s.recipient
     WHERE i.account = ? AND a.enabled = 1
     ORDER BY a.email COLLATE NOCASE ASC`,
    u.id,
  );
  const map = new Map<string, ShareRecipient[]>();
  for (const r of rows) {
    const list = map.get(r.item) || [];
    list.push({ email: r.email, role: r.role, created: r.created });
    map.set(r.item, list);
  }
  return map;
}

/**
 * Returns every active item shared with `u` (direct grants plus non-trashed
 * descendants of shared folders), with strict checks that owner accounts are
 * enabled and no ancestor of any directly shared item is trashed.
 */
export async function listSharedWithMe(
  e: Env,
  u: Account,
): Promise<SharedItemView[]> {
  const grants = await all<{
    item: string;
    role: ShareRole;
    ownerEmail: string;
  }>(
    e,
    `SELECT s.item, s.role, owner.email AS ownerEmail
     FROM shares s
     JOIN items i ON i.id = s.item
     JOIN accounts owner ON owner.id = i.account
     WHERE s.recipient = ? AND i.trashed = 0 AND owner.enabled = 1`,
    u.id,
  );
  if (!grants.length) return [];

  // Load all active items for every distinct owner who has shared with `u`.
  const rootRows = await all<Item>(
    e,
    `SELECT * FROM items
     WHERE account IN (
       SELECT DISTINCT i.account FROM shares s
       JOIN items i ON i.id = s.item
       JOIN accounts owner ON owner.id = i.account
       WHERE s.recipient = ? AND i.trashed = 0 AND owner.enabled = 1
     ) AND trashed = 0
     ORDER BY updated DESC, id ASC`,
    u.id,
  );

  const byId = new Map<string, Item>();
  const byParent = new Map<string, Item[]>();
  for (const row of rootRows) {
    byId.set(row.id, row);
    const list = byParent.get(row.parent) || [];
    list.push(row);
    byParent.set(row.parent, list);
  }

  // Verify every ancestor of a granted item is also active (not trashed).
  const isAncestorChainActive = (item: Item) => {
    const seen = new Set<string>([item.id]);
    let p = item.parent;
    while (p && seen.size < 64) {
      if (seen.has(p)) return false;
      seen.add(p);
      const anc = byId.get(p);
      if (!anc || anc.trashed || anc.kind !== "folder" || anc.account !== item.account) {
        return false;
      }
      p = anc.parent;
    }
    return !p;
  };

  const grantById = new Map<string, { role: ShareRole; ownerEmail: string }>();
  for (const g of grants) {
    const item = byId.get(g.item);
    if (!item || !isAncestorChainActive(item)) continue;
    const prev = grantById.get(g.item);
    if (!prev || ROLE_RANK[g.role] > ROLE_RANK[prev.role]) {
      grantById.set(g.item, { role: g.role, ownerEmail: g.ownerEmail });
    }
  }

  // Determine which granted items are top-level in the recipient's view
  // (i.e. none of their ancestors is ALSO directly granted to this recipient).
  const out = new Map<string, SharedItemView>();
  const addSubtree = (
    rootItem: Item,
    role: ShareRole,
    ownerEmail: string,
    isTopRoot: boolean,
  ) => {
    const mergeRole = (existing: SharedItemView | undefined, next: ShareRole) =>
      existing && ROLE_RANK[existing.role] > ROLE_RANK[next] ? existing.role : next;

    const stack: Array<{ item: Item; role: ShareRole; sharedRoot: boolean; viewParent: string }> = [
      {
        item: rootItem,
        role,
        sharedRoot: isTopRoot,
        viewParent: isTopRoot ? "" : rootItem.parent,
      },
    ];
    const visited = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (visited.has(cur.item.id)) continue;
      visited.add(cur.item.id);
      const effectiveRole = mergeRole(out.get(cur.item.id), cur.role);
      const existing = out.get(cur.item.id);
      out.set(cur.item.id, {
        item: cur.item,
        role: effectiveRole,
        ownerEmail,
        sharedRoot: existing ? existing.sharedRoot && cur.sharedRoot : cur.sharedRoot,
        viewParent: existing && !existing.sharedRoot ? existing.viewParent : cur.viewParent,
      });
      if (cur.item.kind === "folder") {
        for (const child of byParent.get(cur.item.id) || []) {
          const direct = grantById.get(child.id);
          const childRole =
            direct && ROLE_RANK[direct.role] > ROLE_RANK[effectiveRole]
              ? direct.role
              : effectiveRole;
          stack.push({
            item: child,
            role: childRole,
            sharedRoot: false,
            viewParent: cur.item.id,
          });
        }
      }
    }
  };

  for (const [id, grant] of grantById.entries()) {
    const item = byId.get(id)!;
    // Check if an ancestor is also directly granted.
    let ancestorGranted = false;
    let p = item.parent;
    while (p) {
      if (grantById.has(p)) {
        ancestorGranted = true;
        break;
      }
      p = byId.get(p)?.parent || "";
    }
    if (!ancestorGranted) {
      addSubtree(item, grant.role, grant.ownerEmail, true);
    }
  }

  return [...out.values()];
}

// ---------- Web Drive share management endpoints ----------

export async function shareEndpoints(
  r: Request,
  e: Env,
  u: Account,
  path: string,
) {
  if (path === "/api/shares/add") {
    const body = await input<{
      item: string;
      email: string;
      role?: ShareRole;
    }>(r, 8192);
    check(
      typeof body.item === "string" &&
        typeof body.email === "string" &&
        body.email.trim().length > 0 &&
        body.email.trim().length <= 320,
      400,
      "Enter a valid email address.",
    );
    const role: ShareRole = body.role === "editor" ? "editor" : "viewer";
    const email = body.email.trim().toLowerCase();

    const item = await sql(
      e,
      "SELECT * FROM items WHERE id = ? AND account = ? AND trashed = 0",
      body.item,
      u.id,
    ).first<Item>();
    check(item, 404, "Item unavailable.");
    check(
      item.owner !== "system:pr-artifacts",
      400,
      "The PR artifacts archive cannot be shared directly.",
    );

    const recipient = await sql(
      e,
      "SELECT id, email FROM accounts WHERE LOWER(email) = ? AND enabled = 1",
      email,
    ).first<{ id: string; email: string }>();
    check(
      recipient,
      404,
      "No active Whagons Drive account found for that email.",
    );
    check(recipient.id !== u.id, 400, "You already own this item.");

    const created = iso();
    await sql(
      e,
      `INSERT INTO shares(item, recipient, role, granted_by, created)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(item, recipient) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, created = excluded.created`,
      item.id,
      recipient.id,
      role,
      u.id,
      created,
    ).run();

    return json({ email: recipient.email, role, created });
  }

  if (path === "/api/shares/remove") {
    const body = await input<{ item: string; email?: string }>(r, 8192);
    check(typeof body.item === "string" && body.item.length > 0);
    const item = await sql(
      e,
      "SELECT id, account FROM items WHERE id = ?",
      body.item,
    ).first<{ id: string; account: string }>();
    check(item, 404, "Item unavailable.");

    if (item.account === u.id) {
      check(
        typeof body.email === "string" && body.email.trim().length > 0,
        400,
        "Specify the recipient email to remove.",
      );
      const target = await sql(
        e,
        "SELECT id FROM accounts WHERE LOWER(email) = ?",
        body.email.trim().toLowerCase(),
      ).first<{ id: string }>();
      if (target) {
        await sql(
          e,
          "DELETE FROM shares WHERE item = ? AND recipient = ?",
          item.id,
          target.id,
        ).run();
      }
      return ok();
    }

    // Non-owner can only remove themselves ("Leave share").
    const res = await sql(
      e,
      "DELETE FROM shares WHERE item = ? AND recipient = ?",
      item.id,
      u.id,
    ).run();
    check(res.meta.changes > 0, 404, "Item unavailable.");
    return ok();
  }

  throw new HttpError(404, "Not found.");
}
