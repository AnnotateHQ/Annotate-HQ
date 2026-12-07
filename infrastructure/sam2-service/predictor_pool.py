"""The pool of SAM2 image predictors that click-to-segment sessions lease.

A predictor stores a session's image embedding. When the embedding is already
computed, a click is answered at once; otherwise the whole frame is embedded
again (tens of seconds on a CPU). Predictors share the loaded model weights,
so an extra predictor costs an embedding rather than a model.
"""

from __future__ import annotations

import logging
import os
import time
from threading import Lock

import memory
import model_loading
from image_utils import decode_image, get_image_hash

logger = logging.getLogger(__name__)

predictor_pool: list[dict] = []
predictor_pool_lock = Lock()

session_predictor_map: dict[str, int] = {}
session_predictor_map_lock = Lock()

# How long an idle session keeps its own predictor, that is, how long a user
# can pause and still get instant clicks. On a CPU one segmentation can take
# tens of seconds, so with a short lease two users clicking in turn would each
# pay for a full embedding at every turn.
IMAGE_SESSION_TTL_SECONDS = int(os.environ.get("SAM2_IMAGE_SESSION_TTL", "600"))

# How long a session's predictor is reserved for that session: the whole
# lease, so a session promised its embedding for IMAGE_SESSION_TTL_SECONDS
# keeps it that long. Reclaiming can only take a predictor whose session has
# already outlived its lease; under real memory pressure a new session gets a
# fast "busy, retry" instead of another session's warm cache.
PREDICTOR_MIN_HOLD_SECONDS = int(
    os.environ.get("SAM2_PREDICTOR_MIN_HOLD", str(IMAGE_SESSION_TTL_SECONDS))
)

# How long a computed embedding stays usable for the same image on the same
# predictor: as long as the lease, since the image hash already proves the
# embedding matches the frame, and nothing is freed when it expires.
CACHE_TTL_SECONDS = IMAGE_SESSION_TTL_SECONDS

# The maximum number of image predictors the pool keeps for one base model
# (about 16 MB of GPU memory each). Idle predictors are reused first. At this
# limit, an idle predictor is reclaimed as under memory pressure, and a new
# session is told to retry while every predictor is in use.
MAX_IMAGE_PREDICTORS = int(os.environ.get("SAM2_MAX_IMAGE_PREDICTORS", "48"))


def is_predictor_cache_valid(predictor_entry: dict, image_hash: str) -> bool:
    if predictor_entry is None:
        return False
    cached_hash = predictor_entry.get("image_hash")
    cached_timestamp = predictor_entry.get("timestamp")
    if cached_hash is None or cached_timestamp is None:
        return False
    if cached_hash != image_hash:
        return False
    if time.time() - cached_timestamp > CACHE_TTL_SECONDS:
        return False
    return True


def ensure_embedding(
    predictor_entry: dict,
    image_data: str,
    session_id: str = "",
    image_hash: str | None = None,
    decoded=None,
) -> bool:
    """Make the predictor embed THIS image, and return whether it already had.

    This is the only place that may call set_image on a pooled predictor, so
    that the image and the record of which image it is always change together.
    An entry that advertised a frame it no longer had would answer a later
    click on that frame from the wrong embedding.

    The caller must have acquired predictor_entry["lock"], which makes the
    update of image and hash atomic for anyone else reading the hash.
    """
    if image_hash is None:
        image_hash = get_image_hash(image_data)
    if is_predictor_cache_valid(predictor_entry, image_hash):
        logger.info(f"[{session_id[:8]}] Using cached embedding")
        return True
    # Already decoded when the session was given its predictor
    # (routes_segment._acquire_predictor).
    image = decoded if decoded is not None else decode_image(image_data)
    logger.info(f"[{session_id[:8]}] Setting new image: {getattr(image, 'shape', '?')}")
    predictor_entry["predictor"].set_image(image)
    predictor_entry["image_hash"] = image_hash
    predictor_entry["timestamp"] = time.time()
    return False


def _make_predictor(base_model: str, session_id: str, now: float) -> dict | None:
    """Return a new pooled predictor entry, or None if one cannot be built."""
    try:
        from sam2.sam2_image_predictor import SAM2ImagePredictor

        return {
            "predictor": SAM2ImagePredictor(model_loading.loaded("image", base_model)),
            "lock": Lock(),
            "image_hash": None,
            "timestamp": None,
            "session_id": session_id,
            "last_access": now,
            "base_model": base_model,
        }
    except Exception as e:  # noqa: BLE001 logged; the pool goes on without a new predictor
        logger.error(f"Failed to create new predictor: {e}")
        return None


