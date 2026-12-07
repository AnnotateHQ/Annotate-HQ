"""Label (annotation ontology) CRUD, scoped to a workspace."""

import uuid

from fastapi import HTTPException
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.annotation import Annotation
from src.models.dataset import Dataset
from src.models.label import Label, LabelType
from src.models.sample import Sample
from src.models.tracking import TrackedObject
from src.models.workspace import Workspace
from src.schemas.label import LabelCreate, LabelUpdate
from src.services import media_words

#: The name of the workspace's free-text label (free_text_label).
FREE_TEXT_NAME = "Free text"
FREE_TEXT_COLOR = "#64748b"


async def list_labels(db: AsyncSession, workspace_id: uuid.UUID) -> list[Label]:
    stmt = (
        select(Label)
        .where(Label.workspace_id == workspace_id)
        .order_by(Label.sort_order, Label.name)
    )
    result = await db.execute(stmt)
    return list(result.scalars().all())


async def get_label(db: AsyncSession, label_id: uuid.UUID) -> Label | None:
    return await db.get(Label, label_id)


async def _assert_name_free(
    db: AsyncSession, workspace_id: uuid.UUID, name: str, label_id: uuid.UUID | None = None
) -> None:
    """Allow one label per name in a workspace, ignoring case (names arrive
    here normalized: one Unicode form, no invisible characters). Two "Car"
    labels could not be told apart in the editor, and an export of them would
    be read back as one. Checked under the workspace's lock, so two tabs
    creating the same name at once do not both pass."""
    await db.execute(select(Workspace.id).where(Workspace.id == workspace_id).with_for_update())
    clash = select(Label.id).where(
        Label.workspace_id == workspace_id, func.lower(Label.name) == name.lower()
    )
    if label_id is not None:
        clash = clash.where(Label.id != label_id)
    if (await db.execute(clash)).first() is not None:
        raise ValueError(f'This workspace already has a label named "{name}".')


async def _next_category_id(db: AsyncSession, workspace_id: uuid.UUID) -> int:
    """A new label's number in COCO files: the workspace's next number, never
    given before, not even to a label that was later deleted."""
    number = (
        await db.execute(
            update(Workspace)
            .where(Workspace.id == workspace_id)
            .values(last_category_id=Workspace.last_category_id + 1)
            .returning(Workspace.last_category_id)
        )
    ).scalar_one_or_none()
    if number is None:
        # The workspace was deleted after the request checked it.
        raise HTTPException(status_code=404, detail="Workspace not found")
    return number


async def free_text_label(db: AsyncSession, workspace_id: uuid.UUID) -> Label:
    """The label for writing any text on a frame.

    Created the first time anyone opens Text mode in a workspace, so it needs
    no manager and is always available. Found by its flag, because it can be
    renamed. Created under the workspace's lock, so two people opening Text
    mode at once create only one. It comes before the other labels in every
    list."""
    await db.execute(select(Workspace.id).where(Workspace.id == workspace_id).with_for_update())
    labels = list(
        (await db.execute(select(Label).where(Label.workspace_id == workspace_id))).scalars()
    )
    for label in labels:
        if label.free_text:
            return label
    taken = {label.name.lower(): label for label in labels}
    name, number = FREE_TEXT_NAME, 1
    while (same := taken.get(name.lower())) is not None:
        if same.label_type == LabelType.text:
            # A manager created a label with that name before anyone opened
            # Text mode.
            same.free_text = True
            await db.flush()
            await db.refresh(same)
            return same
        number += 1
        name = f"{FREE_TEXT_NAME} {number}"
    label = Label(
        workspace_id=workspace_id,
        name=name,
        color=FREE_TEXT_COLOR,
        label_type=LabelType.text,
        sort_order=-1,
        free_text=True,
        category_id=await _next_category_id(db, workspace_id),
    )
    db.add(label)
    await db.flush()
    return label


async def create_label(db: AsyncSession, payload: LabelCreate) -> Label:
    await _assert_name_free(db, payload.workspace_id, payload.name)
    sort_order = payload.sort_order
    if sort_order is None:
        # After the others (the workspace row is locked above), so two labels
        # never share a place and the order does not depend on their names.
        last = (
            await db.execute(
                select(func.max(Label.sort_order)).where(Label.workspace_id == payload.workspace_id)
            )
        ).scalar_one()
        sort_order = 0 if last is None or last < 0 else last + 1
    label = Label(
        workspace_id=payload.workspace_id,
        name=payload.name,
        color=payload.color,
        label_type=LabelType(payload.label_type),
        description=payload.description,
        sort_order=sort_order,
        category_id=await _next_category_id(db, payload.workspace_id),
    )
    db.add(label)
    await db.flush()
    await db.refresh(label)
    return label


async def _words(db: AsyncSession, label: Label) -> media_words.Words:
    """Frames or slices, as the label's workspace names them."""
    workspace = await db.get(Workspace, label.workspace_id)
    return media_words.words(workspace.kind if workspace else None)


async def _fix_order(db: AsyncSession, label: Label) -> None:
    """Labels in the same place are listed by name, so renaming one could move
    it, and the number keys of the editor with it. When the label shares its
    place, every label gets its own place in the order shown now (the
    workspace row is locked by the caller)."""
    labels = await list_labels(db, label.workspace_id)
    if not any(other.id != label.id and other.sort_order == label.sort_order for other in labels):
        return
    place = 0
    for other in labels:
        if other.sort_order < 0:  # Free text stays first.
            continue
        other.sort_order = place
        place += 1


