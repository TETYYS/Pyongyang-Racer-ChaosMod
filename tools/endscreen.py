"""Slow-finish end screen (Menu.RCongrate): the player lost to the clock, so say so, and offer a retry.

RCongrate.init picks the screen by finishing time: under 8:00 (WIN_SECONDS; the original game's limit was 8:40) "SUPERB!"
(timeline frame 4: the driver with the trophy), else frame 1 (the car) with "CONGRATULATIONS!" (8:00 to 9 min) or
"YOU MADE IT!". What this patches:

  * Titles: plain strings in the ABC, "CONGRATULATIONS!" -> "LOSER!", "YOU MADE IT!" -> "TOO SLOW!".
  * Pictures: tools/endscreen-art/bitmap_<id>.png are the end screen's three bitmaps (157 sky/road, 159 the car, 190 the SUPERB
    driver). Any of them that differs from the original export is put into the SWF (as lossless bitmaps) in place of the
    original, same size (760x500). See tools/endscreen-art/README.md.
  * Retry button: the "back" button is vector art with a baked-in label. Frame 1 (the slow screens) gets another button, built
    from tools/endscreen-art/retry_button.png (a 2x picture of the whole button, 160x80 stage px, background included);
    frame 4 (SUPERB) puts the original "back" button back. `chaosmod.EndScreen.retry` (a click listener with priority 1 that
    stops the game's own handler) starts a new race of the same course, the way the main menu's "go now" does
    (`RLoadingCourse` page; the scene was already torn down when the end screen came up).
"""
import hashlib
import os
import struct
import zlib

from avm2dsl import Lex, Prop, StaticClass

from swfabc import (MN_QNAME, NS_PACKAGE, TRAIT_METHOD, MethodBody, MethodInfo, Multiname, Tag, Trait, assemble)

PACKAGE = "chaosmod"
CLASS = "EndScreen"

WIN_SECONDS = 480               # finishing faster than this (8:00) is the SUPERB win screen


def u30(n: int) -> bytes:
    """ABC variable-length unsigned integer (pushshort's operand)."""
    out = bytearray()
    while True:
        b, n = n & 0x7F, n >> 7
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)

TITLES = {"CONGRATULATIONS!": "LOSER!", "YOU MADE IT!": "TOO SLOW!"}
TEXTS = {
    "Rather slow, but getting there ": "Too slow! Your snail pace was ",
    "You have driven with courage!\rYour ": "You have driven with courage!\rYour time was ",
    "Not the fastest time but you got here!\rYour ": "Not the fastest time but you got here!\rYour time was ",
    "time was ": "",
}

ART = os.path.join(os.path.dirname(os.path.abspath(__file__)), "endscreen-art")
# bitmap id -> sha256 of the file as exported from the original game (unchanged files are left out of the SWF)
ORIGINAL_BITMAPS = {
    157: "4a281b9a5047a42313a3250a5140f952811601a3a8b31db5344428979a5c08b4",
    159: None,                  # edited (licence plate): always imported
    190: "9ea0fbd480a91a6b958362de41aa7c9e8c1be14fb665fc37d7e0f13219d4ce0c",
}
BITMAP_SIZE = (760, 500)

CONGRATE_SPRITE = 199           # the end screen's timeline (Congrate)
BACK_BUTTON_DEPTH = 8           # where bt_Back sits in it
# the retry picture covers this part of the stage (the button is centred on (652.3, 420.3), 135 x 64.8 px, shadow included)
RETRY_RECT = (572.0, 376.0, 160.0, 80.0)         # x, y, w, h in stage px; the picture is 2x
RETRY_ORIGIN = (652.3, 420.3)                    # the back button's registration point on the stage
RETRY_HIT = (67.5, 32.4)                         # half size of the clickable pill


# ---------------------------------------------------------------------------
# code
# ---------------------------------------------------------------------------

