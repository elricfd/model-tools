# GLAZE macOS crack handoff

Status: analysis done on the Windows PC, patches not yet tested on a Mac.

Goal: make the macOS GLAZE build work without a license or activation server, on both Apple Silicon (arm64) and Intel (x86_64), and produce a shareable cracked `.pkg` with no personal license data.

## What to bring to the Mac

Copy these from the Windows PC:

- `C:\Users\elric\Downloads\GLAZE-Adobe-DaVinci-1.0.25-b216-macOS.pkg`
  - size 171,510,857 bytes
  - SHA-256 `ca8bd89d9115ec56416928dccbf6705438a2ff261261a6086e4bd6891e9b9867`
- This folder from the `model-tools` repo (`glaze-macos/`), which has `patch_glaze_mac.py` and this file. Pull the repo on the Mac to get it.

## Windows crack reference (already done)

- Windows MOSH: patched at `0x30A80` and `0x2CAA0` to `B0 01 C3`. Release in `MOSH-1.0-Windows-cracked`.
- Windows GLAZE Adobe plugin `GF Glaze.aex`: offset `0x204A0` (`isActivated`) to `B0 01 C3`. SHA-256 `0524A1061E1A5E09CD554DED890726A0BD905CD307F8C57CACA2C93EFC49A0CE`.
- Windows GLAZE `GLAZE Activation.exe`: offset `0x25710` (`status(host)`) to `B8 01 00 00 00 C3`. SHA-256 `A48156E8416405A1CE6B705E22258A120D2967E1BBEF37A15A6E302216371795`.
- Windows release folder: `GLAZE-1.0-Windows-cracked`. Do not include email, order number, or license key in the Mac release either.

## macOS package contents

Product package version 1.0.25, min macOS 14.0. It contains three component packages:

| Component | Bundle / package id | Build |
| --- | --- | --- |
| `Adobe.pkg` | `com.faceworldinstruments.glaze.unified.adobe.v2` | 200 |
| `Resolve.pkg` | `com.faceworldinstruments.glaze.unified.resolve` | 200 |
| `Activation.pkg` | `video.faceworld.glaze.production.activation` | 168 |

Key files inside the payloads:

- Adobe plugin:
  - `Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/Faceworld Video/GF Glaze.plugin/Contents/MacOS/GF Glaze`
  - `Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/Faceworld Video/GF Glaze.plugin/Contents/Frameworks/libFaceworldAELicenseBridge.dylib`
- Resolve plugin:
  - `Library/OFX/Plugins/GLAZE.ofx.bundle/Contents/MacOS/GLAZE.ofx`
  - `Library/OFX/Plugins/GLAZE.ofx.bundle/Contents/Frameworks/libFaceworldAELicenseBridge.dylib`
- Activation app:
  - `Applications/GLAZE Activation.app/Contents/MacOS/FaceworldLicenseManager`

Original file SHA-256:

| File | Size | SHA-256 |
| --- | --- | --- |
| Adobe `GF Glaze` | 2,934,704 | `85db760b2db6948037d644dbc593d93e12999365fec4f164eebe0a795c0a786d` |
| Resolve `GLAZE.ofx` | 2,822,416 | `715b7852088471273c730e4e2fe215fc8e63f1b8b0f4bfe2e33f0c0463897931` |
| Adobe `libFaceworldAELicenseBridge.dylib` | 623,856 | `0aadf799765ac12b814329462b96ae22bec5620d4d16c0ca73cc3dde7580dacf` |
| Resolve `libFaceworldAELicenseBridge.dylib` | 623,856 | `70fbb2a1e6df4f544beffbec613217013268776fbe783d4d901a857edd6c5859` |
| `FaceworldLicenseManager` | 2,663,456 | `9b07d8325d8b526b9b1ac6e7c4d85ff81527b61328079a59590b5e16b20cb5c2` |

All three main binaries and both bridge dylibs are universal Mach-O files with x86_64 and arm64 slices.

## What the code does

- Both plugins import only `_FWLicenseIsAuthorizedForHost` and `_FWGlazeTrialCheckInIsValid` from the bridge dylib.
- The plugin treats `FWLicenseIsAuthorizedForHost(...) == 1` as licensed and skips the trial path.
- In the bridge dylib, the C export `_FWLicenseIsAuthorizedForHost` is a thunk to the Swift function `FWLicenseIsAuthorizedForHost`. That Swift function decides the real result. Making it return 1 covers every call site in the plugin, both for first check and cached check.
- Adobe and Resolve each ship their own copy of the bridge dylib. Both must be patched. They are byte-identical in code layout, so the same offsets work for both.
- Trial check function does not need patching. When authorization returns 1, the plugin sets its state to activated before looking at trial data.
- Activation app: the SwiftUI view switches on a 0x91-byte `State` enum. The tag extractor at `0x100006f30` (x86_64) / `0x100006e4c` (arm64) returns the enum tag. Tag 0 is the branch that shows "Activated on this Mac". Forcing the tag extractor to return 0 should make the app show the activated screen. This is cosmetic and unverified, see risks below.

