"""Run `claude` in a pseudo-terminal, feed it keys, and render screens to PNG.

Usage: python cli_screenshot.py OUT_DIR MOD_DIR[,MOD_DIR...] REPO_DIR wait:10 'keys:hello' enter wait:60 shot:name
Needs: pip install pyte pillow. Set SHOT_FONT to a .ttf font.
"""
import fcntl, os, pty, select, struct, sys, termios, time
import pyte
from PIL import Image, ImageDraw, ImageFont

COLS, ROWS = 170, 48
OUT = sys.argv[1]
MOD = sys.argv[2]
REPO = sys.argv[3]
STEPS = sys.argv[4:]  # "wait:N", "keys:text", "enter", "shot:name", "esc", "raw:\\x18"

screen = pyte.Screen(COLS, ROWS)
stream = pyte.ByteStream(screen)

pid, fd = pty.fork()
if pid == 0:
    os.chdir(REPO)
    env = dict(os.environ, CLAUDE_CODE_FORCE_SESSION_PERSISTENCE='1', TERM='xterm-256color', COLUMNS=str(COLS), LINES=str(ROWS))
    argv = ['claude']
    for m in MOD.split(','):
        argv += ['--plugin-dir', m]
    os.execvpe('claude', argv, env)

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', ROWS, COLS, 0, 0))


def pump(seconds):
    end = time.time() + seconds
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                return
            stream.feed(data)


FONT = ImageFont.truetype(
    os.environ.get('SHOT_FONT', 'DejaVuSans.ttf'), 26)
CW, CH = 17, 34
PALETTE = {'black': (30, 30, 36), 'red': (224, 108, 117), 'green': (108, 192, 112), 'brown': (229, 192, 123),
           'yellow': (229, 192, 123), 'blue': (97, 175, 239), 'magenta': (198, 120, 221), 'cyan': (86, 182, 194),
           'white': (220, 220, 225), 'default': None}


def color(c, fallback):
    if c in PALETTE:
        return PALETTE[c] or fallback
    if isinstance(c, str) and len(c) == 6:
        try:
            return tuple(int(c[i:i + 2], 16) for i in (0, 2, 4))
        except ValueError:
            pass
    return fallback


def shot(name, save=True):
    bg0, fg0 = (24, 24, 30), (220, 220, 225)
    img = Image.new('RGB', (COLS * CW + 40, ROWS * CH + 40), bg0)
    d = ImageDraw.Draw(img)
    for y in range(ROWS):
        line = screen.buffer[y]
        for x in range(COLS):
            ch = line[x]
            fg, bg = color(ch.fg, fg0), color(ch.bg, bg0)
            if ch.reverse:
                fg, bg = bg, fg
            px, py = 20 + x * CW, 20 + y * CH
            if bg != bg0:
                d.rectangle([px, py, px + CW, py + CH], fill=bg)
            if ch.data.strip():
                d.text((px + CW / 2, py + CH / 2), ch.data, font=FONT, fill=fg, anchor='mm')
    if not save:
        return img
    img.save(f'{OUT}/{name}.png')
    with open(f'{OUT}/{name}.txt', 'w') as f:
        f.write('\n'.join(screen.display))


for step in STEPS:
    kind, _, arg = step.partition(':')
    if kind == 'wait':
        pump(float(arg))
    elif kind == 'keys':
        for c in arg:
            os.write(fd, c.encode())
            pump(0.03)
    elif kind == 'enter':
        os.write(fd, b'\r')
    elif kind == 'raw':
        os.write(fd, arg.encode().decode('unicode_escape').encode())
        pump(0.5)
    elif kind == 'esc':
        os.write(fd, b'\x1b')
    elif kind == 'shot':
        shot(arg)
    elif kind == 'gif':
        # gif:name:frames:crop_x  (crop_x: keep the columns right of it, the pane)
        name, n, cx = (arg.split(':') + ['16', '0'])[:3]
        frames = []
        for _ in range(int(n)):
            pump(0.25)
            img = shot(name, save=False)
            if int(cx):
                img = img.crop((20 + int(cx) * CW, 0, img.width, img.height))
            frames.append(img.resize((img.width // 2, img.height // 2)))
        frames[0].save(f'{OUT}/{name}.gif', save_all=True, append_images=frames[1:], duration=250, loop=0)
os.kill(pid, 9)
