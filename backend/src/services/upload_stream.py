"""Reading a dataset's upload as it arrives.

The multipart body is parsed piece by piece and its one file is written
straight into the uploads folder under a temporary name. It is refused as soon
as it turns out not to be a video or a scan, or to be too large, instead of
after all of it has arrived. The route renames an accepted file into place
(stored_upload).
"""

import asyncio
import contextlib
import os
import time
import uuid
from typing import Any

import anyio
from fastapi import HTTPException, Request
from python_multipart.exceptions import MultipartParseError
from python_multipart.multipart import MultipartParser, parse_options_header

from src.config import settings
from src.models.dataset import MediaKind
from src.services import disk_space, media_words
from src.services import scan_service as scan_svc
from src.services.media_validation import sanitize_filename, validate_video_magic
from src.services.stored_upload import remove_quietly

#: The allowed video container extensions (scans are recognised by
#: scan_service).
ALLOWED_EXTENSIONS = {".mp4", ".avi", ".mov", ".mkv", ".webm"}
# Read at import so this stays one module-level number (the tests patch it).
# nginx enforces the same limit in front of the API, generated from the same
# setting, because nginx refuses a body over its own limit before it reaches
# the API.
MAX_UPLOAD_SIZE = settings.max_upload_gb * 1024 * 1024 * 1024

# A file still arriving is written under this prefix, never under the
# "<dataset id>_" one that names a finished upload: everything else that reads
# the uploads folder (reprocess, reset, purge, the worker) looks only for that
# prefix, so a half-written file can never be taken for a video.
_INCOMING_PREFIX = ".incoming-"
# An incoming file left behind by a process killed mid-upload is removed after
# this long without a write; an upload in progress writes every second or so.
_INCOMING_STALE_SECONDS = 6 * 3600
# The form fields that come with the file (the quality, the frame rate): a few
# bytes each.
_MAX_UPLOAD_FIELDS = 4
_MAX_FIELD_BYTES = 1024 * 1024
# Written to disk in pieces of this size, off the event loop.
_WRITE_CHUNK = 1024 * 1024
# Besides the file, a body holds its fields and the form's own lines, a few
# hundred bytes in all. No more than the file's limit plus this is read,
# whatever the parts are (the route refuses a larger stated length unread).
MAX_BODY_EXTRA = 1024 * 1024


def too_large_error() -> HTTPException:
    """The refusal of a file over the upload limit."""
    return HTTPException(
        status_code=413, detail=f"File too large (max {MAX_UPLOAD_SIZE // 1024**3} GB)"
    )


def _decode_field(raw: bytes | bytearray, charset: str) -> str:
    # Decode the same way as Starlette's form parser.
    try:
        return bytes(raw).decode(charset)
    except (UnicodeDecodeError, LookupError):
        return bytes(raw).decode("latin-1")


def _clear_stale_incoming(upload_dir: str) -> None:
    """Remove files left by uploads that were cut off with the process."""
    try:
        names = os.listdir(upload_dir)
    except OSError:
        return
    now = time.time()
    for name in names:
        if not name.startswith(_INCOMING_PREFIX):
            continue
        path = os.path.join(upload_dir, name)
        try:
            if now - os.path.getmtime(path) > _INCOMING_STALE_SECONDS:
                os.unlink(path)
        except OSError:
            pass


def _open_incoming(upload_dir: str) -> tuple[str, Any]:
    """The path of a new file for an arriving upload, and the file, open for
    writing (the caller closes it)."""
    os.makedirs(upload_dir, exist_ok=True)
    _clear_stale_incoming(upload_dir)
    path = os.path.join(upload_dir, f"{_INCOMING_PREFIX}{uuid.uuid4().hex}")
    return path, open(path, "wb")


class StreamedUpload:
    """An upload's body, read as it arrives. Its form fields are kept (a few
    bytes each), and its one file is written straight into the uploads folder
    under a temporary name, then renamed into place once the upload is
    accepted. Nothing is written twice, and no temporary copy needs extra disk
    space.
    """

    def __init__(self) -> None:
        self.fields: dict[str, str] = {}
        self.filename: str | None = None
        self.path: str | None = None
        self.size = 0
        #: A video, or a CT scan (a DICOM zip or file, or a NIfTI file), judged
        #: from the file's name; its first bytes are checked to match.
        self.kind = MediaKind.video

    async def discard(self) -> None:
        """Remove the file unless it was moved into place."""
        if self.path is not None:
            await asyncio.to_thread(remove_quietly, self.path)
            self.path = None


