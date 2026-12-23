import { useEffect, useState } from "react";
import { supabase } from "./supabaseClient";
import { CATEGORY_LABELS } from "./terms";

export interface CategoryRow { key: string; label: string; is_system: boolean; is_active: boolean }

// Keys the Setup > SKUs / Vendors pickers already list (or that are stages of the tray family, not materials).
const BUILT_IN_PICKER_KEYS = new Set(["tray", "lnp_tray", "fnp_tray", "fgtray", "fg", "film", "pad", "polybag", "cfb", "glue", "corner_protector"]);

let cache: CategoryRow[] | null = null;
let inflight: Promise<CategoryRow[]> | null = null;
const listeners = new Set<() => void>();

/** Merge the Setup > Categories list into the shared label map so every screen resolves labels for new categories. */
function apply(rows: CategoryRow[]) {
  cache = rows;
  for (const r of rows) if (!(r.key in CATEGORY_LABELS)) CATEGORY_LABELS[r.key] = r.label;
  listeners.forEach((l) => l());
}

export function loadCategories(force = false): Promise<CategoryRow[]> {
  if (cache && !force) return Promise.resolve(cache);
  if (inflight && !force) return inflight;
  inflight = (async () => {
    const { data, error } = await supabase.from("categories").select("key,label,is_system,is_active").order("label");
    if (error) throw new Error(error.message);
    apply((data || []) as CategoryRow[]);
    return cache!;
  })().finally(() => { inflight = null; });
  return inflight;
}

export async function addCategory(label: string): Promise<void> {
  const { error } = await supabase.rpc("category_add", { _label: label });
  if (error) throw new Error(error.message);
  await loadCategories(true);
}

export async function setCategoryActive(key: string, active: boolean): Promise<void> {
  const { error } = await supabase.rpc("category_set_active", { _key: key, _active: active });
  if (error) throw new Error(error.message);
  await loadCategories(true);
}

/** Categories for the SKU / Vendor "add" pickers that are not already hard-coded there (Pallets, PPE, Packaging, new ones). */
export function useExtraCategories(): { key: string; label: string }[] {
  const [, bump] = useState(0);
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    loadCategories().catch(() => {});
    return () => { listeners.delete(l); };
  }, []);
  return (cache || []).filter((c) => c.is_active && !BUILT_IN_PICKER_KEYS.has(c.key)).map((c) => ({ key: c.key, label: c.label }));
}

export function useCategories(): CategoryRow[] | null {
  const [, bump] = useState(0);
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    loadCategories().catch(() => {});
    return () => { listeners.delete(l); };
  }, []);
  return cache;
}
