"""The policewoman's turn notices follow the waypoints instead of waypoint numbers.

The game (player.RCar.CheckUpdatePath, player car only) looks at the curve info of the waypoint the car just passed:
1 = "turn right", 2 = "turn left" (the AI also slows down for those), everything else = nothing, except that Pyongyang's
"go straight" notices are hard-coded to the waypoint numbers 5, 29, 36 and 54. A notice is taken down again as soon as the
car's target waypoint changes, so how long it stays up is one waypoint spacing.

Both break when the waypoints are edited (more waypoints = shorter notices, other numbers = notices in the wrong places).
After this patch the notice is carried by the waypoints themselves:

    1 / 2   turn right / left (as before)
    5       go straight (replaces the hard-coded 5, 29, 36, 54)
    4       "the notice stays up": a waypoint with 4 does not take the notice down, so a notice shown at a waypoint
            stays until the car passes the first following waypoint that is not 4
    other   nothing

tools/pyongyang/trackedit.py writes these (inserted waypoints inside a notice's stretch get 4, so editing the path keeps the
notice as long, in distance, as it was).
"""
from loadspeed import _method_body, _ops
from swfabc import OPCODES, OPNAMES, Writer

KEEP, FORWARD = 4, 5
NOP = OPNAMES["nop"]

# offsets in the original game's player.RCar.CheckUpdatePath (verified below against the decoded code)
END_START, END_STOP = 48, 115          # "target waypoint changed -> take the notice down" (+ an empty m_bInfo test after it)
RESET_START, RESET_STOP = 164, 169     # m_bGuideDir = false when the target moves on (the end test already did that)
SWITCH1 = (425, 498)                   # curve info -> notice, when the target moves on
SWITCH2 = (866, 939)                   # the same, when the car is back on the right way after a wrong-way warning
TO_RIGHT1, TO_LEFT1, TO_FWD1, TO_NONE1 = 324, 365, 183, 498
TO_RIGHT2, TO_LEFT2, TO_FWD2, TO_NONE2 = 775, 811, 639, 939


def _emit(items, base):
    """Assemble items = [("op", operands...) | (":", label)]; a branch operand is a label name or an absolute code offset."""
    def run(labels):
        w, here = Writer(), {}
        for it in items:
            if it[0] == ":":
                here[it[1]] = len(w.b)
                continue
            code = OPNAMES[it[0]]
            fmt = OPCODES[code][1]
            w.u8(code)
            for f, a in zip(fmt, it[1:]):
                if f == "j":
                    target = labels.get(a, 0) + base if isinstance(a, str) else a
                    w.s24(target - (base + len(w.b) + 3))
                elif f == "b":
                    w.u8(a)
                else:
                    w.u30(a)
        return bytes(w.b), here
    _, labels = run({})
    raw, _ = run(labels)
    return raw


def _splice(body, start, stop, raw):
    if len(raw) > stop - start:
        raise RuntimeError("guides: patch doesn't fit (%d > %d bytes)" % (len(raw), stop - start))
    code = bytearray(body.code)
    code[start:stop] = raw + bytes([NOP]) * (stop - start - len(raw))
    body.code = bytes(code)


def hook_game(abc, log) -> None:
    body = _method_body(abc, "player.RCar", "CheckUpdatePath")
    ops = _ops(body)
    at = {o: (n, a) for o, n, a in ops}
    nxt = {ops[i][0]: (ops[i + 1][0] if i + 1 < len(ops) else len(body.code)) for i in range(len(ops))}

    def expect(off, name):
        if at.get(off, (None,))[0] != name:
            raise RuntimeError("guides: expected %s at %d in RCar.CheckUpdatePath, found %r" % (name, off, at.get(off)))
        return at[off][1]

    prev_path = expect(48, "getlex")[0]
    dest_path = expect(51, "getlex")[0]
    guide_dir = expect(63, "getproperty")[0]
    expect(71, "getlex"); expect(87, "getlocal0")
    expect(111, "iffalse"); expect(115, "getlex")
    expect(164, "getlocal0"); expect(165, "pushfalse"); expect(166, "initproperty")
    if at[166][1][0] != guide_dir:
        raise RuntimeError("guides: m_bGuideDir reset not where expected")
    rt_name = expect(420, "getproperty")[0]
    if at[861][1][0] != rt_name:
        raise RuntimeError("guides: curve info lookups differ")
    expect(425, "pushbyte"); expect(481, "lookupswitch"); expect(498, "jump")
    expect(866, "pushbyte"); expect(922, "lookupswitch"); expect(939, "findproperty")
    # the code is only rewritten between these offsets: nothing else may jump into the middle of them
    regions = [(END_START, END_STOP), SWITCH1, SWITCH2]
    for off, name, args in ops:
        targets = []
        if OPCODES[OPNAMES[name]][1] == "j":
            targets = [off + 4 + args[0]]
        elif name == "lookupswitch":
            targets = [off + args[0][0]] + [off + c for c in args[0][1]]
        for t in targets:
            for a, b in regions:
                if a < t < b and not (a <= off < b):
                    raise RuntimeError("guides: a jump from %d lands inside the patched code at %d" % (off, t))

    # 1. take the notice down when the target waypoint moves on, unless the waypoint just passed is a KEEP one
    expect(89, "initproperty")
    end_notice = bytes(body.code[71:nxt[89]])  # RockRacer...mc_GuideWnd.onEnd(); this.m_bGuideDir = false
    head = _emit([
        ("getlex", prev_path), ("getlex", dest_path), ("ifeq", END_STOP),
        ("getlocal0",), ("getproperty", guide_dir), ("iffalse", END_STOP),
        ("getlocal1",), ("getlex", dest_path), ("decrement",), ("getproperty", rt_name),
        ("pushbyte", KEEP), ("ifstricteq", END_STOP),
    ], END_START)
    _splice(body, END_START, END_STOP, head + end_notice)

    # 2. a KEEP waypoint leaves m_bGuideDir alone (the end test above clears it whenever the notice really goes)
    _splice(body, RESET_START, RESET_STOP, b"")

    # 3. curve info -> notice (only 1, 2 and 5 show one; the hard-coded waypoint numbers are gone)
    def switch(span, right, left, fwd, none):
        raw = _emit([
            ("pushbyte", 1), ("getlocal", 4), ("ifstricteq", right),
            ("pushbyte", 2), ("getlocal", 4), ("ifstricteq", left),
            ("pushbyte", FORWARD), ("getlocal", 4), ("ifstricteq", fwd),
            ("jump", none),
        ], span[0])
        _splice(body, span[0], span[1], raw)
    switch(SWITCH1, TO_RIGHT1, TO_LEFT1, TO_FWD1, TO_NONE1)
    switch(SWITCH2, TO_RIGHT2, TO_LEFT2, TO_FWD2, TO_NONE2)
    log("guides: notices come from the waypoints (1 right, 2 left, 5 straight, 4 = keep the notice up)")
