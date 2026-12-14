"""Build only the approved public Windows source in an empty CI workspace."""
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

REPOSITORY = "https://github.com/wouldkeep/WouldBag"
SOURCE_TAG = "v0.2.9-review.4"
SOURCE_COMMIT = "2a61abe391ccaa46249eb1c4eb76315eafe201a1"
SOURCE_TREE = "0bd56ba8d557ba29fa8653f314fa1661165bfb2a"
NAME = "WouldBag-Practice-Setup-x64.exe"
FONT_WHEEL = "fonttools-4.62.1-py3-none-any.whl"
INPUTS = [
    ("node-v24.24.0-win-x64.zip",
     "https://nodejs.org/download/release/v24.24.0/node-v24.24.0-win-x64.zip",
     "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc", 48 << 20),
    ("Microsoft.Web.WebView2.1.0.4370.26.nupkg",
     "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.4370.26/microsoft.web.webview2.1.0.4370.26.nupkg",
     "1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4", 24 << 20),
    ("SIL-OFL.txt", "https://openfontlicense.org/documents/OFL.txt",
     "1d361a8f8e8ce6e68457dcd93fb56e162e6baa3bbb7e7573a290d44399f6b57e", 64 << 10),
    (FONT_WHEEL,
     "https://files.pythonhosted.org/packages/fd/ba/56147c165442cc5ba7e82ecf301c9a68353cede498185869e6e02b4c264f/" + FONT_WHEEL,
     "7487782e2113861f4ddcc07c3436450659e3caa5e470b27dc2177cade2d8e7fd", 8 << 20),
]


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def call(argv, *, cwd=None, capture=False):
    result = subprocess.run([str(a) for a in argv], cwd=cwd, check=True,
                            stdout=subprocess.PIPE if capture else None)
    return result.stdout.decode("utf-8", errors="replace").strip() if capture else None


def sha(path):
    with path.open("rb") as fd:
        return hashlib.file_digest(fd, "sha256").hexdigest()


def fetch(cache, origin, allowed_hosts):
    name, url, algorithm, expected, limit = origin
    start = urllib.parse.urlsplit(url)
    require(start.scheme == "https" and start.hostname in allowed_hosts
            and not start.username and not start.password, "Unexpected upstream: " + name)
    # Reject redirects before following them; allow only same-host HTTPS.
    class SameHost(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            target = urllib.parse.urlsplit(newurl)
            require(target.scheme == "https" and target.netloc == start.netloc,
                    "Unexpected redirect: " + name)
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    opener = urllib.request.build_opener(SameHost)
    for attempt in range(3):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "WouldBag-Windows-build/1.0"})
            with opener.open(request, timeout=75) as result:
                data = result.read(limit + 1)
            break
        except urllib.error.HTTPError as error:
            if attempt == 2 or error.code not in (408, 429, 500, 502, 503, 504):
                raise RuntimeError(f"{name}: official source returned HTTP {error.code}") from None
        except (urllib.error.URLError, TimeoutError):
            if attempt == 2:
                raise RuntimeError(f"{name}: could not reach the official source over HTTPS") from None
        time.sleep(3 * (attempt + 1))
    require(0 < len(data) <= limit and hashlib.new(algorithm, data).hexdigest() == expected,
            "Size or checksum mismatch: " + name)
    with (cache / name).open("xb") as fd:
        fd.write(data)
    print("Verified upstream:", name, flush=True)
    return dict(file=name, url=url, algorithm=algorithm, digest=expected)


