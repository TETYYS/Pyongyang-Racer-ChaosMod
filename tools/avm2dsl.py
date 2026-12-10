"""A tiny Python-embedded language that compiles to AVM2 bytecode.

Used by tools/carphysics.py so game logic can be written as readable
expressions instead of hand-assembled opcodes:

    f = cls.static_method("speed", ["car"], returns=True, fallback=0)
    car, = f.params
    v = f.var("v", car.currState.vel)
    with f.if_(v.x > 10):
        f.set(car.m_Handle, 0)
    f.ret(Math.sqrt(v.x * v.x + v.z * v.z))

Expressions: numbers / bools / None / str literals, + - * / % unary -,
< <= > >=, .eq() .ne(), .and_() .or_() .not_(), property access (a.b),
indexing (a[b]), method calls (a.b(x, y)), New(cls, args), NewObject(),
Lex("pkg::Class") for globals, Self for the class being built (static
methods only), is_(value, Lex(...)) for `value is Class` and GCall("pkg::fn", args) for a
package-level function.

Statements (on a Fn): var, set, add, do, if_/else_ and while_ (context managers), ret.
Every method body is wrapped in try/catch: an exception stores its message
in the class's static `lastError`, bumps `errors` and returns `fallback`,
so a bug here can never break the game loop.
"""
from contextlib import contextmanager

from swfabc import (Multiname, MethodInfo, Trait, Instance, ClassInfo, MN_QNAME,
                    NS_PACKAGE, TRAIT_METHOD, TRAIT_SLOT, CLASS_SEALED)


# ---------------------------------------------------------------------------
# expression nodes
# ---------------------------------------------------------------------------

def wrap(v):
    return v if isinstance(v, Node) else Const(v)


class Node:
    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        return Prop(self, name)

    def __getitem__(self, key):
        return Index(self, wrap(key))

    def _bin(op):
        return lambda a, b: Bin(op, a, wrap(b))

    def _rbin(op):
        return lambda a, b: Bin(op, wrap(b), a)

    __add__, __radd__ = _bin("add"), _rbin("add")
    __sub__, __rsub__ = _bin("subtract"), _rbin("subtract")
    __mul__, __rmul__ = _bin("multiply"), _rbin("multiply")
    __truediv__, __rtruediv__ = _bin("divide"), _rbin("divide")
    __mod__ = _bin("modulo")
    __lt__, __le__ = _bin("lessthan"), _bin("lessequals")
    __gt__, __ge__ = _bin("greaterthan"), _bin("greaterequals")

    def __neg__(self):
        return Un("negate", self)

    def eq(self, o):
        return Bin("equals", self, wrap(o))

    def ne(self, o):
        return Un("not", Bin("equals", self, wrap(o)))

    def not_(self):
        return Un("not", self)

    def and_(self, o):
        return Logic("iffalse", self, wrap(o))

    def or_(self, o):
        return Logic("iftrue", self, wrap(o))

    def __bool__(self):
        raise TypeError("DSL expressions can't be used as Python booleans (use f.if_)")


class Const(Node):
    def __init__(self, v):
        self._v = v


class Local(Node):
    def __init__(self, i, name=""):
        self._i, self._name = i, name


class _SelfRef(Node):
    pass


Self = _SelfRef()


class Lex(Node):
    def __init__(self, name):
        self._name = name


class Prop(Node):
    def __init__(self, o, name):
        self._o, self._name = o, name

    def __call__(self, *args):
        return Call(self._o, self._name, [wrap(a) for a in args])


class Index(Node):
    def __init__(self, o, key):
        self._o, self._key = o, key


class Call(Node):
    def __init__(self, o, name, args):
        self._o, self._name, self._args = o, name, args


class New(Node):
    def __init__(self, cls, args=()):
        self._cls, self._args = cls, [wrap(a) for a in args]


class NewObject(Node):
    pass


class Bin(Node):
    def __init__(self, op, a, b):
        self._op, self._a, self._b = op, a, b


