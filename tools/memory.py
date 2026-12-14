"""Memory: keeps the game's heap small and stops it growing with every race (under Ruffle).

Two patches to the game's own bytecode:

1. **No interactive viewport.** RGameClient makes its view with `new BasicView(w, h, false, true, CameraType.FREE)`: the `true`
   is `interactive`, which makes Papervision create an InteractiveSceneManager. That hangs listeners on the stage (VirtualMouse's
   KEY_DOWN / KEY_UP ones strongly) and the game never destroys it, so every race played kept its whole 3D scene (viewport, render
   list, meshes, materials, textures) alive for good, and its mouse picking ran over every drawn triangle each frame. Nothing in
   the game uses 3D mouse events (no InteractiveScene3DEvent listener anywhere), so the view is made with `false`.

2. **Compact height grid.** RResourceHeightmap.ReadHeightInfo pushes m_spilt * m_spilt unsigned shorts onto an Array (1800 x 1800
   = 3.24 million on Pyongyang). In Ruffle an Array element is a 16-byte value and `push` grows by doubling: one 64 MB allocation
   (~13 MB in Flash Player). Worse, the garbage collector reads every element of an Array in each collection cycle (every few
   seconds in a race), in one step that can't be split up: when the browser is short of memory and Windows has paged that cold
   grid out, every cycle pages all of it back in at once and the game freezes. The grid is only read as `m_lHeightInfo[i]`, in
   three places in player.RTerrain (GetTerrainType, GetHeightInfo, GetTerrainInfo). It is now kept as the raw little-endian
   shorts in a ByteArray (`chaosHeights`, 6.5 MB, which the collector never looks into), and each of those reads is a call to
   RResourceHeightmap.chaosAt(i), which returns the same value (0 outside the grid, as the Array's `undefined` became 0).
   `m_lHeightInfo` stays an empty Array.

The rest of the leak fixes are in the Ruffle build (weak-keyed Dictionaries, weak event listeners, image Loaders that were never
released): see tools/ruffle-memory-fixes.patch.
"""
from loadspeed import _find_seq, _method_body, _ops, _replace
from swfabc import (MN_MULTINAMEL, MN_MULTINAMELA, MN_QNAME, NS_PACKAGE, TRAIT_CONST, TRAIT_METHOD, TRAIT_SLOT,
                    MethodBody, MethodInfo, Multiname, Trait, assemble)

CLIENT = "player.RGameClient"
TERRAIN = "player.RTerrain"
HEIGHTMAP = "resourcemgr.RResourceHeightmap"
READERS = ("GetTerrainType", "GetHeightInfo", "GetTerrainInfo")
HEIGHTS = "chaosHeights"      # the ByteArray slot
AT = "chaosAt"                # the lookup method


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

    _view_not_interactive(abc, log)
    _compact_heightmap(abc, log, qname, ns)


def _view_not_interactive(abc, log):
    seq = [("findpropstrict", "BasicView"), ("getlex", "m_ViewportWidth"), ("getlex", "m_ViewportHeight"),
           ("pushfalse", None), ("pushtrue", None), ("getlex", "CameraType"), ("getproperty", "FREE"),
           ("constructprop", "BasicView")]
    inst = abc.instances[abc.find_class(CLIENT)]
    hits = []
    for t in inst.traits:
        if t.kind != TRAIT_METHOD:
            continue
        body = abc.methods[t.index].body
        try:
            hits.append((body, _find_seq(abc, body, seq)))
        except RuntimeError:
            pass
    if len(hits) != 1:
        raise RuntimeError("memory: expected one `new BasicView(w, h, false, true, FREE)` in RGameClient, found %d" % len(hits))
    body, (_, _, ops) = hits[0]
    off = ops[4][0]                                   # the `pushtrue` (interactive)
    _replace(body, off, off + 1, assemble([("pushfalse",)])[0])
    log("memory: game view made with interactive = false (no InteractiveSceneManager)")


