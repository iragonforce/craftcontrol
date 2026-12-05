"""Authenticated, owner-only inventory of coordinated recovery sets."""
from __future__ import annotations

import re

from flask import Blueprint, jsonify

from .dependencies import manager
from ..auth.http import require

backups_api = Blueprint("backups_api", __name__)
BACKUP_ID = re.compile(r"[0-9]{8}T[0-9]{6}\.[0-9]{6}Z\Z")
PUBLIC_FIELDS = ("id", "created_at", "world", "format", "invalid")


@backups_api.get("/api/backups")
@require("backup.manage")
def list_backups():
    service = manager().backup_service
    return jsonify(backups=[
        {key: item[key] for key in PUBLIC_FIELDS if key in item}
        for item in service.list()
        if BACKUP_ID.fullmatch(str(item.get("id", "")))
    ])


@backups_api.get("/api/backups/<identifier>/verify")
@require("backup.manage")
def verify_backup(identifier: str):
    if not BACKUP_ID.fullmatch(identifier):
        return jsonify(error="invalid backup identifier"), 400
    try:
        verified = manager().backup_service.verify(identifier)
    except FileNotFoundError:
        return jsonify(error="backup not found"), 404
    except (ValueError, OSError, KeyError):
        return jsonify(error="backup verification failed"), 422
    return jsonify(ok=verified["ok"], id=identifier)
