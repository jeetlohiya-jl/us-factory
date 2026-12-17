"""
Customer Shipment API -- deliberately narrow. Per spec point 15, list/detail
reads are direct-Supabase from the frontend (see frontend/src/lib/api.ts),
NOT FastAPI GET routes. create/update/delete need the service-role
connection for their atomic multi-table transactions (spec points 14/16)
and the Admin-only + dependency-blocking delete rule.

2026-09-25 -- adds the Packing List pair (PUT .../packing-list, GET
.../packing-list-pdf) for Goods Outward's "Print Packing List": the save
route persists the operator-entered fields, the PDF route is a pure read-
and-render off whatever's currently saved (packing_list_service).
"""
import uuid

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.db import models
from app.api import schemas
from app.api.deps import get_current_user
from app.api import deps
from app.adapters.auth.base import AuthenticatedUser
from app.domain import customer_shipment_service, packing_list_service, sales_order_service
from sqlalchemy.exc import IntegrityError

router = APIRouter(prefix="/api/v1/customer-shipments", tags=["customer-shipment"])

sales_orders_router = APIRouter(prefix="/api/v1/sales-orders", tags=["sales-orders"])

MODULE = "customer_shipment"


def get_perms(current_user: AuthenticatedUser = Depends(get_current_user), db: Session = Depends(get_db)) -> models.ModulePermission:
    # Admin gets full access to every module -- see deps.effective_permission.
    return deps.effective_permission(db, current_user.user_id, MODULE)


def require(action: str):
    def _dep(perm: models.ModulePermission = Depends(get_perms)):
        if not getattr(perm, f"can_{action}", False):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=f"You do not have permission to {action} this record.")
        return perm
    return _dep


@router.post("", response_model=schemas.CustomerShipmentCreateOut)
def create(
    body: schemas.CustomerShipmentCreateIn,
    db: Session = Depends(get_db),
    current_user: AuthenticatedUser = Depends(get_current_user),
    _perm=Depends(require("create")),
):
    if not body.customer or not body.customer.strip():
        raise HTTPException(status_code=422, detail="Customer / Recipient is required.")
    if not body.shipment_number or not body.shipment_number.strip():
        raise HTTPException(status_code=422, detail="Shipment Number is required.")
    valid_items = [li for li in body.line_items if li.pallets_required > 0]
    if not valid_items:
        raise HTTPException(status_code=422, detail="At least one line item with a SKU, Version and pallet quantity is required.")

    try:
        customer_shipment_service.check_fg_availability(db, [li.model_dump() for li in valid_items])
        shipment = customer_shipment_service.create_customer_shipment(
            db,
            customer=body.customer.strip(),
            shipment_number=body.shipment_number.strip(),
            line_items=[li.model_dump() for li in valid_items],
            actor_user_id=current_user.user_id,
        )
        db.commit()
    except customer_shipment_service.FgAvailabilityError as e:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(e))
    except IntegrityError as e:
        db.rollback()
        if "customer_shipments_shipment_number_key" in str(e.orig):
            raise HTTPException(status_code=409, detail=f'Shipment Number "{body.shipment_number.strip()}" already exists.')
        raise HTTPException(status_code=409, detail="Could not save this Customer Shipment (a unique value conflicted).")
    db.refresh(shipment)

    return schemas.CustomerShipmentCreateOut(
        id=shipment.id,
        shipment_number=shipment.shipment_number,
        container_number=shipment.container_number,
        customer=shipment.customer,
        line_items=[
            schemas.CustomerShipmentLineItemOut(
                id=li.id,
                sku_code=li.sku_code_snapshot,
                sku_version=li.sku_version_snapshot,
                pallets_required=li.pallets_required,
                pcs=li.pcs, pcs_per_sleeve=li.pcs_per_sleeve,
                production_runs=[
                    schemas.LinkedProductionRunOut(
                        id=link.production_run.id, run_number=link.production_run.run_number,
                        total_fg_pallets=link.production_run.total_fg_pallets,
                    )
                    for link in li.production_run_links if link.production_run
                ],
            )
            for li in shipment.line_items
        ],
    )


