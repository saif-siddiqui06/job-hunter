"""The sender's profile (name, contact links, background) and stored resume file.

The profile is the only trusted source of facts about the user that the AI may use in an email.
"""
import io
import logging
import os
import re
import secrets

from services.extraction import is_valid_email
from services.history import utc_now
from services.storage import data_path, locked, read_json, write_json

logger = logging.getLogger(__name__)

TEXT_LIMITS = {
    "fullName": 120,
    "email": 254,
    "phone": 40,
    "linkedinUrl": 300,
    "portfolioUrl": 300,
    "headline": 200,
    "location": 120,
    "noticePeriod": 80,
    "currentCtc": 80,
    "expectedCtc": 80,
    "availability": 160,
}
EXPERIENCE_LIMIT = 8000
MAX_RESUMES = 6
MAX_SKILLS = 50
MAX_SKILL_LENGTH = 60
PHONE_PATTERN = re.compile(r"^[0-9+()\-.\s]{6,40}$")
URL_PATTERN = re.compile(r"^(https?://)?([a-z0-9-]+\.)+[a-z]{2,}(/\S*)?$", re.IGNORECASE)


class ProfileError(ValueError):
    pass


def _profile_path():
    return data_path("profile.json")


def _resume_dir():
    return data_path("uploads", "resume")


def load_profile():
    profile = read_json(_profile_path(), {})
    return profile if isinstance(profile, dict) else {}


def _public_resume_item(item):
    return {
        "id": item["id"],
        "label": item.get("label") or item["filename"],
        "filename": item["filename"],
        "size": item["size"],
        "uploadedAt": item["uploadedAt"],
        "isDefault": bool(item.get("isDefault")),
    }


def _resume_list(profile):
    resumes = profile.get("resumes")
    if isinstance(resumes, list) and resumes:
        return resumes
    legacy = profile.get("resume")
    if isinstance(legacy, dict) and legacy.get("storedName"):
        return [{
            "id": legacy.get("id") or "default",
            "label": legacy.get("label") or os.path.splitext(legacy["filename"])[0].replace("_", " ").strip() or "Primary Resume",
            "filename": legacy["filename"],
            "storedName": legacy["storedName"],
            "mime": legacy.get("mime", "application/octet-stream"),
            "size": legacy["size"],
            "uploadedAt": legacy["uploadedAt"],
            "isDefault": True,
        }]
    return []


def public_profile(profile=None):
    profile = load_profile() if profile is None else profile
    result = {field: profile.get(field, "") for field in TEXT_LIMITS}
    result["skills"] = profile.get("skills", [])
    result["experience"] = profile.get("experience", "")
    resume = profile.get("resume")
    result["resume"] = {key: resume[key] for key in ("filename", "size", "uploadedAt")} if resume else None
    result["resumes"] = [_public_resume_item(item) for item in _resume_list(profile)]
    return result


def _single_line(value, field, limit):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ProfileError(f"{field} must be text.")
    value = " ".join(value.split())
    if len(value) > limit:
        raise ProfileError(f"{field} is too long (max {limit} characters).")
    return value


def _normalize_url(value, label):
    if not value:
        return ""
    if not URL_PATTERN.match(value):
        raise ProfileError(f"{label} doesn't look like a valid link.")
    return value if value.lower().startswith(("http://", "https://")) else f"https://{value}"