def verify_build(build, test_node):
    exe = build / NAME
    report = json.loads((build / "build-result.json").read_text(encoding="utf-8"))
    exe_bytes = exe.read_bytes()
    digest = hashlib.sha256(exe_bytes).hexdigest()
    require(report["file"] == NAME and report["bytes"] == len(exe_bytes)
            and report["sha256"] == digest, "Builder output does not match its hash report")
    pe_offset = struct.unpack_from("<I", exe_bytes, 60)[0]
    require(exe_bytes.startswith(b"MZ") and exe_bytes[pe_offset:pe_offset + 6] == b"PE\0\0\x64\x86",
            "Installer is not a Windows AMD64 PE")
    payload = build / "payload.zip"
    require(payload.read_bytes() in exe_bytes, "Verified payload is not embedded in the actual installer")
    with zipfile.ZipFile(payload) as z:
        names = z.namelist()
        require(report["payload_items"] == len(names) == len({n.casefold() for n in names}),
                "Unexpected payload file inventory")
        manifest = z.read("PACKAGE-MANIFEST.sha256")
        expected = {}
        for line in manifest.decode("ascii").splitlines():
            hashed, name = line.split("  ", 1)
            require(bool(re.fullmatch("[a-f0-9]{64}", hashed)) and name not in expected,
                    "Invalid payload digest")
            expected[name] = hashed
        require(set(names) == set(expected) | {"PACKAGE-MANIFEST.sha256"},
                "Payload digest list does not match the archive")
        for n, h in expected.items():
            require(bool(re.fullmatch(r"[A-Za-z0-9_.\-/]+", n))
                    and all(part not in ("", ".", "..") for part in n.split("/"))
                    and PurePosixPath(n).suffix.lower() not in {".db", ".sqlite", ".pfx", ".pem", ".key", ".pdb"}
                    and hashlib.sha256(z.read(n)).hexdigest() == h,
                    "Forbidden path or incorrect payload digest")
        required = {"app/LICENSE", "app/THIRD_PARTY.md", "runtime/node.exe",
                    "notices/Node.js-LICENSE.txt", "notices/WebView2-SDK-LICENSE.txt",
                    "notices/WebView2-SDK-NOTICE.txt", "notices/SIL-OFL-1.1.txt",
                    "notices/KaTeX-font-OFL.txt"}
        require(required <= set(expected) and expected["runtime/node.exe"] == sha(test_node),
                "Required notices or pinned runtime missing")
        require(sum(n.startswith("app/nas/web/manual-images/") for n in expected) == 13,
                "Unexpected manual image count")

    # Invoke the system's Windows PowerShell, not a tool or command from the source tree.
    powershell = Path(os.environ["WINDIR"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    env = {**os.environ, "PSModulePath": str(powershell.parent / "Modules"),
           "WB_CI_CHECK_EXE": str(exe), "WB_CI_CHECK_NODE": str(test_node)}
    check = r"""
$ErrorActionPreference = 'Stop'
$n = Get-AuthenticodeSignature -LiteralPath $env:WB_CI_CHECK_NODE
if ($n.Status -ne 'Valid' -or $n.SignerCertificate.Subject -notmatch '(^|, *)CN=OpenJS Foundation(,|$)') { exit 21 }
$x = Get-AuthenticodeSignature -LiteralPath $env:WB_CI_CHECK_EXE
if ($x.Status -ne 'NotSigned') { exit 22 }
"""
    subprocess.run([str(powershell), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", check],
                   env=env, check=True)
    print("Verified AMD64 installer, embedded payload, license files and Authenticode states", flush=True)
    return dict(file=NAME, sha256=digest, bytes=len(exe_bytes), authenticode="NotSigned",
                payload_entries=len(names), payload_sha256=sha(payload),
                payload_manifest_sha256=hashlib.sha256(manifest).hexdigest())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "scratch", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    source, scratch, out = [getattr(args, v).resolve() for v in ("source", "scratch", "out")]
    require(os.name == "nt" and sys.maxsize > 2**32 and not sys.flags.optimize,
            "Use Windows x64 Python with assertions enabled")
    require(scratch != out and all(not a.is_relative_to(b) for a, b in
            ((scratch, source), (out, source), (scratch, out), (out, scratch))),
            "Independent empty build and deliverable directories required")
    ci = os.getenv("GITHUB_ACTIONS") == "true"
    workflow_sha = os.getenv("GITHUB_SHA", "")
    run_id = os.getenv("GITHUB_RUN_ID", "")
    attempt = os.getenv("GITHUB_RUN_ATTEMPT", "")
    if ci:
        require(os.getenv("GITHUB_REPOSITORY") == "wouldkeep/WouldBag"
                and os.getenv("GITHUB_REF") == "refs/heads/main"
                and os.getenv("GITHUB_EVENT_NAME") == "workflow_dispatch"
                and os.getenv("RUNNER_ARCH") == "X64"
                and re.fullmatch("[a-f0-9]{40}", workflow_sha)
                and run_id.isdigit() and attempt.isdigit(),
                "Use the reviewed default-branch workflow on the intended public repository")
    git = lambda *a: call(["git", "-C", source, *a], capture=True)
    require(git("rev-parse", "HEAD") == SOURCE_COMMIT
            and git("rev-parse", "HEAD^{tree}") == SOURCE_TREE
            and not git("status", "--porcelain", "--untracked-files=all"),
            "Expected the exact clean approved public source tree")
    require(not (source / "client/importer/vendor").exists(), "Expected no preexisting dependency cache")
    remote_tag = call(["git", "-c", "credential.helper=", "ls-remote", REPOSITORY + ".git",
                       f"refs/tags/{SOURCE_TAG}", f"refs/tags/{SOURCE_TAG}^{{}}"], capture=True)
    tags = dict(raw.split("\t")[::-1] for raw in remote_tag.splitlines())
    tag_ref = f"refs/tags/{SOURCE_TAG}"
    require(tags.get(tag_ref + "^{}", tags.get(tag_ref)) == SOURCE_COMMIT,
            "Public tag no longer resolves to approved commit")

    scratch.mkdir()
    cache = scratch / "upstream"
    cache.mkdir()
    package_lock = source / "tools/assets.lock.json"
    lock = json.loads(package_lock.read_bytes())
    require({p["name"] for p in lock["packages"]} ==
            {"fflate", "marked", "pdfjs-dist", "dompurify", "katex", "xlsx"}
            and len(lock["packages"]) == 6, "Unexpected browser dependency lock")
    pending = [((n, u, "sha256", s, m), {urllib.parse.urlsplit(u).hostname})
               for n, u, s, m in INPUTS]
    for p in lock["packages"]:
        n, url, alg, digest = (p[k] for k in ("name", "url", "algorithm", "digest"))
        require(alg in ("sha256", "sha512") and bool(re.fullmatch(
                r"[a-f0-9]{" + str(hashlib.new(alg).digest_size * 2) + "}", digest)),
                "Missing upstream asset digest")
        pending.append(((n + ".tgz", url, alg, digest, (32 << 20) - 1),
                        {"cdn.sheetjs.com" if n == "xlsx" else "registry.npmjs.org"}))
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        inputs = list(pool.map(lambda i: fetch(cache, *i), pending))

    node = scratch / "node.exe"
    with zipfile.ZipFile(cache / INPUTS[0][0]) as z:
        node.write_bytes(z.read("node-v24.24.0-win-x64/node.exe"))
    require(call([node, "--version"], capture=True) == "v24.24.0", "Unexpected test runtime")

    call([sys.executable, "-m", "venv", scratch / "venv"])
    python = scratch / "venv/Scripts/python.exe"
    req = scratch / "requirements.txt"
    req.write_text("fonttools==4.62.1 --hash=sha256:" + INPUTS[-1][2] + "\n", encoding="ascii")
    call([python, "-m", "pip", "--isolated", "--disable-pip-version-check", "install",
          "--no-index", "--no-deps", "--no-cache-dir", "--no-compile", "--only-binary=:all:",
          "--require-hashes", "--find-links", cache, "-r", req])
    call([python, source / "tools/prepare.py", "--cache", cache])
    call([python, source / "tools/prepare.py", "--check"])
    test_report = call([node, source / "tools/local.mjs", "test"], cwd=source, capture=True)
    counts = dict(re.findall(r"^(?:#|ℹ) (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$",
                             test_report, re.M))
    require(counts == dict(tests="127", **{"pass": "127"}, fail="0", cancelled="0", skipped="0", todo="0"),
            "Expected 127 passing source tests without skips")
    print("Verified source tests: 127 passed, 0 failed, 0 skipped", flush=True)
    build = scratch / "build"
    call([python, source / "packaging/windows/build.py", "--cache", cache,
          "--node-zip", cache / INPUTS[0][0], "--sdk-nupkg", cache / INPUTS[1][0],
          "--ofl", cache / INPUTS[2][0], "--out", build], cwd=source)
    artifact = verify_build(build, node)
    proof = dict(format="WouldBag Windows build record v1 (unsigned, not a signed attestation)",
                 source=dict(repository=REPOSITORY, tag=SOURCE_TAG, commit=SOURCE_COMMIT,
                             tree=SOURCE_TREE, browser_asset_lock_sha256=sha(package_lock)),
                 verification=dict(source_tests=dict(pass_count=127, failed=0, skipped=0),
                                   compiler=".NET Framework 4.x Framework64 csc from Windows runner image",
                                   python=sys.version.split()[0], node="24.24.0 x64",
                                   upstream_node_authenticode="Valid; OpenJS Foundation"),
                 inputs=inputs, artifact=artifact)
    if ci:
        image = os.getenv("ImageVersion", "")
        require(not image or bool(re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", image)),
                "Unexpected GitHub runner image label")
        proof["workflow"] = dict(
            commit=workflow_sha, file=".github/workflows/windows-build.yml",
            run=f"{REPOSITORY}/actions/runs/{run_id}/attempts/{attempt}",
            job="build", runner="windows-2025 (GitHub-hosted x64)", image_version=image)
    out.mkdir()
    (out / NAME).write_bytes((build / NAME).read_bytes())
    require(sha(out / NAME) == artifact["sha256"], "Artifact copy did not match")
    (out / "SHA256SUMS.txt").write_text(artifact["sha256"] + "  " + NAME + "\n", encoding="ascii")
    (out / "BUILD-PROVENANCE.json").write_text(
        json.dumps(proof, sort_keys=True, ensure_ascii=True, indent=2) + "\n", encoding="ascii")
    print(f"Unsigned artifact SHA-256: {artifact['sha256']}", flush=True)


if __name__ == "__main__":
    main()