@router.put("/{shipment_id}", response_model=schemas.CustomerShipmentCreateOut)
def update(
    shipment_id: uuid.UUID,
    body: schemas.CustomerShipmentUpdateIn,
    db: Session = Depends(get_db),
    _perm=Depends(require("edit")),
):
    """
    2026-09-24 -- Goods Outward Edit. Same atomic-transaction shape as
    create above, via customer_shipment_service.update_customer_shipment:
    diffs line_items by id (see that function's docstring), blocking
    (409) the instant any change would touch a line item that already has
    real FG pallets picked against it (customer_shipment_service.
    blocked_line_item_edit_reason) -- checked before anything is written,
    so a blocked request never leaves a partial edit applied.
    """
    shipment = db.query(models.CustomerShipment).filter(models.CustomerShipment.id == shipment_id).first()
    if not shipment:
        raise HTTPException(status_code=404, detail="Customer Shipment not found")

    if not body.customer or not body.customer.strip():
        raise HTTPException(status_code=422, detail="Customer / Recipient is required.")
    if not body.shipment_number or not body.shipment_number.strip():
        raise HTTPException(status_code=422, detail="Shipment Number is required.")
    valid_items = [li for li in body.line_items if li.pallets_required > 0]
    if not valid_items:
        raise HTTPException(status_code=422, detail="At least one line item with a SKU, Version and pallet quantity is required.")

    try:
        customer_shipment_service.check_fg_availability(db, [li.model_dump() for li in valid_items], exclude_shipment_id=shipment.id)
        customer_shipment_service.update_customer_shipment(
            db,
            shipment,
            customer=body.customer.strip(),
            shipment_number=body.shipment_number.strip(),
            line_items=[li.model_dump() for li in valid_items],
        )
        db.commit()
    except customer_shipment_service.CustomerShipmentEditBlocked as e:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(e))
    except customer_shipment_service.FgAvailabilityError as e:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(e))
    except IntegrityError as e:
        db.rollback()
        if "customer_shipments_shipment_number_key" in str(e.orig):
            raise HTTPException(status_code=409, detail=f'Shipment Number "{body.shipment_number.strip()}" already exists.')
        raise HTTPException(status_code=409, detail="Could not save this Customer Shipment (a unique value conflicted).")
    db.refresh(shipment)

    return schemas.CustomerShipmentCreateOut(
        id=shipment.id,
        shipment_number=shipment.shipment_number,
        container_number=shipment.container_number,
        customer=shipment.customer,
        line_items=[
            schemas.CustomerShipmentLineItemOut(
                id=li.id,
                sku_code=li.sku_code_snapshot,
                sku_version=li.sku_version_snapshot,
                pallets_required=li.pallets_required,
                pcs=li.pcs, pcs_per_sleeve=li.pcs_per_sleeve,
                production_runs=[
                    schemas.LinkedProductionRunOut(
                        id=link.production_run.id, run_number=link.production_run.run_number,
                        total_fg_pallets=link.production_run.total_fg_pallets,
                    )
                    for link in li.production_run_links if link.production_run
                ],
            )
            for li in shipment.line_items
        ],
    )


@router.put("/{shipment_id}/status", response_model=schemas.CustomerShipmentStatusOut)
def set_status(
    shipment_id: uuid.UUID,
    body: schemas.CustomerShipmentStatusIn,
    db: Session = Depends(get_db),
    current_user: AuthenticatedUser = Depends(get_current_user),
    _perm=Depends(require("edit")),
):
    """2026-12-15 -- Goods Outward status. Pending / Pickup in Process / Container Loaded are automatic (they follow the pallet
    scans); this sets the manual ones: Out for Delivery and Delivered, and steps back from them. Delivered marks the shipment's
    pallets as shipped."""
    shipment = db.query(models.CustomerShipment).filter(models.CustomerShipment.id == shipment_id).first()
    if not shipment:
        raise HTTPException(status_code=404, detail="Customer Shipment not found")
    if body.status == "pickup_complete":
        # Out for Delivery / Delivered only follow Container Loaded; going BACK to Container Loaded is an admin correction.
        actor = db.query(models.AppUser).filter(models.AppUser.id == current_user.user_id).first()
        if not actor or not actor.is_admin:
            raise HTTPException(status_code=403, detail="Only an admin can move a record back to Container Loaded.")
    try:
        customer_shipment_service.set_manual_status(db, shipment, body.status, actor_user_id=current_user.user_id)
    except customer_shipment_service.StatusError as e:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(e))
    db.commit()
    return schemas.CustomerShipmentStatusOut(id=shipment.id, status=shipment.status)


