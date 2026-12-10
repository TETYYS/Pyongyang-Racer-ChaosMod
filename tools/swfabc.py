"""Minimal, dependency-free SWF + AVM2 (ABC) toolkit.

Enough to:
  * read/write SWF files and their tag lists (CWS/FWS),
  * parse an ABC (ActionScript 3 bytecode) block into Python objects and
    serialise it back byte-for-byte equivalent,
  * disassemble method bodies into readable text,
  * build brand-new ABC blocks (see AbcBuilder) for injected code.

Only the standard library is used.
"""
from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass, field

# ---------------------------------------------------------------------------
# SWF container
# ---------------------------------------------------------------------------

TAG_END = 0
TAG_SHOW_FRAME = 1
TAG_FILE_ATTRIBUTES = 69
TAG_SYMBOL_CLASS = 76
TAG_DO_ABC = 82
TAG_DO_ABC_DEFINE = 72


@dataclass
class Tag:
    code: int
    data: bytes
    long_form: bool = False

    def encode(self) -> bytes:
        n = len(self.data)
        if n >= 63 or self.long_form:
            return struct.pack("<HI", (self.code << 6) | 63, n) + self.data
        return struct.pack("<H", (self.code << 6) | n) + self.data


class Swf:
    def __init__(self, raw: bytes):
        sig = raw[:3]
        self.version = raw[3]
        if sig == b"CWS":
            body = zlib.decompress(raw[8:])
            self.compressed = True
        elif sig == b"FWS":
            body = raw[8:]
            self.compressed = False
        else:
            raise ValueError("unsupported SWF signature %r (LZMA 'ZWS' not supported)" % sig)
        nbits = body[0] >> 3
        rect_len = (5 + 4 * nbits + 7) // 8
        self.header = body[: rect_len + 4]  # RECT + frame rate + frame count
        p = rect_len + 4
        self.tags: list[Tag] = []
        while p < len(body):
            h = struct.unpack_from("<H", body, p)[0]
            p += 2
            code, n = h >> 6, h & 63
            long_form = False
            if n == 63:
                n = struct.unpack_from("<I", body, p)[0]
                p += 4
                long_form = n < 63
            self.tags.append(Tag(code, body[p : p + n], long_form))
            p += n
            if code == TAG_END:
                break

    @classmethod
    def load(cls, path: str) -> "Swf":
        with open(path, "rb") as f:
            return cls(f.read())

    def encode(self) -> bytes:
        body = self.header + b"".join(t.encode() for t in self.tags)
        length = 8 + len(body)
        if self.compressed:
            return b"CWS" + bytes([self.version]) + struct.pack("<I", length) + zlib.compress(body, 9)
        return b"FWS" + bytes([self.version]) + struct.pack("<I", length) + body

    def save(self, path: str) -> None:
        with open(path, "wb") as f:
            f.write(self.encode())

    # -- DoABC helpers -----------------------------------------------------
    def abc_tags(self) -> list[Tag]:
        return [t for t in self.tags if t.code in (TAG_DO_ABC, TAG_DO_ABC_DEFINE)]

    @staticmethod
    def split_doabc(tag: Tag) -> tuple[int, str, bytes]:
        if tag.code == TAG_DO_ABC_DEFINE:
            return 0, "", tag.data
        flags = struct.unpack_from("<I", tag.data, 0)[0]
        end = tag.data.index(b"\0", 4)
        return flags, tag.data[4:end].decode("utf-8"), tag.data[end + 1 :]

    @staticmethod
    def make_doabc(name: str, abc_bytes: bytes, flags: int = 1) -> Tag:
        return Tag(TAG_DO_ABC, struct.pack("<I", flags) + name.encode() + b"\0" + abc_bytes, True)

    # -- SymbolClass helpers -----------------------------------------------
    def symbol_classes(self) -> list[tuple[int, str]]:
        out = []
        for t in self.tags:
            if t.code == TAG_SYMBOL_CLASS:
                n = struct.unpack_from("<H", t.data, 0)[0]
                p = 2
                for _ in range(n):
                    cid = struct.unpack_from("<H", t.data, p)[0]
                    end = t.data.index(b"\0", p + 2)
                    out.append((cid, t.data[p + 2 : end].decode("utf-8")))
                    p = end + 1
        return out

    def set_document_class(self, new_name: str) -> str:
        """Rename the SymbolClass entry for character 0 (the document class)."""
        for t in self.tags:
            if t.code != TAG_SYMBOL_CLASS:
                continue
            n = struct.unpack_from("<H", t.data, 0)[0]
            p = 2
            entries = []
            old = None
            for _ in range(n):
                cid = struct.unpack_from("<H", t.data, p)[0]
                end = t.data.index(b"\0", p + 2)
                name = t.data[p + 2 : end].decode("utf-8")
                if cid == 0:
                    old, name = name, new_name
                entries.append((cid, name))
                p = end + 1
            if old is not None:
                t.data = struct.pack("<H", len(entries)) + b"".join(
                    struct.pack("<H", c) + s.encode() + b"\0" for c, s in entries
                )
                return old
        raise ValueError("no document class (SymbolClass id 0) found")


