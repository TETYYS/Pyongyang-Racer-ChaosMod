"""Build the chaos-enabled game SWF.

    python tools/patch.py                (PYracer.swf -> PYracer_chaos.swf)
    python tools/patch.py IN.swf OUT.swf

Always works from the untouched original, so it is safe to re-run. It does
three things:

1. **Publicize** - private/protected/internal members of the game's own classes
   are moved into the public namespace (when that can't cause a name clash), so
   JavaScript can reach things like `RGameClient.oil` by name.
2. **Inject the bridge** - a new ABC block with `chaosmod.ChaosBridge`, which
   registers ExternalInterface callbacks on the <ruffle-player> element:
       chaosGet(path)            -> value (objects come back as "@ClassName")
       chaosSet(path, value)     -> true
       chaosCall(path, argsArr)  -> return value
       chaosDescribe(path)       -> describeType() XML string
       chaosError()              -> last error message (and clears it)
   Paths are dot-separated, relative to the game's root sprite, or start at a
   class with "Fully.Qualified.Class::" (e.g. "RockRacer::GameCommon.GameClient.oil").
3. **Swap the document class** to `ChaosRoot extends RockRacer`, whose
   constructor runs the original constructor and then `ChaosBridge.init(this)`.
4. **Car physics** - adds `chaosmod.CarPhysics` (drift + rollover, see
   tools/carphysics.py) and wraps a few `player.RCar` methods so they call it.
5. **Faster loading** - replaces the quadratic face search the game runs while
   building the course mesh (~80M interpreted loop steps in Ruffle) with a
   hash lookup, `chaosmod.FaceLookup`; loads textures in parallel and shortens
   the fake progress bar (see tools/loadspeed.py).
6. **Violations** - 6 instead of 3 collision pop-ups end the game (tools/violations.py).
7. **Turn notices** - the policewoman's notices come from the waypoints' curve info, not from waypoint numbers (tools/guides.py).
8. **Memory** - no interactive 3D viewport (it kept every race's scene alive) and a compact height grid (tools/memory.py).
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import carphysics  # noqa: E402
import endscreen  # noqa: E402
import guides  # noqa: E402
import loadspeed  # noqa: E402
import memory  # noqa: E402
import tracks  # noqa: E402
import violations  # noqa: E402
from swfabc import (  # noqa: E402
    Abc, AbcBuilder, ClassInfo, Instance, Multiname, Script, Swf, Trait,
    CLASS_SEALED, MN_MULTINAME, MN_QNAME, NS_NAMESPACE, NS_PACKAGE,
    NS_PACKAGE_INTERNAL, NS_PRIVATE, NS_PROTECTED, NS_STATIC_PROTECTED,
    TRAIT_CLASS, TRAIT_METHOD, TRAIT_SLOT,
)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

DOCUMENT_CLASS = "RockRacer"
ROOT_CLASS = "ChaosRoot"
BRIDGE_PKG = "chaosmod"

# Packages whose classes get publicized ("" = top-level game classes).
# Third-party libraries (fl.*, mx.*, org.papervision3d.*, ...) are left alone.
PUBLICIZE_PACKAGES = {"", "AI", "Const", "Effect", "Menu", "common", "object",
                      "player", "resourcemgr", "ui"}

# Public members of Flash built-in base classes. Publicizing a game member with
# one of these names would clash with the inherited one, so they are skipped.
BUILTIN_NAMES = set("""
constructor toString valueOf hasOwnProperty isPrototypeOf propertyIsEnumerable
setPropertyIsEnumerable toLocaleString prototype length
addEventListener dispatchEvent hasEventListener removeEventListener willTrigger
accessibilityProperties alpha blendMode blendShader cacheAsBitmap filters height
loaderInfo mask mouseX mouseY name opaqueBackground parent root rotation rotationX
rotationY rotationZ scale9Grid scaleX scaleY scaleZ scrollRect stage transform
visible width x y z getBounds getRect globalToLocal localToGlobal hitTestObject
hitTestPoint local3DToGlobal globalToLocal3D metaData cacheAsBitmapMatrix
contextMenu doubleClickEnabled focusRect mouseEnabled tabEnabled tabIndex
accessibilityImplementation needsSoftKeyboard softKeyboardInputAreaOfInterest
requestSoftKeyboard mouseChildren numChildren tabChildren textSnapshot addChild
addChildAt areInaccessibleObjectsUnderPoint contains getChildAt getChildByName
getChildIndex getObjectsUnderPoint removeChild removeChildAt removeChildren
setChildIndex swapChildren swapChildrenAt stopAllMovieClips buttonMode dropTarget
graphics hitArea soundTransform useHandCursor startDrag stopDrag startTouchDrag
stopTouchDrag currentFrame currentFrameLabel currentLabel currentLabels
currentScene enabled framesLoaded isPlaying scenes totalFrames trackAsMenu
addFrameScript gotoAndPlay gotoAndStop nextFrame nextScene play prevFrame
prevScene stop type target bubbles cancelable currentTarget eventPhase clone
formatToString isDefaultPrevented preventDefault stopImmediatePropagation
stopPropagation delay repeatCount running reset start data dataFormat
bitmapData pixelSnapping smoothing id3 bytesLoaded bytesTotal url isBuffering
close load extract content contentLoaderInfo unload unloadAndStop loadBytes
text htmlText textColor textWidth textHeight defaultTextFormat embedFonts
selectable border background autoSize multiline wordWrap maxChars restrict
""".split())


# ---------------------------------------------------------------------------
# 1. publicize
# ---------------------------------------------------------------------------

def publicize(abc: Abc, log) -> int:
    pub_ns = None
    for i, (kind, name) in enumerate(abc.namespaces):
        if i and kind == NS_PACKAGE and (abc.strings[name] if name else "") == "":
            pub_ns = i
            break
    if pub_ns is None:
        if "" not in abc.strings[1:]:
            abc.strings.append("")
        abc.namespaces.append((NS_PACKAGE, abc.strings.index("", 1)))
        pub_ns = len(abc.namespaces) - 1

    hidden_kinds = {NS_PRIVATE, NS_PROTECTED, NS_STATIC_PROTECTED, NS_PACKAGE_INTERNAL}

    # class hierarchy inside this ABC
    by_name = {}
    for ci, inst in enumerate(abc.instances):
        by_name[abc.mn_str(inst.name)] = ci
    parent = {}
    for ci, inst in enumerate(abc.instances):
        parent[ci] = by_name.get(abc.mn_str(inst.super_name))
    children = {ci: [] for ci in parent}
    for ci, p in parent.items():
        if p is not None:
            children[p].append(ci)

    def lineage(ci):
        out = set()
        p = ci
        while p is not None:
            out.add(p)
            p = parent[p]
        stack = [ci]
        while stack:
            c = stack.pop()
            for ch in children[c]:
                if ch not in out:
                    out.add(ch)
                    stack.append(ch)
        return out

    def trait_names(ci):
        names = []
        for t in abc.instances[ci].traits + abc.classes[ci].traits:
            names.append((abc.mn_name(t.name), t.name))
        return names

    # multiname index -> list of classes that declare a trait with it
    usages = {}
    for ci, inst in enumerate(abc.instances):
        pkg = abc.class_name(ci).rpartition(".")[0]
        in_scope = pkg in PUBLICIZE_PACKAGES
        for t in inst.traits + abc.classes[ci].traits:
            m = abc.multinames[t.name]
            if m.kind != MN_QNAME or abc.namespaces[m.ns][0] not in hidden_kinds:
                continue
            usages.setdefault(t.name, []).append((ci, in_scope))

    changed = 0
    for mi, users in usages.items():
        name = abc.mn_name(mi)
        if not name or name in BUILTIN_NAMES:
            continue
        ok = True
        for ci, in_scope in users:
            if not in_scope:
                ok = False
                break
            for other in lineage(ci):
                for nm, idx in trait_names(other):
                    if nm == name and idx != mi:
                        # getter/setter pairs share one multiname; anything else clashes
                        ok = False
                        break
                if not ok:
                    break
            if not ok:
                break
        if ok:
            abc.multinames[mi].ns = pub_ns
            changed += 1
    log("publicized %d members" % changed)
    return changed


# ---------------------------------------------------------------------------
# 2. bridge + ChaosRoot (hand-assembled AVM2)
# ---------------------------------------------------------------------------

def build_bridge_abc(document_class: str) -> bytes:
    b = AbcBuilder()
    abc = b.abc
    PUB = b.ns(NS_PACKAGE, "")
    AS3 = b.ns(NS_NAMESPACE, "http://adobe.com/AS3/2006/builtin")
    PKG = b.ns(NS_PACKAGE, BRIDGE_PKG)

    _cache = {}

    def pub(name):  # QName in the public namespace
        return _q(PUB, name)

    def _q(ns, name):
        key = (ns, name)
        if key not in _cache:
            abc.multinames.append(Multiname(MN_QNAME, ns=ns, name=b.string(name)))
            _cache[key] = len(abc.multinames) - 1
        return _cache[key]

    def multi(name):  # name looked up in public + AS3 (for builtin methods)
        key = ("multi", name)
        if key not in _cache:
            abc.multinames.append(Multiname(MN_MULTINAME, name=b.string(name), ns_set=b.nsset((PUB, AS3))))
            _cache[key] = len(abc.multinames) - 1
        return _cache[key]

    ML = b.multiname_l((PUB,))   # obj[runtimeName]
    S = b.string

    bridge_name = _q(PKG, "ChaosBridge")
    root_name = _q(PUB, ROOT_CLASS)
    q_object = _q(PUB, "Object")
    q_doc = b.qname(document_class)
    q_getdef = b.qname("flash.utils::getDefinitionByName")
    q_describe = b.qname("flash.utils::describeType")
    q_qcn = b.qname("flash.utils::getQualifiedClassName")
    q_ei = b.qname("flash.external::ExternalInterface")
    supers = ["Object", "flash.events::EventDispatcher", "flash.display::DisplayObject",
              "flash.display::InteractiveObject", "flash.display::DisplayObjectContainer",
              "flash.display::Sprite", document_class]
    q_supers = [b.qname(s) if "::" in s or s == document_class else _q(PUB, s) for s in supers]

    # static scope depth: global(1) + Object(1) -> methods start at 3
    SD = 3

    def static_method(name, nparams, code, max_stack, locals_, catch=True):
        m = b.method(nparams, name)
        exc = None
        if catch:
            code = [(":", "try_start")] + code + [
                (":", "try_end"),
                (":", "catch"),
                ("getlocal0",), ("swap",), ("convert_s",), ("setproperty", pub("lastError")),
                ("pushnull",), ("returnvalue",),
            ]
            exc = [("try_start", "try_end", "catch", 0, 0)]
        b.body(m, code, max_stack, locals_, SD, SD + 1, exc)
        return m

    # resolve(path, dropLast) -> [obj, lastKey]
    # locals: 0 cls, 1 path, 2 dropLast, 3 obj, 4 parts, 5 i, 6 n, 7 idx
    m_resolve = static_method("resolve", 2, [
        ("getlocal0",), ("getproperty", pub("root")), ("setlocal3",),
        ("getlocal1",), ("pushstring", S("::")), ("callproperty", multi("indexOf"), 1), ("convert_i",),
        ("setlocal", 7),
        ("getlocal", 7), ("pushbyte", 0), ("iflt", "noclass"),
        ("findpropstrict", q_getdef),
        ("getlocal1",), ("pushbyte", 0), ("getlocal", 7), ("callproperty", multi("substr"), 2),
        ("callproperty", q_getdef, 1), ("setlocal3",),
        ("getlocal1",), ("getlocal", 7), ("pushbyte", 2), ("add",), ("callproperty", multi("substr"), 1),
        ("coerce_s",), ("setlocal1",),
        (":", "noclass"),
        ("getlocal1",), ("pushstring", S("")), ("ifne", "split"),
        ("newarray", 0), ("setlocal", 4), ("jump", "parts"),
        (":", "split"),
        ("getlocal1",), ("pushstring", S(".")), ("callproperty", multi("split"), 1), ("setlocal", 4),
        (":", "parts"),
        ("getlocal", 4), ("getproperty", pub("length")), ("convert_i",), ("setlocal", 6),
        ("getlocal2",), ("iffalse", "nodrop"),
        ("declocal_i", 6),
        (":", "nodrop"),
        ("pushbyte", 0), ("setlocal", 5),
        ("jump", "cond"),
        (":", "loop"), ("label",),
        ("getlocal3",), ("getlocal", 4), ("getlocal", 5), ("getproperty", ML), ("getproperty", ML),
        ("setlocal3",),
        ("inclocal_i", 5),
        (":", "cond"),
        ("getlocal", 5), ("getlocal", 6), ("iflt", "loop"),
        ("getlocal3",), ("getlocal", 4), ("getlocal", 6), ("getproperty", ML), ("newarray", 2),
        ("returnvalue",),
    ], 6, 8, catch=False)

    # wrap(v): primitives pass through, objects become "@ClassName"
    m_wrap = static_method("wrap", 1, [
        ("getlocal1",), ("typeof",), ("coerce_s",), ("setlocal2",),
        ("getlocal2",), ("pushstring", S("object")), ("ifeq", "obj"),
        ("getlocal2",), ("pushstring", S("function")), ("ifeq", "obj"),
        ("getlocal2",), ("pushstring", S("xml")), ("ifeq", "obj"),
        ("getlocal1",), ("returnvalue",),
        (":", "obj"),
        ("getlocal1",), ("pushnull",), ("ifstrictne", "named"),
        ("pushnull",), ("returnvalue",),
        (":", "named"),
        ("pushstring", S("@")),
        ("findpropstrict", q_qcn), ("getlocal1",), ("callproperty", q_qcn, 1),
        ("add",), ("returnvalue",),
    ], 4, 3, catch=False)

    def resolve(path_local, drop):
        return [("getlocal0",), ("getlocal", path_local), ("pushtrue",) if drop else ("pushfalse",),
                ("callproperty", pub("resolve"), 2)]

    # get(path): wrap(resolve(path,false)[0])
    m_get = static_method("get", 1, [
        ("getlocal0",),
        *resolve(1, False), ("pushbyte", 0), ("getproperty", ML),
        ("callproperty", pub("wrap"), 1), ("returnvalue",),
    ], 6, 2)

    # set(path, value): r = resolve(path,true); r[0][r[1]] = value
    m_set = static_method("set", 2, [
        *resolve(1, True), ("setlocal3",),
        ("getlocal3",), ("pushbyte", 0), ("getproperty", ML),
        ("getlocal3",), ("pushbyte", 1), ("getproperty", ML),
        ("getlocal2",), ("setproperty", ML),
        ("pushtrue",), ("returnvalue",),
    ], 6, 4)

    # call(path, args): r = resolve(path,true); wrap(r[0][r[1]].apply(r[0], args))
    m_call = static_method("call", 2, [
        *resolve(1, True), ("setlocal3",),
        ("getlocal3",), ("pushbyte", 0), ("getproperty", ML), ("setlocal", 4),
        ("getlocal0",),
        ("getlocal", 4), ("getlocal3",), ("pushbyte", 1), ("getproperty", ML), ("getproperty", ML),
        ("getlocal", 4), ("getlocal2",), ("callproperty", multi("apply"), 2),
        ("callproperty", pub("wrap"), 1), ("returnvalue",),
    ], 7, 5)

    # describe(path): describeType(resolve(path,false)[0]).toXMLString()
    m_describe = static_method("describe", 1, [
        ("findpropstrict", q_describe),
        *resolve(1, False), ("pushbyte", 0), ("getproperty", ML),
        ("callproperty", q_describe, 1), ("callproperty", multi("toXMLString"), 0), ("returnvalue",),
    ], 6, 2)

    # error(): var e = lastError; lastError = null; return e
    m_error = static_method("error", 0, [
        ("getlocal0",), ("getproperty", pub("lastError")),
        ("getlocal0",), ("pushnull",), ("setproperty", pub("lastError")),
        ("returnvalue",),
    ], 3, 1, catch=False)

    # init(root): store root, register ExternalInterface callbacks
    callbacks = [("chaosGet", "get"), ("chaosSet", "set"), ("chaosCall", "call"),
                 ("chaosDescribe", "describe"), ("chaosError", "error")]
    init_code = [
        ("getlocal0",), ("getlocal1",), ("setproperty", pub("root")),
        ("getlex", q_ei), ("getproperty", pub("available")), ("iffalse", "end"),
    ]
    for js_name, method in callbacks:
        init_code += [
            ("getlex", q_ei), ("pushstring", S(js_name)),
            ("getlocal0",), ("getproperty", pub(method)),
            ("callpropvoid", multi("addCallback"), 2),
        ]
    init_code += [(":", "end"), ("pushtrue",), ("returnvalue",)]
    m_init = static_method("init", 1, init_code, 5, 2)

    # ChaosBridge class
    bridge_iinit = b.method(0, "")
    b.body(bridge_iinit, [("getlocal0",), ("pushscope",), ("getlocal0",), ("constructsuper", 0), ("returnvoid",)],
           1, 1, SD + 1, SD + 2)
    bridge_cinit = b.method(0, "")
    b.body(bridge_cinit, [("returnvoid",)], 0, 1, SD, SD)
    static_traits = [
        Trait(pub("root"), TRAIT_SLOT, 0),
        Trait(pub("lastError"), TRAIT_SLOT, 0, type_name=0),
        Trait(pub("version"), TRAIT_SLOT, 0, vindex=b.string("1"), vkind=0x01),
    ]
    for name, m in (("resolve", m_resolve), ("wrap", m_wrap), ("get", m_get), ("set", m_set),
                    ("call", m_call), ("describe", m_describe), ("error", m_error), ("init", m_init)):
        static_traits.append(Trait(pub(name), TRAIT_METHOD, 0, index=m))
    abc.instances.append(Instance(bridge_name, q_object, CLASS_SEALED, 0, [], bridge_iinit, []))
    abc.classes.append(ClassInfo(bridge_cinit, static_traits))

    # ChaosRoot extends <document class>
    # scope: global + 7 supers = 8 -> cinit 9, instance methods 10
    root_iinit = b.method(0, "")
    b.body(root_iinit, [
        ("getlocal0",), ("pushscope",),
        ("getlocal0",), ("constructsuper", 0),
        ("getlex", bridge_name), ("getlocal0",), ("callpropvoid", pub("init"), 1),
        ("returnvoid",),
    ], 2, 1, 10, 11)
    root_cinit = b.method(0, "")
    b.body(root_cinit, [("returnvoid",)], 0, 1, 9, 9)
    abc.instances.append(Instance(root_name, q_doc, CLASS_SEALED, 0, [], root_iinit, []))
    abc.classes.append(ClassInfo(root_cinit, []))

    # chaosmod.CarPhysics (static-only class, same scope depth as ChaosBridge)
    phys = carphysics.build_class(b, PUB)
    phys_inst, phys_class = phys.build(SD)
    abc.instances.append(phys_inst)
    abc.classes.append(phys_class)

    # chaosmod.FaceLookup (static-only, see tools/loadspeed.py)
    faces = loadspeed.build_class(b, PUB)
    faces_inst, faces_class = faces.build(SD)
    abc.instances.append(faces_inst)
    abc.classes.append(faces_class)

    # chaosmod.Tracks (static-only, see tools/tracks.py)
    trk = tracks.build_class(b, PUB)
    trk_inst, trk_class = trk.build(SD)
    abc.instances.append(trk_inst)
    abc.classes.append(trk_class)

    # chaosmod.EndScreen (static-only, see tools/endscreen.py)
    end = endscreen.build_class(b, PUB)
    end_inst, end_class = end.build(SD)
    abc.instances.append(end_inst)
    abc.classes.append(end_class)

    # script initializer: define all classes
    script_init = b.method(0, "")
    code = [("getlocal0",), ("pushscope",),
            ("getscopeobject", 0), ("getlex", q_object), ("pushscope",), ("getlex", q_object),
            ("newclass", 0), ("popscope",), ("initproperty", bridge_name),
            ("getscopeobject", 0)]
    for q in q_supers:
        code += [("getlex", q), ("pushscope",)]
    code += [("getlex", q_supers[-1]), ("newclass", 1)]
    code += [("popscope",)] * len(q_supers)
    code += [("initproperty", root_name)]
    code += [("getscopeobject", 0), ("getlex", q_object), ("pushscope",), ("getlex", q_object),
             ("newclass", 2), ("popscope",), ("initproperty", phys.qname),
             ("getscopeobject", 0), ("getlex", q_object), ("pushscope",), ("getlex", q_object),
             ("newclass", 3), ("popscope",), ("initproperty", faces.qname),
             ("getscopeobject", 0), ("getlex", q_object), ("pushscope",), ("getlex", q_object),
             ("newclass", 4), ("popscope",), ("initproperty", trk.qname),
             ("getscopeobject", 0), ("getlex", q_object), ("pushscope",), ("getlex", q_object),
             ("newclass", 5), ("popscope",), ("initproperty", end.qname), ("returnvoid",)]
    b.body(script_init, code, 3, 1, 1, 2 + len(q_supers))
    abc.scripts.append(Script(script_init, [
        Trait(bridge_name, TRAIT_CLASS, 0, slot_id=1, index=0),
        Trait(root_name, TRAIT_CLASS, 0, slot_id=2, index=1),
        Trait(phys.qname, TRAIT_CLASS, 0, slot_id=3, index=2),
        Trait(faces.qname, TRAIT_CLASS, 0, slot_id=4, index=3),
        Trait(trk.qname, TRAIT_CLASS, 0, slot_id=5, index=4),
        Trait(end.qname, TRAIT_CLASS, 0, slot_id=6, index=5),
    ]))
    return abc.encode()


# ---------------------------------------------------------------------------

def landmark_keys():
    """Waypoint numbers of the Pyongyang landmarks in info.txt: [[index, title, picture, text], ...]"""
    import json
    raw = open(os.path.join(ROOT, "info.txt"), encoding="utf-8-sig").read()
    return [int(e[0]) for e in json.loads(raw)]


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "PYracer.swf")
    dst = sys.argv[2] if len(sys.argv) > 2 else os.path.join(ROOT, "PYracer_chaos.swf")
    tracks.INFO_KEYS[:] = landmark_keys()
    swf = Swf.load(src)
    if any(name == ROOT_CLASS for _, name in swf.symbol_classes()):
        sys.exit("%s is already patched - point this at the original game SWF" % src)

    abc_tags = swf.abc_tags()
    game_tag = abc_tags[-1]
    flags, name, data = Swf.split_doabc(game_tag)
    abc = Abc(data)
    publicize(abc, print)
    carphysics.hook_game(abc, print)
    loadspeed.hook_game(abc, print)
    tracks.hook_game(abc, print)
    violations.hook_game(abc, print)
    guides.hook_game(abc, print)
    endscreen.hook_game(abc, print)
    memory.hook_game(abc, print)
    violations.patch_swf(swf, print)
    endscreen.patch_swf(swf, print)
    game_tag.data = Swf.make_doabc(name, abc.encode(), flags).data

    bridge = Swf.make_doabc("chaosmod", build_bridge_abc(DOCUMENT_CLASS), 1)
    swf.tags.insert(swf.tags.index(game_tag) + 1, bridge)
    old = swf.set_document_class(ROOT_CLASS)
    print("document class %s -> %s" % (old, ROOT_CLASS))
    swf.save(dst)
    print("wrote", dst)


if __name__ == "__main__":
    main()
