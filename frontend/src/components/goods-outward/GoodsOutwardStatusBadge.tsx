import type { GoodsOutwardStatus } from "@/lib/types";

/** Goods Outward status (migration 0130). The first three follow the pallet scans automatically; the last two are set by hand. */
export const GO_STATUS_LABEL: Record<GoodsOutwardStatus, string> = {
  pending: "Pending",
  pickup_in_process: "Pickup in Process",
  pickup_complete: "Container Loaded",
  out_for_delivery: "Out for Delivery",
  delivered: "Delivered",
};

const CLASS: Record<GoodsOutwardStatus, string> = {
  pending: "draft",
  pickup_in_process: "partial",
  pickup_complete: "approved",
  out_for_delivery: "transit",
  delivered: "delivered",
};

/** The manual moves allowed from a status (same rules as customer_shipment_service.set_manual_status). */
export const GO_MANUAL_NEXT: Partial<Record<GoodsOutwardStatus, { to: "pickup_complete" | "out_for_delivery" | "delivered"; label: string }[]>> = {
  pickup_complete: [{ to: "out_for_delivery", label: "Out for Delivery" }],
  // Once a container is Out for Delivery it does not go back to Container Loaded -- except by an admin (see goManualNext).
  out_for_delivery: [{ to: "delivered", label: "Delivered" }],
  delivered: [{ to: "out_for_delivery", label: "Out for Delivery" }],
};

/** The moves a user may make from a status: GO_MANUAL_NEXT, plus -- for an admin only -- Out for Delivery -> Container Loaded. */
export function goManualNext(status: GoodsOutwardStatus | string, isAdmin: boolean): { to: "pickup_complete" | "out_for_delivery" | "delivered"; label: string }[] {
  const base = GO_MANUAL_NEXT[status as GoodsOutwardStatus] || [];
  return isAdmin && status === "out_for_delivery" ? [...base, { to: "pickup_complete", label: "Container Loaded" }] : base;
}

export default function GoodsOutwardStatusBadge({ status }: { status: GoodsOutwardStatus | string }) {
  const s = (status in GO_STATUS_LABEL ? status : "pending") as GoodsOutwardStatus;
  return <span className={`badge ${CLASS[s]}`}>{GO_STATUS_LABEL[s]}</span>;
}

/**
 * The status shown as a badge that is itself the control: it opens a short list (the current status plus the moves allowed from it)
 * and applies the choice straight away. With no moves allowed, or for a user without edit rights, use GoodsOutwardStatusBadge.
 */
export function GoodsOutwardStatusSelect({
  status,
  busy,
  isAdmin,
  onChange,
}: {
  status: GoodsOutwardStatus | string;
  busy?: boolean;
  isAdmin?: boolean;
  onChange: (to: "pickup_complete" | "out_for_delivery" | "delivered") => void;
}) {
  const s = (status in GO_STATUS_LABEL ? status : "pending") as GoodsOutwardStatus;
  const next = goManualNext(s, !!isAdmin);
  return (
    <span className={`badge ${CLASS[s]} badge-select`}>
      <select
        value={s}
        disabled={busy}
        aria-label="Status"
        onChange={(e) => {
          const to = e.target.value as GoodsOutwardStatus;
          if (to !== s) onChange(to as "pickup_complete" | "out_for_delivery" | "delivered");
        }}
      >
        <option value={s}>{busy ? "Updating…" : GO_STATUS_LABEL[s]}</option>
        {next.map((o) => (
          <option key={o.to} value={o.to}>{GO_STATUS_LABEL[o.to]}</option>
        ))}
      </select>
    </span>
  );
}
