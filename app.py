import base64
import csv
import io
import json
import logging
import mimetypes
import os
import secrets
import smtplib
import time

from flask import Flask, Response, request, jsonify, redirect, send_from_directory, session, stream_with_context


def load_dotenv(path):
    """Minimal .env support (KEY=VALUE lines). Variables already set in the environment always win."""
    if os.environ.get("APP_SKIP_DOTENV"):
        return
    try:
        with open(path, encoding="utf-8-sig") as file:
            lines = file.read().splitlines()
    except FileNotFoundError:
        return
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip().removeprefix("export ").strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


load_dotenv(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env"))


from datetime import timedelta

from werkzeug.middleware.proxy_fix import ProxyFix

from accounts import bp as accounts_bp, require_login
from email_assistant import bp as email_assistant_bp, require_app_request
from services import gmail, history
from services.drafting import generate_followup
from services.gmail import build_message
from services.profile import load_profile, load_resume_attachment
from services.storage import root_path
from services.uploads import MAX_REQUEST_BYTES

try:
    from google_auth_oauthlib.flow import Flow
    from googleapiclient.discovery import build
except ImportError:
    Flow = None
    build = None

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("apply_rocket")

# Windows can map .js to text/plain in the registry, which browsers refuse for scripts.
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")

def load_secret_key():
    """FLASK_SECRET_KEY, or a random key generated once and kept in the data dir, so restarts keep sessions."""
    configured = os.environ.get("FLASK_SECRET_KEY")
    if configured:
        return configured
    path = root_path(".flask_secret")
    try:
        with open(path, encoding="utf-8") as file:
            stored = file.read().strip()
        if stored:
            return stored
    except FileNotFoundError:
        pass
    key = secrets.token_hex(32)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as file:
        file.write(key)
    return key


APP_PORT = int(os.environ.get("PORT", "5000"))
# Render sets RENDER_EXTERNAL_URL (https://<service>.onrender.com) automatically.
PUBLIC_BASE_URL = (os.environ.get("PUBLIC_BASE_URL") or os.environ.get("RENDER_EXTERNAL_URL") or f"http://127.0.0.1:{APP_PORT}").rstrip("/")
HOSTED = PUBLIC_BASE_URL.startswith("https://")

app = Flask(__name__, static_folder="static")
app.secret_key = load_secret_key()
app.config.update(
    MAX_CONTENT_LENGTH=MAX_REQUEST_BYTES,
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=HOSTED,
    PERMANENT_SESSION_LIFETIME=timedelta(days=30),
)
if HOSTED or os.environ.get("TRUST_PROXY"):
    # Behind the host's HTTPS proxy: trust one hop for the real client IP and the https scheme.
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)
app.register_blueprint(accounts_bp)
app.register_blueprint(email_assistant_bp)

EMAIL_COLUMNS = ("email", "Email", "EMAIL", "e-mail", "E-mail")
NAME_COLUMNS = ("name", "Name", "NAME", "full_name", "Full Name", "first_name", "First Name")
GOOGLE_SCOPES = [
    "https://www.googleapis.com/auth/gmail.send",
    "openid",
    "https://www.googleapis.com/auth/userinfo.email",
]
GOOGLE_REDIRECT_URI = os.environ.get("GOOGLE_REDIRECT_URI", f"{PUBLIC_BASE_URL}/auth/google/callback")
if PUBLIC_BASE_URL.startswith(("http://127.0.0.1", "http://localhost")):
    os.environ.setdefault("OAUTHLIB_INSECURE_TRANSPORT", "1")  # OAuth over plain HTTP is only OK locally

@app.before_request
def guard_requests():
    if request.path.startswith("/api/"):
        blocked = require_app_request()
        if blocked:
            return blocked
    return require_login()

@app.errorhandler(413)
def request_too_large(_error):
    limit_mb = MAX_REQUEST_BYTES // (1024 * 1024)
    return jsonify({"success": False, "error": f"Upload exceeds the maximum allowed size ({limit_mb} MB)."}), 413

