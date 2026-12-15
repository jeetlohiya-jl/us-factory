import type { GoodsOutwardStatus } from "@/lib/types";

/** Goods Outward status (migration 0130). The first three follow the pallet scans automatically; the last two are set by hand. */
export const GO_STATUS_LABEL: Record<GoodsOutwardStatus, string> = {
  pending: "Pending",
  pickup_in_process: "Pickup in Process",
  pickup_complete: "Pickup complete",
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
  out_for_delivery: [
    { to: "delivered", label: "Delivered" },
    { to: "pickup_complete", label: "Back to Pickup complete" },
  ],
  delivered: [{ to: "out_for_delivery", label: "Back to Out for Delivery" }],
};

export default function GoodsOutwardStatusBadge({ status }: { status: GoodsOutwardStatus | string }) {
  const s = (status in GO_STATUS_LABEL ? status : "pending") as GoodsOutwardStatus;
  return <span className={`badge ${CLASS[s]}`}>{GO_STATUS_LABEL[s]}</span>;
}