def _get_shipment(db: Session, shipment_id) -> models.CustomerShipment:
    shipment = db.query(models.CustomerShipment).filter(models.CustomerShipment.id == shipment_id).first()
    if not shipment:
        raise HTTPException(status_code=404, detail="Customer Shipment not found")
    return shipment


def _get_sales_order(db: Session, so_id) -> models.SalesOrder:
    so = db.query(models.SalesOrder).filter(models.SalesOrder.id == so_id).first()
    if not so:
        raise HTTPException(status_code=404, detail="Sales order not found")
    return so


@sales_orders_router.post("", response_model=schemas.SalesOrderOut, status_code=201)
def create_sales_order(body: schemas.SalesOrderCreateIn, db: Session = Depends(get_db), _perm=Depends(require("create"))):
    """A sales order typed in by hand (any customer); Zoho sales orders arrive by the sync."""
    try:
        so = sales_order_service.create_sales_order(
            db, customer=body.customer, number=body.sales_order_number, customer_po=body.customer_po, po_date=body.po_date,
            lines=[l.model_dump() for l in body.lines])
    except sales_order_service.SalesOrderError as e:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(e))
    db.commit()
    return schemas.SalesOrderOut(id=so.id, sales_order_number=so.sales_order_number, customer=so.customer)


@sales_orders_router.post("/{sales_order_id}/new-shipment", response_model=schemas.SalesOrderShipmentOut, status_code=201)
def new_shipment_for_remaining(
    sales_order_id: uuid.UUID, body: schemas.NewShipmentForSalesOrderIn, db: Session = Depends(get_db),
    current_user: AuthenticatedUser = Depends(get_current_user), _perm=Depends(require("create")),
):
    """Another Goods Outward record (another packing list) for the trays of this sales order not on any record yet."""
    so = _get_sales_order(db, sales_order_id)
    try:
        shipment = sales_order_service.create_shipment_for_remaining(db, so, shipment_number=body.shipment_number, actor_user_id=current_user.user_id)
    except sales_order_service.SalesOrderError as e:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(e))
    db.commit()
    return schemas.SalesOrderShipmentOut(id=shipment.id, shipment_number=shipment.shipment_number, container_number=shipment.container_number)


@router.post("/{shipment_id}/sales-orders", response_model=schemas.SalesOrderAddOut)
def add_sales_order(shipment_id: uuid.UUID, body: schemas.SalesOrderAddIn, db: Session = Depends(get_db), _perm=Depends(require("edit"))):
    shipment = _get_shipment(db, shipment_id)
    so = _get_sales_order(db, body.sales_order_id)
    try:
        result = sales_order_service.add_sales_order_to_shipment(db, shipment, so)
    except sales_order_service.SalesOrderError as e:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(e))
    db.commit()
    return schemas.SalesOrderAddOut(**result)


@router.delete("/{shipment_id}/sales-orders/{sales_order_id}", status_code=204)
def remove_sales_order(shipment_id: uuid.UUID, sales_order_id: uuid.UUID, db: Session = Depends(get_db), _perm=Depends(require("edit"))):
    shipment = _get_shipment(db, shipment_id)
    so = _get_sales_order(db, sales_order_id)
    try:
        sales_order_service.remove_sales_order_from_shipment(db, shipment, so)
    except sales_order_service.SalesOrderError as e:
        db.rollback()
        raise HTTPException(status_code=409, detail=str(e))
    db.commit()


