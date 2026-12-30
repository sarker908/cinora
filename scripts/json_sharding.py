#!/usr/bin/env python3
"""Content-addressed JSON sharding based on encoded UTF-8 byte size."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path


DEFAULT_SHARD_BYTES = 1_500_000


def encode_json(value) -> bytes:
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def _write_payload(output_dir: Path, prefix: str, payload: bytes) -> str:
    digest = hashlib.sha256(payload).hexdigest()[:16]
    name = f"{prefix}-{digest}.json"
    output_dir.mkdir(parents=True, exist_ok=True)
    (output_dir / name).write_bytes(payload)
    return name


def _array_payload(encoded_rows) -> bytes:
    return b"[" + b",".join(encoded_rows) + b"]\n"


def write_list_shards(rows, output_dir: Path, prefix: str, max_bytes: int = DEFAULT_SHARD_BYTES):
    """Split records by actual encoded size. A single oversized record gets its own shard."""
    if max_bytes < 1024:
        raise ValueError("Shard byte limit must be at least 1024 bytes.")
    names, batch, batch_bytes = [], [], 3
    for row in rows:
        encoded = json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        next_size = batch_bytes + len(encoded) + (1 if batch else 0)
        if batch and next_size > max_bytes:
            names.append(_write_payload(output_dir, prefix, _array_payload(batch)))
            batch, batch_bytes = [], 3
            next_size = batch_bytes + len(encoded)
        batch.append(encoded)
        batch_bytes = next_size
        if batch_bytes > max_bytes:
            payload = _array_payload(batch)
            print(f"::warning::{prefix} contains one record larger than the {max_bytes:,}-byte shard target ({len(payload):,} bytes); keeping it intact.")
            names.append(_write_payload(output_dir, prefix, payload))
            batch, batch_bytes = [], 3
    if batch:
        names.append(_write_payload(output_dir, prefix, _array_payload(batch)))
    return names


def write_mapping_shards(mapping, output_dir: Path, prefix: str, max_bytes: int = DEFAULT_SHARD_BYTES):
    """Split a mapping into byte-sized JSON object shards without splitting values."""
    if max_bytes < 1024:
        raise ValueError("Shard byte limit must be at least 1024 bytes.")
    names, batch, batch_bytes = [], [], 2
    for key, value in mapping.items():
        encoded_key = json.dumps(str(key), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        encoded_value = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        encoded = encoded_key + b":" + encoded_value
        next_size = batch_bytes + len(encoded) + (1 if batch else 0)
        if batch and next_size > max_bytes:
            payload = b"{" + b",".join(batch) + b"}\n"
            names.append(_write_payload(output_dir, prefix, payload))
            batch, batch_bytes = [], 2
            next_size = batch_bytes + len(encoded)
        batch.append(encoded)
        batch_bytes = next_size
        if batch_bytes > max_bytes:
            payload = b"{" + b",".join(batch) + b"}\n"
            print(f"::warning::{prefix} contains one oversized mapping value ({len(payload):,} bytes); keeping it intact.")
            names.append(_write_payload(output_dir, prefix, payload))
            batch, batch_bytes = [], 2
    if batch:
        names.append(_write_payload(output_dir, prefix, b"{" + b",".join(batch) + b"}\n"))
    return names