@app.route("/")
def index():
    return send_from_directory("static", "index.html")

def extract_recipient_rows(csv_file):
    csv_content = csv_file.read().decode("utf-8-sig")
    reader = csv.DictReader(io.StringIO(csv_content))

    if not reader.fieldnames:
        return []

    rows = []
    for row in reader:
        if not row:
            continue

        email_val = next((row.get(column) for column in EMAIL_COLUMNS if row.get(column)), None)
        if not email_val:
            email_val = next(iter(row.values()), "")

        email_val = (email_val or "").strip()
        if "@" not in email_val:
            continue

        name_val = next((row.get(column) for column in NAME_COLUMNS if row.get(column)), "") or ""
        rows.append({"email": email_val, "name": " ".join(name_val.split())[:120]})

    return rows


def extract_recipients(csv_file):
    return [row["email"] for row in extract_recipient_rows(csv_file)]


def personalize_text(template, name):
    """Replaces {{name}} / {name} / {{first_name}} placeholders safely when present."""
    if not template or "{" not in template:
        return template
    full = (name or "").strip()
    first = full.split()[0] if full else ""
    result = template
    for token in ("{{name}}", "{name}"):
        if token in result:
            result = result.replace(token, full or "there")
    for token in ("{{first_name}}", "{first_name}"):
        if token in result:
            result = result.replace(token, first or "there")
    return result

def normalize_app_password(password):
    return "".join(password.split())


def generate_followup_draft(previous_subject, previous_body, recipient_email):
    draft = generate_followup(previous_subject, previous_body, recipient_email, load_profile())
    return draft.subject, draft.body


def google_oauth_ready():
    return bool(os.environ.get("GOOGLE_CLIENT_ID") and os.environ.get("GOOGLE_CLIENT_SECRET"))

def google_client_config():
    return {
        "web": {
            "client_id": os.environ["GOOGLE_CLIENT_ID"],
            "client_secret": os.environ["GOOGLE_CLIENT_SECRET"],
            "auth_uri": "https://accounts.google.com/o/oauth2/auth",
            "token_uri": "https://oauth2.googleapis.com/token",
            "redirect_uris": [GOOGLE_REDIRECT_URI],
        }
    }

def progress_event(**payload):
    return json.dumps(payload) + "\n"

ALLOWED_STAGES = {"", "applied", "replied", "interview", "offer", "rejected"}


def _parse_skip_emails(raw):
    if not raw:
        return set()
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return {str(item).strip().lower() for item in parsed if str(item).strip()}
    except ValueError:
        pass
    return {item.strip().lower() for item in raw.split(",") if item.strip()}


def _parse_delay_seconds(raw):
    try:
        value = float(raw or 0)
    except (TypeError, ValueError):
        return 0.0
    return max(0.0, min(10.0, value))


def stream_smtp_progress(server, sender, recipients, subject, message, resume_data, resume_name, delay_seconds=0.0, skipped=0):
    sent = 0
    failed = 0
    total = len(recipients)

    try:
        yield progress_event(type="start", total=total, sent=sent, failed=failed, percent=0)
        for index, entry in enumerate(recipients, start=1):
            recipient = entry["email"] if isinstance(entry, dict) else entry
            name = entry.get("name", "") if isinstance(entry, dict) else ""
            try:
                msg = build_message(
                    sender,
                    recipient,
                    personalize_text(subject, name),
                    personalize_text(message, name),
                    resume_data,
                    resume_name,
                )
                server.sendmail(sender, recipient, msg.as_string())
                sent += 1
                status = "sent"
            except Exception:
                failed += 1
                status = "failed"

            yield progress_event(
                type="progress",
                recipient=recipient,
                name=name,
                status=status,
                current=index,
                total=total,
                sent=sent,
                failed=failed,
                percent=round((index / total) * 100),
            )
            if delay_seconds > 0 and index < total:
                time.sleep(delay_seconds)

        done = {"type": "done", "success": True, "count": sent, "failed": failed, "total": total, "percent": 100}
        if skipped:
            done["skipped"] = skipped
        yield progress_event(**done)
    finally:
        try:
            server.quit()
        except Exception:
            pass

