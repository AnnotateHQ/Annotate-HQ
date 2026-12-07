"""The words messages use for what a dataset contains. A video has frames,
numbered from 0 as they are stored. A CT scan has slices, numbered from 1 as
radiology numbers them: stored frame N is slice N + 1. Only the words and the
number shown change; what is stored stays the same. The editor names them the
same way (frontend/src/lib/frameNaming.ts).

No database access: the caller passes the dataset, or its kind.
"""

from typing import NamedTuple

from src.models.dataset import MediaKind


class Words(NamedTuple):
    frame: str
    frames: str
    Frame: str
    #: What contains them.
    video: str
    Video: str
    #: One range of frames in a sample made of several, as the samples table
    #: names it.
    clip: str
    clips: str
    #: The number shown for stored frame 0.
    first: int

    def show(self, frame: int) -> int:
        """The number people see for a stored frame."""
        return frame + self.first


VIDEO = Words("frame", "frames", "Frame", "video", "Video", "clip", "clips", 0)
SCAN = Words("slice", "slices", "Slice", "scan", "Scan", "slice range", "slice ranges", 1)


def words(of: object) -> Words:
    """The words for a dataset (anything with a ``media_kind``), or for a kind
    (for example a workspace's). Anything that is not a CT scan uses the video
    words."""
    kind = getattr(of, "media_kind", of)
    return SCAN if kind == MediaKind.ct else VIDEO