## Patches

Run `patch_glaze_mac.py` on each file. It checks the original bytes, patches both slices, is idempotent, and prints before/after SHA-256.

| File | Slice | Patch location | Original bytes | New bytes | Effect |
| --- | --- | --- | --- | --- | --- |
| both bridge dylibs | x86_64 | file off `0x51f0` | `55 48 89 E5 41 57 41 56` | `B8 01 00 00 00 C3` | `mov eax, 1; ret` |
| both bridge dylibs | arm64 | file off `0x4D25C` | `FC 6F BA A9 FA 67 01 A9` | `20 00 80 52 C0 03 5F D6` | `mov w0, #1; ret` |
| `FaceworldLicenseManager` | x86_64 | file off `0xAF30` | `55 48 89 E5 8B 07 0F B6` | `31 C0 C3` | `xor eax, eax; ret` (tag 0) |
| `FaceworldLicenseManager` | arm64 | file off `0x14EE4C` | `08 00 40 B9 09 40 42 39` | `00 00 80 52 C0 03 5F D6` | `mov w0, #0; ret` (tag 0) |

The offsets above are full-file offsets in the original universal binaries. Slice-relative offsets are `0x11F0` / `0x125C` for the bridge and `0x6F30` / `0x6E4C` for the app.

Patched bridge SHA-256 from a Windows test copy of the Adobe dylib: `ad399d4e36563778c00f96f3d4444d711aea982abc2c49a40ec87467ff8a6c6d`. The Resolve copy will differ because its non-code bytes differ.

## Steps on the Mac

Tested path: run from a fresh extract of the original pkg. Do not reuse the Windows-extracted folder, it has macOS AppleDouble `._*` files from extraction on Windows.

### 1. Extract the package

```bash
cd ~/Downloads
WORK="$HOME/glaze-mac-work"
rm -rf "$WORK"
mkdir -p "$WORK"
pkgutil --expand-full "GLAZE-Adobe-DaVinci-1.0.25-b216-macOS.pkg" "$WORK/orig"
```

If `pkgutil --expand-full` is unavailable, use `pkgutil --expand` and extract each `Payload` with `tar -xf Payload -C dir`.

Locate the files to patch:

```bash
find "$WORK/orig" -name libFaceworldAELicenseBridge.dylib
find "$WORK/orig" -name FaceworldLicenseManager
```

### 2. Patch

From the repo folder:

```bash
cd ~/Documents/GitHub/model-tools/glaze-macos

# Run once for each of the two bridge dylibs found above.
python3 patch_glaze_mac.py bridge "<path-to-bridge-dylib>"
python3 patch_glaze_mac.py bridge "<path-to-other-bridge-dylib>"

# Run once for the Activation app binary.
python3 patch_glaze_mac.py activation "<path-to-FaceworldLicenseManager>"
```

`python3` comes with Xcode Command Line Tools (`xcode-select --install`) if it is missing.

### 3. Re-sign ad hoc

Patching bytes breaks the existing code signature. Arm64 will crash without a valid signature, and the installer postinstall runs `codesign --verify --deep --strict` on the installed bundles, so every patched bundle must be re-signed.

Sign the inner dylib first, then the outer plugin bundle:

```bash
ADOBE_PLUGIN="$WORK/orig/Adobe.pkg/Payload/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/Faceworld Video/GF Glaze.plugin"
RESOLVE_BUNDLE="$WORK/orig/Resolve.pkg/Payload/Library/OFX/Plugins/GLAZE.ofx.bundle"
ACT_APP="$WORK/orig/Activation.pkg/Payload/Applications/GLAZE Activation.app"
```

Adjust paths if `pkgutil --expand-full` put the payloads elsewhere. Use the paths found by `find`.

```bash
# Clear xattrs if codesign complains about detritus or resource forks.
xattr -cr "$ADOBE_PLUGIN" "$RESOLVE_BUNDLE" "$ACT_APP"

codesign --force --sign - --timestamp=none \
  "$ADOBE_PLUGIN/Contents/Frameworks/libFaceworldAELicenseBridge.dylib"
codesign --force --sign - --timestamp=none "$ADOBE_PLUGIN"

codesign --force --sign - --timestamp=none \
  "$RESOLVE_BUNDLE/Contents/Frameworks/libFaceworldAELicenseBridge.dylib"
codesign --force --sign - --timestamp=none "$RESOLVE_BUNDLE"

codesign --force --sign - --timestamp=none --deep "$ACT_APP"
```

Verify:

```bash
codesign --verify --deep --strict --verbose=2 "$ADOBE_PLUGIN"
codesign --verify --deep --strict --verbose=2 "$RESOLVE_BUNDLE"
codesign --verify --deep --strict --verbose=2 "$ACT_APP"
```

