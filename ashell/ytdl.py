"""X music - script tải nhạc YouTube chạy trong a-Shell (iPhone).

Cách dùng:
    python ~/Documents/ytdl.py --setup              # cài đặt / cập nhật (chạy 1 lần)
    python ~/Documents/ytdl.py "LINK1 LINK2 ..."     # tải âm thanh

File tải về nằm ở:  Trên iPhone > a-Shell > XMusic
Tên file dạng: "Tên bài -- Kênh [VIDEOID].m4a" để app X music tự nhận tên và ảnh bìa.

BẢO MẬT
- Chỉ chấp nhận link YouTube hợp lệ. Mỗi link được dựng lại từ mã video/playlist
  (chỉ gồm chữ, số, '-' và '_'), mọi ký tự lạ bị bỏ, nên không thể chèn lệnh qua link.
- Bộ hỗ trợ yt-dlp-ios (mã của người khác) được khoá ở 1 phiên bản cố định và kiểm tra
  dấu vân tay SHA-256 từng file. File bị sửa đổi sẽ bị từ chối, không bao giờ được chạy.
- yt-dlp chỉ cài từ kho chính thức PyPI.

TỰ DỌN
- Mỗi lần tải, file trong a-Shell/XMusic đã nằm đó quá 7 ngày sẽ bị xoá để đỡ tốn bộ nhớ.
  Nhạc đã nhập vào app X music là bản riêng trong app, không bị ảnh hưởng.
  Hãy bấm "Nhập bài đã tải" trong vòng 7 ngày sau khi tải.
"""
import hashlib
import os
import re
import sys
import time

HOME = os.path.expanduser('~')
DOCS = os.path.join(HOME, 'Documents')
OUT_DIR = os.path.join(DOCS, 'XMusic')
HELPER_DIR = os.path.join(DOCS, 'xmusic-helper')
STAMP = os.path.join(DOCS, '.xmusic_last_update')
AUTO_UPDATE_DAYS = 3
PIP_CMD = 'pip install --user --upgrade --disable-pip-version-check yt-dlp yt-dlp-ejs'

# Bộ hỗ trợ yt-dlp-ios, khoá ở commit 5d96080 (13/12/2026) + dấu vân tay SHA-256 từng file.
HELPER_REPO = 'yousif-toama/yt-dlp-ios'
HELPER_COMMIT = '5d96080ca731928045d197e9f860df431890b736'
HELPER_FILES = {
    'ashell_jsc.py': 'c46a3cc8ad726b7365bfaa9bcec2d611fc4989f5b6d7b682796e1406b319c768',
    'ashell_pot.py': '99766ab2be9679a3f1f52823ff92aa88766c3d675a00762e482a54e0cb6786ff',
    'ashell_webview.py': 'e5ba84ab48c6e1da94f086aa8d7478feec2ac3ad1df4b70815097705b577e36f',
    'ashell_pot.js': '6b58e8e78e83192dc8be5919dcdc1030f733bfb66996cce6954cc062858c96fe',
    'bgutils.bundle.js': '50d0216db1d248358a2265a921246b3e76717e139e1c4be314b29bd6ced938ed',
}

ID_RE = re.compile(r'^[A-Za-z0-9_-]{11}$')          # mã video YouTube
LIST_RE = re.compile(r'^[A-Za-z0-9_-]{2,64}$')      # mã playlist
HOSTS = {'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
         'youtu.be', 'www.youtube-nocookie.com', 'youtube-nocookie.com'}


def say(msg):
    print(msg, flush=True)


def run(cmd):
    say('$ ' + cmd)
    try:
        return os.system(cmd)
    except Exception as e:  # a-Shell: os.system chạy lệnh qua ios_system
        say('  (lỗi: %s)' % e)
        return 1


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(65536), b''):
            h.update(block)
    return h.hexdigest()


def helper_ok():
    """True nếu đủ 5 file và đúng dấu vân tay."""
    for name, digest in HELPER_FILES.items():
        p = os.path.join(HELPER_DIR, name)
        if not os.path.isfile(p) or sha256(p) != digest:
            return False
    return True


def install_helper():
    os.makedirs(HELPER_DIR, exist_ok=True)
    for name, digest in HELPER_FILES.items():
        p = os.path.join(HELPER_DIR, name)
        if os.path.isfile(p) and sha256(p) == digest:
            continue
        url = 'https://raw.githubusercontent.com/%s/%s/%s' % (HELPER_REPO, HELPER_COMMIT, name)
        tmp = p + '.tmp'
        run('curl -sSfL -o "%s" "%s"' % (tmp, url))
        if os.path.isfile(tmp) and sha256(tmp) == digest:
            os.replace(tmp, p)
            say('  OK  ' + name)
        else:
            if os.path.isfile(tmp):
                os.remove(tmp)
            say('  LỖI: %s tải về không đúng dấu vân tay, đã bỏ.' % name)


