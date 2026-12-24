"""Fake OIDC provider for a local real test when the real identity provider (GoAuthentik, Keycloak, Google) is not
available yet. Test use only.

Serves discovery, JWKS, an authorize page where the tester picks an identity, the token endpoint (client secret and
PKCE S256 checked, RS256 ID token with nonce) and an end-session page that links back to post_logout_redirect_uri.

Usage:
  FAKE_OIDC_PORT=9000 FAKE_OIDC_PATH=/application/o/<app>/ FAKE_OIDC_CLIENT_ID=<id> FAKE_OIDC_CLIENT_SECRET=<s> \
  FAKE_OIDC_IDENTITIES='{"admin": ["a@company.com", true, "Allowed admin"], "unverified": ["a@company.com", false, "email_verified=false"]}' \
  python3 fake_oidc_provider.py
Then set the app's issuer to http://localhost:<port><path>. In the browser, pick the radio `input[value=<key>]` and
submit the form. Needs PyJWT and cryptography.
"""
import base64, hashlib, html, json, os, secrets, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

PORT = int(os.environ.get("FAKE_OIDC_PORT", "9000"))
PATH = os.environ.get("FAKE_OIDC_PATH", "/application/o/app/")
ISSUER = f"http://localhost:{PORT}{PATH}"
CLIENT_ID = os.environ.get("FAKE_OIDC_CLIENT_ID", "app-local")
CLIENT_SECRET = os.environ.get("FAKE_OIDC_CLIENT_SECRET", "fake-secret-for-local-test")
IDENTITIES = json.loads(os.environ.get("FAKE_OIDC_IDENTITIES", '{"user": ["user@example.com", true, "Verified user"]}'))
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
KID = "fake-1"
CODES = {}


def b64u(n):
    return base64.urlsafe_b64encode(n.to_bytes((n.bit_length() + 7) // 8, "big")).rstrip(b"=").decode()


PAGE = ('<!doctype html><meta charset=utf-8><title>{title}</title><body style="font:16px system-ui;background:#1c1f2b;'
        'color:#eee;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="'
        'background:#262a3a;padding:32px 40px;border-radius:12px;width:520px"><div style="color:#fd4b2d;font-weight:700">'
        'FAKE identity provider (local test only)</div><h2 style="margin:8px 0 16px">{title}</h2>{body}</div>')


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def send(self, code, body, ctype="application/json", headers=None):
        b = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        if u.path == PATH + ".well-known/openid-configuration":
            return self.send(200, json.dumps({
                "issuer": ISSUER, "authorization_endpoint": ISSUER + "authorize/", "token_endpoint": ISSUER + "token/",
                "jwks_uri": ISSUER + "jwks/", "end_session_endpoint": ISSUER + "end-session/",
                "response_types_supported": ["code"], "subject_types_supported": ["public"],
                "id_token_signing_alg_values_supported": ["RS256"], "code_challenge_methods_supported": ["S256"],
                "scopes_supported": ["openid", "email", "profile"]}))
        if u.path == PATH + "jwks/":
            pub = KEY.public_key().public_numbers()
            return self.send(200, json.dumps({"keys": [{"kty": "RSA", "kid": KID, "use": "sig", "alg": "RS256",
                                                        "n": b64u(pub.n), "e": b64u(pub.e)}]}))
        if u.path == PATH + "authorize/":
            hidden = "".join(f'<input type=hidden name="{html.escape(k)}" value="{html.escape(v)}">' for k, v in q.items())
            first = next(iter(IDENTITIES))
            opts = "".join(
                f'<label style="display:block;margin:8px 0"><input type=radio name=who value="{k}" '
                f'{"checked" if k == first else ""}> <b>{html.escape(e)}</b><br><span style="color:#aaa;font-size:13px">'
                f'{html.escape(d)}</span></label>' for k, (e, v, d) in IDENTITIES.items())
            body = (f'<form method=post action="{PATH}authorize/">{hidden}{opts}<button style="margin-top:14px">Sign in'
                    f'</button></form><p style="color:#888;font-size:12px">client_id={html.escape(q.get("client_id", ""))}'
                    f' · scope={html.escape(q.get("scope", ""))} · PKCE {html.escape(q.get("code_challenge_method", ""))}</p>')
            return self.send(200, PAGE.format(title="Sign in", body=body), "text/html")
        if u.path == PATH + "end-session/":
            back = q.get("post_logout_redirect_uri", "")
            body = (f'<p>You are signed out of the identity provider.</p><p><a style="color:#8ab4ff" '
                    f'href="{html.escape(back)}">Back to the app</a> ({html.escape(back)})</p>')
            return self.send(200, PAGE.format(title="Signed out", body=body), "text/html")
        self.send(404, "{}")

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        form = dict(urllib.parse.parse_qsl(self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()))
        if u.path == PATH + "authorize/":
            email, verified, _ = IDENTITIES[form["who"]]
            code = secrets.token_urlsafe(24)
            CODES[code] = {"nonce": form.get("nonce"), "challenge": form.get("code_challenge"), "email": email,
                           "verified": verified, "sub": "fake-" + hashlib.sha256(email.encode()).hexdigest()[:24]}
            to = form["redirect_uri"] + "?" + urllib.parse.urlencode({"code": code, "state": form.get("state", "")})
            return self.send(302, "", headers={"Location": to})
        if u.path == PATH + "token/":
            auth = self.headers.get("Authorization", "")
            cid, csec = form.get("client_id"), form.get("client_secret")
            if auth.startswith("Basic "):
                cid, csec = [urllib.parse.unquote(x) for x in base64.b64decode(auth[6:]).decode().split(":", 1)]
            c = CODES.pop(form.get("code", ""), None)
            if (cid, csec) != (CLIENT_ID, CLIENT_SECRET) or not c:
                return self.send(400, json.dumps({"error": "invalid_grant"}))
            want = base64.urlsafe_b64encode(hashlib.sha256(form.get("code_verifier", "").encode()).digest()).rstrip(b"=").decode()
            if want != c["challenge"]:
                return self.send(400, json.dumps({"error": "invalid_grant", "error_description": "PKCE"}))
            now = int(time.time())
            idt = jwt.encode({"iss": ISSUER, "aud": CLIENT_ID, "sub": c["sub"], "email": c["email"],
                              "email_verified": c["verified"], "nonce": c["nonce"], "iat": now, "exp": now + 300},
                             KEY, algorithm="RS256", headers={"kid": KID})
            return self.send(200, json.dumps({"access_token": secrets.token_urlsafe(16), "token_type": "Bearer",
                                              "expires_in": 300, "id_token": idt}))
        self.send(404, "{}")


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
