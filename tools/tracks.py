"""Second course (Nuerburgring): the intro button and the track switch.

The game already loads `<g_TrackID>.dat` as its level (1.dat = Pyongyang), so a second course is mostly data (2.dat, see
tools/nurburgring). The code side is:

  * `chaosmod.Tracks.addButton(dlg)` is called at the end of `Menu.StartDlg`'s constructor (the intro with the "go now!" button).
    It puts a second button next to "go now!" and makes both buttons pick their course before the game's own click handler
    (`StartDlg.PlayerMode` -> `MainMenu.ToRace`) runs. The Pyongyang button gets a priority-1 listener that selects track 1,
    the new button calls ToRace itself after selecting track 2.
  * `Tracks.select(n)` sets `RGameCommon.g_TrackID` and swaps the landmark list (info.txt: photos and texts of Pyongyang
    sights, keyed by waypoint number) for an empty one on other courses: the game puts an object at `path[index]` for each entry.
"""
from avm2dsl import Lex, Math, New, NewObject, Prop, StaticClass

from swfabc import (MN_QNAME, NS_PACKAGE, TRAIT_METHOD, MethodBody, MethodInfo, Multiname, Trait, assemble)

PACKAGE = "chaosmod"
CLASS = "Tracks"

BTN_W, BTN_H = 168, 62
GO_LEFT, GO_TOP, GO_HEIGHT = 162.0, 252.0, 62.0
ORANGE, ORANGE_DARK, WHITE = 0xFF8A00, 0xB85400, 0xFFFFFF
MAP_SCALE = 2809.0       # game units per minimap pixel (hard-coded in RGameClient.decidePosInMap)
LABEL = "Nürburgring"


def _outline():
    """The circuit's outline (tools/nurburgring/outline.json, written by build.py) for the loading screen; None if not built."""
    import json
    import os
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "nurburgring", "outline.json")
    return json.load(open(path)) if os.path.exists(path) else None


PANEL = (62, 205, 330, 246)      # x, y, w, h of the loading picture (replaces the Pyongyang photo and its caption)
INFO_KEYS = []     # waypoint numbers of the Pyongyang landmarks (info.txt), filled in by patch.py


