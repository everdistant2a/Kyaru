# Third-Party Notices & Corresponding Source Information

Kyaru is free software distributed under the terms of the **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)**; see [LICENSE](LICENSE) for the full text.

Desktop distributions of Kyaru (Arch Linux `.pkg.tar.zst`, Linux `.AppImage`, Windows NSIS installer, and Windows Portable `.zip`) bundle the following open-source game text-hooking runtimes and scripts under GPL-3.0-compatible licenses:

---

## 1. LunaHook (`GPL-3.0`)

- **Bundled Files:** `LunaHost64.dll`, `LunaHook64.dll`, `LunaHook32.dll`, `BakinClrHelper.dll`
- **Upstream Project:** `HIllya51/LunaTranslator` (`LunaHook` subproject)
- **Pinned Version / Tag:** `v12.1.4.9`
- **Corresponding Source:**
  - Upstream Git tag & source archive: `https://github.com/HIllya51/LunaTranslator/tree/v12.1.4.9` (`https://github.com/HIllya51/LunaTranslator/archive/refs/tags/v12.1.4.9.tar.gz`)
  - Mirrored alongside Kyaru GitHub Releases as `LunaTranslator-v12.1.4.9-source.tar.gz` in accordance with GPLv3 Section 6.
- **Verified SHA-256 Digests:**
  - `LunaHost64.dll`: `d70957919893f65c9acdcce08081569bb72a31abecfc5650d81db9a4666a29ac`
  - `LunaHook64.dll`: `20cebbeaa596ef8d0e0f1f719af71e5e136d33073fa1fc196af5efa8a6aa22f5`
  - `LunaHook32.dll`: `983698627ccde3e2aafe11a68a5517947a9337ff2ec57bddc9a9388c85cccbb7`
  - `BakinClrHelper.dll`: `cf74b31d3c4a4e3b0db253f2b0a1278203baf61f8c106e58a138fd3ebe2255be`
- **License:** GNU General Public License v3.0 (see [LICENSE](LICENSE)).

---

## 2. Frida Inject (`wxWindows Library Licence, Version 3.1`)

- **Bundled Files:** `frida-inject` (`linux-x86_64-musl`), `frida-inject.exe` (`windows-x86_64`)
- **Upstream Project:** `frida/frida` (`https://github.com/frida/frida`)
- **Pinned Version / Tag:** `16.7.19`
- **Corresponding Source:** `https://github.com/frida/frida/tree/16.7.19`
- **Verified SHA-256 Digests:**
  - `frida-inject-16.7.19-linux-x86_64-musl.xz`: `0384188b1425fa0abfc85e474989f630fc7cf7be7017cd5c23de2e33021dc9f5` (unpacked `frida-inject`: `f6edb82f0790c661385f9e68cf2dade717c2402f221a18ab7a4507e8f0b1e85e`)
  - `frida-inject-16.7.19-windows-x86_64.exe.xz`: `7d3c62bbd90bfae41e8891dce0e78bef37fa7a3e67d2a8d3dd5c42d9350d59ad` (unpacked `frida-inject.exe`: `2c81058b8463c087a53255624087ad05ba1eeb46f82b476ac71c889d8dbcca1e`)
- **License:** wxWindows Library Licence, Version 3.1 (LGPL v2+ with binary distribution exception, GPL-3.0 compatible):

```text
wxWindows Library Licence, Version 3.1
======================================

Copyright (c) 1998-2005 Julian Smart, Robert Roebling et al
Copyright (c) Frida Contributors

Everyone is permitted to copy and distribute verbatim copies
of this licence document, but changing it is not allowed.

This library is free software; you can redistribute it and/or modify it
under the terms of the GNU Library General Public Licence as published by
the Free Software Foundation; either version 2 of the Licence, or (at your
option) any later version.

EXCEPTION NOTICE
1. As a special exception, the copyright holders of this library give
permission for additional uses of the text contained in this release of
the library as licenced under the wxWindows Library Licence, applying
either version 3.1 of the Licence, or (at your option) any later version
of the Licence as published by the copyright holders of version 3.1 of
the Licence document.
2. The exception is that you may use, copy, link, modify and distribute
under your own terms, binary object code versions of works based on the
Library.
```

---

## 3. Agent Community Hook Scripts (`MIT`)

- **Bundled Directory:** `texthook/agent_scripts/`
- **Upstream Project:** `0xDC00/scripts` (`https://github.com/0xDC00/scripts`)
- **Pinned Commit:** `8f338508da29748ce8a6f3b901dd079b8487fd71` (archive SHA-256: `f7c8b5c2aa5f22b3e8b26ad2bd34a0e2e39e25ee1e5f4dd0475e17fcc64c2da5`)
- **License:** MIT License (preserved inside `texthook/agent_scripts/LICENSE`).

---

## 4. Optional On-Demand Local OCR Models (`MIT`)

- **VOCR6:** `bee-san/vita-vn-ocr` (`vocr6-L-fast.onnx`), MIT License.
- **MeikiOCR Detector:** `rtr46/meiki.text.detect.v0` (`meiki.text.detect.v0.1.320x192.onnx`, SHA-256: `8cdc5daa5c13a5f93adb40ee2e53ad1a3d2f7e372584c5c665b038adeb74ae6d`), MIT License.