def stream_google_progress(credentials, sender, recipients, subject, message, resume_data, resume_name, delay_seconds=0.0, skipped=0):
    service = build("gmail", "v1", credentials=credentials)
    sent = 0
    failed = 0
    total = len(recipients)

    yield progress_event(type="start", total=total, sent=sent, failed=failed, percent=0)
    for index, entry in enumerate(recipients, start=1):
        recipient = entry["email"] if isinstance(entry, dict) else entry
        name = entry.get("name", "") if isinstance(entry, dict) else ""
        try:
            msg = build_message(
                sender,
                recipient,
                personalize_text(subject, name),
                personalize_text(message, name),
                resume_data,
                resume_name,
            )
            raw = base64.urlsafe_b64encode(msg.as_bytes()).decode("utf-8")
            service.users().messages().send(userId="me", body={"raw": raw}).execute()
            sent += 1
            status = "sent"
        except Exception:
            failed += 1
            status = "failed"

        yield progress_event(
            type="progress",
            recipient=recipient,
            name=name,
            status=status,
            current=index,
            total=total,
            sent=sent,
            failed=failed,
            percent=round((index / total) * 100),
        )
        if delay_seconds > 0 and index < total:
            time.sleep(delay_seconds)

    done = {"type": "done", "success": True, "count": sent, "failed": failed, "total": total, "percent": 100}
    if skipped:
        done["skipped"] = skipped
    yield progress_event(**done)

@app.route("/api/log-activity", methods=["POST"])
def log_activity_api():
    payload = request.get_json(silent=True) or {}
    recipient = (payload.get("recipient") or "").strip()
    subject = (payload.get("subject") or "").strip()
    body = (payload.get("body") or "").strip()
    status = (payload.get("status") or "draft").strip()

    if not recipient or not subject or not body:
        return jsonify({"success": False, "error": "Recipient, subject, and body are required to log an activity."}), 400
    if not history.STATUS_PATTERN.match(status):
        return jsonify({"success": False, "error": "Unknown status."}), 400

    record = history.add_activity(recipient=recipient[:254], subject=subject[:200], body=body[:20000], status=status)
    return jsonify({"success": True, "activity": history.public_record(record), "activities": history.public_list()})

@app.route("/api/list-activities", methods=["GET"])
def list_activities_api():
    return jsonify({"success": True, "activities": history.public_list()})

@app.route("/api/update-activity/<activity_id>", methods=["PATCH"])
def update_activity_api(activity_id):
    """Updates a history entry's status and/or, for unsent drafts, its recipient/subject/body."""
    data = request.get_json(silent=True) or {}
    record = history.get_activity(activity_id)
    if record is None:
        return jsonify({"success": False, "error": "This entry no longer exists."}), 404

    changes = {}
    status = data.get("status")
    if status is not None:
        if not isinstance(status, str) or not history.STATUS_PATTERN.match(status.strip()) or status.strip() in ("sent", "sending"):
            return jsonify({"success": False, "error": "Unknown status."}), 400
        changes["status"] = status.strip()

    edits = {key: data[key] for key in ("recipient", "subject", "body") if isinstance(data.get(key), str)}
    if "attachResume" in data:
        edits["attach_resume"] = data["attachResume"] is True
    if edits:
        if record.get("status") in ("sent", "sending"):
            return jsonify({"success": False, "error": "Sent emails can't be edited."}), 409
        if "subject" in edits and ("\n" in edits["subject"] or len(edits["subject"]) > 200):
            return jsonify({"success": False, "error": "The subject must be a single line of up to 200 characters."}), 400
        edits = {key: value.strip()[:20000] if isinstance(value, str) else value for key, value in edits.items()}
        changes.update(edits)

    if "stage" in data:
        stage_val = data["stage"]
        if not isinstance(stage_val, str) or stage_val.strip().lower() not in ALLOWED_STAGES:
            return jsonify({"success": False, "error": "Unknown stage."}), 400
        changes["stage"] = stage_val.strip().lower() or None

    if "follow_up_at" in data:
        fu = data["follow_up_at"]
        if fu is None or fu == "":
            changes["follow_up_at"] = None
        elif isinstance(fu, str) and len(fu) <= 32:
            changes["follow_up_at"] = fu.strip()
        else:
            return jsonify({"success": False, "error": "Invalid follow-up date."}), 400

    if "notes" in data:
        notes = data["notes"]
        if notes is None:
            changes["notes"] = ""
        elif isinstance(notes, str):
            changes["notes"] = notes.strip()[:2000]
        else:
            return jsonify({"success": False, "error": "Notes must be text."}), 400

    if changes:
        history.update_activity(activity_id, **changes)
    return jsonify({"success": True, "activities": history.public_list()})