# ---------------------------------------------------------------------------
# ABC byte reader / writer
# ---------------------------------------------------------------------------


class Reader:
    def __init__(self, data: bytes, pos: int = 0):
        self.d = data
        self.p = pos

    def u8(self) -> int:
        v = self.d[self.p]
        self.p += 1
        return v

    def u16(self) -> int:
        v = struct.unpack_from("<H", self.d, self.p)[0]
        self.p += 2
        return v

    def s24(self) -> int:
        b = self.d[self.p : self.p + 3]
        self.p += 3
        v = b[0] | (b[1] << 8) | (b[2] << 16)
        return v - (1 << 24) if v & 0x800000 else v

    def u30(self) -> int:
        result = 0
        shift = 0
        for _ in range(5):
            b = self.d[self.p]
            self.p += 1
            result |= (b & 0x7F) << shift
            if not b & 0x80:
                break
            shift += 7
        return result & 0xFFFFFFFF

    def s32(self) -> int:
        # avmplus reads s32 as a variable-length u32 reinterpreted as signed
        # (no sign extension of short encodings).
        v = self.u30()
        return v - (1 << 32) if v & 0x80000000 else v

    def d64(self) -> float:
        v = struct.unpack_from("<d", self.d, self.p)[0]
        self.p += 8
        return v

    def bytes(self, n: int) -> bytes:
        v = self.d[self.p : self.p + n]
        self.p += n
        return v


class Writer:
    def __init__(self):
        self.b = bytearray()

    def u8(self, v):
        self.b.append(v & 0xFF)

    def u16(self, v):
        self.b += struct.pack("<H", v)

    def s24(self, v):
        v &= 0xFFFFFF
        self.b += bytes((v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF))

    def u30(self, v):
        v &= 0xFFFFFFFF
        while True:
            b = v & 0x7F
            v >>= 7
            if v:
                self.b.append(b | 0x80)
            else:
                self.b.append(b)
                return

    def s32(self, v):
        self.u30(v & 0xFFFFFFFF)

    def d64(self, v):
        self.b += struct.pack("<d", v)

    def raw(self, data):
        self.b += data


# ---------------------------------------------------------------------------
# ABC data model
# ---------------------------------------------------------------------------

# namespace kinds
NS_NAMESPACE = 0x08
NS_PACKAGE = 0x16
NS_PACKAGE_INTERNAL = 0x17
NS_PROTECTED = 0x18
NS_EXPLICIT = 0x19
NS_STATIC_PROTECTED = 0x1A
NS_PRIVATE = 0x05
NS_KIND_NAMES = {
    0x08: "Namespace", 0x16: "PackageNamespace", 0x17: "PackageInternalNs",
    0x18: "ProtectedNamespace", 0x19: "ExplicitNamespace",
    0x1A: "StaticProtectedNs", 0x05: "PrivateNamespace",
}

# multiname kinds
MN_QNAME, MN_QNAMEA = 0x07, 0x0D
MN_RTQNAME, MN_RTQNAMEA = 0x0F, 0x10
MN_RTQNAMEL, MN_RTQNAMELA = 0x11, 0x12
MN_MULTINAME, MN_MULTINAMEA = 0x09, 0x0E
MN_MULTINAMEL, MN_MULTINAMELA = 0x1B, 0x1C
MN_TYPENAME = 0x1D

# trait kinds
TRAIT_SLOT, TRAIT_METHOD, TRAIT_GETTER, TRAIT_SETTER = 0, 1, 2, 3
TRAIT_CLASS, TRAIT_FUNCTION, TRAIT_CONST = 4, 5, 6
TRAIT_KIND_NAMES = ["slot", "method", "getter", "setter", "class", "function", "const"]
ATTR_FINAL, ATTR_OVERRIDE, ATTR_METADATA = 0x1, 0x2, 0x4

