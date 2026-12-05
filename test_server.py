import json
import tempfile
import unittest
from pathlib import Path

from werkzeug.security import generate_password_hash

from server import LOGIN_LIMIT, ROOT, create_app


class CatalogTest(unittest.TestCase):
    origin = 'https://catalog.example.test'
    password = 'test-only-password'

    @classmethod
    def setUpClass(cls):
        cls.password_hash = generate_password_hash(cls.password, method='scrypt:32768:8:1')

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db_path = Path(temp.name) / 'catalog.sqlite3'
        self.app = create_app(self.db_path, self.password_hash, self.origin)
        self.app.testing = True
        self.client = self.app.test_client()
        self.channel = dict(id='test-1', name='Тестовый канал', cat='Технологии',
                            link='https://t.me/test_feed', av='', subs=1000, reach=100, cpm=100,
                            er=3.2, hot=0, p=[100, 180, 250])

    def write(self, route, payload, method='POST', origin=None):
        return self.client.open(route, method=method, base_url=self.origin, json=payload,
                                headers={'Origin': origin or self.origin})

    def login(self, password=None):
        return self.write('/api/admin/login', {'username': 'admin', 'password': password or self.password})

    def test_seed_and_persistence(self):
        self.assertEqual(self.client.get('/api/catalog').json,
                         json.loads((ROOT / 'catalog-seed.json').read_text(encoding='utf-8')))
        self.assertEqual(self.login().status_code, 200)
        result = self.write('/api/admin/channels', {'channel': self.channel})
        self.assertEqual(result.status_code, 201)
        state = result.json
        self.assertEqual(state['channels'][0], self.channel)
        restarted = create_app(self.db_path, self.password_hash, self.origin).test_client()
        self.assertEqual(restarted.get('/api/catalog').json, state)
        self.assertFalse(restarted.get('/api/admin/session').json['admin'])

    def test_no_write_without_admin_and_no_private_files(self):
        self.assertEqual(self.write('/api/admin/channels', {'channel': self.channel}).status_code, 401)
        self.assertEqual(self.login('wrong').status_code, 401)
        self.assertEqual(self.login().status_code, 200)
        self.assertEqual(self.write('/api/admin/channels', {'channel': self.channel}, origin='https://other.example.test').status_code, 403)
        self.assertEqual(self.client.get('/server.py').status_code, 404)
        self.assertEqual(self.client.get('/instance/catalog.sqlite3').status_code, 404)

    def test_login_cookie_and_logout(self):
        result = self.login()
        cookie = result.headers['Set-Cookie']
        for attribute in ('__Host-gr_admin=', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/'):
            self.assertIn(attribute, cookie)
        self.assertNotIn(self.password, cookie)
        self.assertTrue(self.client.get('/api/admin/session', base_url=self.origin).json['admin'])
        saved = self.client.get_cookie('__Host-gr_admin', domain='catalog.example.test')
        self.assertEqual(self.write('/api/admin/logout', {}).status_code, 200)
        self.client.set_cookie('__Host-gr_admin', saved.value, domain=saved.domain)
        self.assertEqual(self.write('/api/admin/channels', {'channel': self.channel}).status_code, 401)

    def test_edit_conflict_delete_and_validation(self):
        self.assertEqual(self.login().status_code, 200)
        self.assertEqual(self.write('/api/admin/channels', {'channel': dict(self.channel, link='')}).status_code, 400)
        self.assertEqual(self.write('/api/admin/channels', {'channel': self.channel}).status_code, 201)
        self.assertEqual(self.write('/api/admin/channels', {'channel': self.channel}).status_code, 409)
        route = '/api/admin/channels/test-1'
        edited = dict(self.channel, name='Новое название')
        self.assertEqual(self.write(route, {'previous': self.channel, 'channel': edited}, 'PUT').status_code, 200)
        self.assertEqual(self.write(route, {'previous': self.channel}, 'DELETE').status_code, 409)
        self.assertEqual(self.write(route, {'previous': edited}, 'DELETE').status_code, 200)
        self.assertNotIn(edited, self.client.get('/api/catalog').json['channels'])

    def test_login_throttle(self):
        for _ in range(LOGIN_LIMIT):
            self.assertEqual(self.login('wrong').status_code, 401)
        blocked = self.login()
        self.assertEqual(blocked.status_code, 429)
        self.assertGreater(int(blocked.headers['Retry-After']), 0)


if __name__ == '__main__':
    unittest.main()