def hook_game(abc, log) -> None:
    for old, new in TITLES.items():
        if abc.strings.count(old) != 1:
            raise RuntimeError("end screen title %r not found exactly once" % old)
        abc.strings[abc.strings.index(old)] = new
    log("endscreen: slow-finish titles -> %s" % ", ".join(TITLES.values()))

    # The text is the branch's sentence + "time was " + "N mins N secs." (the middle part is shared by all three screens), so the
    # shared part is emptied and each branch's sentence says it itself.
    for old, new in TEXTS.items():
        if abc.strings.count(old) != 1:
            raise RuntimeError("end screen text %r not found exactly once" % old)
        abc.strings[abc.strings.index(old)] = new
    log("endscreen: slow-finish text -> 'Too slow! Your snail pace was ...'")

    def string(s):
        if s in abc.strings[1:]:
            return abc.strings.index(s, 1)
        abc.strings.append(s)
        return len(abc.strings) - 1

    def ns(kind, uri):
        si = string(uri)
        for i, (k, n) in enumerate(abc.namespaces):
            if i and k == kind and n == si:
                return i
        abc.namespaces.append((kind, si))
        return len(abc.namespaces) - 1

    def qname(nsi, name):
        si = string(name)
        for i, m in enumerate(abc.multinames):
            if i and m.kind == MN_QNAME and m.ns == nsi and m.name == si:
                return i
        abc.multinames.append(Multiname(MN_QNAME, ns=nsi, name=si))
        return len(abc.multinames) - 1

    # RCongrate.init, then EndScreen.afterInit(this)
    pub = ns(NS_PACKAGE, "")
    me = qname(ns(NS_PACKAGE, PACKAGE), CLASS)
    inst = abc.instances[abc.find_class("Menu.RCongrate")]
    trait = next(x for x in inst.traits if x.kind == TRAIT_METHOD and abc.mn_name(x.name) == "init")
    orig = abc.methods[trait.index]

    # The original win test is `d.minutes < 8 && d.seconds < 40`, which fails for every time whose seconds are 40..59 (7:40 was
    # "LOSER!"). Same-length replacement: `d.minutes * 60 + d.seconds < 480` (20 bytes, padded with nops).
    body_code = bytearray(orig.body.code)
    GETLOCAL1, GETPROPERTY, PUSHBYTE, LESSTHAN, DUP, IFFALSE, POP = 0xD1, 0x66, 0x24, 0xAD, 0x2A, 0x12, 0x29
    at = body_code.find(bytes([GETLOCAL1, GETPROPERTY]))
    while at >= 0:
        # +0 getlocal1  +1 getproperty minutes (3)  +4 pushbyte 8  +6 lessthan  +7 dup  +8 iffalse (4)  +12 pop  +13 getlocal1
        # +14 getproperty seconds (3)  +17 pushbyte 40  +19 lessthan  -> 20 bytes
        if (body_code[at + 4:at + 6] == bytes([PUSHBYTE, 8]) and body_code[at + 6:at + 9] == bytes([LESSTHAN, DUP, IFFALSE])
                and body_code[at + 12:at + 15] == bytes([POP, GETLOCAL1, GETPROPERTY])
                and body_code[at + 17:at + 20] == bytes([PUSHBYTE, 40, LESSTHAN])):
            break
        at = body_code.find(bytes([GETLOCAL1, GETPROPERTY]), at + 1)
    if at < 0:
        raise RuntimeError("end screen win test (minutes < 8 && seconds < 40) not found")
    minutes, seconds = bytes(body_code[at + 1:at + 4]), bytes(body_code[at + 14:at + 17])
    new = (bytes([GETLOCAL1]) + minutes + bytes([PUSHBYTE, 60, 0xA2])          # multiply
           + bytes([GETLOCAL1]) + seconds + bytes([0xA0])                       # add
           + bytes([0x25]) + u30(WIN_SECONDS) + bytes([LESSTHAN]))             # pushshort 480, lessthan
    new += b"\x02" * (20 - len(new))                                            # nop padding keeps the jump offsets valid
    assert len(new) == 20
    body_code[at:at + 20] = new
    orig.body.code = bytes(body_code)
    log("endscreen: SUPERB test fixed (minutes < 8 && seconds < 40 -> minutes * 60 + seconds < %d)" % WIN_SECONDS)
    orig_name = qname(pub, "chaosOrig_init")
    code, _ = assemble([("getlocal", 0), ("pushscope",), ("getlocal", 0), ("callpropvoid", orig_name, 0),
                        ("getlex", me), ("getlocal", 0), ("callpropvoid", qname(pub, "afterInit"), 1), ("returnvoid",)])
    m = MethodInfo(list(orig.param_types), orig.return_type, 0, 0, list(orig.options), [])
    abc.methods.append(m)
    mi = len(abc.methods) - 1
    ob = orig.body
    body = MethodBody(mi, 4, 1, ob.init_scope_depth, max(ob.max_scope_depth, ob.init_scope_depth + 1), code, [], [])
    abc.bodies.append(body)
    m.body = body
    inst.traits.append(Trait(orig_name, TRAIT_METHOD, 0, index=trait.index))
    trait.index = mi
    log("endscreen: RCongrate.init hooked (retry button)")


