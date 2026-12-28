"""Check TsuguSpeak's single-executable ad-hoc app after the ZIP round trip.

rcodesign 0.29's verify command expects a CMS signer even for an empty
ad-hoc CMS. Use its Mach-O extractor and code hash calculator directly.
"""

import hashlib
import plistlib
import struct
import subprocess
import sys
from pathlib import Path


def check(condition, message):
    if not condition:
        sys.exit(f"Ad-hoc verification failed: {message}")


def verify(app):
    contents = app / "Contents"
    binary = contents / "MacOS/TsuguSpeak"
    info = contents / "Info.plist"
    resources = contents / "_CodeSignature/CodeResources"
    files = {entry for entry in app.rglob("*") if entry.is_file()}
    check(files == {binary, info, resources}, "unexpected bundle layout")
    plist = plistlib.loads(info.read_bytes())
    check(plist["CFBundleExecutable"] == binary.name, "executable name")
    check(plist["CFBundleIdentifier"] == "app.tsuguspeak.desktop", "bundle identifier")
    check(plist.get("NSMicrophoneUsageDescription"), "missing microphone usage description")

    def rc(*args):
        return subprocess.check_output(["rcodesign", "-C", "/dev/null", *args, binary])

    # The fixed prefix of Apple's CS_CodeDirectory uses big-endian fields.
    directory = rc("extract", "code-directory-raw")
    (magic, length, _, flags, offset, ident, special, pages, limit,
     size, algorithm, _, page_shift) = struct.unpack_from(">9I4B", directory)
    check(magic == 0xFADE0C02 and length == len(directory), "CodeDirectory")
    check(flags & 2 and special == 3, "expected ad-hoc signature and three special slots")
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
    print(f"Verified {app.name}: {pages} code pages, Info.plist, requirements and CodeResources")


if __name__ == "__main__":
    verify(Path(sys.argv[1]))