@app.route("/api/delete-activity/<activity_id>", methods=["DELETE"])
def delete_activity_api(activity_id):
    history.delete_activity(activity_id)
    return jsonify({"success": True, "activities": history.public_list()})

@app.route("/api/generate-follow-up", methods=["POST"])
def generate_follow_up_api():
    try:
        payload = request.get_json(silent=True) or {}
        previous_subject = (payload.get("subject") or "").strip()
        previous_body = (payload.get("body") or "").strip()
        recipient_email = (payload.get("recipient") or "").strip()

        if not previous_body and not previous_subject:
            return jsonify({"success": False, "error": "Provide the previous email subject or body to generate a follow-up."}), 400

        draft = generate_followup(previous_subject, previous_body, recipient_email, load_profile())
        return jsonify({
            "success": True,
            "subject": draft.subject,
            "body": draft.body,
            "recipient": recipient_email,
            "mode": draft.mode,
            "warnings": draft.warnings,
            "aiErrorCode": draft.aiErrorCode,
            "aiError": draft.aiError,
        })
    except Exception:
        logger.exception("Follow-up generation failed")
        return jsonify({"success": False, "error": "Could not generate a follow-up right now."}), 500

@app.route("/auth/google/start")
def google_start():
    # Problems come back to the page as ?google_auth=<reason>, which the UI explains, never a raw error page.
    if Flow is None:
        return redirect("/?google_auth=missing_dependencies")
    if not google_oauth_ready():
        return redirect("/?google_auth=missing_config")

    flow = Flow.from_client_config(
        google_client_config(),
        scopes=GOOGLE_SCOPES,
        redirect_uri=GOOGLE_REDIRECT_URI,
    )
    authorization_url, state = flow.authorization_url(
        access_type="offline",
        include_granted_scopes="true",
        prompt="consent",
    )
    session["google_oauth_state"] = state
    return redirect(authorization_url)

@app.route("/auth/google/callback")
def google_callback():
    if Flow is None:
        return redirect("/?google_auth=missing_dependencies")
    if not google_oauth_ready():
        return redirect("/?google_auth=missing_config")

    if request.args.get("error"):
        return redirect("/?google_auth=denied")

    flow = Flow.from_client_config(
        google_client_config(),
        scopes=GOOGLE_SCOPES,
        state=session.get("google_oauth_state"),
        redirect_uri=GOOGLE_REDIRECT_URI,
    )
    try:
        flow.fetch_token(authorization_response=request.url)
    except Exception:
        logger.exception("Google sign-in failed")
        return redirect("/?google_auth=failed")
    gmail.store_credentials(flow.credentials)
    session.pop("google_oauth_state", None)
    return redirect("/?google_auth=connected")

