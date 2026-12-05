"""Read public Telegram channel metadata without any Telegram credentials."""
import base64
import json
import re
import sys
import time
from html.parser import HTMLParser
from io import BytesIO
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from PIL import Image, ImageOps, UnidentifiedImageError

HANDLE = re.compile(r'[a-z][a-z0-9_]{3,31}')
UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch(url, limit, content):
    request = Request(url, headers={'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9'})
    with build_opener(NoRedirect()).open(request, timeout=9) as response:
        if not response.headers.get_content_type().startswith(content):
            raise ValueError('Unexpected content type')
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError('Response too large')
    return data


class Preview(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = {}
        self.avatar = ''
        self.title = ''
        self.in_avatar = False
        self.capture = ''

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'meta' and attrs.get('property') == 'og:title' and attrs.get('content'):
            title = ' '.join(attrs['content'].split())
            self.title = title.encode('utf-16-le')[:320].decode('utf-16-le', 'ignore').strip()
        classes = set(attrs.get('class', '').split())
        wanted = classes & {'tgme_page_extra', 'tgme_header_counter'}
        if wanted:
            self.capture = wanted.pop()
        if 'tgme_page_photo_image' in classes:
            self.in_avatar = tag == 'i'
        if tag == 'img' and (self.in_avatar or 'tgme_page_photo_image' in classes) and not self.avatar:
            self.avatar = attrs.get('src', '')

    def handle_endtag(self, tag):
        if tag == 'i':
            self.in_avatar = False
        if tag == 'div':
            self.capture = ''

    def handle_data(self, text):
        if self.capture:
            self.parts[self.capture] = self.parts.get(self.capture, '') + text


def subscribers(text):
    m = re.fullmatch(r'\s*([0-9][0-9,.\s]*?)\s*([kmb]?)\s+subscribers?\s*', text, re.I)
    if not m:
        return None
    n = re.sub(r'\s+', '', m[1])
    unit = m[2].lower()
    if unit:
        if not re.fullmatch(r'[0-9]{1,6}(?:[.,][0-9]{1,3})?', n):
            return None
        value = round(float(n.replace(',', '.')) * {'k': 1000, 'm': 1000000, 'b': 1000000000}[unit])
    else:
        if not re.fullmatch(r'(?:[0-9]{1,11}|[0-9]{1,3}(?:,[0-9]{3}){1,3})', n):
            return None
        value = int(n.replace(',', ''))
    return (value, bool(unit)) if 0 <= value <= 10**10 else None


def thumbnail(url):
    p = urlsplit(url)
    # Only the public Telegram image CDN, never arbitrary URLs from page content.
    if p.scheme != 'https' or not re.fullmatch(r'cdn[0-9]{1,2}\.telesco\.pe', p.netloc) or not re.fullmatch(r'/file/[a-zA-Z0-9_=-]{10,1500}(?:\.jpg)?', p.path) or p.query or p.fragment:
        raise ValueError('Not a Telegram public avatar')
    photo = fetch(url, 1000000, 'image/')
    if not photo.startswith(b'\xff\xd8\xff'):
        raise ValueError('Not JPEG')
    with Image.open(BytesIO(photo), formats=['JPEG']) as image:
        if image.width > 4096 or image.height > 4096:
            raise ValueError('Avatar dimensions too large')
        output = BytesIO()
        ImageOps.fit(image.convert('RGB'), (160, 160), method=Image.Resampling.LANCZOS).save(output, 'JPEG', quality=82)
        encoded = output.getvalue()
    if not encoded or len(encoded) > 90000:
        raise ValueError('Invalid thumbnail')
    return 'data:image/jpeg;base64,' + base64.b64encode(encoded).decode('ascii')


def lookup(handle):
    result = {'handle': handle, 'checkedAt': int(time.time()) * 1000, 'subs': None, 'approximate': False, 'av': '', 'title': ''}
    for path in (f'{handle}?single', f's/{handle}?before=1'):
        try:
            doc = Preview()
            doc.feed(fetch('https://t.me/' + path, 750000, 'text/html').decode('utf-8', 'replace'))
            number = subscribers(doc.parts.get('tgme_page_extra') or doc.parts.get('tgme_header_counter', ''))
            if not number:
                continue
            if doc.title and not result['title']:
                result['title'] = doc.title
            if result['subs'] is None or (result['approximate'] and not number[1]):
                result['subs'], result['approximate'] = number
            if not result['av'] and doc.avatar:
                try:
                    result['av'] = thumbnail(doc.avatar)
                except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError) as error:
                    print(f'Avatar unavailable ({type(error).__name__})', file=sys.stderr)
            if result['av'] and result['title'] and not result['approximate']:
                break
        except (OSError, ValueError):
            continue
    return result


if __name__ == '__main__':
    if len(sys.argv) != 2 or not HANDLE.fullmatch(sys.argv[1]):
        sys.exit('Only a public Telegram username is accepted')
    print(json.dumps(lookup(sys.argv[1]), separators=(',', ':')))
