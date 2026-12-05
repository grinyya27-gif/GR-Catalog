"""Same-origin catalog API and SPA, with SQLite storage and admin sessions."""
import argparse
import getpass
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from flask import Flask, abort, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException
from werkzeug.security import check_password_hash, generate_password_hash

ROOT = Path(__file__).resolve().parent
LOGIN_WINDOW = 300
LOGIN_LIMIT = 8
SESSION_AGE = 8 * 60 * 60
FIELDS = {'id', 'name', 'cat', 'link', 'av', 'subs', 'reach', 'cpm', 'er', 'hot', 'p'}
CHANNEL_ID = re.compile(r'[a-zA-Z0-9_-]{1,60}')
TELEGRAM_LINK = re.compile(r'https://t\.me/[A-Za-z0-9_+][A-Za-z0-9_+/-]{2,253}')
AVATAR = re.compile(r'data:image/jpeg;base64,[A-Za-z0-9+/]+={0,2}')


def channel(value):
    if not isinstance(value, dict) or set(value) != FIELDS:
        raise ValueError('Некорректные поля канала.')
    def text(key, limit):
        x = value[key]
        if isinstance(x, str):
            try:
                if len(x.encode('utf-16-le')) <= 2 * limit:
                    return x
            except UnicodeEncodeError:
                pass
        raise ValueError('Проверьте текстовые поля канала.')

    def between(x, lo, hi):
        return type(x) is int and lo <= x <= hi

    if not CHANNEL_ID.fullmatch(text('id', 60)):
        raise ValueError('Некорректный ID канала.')
    if not text('name', 160).strip() or not text('cat', 80).strip():
        raise ValueError('Укажите название и категорию.')
    link, av = text('link', 270), text('av', 130000)
    if link and not TELEGRAM_LINK.fullmatch(link):
        raise ValueError('Укажите ссылку вида https://t.me/…')
    if av and not AVATAR.fullmatch(av):
        raise ValueError('Некорректная аватарка канала.')
    if not all(between(value[k], 0, 10**10) for k in ('subs', 'reach', 'cpm')):
        raise ValueError('Проверьте подписчиков, охват и CPM.')
    er = value['er']
    if type(er) not in (int, float) or not 0 <= er <= 10**5:
        raise ValueError('Проверьте ER.')
    if not between(value['hot'], 0, 90):
        raise ValueError('Скидка должна быть от 0 до 90%.')
    prices = value['p']
    if not isinstance(prices, list) or len(prices) != 3 or not all(between(p, 1, 10**9) for p in prices):
        raise ValueError('Проверьте цены для всех трёх форматов.')
    return value