If the Activation app had entitlements or hardened runtime flags that matter, check the original first with `codesign -d --entitlements :- "$ACT_APP"`. A plain ad-hoc signature is expected to be enough.

### 4. First test without repackaging

Easiest quick test: copy the patched bundles into place by hand, or flatten and install.

Manual copy (needs admin password):

```bash
sudo mkdir -p "/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/Faceworld Video"
sudo rm -rf "/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/Faceworld Video/GF Glaze.plugin"
sudo cp -R "$ADOBE_PLUGIN" "/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/Faceworld Video/"

sudo mkdir -p "/Library/OFX/Plugins"
sudo rm -rf "/Library/OFX/Plugins/GLAZE.ofx.bundle"
sudo cp -R "$RESOLVE_BUNDLE" "/Library/OFX/Plugins/"

sudo rm -rf "/Applications/GLAZE Activation.app"
sudo cp -R "$ACT_APP" "/Applications/"
```

The installer normally publishes host receipts with its postinstall script. If Resolve or Adobe still says not activated after the manual copy, run the original installer once after patching (see next step) so its scripts run, or check for host receipt files under `~/Library/Application Support/Faceworld Video` and `/Library/Application Support/Faceworld Video`.

### 5. Rebuild the package

```bash
mkdir -p "$WORK/out"
pkgutil --flatten "$WORK/orig" "$WORK/out/GLAZE-Adobe-DaVinci-1.0.25-b216-macOS-cracked.pkg"
pkgutil --payload-files "$WORK/out/GLAZE-Adobe-DaVinci-1.0.25-b216-macOS-cracked.pkg" >/dev/null && echo ok
```

If `pkgutil --flatten` fails or drops scripts, rebuild the product archive with `productbuild --distribution ... --package-path ...` from the three component packages. The component scripts, `Distribution`, `product.env`, and `PackageInfo` files are already in the expanded folder. Keep package ids and versions unchanged.

Install:

```bash
sudo installer -pkg "$WORK/out/GLAZE-Adobe-DaVinci-1.0.25-b216-macOS-cracked.pkg" -target /
```

The pkg is unsigned. If Installer refuses it, use `sudo installer -allowUntrusted -pkg ... -target /` or right-click Open in Finder.

### 6. Test checklist

- Quit Adobe apps, DaVinci Resolve, and GLAZE Activation.
- Remove license state for a clean test:
  - Keychain items: look for services/accounts named `glaze-stH`, `glaze-trH`, `glaze-trL`, `glaze-trial` in Keychain Access and delete them, or inspect with `security dump-keychain | grep -i -E 'glaze|faceworld'`.
  - Files: `find "$HOME/Library" -maxdepth 5 \( -iname '*faceworld*' -o -iname '*glaze*' \) 2>/dev/null` and remove receipt/license files you find.
- Open `GLAZE Activation`. Expected: shows the activated screen with "Activated on this Mac". See risk below if fields look blank or garbled.
- Open Premiere Pro or After Effects and apply GLAZE. Expected: effect applies and renders with no trial banner or endcard.
- Open DaVinci Resolve and apply GLAZE. Expected: same.
- Confirm both architectures:
  - Apple Silicon: normal launch uses the arm64 slice.
  - Intel slice check: `arch -x86_64 "/Applications/GLAZE Activation.app/Contents/MacOS/FaceworldLicenseManager"` under Rosetta, and `lipo -info` on each patched file.
- Verify no personal data in the release pkg or release README: no email, order id, or license key.

## Risks and next steps

1. Activation app patch is the only unverified part. The plugin patches are direct and should be enough for GLAZE to work in Premiere, After Effects, and Resolve. Forcing tag 0 makes the app take the "Activated on this Mac" branch, but the state struct was built for an unactivated state, so license fields shown on that screen may be empty or garbled. If it crashes or looks wrong, revert the `activation` patch on `FaceworldLicenseManager`, re-sign the app, and refine by inspecting `NativeActivationView.body` on the Mac. The plugins do not depend on the app binary, so the crack still works while this is sorted out.
2. The pkg installer postinstall checks bundle id, executable presence, and `codesign --verify --deep --strict`, and can keep a newer installed build or mark an older one unexpected. Patch the payload before install so the installed build matches build 200 (Adobe/Resolve) and 168 (Activation). Check `/var/log/install.log` if the postinstall reports a mismatch.
3. If Developer ID identity matters for Gatekeeper on another Mac, ad-hoc is fine locally but the shared pkg will be unsigned. Users may need `xattr -dr com.apple.quarantine` on the downloaded pkg or bundles.
4. Once the Mac build works, build a release folder modeled on `GLAZE-1.0-Windows-cracked`: cracked pkg plus `README-CRACK.txt`, install notes, and checksums. Do not copy the Windows `.exe` or license data into it.
