"""Shared request-schema building blocks."""

import re
import unicodedata
from typing import Annotated, Any, ClassVar, Literal

from fastapi import Path
from pydantic import BaseModel, BeforeValidator, Field, model_validator

# Postgres INTEGER cap. Rejecting bigger values at the schema keeps the failure
# a 422 naming the offending field instead of a driver error surfacing as a 500.
MAX_INT32 = 2**31 - 1

# JSON has no NaN/Infinity but Python's parser accepts them anyway; anything
# headed for a JSONB column must refuse them or the INSERT fails with a 500.
FiniteFloat = Annotated[float, Field(allow_inf_nan=False)]

# A coordinate in the annotation space, which is 720 high and as wide as the
# picture's aspect ratio makes it (about 29,000 for the widest video accepted).
# Values far beyond that are never real shapes, and a huge finite number such
# as 1e200 would break the area computed for exports.
Coordinate = Annotated[float, Field(allow_inf_nan=False, ge=-1_000_000, le=1_000_000)]

# Characters that display as nothing or reorder the text around them:
# zero-width spaces and stray joiners (see _drop_stray_joiners), the byte-order
# mark, and the bidirectional controls. In a name they can make one that looks
# empty (and that nobody can type back to confirm its deletion), or one that
# reads differently from what is stored ("evil.exe" shown as "exe.live").
# Also the control characters other than tab, line feed and carriage return
# (an escape sequence also moves the cursor of a terminal showing a log), and
# the other format characters that display as nothing: the soft hyphen, the
# Mongolian vowel separator, the invisible mathematical operators, the
# deprecated format controls and the interlinear annotation marks. Tag
# characters are dropped outside the flag emoji they spell (_drop_stray_tags).
_INVISIBLE = dict.fromkeys(
    [
        *map(
            ord,
            "\u200b\u2060\ufeff\u200e\u200f\u061c"
            "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069",
        ),
        *range(0x00, 0x09),
        0x0B,
        0x0C,
        *range(0x0E, 0x20),
        *range(0x7F, 0xA0),
        0xAD,
        0x180E,
        *range(0x2061, 0x2065),
        *range(0x206A, 0x2070),
        *range(0xFFF9, 0xFFFC),
    ]
)
_ZWNJ, _ZWJ = "\u200c", "\u200d"
_TAG = re.compile("[\U000e0000-\U000e007f]")
# A subdivision flag: a black flag, the region's code in tag letters, and the
# cancel tag (England, Scotland, Wales).
_TAG_FLAG = re.compile("\U0001f3f4[\U000e0020-\U000e007e]+\U000e007f")
# Scripts whose letters join or combine, where a joiner between two of them
# changes how they are drawn (a Persian keyboard types the non-joiner, and a
# word spelled with it is another word without it). In Latin, Greek or
# Cyrillic it changes nothing visible and would only allow look-alike names.
_JOINING_SCRIPTS = frozenset(
    {
        "ARABIC",
        "SYRIAC",
        "NKO",
        "MONGOLIAN",
        "DEVANAGARI",
        "BENGALI",
        "GURMUKHI",
        "GUJARATI",
        "ORIYA",
        "TAMIL",
        "TELUGU",
        "KANNADA",
        "MALAYALAM",
        "SINHALA",
    }
)


def _joins_here(ch: str) -> bool:
    """Return whether ``ch`` is a letter or mark of a script in _JOINING_SCRIPTS."""
    return (
        unicodedata.category(ch)[0] in "LM"
        and unicodedata.name(ch, "").split(" ", 1)[0] in _JOINING_SCRIPTS
    )


def _is_symbol(ch: str) -> bool:
    return unicodedata.category(ch) in ("So", "Sk")


def _keeps(text: str, i: int) -> bool:
    """Return whether the joiner at ``i`` changes what is drawn.

    It does between two letters of a joining script, and (for the zero-width
    joiner) between two emoji or symbols, which it combines into one (woman
    plus staff of Aesculapius makes a health worker; man, woman and girl make
    a family)."""
    if i == 0 or i == len(text) - 1:
        return False
    before, after = text[i - 1], text[i + 1]
    if _joins_here(before) and _joins_here(after):
        return True
    if text[i] == _ZWJ:
        j = i - 1
        while j > 0 and text[j] in "\ufe0e\ufe0f":  # skip text/emoji style selectors
            j -= 1
        return _is_symbol(text[j]) and _is_symbol(after)
    return False


def _drop_stray_joiners(text: str) -> str:
    """Remove zero-width joiners and non-joiners, except where they change
    what is drawn (see _keeps)."""
    if _ZWNJ not in text and _ZWJ not in text:
        return text
    return "".join(ch for i, ch in enumerate(text) if ch not in (_ZWNJ, _ZWJ) or _keeps(text, i))