@router.put("/{shipment_id}/packing-list", status_code=204)
def save_packing_list(
    shipment_id: uuid.UUID,
    body: schemas.PackingListSaveIn,
    db: Session = Depends(get_db),
    _perm=Depends(require("edit")),
):
    """Saves the packing-list-specific fields (PO No./PO Date/PI No./Ship
    To + each line item's UOM/Total Combo) so a later reprint needs no
    re-entry -- see packing_list_service.save_packing_list_fields. Called
    right before GET .../packing-list-pdf by the "Create Packing List"
    step on Goods Outward's detail panel."""
    shipment = db.query(models.CustomerShipment).filter(models.CustomerShipment.id == shipment_id).first()
    if not shipment:
        raise HTTPException(status_code=404, detail="Customer Shipment not found")

    packing_list_service.save_packing_list_fields(
        db, shipment,
        po_number=body.po_number, po_date=body.po_date, pi_number=body.pi_number,
        ship_to_address=body.ship_to_address, trailer_number=body.trailer_number,
        line_items=[li.model_dump() for li in body.line_items],
    )
    db.commit()
    return None


@router.get("/{shipment_id}/packing-list-pdf")
def download_packing_list(
    shipment_id: uuid.UUID,
    db: Session = Depends(get_db),
    _perm=Depends(require("view")),
):
    """Renders the currently-saved packing-list fields into Cirkla's exact
    Packing List document (packing_list_service.generate_packing_list_pdf).
    Pure read -- call PUT .../packing-list first to persist any changes."""
    shipment = db.query(models.CustomerShipment).filter(models.CustomerShipment.id == shipment_id).first()
    if not shipment:
        raise HTTPException(status_code=404, detail="Customer Shipment not found")

    pdf_bytes = packing_list_service.generate_packing_list_pdf(db, shipment)
    filename = f"Packing_List_{shipment.shipment_number}.pdf"
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.post("/{shipment_id}/packing-list-preview")
def preview_packing_list(
    shipment_id: uuid.UUID,
    body: schemas.PackingListSaveIn,
    db: Session = Depends(get_db),
    _perm=Depends(require("view")),
):
    """"View" on the Print Packing List panel: renders the packing list from the values currently typed in the form
    WITHOUT saving anything. The fields are applied inside this request's transaction only so the normal renderer can read
    them, and the transaction is rolled back before returning -- nothing (shipment fields, line items, SKU versions) is
    persisted. The PDF is returned inline so the browser shows it instead of downloading it."""
    shipment = db.query(models.CustomerShipment).filter(models.CustomerShipment.id == shipment_id).first()
    if not shipment:
        raise HTTPException(status_code=404, detail="Customer Shipment not found")
    try:
        packing_list_service.save_packing_list_fields(
            db, shipment,
            po_number=body.po_number, po_date=body.po_date, pi_number=body.pi_number,
            ship_to_address=body.ship_to_address, trailer_number=body.trailer_number,
            line_items=[li.model_dump() for li in body.line_items],
        )
        pdf_bytes = packing_list_service.generate_packing_list_pdf(db, shipment)
    finally:
        db.rollback()
    filename = f"Packing_List_{shipment.shipment_number}.pdf"
    return Response(content=pdf_bytes, media_type="application/pdf",
                    headers={"Content-Disposition": f'inline; filename="{filename}"'})


@router.delete("/{shipment_id}", status_code=204)
def delete(
    shipment_id: uuid.UUID,
    db: Session = Depends(get_db),
    _perm=Depends(require("delete")),
):
    shipment = db.query(models.CustomerShipment).filter(models.CustomerShipment.id == shipment_id).first()
    if not shipment:
        raise HTTPException(status_code=404, detail="Customer Shipment not found")

    reason = customer_shipment_service.blocked_delete_reason(db, shipment)
    if reason:
        raise HTTPException(status_code=409, detail=reason)

    customer_shipment_service.delete_customer_shipment(db, shipment)
    db.commit()