def validate_profile_update(payload):
    """Returns the cleaned subset of fields present in payload."""
    if not isinstance(payload, dict):
        raise ProfileError("Send the profile as a JSON object.")
    cleaned = {}
    for field, limit in TEXT_LIMITS.items():
        if field in payload:
            cleaned[field] = _single_line(payload[field], field, limit)

    if cleaned.get("email") and not is_valid_email(cleaned["email"]):
        raise ProfileError("Your email address doesn't look valid.")
    if cleaned.get("phone") and not PHONE_PATTERN.match(cleaned["phone"]):
        raise ProfileError("Your phone number can only contain digits, spaces and + ( ) - .")
    if "linkedinUrl" in cleaned:
        cleaned["linkedinUrl"] = _normalize_url(cleaned["linkedinUrl"], "LinkedIn URL")
    if "portfolioUrl" in cleaned:
        cleaned["portfolioUrl"] = _normalize_url(cleaned["portfolioUrl"], "GitHub/portfolio URL")

    if "skills" in payload:
        skills = payload["skills"]
        if isinstance(skills, str):
            skills = skills.split(",")
        if not isinstance(skills, list) or not all(isinstance(skill, str) for skill in skills):
            raise ProfileError("Skills must be a list of text values.")
        skills = [" ".join(skill.split()) for skill in skills]
        skills = list(dict.fromkeys(skill for skill in skills if skill))
        if len(skills) > MAX_SKILLS or any(len(skill) > MAX_SKILL_LENGTH for skill in skills):
            raise ProfileError(f"Keep skills to {MAX_SKILLS} items of up to {MAX_SKILL_LENGTH} characters.")
        cleaned["skills"] = skills

    if "experience" in payload:
        experience = payload["experience"] or ""
        if not isinstance(experience, str):
            raise ProfileError("Experience must be text.")
        experience = experience.replace("\r\n", "\n").strip()
        if len(experience) > EXPERIENCE_LIMIT:
            raise ProfileError(f"Experience is too long (max {EXPERIENCE_LIMIT} characters).")
        cleaned["experience"] = experience
    return cleaned


def update_profile(payload):
    cleaned = validate_profile_update(payload)
    with locked():
        profile = load_profile()
        profile.update(cleaned)
        profile["updatedAt"] = utc_now()
        write_json(_profile_path(), profile)
    return public_profile(profile)