def _drop_stray_tags(text: str) -> str:
    """Remove tag characters, except in the subdivision flags they spell."""
    if not _TAG.search(text):
        return text
    kept, start = [], 0
    for flag in _TAG_FLAG.finditer(text):
        kept += [_TAG.sub("", text[start : flag.start()]), flag.group()]
        start = flag.end()
    kept.append(_TAG.sub("", text[start:]))
    return "".join(kept)


def clean_text(value: Any) -> Any:
    """Normalise text for storage.

    The text is put in one Unicode form (NFC, so two spellings of "e" with an
    accent give the same name), without invisible or reordering characters
    and without spaces at either end. A joiner that changes what is drawn is
    kept: in an emoji made of several, and in a Persian word. Tabs and line
    breaks are kept (see clean_name for names)."""
    if not isinstance(value, str):
        return value
    text = unicodedata.normalize("NFC", value).translate(_INVISIBLE)
    return _drop_stray_tags(_drop_stray_joiners(text)).strip()


#: Line breaks and tabs: a comment or a description may have them, a name
#: never does.
_LINE_BREAKS = re.compile(r"[\t\n\r\u2028\u2029]+")


def clean_name(value: Any) -> Any:
    """clean_text for a name, which is refused if it has a line break or a
    tab: a name is shown on one line, and written as one cell or one line in
    the exports."""
    text = clean_text(value)
    if isinstance(text, str) and _LINE_BREAKS.search(text):
        raise ValueError("A name cannot contain line breaks or tabs.")
    return text


def one_line(value: Any) -> Any:
    """clean_text, with each run of line breaks and tabs made one space: for a
    name passed on as it is stored (a sample's or a label's), which may have
    been saved before clean_name refused them."""
    text = clean_text(value)
    return _LINE_BREAKS.sub(" ", text) if isinstance(text, str) else text


#: A short text, cleaned (clean_text) before its length is checked: one that
#: is empty once cleaned (spaces only, zero-width characters only) is refused
#: as an empty one is.
CleanStr = Annotated[str, BeforeValidator(clean_text)]

#: A name: cleaned as CleanStr, and refused with a line break or a tab.
NameStr = Annotated[str, BeforeValidator(clean_name)]

#: A stored name passed on: cleaned, its line breaks and tabs made spaces.
OneLineStr = Annotated[str, BeforeValidator(one_line)]

#: A description, cleaned, at most as long as its column.
Description = Annotated[str, Field(max_length=2000), BeforeValidator(clean_text)]

#: The caller's own password, asked again before something that cannot be
#: undone or that changes who may do what.
Password = Annotated[str, Field(min_length=1, max_length=128)]
#: The same, where it may be left out: the route then replies that it is
#: required.
OptionalPassword = Annotated[str, Field(max_length=128)] | None
#: A password being set. The other rules are in validate_password_strength.
NewPassword = Annotated[str, Field(min_length=12, max_length=128)]


class RejectNulls(BaseModel):
    """Base for update schemas: an explicit ``null`` for a field the database
    requires is a 422 naming that field.

    The update routes apply every field that was sent, so without this check
    such a null would reach the database or a type conversion and fail with a
    500. Leaving the field out still means "unchanged"."""

    _required_fields: ClassVar[tuple[str, ...]] = ()

    @model_validator(mode="before")
    @classmethod
    def _no_nulls(cls, data: Any) -> Any:
        if isinstance(data, dict):
            nulls = [f for f in cls._required_fields if f in data and data[f] is None]
            if nulls:
                raise ValueError(f"{', '.join(nulls)} cannot be null")
        return data


#: How a sample's final set is built: shapes and events combined, keeping
#: what more than half the annotators covered, all of them, or any.
OverlapRule = Literal["majority", "intersection", "union"]

#: A picture sent on to the AI service, base64-encoded.
FrameB64 = Annotated[str, Field(max_length=8_000_000)]

# Fine-tuned model and detector ids are uuid strings generated by the AI
# service, which refuses any other format where it builds file paths from
# them. The same format is required here so that this protection does not
# depend on a single check.
MODEL_ID_PATTERN = r"^[0-9a-fA-F-]{1,64}$"
ModelId = Annotated[str, Path(pattern=MODEL_ID_PATTERN)]
# Training and propagation job ids are generated by the AI service too. The
# pattern stops a path segment from adding anything else to the URL
# forwarded there.
JobId = Annotated[str, Path(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")]


class DetailResponse(BaseModel):
    """A response that only states what was done."""

    detail: str
