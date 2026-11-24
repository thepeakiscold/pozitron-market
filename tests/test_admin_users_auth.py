import json
import os
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from database import get_db
from server import ADMIN_API_KEY, PozitronRequestHandler, ThreadedHTTPServer, create_auth_token, revoke_auth_token, verify_auth_token


class TestAdminUsersAuth(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.port = 8897
        cls.httpd = ThreadedHTTPServer(('127.0.0.1', cls.port), PozitronRequestHandler)
        cls.server_thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.server_thread.start()
        time.sleep(0.4)

    @classmethod
    def tearDownClass(cls):
        conn = get_db()
        try:
            conn.execute(
                "DELETE FROM users WHERE LOWER(email) IN ('sync_test_user@pozitron.test', 'manual_test_pilot@pozitron.test')"
            )
            conn.commit()
        finally:
            conn.close()
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def _request(self, path, method='GET', body=None, headers=None):
        url = f"http://127.0.0.1:{self.port}{path}"
        hdrs = dict(headers or {})
        data = None
        if body is not None:
            data = json.dumps(body).encode('utf-8')
            hdrs['Content-Type'] = 'application/json'
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode('utf-8'))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode('utf-8'))

    def test_01_admin_users_requires_auth(self):
        status, data = self._request('/api/admin/users')
        self.assertEqual(status, 401)
        self.assertTrue(data.get('auth_required'))

    def test_02_admin_users_accepts_signed_admin_token_and_rejects_customer_token(self):
        cust_token = create_auth_token({'id': 'usr_cust_t', 'email': 'cust@pozitron.test', 'role': 'customer'})
        status_cust, _ = self._request('/api/admin/users', headers={'Authorization': f'Bearer {cust_token}'})
        self.assertEqual(status_cust, 401)

        admin_token = create_auth_token({'id': 'usr_adm_t', 'email': 'furkaniusprimes@gmail.com', 'role': 'admin'})
        status_adm, data_adm = self._request('/api/admin/users', headers={'Authorization': f'Bearer {admin_token}'})
        self.assertEqual(status_adm, 200)
        self.assertIn('users', data_adm)
        self.assertIsInstance(data_adm['users'], list)
        self.assertGreaterEqual(data_adm['total'], 1)

        status_key, data_key = self._request('/api/admin/users', headers={'X-Admin-Key': ADMIN_API_KEY})
        self.assertEqual(status_key, 200)
        self.assertEqual(data_key['total'], data_adm['total'])

        self.assertIsNotNone(verify_auth_token(admin_token))
        self.assertTrue(revoke_auth_token(admin_token))
        self.assertIsNone(verify_auth_token(admin_token))
        status_revoked, _ = self._request('/api/admin/users', headers={'Authorization': f'Bearer {admin_token}'})
        self.assertEqual(status_revoked, 401)

    def test_03_auth_sync_does_not_double_respond_on_unauthenticated_admin_claim(self):
        status, data = self._request('/api/auth/sync', method='POST', body={
            'email': 'sync_test_user@pozitron.test',
            'full_name': 'Sync Test',
            'provider': 'manual',
            'role': 'admin',
        })
        self.assertEqual(status, 200)
        self.assertTrue(data.get('success'))

        conn = get_db()
        try:
            row = conn.execute(
                "SELECT role FROM users WHERE LOWER(email) = 'sync_test_user@pozitron.test'"
            ).fetchone()
            self.assertIsNotNone(row)
            self.assertEqual(row['role'], 'customer')
        finally:
            conn.close()

    def test_04_manual_register_and_login_return_token(self):
        status_reg, reg_data = self._request('/api/auth/register', method='POST', body={
            'email': 'manual_test_pilot@pozitron.test',
            'password': 'SecurePassword123',
            'full_name': 'Manual Test Pilot',
        })
        self.assertEqual(status_reg, 201)
        self.assertTrue(reg_data.get('token', '').startswith('pztr.'))

        status_login, login_data = self._request('/api/auth/login', method='POST', body={
            'email': 'MANUAL_TEST_PILOT@pozitron.test',
            'password': 'SecurePassword123',
        })
        self.assertEqual(status_login, 200)
        self.assertTrue(login_data.get('token', '').startswith('pztr.'))

    def test_05_frontend_and_seed_guards_present(self):
        with open(os.path.join(BASE_DIR, 'admin.html'), 'r', encoding='utf-8') as f:
            admin_html = f.read()
        self.assertIn('hasValidAdminSessionToken', admin_html)
        self.assertIn('reauthenticateAdminSession', admin_html)
        self.assertIn('_lastUsersFetchState.authError', admin_html)

        with open(os.path.join(BASE_DIR, 'app.js'), 'r', encoding='utf-8') as f:
            app_js = f.read()
        self.assertIn("localStorage.setItem('pozitron_token', data.token)", app_js)
        self.assertIn("localStorage.removeItem('pozitron_token')", app_js)

        with open(os.path.join(BASE_DIR, 'seed_data.py'), 'r', encoding='utf-8') as f:
            seed_py = f.read()
        self.assertNotIn('DELETE FROM users', seed_py)


if __name__ == '__main__':
    unittest.main()
