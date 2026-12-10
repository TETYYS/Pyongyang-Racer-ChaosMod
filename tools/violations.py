"""More violations before the game ends: 3 -> 6.

Each "collision" pop-up (ui.RGuideWindow, direction COLLISION) is one violation: onPauseScreen takes 40 off the health
bar (mc_Health, frame 100 = full) and shows int((100 - health) / 40) on the counter (mc_iHit); health <= 0 ends the game
(QuitWindowFunc(3)). Both 40s become VIOLATION_STEP. With 17, five hits leave 15 frames of health and the sixth ends
the game (100 - 5 * 17 = 15, 100 - 6 * 17 < 0), and the counter reads (100 - health) / 17 = the number of violations.

The numbers the player reads are static text in the SWF / game strings and change with it: the HUD's "/ 3" next to the counter,
the pop-up's "if you hit three vehicles you will be stopped" and the end screen's "You were warned N / 3 times".

Everything else that counts as a violation (a wall or a parked car, and what chaos/violations.js reports: traffic, a
rocket, a flip) goes through the same pop-up, so this is the only place the limit lives.
"""
from loadspeed import _method_body, _ops, _push_int, _replace

VIOLATION_LIMIT = 6
OLD_STEP = 40
VIOLATION_STEP = 17


def hook_game(abc, log) -> None:
    if not (100 - (VIOLATION_LIMIT - 1) * VIOLATION_STEP > 0 >= 100 - VIOLATION_LIMIT * VIOLATION_STEP):
        raise RuntimeError("VIOLATION_STEP doesn't give exactly %d violations" % VIOLATION_LIMIT)
    body = _method_body(abc, "ui.RGuideWindow", "onPauseScreen")
    hits = [off for off, o, a in _ops(body) if o == "pushbyte" and a[0] == OLD_STEP]
    if len(hits) != 2:
        raise RuntimeError("violation step: expected 2 x pushbyte %d in RGuideWindow.onPauseScreen, found %d"
                           % (OLD_STEP, len(hits)))
    for off in hits:
        _replace(body, off, off + len(_push_int(OLD_STEP)), _push_int(VIOLATION_STEP))
    log("violations: game over after %d (health step %d -> %d)" % (VIOLATION_LIMIT, OLD_STEP, VIOLATION_STEP))

    old, new = " / 3 times | You collected  ", " / %d times | You collected  " % VIOLATION_LIMIT
    if abc.strings.count(old) != 1:
        raise RuntimeError("end screen string not found")
    abc.strings[abc.strings.index(old)] = new


def patch_swf(swf, log) -> None:
    """The two DefineEditText texts that name the limit (the HUD's "3" after the counter, the pop-up's "three vehicles")."""
    done = 0
    for tag in swf.tags:
        if tag.code != 37:
            continue
        d = tag.data
        if b"if you hit three vehicles" in d:
            tag.data = d.replace(b"if you hit three vehicles", b"if you hit six vehicles")
            done += 1
        elif b"Showcard Gothic" in d and d.count(b">3</font>") == 1 and b"size=\"24\"" in d and b"color=\"#009900\"" in d:
            tag.data = d.replace(b">3</font>", (">%d</font>" % VIOLATION_LIMIT).encode())
            done += 1
    if done != 2:
        raise RuntimeError("violation texts: expected to change 2 texts, changed %d" % done)
    log("violations: HUD limit and pop-up text now say %d / six" % VIOLATION_LIMIT)