class Un(Node):
    def __init__(self, op, a):
        self._op, self._a = op, a


class Logic(Node):
    def __init__(self, branch, a, b):
        self._br, self._a, self._b = branch, a, b


class IsType(Node):
    def __init__(self, v, cls):
        self._v, self._cls = v, cls


def is_(value, cls):
    return IsType(wrap(value), cls)


class GCall(Node):
    """A call of a package-level function, e.g. GCall("flash.utils::getTimer")."""
    def __init__(self, name, *args):
        self._name, self._args = name, [wrap(x) for x in args]


Math = Lex("Math")


# ---------------------------------------------------------------------------
# function builder
# ---------------------------------------------------------------------------

class Fn:
    def __init__(self, cls, name, params, returns, fallback):
        self.cls, self.name = cls, name
        self.params = [Local(i + 1, p) for i, p in enumerate(params)]
        self.returns = returns
        self.fallback = fallback
        self.nlocals = len(params) + 1
        self.body = []
        self._blocks = [self.body]

    def var(self, name, init=None):
        loc = Local(self.nlocals, name)
        self.nlocals += 1
        if init is not None:
            self.set(loc, init)
        return loc

    def set(self, target, value):
        if not isinstance(target, (Local, Prop, Index)):
            raise TypeError("can't assign to %r" % target)
        self._blocks[-1].append(("set", target, wrap(value)))

    def add(self, target, value):
        self.set(target, target + value)

    def do(self, expr):
        self._blocks[-1].append(("do", expr))

    def delete(self, target):
        """delete obj[key]"""
        if not isinstance(target, Index):
            raise TypeError("delete needs obj[key]")
        self._blocks[-1].append(("delete", target))

    def ret(self, value=None):
        self._blocks[-1].append(("ret", None if value is None else wrap(value)))

    @contextmanager
    def if_(self, cond):
        stmt = ["if", wrap(cond), [], None]
        self._blocks[-1].append(stmt)
        self._blocks.append(stmt[2])
        yield
        self._blocks.pop()

    @contextmanager
    def while_(self, cond):
        stmt = ["while", wrap(cond), []]
        self._blocks[-1].append(stmt)
        self._blocks.append(stmt[2])
        yield
        self._blocks.pop()

    @contextmanager
    def else_(self):
        last = self._blocks[-1][-1] if self._blocks[-1] else None
        if not (isinstance(last, list) and last[0] == "if" and last[3] is None):
            raise SyntaxError("else_ must follow an if_ block")
        last[3] = []
        self._blocks.append(last[3])
        yield
        self._blocks.pop()


# ---------------------------------------------------------------------------
# static class + code generation
# ---------------------------------------------------------------------------

STACK_DELTA = {
    "getlocal": 1, "setlocal": -1, "getlex": 1, "findpropstrict": 1, "pushbyte": 1,
    "pushdouble": 1, "pushstring": 1, "pushtrue": 1, "pushfalse": 1, "pushnull": 1,
    "pushundefined": 1, "pushnan": 1, "dup": 1, "pop": -1, "swap": 0, "getproperty": 0,
    "setproperty": -2, "iffalse": -1, "iftrue": -1, "jump": 0, "returnvalue": -1,
    "returnvoid": 0, "istypelate": -1, "newobject": 1, "convert_s": 0, "convert_d": 0,
    "convert_b": 0, "equals": -1, "add": -1, "subtract": -1, "multiply": -1, "divide": -1,
    "modulo": -1, "lessthan": -1, "lessequals": -1, "greaterthan": -1, "greaterequals": -1,
    "negate": 0, "not": 0, "increment": 0, "pushscope": -1, "label": 0, "deleteproperty": -1,
}