@app.route("/auth/status")
def auth_status():
    connection = gmail.connection()
    return jsonify({
        "connected": connection is not None,
        "method": connection["method"] if connection else None,
        "account": connection["account"] if connection else None,
        "googleConfigured": google_oauth_ready() and Flow is not None and build is not None,
        "googleConnected": bool(connection and connection["method"] == "google"),
        "googleAccount": connection["account"] if connection else None,
        "googleAuthUrl": f"{PUBLIC_BASE_URL}/auth/google/start",
        "googleRedirectUri": GOOGLE_REDIRECT_URI,
    })

@app.route("/auth/logout", methods=["POST"])
def auth_logout():
    gmail.forget_credentials()
    session.pop("google_oauth_state", None)
    return jsonify({"success": True})

@app.route("/send", methods=["POST"])
def send_emails():
    try:
        # Get form data
        email = request.form.get("email", "").strip()
        password = normalize_app_password(request.form.get("password", ""))
        auth_method = request.form.get("auth_method", "app_password")
        subject = request.form.get("subject", "").strip()
        message = request.form.get("message", "").strip()
        csv_file = request.files.get("csv")
        resume_file = request.files.get("resume")

        # "connected" sends with the Gmail account connected in the app (App Password or Google).
        if auth_method == "connected":
            connection = gmail.connection()
            if connection is None:
                return jsonify({"success": False, "error": "Connect your Gmail account before sending."}), 401
            if connection["method"] == "app_password":
                email, password = gmail.app_password_credentials()
                auth_method = "app_password"
            else:
                email = connection["account"] or ""
                auth_method = "google"

        # Basic validation
        needs_password = auth_method != "google"
        if not all([subject, message, csv_file]) or (needs_password and not (email and password)):
            return jsonify({"success": False, "error": "Missing required fields"}), 400

        # Parse CSV
        emails_list = extract_recipient_rows(csv_file)
        if not emails_list:
            return jsonify({"success": False, "error": "No valid emails in CSV"}), 400

        skip_set = _parse_skip_emails(request.form.get("skip_emails", ""))
        delay_seconds = _parse_delay_seconds(request.form.get("delay_seconds", 0))
        skipped = 0
        if skip_set:
            filtered = [row for row in emails_list if row["email"].lower() not in skip_set]
            skipped = len(emails_list) - len(filtered)
            emails_list = filtered
            if not emails_list:
                return jsonify({"success": False, "error": f"All {skipped} recipient(s) were skipped because they were already emailed."}), 400

        # Read resume if provided
        resume_data = None
        resume_name = "resume.pdf"
        if resume_file:
            resume_data = resume_file.read()
            resume_name = resume_file.filename
        elif request.form.get("use_profile_resume") == "1":
            stored = load_resume_attachment()
            if stored is None:
                return jsonify({"success": False, "error": "Your profile has no resume. Upload one or choose no attachment."}), 400
            resume_data, resume_name = stored[0], stored[1]

        if auth_method == "google":
            credentials = gmail.load_credentials()
            if not credentials:
                return jsonify({"success": False, "error": "Please sign in with Google first."}), 401
            return Response(
                stream_with_context(stream_google_progress(credentials, email, emails_list, subject, message, resume_data, resume_name, delay_seconds=delay_seconds, skipped=skipped)),
                mimetype="application/x-ndjson",
            )

        # Send emails via Gmail SMTP
        server = smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=30)
        server.login(email, password)
        return Response(
            stream_with_context(stream_smtp_progress(server, email, emails_list, subject, message, resume_data, resume_name, delay_seconds=delay_seconds, skipped=skipped)),
            mimetype="application/x-ndjson",
        )

    except smtplib.SMTPAuthenticationError:
        return jsonify({
            "success": False,
            "error": "Gmail authentication failed. Use a 16-character Gmail App Password, not your normal Gmail password. The app now removes spaces automatically."
        }), 401
    except UnicodeDecodeError:
        return jsonify({"success": False, "error": "Could not read CSV. Please upload a UTF-8 CSV file"}), 400
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500

if __name__ == "__main__":
    app.run(debug=True, port=APP_PORT, use_reloader=False)
