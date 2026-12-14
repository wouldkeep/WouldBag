"""Materialize pinned upstream assets for local use, outside of the tracked source.
No package managers, pre/post-install scripts, remote code execution or tar extraction.
"""
import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import stat
import tarfile
import tempfile
import urllib.request
from urllib.error import HTTPError
from concurrent.futures import ThreadPoolExecutor

ROOT = Path(__file__).resolve().parents[1]
VENDOR = ROOT / "client/importer/vendor"
LOCK = ROOT / "tools/assets.lock.json"
MAX_ARCHIVE = 32 * 1024 * 1024

def require(ok, why):
    if not ok:
        raise ValueError(why)

def sha256(data):
    return hashlib.sha256(data).hexdigest()

def ordinary(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(kind(info.st_mode) and not getattr(info, "st_file_attributes", 0) & 1024, "Not a plain path: " + path.name)

def fatal(err):
    raise err

def verify_tree(directory, expected):
    ordinary(directory, True)
    actual = {}
    for d, children, files in os.walk(directory, onerror=fatal):
        for sub in children:
            ordinary(Path(d)/sub, True)
        for item in files:
            path = Path(d)/item
            ordinary(path)
            name = path.relative_to(directory).as_posix()
            require(name in expected, "Unexpected asset: " + name)
            actual[name] = sha256(path.read_bytes())
    require(actual == expected, "Missing or changed assets. Move the old vendor directory aside and retry.")

def obtain(package, cache):
    name = package["name"]
    url = package["url"]
    require(name in ("fflate", "katex", "marked", "dompurify", "pdfjs-dist", "xlsx"), "Unrecognized package")
    require(url.startswith(("https://registry.npmjs.org/", "https://cdn.sheetjs.com/")), "Unexpected origin")
    if cache:
        source = cache / (name + ".tgz")
        ordinary(source)
        require(source.stat().st_size < MAX_ARCHIVE, "Oversize input")
        data = source.read_bytes()
    else:
        try:
            with urllib.request.urlopen(url, timeout=45) as stream:
                require(stream.geturl().startswith("https://"), "Insecure redirect")
                data = stream.read(MAX_ARCHIVE)
        except HTTPError as error:
            if error.code == 403:
                raise RuntimeError(f"Upstream access denied for {name} (HTTP 403). Use --cache with exact archives from the asset lock; never change checksums or TLS verification.") from None
            raise
    require(len(data) < MAX_ARCHIVE, "Oversize package")
    algorithm = package["algorithm"]
    require(algorithm in ("sha256", "sha512"), "Unexpected digest algorithm")
    require(hashlib.new(algorithm, data).hexdigest() == package["digest"], "Digest mismatch: " + name)
    return data

def select(package, data):
    files = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as arc:
        for filename, member in package["files"].items():
            entry = arc.getmember(member)
            require(entry.isfile() and entry.size < MAX_ARCHIVE, "Unusable asset")
            files[filename] = arc.extractfile(entry).read()
        if package["name"] == "pdfjs-dist":
            tables = {"cMapUrl": {}, "standardFontDataUrl": {}}
            for entry in sorted(arc.getmembers(), key=lambda e:e.name):
                if not entry.isfile():
                    continue
                if entry.name.startswith("package/cmaps/") and entry.name.endswith(".bcmap"):
                    kind = "cMapUrl"
                elif entry.name.startswith("package/standard_fonts/") and entry.name.endswith((".pfb", ".ttf")):
                    kind = "standardFontDataUrl"
                else:
                    continue
                tables[kind][Path(entry.name).name] = base64.b64encode(arc.extractfile(entry).read()).decode("ascii")
            require([len(m) for m in tables.values()] == [168,14], "Unexpected PDF resource inventory")
            js = ("/* Local PDF.js resources. See LICENSE_CMAPS, LICENSE_FOXIT and LICENSE_LIBERATION. */\n"
                  "window.WouldBagPDFResources=" + json.dumps(tables, sort_keys=True, separators=(",",":")) + ";\n")
            files["pdfjs-6.4.299/pdf-resources.js"] = js.encode()
    return files

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", type=Path, help="Directory containing <package>.tgz archives; disables downloads")
    parser.add_argument("--check", action="store_true", help="Only verify the existing asset tree")
    args = parser.parse_args()
    lock = json.loads(LOCK.read_bytes())
    expected = lock["assets"]
    require(len(expected) == len(set(k.casefold() for k in expected)) == 78, "Invalid file inventory")
    for path in (ROOT, ROOT/"client", VENDOR.parent):
        ordinary(path, True)
    if args.check or os.path.lexists(VENDOR):
        verify_tree(VENDOR, expected)
        print("Verified", len(expected), "local assets")
        return
    with tempfile.TemporaryDirectory(dir=VENDOR.parent, prefix=".assets-") as work:
        stage = Path(work)/"vendor"
        stage.mkdir()
        jobs = lock["packages"]
        with ThreadPoolExecutor(max_workers=3) as pool:
            for pkg, buf in zip(jobs, pool.map(lambda x: obtain(x, args.cache), jobs)):
                for name, content in select(pkg, buf).items():
                    target = stage / name
                    require(target.resolve().is_relative_to(stage) and ":" not in name and "\\" not in name and ".." not in Path(name).parts, "Invalid asset target")
                    require(sha256(content) == expected.get(name), "Unverified asset: " + name)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with target.open("xb") as handle:
                        handle.write(content)
        verify_tree(stage, expected)
        require(not os.path.lexists(VENDOR), "Another build is present")
        stage.rename(VENDOR)
    verify_tree(VENDOR, expected)
    print("Prepared", len(expected), "verified local assets")

if __name__ == "__main__":
    main()