def get_or_create_predictor_for_session(
    session_id: str, base_model: str = "large", wanted_hash: str | None = None
) -> tuple:
    """Lease this session a predictor, preferring one that already has its frame.

    ``wanted_hash`` is the hash of the image about to be segmented. Knowing it
    here, rather than only later in ensure_embedding, lets a free predictor go
    back to the session whose frame it still has, instead of to whichever
    session asks next.
    """
    current_time = time.time()

    with session_predictor_map_lock:
        if session_id in session_predictor_map:
            idx = session_predictor_map[session_id]
            with predictor_pool_lock:
                if (
                    idx < len(predictor_pool)
                    and predictor_pool[idx].get("base_model", "large") == base_model
                ):
                    predictor_pool[idx]["last_access"] = current_time
                    return idx, predictor_pool[idx]
            # Stale index, or the session's base model changed: drop the mapping
            # and assign a predictor of the requested base below.
            session_predictor_map.pop(session_id, None)

        # Cleanup expired sessions
        expired_sessions = []
        for sid, idx in session_predictor_map.items():
            with predictor_pool_lock:
                if idx < len(predictor_pool):
                    entry = predictor_pool[idx]
                    if current_time - entry.get("last_access", 0) > IMAGE_SESSION_TTL_SECONDS:
                        expired_sessions.append(sid)
        for sid in expired_sessions:
            logger.info(f"Releasing predictor from expired session: {sid}")
            del session_predictor_map[sid]

        with predictor_pool_lock:
            assigned_indices = set(session_predictor_map.values())

            # Every free predictor that could serve this caller at all.
            free = []
            for idx, entry in enumerate(predictor_pool):
                if idx in assigned_indices:
                    continue
                if entry.get("base_model", "large") != base_model:
                    continue
                # An unassigned predictor may still be computing: when a request
                # runs longer than its session's idle TTL, the mapping is removed
                # while its thread is still inside the model. Skipping such a
                # predictor keeps the new caller from waiting behind a long
                # inference for an embedding it would replace anyway. This is an
                # optimization, not a correctness guard: ensure_embedding is what
                # makes sharing safe.
                entry_lock = entry.get("lock")
                if entry_lock is not None and entry_lock.locked():
                    continue
                free.append((idx, entry))

            # FIRST: a free predictor that already has this exact frame. The
            # editor ends a session after each object, so between objects a
            # warm predictor sits free with the frame still embedded. Giving it
            # to someone segmenting another image would make its last user
            # re-embed a frame that was already in memory. The match is exact
            # because the hash covers the whole payload.
            chosen = None
            if wanted_hash:
                for idx, entry in free:
                    if is_predictor_cache_valid(entry, wanted_hash):
                        chosen = (idx, entry)
                        logger.info(
                            f"Session {session_id[:8]} takes predictor {idx} back: it still "
                            f"has the frame being segmented"
                        )
                        break

            # SECOND: a free predictor that nobody has used for a whole lease.
            # Its embedding has expired (CACHE_TTL_SECONDS), so taking it costs
            # nobody a cached embedding, and the pool does not grow.
            if chosen is None:
                idle = [
                    (idx, entry)
                    for idx, entry in free
                    if current_time - entry.get("last_access", 0) > IMAGE_SESSION_TTL_SECONDS
                ]
                if idle:
                    chosen = min(idle, key=lambda pair: pair[1].get("last_access", 0))

            # THIRD: a new predictor, while memory allows and the pool has room.
            # This comes before taking another session's warm predictor: both
            # cost this caller one embedding, but taking a warm one also costs
            # its previous user the embedding they had.
            at_cap = (
                sum(1 for e in predictor_pool if e.get("base_model", "large") == base_model)
                >= MAX_IMAGE_PREDICTORS
            )
            if chosen is None and not at_cap and memory.has_memory_headroom():
                fresh = _make_predictor(base_model, session_id, current_time)
                if fresh is not None:
                    predictor_pool.append(fresh)
                    new_idx = len(predictor_pool) - 1
                    session_predictor_map[session_id] = new_idx
                    logger.info(
                        f"Created predictor {new_idx} for session {session_id[:8]} "
                        f"(pool {len(predictor_pool)}, RAM {memory.free_ram_mb():.0f}MB free)"
                    )
                    return new_idx, fresh

            # FOURTH: any free predictor, least recently used first: its
            # previous user is the least likely to come back for its embedding.
            if chosen is None and free:
                chosen = min(free, key=lambda pair: pair[1].get("last_access", 0))

            if chosen is not None:
                idx, entry = chosen
                session_predictor_map[session_id] = idx
                entry["session_id"] = session_id
                entry["last_access"] = current_time
                # Keep the predictor's embedding. It depends only on the image,
                # not on the session, and because the hash covers the whole
                # payload, a match means exactly the features this caller would
                # compute. Clearing it would force a re-embed for every object
                # after the first on a frame, since the editor opens one session
                # per object. What must not pass between sessions is a lease,
                # and the steps above respect leases.
                logger.info(f"Assigned predictor {idx} to session {session_id[:8]}")
                return idx, entry

            # Nothing free, and no room to grow the pool (memory, or its size).
            # The only source left is a predictor whose session has outlived its
            # lease.
            if at_cap or not memory.has_memory_headroom():
                # Reclaim a predictor idle for longer than the minimum lease
                # (PREDICTOR_MIN_HOLD_SECONDS) rather than refuse this caller,
                # so an abandoned tab does not keep a predictor reserved while
                # an active user is refused. A predictor used more recently is
                # not taken: taking one from a user who clicked seconds ago
                # would turn several users into a round robin where every
                # request re-embeds.
                candidates = []
                for sid, idx in session_predictor_map.items():
                    if sid == session_id or idx >= len(predictor_pool):
                        continue
                    other = predictor_pool[idx]
                    if other.get("base_model", "large") != base_model:
                        continue  # a predictor of the wrong model is no use here
                    if current_time - other.get("last_access", 0) < PREDICTOR_MIN_HOLD_SECONDS:
                        continue  # somebody is actively working with this one
                    # Skip a predictor that is computing right now. This is an
                    # optimization, not a correctness guarantee: the segment
                    # handlers acquire the entry lock after this function
                    # returns, so a predictor about to be locked looks free here.
                    # ensure_embedding writes the image and its hash together
                    # under that lock, so the worst a lost race costs is a
                    # redundant re-embed, never a mask from the wrong frame.
                    entry_lock = other.get("lock")
                    if entry_lock is not None and entry_lock.locked():
                        continue
                    candidates.append((other.get("last_access", 0), sid, idx))
                if candidates:
                    _, victim_sid, victim_idx = min(candidates)
                    logger.info(
                        f"Low memory: reclaiming predictor {victim_idx} from session "
                        f"{victim_sid[:8]} (idle "
                        f"{current_time - predictor_pool[victim_idx].get('last_access', 0):.0f}s) "
                        f"for session {session_id[:8]}"
                    )
                    del session_predictor_map[victim_sid]
                    entry = predictor_pool[victim_idx]
                    # The new owner must not be told its frame is cached because
                    # of someone else's embedding.
                    entry["image_hash"] = None
                    entry["timestamp"] = None
                    entry["session_id"] = session_id
                    entry["last_access"] = current_time
                    session_predictor_map[session_id] = victim_idx
                    return victim_idx, entry
                why = (
                    f"Image predictor pool full ({MAX_IMAGE_PREDICTORS})"
                    if at_cap
                    else f"Low memory (VRAM {memory.free_vram_mb():.0f}MB / RAM {memory.free_ram_mb():.0f}MB free)"
                )
                logger.warning(f"{why}: refusing new image predictor for session {session_id}")
                return None, None
            return None, None


def release(session_id: str) -> int | None:
    """End a session's lease and return the index of the predictor it had, or
    None."""
    with session_predictor_map_lock:
        return session_predictor_map.pop(session_id, None)


def active_sessions() -> int:
    with session_predictor_map_lock:
        return len(session_predictor_map)


def has_lease(session_id: str, base_model: str | None = None) -> bool:
    """Whether the session has a predictor leased, of ``base_model`` when one is
    named."""
    with session_predictor_map_lock:
        idx = session_predictor_map.get(session_id)
        if idx is None:
            return False
        if base_model is None:
            return True
        with predictor_pool_lock:
            return (
                idx < len(predictor_pool)
                and predictor_pool[idx].get("base_model", "large") == base_model
            )


def pool_size() -> int:
    with predictor_pool_lock:
        return len(predictor_pool)