async def update_label(db: AsyncSession, label_id: uuid.UUID, payload: LabelUpdate) -> Label | None:
    label = await db.get(Label, label_id)
    if not label:
        return None
    update_data = payload.model_dump(exclude_unset=True)
    if "name" in update_data:
        await _assert_name_free(db, label.workspace_id, update_data["name"], label.id)
        if "sort_order" not in update_data:
            await _fix_order(db, label)
    if "label_type" in update_data:
        update_data["label_type"] = LabelType(update_data["label_type"])
        if update_data["label_type"] != label.label_type:
            if label.free_text:
                w = await _words(db, label)
                raise ValueError(
                    f"Free text is for writing on {w.frames}, so its type cannot change."
                )
            # A label's type cannot change while annotations use it: shapes
            # drawn with a shape label are not events (nor tags shapes), so
            # exports would list polygons as events and a re-import would drop
            # their outlines. The same applies to objects a run tracked, whose
            # shapes become annotations of the label when accepted. The row is
            # locked before counting, as for a delete, so an annotation saved
            # meanwhile is counted or waits for the change.
            await db.execute(select(Label.id).where(Label.id == label.id).with_for_update())
            used = (
                await db.execute(select(func.count()).where(Annotation.label_id == label.id))
            ).scalar_one()
            if used:
                raise ValueError(
                    f"{used} annotation(s) use this label, so its type cannot change. "
                    "Create a new label instead."
                )
            tracked = (
                await db.execute(select(func.count()).where(TrackedObject.label_id == label.id))
            ).scalar_one()
            if tracked:
                raise ValueError(
                    f"{tracked} tracked object(s) use this label, so its type cannot change. "
                    "Create a new label instead."
                )
    for k, v in update_data.items():
        setattr(label, k, v)
    await db.flush()
    await db.refresh(label)
    return label


async def delete_label(db: AsyncSession, label_id: uuid.UUID) -> bool:
    # Lock the row before counting. Annotations point at their label with a
    # cascading foreign key, so an annotation saved between the count and the
    # delete would be deleted along with the label without notice. The row
    # lock makes the two take turns: a save that comes first is counted (and
    # the delete refused), and one that comes after waits, then finds the
    # label gone and is refused itself (see _validate_label_ownership).
    label = (
        await db.execute(select(Label).where(Label.id == label_id).with_for_update())
    ).scalar_one_or_none()
    if not label:
        return False
    if label.free_text:
        w = await _words(db, label)
        raise ValueError(
            f"Free text is always there for writing on {w.frames}, so it cannot be deleted. "
            "It can be renamed."
        )
    count_stmt = select(func.count()).where(Annotation.label_id == label_id)
    count = (await db.execute(count_stmt)).scalar_one()
    if count > 0:
        raise ValueError(f"Cannot delete label: {count} annotation(s) still reference it.")
    tracked_stmt = select(func.count()).where(TrackedObject.label_id == label_id)
    tracked = (await db.execute(tracked_stmt)).scalar_one()
    if tracked > 0:
        raise ValueError(f"Cannot delete label: {tracked} tracked object(s) still use it.")
    await db.delete(label)
    await db.flush()
    return True


# How many samples the usage summary names: enough for a manager to find the
# work that prevents the label's deletion. The counts cover the rest.
USAGE_SAMPLE_NAMES = 5


async def label_usage(db: AsyncSession, label_id: uuid.UUID) -> dict:
    """How much work uses a label, so a manager knows before deleting it.

    The delete itself refuses any label an annotation still references; this
    answers the same question up front, with where the annotations are.
    """
    annotation_count = (
        await db.execute(select(func.count()).where(Annotation.label_id == label_id))
    ).scalar_one()
    if annotation_count == 0:
        return {"annotation_count": 0, "sample_count": 0, "samples": []}
    per_sample = (
        select(Annotation.sample_id, func.count().label("n"))
        .where(Annotation.label_id == label_id)
        .group_by(Annotation.sample_id)
        .subquery()
    )
    sample_count = (await db.execute(select(func.count()).select_from(per_sample))).scalar_one()
    rows = (
        await db.execute(
            select(Sample.id, Sample.name, Dataset.name, per_sample.c.n)
            .join(per_sample, per_sample.c.sample_id == Sample.id)
            .join(Dataset, Dataset.id == Sample.dataset_id)
            .order_by(per_sample.c.n.desc(), Dataset.name, Sample.name)
            .limit(USAGE_SAMPLE_NAMES)
        )
    ).all()
    return {
        "annotation_count": annotation_count,
        "sample_count": sample_count,
        "samples": [
            {"sample_id": sid, "sample_name": sname, "dataset_name": dname, "annotation_count": n}
            for sid, sname, dname, n in rows
        ],
    }


async def reorder_labels(
    db: AsyncSession, workspace_id: uuid.UUID, label_ids: list[uuid.UUID]
) -> list[Label]:
    stmt = select(Label).where(Label.id.in_(label_ids), Label.workspace_id == workspace_id)
    result = await db.execute(stmt)
    label_map = {lab.id: lab for lab in result.scalars().all()}
    for idx, lid in enumerate(label_ids):
        if lid in label_map:
            label_map[lid].sort_order = idx
    await db.flush()
    # Query again so the server-set ``updated_at`` (expired on the updated
    # rows) is loaded now. Otherwise serializing the response would load it
    # lazily during synchronous Pydantic validation and raise MissingGreenlet.
    refreshed = await db.execute(
        select(Label)
        .where(Label.workspace_id == workspace_id)
        .order_by(Label.sort_order, Label.name)
    )
    return list(refreshed.scalars().all())