def _extract_pdf_text(data):
    try:
        from pypdf import PdfReader
    except ImportError:
        return ""
    try:
        reader = PdfReader(io.BytesIO(data))
        text = "\n".join((page.extract_text() or "") for page in reader.pages[:5])
    except Exception as exc:  # pypdf raises a wide range of parse errors on odd PDFs
        logger.info("Could not extract resume text: %s", exc)
        return ""
    text = re.sub(r"[ \t]+", " ", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()[:EXPERIENCE_LIMIT]


def _sync_default_resume(profile):
    resumes = profile.get("resumes") or []
    if not resumes:
        profile.pop("resume", None)
        return
    default = next((r for r in resumes if r.get("isDefault")), resumes[0])
    for r in resumes:
        r["isDefault"] = (r["id"] == default["id"])
    profile["resume"] = {
        "filename": default["filename"],
        "storedName": default["storedName"],
        "mime": default["mime"],
        "size": default["size"],
        "uploadedAt": default["uploadedAt"],
    }


def save_named_resume(data, filename, mime, label=""):
    """Adds a role-specific resume (up to MAX_RESUMES) and optionally sets it as default if first."""
    os.makedirs(_resume_dir(), exist_ok=True)
    stored_name = f"{secrets.token_hex(8)}-{filename}"
    with open(os.path.join(_resume_dir(), stored_name), "wb") as file:
        file.write(data)

    clean_label = " ".join((label or "").split())[:60] or os.path.splitext(filename)[0].replace("_", " ").strip()[:60] or "Resume"
    with locked():
        profile = load_profile()
        resumes = _resume_list(profile)
        if len(resumes) >= MAX_RESUMES:
            _remove_stored_resume(stored_name)
            raise ProfileError(f"You can keep up to {MAX_RESUMES} resumes. Delete an old one first.")
        item = {
            "id": secrets.token_hex(6),
            "label": clean_label,
            "filename": filename,
            "storedName": stored_name,
            "mime": mime,
            "size": len(data),
            "uploadedAt": utc_now(),
            "isDefault": not resumes,
        }
        resumes.append(item)
        profile["resumes"] = resumes
        _sync_default_resume(profile)
        if not profile.get("experience") and mime == "application/pdf":
            profile["experience"] = _extract_pdf_text(data)
        write_json(_profile_path(), profile)
    return public_profile(profile), _public_resume_item(item)


def set_default_resume(resume_id):
    with locked():
        profile = load_profile()
        resumes = _resume_list(profile)
        if not any(r["id"] == resume_id for r in resumes):
            raise ProfileError("That resume no longer exists.")
        for r in resumes:
            r["isDefault"] = (r["id"] == resume_id)
        profile["resumes"] = resumes
        _sync_default_resume(profile)
        write_json(_profile_path(), profile)
    return public_profile(profile)


def delete_named_resume(resume_id):
    removed = None
    with locked():
        profile = load_profile()
        resumes = _resume_list(profile)
        kept = []
        for r in resumes:
            if r["id"] == resume_id:
                removed = r
            else:
                kept.append(r)
        if removed is None:
            raise ProfileError("That resume no longer exists.")
        profile["resumes"] = kept
        _sync_default_resume(profile)
        write_json(_profile_path(), profile)
    if removed:
        _remove_stored_resume(removed.get("storedName"))
    return public_profile(profile)


def save_resume(data, filename, mime):
    """Stores the primary resume, replacing any previous default file. Fills `experience` from a PDF if empty."""
    os.makedirs(_resume_dir(), exist_ok=True)
    stored_name = f"{secrets.token_hex(8)}-{filename}"
    with open(os.path.join(_resume_dir(), stored_name), "wb") as file:
        file.write(data)

    previous = None
    with locked():
        profile = load_profile()
        previous = (profile.get("resume") or {}).get("storedName")
        resumes = [r for r in _resume_list(profile) if r.get("storedName") != previous]
        item = {
            "id": secrets.token_hex(6),
            "label": os.path.splitext(filename)[0].replace("_", " ").strip()[:60] or "Primary Resume",
            "filename": filename,
            "storedName": stored_name,
            "mime": mime,
            "size": len(data),
            "uploadedAt": utc_now(),
            "isDefault": True,
        }
        for r in resumes:
            r["isDefault"] = False
        resumes.insert(0, item)
        profile["resumes"] = resumes[:MAX_RESUMES]
        _sync_default_resume(profile)
        if not profile.get("experience") and mime == "application/pdf":
            profile["experience"] = _extract_pdf_text(data)
        write_json(_profile_path(), profile)

    if previous:
        _remove_stored_resume(previous)
    return public_profile(profile)


def delete_resume():
    removed = []
    with locked():
        profile = load_profile()
        if profile.get("resume"):
            removed.append(profile["resume"].get("storedName"))
        for r in profile.get("resumes") or []:
            if r.get("isDefault") and r.get("storedName") not in removed:
                removed.append(r.get("storedName"))
        resumes = [r for r in (profile.get("resumes") or []) if not r.get("isDefault")]
        profile["resumes"] = resumes
        _sync_default_resume(profile)
        write_json(_profile_path(), profile)
    for stored_name in removed:
        _remove_stored_resume(stored_name)
    return public_profile(profile)


def _remove_stored_resume(stored_name):
    path = _resume_file_path(stored_name)
    if path and os.path.exists(path):
        os.remove(path)


def _resume_file_path(stored_name):
    # Only ever resolve names we generated, inside the resume directory.
    if not stored_name or os.path.basename(stored_name) != stored_name:
        return None
    return os.path.join(_resume_dir(), stored_name)


def load_resume_attachment(resume_id=None):
    """Returns (data, filename, mime) for the selected or default resume, or None if missing."""
    profile = load_profile()
    resumes = _resume_list(profile)
    target = None
    if resume_id:
        target = next((r for r in resumes if r["id"] == resume_id), None)
    if target is None:
        target = next((r for r in resumes if r.get("isDefault")), None) or profile.get("resume")
    if not target:
        return None
    path = _resume_file_path(target.get("storedName"))
    if not path or not os.path.exists(path):
        return None
    with open(path, "rb") as file:
        return file.read(), target["filename"], target.get("mime", "application/octet-stream")
