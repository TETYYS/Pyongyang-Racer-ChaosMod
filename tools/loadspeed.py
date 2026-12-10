"""Faster course loading: replaces the game's quadratic face lookup.

While building the terrain, boundary and sea meshes the game looks up every
triangle's face index with a linear search over the whole level:

    for (k = 0; k < m_resMap.m_lGeomFaceIndexBuffer.length; k++)
        if (cell.triIdxbuf[j] == m_resMap.m_lGeomFaceIndexBuffer[k]) {
            ...new Triangle3D(this, m_lGeometryfaces[k]...)...;
            break;
        }

That is ~80 million loop iterations per race start: a fraction of a second
under Flash Player's JIT, but over 10 s in Ruffle's interpreter (see the
"Load is very slow" note in ruffle-rs/ruffle#17639).

hook_game() finds each such loop in the game's bytecode and rewrites only the
search header in place (same byte length, so no other offset moves):

    k = FaceLookup.find(this, cell.triIdxbuf[j]);   // -1 if absent
    if (k >= 0) { ...original Triangle3D code, untouched... }

FaceLookup builds a value -> first-index map once per buffer, so each lookup
is a hash hit. The original loop's tail becomes unreachable and is padded with
nops. It builds the same triangles in the same order.

It also makes PV3D load textures in parallel (_hook_textures) and shortens the
game's fixed post-load progress bar (_hook_intro, INTRO_MS).
"""
from avm2dsl import NewObject, StaticClass
from swfabc import (OPCODES, OPNAMES, MN_MULTINAMEL, MN_QNAME, NS_PACKAGE, TRAIT_METHOD,
                    Multiname, assemble, decode_code)

PACKAGE = "chaosmod"
CLASS = "FaceLookup"
BUFFER = "m_lGeomFaceIndexBuffer"
MAP = "m_resMap"


def build_class(b, pub_ns) -> StaticClass:
    C = StaticClass(b, pub_ns, CLASS, PACKAGE)
    cache_buf = C.slot("cacheBuf", None)
    cache_len = C.slot("cacheLen", -1)
    cache_map = C.slot("cacheMap", None)
    builds = C.slot("builds", 0)     # stats, readable via the chaos bridge
    lookups = C.slot("lookups", 0)

    # find(owner, v): first k with owner.m_resMap.m_lGeomFaceIndexBuffer[k] == v, else -1.
    # The buffer holds ints (readUnsignedShort), so string-keyed Object lookup
    # matches the original `==` comparison.
    f = C.static_method("find", ["owner", "v"], returns=True, fallback=-1)
    owner, v = f.params
    buf = f.var("buf", getattr(getattr(owner, MAP), BUFFER))
    with f.if_(buf.ne(cache_buf).or_(buf.length.ne(cache_len))):
        f.set(cache_buf, buf)
        f.set(cache_len, buf.length)
        f.set(cache_map, NewObject())
        k = f.var("k", buf.length - 1)
        with f.while_(k >= 0):  # backwards, so the first occurrence wins
            f.set(cache_map[buf[k]], k)
            f.set(k, k - 1)
        f.add(builds, 1)
    f.add(lookups, 1)
    r = f.var("r", cache_map[v])
    with f.if_(r.eq(None)):  # undefined == null
        f.ret(-1)
    f.ret(r)
    return C


# ---------------------------------------------------------------------------
# bytecode rewrite
# ---------------------------------------------------------------------------

NOP = OPNAMES["nop"]


