#!/usr/bin/env python3
"""Patch Faceworld GLAZE macOS Mach-O files for the cracked build.

Usage:
    python3 patch_glaze_mac.py bridge PATH_TO_libFaceworldAELicenseBridge.dylib
    python3 patch_glaze_mac.py activation PATH_TO_FaceworldLicenseManager

Both files are universal (x86_64 + arm64). Patches both slices in place.
Re-sign the containing bundle afterwards (see HANDOFF.md).
"""
import argparse
import hashlib
import struct
import sys

FAT_MAGIC = 0xCAFEBABE
FAT_MAGIC_64 = 0xCAFEBABF
CPU_ARM64 = 0x0100000C
CPU_X86_64 = 0x01000007

# slice-relative offset, expected original bytes, replacement bytes
PATCHES = {
    "bridge": {
        # Swift implementation behind _FWLicenseIsAuthorizedForHost: return 1
        "x86_64": (0x11F0, "554889e541574156", "b801000000c3"),
        "arm64": (0x125C, "fc6fbaa9fa6701a9", "20008052c0035fd6"),
    },
    "activation": {
        # State tag extractor in NativeActivationView: force tag 0 (Activated screen)
        "x86_64": (0x6F30, "554889e58b070fb6", "31c0c3"),
        "arm64": (0x6E4C, "080040b909404239", "00008052c0035fd6"),
    },
}


def fat_slices(data):
    magic = struct.unpack_from(">I", data, 0)[0]
    out = []
    if magic == FAT_MAGIC:
        n = struct.unpack_from(">I", data, 4)[0]
        for i in range(n):
            cpu, _sub, off, size, _align = struct.unpack_from(">IIIII", data, 8 + i * 20)
            out.append((cpu, off, size))
    elif magic == FAT_MAGIC_64:
        n = struct.unpack_from(">I", data, 4)[0]
        for i in range(n):
            cpu, _sub, off, size, _align, _res = struct.unpack_from(">IIQQII", data, 8 + i * 32)
            out.append((cpu, off, size))
    else:
        raise SystemExit("not a universal Mach-O (fat magic %#x)" % magic)
    return out


def patch(kind, path):
    data = bytearray(open(path, "rb").read())
    before = hashlib.sha256(data).hexdigest()
    slices = fat_slices(data)
    archs = {CPU_X86_64: "x86_64", CPU_ARM64: "arm64"}
    seen = set()
    for cpu, off, size in slices:
        arch = archs.get(cpu)
        if arch is None:
            continue
        seen.add(arch)
        rel, orig_hex, new_hex = PATCHES[kind][arch]
        orig = bytes.fromhex(orig_hex)
        new = bytes.fromhex(new_hex)
        fo = off + rel
        if fo + len(new) > off + size:
            raise SystemExit("%s: %s target outside slice" % (path, arch))
        cur = bytes(data[fo:fo + len(orig)])
        if bytes(data[fo:fo + len(new)]) == new:
            print("  %-6s already patched at %#x" % (arch, fo))
            continue
        if cur != orig:
            raise SystemExit(
                "%s: %s unexpected bytes at %#x: %s (want %s)"
                % (path, arch, fo, cur.hex(), orig_hex)
            )
        data[fo:fo + len(new)] = new
        print("  %-6s patched at %#x: %s -> %s" % (arch, fo, cur.hex(), new.hex()))
    missing = set(PATCHES[kind]) - seen
    if missing:
        raise SystemExit("%s: missing slices: %s" % (path, ", ".join(sorted(missing))))
    if bytes(data) != open(path, "rb").read():
        open(path, "wb").write(data)
    after = hashlib.sha256(data).hexdigest()
    print("  sha256 %s -> %s" % (before, after))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("kind", choices=sorted(PATCHES))
    ap.add_argument("path")
    args = ap.parse_args()
    print("%s: %s" % (args.kind, args.path))
    patch(args.kind, args.path)


if __name__ == "__main__":
    main()
