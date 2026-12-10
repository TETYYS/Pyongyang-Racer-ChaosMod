"""Stage the files that GitHub Pages (or any static host) needs into _site/.

Usage:  python tools/build_site.py [out_dir]        (default: _site)

The game is plain static files, so this only copies: everything in the repo
except sources/tooling that the browser never requests (tools/, dump/, *.py,
*.bat, PYracer.swf, docs, git/CI files). It then checks that the files the
page loads are present. Relative URLs only, so the result works from any
sub-path such as https://<user>.github.io/<repo>/.

PYracer_chaos.swf is a prebuilt artifact: run `python tools/patch.py` and commit
the result after changing anything in tools/.
"""
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

EXCLUDE_DIRS = {".git", ".github", ".claude", ".vscode", ".idea", "tools", "dump",
                "_site", "__pycache__", "node_modules"}
EXCLUDE_FILES = {"PYracer.swf", "Play.bat", "play.py", ".gitignore", ".gitattributes",
                 "README.md", "CHAOS.md", "LICENSE", "LICENSE.md"}
EXCLUDE_SUFFIXES = (".py", ".pyc", ".bat", ".md")
# chaos/ and ruffle/ hold licences/READMEs that should stay next to the code
KEEP_ANYWHERE = {"LICENSE_APACHE", "LICENSE_MIT"}

REQUIRED = ["index.html", "play.html", "overlay.html", "PYracer_chaos.swf",
            "1.dat", "2.dat", "common.dat", "symbol.dat", "sound.dat", "PreGame.mp3",
            "ruffle/ruffle.js", "chaos/main.js", ".nojekyll"]


def skip_file(rel_dir, name):
    if name in KEEP_ANYWHERE:
        return False
    if rel_dir == "" and name in EXCLUDE_FILES:
        return True
    if rel_dir == "" and name.endswith(EXCLUDE_SUFFIXES):
        return True
    return False


def main():
    out = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "_site"))
    if os.path.commonpath([out, ROOT]) != ROOT or out == ROOT:
        raise SystemExit(f"Refusing to write outside the repo or into its root: {out}")
    if os.path.exists(out):
        shutil.rmtree(out)
    count = size = 0
    for cur, dirs, files in os.walk(ROOT):
        rel_dir = os.path.relpath(cur, ROOT).replace("\\", "/")
        rel_dir = "" if rel_dir == "." else rel_dir
        dirs[:] = [d for d in dirs if d not in EXCLUDE_DIRS]
        for name in files:
            if skip_file(rel_dir, name):
                continue
            src = os.path.join(cur, name)
            dst = os.path.join(out, rel_dir, name)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
            count += 1
            size += os.path.getsize(src)
    missing = [p for p in REQUIRED if not os.path.exists(os.path.join(out, p))]
    if missing:
        raise SystemExit("Missing required files in the site: " + ", ".join(missing))
    print(f"Staged {count} files ({size / 1048576:.1f} MB) in {out}")


if __name__ == "__main__":
    main()