def _patch_body(abc, body, find_class, find_name):
    """Rewrites every face-search loop in one method body. Returns the count."""
    ins = list(decode_code(body.code))
    ends = [ins[i + 1][0] if i + 1 < len(ins) else len(body.code) for i in range(len(ins))]
    at = {off: i for i, (off, _, _) in enumerate(ins)}
    code = bytearray(body.code)
    count = 0

    def is_prop(i, name):
        return ins[i][1] == "getproperty" and abc.mn_name(ins[i][2][0]) == name

    def is_rtname(i):
        return ins[i][1] == "getproperty" and abc.multinames[ins[i][2][0]].kind == MN_MULTINAMEL

    def local(i):
        name, args = ins[i][1], ins[i][2]
        if name in ("getlocal", "setlocal", "inclocal_i"):
            return args[0]
        for base in ("getlocal", "setlocal"):
            if name.startswith(base) and name[len(base):].isdigit():
                return int(name[len(base):])
        return None

    for c in range(len(ins)):
        # compare:  getlocal0; getproperty m_resMap; getproperty BUFFER; getlocal K; getproperty [rt]; ifne INC
        if not (c >= 3 and c + 3 < len(ins) and is_prop(c, BUFFER) and is_prop(c - 1, MAP)
                and ins[c - 2][1] == "getlocal0" and ins[c + 1][1] == "getlocal"
                and is_rtname(c + 2) and ins[c + 3][1] == "ifne"):
            continue
        K = ins[c + 1][2][0]
        ifne = c + 3
        inc_off = ins[ifne][0] + 4 + ins[ifne][2][0]
        # loop header before the value expression: pushbyte 0; setlocal K; jump CMP; label
        lab = c - 3
        while lab >= 0 and ins[lab][1] != "label":
            lab -= 1
        if lab < 3 or ins[lab - 1][1] != "jump" or local(lab - 2) != K or ins[lab - 2][1] != "setlocal" \
                or ins[lab - 3][1] != "pushbyte" or ins[lab - 3][2][0] != 0:
            continue
        cmp_off = ins[lab - 1][0] + 4 + ins[lab - 1][2][0]
        # tail: INC: inclocal_i K; CMP: getlocal K; <buffer expr>; getproperty length; iflt LABEL; EXIT:
        if inc_off not in at or cmp_off not in at:
            continue
        inc = at[inc_off]
        if ins[inc][1] != "inclocal_i" or ins[inc][2][0] != K or at[cmp_off] != inc + 1:
            continue
        tail_end = at[cmp_off]
        while tail_end < len(ins) and ins[tail_end][1] != "iflt":
            tail_end += 1
        if tail_end >= len(ins) or ins[tail_end][0] + 4 + ins[tail_end][2][0] != ins[lab][0]:
            continue
        exit_off = ends[tail_end]
        # the Triangle3D block between ifne and INC must end with `jump EXIT`
        if ins[inc - 1][1] != "jump" or ins[inc - 1][0] + 4 + ins[inc - 1][2][0] != exit_off:
            continue

        head_start, head_end = ins[lab - 3][0], ends[ifne]
        # nothing outside the rewritten ranges may branch into them
        targets = set()
        for i, (off, name, args) in enumerate(ins):
            if head_start <= off < head_end or inc_off <= off < exit_off:
                continue
            _, fmt = OPCODES[OPNAMES[name]] if name in OPNAMES else (name, "")
            if fmt == "j":
                targets.add(off + 4 + args[0])
            elif fmt == "L":
                d, cs = args[0]
                targets.add(off + d)
                targets.update(off + x for x in cs)
        for e in body.exceptions:
            targets.update((e.frm, e.to, e.target))
        bad = [t for t in targets if head_start < t < head_end or inc_off <= t < exit_off]
        if bad:
            raise RuntimeError("face-search patch: foreign branch into rewritten range %r" % bad)

        value_expr = bytes(body.code[ends[lab]:ins[c - 2][0]])   # cell.triIdxbuf[j]
        new, _ = assemble([("getlex", find_class), ("getlocal0",)])
        new += value_expr
        tail, _ = assemble([("callproperty", find_name, 2), ("dup",), ("setlocal", K), ("pushbyte", 0)])
        new += tail
        iflt_at = head_start + len(new)
        new += bytes([OPNAMES["iflt"]]) + (exit_off - (iflt_at + 4)).to_bytes(3, "little", signed=True)
        if len(new) > head_end - head_start:
            raise RuntimeError("face-search patch: new header (%d) longer than old (%d)"
                               % (len(new), head_end - head_start))
        new += bytes([NOP]) * (head_end - head_start - len(new))
        code[head_start:head_end] = new
        code[inc_off:exit_off] = bytes([NOP]) * (exit_off - inc_off)
        count += 1

    if count:
        body.code = bytes(code)
        body.max_stack += 2
    return count


# ---------------------------------------------------------------------------
# parallel texture loading + shorter fake progress bar
# ---------------------------------------------------------------------------

# Time from LOAD_FINISH to the READY countdown (game default 10000 ms). The
# loading bar fills over INTRO_MS - 2000 ms and the READY camera starts at
# INTRO_MS - 3000 ms; the countdown itself (5 s) is unchanged.
INTRO_MS = 3000
PV3D_MATERIAL = "org.papervision3d.materials.BitmapFileMaterial"