def build_class(b, pub_ns) -> StaticClass:
    C = StaticClass(b, pub_ns, CLASS, PACKAGE)
    dlg = C.slot("dlg", None)
    saved = C.slot("pyongyangInfo", None)
    button = C.slot("button", None)

    Common = Lex("common::RGameCommon")
    Game = Lex("RockRacer").GameCommon

    # select(n): track number + landmark list. The list (Dictionary, keyed by waypoint number) is shared with ui.RInfoWindow, which
    # keeps its own reference, so it is emptied / refilled in place.
    f = C.static_method("select", ["n"])
    n, = f.params
    f.set(Common.g_TrackID, n)
    dic = f.var("dic", Game.CommonRsrMgr.m_Infofile.m_InfoDic)
    with f.if_(saved.eq(None)):
        f.set(saved, NewObject())
        for k in INFO_KEYS:
            f.set(saved[k], dic[k])
    with f.if_(n.eq(1)):
        for k in INFO_KEYS:
            f.set(dic[k], saved[k])
    with f.else_():
        for k in INFO_KEYS:
            f.delete(dic[k])

    # the original button: choose Pyongyang, then the game's own handler starts the race
    f = C.static_method("pick1", ["e"])
    f.do(Lex("chaosmod::Tracks").select(1))

    # the new button: choose the Nuerburgring and start the race the way StartDlg.PlayerMode does
    f = C.static_method("pick2", ["e"])
    f.do(Lex("chaosmod::Tracks").select(2))
    f.do(Prop(Prop(dlg, "_info"), "parent").ToRace(None))

    f = C.static_method("show", ["e"])
    f.set(button.visible, True)

    f = C.static_method("over", ["e"])
    e, = f.params
    f.set(e.currentTarget.alpha, 0.82)

    f = C.static_method("out", ["e"])
    e, = f.params
    f.set(e.currentTarget.alpha, 1)

    # addButton(d): d is the Menu.StartDlg that has just been built
    f = C.static_method("addButton", ["d"])
    d, = f.params
    f.set(dlg, d)
    mc = f.var("mc", Prop(d, "_mc"))
    go = f.var("go", mc.BTT_Racenow)
    f.do(go.addEventListener("click", Lex("chaosmod::Tracks").pick1, False, 1))

    btn = f.var("btn", New(Lex("flash.display::Sprite")))
    g = f.var("g", btn.graphics)
    f.do(g.beginFill(WHITE))
    f.do(g.drawRoundRect(0, 0, BTN_W, BTN_H, 26, 26))
    f.do(g.endFill())
    f.do(g.beginFill(ORANGE_DARK))
    f.do(g.drawRoundRect(4, 4, BTN_W - 8, BTN_H - 8, 22, 22))
    f.do(g.endFill())
    f.do(g.beginFill(ORANGE))
    f.do(g.drawRoundRect(5, 5, BTN_W - 10, BTN_H - 14, 20, 20))
    f.do(g.endFill())

    fmt = f.var("fmt", New(Lex("flash.text::TextFormat"), ["Arial", 25, WHITE, True]))
    f.set(fmt.align, "center")
    t = f.var("t", New(Lex("flash.text::TextField")))
    f.set(t.defaultTextFormat, fmt)
    f.set(t.selectable, False)
    f.set(t.mouseEnabled, False)
    f.set(t.width, BTN_W)
    f.set(t.height, 36)
    f.set(t.y, 5)
    f.set(t.text, LABEL)
    f.set(t.filters, New(Lex("Array"), [New(Lex("flash.filters::GlowFilter"), [ORANGE_DARK, 1, 3, 3, 8, 2])]))
    f.do(btn.addChild(t))
    fmt2 = f.var("fmt2", New(Lex("flash.text::TextFormat"), ["Arial", 11, WHITE, True]))
    f.set(fmt2.align, "center")
    t2 = f.var("t2", New(Lex("flash.text::TextField")))
    f.set(t2.defaultTextFormat, fmt2)
    f.set(t2.selectable, False)
    f.set(t2.mouseEnabled, False)
    f.set(t2.width, BTN_W)
    f.set(t2.height, 18)
    f.set(t2.y, 38)
    f.set(t2.text, "practice")
    f.do(btn.addChild(t2))

    f.set(btn.buttonMode, True)
    f.set(btn.useHandCursor, True)
    f.set(btn.mouseChildren, False)
    f.do(btn.addEventListener("click", Lex("chaosmod::Tracks").pick2))
    f.do(btn.addEventListener("rollOver", Lex("chaosmod::Tracks").over))
    f.do(btn.addEventListener("rollOut", Lex("chaosmod::Tracks").out))
    # to the left of "go now!", same baseline
    f.set(btn.name, "trackBtn")
    f.set(button, btn)
    # to the left of "go now!" once the dialog's slide-in has finished (the artwork of that button ends up at 162..292 x 252..314
    # in the dialog's coordinates; its own origin and the animation make go.x unusable here)
    f.set(btn.x, GO_LEFT - BTN_W - 14)
    f.set(btn.y, GO_TOP + (GO_HEIGHT - BTN_H) / 2)
    f.set(btn.visible, False)
    f.do(mc.addEventListener("startDlgEnd", Lex("chaosmod::Tracks").show))
    f.do(mc.addChild(btn))

    # afterInitGo(c): c is the RGameClient; InitGo has just built the HUD, including the minimap outline (class mini_mapPY, the
    # Pyongyang street map from symbol.dat). On other courses draw the circuit instead. The game places the car's dot with
    # x = (loc.x + |gridMin.x|) / 2809, y = height - (loc.z + |gridMin.z|) / 2809 (+ 50), so the picture uses the same scale and is
    # as large as the cell grid (an invisible rectangle fixes the size) whatever the circuit's own extent.
    f = C.static_method("afterInitGo", ["c"])
    c, = f.params
    with f.if_(Common.g_TrackID.ne(1)):
        mm = f.var("mm", c.m_miniMap)
        old = f.var("old", mm.getChildAt(0))
        lp = f.var("lp", c.m_Terrain.m_path.m_lPath)
        gmin = f.var("gmin", c.m_Terrain.m_gridMinLoc)
        gmax = f.var("gmax", c.m_Terrain.m_gridMaxLoc)
        ox = f.var("ox", Math.abs(gmin.x))
        oz = f.var("oz", Math.abs(gmin.z))
        w = f.var("w", (gmax.x - gmin.x) / MAP_SCALE)
        h = f.var("h", (gmax.z - gmin.z) / MAP_SCALE)
        sp = f.var("sp", New(Lex("flash.display::Sprite")))
        g = f.var("g", sp.graphics)
        f.do(g.beginFill(0, 0))
        f.do(g.drawRect(0, 0, w, h))
        f.do(g.endFill())
        for width, color, alpha in ((7, 0x000000, 0.4), (3.5, 0x22DD22, 1)):
            f.do(g.lineStyle(width, color, alpha))
            f.do(g.moveTo((lp[0].x + ox) / MAP_SCALE, h - (lp[0].z + oz) / MAP_SCALE))
            i = f.var("i", 1)
            with f.while_(i < lp.length):
                f.do(g.lineTo((lp[i].x + ox) / MAP_SCALE, h - (lp[i].z + oz) / MAP_SCALE))
                f.set(i, i + 1)
        f.set(sp.x, old.x)
        f.set(sp.y, old.y)
        f.do(mm.removeChildAt(0))
        f.do(mm.addChildAt(sp, 0))
        f.set(c.m_minMapWidth, sp.width)
        f.set(c.m_minMapHeight, sp.height)

    # afterLoadingInit(c): c is the Menu.RLoadingCourse that has just been built. Its picture (a Pyongyang photo) and caption are part
    # of the page, so on other courses a panel is drawn over them: circuit outline, name and length.
    f = C.static_method("afterLoadingInit", ["c"])
    c, = f.params
    outline = _outline()
    with f.if_(Common.g_TrackID.ne(1)):
        px, py, pw, ph = PANEL
        mc = f.var("mc", Prop(c, "_mc"))
        sp = f.var("sp", New(Lex("flash.display::Sprite")))
        g = f.var("g", sp.graphics)
        f.do(g.beginFill(WHITE))
        f.do(g.drawRoundRect(px, py, pw, ph, 26, 26))
        f.do(g.endFill())
        f.do(g.beginFill(0x0D2B14))
        f.do(g.drawRoundRect(px + 5, py + 5, pw - 10, ph - 10, 21, 21))
        f.do(g.endFill())
        if outline:
            size = 168.0
            cx, cy = px + pw * 0.5, py + ph * 0.56
            pts = [(cx + (x - 0.5) * size, cy + (0.5 - y) * size) for x, y in outline["points"]]
            for width, color, alpha in ((8, 0x000000, 0.45), (4, 0x33E633, 1)):
                f.do(g.lineStyle(width, color, alpha))
                f.do(g.moveTo(round(pts[0][0], 1), round(pts[0][1], 1)))
                for x, y in pts[1:] + pts[:1]:
                    f.do(g.lineTo(round(x, 1), round(y, 1)))
        head = f.var("head", New(Lex("flash.text::TextFormat"), ["Arial", 22, 0xB8F000, True]))
        t1 = f.var("t1", New(Lex("flash.text::TextField")))
        f.set(t1.defaultTextFormat, head)
        f.set(t1.selectable, False)
        f.set(t1.width, pw - 24)
        f.set(t1.height, 32)
        f.set(t1.x, px + 14)
        f.set(t1.y, py + 12)
        f.set(t1.text, "Loading " + LABEL + " ...")
        f.set(t1.filters, New(Lex("Array"), [New(Lex("flash.filters::GlowFilter"), [0x000000, 1, 3, 3, 6, 2])]))
        f.do(sp.addChild(t1))
        small = f.var("small", New(Lex("flash.text::TextFormat"), ["Arial", 13, 0xCFE8CF, False]))
        t2 = f.var("t2", New(Lex("flash.text::TextField")))
        f.set(t2.defaultTextFormat, small)
        f.set(t2.selectable, False)
        f.set(t2.width, pw - 24)
        f.set(t2.height, 20)
        f.set(t2.x, px + 14)
        f.set(t2.y, py + ph - 30)
        f.set(t2.text, "Grand Prix circuit  ·  %.1f km" % (outline["length_km"] if outline else 5.1))
        f.do(sp.addChild(t2))
        f.do(mc.addChild(sp))
    return C