def _compact_heightmap(abc, log, qname, ns):
    pub = ns(NS_PACKAGE, "")
    utils = ns(NS_PACKAGE, "flash.utils")
    q_heights, q_at = qname(pub, HEIGHTS), qname(pub, AT)
    q_bytearray, q_endian_cls = qname(utils, "ByteArray"), qname(utils, "Endian")
    q_little, q_endian = qname(pub, "LITTLE_ENDIAN"), qname(pub, "endian")
    q_position, q_read_bytes, q_read_ushort = qname(pub, "position"), qname(pub, "readBytes"), qname(pub, "readUnsignedShort")

    ci = abc.find_class(HEIGHTMAP)
    inst = abc.instances[ci]

    # ReadHeightInfo(bytes): was `for (i = 0; i < m_spilt * m_spilt; i++) m_lHeightInfo.push(bytes.readUnsignedShort())`
    read = _method_body(abc, HEIGHTMAP, "ReadHeightInfo")
    ops = _ops(read)
    names = [abc.mn_name(a[0]) for _, o, a in ops if o in ("getproperty", "callproperty", "callpropvoid")]
    if names.count("m_spilt") != 2 or "readUnsignedShort" not in names or "m_lHeightInfo" not in names:
        raise RuntimeError("memory: RResourceHeightmap.ReadHeightInfo changed shape")
    spilt = next(a[0] for _, o, a in ops if o == "getproperty" and abc.mn_name(a[0]) == "m_spilt")
    # chaosHeights = new ByteArray(); chaosHeights.endian = LITTLE_ENDIAN; bytes.readBytes(chaosHeights, 0, m_spilt * m_spilt * 2)
    # (readBytes moves `bytes` on by as much as the reads did; with a length of 0 it would read everything left, which is harmless:
    # nothing is read after the grid, and chaosAt only reads below m_spilt * m_spilt)
    code, _ = assemble([
        ("getlocal0",), ("pushscope",),
        ("getlocal0",), ("findpropstrict", q_bytearray), ("constructprop", q_bytearray, 0), ("setproperty", q_heights),
        ("getlocal0",), ("getproperty", q_heights), ("getlex", q_endian_cls), ("getproperty", q_little),
        ("setproperty", q_endian),
        ("getlocal1",), ("getlocal0",), ("getproperty", q_heights), ("pushbyte", 0),
        ("getlocal0",), ("getproperty", spilt), ("getlocal0",), ("getproperty", spilt), ("multiply",),
        ("pushbyte", 2), ("multiply",),
        ("callpropvoid", q_read_bytes, 3),
        ("returnvoid",),
    ])
    read.code, read.exceptions = code, []
    read.max_stack = max(read.max_stack, 5)
    read.local_count = max(read.local_count, 2)

    # chaosAt(i) = the grid's value i, or 0 outside it (what m_lHeightInfo[i] gave after convert_i)
    code, _ = assemble([
        ("getlocal1",), ("pushbyte", 0), ("iflt", "zero"),
        ("getlocal1",), ("getlocal0",), ("getproperty", spilt), ("getlocal0",), ("getproperty", spilt), ("multiply",),
        ("ifge", "zero"),
        ("getlocal0",), ("getproperty", q_heights), ("dup",),
        ("getlocal1",), ("dup",), ("add",), ("setproperty", q_position),
        ("callproperty", q_read_ushort, 0), ("returnvalue",),
        (":", "zero"), ("pushbyte", 0), ("returnvalue",),
    ])
    abc.methods.append(MethodInfo([0], 0, 0, 0, [], []))
    mi = len(abc.methods) - 1
    body = MethodBody(mi, 4, 2, read.init_scope_depth, read.init_scope_depth + 1, code, [], [])
    abc.bodies.append(body)
    abc.methods[mi].body = body
    # (the class's slots all have slot id 0 = numbered automatically; an explicit id would collide with them)
    slot_ids = [t.slot_id for t in inst.traits if t.kind in (TRAIT_SLOT, TRAIT_CONST)]
    if any(slot_ids):
        raise RuntimeError("memory: RResourceHeightmap has explicitly numbered slots now")
    inst.traits.append(Trait(q_heights, TRAIT_SLOT, 0, slot_id=0, type_name=0))
    inst.traits.append(Trait(q_at, TRAIT_METHOD, 0, index=mi))

    # the reads: `m_heightMap.m_lHeightInfo[i]` -> `m_heightMap.chaosAt(i)`
    patched = []
    for name in READERS:
        body = _method_body(abc, TERRAIN, name)
        ops = _ops(body)
        ends = [ops[i + 1][0] if i + 1 < len(ops) else len(body.code) for i in range(len(ops))]
        sites = []
        for i in range(len(ops) - 3):
            (o0, a0), (o1, a1), (o2, a2), (o3, _) = [(ops[i + k][1], ops[i + k][2]) for k in range(4)]
            if (o0 == "getproperty" and abc.mn_name(a0[0]) == "m_lHeightInfo" and o1 == "getlocal"
                    and o2 == "getproperty" and abc.multinames[a2[0]].kind in (MN_MULTINAMEL, MN_MULTINAMELA)
                    and o3 == "convert_i"):
                sites.append((ops[i][0], ends[i + 3], a1[0]))
        if len(sites) != 1:
            raise RuntimeError("memory: expected one m_lHeightInfo[i] read in RTerrain.%s, found %d" % (name, len(sites)))
        start, end, local = sites[0]
        new, _ = assemble([("getlocal", local), ("callproperty", q_at, 1), ("convert_i",)])
        if len(new) > end - start:
            new, _ = assemble([("getlocal", local), ("callproperty", q_at, 1)])    # (chaosAt returns an integer anyway)
        _replace(body, start, end, new)
        patched.append(name)
    for b in abc.bodies:   # nothing else may read the grid
        if any(o in ("getproperty", "getlex") and abc.mn_name(a[0]) == "m_lHeightInfo" for _, o, a in _ops(b)):
            raise RuntimeError("memory: m_lHeightInfo is still read somewhere")
    log("memory: height grid in a ByteArray (%s read it through chaosAt)" % ", ".join(patched))