CLEAN_DAYS = 7
# Chỉ dọn các loại file do script này tải về (âm thanh/video và file tải dở).
CLEAN_EXTS = ('.m4a', '.mp4', '.webm', '.opus', '.mp3', '.aac', '.mkv', '.part', '.ytdl', '.tmp')


def cleanup_old(days=CLEAN_DAYS):
    """Xoá file trong a-Shell/XMusic đã nằm đó quá `days` ngày.

    Đây chỉ là BẢN TẢI VỀ để chuyển giao. Nhạc đã nhập vào app X music là một bản
    riêng nằm trong app, KHÔNG bị ảnh hưởng. Chỉ xoá file thường ngay trong thư mục
    XMusic (không vào thư mục con, không theo liên kết), và chỉ các đuôi file ở trên.
    """
    if not os.path.isdir(OUT_DIR):
        return 0
    limit = time.time() - days * 86400
    removed = 0
    freed = 0
    for entry in os.scandir(OUT_DIR):
        try:
            if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                continue
            if not entry.name.lower().endswith(CLEAN_EXTS):
                continue
            st = entry.stat(follow_symlinks=False)
            # Lấy mốc MỚI NHẤT giữa ngày sửa và ngày đổi thông tin file, để không bao giờ
            # xoá nhầm file vừa tải (dù ngày sửa bị đặt về ngày đăng video).
            newest = max(st.st_mtime, st.st_ctime)
            if newest < limit:
                os.remove(entry.path)
                removed += 1
                freed += st.st_size
        except OSError:
            continue
    if removed:
        say('Đã dọn %d file cũ hơn %d ngày trong a-Shell/XMusic (giải phóng %.1f MB). '
            'Nhạc trong app X music không bị ảnh hưởng.' % (removed, days, freed / 1048576))
    return removed


def add_user_site():
    """pip --user cài vào thư mục 'user site'. Ở lần cài đầu, thư mục này mới được tạo
    TRONG lúc script đang chạy nên Python chưa biết tới nó -> thêm vào để import được."""
    try:
        import site
        usp = site.getusersitepackages()
        if usp and os.path.isdir(usp) and usp not in sys.path:
            site.addsitedir(usp)
    except Exception:
        pass
    import importlib
    importlib.invalidate_caches()


def has_ffmpeg():
    """Hỏi chính yt-dlp xem có dùng được ffmpeg không (đúng cách yt-dlp sẽ dùng nó)."""
    try:
        from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor
        return bool(FFmpegPostProcessor(None).available)
    except Exception:
        import shutil
        return shutil.which('ffmpeg') is not None


def setup():
    say('== X music: cài đặt / cập nhật ==')
    os.makedirs(OUT_DIR, exist_ok=True)
    run(PIP_CMD)
    # ffmpeg giúp yt-dlp sửa file m4a dạng DASH của YouTube (FixupM4a).
    run('pkg install ffmpeg')
    install_helper()
    try:
        with open(STAMP, 'w') as f:
            f.write(str(time.time()))
    except OSError:
        pass
    ok = True
    add_user_site()
    try:
        import yt_dlp  # noqa: F401
        say('yt-dlp: ' + yt_dlp.version.__version__)
    except Exception as e:
        ok = False
        say('LỖI: chưa cài được yt-dlp (%s). Kiểm tra mạng rồi chạy lại lệnh này.' % e)
    if not helper_ok():
        ok = False
        say('LỖI: chưa tải đủ bộ hỗ trợ yt-dlp-ios. Kiểm tra mạng rồi chạy lại lệnh này.')
    if has_ffmpeg():
        say('ffmpeg: OK')
    else:
        say('Cảnh báo: chưa có ffmpeg. Vẫn tải được, nhưng file m4a có thể ở dạng DASH, '
            'một số trình phát khó đọc. Hãy chạy:  pkg install ffmpeg  rồi chạy lại lệnh này.')
    if ok:
        say('')
        say('DA CAI XONG  (đã cài xong). Giờ hãy tạo phím tắt "X music" (bước 3 trong hướng dẫn).')
    return 0 if ok else 1


def maybe_auto_update():
    """YouTube hay thay đổi: tự cập nhật yt-dlp (từ PyPI chính thức) vài ngày một lần."""
    try:
        with open(STAMP) as f:
            last = float(f.read().strip())
    except (OSError, ValueError):
        last = 0
    if time.time() - last < AUTO_UPDATE_DAYS * 86400:
        return
    say('Đang cập nhật yt-dlp (vài ngày một lần)...')
    run(PIP_CMD)
    try:
        with open(STAMP, 'w') as f:
            f.write(str(time.time()))
    except OSError:
        pass


