"""The RAM guard inside a container with a memory limit: the free memory it
sees is what is left under the limit when that is less than the machine's.

    python -m pytest -q test_memory.py
"""

import types

import pytest

import memory

GB = 1024**3


@pytest.fixture
def machine(monkeypatch):
    """A machine with 64 GB, 40 of them free."""
    monkeypatch.setattr(
        memory.psutil,
        "virtual_memory",
        lambda: types.SimpleNamespace(total=64 * GB, available=40 * GB),
    )


def _cgroup(tmp_path, monkeypatch, limit, current, inactive_file):
    (tmp_path / "memory.max").write_text(f"{limit}\n")
    (tmp_path / "memory.current").write_text(f"{current}\n")
    (tmp_path / "memory.stat").write_text(f"anon 1\ninactive_file {inactive_file}\nactive_file 2\n")
    monkeypatch.setattr(memory, "_CGROUP", tmp_path)


def test_a_container_limit_bounds_the_free_memory(machine, tmp_path, monkeypatch):
    _cgroup(tmp_path, monkeypatch, 8 * GB, 7 * GB, 1 * GB)
    assert memory.free_ram_mb() == 2 * 1024
    assert memory._total_ram_mb() == 8 * 1024


def test_a_container_full_up_to_its_limit_has_no_headroom(machine, tmp_path, monkeypatch):
    _cgroup(tmp_path, monkeypatch, 8 * GB, 8 * GB, 0)
    monkeypatch.setattr(memory, "MIN_FREE_RAM_MB", 1000)
    monkeypatch.setattr(memory, "MIN_FREE_VRAM_MB", 0)
    assert memory.free_ram_mb() == 0
    assert memory.has_memory_headroom() is False


def test_the_machine_counts_when_it_has_less_free_than_the_limit(machine, tmp_path, monkeypatch):
    _cgroup(tmp_path, monkeypatch, 100 * GB, 1 * GB, 0)
    assert memory.free_ram_mb() == 40 * 1024
    assert memory._total_ram_mb() == 64 * 1024


def test_no_limit_means_the_machine(machine, tmp_path, monkeypatch):
    (tmp_path / "memory.max").write_text("max\n")
    monkeypatch.setattr(memory, "_CGROUP", tmp_path)
    assert memory.free_ram_mb() == 40 * 1024
    monkeypatch.setattr(memory, "_CGROUP", tmp_path / "missing")
    assert memory.free_ram_mb() == 40 * 1024
    assert memory._total_ram_mb() == 64 * 1024
