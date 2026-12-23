import { getCurrentProduct } from "./currentProduct";

/**
 * Factory (Gainesville) weighs materials in pounds, so every screen there shows "Lbs" where the system's
 * stored unit code is "Kgs". The stored code stays "Kgs" (it is validated by many database functions and
 * matched by the Zoho sync), and no quantity is converted: this is a display label only. Falcon keeps "Kgs".
 */
export function unitLabel(u: string | null | undefined): string {
  if (u === "Kgs" && getCurrentProduct() === "factory") return "Lbs";
  return u ?? "";
}

/** "Kg / Box" column / field label for the current unit. */
export function kgPerBoxLabel(): string {
  return getCurrentProduct() === "factory" ? "Lb / Box" : "Kg / Box";
}

/** Inventory shows tray counts as Pcs (one tray = one piece), never "Trays". */
export function invUnitLabel(u: string | null | undefined): string {
  return u === "Trays" ? "Pcs" : unitLabel(u);
}
