"""Tests for Job-fit, Polish, Subject ideas, Reply assistant, Follow-up sequence, Templates, Multi-resume, and CRM stage."""
import io

from conftest import APP_HEADERS, make_pdf
from services import ai, history

PROFILE = {
    "fullName": "Saif Siddiqui",
    "headline": "Backend Developer",
    "skills": ["Python", "SQL", "FastAPI"],
    "experience": "Built REST APIs with FastAPI and PostgreSQL.",
    "location": "Pune",
    "noticePeriod": "Immediate",
    "currentCtc": "8 LPA",
    "expectedCtc": "12 LPA",
    "availability": "Weekdays 11 AM - 6 PM IST",
}


def save_profile(client):
    res = client.put("/api/profile", json=PROFILE, headers=APP_HEADERS)
    assert res.status_code == 200, res.get_json()


def test_job_fit_ai_and_fallback(client, fake_ai):
    save_profile(client)
    fake_ai.queue({"score": 82, "matched": ["Python", "SQL"], "missing": ["Docker"], "tip": "Mention FastAPI projects."})
    res = client.post("/api/email-assistant/fit", json={"text": "Need Python, SQL, and Docker.", "jobTitle": "Backend Dev"}, headers=APP_HEADERS)
    assert res.status_code == 200
    fit = res.get_json()["fit"]
    assert fit["score"] == 82 and fit["mode"] == "ai" and "Docker" in fit["missing"]

    fake_ai.queue(ai.AIUnavailable("offline", code="unavailable"))
    res2 = client.post("/api/email-assistant/fit", json={"text": "Need Python, SQL, and Docker.", "jobTitle": "Backend Dev"}, headers=APP_HEADERS)
    fit2 = res2.get_json()["fit"]
    assert fit2["mode"] == "basic" and "Python" in fit2["matched"] and "Docker" in fit2["missing"]


def test_polish_chips_and_validation(client, fake_ai):
    save_profile(client)
    fake_ai.queue({"subject": "Concise App", "body": "Hello,\n\nI build FastAPI services."})
    res = client.post("/api/email-assistant/polish", json={"subject": "App", "body": "Hello,\n\nLong draft here.", "action": "shorter"}, headers=APP_HEADERS)
    assert res.status_code == 200
    draft = res.get_json()["draft"]
    assert draft["mode"] == "ai" and "Saif Siddiqui" in draft["body"]

    bad = client.post("/api/email-assistant/polish", json={"body": "Hi", "action": "invalid"}, headers=APP_HEADERS)
    assert bad.status_code == 400


def test_subject_ideas_ai_and_fallback(client, fake_ai):
    save_profile(client)
    fake_ai.queue({"ideas": [
        {"style": "Direct", "text": "Backend Developer - Saif Siddiqui"},
        {"style": "Value", "text": "Python & FastAPI Engineer"},
        {"style": "Concise", "text": "Backend role inquiry"},
    ]})
    res = client.post("/api/email-assistant/subjects", json={"jobTitle": "Backend Developer", "companyName": "Acme"}, headers=APP_HEADERS)
    assert res.status_code == 200
    data = res.get_json()
    assert data["mode"] == "ai" and len(data["ideas"]) == 3

    fake_ai.queue(ai.AIUnavailable("offline", code="quota_exceeded"))
    res2 = client.post("/api/email-assistant/subjects", json={"jobTitle": "Backend Developer", "companyName": "Acme"}, headers=APP_HEADERS)
    assert res2.get_json()["mode"] == "basic" and len(res2.get_json()["ideas"]) == 3


def test_smart_reply_uses_profile_facts(client, fake_ai):
    save_profile(client)
    fake_ai.queue({"subject": "Re: Interview", "body": "Hello,\n\nMy notice period is Immediate and expected CTC is 12 LPA.", "attach_resume": False})
    res = client.post("/api/email-assistant/reply", json={"message": "Share your notice period and expected CTC?"}, headers=APP_HEADERS)
    assert res.status_code == 200
    draft = res.get_json()["draft"]
    assert "Immediate" in draft["body"] and "12 LPA" in draft["body"]
    assert "12 LPA" in fake_ai.requests[0].prompt and "Immediate" in fake_ai.requests[0].prompt