def _method_body(abc, cls, name, static=False):
    ci = abc.find_class(cls)
    traits = abc.classes[ci].traits if static else abc.instances[ci].traits
    t = next(t for t in traits if t.kind == TRAIT_METHOD and abc.mn_name(t.name) == name)
    return abc.methods[t.index].body


def _ops(body):
    return list(decode_code(body.code))


def _replace(body, start, end, new: bytes):
    """Overwrite body.code[start:end] with `new`, nop-padded to the same length."""
    if len(new) > end - start:
        raise RuntimeError("patch doesn't fit: %d > %d bytes" % (len(new), end - start))
    code = bytearray(body.code)
    code[start:end] = new + bytes([NOP]) * (end - start - len(new))
    body.code = bytes(code)


def _find_seq(abc, body, seq):
    """Finds consecutive ops matching seq = [(opname, mn_local_name_or_None), ...].
    Returns (start, end, ops) of the single match."""
    ops = _ops(body)
    ends = [ops[i + 1][0] if i + 1 < len(ops) else len(body.code) for i in range(len(ops))]
    hits = []
    for i in range(len(ops) - len(seq) + 1):
        ok = True
        for (op, name), (_, o, args) in zip(seq, ops[i:i + len(seq)]):
            if o != op or (name is not None and abc.mn_name(args[0]) != name):
                ok = False
                break
        if ok:
            hits.append((ops[i][0], ends[i + len(seq) - 1], ops[i:i + len(seq)]))
    if len(hits) != 1:
        raise RuntimeError("expected one match for %r, found %d" % (seq, len(hits)))
    return hits[0]


def _hook_textures(abc, qname_in_ns, log):
    """PV3D loads in-memory textures through a strict one-at-a-time queue, and
    Ruffle completes each Loader.loadBytes two frames later, so 146 textures
    take 146 x 2 frames. Start every load as soon as it is queued instead.
    Safe because the game creates a fresh BitmapFileMaterial per texture, so
    each material's `bitmapLoader` only ever holds its own load."""
    q = _method_body(abc, PV3D_MATERIAL, "queueBitmapInMemory")
    ops = _ops(q)
    shape = ["getlocal0", "pushscope", "getlex", "getlocal1", "getproperty", "getproperty", "iftrue",
             "getlex", "getlocal1", "callpropvoid", "getlex", "getlocal1", "getproperty",
             "findpropstrict", "constructprop", "setproperty", "getlex", "getlocal1", "getproperty",
             "getproperty", "getlocal0", "callpropvoid", "getlex", "iffalse", "getlocal0",
             "callpropvoid", "returnvoid"]
    if [o for _, o, _ in ops] != shape:
        raise RuntimeError("queueBitmapInMemory changed shape")
    SUBS, TEX, RT = ops[2][2][0], ops[4][2][0], ops[5][2][0]
    WAIT, AS3_PUSH = ops[7][2][0], ops[9][2][0]
    ARRAY, PUSH, LOADNEXT = ops[13][2][0], ops[21][2][0], ops[25][2][0]
    unshift = qname_in_ns(abc.multinames[AS3_PUSH].ns, "unshift")
    sub_list = [("getlex", SUBS), ("getlocal1",), ("getproperty", TEX), ("getproperty", RT)]
    # if (!subs[name]) { waiting.unshift(obj); subs[name] = [this]; this.loadNextBitmapInMemory(); }
    # else subs[name].push(this);        (loadNext loads waiting[0], i.e. this texture)
    code, _ = assemble([
        ("getlocal0",), ("pushscope",),
        *sub_list, ("iftrue", "known"),
        ("getlex", WAIT), ("getlocal1",), ("callpropvoid", unshift, 1),
        ("getlex", SUBS), ("getlocal1",), ("getproperty", TEX),
        ("findpropstrict", ARRAY), ("constructprop", ARRAY, 0), ("setproperty", RT),
        *sub_list, ("getlocal0",), ("callpropvoid", PUSH, 1),
        ("getlocal0",), ("callpropvoid", LOADNEXT, 0), ("returnvoid",),
        (":", "known"),
        *sub_list, ("getlocal0",), ("callpropvoid", PUSH, 1), ("returnvoid",),
    ])
    q.code = code
    q.max_stack = max(q.max_stack, 5)

    # Completion: don't chain to the next queued texture (it is already loading),
    # and log the name of the texture that actually finished.
    done = _method_body(abc, PV3D_MATERIAL, "loadBitmapInMemoryCompleteHandler")
    s, e, _ = _find_seq(abc, done, [("getlocal0", None), ("callpropvoid", "loadNextBitmapInMemory")])
    _replace(done, s, e, b"")
    s, e, m = _find_seq(abc, done, [("findpropstrict", "String"), ("getlocal", None),
                                    ("getproperty", "texturefileName"), ("callproperty", "String"),
                                    ("coerce_s", None), ("setlocal", None)])
    name_local = m[-1][2][0]
    new, _ = assemble([("getlocal", 3), ("setlocal", name_local)])  # local 3 = _loaderUrls[loader]
    _replace(done, s, e, new)
    _, _, m = _find_seq(abc, done, [("getlex", "_loaderUrls"), ("getlocal0", None),
                                    ("getproperty", "bitmapLoader"), ("getproperty", None)])
    LOADER_URLS, BITMAP_LOADER = m[0][2][0], m[2][2][0]

    # Error: same, and clear the subscribers of the texture that failed rather
    # than whichever one is at the head of the queue.
    err = _method_body(abc, PV3D_MATERIAL, "loadBitmapInMemoryErrorHandler")
    s, e, _ = _find_seq(abc, err, [("getlocal0", None), ("callpropvoid", "loadNextBitmapInMemory")])
    _replace(err, s, e, b"")
    # was: name = String(waiting.shift().texturefileName)  (local 2 is used only here)
    s, e, m = _find_seq(abc, err, [("pushnull", None), ("coerce_s", None), ("setlocal3", None),
                                   ("getlex", "_waitingBitmapsInMemory"), ("callproperty", "shift"),
                                   ("coerce", None), ("setlocal2", None),
                                   ("findpropstrict", "String"), ("getlocal2", None),
                                   ("getproperty", "texturefileName"), ("callproperty", "String"),
                                   ("coerce_s", None), ("setlocal3", None)])
    shift = m[4][2][0]
    new, _ = assemble([("getlex", WAIT), ("callpropvoid", shift, 0),
                       ("getlex", LOADER_URLS), ("getlocal0",), ("getproperty", BITMAP_LOADER),
                       ("getproperty", RT), ("coerce_s",), ("setlocal", 3)])
    _replace(err, s, e, new)
    log("textures: PV3D in-memory texture queue now loads in parallel")