def create_app(db_path=None, password_hash=None, origin=None):
    password_hash = password_hash or os.environ.get('GR_ADMIN_PASSWORD_HASH', '')
    if not re.fullmatch(r'scrypt:32768:8:1\$[A-Za-z0-9]+\$[0-9a-f]{128}', password_hash):
        raise RuntimeError('Сначала настройте GR_ADMIN_PASSWORD_HASH: python server.py hash-password')
    origin = (origin or os.environ.get('GR_ORIGIN', '')).rstrip('/')
    url = urlsplit(origin)
    local = url.scheme == 'http' and url.hostname in ('localhost', '127.0.0.1', '::1')
    if not url.hostname or url.path or url.query or url.fragment or url.username is not None or not (local or url.scheme == 'https'):
        raise RuntimeError('Укажите GR_ORIGIN — точный адрес сайта с HTTPS (HTTP допустим только на localhost).')
    cookie_name = 'gr_admin_dev' if local else '__Host-gr_admin'
    db_path = Path(db_path or os.environ.get('GR_DB_PATH', ROOT / 'instance/catalog.sqlite3'))
    db_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    app = Flask(__name__, static_folder=None)
    app.config['MAX_CONTENT_LENGTH'] = 300_000

    @contextmanager
    def db(write=False):
        conn = sqlite3.connect(db_path, timeout=5)
        try:
            with conn:
                conn.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
                yield conn
        finally:
            conn.close()

    with db(write=True) as conn:
        conn.execute('CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL)')
        conn.execute('CREATE TABLE IF NOT EXISTS channels (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, data TEXT NOT NULL)')
        conn.execute('CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL)')
        conn.execute('CREATE TABLE IF NOT EXISTS login_attempts (id INTEGER PRIMARY KEY, stamp INTEGER NOT NULL)')
        if conn.execute('SELECT revision FROM meta WHERE id=1').fetchone() is None:
            seed = json.loads((ROOT / 'catalog-seed.json').read_text(encoding='utf-8'))
            for row in reversed(seed['channels']):
                conn.execute('INSERT INTO channels (id, data) VALUES (?, ?)', (row['id'], json.dumps(channel(row), ensure_ascii=False)))
            conn.execute('INSERT INTO meta VALUES (1, ?)', (seed['revision'],))

    def snapshot(conn):
        revision, = conn.execute('SELECT revision FROM meta WHERE id=1').fetchone()
        rows = [json.loads(row) for row, in conn.execute('SELECT data FROM channels ORDER BY seq DESC')]
        return {'revision': revision, 'channels': rows}

    def session_digest(token):
        return hmac.digest(password_hash.encode(), token.encode(), 'sha256').hex()

    def current_session(conn):
        token = request.cookies.get(cookie_name, '')
        if not re.fullmatch(r'[A-Za-z0-9_-]{43}', token):
            return None
        digest = session_digest(token)
        found = conn.execute('SELECT 1 FROM sessions WHERE digest=? AND expires>?', (digest, int(time.time()))).fetchone()
        return digest if found else None

    @app.after_request
    def response_headers(response):
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['Referrer-Policy'] = 'no-referrer'
        if request.path.startswith('/api/'):
            response.headers['Cache-Control'] = 'no-store'
        return response

    @app.before_request
    def check_origin():
        if request.path.startswith('/api/') and request.method in ('POST', 'PUT', 'DELETE'):
            if request.headers.get('Origin') != origin:
                abort(403, 'Запрос должен быть отправлен со страницы каталога.')
            if not request.is_json:
                abort(415, 'Ожидается запрос в формате JSON.')

    @app.errorhandler(HTTPException)
    def http_error(exc):
        messages = {400: 'Некорректный запрос.', 404: 'Страница не найдена.',
                    405: 'Недопустимый метод запроса.', 413: 'Слишком большой запрос.',
                    500: 'Не удалось обработать запрос. Проверьте каталог перед повтором.'}
        description = exc.description
        if description == type(exc).description:
            description = messages.get(exc.code, 'Не удалось обработать запрос.')
        return jsonify(error=description), exc.code

    @app.get('/')
    def index():
        return send_from_directory(ROOT, 'index.html')

    @app.get('/catalog-storage.js')
    def storage_script():
        return send_from_directory(ROOT, 'catalog-storage.js')

    @app.get('/api/catalog')
    def catalog():
        with db() as conn:
            return jsonify(snapshot(conn))

    @app.get('/api/admin/session')
    def session_status():
        with db() as conn:
            return jsonify(admin=bool(current_session(conn)))

    @app.post('/api/admin/login')
    def login():
        payload = request.get_json()
        if not isinstance(payload, dict) or set(payload) != {'username', 'password'}:
            abort(400)
        username, password = payload['username'], payload['password']
        if not isinstance(username, str) or not isinstance(password, str) or len(username) > 64 or not 1 <= len(password) <= 256:
            abort(400, 'Заполните логин и пароль.')
        now = int(time.time())
        # Reserve a slot before checking the hash; concurrent requests share the same limit.
        with db(write=True) as conn:
            conn.execute('DELETE FROM login_attempts WHERE stamp<=?', (now - LOGIN_WINDOW,))
            count, oldest = conn.execute('SELECT COUNT(*), MIN(stamp) FROM login_attempts').fetchone()
            if count >= LOGIN_LIMIT:
                return jsonify(error='Слишком много попыток. Попробуйте позже.'), 429, {'Retry-After': str(oldest + LOGIN_WINDOW - now)}
            conn.execute('INSERT INTO login_attempts (stamp) VALUES (?)', (now,))
        matches = check_password_hash(password_hash, password)
        if not matches or username != 'admin':
            abort(401, 'Неверный логин или пароль.')
        token = secrets.token_urlsafe(32)
        with db(write=True) as conn:
            previous = current_session(conn)
            if previous:
                conn.execute('DELETE FROM sessions WHERE digest=?', (previous,))
            conn.execute('DELETE FROM sessions WHERE expires<=?', (now,))
            conn.execute('DELETE FROM login_attempts')
            conn.execute('INSERT INTO sessions VALUES (?, ?)', (session_digest(token), now + SESSION_AGE))
        response = jsonify(admin=True)
        response.set_cookie(cookie_name, token, max_age=SESSION_AGE, httponly=True, samesite='Strict', secure=not local)
        return response

    @app.post('/api/admin/logout')
    def logout():
        with db(write=True) as conn:
            current = current_session(conn)
            if current:
                conn.execute('DELETE FROM sessions WHERE digest=?', (current,))
        response = jsonify(admin=False)
        response.delete_cookie(cookie_name, httponly=True, samesite='Strict', secure=not local)
        return response

    @app.post('/api/admin/channels')
    @app.put('/api/admin/channels/<cid>')
    @app.delete('/api/admin/channels/<cid>')
    def mutate_channel(cid=None):
        with db(write=True) as conn:
            if not current_session(conn):
                abort(401, 'Сеанс завершён. Войдите в кабинет снова.')
            payload = request.get_json()
            if not isinstance(payload, dict):
                abort(400)
            if cid is not None:
                if not CHANNEL_ID.fullmatch(cid):
                    abort(404)
                stored = conn.execute('SELECT data FROM channels WHERE id=?', (cid,)).fetchone()
                if stored is None:
                    abort(409, 'Канала уже нет в каталоге. Обновите список.')
                if json.loads(stored[0]) != payload.get('previous'):
                    abort(409, 'Канал уже изменён. Обновите список и откройте его заново.')
            if request.method == 'DELETE':
                conn.execute('DELETE FROM channels WHERE id=?', (cid,))
            else:
                try:
                    row = channel(payload.get('channel'))
                except ValueError as exc:
                    abort(400, str(exc))
                if not row['link'] and (cid is None or payload['previous']['link']):
                    abort(400, 'Укажите ссылку на канал вида t.me/…')
                encoded = json.dumps(row, ensure_ascii=False)
                if cid is None:
                    try:
                        conn.execute('INSERT INTO channels (id, data) VALUES (?, ?)', (row['id'], encoded))
                    except sqlite3.IntegrityError:
                        abort(409, 'Канал с таким ID уже сохранён. Обновите список.')
                elif cid == row['id']:
                    conn.execute('UPDATE channels SET data=? WHERE id=?', (encoded, cid))
                else:
                    abort(400, 'ID канала нельзя менять.')
            conn.execute('UPDATE meta SET revision=revision+1 WHERE id=1')
            state = snapshot(conn)
        return jsonify(state), 201 if request.method == 'POST' else 200

    return app


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['hash-password'])
    parser.parse_args()
    password = getpass.getpass('Пароль администратора: ')
    if not 6 <= len(password) <= 256:
        parser.error('Пароль должен содержать от 6 до 256 символов.')
    if password != getpass.getpass('Повторите пароль: '):
        parser.error('Пароли не совпадают.')
    print(generate_password_hash(password, method='scrypt:32768:8:1'))
