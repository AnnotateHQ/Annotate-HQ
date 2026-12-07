"""The whole truth table for who sees every annotator's layer.

One pure function decides this, and the routes exercise only the handful of
combinations a test scenario happens to produce. It is small enough to state
exhaustively, so the table below is the specification rather than a sample of
it: every combination of sample roles, with and without superuser.

The rule the rest follows from: having an annotator assignment means "work
blind", and that beats any privilege the same person has elsewhere. An owner
who assigns themselves as an annotator has chosen to annotate, and letting
their org role reveal the other layers would quietly destroy the independence
that inter-rater agreement is computed from.
"""

import pytest

from src.services.access import roles_can_see_all_layers

# (roles, is_superuser) -> sees every layer
TABLE = [
    # Nobody in particular: no role, no privilege, nothing to see.
    (set(), False, False),
    # An unassigned superuser is a platform operator, not a rater.
    (set(), True, True),
    # Acting as an annotator is the blinding condition.
    ({"annotator"}, False, False),
    ({"annotator"}, True, False),
    ({"annotator", "manager"}, False, False),
    ({"annotator", "manager"}, True, False),
    # Reviewing is the job of comparing layers, so it lifts the blind, even for
    # someone who also annotates this sample.
    ({"reviewer"}, False, True),
    ({"reviewer"}, True, True),
    ({"annotator", "reviewer"}, False, True),
    ({"annotator", "reviewer"}, True, True),
    ({"annotator", "reviewer", "manager"}, False, True),
    # Managing without annotating means overseeing the work.
    ({"manager"}, False, True),
    ({"manager"}, True, True),
    ({"reviewer", "manager"}, False, True),
]


@pytest.mark.parametrize(("roles", "is_superuser", "expected"), TABLE)
def test_who_sees_every_layer(roles, is_superuser, expected):
    assert roles_can_see_all_layers(roles, is_superuser=is_superuser) is expected


def test_an_annotator_assignment_outranks_every_privilege():
    """Stated on its own because it is the counter-intuitive half of the rule.

    Everything that normally grants sight of all layers is powerless here: an
    annotator assignment blinds a manager, a superuser, and both together.
    """
    for extra in ({"manager"}, set()):
        for is_superuser in (True, False):
            assert (
                roles_can_see_all_layers({"annotator"} | extra, is_superuser=is_superuser) is False
            )


def test_reviewing_lifts_the_blind_even_while_annotating():
    """The one way to have an annotator assignment and still see everything.

    Someone reviewing a sample they also annotated is adjudicating rather than
    contributing an independent opinion, so blinding them would only stop them
    doing the job they were assigned.
    """
    assert roles_can_see_all_layers({"annotator", "reviewer"}, is_superuser=False) is True


def test_the_function_does_not_consume_the_set_it_is_given():
    """Callers pass roles they already resolved and go on using them."""
    roles = {"annotator"}
    roles_can_see_all_layers(roles, is_superuser=False)
    assert roles == {"annotator"}