def build_class(b, pub_ns) -> StaticClass:
    C = StaticClass(b, pub_ns, CLASS, PACKAGE)
    Me = Lex("chaosmod::EndScreen")
    Game = Lex("RockRacer").GameCommon

    # afterInit(page): the slow screens (timeline frame 1) have the retry button in bt_Back's place
    f = C.static_method("afterInit", ["page"])
    page, = f.params
    mc = f.var("mc", Prop(page, "_mc"))
    with f.if_(mc.currentFrame.eq(1)):
        f.do(mc.bt_Back.addEventListener("click", Me.retry, False, 1))

    # retry(e): a new race of the same course ("go now" on the intro does the same: ToRace sets single game, shows the loading page)
    f = C.static_method("retry", ["e"])
    e, = f.params
    f.do(e.stopImmediatePropagation())
    f.set(Game.g_SingleGame, True)
    f.do(Game.BackSoundStop())
    f.do(Game.createPage(Lex("Menu::RLoadingCourse")))
    return C


# ---------------------------------------------------------------------------
# pictures
# ---------------------------------------------------------------------------

def read_png(path):
    """(width, height, RGBA bytes) of an 8-bit, non-interlaced PNG (grey, grey+alpha, RGB, RGB+alpha or palette)."""
    d = open(path, "rb").read()
    if d[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("%s is not a PNG" % path)
    p, idat, plte, trns = 8, [], None, None
    while p < len(d):
        n, kind = struct.unpack_from(">I4s", d, p)
        chunk = d[p + 8:p + 8 + n]
        p += 12 + n
        if kind == b"IHDR":
            w, h, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", chunk)
        elif kind == b"IDAT":
            idat.append(chunk)
        elif kind == b"PLTE":
            plte = chunk
        elif kind == b"tRNS":
            trns = chunk
    if depth != 8 or interlace or ctype not in (0, 2, 3, 4, 6):
        raise ValueError("%s: only 8-bit non-interlaced PNGs are supported (save it again as plain PNG)" % path)
    bpp = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    raw = zlib.decompress(b"".join(idat))
    stride = w * bpp
    rows, prev = [], bytearray(stride)
    for y in range(h):
        ft = raw[y * (stride + 1)]
        cur = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        if ft == 1:
            for i in range(bpp, stride):
                cur[i] = (cur[i] + cur[i - bpp]) & 255
        elif ft == 2:
            for i in range(stride):
                cur[i] = (cur[i] + prev[i]) & 255
        elif ft == 3:
            for i in range(stride):
                cur[i] = (cur[i] + (((cur[i - bpp] if i >= bpp else 0) + prev[i]) >> 1)) & 255
        elif ft == 4:
            for i in range(stride):
                a = cur[i - bpp] if i >= bpp else 0
                b_ = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                pa, pb, pc = abs(b_ - c), abs(a - c), abs(a + b_ - 2 * c)
                pr = a if pa <= pb and pa <= pc else (b_ if pb <= pc else c)
                cur[i] = (cur[i] + pr) & 255
        elif ft != 0:
            raise ValueError("%s: bad PNG filter" % path)
        rows.append(cur)
        prev = cur
    out = bytearray(w * h * 4)
    o = 0
    for cur in rows:
        for x in range(w):
            if ctype == 6:
                px = cur[x * 4:x * 4 + 4]
            elif ctype == 2:
                px = bytes(cur[x * 3:x * 3 + 3]) + b"\xff"
            elif ctype == 0:
                px = bytes((cur[x],) * 3) + b"\xff"
            elif ctype == 4:
                px = bytes((cur[x * 2],) * 3) + bytes((cur[x * 2 + 1],))
            else:
                i = cur[x]
                px = plte[i * 3:i * 3 + 3] + bytes((trns[i] if trns and i < len(trns) else 255,))
            out[o:o + 4] = px
            o += 4
    return w, h, bytes(out)


def lossless2(char_id, w, h, rgba) -> Tag:
    """DefineBitsLossless2: 32-bit ARGB with premultiplied alpha, zlib."""
    argb = bytearray(len(rgba))
    for i in range(0, len(rgba), 4):
        r, g, b_, a = rgba[i:i + 4]
        argb[i:i + 4] = bytes((a, (r * a + 127) // 255, (g * a + 127) // 255, (b_ * a + 127) // 255))
    return Tag(36, struct.pack("<HBHH", char_id, 5, w, h) + zlib.compress(bytes(argb), 9), True)


# ---------------------------------------------------------------------------
# shapes, button, timeline
# ---------------------------------------------------------------------------

class Bits:
    def __init__(self):
        self.v, self.n = 0, 0

    def u(self, value, nbits):
        self.v = (self.v << nbits) | (value & ((1 << nbits) - 1))
        self.n += nbits

    def s(self, value, nbits):
        self.u(value, nbits)

    def bytes(self):
        pad = -self.n % 8
        return (self.v << pad).to_bytes((self.n + pad) // 8, "big")


def nbits_signed(*vals):
    n = 1
    for v in vals:
        while not -(1 << (n - 1)) <= v < (1 << (n - 1)):
            n += 1
    return n


def rect_bytes(x0, x1, y0, y1):
    n = nbits_signed(x0, x1, y0, y1)
    bw = Bits()
    bw.u(n, 5)
    for v in (x0, x1, y0, y1):
        bw.s(v, n)
    return bw.bytes()


def rect_shape(char_id, x0, y0, w, h, fill: bytes) -> Tag:
    """DefineShape (RGB) of the rectangle (x0, y0, w, h in twips, relative to the registration point) with one fill style."""
    bw = Bits()
    nb = nbits_signed(x0, y0, w, h) + 0
    # StyleChangeRecord: moveTo + FillStyle1 = 1
    for bit in (0, 0, 0, 1, 0, 1):
        bw.u(bit, 1)
    bw.u(nb, 5)
    bw.s(x0, nb)
    bw.s(y0, nb)
    bw.u(1, 1)
    for dx, dy in ((w, 0), (0, h), (-w, 0), (0, -h)):
        bw.u(1, 1)
        bw.u(1, 1)
        bw.u(nb - 2, 4)
        bw.u(1, 1)
        bw.s(dx, nb)
        bw.s(dy, nb)
    bw.u(0, 6)
    data = struct.pack("<H", char_id) + rect_bytes(x0, x0 + w, y0, y0 + h) + b"\x01" + fill + b"\x00" + b"\x10" + bw.bytes()
    return Tag(2, data, True)


def bitmap_fill(bitmap_id, x0, y0, px_twips) -> bytes:
    """Fill style: clipped smoothed bitmap, `px_twips` twips per bitmap pixel, its corner at (x0, y0)."""
    bw = Bits()
    bw.u(1, 1)                                   # HasScale
    scale = px_twips * 65536
    n = nbits_signed(scale)
    bw.u(n, 5)
    bw.s(scale, n)
    bw.s(scale, n)
    bw.u(0, 1)                                   # HasRotate
    n = nbits_signed(x0, y0)
    bw.u(n, 5)
    bw.s(x0, n)
    bw.s(y0, n)
    return b"\x41" + struct.pack("<H", bitmap_id) + bw.bytes()


def retry_button(swf, first_id, log) -> tuple:
    """Adds the bitmap, two shapes and the button to the SWF; returns (button id, index of the first new tag's anchor)."""
    w, h, rgba = read_png(os.path.join(ART, "retry_button.png"))
    rx, ry, rw, rh = RETRY_RECT
    if (w, h) != (int(rw * 2), int(rh * 2)):
        raise RuntimeError("retry_button.png must be %dx%d (2x of %gx%g stage px), it is %dx%d"
                           % (rw * 2, rh * 2, rw, rh, w, h))
    bmp, shape, hit, button = first_id, first_id + 1, first_id + 2, first_id + 3
    x0 = round((rx - RETRY_ORIGIN[0]) * 20)
    y0 = round((ry - RETRY_ORIGIN[1]) * 20)
    tags = [
        lossless2(bmp, w, h, rgba),
        rect_shape(shape, x0, y0, round(rw * 20), round(rh * 20), bitmap_fill(bmp, x0, y0, 10)),
        rect_shape(hit, -round(RETRY_HIT[0] * 20), -round(RETRY_HIT[1] * 20), round(RETRY_HIT[0] * 40), round(RETRY_HIT[1] * 40),
                   b"\x00\xff\xff\xff"),
    ]
    rec = lambda flags, char: struct.pack("<BHH", flags, char, 1) + b"\x00" + b"\x00"       # identity matrix, no colour transform
    tags.append(Tag(34, struct.pack("<HBH", button, 0, 0) + rec(0x07, shape) + rec(0x08, hit) + b"\x00", True))
    return button, tags


def sprite_tags(data):
    """The control tags of a DefineSprite's data: (header 4 bytes, [(code, body)])."""
    out, pos = [], 4
    while pos < len(data):
        h = struct.unpack_from("<H", data, pos)[0]
        code, ln = h >> 6, h & 63
        pos += 2
        if ln == 63:
            ln = struct.unpack_from("<I", data, pos)[0]
            pos += 4
        out.append((code, data[pos:pos + ln]))
        pos += ln
    return data[:4], out


def patch_swf(swf, log) -> None:
    char_of = lambda t: struct.unpack_from("<H", t.data, 0)[0]

    # 1. edited bitmaps
    for bid, original in ORIGINAL_BITMAPS.items():
        path = os.path.join(ART, "bitmap_%d.png" % bid)
        if not os.path.exists(path) or (original and hashlib.sha256(open(path, "rb").read()).hexdigest() == original):
            continue
        w, h, rgba = read_png(path)
        if (w, h) != BITMAP_SIZE:
            raise RuntimeError("%s must be %dx%d, it is %dx%d" % (path, *BITMAP_SIZE, w, h))
        idx = next(i for i, t in enumerate(swf.tags) if t.code in (6, 20, 21, 35, 36) and char_of(t) == bid)
        swf.tags[idx] = lossless2(bid, w, h, rgba)
        log("endscreen: bitmap %d replaced by %s" % (bid, os.path.basename(path)))

    # 2. the retry button, before the end screen's timeline
    DEFINERS = (2, 6, 7, 11, 14, 20, 21, 22, 32, 33, 34, 35, 36, 37, 39, 46, 48, 75, 83, 84, 87, 90, 91)
    first_id = max(char_of(t) for t in swf.tags if t.code in DEFINERS) + 1
    button, new_tags = retry_button(swf, first_id, log)
    si = next(i for i, t in enumerate(swf.tags) if t.code == 39 and char_of(t) == CONGRATE_SPRITE)
    swf.tags[si:si] = new_tags
    si += len(new_tags)

    # 3. the timeline: frame 1 (slow) places it where the back button is; frame 4 (SUPERB) places the back button again
    head, controls = sprite_tags(swf.tags[si].data)
    shows, out, done = 0, [], False
    for code, body in controls:
        is_back = (code == 26 and struct.unpack_from("<H", body, 1)[0] == BACK_BUTTON_DEPTH)
        if is_back and not done:
            done = True
            old_char = struct.unpack_from("<H", body, 3)[0]
            out.append((code, body[:3] + struct.pack("<H", button) + body[5:]))
            back_again = (code, body)
            continue
        if code == 1:
            shows += 1
            out.append((code, body))
            if shows == 3:                                  # frame 4 starts here
                out.append((28, struct.pack("<H", BACK_BUTTON_DEPTH)))
                out.append(back_again)
            continue
        out.append((code, body))
    if not done or shows != 4:
        raise RuntimeError("end screen timeline isn't what was expected (back button %s, %d frames)" % (done, shows))
    swf.tags[si] = Tag(39, head + b"".join(Tag(c, b).encode() for c, b in out), True)
    log("endscreen: slow screens get the retry button (character %d; the back button, %d, stays on the SUPERB screen)"
        % (button, old_char))