async def receive_body(
    request: Request, workspace_kind: MediaKind | None = None, room: int | None = None
) -> StreamedUpload:
    """Read a multipart upload as it arrives (see StreamedUpload).

    Refused with 400: a malformed body, a part with no name, more than one
    file or more than four fields, a field over 1 MB; a file in a field
    other than "file"; a file name without a video or scan extension, or a file that does not start like one; a file of a
    different kind from the workspace's (a CT scans workspace takes scans, a
    video one takes videos); a body that stops before its end, which, if
    stored, would become a video that fails to process. Refused with 413: a
    file over the size limit, or a body over that limit plus MAX_BODY_EXTRA.
    Refused with 507: a file over ``room`` bytes (disk_space.upload_room).
    Nothing after the form's closing line is read.
    """
    _, params = parse_options_header(request.headers.get("content-type", ""))
    boundary = params.get(b"boundary")
    if not boundary:
        raise HTTPException(status_code=400, detail="Missing boundary in multipart.")
    charset_value = params.get(b"charset", b"utf-8")
    charset = charset_value.decode("latin-1") if isinstance(charset_value, bytes) else charset_value

    # The parser calls these as it reads. What they report is acted on after
    # each piece, outside the parser, so that writing never blocks the event
    # loop.
    events: list[tuple[str, bytes]] = []
    header: dict[str, bytes] = {"name": b"", "value": b""}

    def on_header_field(data: bytes, start: int, end: int) -> None:
        header["name"] += data[start:end]

    def on_header_value(data: bytes, start: int, end: int) -> None:
        header["value"] += data[start:end]

    def on_header_end() -> None:
        if header["name"].lower() == b"content-disposition":
            events.append(("disposition", header["value"]))
        header["name"], header["value"] = b"", b""

    callbacks: Any = {
        "on_part_begin": lambda: events.append(("begin", b"")),
        "on_header_field": on_header_field,
        "on_header_value": on_header_value,
        "on_header_end": on_header_end,
        "on_headers_finished": lambda: events.append(("headers", b"")),
        "on_part_data": lambda data, start, end: events.append(("data", data[start:end])),
        "on_part_end": lambda: events.append(("part_end", b"")),
        "on_end": lambda: events.append(("end", b"")),
    }
    parser = MultipartParser(boundary, callbacks)

    upload = StreamedUpload()
    out: Any = None  # the open file being written
    pending = bytearray()  # file bytes not yet written
    head = bytearray()  # the file's first bytes, for the container check
    checked = False
    disposition = b""
    part_name: str | None = None
    part_is_file = False
    part_kept = False  # a file part named "file": the one that is stored
    field_data = bytearray()
    files = fields = 0
    ended = False

    async def flush() -> None:
        if out is not None and pending:
            # Page-cache writes are usually fast, but a disk saturated by a
            # concurrent transcode can stall them: never on the event loop.
            await asyncio.to_thread(out.write, bytes(pending))
            pending.clear()

    # A video's container is identified by its first 12 bytes, a DICOM file
    # by the marker at byte 128.
    head_needed = 12

    def check_head() -> None:
        if upload.kind == MediaKind.ct:
            name = sanitize_filename(upload.filename or "")
            kind = scan_svc.scan_kind_of(name)
            if kind is None or not scan_svc.scan_head_ok(kind, name, bytes(head)):
                raise HTTPException(
                    status_code=400,
                    detail="The file does not look like a DICOM zip, a .dcm file or a NIfTI file.",
                )
        elif not validate_video_magic(bytes(head[:12])):
            raise HTTPException(
                status_code=400, detail="File does not appear to be a valid video container."
            )

    async def handle(kind: str, data: bytes) -> None:
        nonlocal out, checked, disposition, part_name, part_is_file, part_kept
        nonlocal files, fields, ended, head_needed
        if kind == "begin":
            disposition, part_name, part_is_file, part_kept = b"", None, False, False
            field_data.clear()
        elif kind == "disposition":
            disposition = data
        elif kind == "headers":
            _, options = parse_options_header(disposition)
            if b"name" not in options:
                raise HTTPException(
                    status_code=400,
                    detail='The Content-Disposition header field "name" must be provided.',
                )
            part_name = _decode_field(options[b"name"], charset)
            if b"filename" in options:
                files += 1
                if files > 1:
                    raise HTTPException(
                        status_code=400, detail="Too many files. Maximum number of files is 1."
                    )
                part_is_file = True
                # A file under any other name is not the upload: it is refused
                # before it is read.
                if part_name != "file":
                    raise HTTPException(
                        status_code=400,
                        detail='The file must be sent in the form field named "file".',
                    )
                upload.filename = _decode_field(options[b"filename"], charset)
                safe = sanitize_filename(upload.filename or "video.mp4")
                ext = os.path.splitext(safe)[1]
                is_scan = scan_svc.scan_kind_of(safe) is not None
                if workspace_kind == MediaKind.ct and not is_scan:
                    raise HTTPException(
                        status_code=400,
                        detail="This is a CT scans workspace: upload a DICOM zip, "
                        "a .dcm file or a NIfTI file (.nii or .nii.gz).",
                    )
                if workspace_kind == MediaKind.video and is_scan:
                    raise HTTPException(
                        status_code=400,
                        detail="This is a video workspace: upload a video. "
                        "CT scans go in a CT scans workspace.",
                    )
                if is_scan:
                    upload.kind = MediaKind.ct
                    head_needed = 132
                elif ext.lower() not in ALLOWED_EXTENSIONS:
                    allowed = ", ".join(sorted(ALLOWED_EXTENSIONS))
                    raise HTTPException(
                        status_code=400,
                        detail=f"Unsupported format{f' ({ext})' if ext else ''}. "
                        + (
                            f"Allowed: {allowed}."
                            if workspace_kind == MediaKind.video
                            else f"Allowed: {allowed}, or a CT scan (DICOM .zip or .dcm, "
                            "NIfTI .nii or .nii.gz)."
                        ),
                    )
                upload.path, out = await asyncio.to_thread(_open_incoming, settings.upload_dir)
                part_kept = True
            else:
                fields += 1
                if fields > _MAX_UPLOAD_FIELDS:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Too many fields. Maximum number of fields is {_MAX_UPLOAD_FIELDS}.",
                    )
        elif kind == "data":
            if not part_is_file:
                if len(field_data) + len(data) > _MAX_FIELD_BYTES:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Part exceeded maximum size of {_MAX_FIELD_BYTES // 1024}KB.",
                    )
                field_data.extend(data)
            elif part_kept:
                upload.size += len(data)
                if upload.size > MAX_UPLOAD_SIZE:
                    raise too_large_error()
                if room is not None and upload.size > room:
                    raise disk_space.no_room_error(upload.size)
                if not checked:
                    head.extend(data[: head_needed - len(head)])
                    if len(head) >= head_needed:
                        check_head()
                        checked = True
                pending.extend(data)
                if len(pending) >= _WRITE_CHUNK:
                    await flush()
        elif kind == "part_end":
            if part_kept:
                if not checked:
                    check_head()  # a file shorter than the check
                    checked = True
                await flush()
                await asyncio.to_thread(out.close)
                out = None
            elif not part_is_file and part_name is not None:
                upload.fields[part_name] = _decode_field(field_data, charset)
        elif kind == "end":
            ended = True

    try:
        try:
            received = 0
            async for chunk in request.stream():
                received += len(chunk)
                if received > MAX_UPLOAD_SIZE + MAX_BODY_EXTRA:
                    raise too_large_error()
                parser.write(chunk)
                for kind, data in events:
                    await handle(kind, data)
                events.clear()
                if ended:
                    break  # nothing after the form's closing line is read
            parser.finalize()
            for kind, data in events:
                await handle(kind, data)
            events.clear()
        except MultipartParseError as exc:
            raise HTTPException(status_code=400, detail="The upload is not a valid form.") from exc
        if not ended:
            w = media_words.words(workspace_kind or upload.kind)
            raise HTTPException(
                status_code=400,
                detail=f"The upload stopped before its end. Send the {w.video} again.",
            )
    except BaseException:
        # Refused, cut off (ClientDisconnect), cancelled, or the disk failed:
        # nothing of it is kept. The file is closed first, which Windows
        # requires before a removal. Shielded, because a cancelled request is
        # cancelled again at each later await, which would skip the removal.
        with anyio.CancelScope(shield=True):
            if out is not None:
                with contextlib.suppress(OSError):
                    await asyncio.to_thread(out.close)
            await upload.discard()
        raise
    return upload