def test_followup_sequence_steps(client, fake_ai):
    save_profile(client)
    fake_ai.queue(ai.AIUnavailable("offline", code="unavailable"))
    res = client.post("/api/generate-follow-up", json={"subject": "Backend Role", "body": "Initial", "sequenceStep": 3}, headers=APP_HEADERS)
    assert res.status_code == 200
    data = res.get_json()
    assert data["mode"] == "template"
    assert "Closing the loop" in data["subject"]


def test_saved_templates_crud(client):
    res = client.post("/api/templates", json={"title": "Cold Pitch", "subject": "Hi there", "body": "Hello!", "category": "outreach"}, headers=APP_HEADERS)
    assert res.status_code == 200
    tid = res.get_json()["template"]["id"]
    listed = client.get("/api/templates").get_json()["templates"]
    assert len(listed) == 1 and listed[0]["title"] == "Cold Pitch"
    deleted = client.delete(f"/api/templates/{tid}", headers=APP_HEADERS).get_json()["templates"]
    assert deleted == []


def test_multiple_resumes_and_default_switch(client):
    r1 = client.post(
        "/api/profile/resumes",
        data={"resume": (io.BytesIO(make_pdf()), "backend.pdf", "application/pdf"), "label": "Backend"},
        headers=APP_HEADERS,
        content_type="multipart/form-data",
    )
    assert r1.status_code == 200
    id1 = r1.get_json()["resume"]["id"]

    r2 = client.post(
        "/api/profile/resumes",
        data={"resume": (io.BytesIO(make_pdf()), "data.pdf", "application/pdf"), "label": "Data Analyst"},
        headers=APP_HEADERS,
        content_type="multipart/form-data",
    )
    assert r2.status_code == 200
    id2 = r2.get_json()["resume"]["id"]

    resumes = client.get("/api/profile/resumes").get_json()["resumes"]
    assert len(resumes) == 2

    sw = client.post(f"/api/profile/resumes/{id2}/default", headers=APP_HEADERS)
    assert sw.status_code == 200
    assert sw.get_json()["profile"]["resume"]["filename"] == "data.pdf"

    rm = client.delete(f"/api/profile/resumes/{id1}", headers=APP_HEADERS)
    assert rm.status_code == 200
    assert len(rm.get_json()["profile"]["resumes"]) == 1


def test_crm_stage_notes_and_followup_date(client):
    record = history.add_activity(recipient="rec@acme.com", subject="App", body="Hi", status="sent")
    res = client.patch(
        f"/api/update-activity/{record['id']}",
        json={"stage": "interview", "follow_up_at": "2026-12-30", "notes": "Round 1 booked"},
        headers=APP_HEADERS,
    )
    assert res.status_code == 200
    updated = history.get_activity(record["id"])
    assert updated["stage"] == "interview"
    assert updated["follow_up_at"] == "2026-12-30"
    assert updated["notes"] == "Round 1 booked"


def test_queue_for_morning_and_clear_on_update(client):
    created = client.post(
        "/api/log-activity",
        json={"recipient": "rec@acme.com", "subject": "Morning App", "body": "Hi there", "status": "queued", "scheduled_for": "2026-12-23T09:30"},
        headers=APP_HEADERS,
    )
    assert created.status_code == 200
    rec = created.get_json()["activity"]
    assert rec["status"] == "queued" and rec["scheduled_for"] == "2026-12-23T09:30"

    patched = client.patch(
        f"/api/update-activity/{rec['id']}",
        json={"status": "draft", "scheduled_for": ""},
        headers=APP_HEADERS,
    )
    assert patched.status_code == 200
    updated = history.get_activity(rec["id"])
    assert updated["status"] == "draft" and updated["scheduled_for"] is None
