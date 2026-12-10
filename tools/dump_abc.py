"""Dump the ActionScript 3 bytecode of a SWF into readable per-class text files.

Usage:
    python tools/dump_abc.py PYracer.swf  [out_dir]        (default out_dir: dump/<swf name>)
    python tools/dump_abc.py symbol.dat   dump/symbol

Each class becomes <out_dir>/<package.Class>.txt listing its fields, methods
and disassembled bytecode. Use it (or JPEXS FFDec, if you have it) to find the
property paths an effect needs, then poke them live from the browser console:
    chaos.bridge.describe("")          // the game root's type info
    chaos.bridge.get("someField.speed")
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from swfabc import (Abc, Swf, TRAIT_KIND_NAMES, TRAIT_SLOT, TRAIT_CONST,  # noqa: E402
                    TRAIT_CLASS, disassemble)


def method_sig(abc: Abc, mi_idx: int) -> str:
    mi = abc.methods[mi_idx]
    params = []
    for i, pt in enumerate(mi.param_types):
        pname = abc.strings[mi.param_names[i]] if mi.param_names and mi.param_names[i] else "arg%d" % i
        params.append("%s:%s" % (pname, abc.mn_str(pt)))
    return "(%s):%s" % (", ".join(params), abc.mn_str(mi.return_type))


def dump_traits(abc: Abc, traits, out, prefix=""):
    for t in traits:
        kind = TRAIT_KIND_NAMES[t.kind]
        name = abc.mn_str(t.name)
        if t.kind in (TRAIT_SLOT, TRAIT_CONST):
            out.append("  %s%s %s : %s" % (prefix, kind, name, abc.mn_str(t.type_name)))
        elif t.kind == TRAIT_CLASS:
            out.append("  %sclass %s" % (prefix, abc.class_name(t.index)))
        else:
            out.append("  %s%s %s%s" % (prefix, kind, name, method_sig(abc, t.index)))


def dump_method(abc: Abc, title: str, mi_idx: int, out):
    mi = abc.methods[mi_idx]
    out.append("")
    out.append("== %s%s" % (title, method_sig(abc, mi_idx)))
    if mi.body is None:
        out.append("    (no body)")
        return
    out.append(disassemble(abc, mi.body))
    for e in mi.body.exceptions:
        out.append("    try %d..%d -> %d (%s)" % (e.frm, e.to, e.target, abc.mn_str(e.exc_type)))


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    src = sys.argv[1]
    out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(
        "dump", os.path.splitext(os.path.basename(src))[0])
    os.makedirs(out_dir, exist_ok=True)
    swf = Swf.load(src)
    index = []
    for tag in swf.abc_tags():
        _, abc_name, data = Swf.split_doabc(tag)
        abc = Abc(data)
        if abc.encode() != data:
            print("warning: ABC '%s' does not round-trip byte-exactly" % abc_name)
        for ci, inst in enumerate(abc.instances):
            cname = abc.class_name(ci)
            out = ["class %s extends %s" % (cname, abc.mn_str(inst.super_name).replace("::", "."))]
            if inst.interfaces:
                out.append("  implements " + ", ".join(abc.mn_str(i) for i in inst.interfaces))
            out.append("")
            out.append("-- static traits")
            dump_traits(abc, abc.classes[ci].traits, out, "static ")
            out.append("-- instance traits")
            dump_traits(abc, inst.traits, out)
            dump_method(abc, "constructor", inst.iinit, out)
            dump_method(abc, "static init", abc.classes[ci].cinit, out)
            for traits, pre in ((inst.traits, ""), (abc.classes[ci].traits, "static ")):
                for t in traits:
                    if t.kind in (1, 2, 3):
                        dump_method(abc, "%s%s %s" % (pre, TRAIT_KIND_NAMES[t.kind], abc.mn_str(t.name)),
                                    t.index, out)
            fn = "".join(c if c.isalnum() or c in "._-$" else "_" for c in cname) + ".txt"
            with open(os.path.join(out_dir, fn), "w", encoding="utf-8") as f:
                f.write("\n".join(out) + "\n")
            index.append(cname)
    with open(os.path.join(out_dir, "_index.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(sorted(index)) + "\n")
    print("dumped %d classes to %s" % (len(index), out_dir))


if __name__ == "__main__":
    main()