def hook_game(abc, log) -> None:
    """Menu.StartDlg's constructor: ... ; Tracks.addButton(this)"""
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

    cls = abc.find_class("Menu.StartDlg")
    body = abc.methods[abc.instances[cls].iinit].body
    if body.code[-1:] != bytes([0x47]):                  # returnvoid
        raise RuntimeError("StartDlg constructor doesn't end in returnvoid")
    tracks = qname(ns(NS_PACKAGE, PACKAGE), CLASS)
    add = qname(ns(NS_PACKAGE, ""), "addButton")
    tail, _ = assemble([("getlex", tracks), ("getlocal0",), ("callpropvoid", add, 1), ("returnvoid",)])
    if body.exceptions:
        raise RuntimeError("StartDlg constructor has exception handlers")
    body.code = body.code[:-1] + tail
    body.max_stack = max(body.max_stack, 4)
    log("tracks: StartDlg gets a second course button")

    # wrap a method: original first, then Tracks.<after>(this)
    pub = ns(NS_PACKAGE, "")

    def wrap_after(cls_name, method, after):
        inst = abc.instances[abc.find_class(cls_name)]
        trait = next(x for x in inst.traits if x.kind == TRAIT_METHOD and abc.mn_name(x.name) == method)
        orig = abc.methods[trait.index]
        orig_name = qname(pub, "chaosOrig_" + method)
        code, _ = assemble([("getlocal", 0), ("pushscope",), ("getlocal", 0), ("callpropvoid", orig_name, 0),
                            ("getlex", tracks), ("getlocal", 0), ("callpropvoid", qname(pub, after), 1), ("returnvoid",)])
        m = MethodInfo(list(orig.param_types), orig.return_type, 0, 0, list(orig.options), [])
        abc.methods.append(m)
        mi = len(abc.methods) - 1
        ob = orig.body
        body = MethodBody(mi, 4, 1, ob.init_scope_depth, max(ob.max_scope_depth, ob.init_scope_depth + 1), code, [], [])
        abc.bodies.append(body)
        m.body = body
        inst.traits.append(Trait(orig_name, TRAIT_METHOD, 0, index=trait.index))
        trait.index = mi

    wrap_after("player.RGameClient", "InitGo", "afterInitGo")
    wrap_after("Menu.RLoadingCourse", "init", "afterLoadingInit")
    log("tracks: RGameClient.InitGo (minimap) and RLoadingCourse.init (loading picture) hooked")
