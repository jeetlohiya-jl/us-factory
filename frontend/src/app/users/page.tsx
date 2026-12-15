"use client";
import { Fragment, useCallback, useEffect, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { useMe } from "@/lib/useMe";
import { FACTORY_MODULES, FALCON_MODULES, USER_MODULES } from "@/lib/types";
import type { AppUser, ModuleKey, Permissions, UserCreateInput } from "@/lib/types";
import { MODULE_NAMES } from "@/lib/terms";

const MODULE_LABELS: Record<ModuleKey, string> = {
  inward_vehicle_inspection: MODULE_NAMES.inward_vehicle_inspection,
  inward_qc: MODULE_NAMES.inward_qc,
  rm_qr_generation: MODULE_NAMES.rm_qr_generation,
  rm_storage: MODULE_NAMES.rm_storage,
  material_consumption: MODULE_NAMES.material_consumption,
  production: MODULE_NAMES.production,
  ipqc: MODULE_NAMES.ipqc,
  rqc: MODULE_NAMES.rqc,
  fg_qr_generation: MODULE_NAMES.fg_qr_generation,
  fg_storage: MODULE_NAMES.fg_storage,
  customer_shipment: MODULE_NAMES.customer_shipment,
  shipment_picking: MODULE_NAMES.shipment_picking,
  outward_vehicle_inspection: MODULE_NAMES.outward_vehicle_inspection,
  machine_downtime: MODULE_NAMES.machine_downtime,
  // Factory (independent of Falcon -- migration 0047).
  goods_receipt: MODULE_NAMES.goods_receipt,
  factory_rm_storage: MODULE_NAMES.rm_storage,
  factory_material_consumption: MODULE_NAMES.material_consumption,
  factory_production: MODULE_NAMES.production,
  factory_rqc_fg_qr: MODULE_NAMES.rqc_fg_qr,
  factory_fg_storage: MODULE_NAMES.fg_storage,
  factory_goods_outward: MODULE_NAMES.goods_outward,
  inventory: MODULE_NAMES.inventory,
  shift_record: MODULE_NAMES.shift_record,
  inventory_update_stock: MODULE_NAMES.inventory_update_stock,
};

const PRODUCT_GROUPS: { title: string; modules: ModuleKey[] }[] = [
  { title: "Factory", modules: FACTORY_MODULES },
  { title: "Falcon", modules: FALCON_MODULES },
];

const ACTIONS: { key: keyof Permissions; label: string }[] = [
  { key: "can_view", label: "View" },
  { key: "can_create", label: "Create" },
  { key: "can_edit", label: "Edit" },
  { key: "can_delete", label: "Delete" },
  { key: "can_approve", label: "Approve" },
  { key: "can_fill_section", label: "Fill Section" },
];

const BLANK_PERMS: Permissions = {
  can_view: true, can_create: false, can_edit: false, can_delete: false, can_approve: false, can_fill_section: false,
};

function blankPermissionMap(): Record<ModuleKey, Permissions> {
  return Object.fromEntries(USER_MODULES.map((m) => [m, { ...BLANK_PERMS }])) as Record<ModuleKey, Permissions>;
}

/** Shared View/Create/Edit/Delete/Approve/Fill Section checkbox grid, one
 * row per module -- used both in the Add User form and inline per-user
 * editing below, so the two never drift out of sync visually. */
/**
 * Factory and Falcon are independent working units with separate
 * permissions, so the matrix is split into one section per product. Each
 * section has a "Full access" checkbox (every module, every action in that
 * product), each module row keeps its own select-all checkbox, and every
 * individual checkbox still works on its own afterwards -- tick Full
 * access, then untick whatever this person shouldn't have.
 */
/** Modules that are a single on/off switch, not a full View/Create/Edit/... set: only the one listed action means anything. */
const SINGLE_ACTION: Partial<Record<ModuleKey, keyof Permissions>> = { inventory_update_stock: "can_edit" };
function actionsFor(module: ModuleKey) {
  const only = SINGLE_ACTION[module];
  return only ? ACTIONS.filter((a) => a.key === only) : ACTIONS;
}

function PermissionMatrix({
  value, onChange, disabled,
}: {
  value: Record<ModuleKey, Permissions>;
  onChange: (module: ModuleKey, key: keyof Permissions, checked: boolean) => void;
  disabled?: boolean;
}) {
  function toggleModule(module: ModuleKey, checked: boolean) {
    for (const a of actionsFor(module)) onChange(module, a.key, checked);
  }
  function toggleProduct(modules: ModuleKey[], checked: boolean) {
    for (const m of modules) toggleModule(m, checked);
  }

  return (
    <div style={{ display: "grid", gap: 16 }}>
      {PRODUCT_GROUPS.map((group) => {
        const cells = group.modules.flatMap((m) => actionsFor(m).map((a) => value[m]?.[a.key] ?? false));
        const allOn = cells.every(Boolean);
        const someOn = cells.some(Boolean);
        return (
          <div key={group.title} className="card card-flush" style={{ overflowX: "auto" }}>
            <table className="data">
              <thead>
                <tr>
                  <th colSpan={ACTIONS.length + 1} style={{ fontSize: 13 }}>
                    <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: disabled ? "default" : "pointer" }}>
                      <input
                        type="checkbox"
                        disabled={disabled}
                        checked={allOn}
                        ref={(el) => { if (el) el.indeterminate = !allOn && someOn; }}
                        onChange={(e) => toggleProduct(group.modules, e.target.checked)}
                        title={`Full access to every ${group.title} module`}
                      />
                      <span style={{ fontFamily: "var(--serif)", fontSize: 16, textTransform: "none", letterSpacing: 0 }}>{group.title}</span>
                      <span style={{ fontWeight: 500, textTransform: "none", letterSpacing: 0, color: "var(--ink-50)" }}>— Full access</span>
                    </label>
                  </th>
                </tr>
                <tr>
                  <th>Module</th>
                  {ACTIONS.map((a) => <th key={a.key} style={{ textAlign: "center" }}>{a.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {group.modules.map((module) => {
                  const perms = value[module] || BLANK_PERMS;
                  const modAll = actionsFor(module).every((a) => perms[a.key]);
                  const modSome = actionsFor(module).some((a) => perms[a.key]);
                  const single = SINGLE_ACTION[module];
                  return (
                    <tr key={module}>
                      <td>
                        <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: disabled ? "default" : "pointer" }}>
                          <input
                            type="checkbox"
                            disabled={disabled}
                            checked={modAll}
                            ref={(el) => { if (el) el.indeterminate = !modAll && modSome; }}
                            onChange={(e) => toggleModule(module, e.target.checked)}
                            title="Select/clear all permissions for this module"
                          />
                          {MODULE_LABELS[module]}
                          {single && <span style={{ fontWeight: 500, color: "var(--ink-50)" }}>(tick Edit to allow)</span>}
                        </label>
                      </td>
                      {ACTIONS.map((a) => (
                        <td key={a.key} style={{ textAlign: "center" }}>
                          {single && a.key !== single ? <span style={{ color: "var(--ink-30, #bbb)" }}>—</span> : <input
                            type="checkbox"
                            disabled={disabled}
                            checked={perms[a.key]}
                            onChange={(e) => onChange(module, a.key, e.target.checked)}
                          />}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

export default function UsersPage() {
  const me = useMe();
  const [users, setUsers] = useState<AppUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showAddForm, setShowAddForm] = useState(false);
  const [newEmail, setNewEmail] = useState("");
  const [newFullName, setNewFullName] = useState("");
  const [newIsAdmin, setNewIsAdmin] = useState(false);
  const [newPerms, setNewPerms] = useState<Record<ModuleKey, Permissions>>(blankPermissionMap());
  const [saving, setSaving] = useState(false);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editPerms, setEditPerms] = useState<Record<ModuleKey, Permissions>>(blankPermissionMap());
  const [editSaving, setEditSaving] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setUsers(await api.users());
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to load users");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  if (me && !me.is_admin) {
    return (
      <div className="card" style={{ padding: 24 }}>
        <h1>Users</h1>
        <div className="desc">You need admin access to manage users. Ask an existing admin to grant it.</div>
      </div>
    );
  }

  async function handleAdd() {
    const email = newEmail.trim().toLowerCase();
    const full_name = newFullName.trim();
    if (!email || !email.includes("@") || !full_name) return;
    setSaving(true);
    setError(null);
    try {
      const payload: UserCreateInput = { email, full_name, is_admin: newIsAdmin, permissions: newPerms };
      await api.createUser(payload);
      setNewEmail("");
      setNewFullName("");
      setNewIsAdmin(false);
      setNewPerms(blankPermissionMap());
      setShowAddForm(false);
      refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to add user");
    } finally {
      setSaving(false);
    }
  }

  function startEdit(u: AppUser) {
    setExpandedId(expandedId === u.id ? null : u.id);
    setEditPerms(u.permissions);
  }

  async function saveEditPerms(u: AppUser) {
    setEditSaving(true);
    setError(null);
    try {
      await api.updateUser(u.id, { permissions: editPerms });
      setExpandedId(null);
      refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to update permissions");
    } finally {
      setEditSaving(false);
    }
  }

  async function toggleActive(u: AppUser) {
    setError(null);
    try {
      await api.updateUser(u.id, { is_active: !u.is_active });
      refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to update user");
    }
  }

  async function toggleAdmin(u: AppUser) {
    setError(null);
    try {
      await api.updateUser(u.id, { is_admin: !u.is_admin });
      refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Failed to update user");
    }
  }

  return (
    <>
      <div className="page-head2">
        <div>
          <h1>Users</h1>
          <div className="desc">
            Add teammates, control which modules they can view/create/edit/delete/approve/fill in, and grant or
            revoke admin access. A new user signs in with Google using the email added here — their account links
            up automatically on first sign-in.
          </div>
        </div>
        <button className="btn btn-primary" onClick={() => setShowAddForm((s) => !s)}>
          {showAddForm ? "Cancel" : "+ Add User"}
        </button>
      </div>

      {error && <div className="error-banner">{error}</div>}

      {showAddForm && (
        <div className="card" style={{ marginBottom: 20, padding: 18 }}>
          <div className="section-label">Add User</div>
          <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap", marginBottom: 14 }}>
            <div className="field" style={{ flex: 1, minWidth: 220 }}>
              <label>Full Name</label>
              <input value={newFullName} placeholder="e.g. Priya Sharma" onChange={(e) => setNewFullName(e.target.value)} />
            </div>
            <div className="field" style={{ flex: 1, minWidth: 240 }}>
              <label>Email</label>
              <input type="email" value={newEmail} placeholder="name@gocirkla.com" onChange={(e) => setNewEmail(e.target.value)} />
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5, paddingBottom: 8 }}>
              <input type="checkbox" checked={newIsAdmin} onChange={(e) => setNewIsAdmin(e.target.checked)} />
              Admin (can manage users)
            </label>
          </div>
          <div className="section-label" style={{ marginBottom: 8 }}>Module Permissions</div>
          <PermissionMatrix value={newPerms} onChange={(m, k, v) => setNewPerms((p) => ({ ...p, [m]: { ...p[m], [k]: v } }))} />
          <div style={{ marginTop: 14 }}>
            <button
              className="btn btn-primary"
              disabled={saving || !newEmail.trim() || !newFullName.trim()}
              onClick={handleAdd}
            >
              {saving ? "Adding…" : "Add User"}
            </button>
          </div>
        </div>
      )}

      <div className="toolbar">
        <div className="showing-count">{loading ? "Loading…" : `${users.length} user${users.length === 1 ? "" : "s"}`}</div>
      </div>

      <div className="card card-flush">
        <table className="data">
          <thead><tr><th>Name</th><th>Email</th><th>Admin</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {users.length === 0 ? (
              <tr className="empty-row"><td colSpan={5}>{loading ? "Loading…" : "No users yet — add one above."}</td></tr>
            ) : (
              users.map((u) => (
                <Fragment key={u.id}>
                  <tr>
                    <td>{u.full_name}</td>
                    <td className="mono">{u.email}</td>
                    <td>
                      <a style={{ cursor: "pointer", textDecoration: "underline" }} onClick={() => toggleAdmin(u)}>
                        {u.is_admin ? "Yes" : "No"}
                      </a>
                    </td>
                    <td><span className={`badge ${u.is_active ? "accepted" : "draft"}`}>{u.is_active ? "Active" : "Inactive"}</span></td>
                    <td style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                      <a className="btn-tertiary" style={{ cursor: "pointer" }} onClick={() => startEdit(u)}>
                        {expandedId === u.id ? "Close" : "Permissions"}
                      </a>
                      <a className="btn-tertiary" style={{ cursor: "pointer" }} onClick={() => toggleActive(u)}>
                        {u.is_active ? "Deactivate" : "Reactivate"}
                      </a>
                    </td>
                  </tr>
                  {expandedId === u.id && (
                    <tr>
                      <td colSpan={5} style={{ background: "var(--bg-2, #f7f7f5)", padding: 16 }}>
                        <PermissionMatrix
                          value={editPerms}
                          onChange={(m, k, v) => setEditPerms((p) => ({ ...p, [m]: { ...p[m], [k]: v } }))}
                        />
                        <div style={{ marginTop: 12 }}>
                          <button className="btn btn-primary" disabled={editSaving} onClick={() => saveEditPerms(u)}>
                            {editSaving ? "Saving…" : "Save Permissions"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