def _push_int(v):
    if 0 <= v < 128:
        return bytes([OPNAMES["pushbyte"], v])
    raw, _ = assemble([("pushshort", v)])
    return raw


def _hook_intro(abc, log):
    """RLoadingCourse.gameReadyTime (10000) and the hard-coded 7000 ms READY
    hand-off -> INTRO_MS and INTRO_MS - 3000."""
    cinit = abc.methods[abc.classes[abc.find_class("Menu.RLoadingCourse")].cinit].body
    s, e, m = _find_seq(abc, cinit, [("pushshort", None), ("setproperty", "gameReadyTime")])
    if m[0][2][0] != 10000:
        raise RuntimeError("gameReadyTime default changed")
    _replace(cinit, s, s + len(_push_int(10000)), _push_int(INTRO_MS))
    loop = _method_body(abc, "Menu.RLoadingCourse", "loop")
    hits = [(off, a) for off, o, a in _ops(loop) if o == "pushshort" and a[0] == 7000]
    if len(hits) != 1:
        raise RuntimeError("READY hand-off constant not found")
    off = hits[0][0]
    _replace(loop, off, off + len(_push_int(7000)), _push_int(INTRO_MS - 3000))
    log("intro: fake loading bar %d ms -> %d ms" % (8000, INTRO_MS - 2000))


def hook_game(abc, log) -> None:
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

    find_class = qname(ns(NS_PACKAGE, PACKAGE), CLASS)
    find_name = qname(ns(NS_PACKAGE, ""), "find")

    names = {}
    for inst in abc.instances:
        for t in inst.traits:
            names[t.index] = "%s.%s" % (abc.mn_name(inst.name), abc.mn_name(t.name))
    patched = []
    for body in abc.bodies:
        n = _patch_body(abc, body, find_class, find_name)
        if n:
            patched.append("%s x%d" % (names.get(body.method, "method#%d" % body.method), n))
    if not patched:
        raise RuntimeError("face-search patch: no loops found - game bytecode changed?")
    log("face lookup: patched " + ", ".join(patched))

    _hook_textures(abc, qname, log)
    _hook_intro(abc, log)