def canonical(url):
    """Dựng lại link YouTube sạch từ mã video/playlist. Trả None nếu không hợp lệ."""
    from urllib.parse import urlsplit, parse_qs
    if not re.match(r'^https?://', url, re.I):
        url = 'https://' + url
    try:
        u = urlsplit(url)
    except ValueError:
        return None
    host = (u.hostname or '').lower()
    if host not in HOSTS:
        return None
    q = parse_qs(u.query)
    vid = None
    if host == 'youtu.be':
        vid = u.path.strip('/').split('/')[0]
    elif q.get('v'):
        vid = q['v'][0]
    else:
        m = re.match(r'^/(?:shorts|live|embed|v)/([^/?#]+)', u.path)
        if m:
            vid = m.group(1)
    if vid and ID_RE.match(vid):
        return 'https://www.youtube.com/watch?v=' + vid
    lst = (q.get('list') or [None])[0]
    if lst and LIST_RE.match(lst):
        return 'https://www.youtube.com/playlist?list=' + lst
    return None


def parse_urls(text):
    urls = []
    for raw in re.findall(r'\S+', text):
        raw = raw.strip('"\'<>()[]{}.,;:!?')
        if 'youtu' not in raw.lower():
            continue
        u = canonical(raw)
        if u and u not in urls:
            urls.append(u)
    return urls


def build_opts(playlist, player_clients):
    opts = {
        'format': 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=mp4]/bestaudio/best[ext=mp4]/best',
        'outtmpl': {'default': os.path.join(OUT_DIR, '%(title).120B -- %(uploader,channel|NA).50B [%(id)s].%(ext)s')},
        'restrictfilenames': False,
        'windowsfilenames': True,   # bỏ ký tự lạ (/ \ : * ? " < > |) khỏi tên file
        'noplaylist': not playlist,
        'playlistend': 300,         # giới hạn playlist quá lớn
        'ignoreerrors': 'only_download',
        'retries': 10,
        'fragment_retries': 10,
        'http_chunk_size': 10485760,
        'overwrites': False,
        'updatetime': False,        # ngày của file = ngày tải (không lấy ngày đăng video), để tự dọn đúng
        'continuedl': True,
        'quiet': False,
        'no_warnings': False,
        'fixup': 'detect_or_warn',  # có ffmpeg thì sửa file m4a DASH, không có thì chỉ cảnh báo
    }
    if player_clients:
        opts['extractor_args'] = {'youtube': {'player_client': player_clients}}
    return opts


def download(urls):
    add_user_site()
    try:
        import yt_dlp
    except ImportError:
        say('LỖI: chưa cài yt-dlp. Hãy chạy:  python ~/Documents/ytdl.py --setup')
        return 1
    # Chỉ nạp bộ hỗ trợ khi đúng dấu vân tay.
    if helper_ok():
        if HELPER_DIR not in sys.path:
            sys.path.insert(0, HELPER_DIR)
        for mod in ('ashell_jsc', 'ashell_pot'):
            try:
                __import__(mod)
            except Exception as e:
                say('Cảnh báo: không nạp được %s (%s).' % (mod, e))
    else:
        say('Cảnh báo: bộ hỗ trợ yt-dlp-ios thiếu hoặc bị sửa đổi nên KHÔNG được nạp. '
            'Chạy lại:  python ~/Documents/ytdl.py --setup')

    os.makedirs(OUT_DIR, exist_ok=True)
    failed = []
    # Lần 1: các client mà yt-dlp-ios dùng; lần 2: mặc định của yt-dlp.
    attempts = [['web_safari', 'web_embedded', 'visionos'], None]
    for i, url in enumerate(urls, 1):
        say('')
        say('[%d/%d] %s' % (i, len(urls), url))
        done = False
        for clients in attempts:
            try:
                with yt_dlp.YoutubeDL(build_opts('/playlist?' in url, clients)) as ydl:
                    code = ydl.download([url])
                if code == 0:
                    done = True
                    break
                say('Thử lại theo cách khác...')
            except Exception as e:
                say('Lỗi: %s' % e)
                say('Thử lại theo cách khác...')
        if not done:
            failed.append(url)

    say('')
    if failed:
        say('KHÔNG TẢI ĐƯỢC %d link:' % len(failed))
        for u in failed:
            say('  - ' + u)
        say('Mẹo: chạy  python ~/Documents/ytdl.py --setup  để cập nhật rồi thử lại.')
    ok = len(urls) - len(failed)
    if ok:
        say('XONG! Đã tải %d link vào thư mục a-Shell/XMusic.' % ok)
        say('Mở app X music > Nhập bài đã tải.')
    return 1 if failed else 0


def main(argv):
    if not argv:
        say(__doc__)
        return 1
    if argv[0] in ('--setup', '--update'):
        return setup()
    urls = parse_urls(' '.join(argv))[:50]   # tối đa 50 link mỗi lần
    if not urls:
        say('Không thấy link YouTube hợp lệ nào. Hãy chia sẻ hoặc dán link video/playlist YouTube.')
        return 1
    maybe_auto_update()
    cleanup_old()
    return download(urls)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
