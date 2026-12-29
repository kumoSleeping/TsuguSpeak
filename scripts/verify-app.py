"""Check TsuguSpeak's single-executable app after the ZIP round trip.

With a second argument, the certificate it must be signed with; without, it is signed ad hoc.

rcodesign 0.29's verify command expects a CMS signer even for an empty
ad-hoc CMS. Use its Mach-O extractor and code hash calculator directly.
"""

import base64
import hashlib
import plistlib
import re
import struct
import subprocess
import sys
from pathlib import Path


def check(condition, message):
    if not condition:
        sys.exit(f"App verification failed: {message}")


def verify(app, pem=None):
    contents = app / "Contents"
    binary = contents / "MacOS/TsuguSpeak"
    info = contents / "Info.plist"
    resources = contents / "_CodeSignature/CodeResources"
    icon = contents / "Resources/icon.icns"
    entries = list(app.rglob("*"))
    check(all(not f.is_symlink() and (f.is_file() or f.is_dir()) for f in entries), "unexpected file type")
    files = {f for f in entries if f.is_file()}
    assets = {f for f in files if contents / "Resources" in f.parents}
    check(icon in assets and files - assets == {binary, info, resources}, "unexpected bundle layout")
    plist = plistlib.loads(info.read_bytes())
    check(plist["CFBundleExecutable"] == binary.name, "executable name")
    check(plist["CFBundleIdentifier"] == "app.tsuguspeak.desktop", "bundle identifier")
    check(plist.get("NSMicrophoneUsageDescription"), "missing microphone usage description")

    check(plist.get("CFBundleIconFile") == icon.name, "icon declaration")
    data = icon.read_bytes()
    check(data[:4] == b"icns" and int.from_bytes(data[4:8], "big") == len(data), "invalid icon")

    sealed = plistlib.loads(resources.read_bytes())
    names = {f.relative_to(contents).as_posix() for f in assets}
    check(set(sealed["files2"]) == names, "signed resources differ from bundle")
    for name in names:
        digest = hashlib.sha256((contents / name).read_bytes()).digest()
        check(sealed["files2"][name].get("hash2") == digest, f"resource hash for {name}")

    def rc(*args):
        return subprocess.check_output(["rcodesign", "-C", "/dev/null", *args, binary])

    # The fixed prefix of Apple's CS_CodeDirectory uses big-endian fields.
    directory = rc("extract", "code-directory-raw")
    (magic, length, _, flags, offset, ident, special, pages, limit,
     size, algorithm, _, page_shift) = struct.unpack_from(">9I4B", directory)
    check(magic == 0xFADE0C02 and length == len(directory), "CodeDirectory")
    check(bool(flags & 2) == (pem is None) and special == 3, "signature kind or special slots")
    if pem:
        # What macOS remembers a permission by: it must not change from one version to the next.
        block = re.search(r"-----BEGIN CERTIFICATE-----(.+?)-----END", pem.read_text(), re.S)
        check(block, "no certificate in the signing file")
        root = hashlib.sha1(base64.b64decode(block[1])).hexdigest()
        rule = f'(identifier "{plist["CFBundleIdentifier"]}") and (certificate root = H"{root}")'
        check(rule in rc("extract", "requirements").decode(), "designated requirement")
    check((size, algorithm, page_shift) == (32, 2, 12), "expected SHA-256 and 4 KiB pages")
    check(directory[ident:].split(b"\0", 1)[0] == plist["CFBundleIdentifier"].encode(), "signing identity")
    check(pages > 0 and pages == (limit + 4095) // 4096, "page count")
    check(offset >= special * size and offset + pages * size == length, "slot boundaries")

    hashes = rc("compute-code-hashes", "--hash", "sha256", "--page-size", "4096")
    check(bytes.fromhex(hashes.decode("ascii")) == directory[offset:], "executable pages")
    # Special slots are numbered backwards from the first code page.
    for index, data in enumerate((info.read_bytes(), rc("extract", "requirements-raw"),
                                  resources.read_bytes()), start=1):
        start = offset - index * size
        check(hashlib.sha256(data).digest() == directory[start:start + size], f"special slot {index}")
    print(f"Verified {app.name}: {pages} code pages, Info.plist, requirements, CodeResources and {len(names)} resources")


if __name__ == "__main__":
    verify(Path(sys.argv[1]), Path(sys.argv[2]) if len(sys.argv) > 2 else None)