# method flags
METHOD_NEED_ARGUMENTS = 0x01
METHOD_NEED_ACTIVATION = 0x02
METHOD_NEED_REST = 0x04
METHOD_HAS_OPTIONAL = 0x08
METHOD_SET_DXNS = 0x40
METHOD_HAS_PARAM_NAMES = 0x80

# instance flags
CLASS_SEALED, CLASS_FINAL, CLASS_INTERFACE, CLASS_PROTECTED_NS = 0x01, 0x02, 0x04, 0x08


@dataclass
class Multiname:
    kind: int
    ns: int = 0        # QName / RTQName: namespace index
    name: int = 0      # string index
    ns_set: int = 0    # Multiname / MultinameL
    qname: int = 0     # TypeName base
    params: list = field(default_factory=list)


@dataclass
class MethodInfo:
    param_types: list
    return_type: int
    name: int
    flags: int
    options: list = field(default_factory=list)       # [(val, kind)]
    param_names: list = field(default_factory=list)
    body: "MethodBody | None" = None


@dataclass
class Trait:
    name: int
    kind: int          # low nibble
    attrs: int         # high nibble
    slot_id: int = 0   # slot/disp id
    type_name: int = 0
    vindex: int = 0
    vkind: int = 0
    index: int = 0     # class / function / method index
    metadata: list = field(default_factory=list)


@dataclass
class Instance:
    name: int
    super_name: int
    flags: int
    protected_ns: int
    interfaces: list
    iinit: int
    traits: list


@dataclass
class ClassInfo:
    cinit: int
    traits: list


@dataclass
class Script:
    init: int
    traits: list


@dataclass
class ExceptionInfo:
    frm: int
    to: int
    target: int
    exc_type: int
    var_name: int


@dataclass
class MethodBody:
    method: int
    max_stack: int
    local_count: int
    init_scope_depth: int
    max_scope_depth: int
    code: bytes
    exceptions: list
    traits: list


