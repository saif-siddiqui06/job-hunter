"""Saved reusable email templates (templates.json) per user."""
import uuid

from services.history import utc_now
from services.storage import data_path, locked, read_json, write_json

MAX_TEMPLATES = 40
VALID_CATEGORIES = ("outreach", "application", "follow_up", "referral", "reply", "other")


def _path():
    return data_path("templates.json")


def list_templates():
    items = read_json(_path(), [])
    return items if isinstance(items, list) else []


def add_template(title, subject, body, category="outreach"):
    clean_title = " ".join((title or "").split())[:80]
    clean_subject = " ".join((subject or "").split())[:200]
    clean_body = (body or "").replace("\r\n", "\n").strip()[:20000]
    clean_cat = category if category in VALID_CATEGORIES else "other"
    if not clean_title:
        raise ValueError("Give the template a short name.")
    if not clean_subject and not clean_body:
        raise ValueError("Template needs a subject or message.")

    record = {
        "id": uuid.uuid4().hex[:10],
        "title": clean_title,
        "subject": clean_subject,
        "body": clean_body,
        "category": clean_cat,
        "created_at": utc_now(),
    }
    with locked():
        items = list_templates()
        items.insert(0, record)
        write_json(_path(), items[:MAX_TEMPLATES])
    return record


def delete_template(template_id):
    with locked():
        items = [item for item in list_templates() if item.get("id") != template_id]
        write_json(_path(), items)
    return items