class StaticClass:
    """Collects static slots and static methods for one sealed class."""

    def __init__(self, b, pub_ns, name, package):
        self.b, self.pub_ns = b, pub_ns
        self.name, self.package = name, package
        self.slots = []        # (name, default)
        self.methods = []      # Fn
        self._mn = {}
        self._labels = 0
        self.slot("lastError", None)
        self.slot("errors", 0)

    # -- declarations ---------------------------------------------------------
    def slot(self, name, default=None):
        self.slots.append((name, default))
        return Prop(Self, name)

    def static_method(self, name, params, returns=False, fallback=None):
        f = Fn(self, name, params, returns, fallback)
        self.methods.append(f)
        return f

    # -- helpers -------------------------------------------------------------
    def pub(self, name):
        if name not in self._mn:
            self.b.abc.multinames.append(Multiname(MN_QNAME, ns=self.pub_ns, name=self.b.string(name)))
            self._mn[name] = len(self.b.abc.multinames) - 1
        return self._mn[name]

    def label(self):
        self._labels += 1
        return "L%d" % self._labels

    # -- expressions -----------------------------------------------------------
    def expr(self, n, out):
        if isinstance(n, Const):
            v = n._v
            if v is True:
                out.append(("pushtrue",))
            elif v is False:
                out.append(("pushfalse",))
            elif v is None:
                out.append(("pushnull",))
            elif isinstance(v, str):
                out.append(("pushstring", self.b.string(v)))
            elif isinstance(v, int) and -128 <= v <= 127:
                out.append(("pushbyte", v & 0xFF))
            else:
                out.append(("pushdouble", self.b.double(float(v))))
        elif isinstance(n, Local):
            out.append(("getlocal", n._i))
        elif isinstance(n, _SelfRef):
            out.append(("getlocal", 0))
        elif isinstance(n, Lex):
            out.append(("getlex", self.b.qname(n._name)))
        elif isinstance(n, Prop):
            self.expr(n._o, out)
            out.append(("getproperty", self.pub(n._name)))
        elif isinstance(n, Index):
            self.expr(n._o, out)
            self.expr(n._key, out)
            out.append(("getproperty", self.ml))
        elif isinstance(n, Call):
            self.expr(n._o, out)
            for a in n._args:
                self.expr(a, out)
            out.append(("callproperty", self.pub(n._name), len(n._args)))
        elif isinstance(n, New):
            q = self.b.qname(n._cls._name)
            out.append(("findpropstrict", q))
            for a in n._args:
                self.expr(a, out)
            out.append(("constructprop", q, len(n._args)))
        elif isinstance(n, NewObject):
            out.append(("newobject", 0))
        elif isinstance(n, GCall):
            q = self.b.qname(n._name)
            out.append(("findpropstrict", q))
            for x in n._args:
                self.expr(x, out)
            out.append(("callproperty", q, len(n._args)))
        elif isinstance(n, Bin):
            self.expr(n._a, out)
            self.expr(n._b, out)
            out.append((n._op,))
        elif isinstance(n, Un):
            self.expr(n._a, out)
            out.append((n._op,))
        elif isinstance(n, Logic):
            end = self.label()
            self.expr(n._a, out)
            out += [("convert_b",), ("dup",), (n._br, end), ("pop",)]
            self.expr(n._b, out)
            out += [("convert_b",), (":", end)]
        elif isinstance(n, IsType):
            self.expr(n._v, out)
            self.expr(n._cls, out)
            out.append(("istypelate",))
        else:
            raise TypeError("unknown node %r" % n)

    # -- statements ------------------------------------------------------------
    def stmts(self, block, out, fn):
        for st in block:
            kind = st[0]
            if kind == "set":
                _, target, value = st
                if isinstance(target, Local):
                    self.expr(value, out)
                    out.append(("setlocal", target._i))
                elif isinstance(target, Prop):
                    self.expr(target._o, out)
                    self.expr(value, out)
                    out.append(("setproperty", self.pub(target._name)))
                else:
                    self.expr(target._o, out)
                    self.expr(target._key, out)
                    self.expr(value, out)
                    out.append(("setproperty", self.ml))
            elif kind == "do":
                e = st[1]
                if isinstance(e, Call):
                    self.expr(e._o, out)
                    for a in e._args:
                        self.expr(a, out)
                    out.append(("callpropvoid", self.pub(e._name), len(e._args)))
                else:
                    self.expr(e, out)
                    out.append(("pop",))
            elif kind == "delete":
                self.expr(st[1]._o, out)
                self.expr(st[1]._key, out)
                out += [("deleteproperty", self.ml), ("pop",)]
            elif kind == "ret":
                self.ret(st[1], out, fn)
            elif kind == "if":
                _, cond, then, other = st
                l_else, l_end = self.label(), self.label()
                self.expr(cond, out)
                out.append(("iffalse", l_else if other is not None else l_end))
                self.stmts(then, out, fn)
                if other is not None:
                    out.append(("jump", l_end))
                    out.append((":", l_else))
                    self.stmts(other, out, fn)
                out.append((":", l_end))
            elif kind == "while":
                _, cond, loop = st
                l_top, l_end = self.label(), self.label()
                out += [(":", l_top), ("label",)]      # backward branch target
                self.expr(cond, out)
                out.append(("iffalse", l_end))
                self.stmts(loop, out, fn)
                out.append(("jump", l_top))
                out.append((":", l_end))
            else:
                raise ValueError(kind)

    def ret(self, value, out, fn):
        if fn.returns:
            self.expr(value if value is not None else wrap(fn.fallback), out)
            out.append(("returnvalue",))
        else:
            out.append(("returnvoid",))

    @staticmethod
    def max_stack(code):
        depth = top = 0
        for item in code:
            op = item[0]
            if op == ":":
                continue
            if op in ("callproperty", "constructprop"):
                depth -= item[2]
            elif op == "callpropvoid":
                depth -= item[2] + 1
            else:
                depth += STACK_DELTA[op]
            top = max(top, depth)
        return top + 2

    # -- emit into the ABC -----------------------------------------------------------
    def build(self, scope_depth):
        """Adds the method bodies; returns (Instance, ClassInfo) for the caller to register."""
        b = self.b
        self.ml = b.multiname_l((self.pub_ns,))
        traits = []
        for name, default in self.slots:
            t = Trait(self.pub(name), TRAIT_SLOT, 0)
            if default is True:
                t.vindex = t.vkind = 0x0B
            elif default is False:
                t.vindex = t.vkind = 0x0A
            elif isinstance(default, (int, float)):
                t.vindex, t.vkind = b.double(float(default)), 0x06
            traits.append(t)
        for fn in self.methods:
            m = b.method(len(fn.params), fn.name)
            code = [(":", "try_start")]
            self.stmts(fn.body, code, fn)
            self.ret(None, code, fn)
            code += [(":", "try_end"), (":", "catch"),
                     ("getlocal", 0), ("swap",), ("convert_s",), ("setproperty", self.pub("lastError")),
                     ("getlocal", 0), ("getlocal", 0), ("getproperty", self.pub("errors")),
                     ("increment",), ("setproperty", self.pub("errors"))]
            self.ret(None, code, fn)
            b.body(m, code, self.max_stack(code), fn.nlocals, scope_depth, scope_depth + 1,
                   [("try_start", "try_end", "catch", 0, 0)])
            traits.append(Trait(self.pub(fn.name), TRAIT_METHOD, 0, index=m))
        iinit = b.method(0, "")
        b.body(iinit, [("getlocal", 0), ("pushscope",), ("getlocal", 0), ("constructsuper", 0),
                       ("returnvoid",)], 1, 1, scope_depth + 1, scope_depth + 2)
        cinit = b.method(0, "")
        b.body(cinit, [("returnvoid",)], 0, 1, scope_depth, scope_depth)
        pkg_ns = b.ns(NS_PACKAGE, self.package)
        b.abc.multinames.append(Multiname(MN_QNAME, ns=pkg_ns, name=b.string(self.name)))
        self.qname = len(b.abc.multinames) - 1
        obj = b.qname("Object")
        return (Instance(self.qname, obj, CLASS_SEALED, 0, [], iinit, []),
                ClassInfo(cinit, traits))