class Abc:
    def __init__(self, data: bytes | None = None):
        self.minor, self.major = 16, 46
        self.ints = [0]
        self.uints = [0]
        self.doubles = [float("nan")]
        self.strings = [None]
        self.namespaces = [(0, 0)]       # (kind, name_string_index)
        self.ns_sets = [[]]
        self.multinames = [Multiname(0)]
        self.methods: list[MethodInfo] = []
        self.metadata: list[tuple[int, list]] = []   # (name, raw [keys..., values...])
        self.instances: list[Instance] = []
        self.classes: list[ClassInfo] = []
        self.scripts: list[Script] = []
        self.bodies: list[MethodBody] = []
        if data is not None:
            self._parse(data)

    # -- parsing -------------------------------------------------------------
    def _parse(self, data: bytes):
        r = Reader(data)
        self.minor, self.major = r.u16(), r.u16()

        n = r.u30()
        self.ints = [0] + [r.s32() for _ in range(max(n - 1, 0))]
        n = r.u30()
        self.uints = [0] + [r.u30() for _ in range(max(n - 1, 0))]
        n = r.u30()
        self.doubles = [float("nan")] + [r.d64() for _ in range(max(n - 1, 0))]
        n = r.u30()
        self.strings = [None]
        for _ in range(max(n - 1, 0)):
            ln = r.u30()
            self.strings.append(r.bytes(ln).decode("utf-8", errors="surrogateescape"))
        n = r.u30()
        self.namespaces = [(0, 0)] + [(r.u8(), r.u30()) for _ in range(max(n - 1, 0))]
        n = r.u30()
        self.ns_sets = [[]]
        for _ in range(max(n - 1, 0)):
            c = r.u30()
            self.ns_sets.append([r.u30() for _ in range(c)])
        n = r.u30()
        self.multinames = [Multiname(0)]
        for _ in range(max(n - 1, 0)):
            k = r.u8()
            m = Multiname(k)
            if k in (MN_QNAME, MN_QNAMEA):
                m.ns, m.name = r.u30(), r.u30()
            elif k in (MN_RTQNAME, MN_RTQNAMEA):
                m.name = r.u30()
            elif k in (MN_RTQNAMEL, MN_RTQNAMELA):
                pass
            elif k in (MN_MULTINAME, MN_MULTINAMEA):
                m.name, m.ns_set = r.u30(), r.u30()
            elif k in (MN_MULTINAMEL, MN_MULTINAMELA):
                m.ns_set = r.u30()
            elif k == MN_TYPENAME:
                m.qname = r.u30()
                m.params = [r.u30() for _ in range(r.u30())]
            else:
                raise ValueError("bad multiname kind 0x%x" % k)
            self.multinames.append(m)

        self.methods = []
        for _ in range(r.u30()):
            pc = r.u30()
            ret = r.u30()
            ptypes = [r.u30() for _ in range(pc)]
            name = r.u30()
            flags = r.u8()
            mi = MethodInfo(ptypes, ret, name, flags)
            if flags & METHOD_HAS_OPTIONAL:
                mi.options = [(r.u30(), r.u8()) for _ in range(r.u30())]
            if flags & METHOD_HAS_PARAM_NAMES:
                mi.param_names = [r.u30() for _ in range(pc)]
            self.methods.append(mi)

        self.metadata = []
        for _ in range(r.u30()):
            name = r.u30()
            c = r.u30()
            self.metadata.append((name, [r.u30() for _ in range(2 * c)]))

        nclasses = r.u30()
        self.instances = []
        for _ in range(nclasses):
            name, sup, flags = r.u30(), r.u30(), r.u8()
            pns = r.u30() if flags & CLASS_PROTECTED_NS else 0
            intf = [r.u30() for _ in range(r.u30())]
            iinit = r.u30()
            self.instances.append(Instance(name, sup, flags, pns, intf, iinit, self._traits(r)))
        self.classes = [ClassInfo(r.u30(), self._traits(r)) for _ in range(nclasses)]
        self.scripts = [Script(r.u30(), self._traits(r)) for _ in range(r.u30())]

        self.bodies = []
        for _ in range(r.u30()):
            m, ms, lc, isd, msd = r.u30(), r.u30(), r.u30(), r.u30(), r.u30()
            code = r.bytes(r.u30())
            exc = [ExceptionInfo(r.u30(), r.u30(), r.u30(), r.u30(), r.u30()) for _ in range(r.u30())]
            body = MethodBody(m, ms, lc, isd, msd, code, exc, self._traits(r))
            self.bodies.append(body)
            self.methods[m].body = body

    def _traits(self, r: Reader) -> list:
        out = []
        for _ in range(r.u30()):
            name = r.u30()
            kb = r.u8()
            t = Trait(name, kb & 0x0F, kb >> 4)
            if t.kind in (TRAIT_SLOT, TRAIT_CONST):
                t.slot_id, t.type_name, t.vindex = r.u30(), r.u30(), r.u30()
                if t.vindex:
                    t.vkind = r.u8()
            elif t.kind in (TRAIT_CLASS, TRAIT_FUNCTION, TRAIT_METHOD, TRAIT_GETTER, TRAIT_SETTER):
                t.slot_id, t.index = r.u30(), r.u30()
            else:
                raise ValueError("bad trait kind %d" % t.kind)
            if t.attrs & ATTR_METADATA:
                t.metadata = [r.u30() for _ in range(r.u30())]
            out.append(t)
        return out

    # -- serialising -----------------------------------------------------------
    def encode(self) -> bytes:
        w = Writer()
        w.u16(self.minor)
        w.u16(self.major)

        def pool(items, fn):
            w.u30(len(items) if len(items) > 1 else 0)
            for it in items[1:]:
                fn(it)

        pool(self.ints, w.s32)
        pool(self.uints, w.u30)
        pool(self.doubles, w.d64)

        def wstr(s):
            b = s.encode("utf-8", errors="surrogateescape")
            w.u30(len(b))
            w.raw(b)

        pool(self.strings, wstr)
        pool(self.namespaces, lambda ns: (w.u8(ns[0]), w.u30(ns[1])))

        def wnsset(s):
            w.u30(len(s))
            for x in s:
                w.u30(x)

        pool(self.ns_sets, wnsset)

        def wmn(m: Multiname):
            w.u8(m.kind)
            k = m.kind
            if k in (MN_QNAME, MN_QNAMEA):
                w.u30(m.ns)
                w.u30(m.name)
            elif k in (MN_RTQNAME, MN_RTQNAMEA):
                w.u30(m.name)
            elif k in (MN_MULTINAME, MN_MULTINAMEA):
                w.u30(m.name)
                w.u30(m.ns_set)
            elif k in (MN_MULTINAMEL, MN_MULTINAMELA):
                w.u30(m.ns_set)
            elif k == MN_TYPENAME:
                w.u30(m.qname)
                w.u30(len(m.params))
                for p in m.params:
                    w.u30(p)

        pool(self.multinames, wmn)

        w.u30(len(self.methods))
        for mi in self.methods:
            w.u30(len(mi.param_types))
            w.u30(mi.return_type)
            for p in mi.param_types:
                w.u30(p)
            w.u30(mi.name)
            w.u8(mi.flags)
            if mi.flags & METHOD_HAS_OPTIONAL:
                w.u30(len(mi.options))
                for v, k in mi.options:
                    w.u30(v)
                    w.u8(k)
            if mi.flags & METHOD_HAS_PARAM_NAMES:
                for p in mi.param_names:
                    w.u30(p)

        w.u30(len(self.metadata))
        for name, items in self.metadata:
            w.u30(name)
            w.u30(len(items) // 2)
            for x in items:
                w.u30(x)

        w.u30(len(self.instances))
        for inst in self.instances:
            w.u30(inst.name)
            w.u30(inst.super_name)
            w.u8(inst.flags)
            if inst.flags & CLASS_PROTECTED_NS:
                w.u30(inst.protected_ns)
            w.u30(len(inst.interfaces))
            for i in inst.interfaces:
                w.u30(i)
            w.u30(inst.iinit)
            self._wtraits(w, inst.traits)
        for c in self.classes:
            w.u30(c.cinit)
            self._wtraits(w, c.traits)
        w.u30(len(self.scripts))
        for s in self.scripts:
            w.u30(s.init)
            self._wtraits(w, s.traits)

        w.u30(len(self.bodies))
        for b in self.bodies:
            for v in (b.method, b.max_stack, b.local_count, b.init_scope_depth, b.max_scope_depth):
                w.u30(v)
            w.u30(len(b.code))
            w.raw(b.code)
            w.u30(len(b.exceptions))
            for e in b.exceptions:
                for v in (e.frm, e.to, e.target, e.exc_type, e.var_name):
                    w.u30(v)
            self._wtraits(w, b.traits)
        return bytes(w.b)

    @staticmethod
    def _wtraits(w: Writer, traits):
        w.u30(len(traits))
        for t in traits:
            w.u30(t.name)
            w.u8((t.attrs << 4) | t.kind)
            if t.kind in (TRAIT_SLOT, TRAIT_CONST):
                w.u30(t.slot_id)
                w.u30(t.type_name)
                w.u30(t.vindex)
                if t.vindex:
                    w.u8(t.vkind)
            else:
                w.u30(t.slot_id)
                w.u30(t.index)
            if t.attrs & ATTR_METADATA:
                w.u30(len(t.metadata))
                for m in t.metadata:
                    w.u30(m)

    # -- naming helpers ----------------------------------------------------------
    def ns_str(self, i: int) -> str:
        if i == 0:
            return "*"
        kind, name = self.namespaces[i]
        uri = self.strings[name] if name else ""
        if kind == NS_PACKAGE:
            return uri
        short = {NS_PRIVATE: "private", NS_PROTECTED: "protected", NS_PACKAGE_INTERNAL: "internal",
                 NS_STATIC_PROTECTED: "static protected", NS_NAMESPACE: "ns", NS_EXPLICIT: "explicit"}
        return "%s(%s)" % (short.get(kind, hex(kind)), uri)

    def mn_str(self, i: int) -> str:
        if i == 0:
            return "*"
        m = self.multinames[i]
        nm = self.strings[m.name] if m.name else "*"
        if m.kind in (MN_QNAME, MN_QNAMEA):
            ns = self.ns_str(m.ns)
            return ("%s::%s" % (ns, nm)) if ns else nm
        if m.kind in (MN_MULTINAME, MN_MULTINAMEA):
            return nm
        if m.kind in (MN_RTQNAME, MN_RTQNAMEA):
            return "[rt]::" + nm
        if m.kind in (MN_MULTINAMEL, MN_MULTINAMELA, MN_RTQNAMEL, MN_RTQNAMELA):
            return "[runtime name]"
        if m.kind == MN_TYPENAME:
            return "%s.<%s>" % (self.mn_str(m.qname), ", ".join(self.mn_str(p) for p in m.params))
        return "?mn%d" % i

    def mn_name(self, i: int) -> str:
        """Bare local name of a multiname ('' if runtime)."""
        m = self.multinames[i]
        return self.strings[m.name] if m.name and m.kind not in (MN_TYPENAME,) else ""

    def class_name(self, ci: int) -> str:
        return self.mn_str(self.instances[ci].name).replace("::", ".")

    def find_class(self, name: str) -> int:
        for i, inst in enumerate(self.instances):
            full = self.class_name(i)
            if full == name or full.rsplit(".", 1)[-1] == name:
                return i
        raise KeyError(name)


# ---------------------------------------------------------------------------
# Disassembler
# ---------------------------------------------------------------------------

# operand codes:  m=multiname u=u30 s=string i=int U=uint d=double n=namespace
#                 M=method c=class b=u8 j=s24 branch  x=exception  L=lookupswitch
OPCODES = {
    0x01: ("bkpt", ""), 0x02: ("nop", ""), 0x03: ("throw", ""),
    0x04: ("getsuper", "m"), 0x05: ("setsuper", "m"), 0x06: ("dxns", "s"), 0x07: ("dxnslate", ""),
    0x08: ("kill", "u"), 0x09: ("label", ""),
    0x0C: ("ifnlt", "j"), 0x0D: ("ifnle", "j"), 0x0E: ("ifngt", "j"), 0x0F: ("ifnge", "j"),
    0x10: ("jump", "j"), 0x11: ("iftrue", "j"), 0x12: ("iffalse", "j"), 0x13: ("ifeq", "j"),
    0x14: ("ifne", "j"), 0x15: ("iflt", "j"), 0x16: ("ifle", "j"), 0x17: ("ifgt", "j"),
    0x18: ("ifge", "j"), 0x19: ("ifstricteq", "j"), 0x1A: ("ifstrictne", "j"),
    0x1B: ("lookupswitch", "L"), 0x1C: ("pushwith", ""), 0x1D: ("popscope", ""),
    0x1E: ("nextname", ""), 0x1F: ("hasnext", ""), 0x20: ("pushnull", ""),
    0x21: ("pushundefined", ""), 0x22: ("pushconstant", "u"), 0x23: ("nextvalue", ""),
    0x24: ("pushbyte", "b"), 0x25: ("pushshort", "u"), 0x26: ("pushtrue", ""),
    0x27: ("pushfalse", ""), 0x28: ("pushnan", ""), 0x29: ("pop", ""), 0x2A: ("dup", ""),
    0x2B: ("swap", ""), 0x2C: ("pushstring", "s"), 0x2D: ("pushint", "i"),
    0x2E: ("pushuint", "U"), 0x2F: ("pushdouble", "d"), 0x30: ("pushscope", ""),
    0x31: ("pushnamespace", "n"), 0x32: ("hasnext2", "uu"),
    0x35: ("li8", ""), 0x36: ("li16", ""), 0x37: ("li32", ""), 0x38: ("lf32", ""),
    0x39: ("lf64", ""), 0x3A: ("si8", ""), 0x3B: ("si16", ""), 0x3C: ("si32", ""),
    0x3D: ("sf32", ""), 0x3E: ("sf64", ""),
    0x40: ("newfunction", "M"), 0x41: ("call", "u"), 0x42: ("construct", "u"),
    0x43: ("callmethod", "uu"), 0x44: ("callstatic", "Mu"), 0x45: ("callsuper", "mu"),
    0x46: ("callproperty", "mu"), 0x47: ("returnvoid", ""), 0x48: ("returnvalue", ""),
    0x49: ("constructsuper", "u"), 0x4A: ("constructprop", "mu"), 0x4B: ("callsuperid", ""),
    0x4C: ("callproplex", "mu"), 0x4D: ("callinterface", ""), 0x4E: ("callsupervoid", "mu"),
    0x4F: ("callpropvoid", "mu"), 0x50: ("sxi1", ""), 0x51: ("sxi8", ""), 0x52: ("sxi16", ""),
    0x53: ("applytype", "u"), 0x55: ("newobject", "u"), 0x56: ("newarray", "u"),
    0x57: ("newactivation", ""), 0x58: ("newclass", "c"), 0x59: ("getdescendants", "m"),
    0x5A: ("newcatch", "x"), 0x5D: ("findpropstrict", "m"), 0x5E: ("findproperty", "m"),
    0x5F: ("finddef", "m"), 0x60: ("getlex", "m"), 0x61: ("setproperty", "m"),
    0x62: ("getlocal", "u"), 0x63: ("setlocal", "u"), 0x64: ("getglobalscope", ""),
    0x65: ("getscopeobject", "b"), 0x66: ("getproperty", "m"), 0x67: ("getouterscope", "u"),
    0x68: ("initproperty", "m"), 0x6A: ("deleteproperty", "m"), 0x6C: ("getslot", "u"),
    0x6D: ("setslot", "u"), 0x6E: ("getglobalslot", "u"), 0x6F: ("setglobalslot", "u"),
    0x70: ("convert_s", ""), 0x71: ("esc_xelem", ""), 0x72: ("esc_xattr", ""),
    0x73: ("convert_i", ""), 0x74: ("convert_u", ""), 0x75: ("convert_d", ""),
    0x76: ("convert_b", ""), 0x77: ("convert_o", ""), 0x78: ("checkfilter", ""),
    0x80: ("coerce", "m"), 0x81: ("coerce_b", ""), 0x82: ("coerce_a", ""), 0x83: ("coerce_i", ""),
    0x84: ("coerce_d", ""), 0x85: ("coerce_s", ""), 0x86: ("astype", "m"), 0x87: ("astypelate", ""),
    0x88: ("coerce_u", ""), 0x89: ("coerce_o", ""),
    0x90: ("negate", ""), 0x91: ("increment", ""), 0x92: ("inclocal", "u"), 0x93: ("decrement", ""),
    0x94: ("declocal", "u"), 0x95: ("typeof", ""), 0x96: ("not", ""), 0x97: ("bitnot", ""),
    0xA0: ("add", ""), 0xA1: ("subtract", ""), 0xA2: ("multiply", ""), 0xA3: ("divide", ""),
    0xA4: ("modulo", ""), 0xA5: ("lshift", ""), 0xA6: ("rshift", ""), 0xA7: ("urshift", ""),
    0xA8: ("bitand", ""), 0xA9: ("bitor", ""), 0xAA: ("bitxor", ""), 0xAB: ("equals", ""),
    0xAC: ("strictequals", ""), 0xAD: ("lessthan", ""), 0xAE: ("lessequals", ""),
    0xAF: ("greaterthan", ""), 0xB0: ("greaterequals", ""), 0xB1: ("instanceof", ""),
    0xB2: ("istype", "m"), 0xB3: ("istypelate", ""), 0xB4: ("in", ""),
    0xC0: ("increment_i", ""), 0xC1: ("decrement_i", ""), 0xC2: ("inclocal_i", "u"),
    0xC3: ("declocal_i", "u"), 0xC4: ("negate_i", ""), 0xC5: ("add_i", ""),
    0xC6: ("subtract_i", ""), 0xC7: ("multiply_i", ""),
    0xD0: ("getlocal0", ""), 0xD1: ("getlocal1", ""), 0xD2: ("getlocal2", ""), 0xD3: ("getlocal3", ""),
    0xD4: ("setlocal0", ""), 0xD5: ("setlocal1", ""), 0xD6: ("setlocal2", ""), 0xD7: ("setlocal3", ""),
    0xEF: ("debug", "bsbu"), 0xF0: ("debugline", "u"), 0xF1: ("debugfile", "s"),
    0xF2: ("bkptline", "u"), 0xF3: ("timestamp", ""),
}
OPNAMES = {v[0]: k for k, v in OPCODES.items()}


def decode_code(code: bytes):
    """Yield (offset, opname, [operands]) for a method body's bytecode."""
    r = Reader(code)
    while r.p < len(code):
        off = r.p
        op = r.u8()
        if op not in OPCODES:
            yield off, "?0x%02x" % op, []
            continue
        name, fmt = OPCODES[op]
        args = []
        for f in fmt:
            if f == "j":
                args.append(r.s24())
            elif f == "b":
                args.append(r.u8())
            elif f == "L":
                default = r.s24()
                n = r.u30()
                args.append((default, [r.s24() for _ in range(n + 1)]))
            else:
                args.append(r.u30())
        yield off, name, args


def disassemble(abc: Abc, body: MethodBody, indent: str = "    ") -> str:
    lines = []
    for off, name, args in decode_code(body.code):
        _, fmt = OPCODES.get(OPNAMES.get(name, -1), (name, ""))
        parts = []
        for f, a in zip(fmt, args):
            if f == "m":
                parts.append(abc.mn_str(a))
            elif f == "s":
                parts.append(repr(abc.strings[a]))
            elif f == "i":
                parts.append(str(abc.ints[a]))
            elif f == "U":
                parts.append(str(abc.uints[a]))
            elif f == "d":
                parts.append(repr(abc.doubles[a]))
            elif f == "j":
                parts.append("-> %d" % (off + 4 + a))
            elif f == "L":
                parts.append("default->%d cases=%s" % (off + a[0], [off + c for c in a[1]]))
            elif f == "M":
                parts.append("method#%d" % a)
            elif f == "c":
                parts.append("class " + abc.class_name(a))
            else:
                parts.append(str(a))
        lines.append("%s%5d  %-16s %s" % (indent, off, name, ", ".join(parts)))
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Builder for brand-new ABC blocks
# ---------------------------------------------------------------------------


class AbcBuilder:
    """Interns constants and assembles code for a fresh, self-contained ABC."""

    def __init__(self):
        self.abc = Abc()
        self._str = {}
        self._ns = {}
        self._nsset = {}
        self._mn = {}
        self._int = {}
        self._dbl = {}

    # constant pool -------------------------------------------------------------
    def string(self, s: str) -> int:
        if s not in self._str:
            self.abc.strings.append(s)
            self._str[s] = len(self.abc.strings) - 1
        return self._str[s]

    def ns(self, kind: int, uri: str) -> int:
        key = (kind, uri)
        if kind == NS_PRIVATE or key not in self._ns:
            self.abc.namespaces.append((kind, self.string(uri)))
            self._ns[key] = len(self.abc.namespaces) - 1
        return self._ns[key]

    def nsset(self, nss: tuple) -> int:
        if nss not in self._nsset:
            self.abc.ns_sets.append(list(nss))
            self._nsset[nss] = len(self.abc.ns_sets) - 1
        return self._nsset[nss]

    def qname(self, full: str) -> int:
        """'flash.display.Loader' or 'flash.display::Loader' or 'trace' -> QName multiname."""
        if "::" in full:
            pkg, name = full.split("::")
        elif "." in full:
            pkg, name = full.rsplit(".", 1)
        else:
            pkg, name = "", full
        key = ("q", pkg, name)
        if key not in self._mn:
            self.abc.multinames.append(Multiname(MN_QNAME, ns=self.ns(NS_PACKAGE, pkg), name=self.string(name)))
            self._mn[key] = len(self.abc.multinames) - 1
        return self._mn[key]

    def multiname_l(self, nss: tuple) -> int:
        key = ("L", nss)
        if key not in self._mn:
            self.abc.multinames.append(Multiname(MN_MULTINAMEL, ns_set=self.nsset(nss)))
            self._mn[key] = len(self.abc.multinames) - 1
        return self._mn[key]

    def integer(self, v: int) -> int:
        if v not in self._int:
            self.abc.ints.append(v)
            self._int[v] = len(self.abc.ints) - 1
        return self._int[v]

    def double(self, v: float) -> int:
        if v not in self._dbl:
            self.abc.doubles.append(v)
            self._dbl[v] = len(self.abc.doubles) - 1
        return self._dbl[v]

    # methods ---------------------------------------------------------------
    def method(self, params: int = 0, name: str = "", flags: int = 0) -> int:
        self.abc.methods.append(MethodInfo([0] * params, 0, self.string(name) if name else 0, flags))
        return len(self.abc.methods) - 1

    def body(self, method: int, code: list, max_stack: int, local_count: int,
             init_scope: int, max_scope: int, exceptions=None) -> MethodBody:
        """code: list of ('op', *args) tuples and (':', 'name') label markers.
        Branch args and exception from/to/target may reference label names."""
        raw, labels = assemble(code)
        exc = []
        for e in exceptions or []:
            frm, to, target, exc_type, var_name = e
            exc.append(ExceptionInfo(labels[frm], labels[to], labels[target], exc_type, var_name))
        b = MethodBody(method, max_stack, local_count, init_scope, max_scope, raw, exc, [])
        self.abc.bodies.append(b)
        self.abc.methods[method].body = b
        return b


def assemble(code: list) -> tuple[bytes, dict]:
    """Two-pass assembler. Branch operands may be label names.
    (':', 'name') marks a position; ('label',) emits the AVM2 `label` opcode."""
    def encode(labels, final):
        w = Writer()
        here = {}
        for item in code:
            op = item[0]
            if op == ":":
                here[item[1]] = len(w.b)
                continue
            opc = OPNAMES[op]
            _, fmt = OPCODES[opc]
            w.u8(opc)
            args = item[1:]
            if len(args) != len(fmt):
                raise ValueError("%s expects %d operands, got %r" % (op, len(fmt), args))
            for f, a in zip(fmt, args):
                if f == "j":
                    if isinstance(a, str):
                        target = labels.get(a, 0)
                        w.s24(target - (len(w.b) + 3))
                    else:
                        w.s24(a)
                elif f == "b":
                    w.u8(a)
                elif f == "L":
                    raise NotImplementedError("lookupswitch not supported in builder")
                else:
                    w.u30(a)
        return bytes(w.b), here

    _, labels = encode({}, False)
    raw, labels2 = encode(labels, True)
    if labels2 != labels:  # sizes shifted (should not happen: s24 is fixed width)
        raw, labels2 = encode(labels2, True)
    return raw, labels2
