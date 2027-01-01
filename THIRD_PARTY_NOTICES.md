# Third-Party Notices & Corresponding Source Information

Kyaru is free software distributed under the terms of the **GNU General Public License v3.0 only (`GPL-3.0-only`)**; see [LICENSE](LICENSE) for the full text. Apache-2.0 licensed vendored crates are accompanied by [LICENSE-APACHE](LICENSE-APACHE).

Desktop distributions of Kyaru (Arch Linux `.pkg.tar.zst`, Linux `.AppImage`, Windows NSIS installer, and Windows Portable `.zip`) bundle or vendor the following open-source game text-hooking, capture, and OCR components under GPL-3.0-compatible licenses:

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

## 4. Vendored Kimochi Capture, Text-Hook & OCR Crates

Kyaru vendors the following Rust crates from **Kimochi** (`Copyright (C) 2026 Hamish Macpherson`, `https://github.com/KimochiApp/kimochi`, `GPL-3.0-only`) and its companion OCR repositories in `crates/` (see [crates/VENDORED.md](crates/VENDORED.md) for pinned commits and local paths):

### 4.1. Kimochi In-Tree Crates (`GPL-3.0-only`)

Copyright (C) 2026 Hamish Macpherson. Licensed under the GNU General Public License, version 3 only (`GPL-3.0-only`; see [LICENSE](LICENSE)). Vendored from `https://github.com/KimochiApp/kimochi` at commit `17b05bc03247c79120b9cccf7fe3e16cd85b4bc3`:

- **`kimochi-capture`** (`crates/kimochi-capture`, upstream `capture-core/`): Cross-platform screen/window capture and desktop metadata (`GPL-3.0-only`).
- **`kimochi-vocr`** (`crates/kimochi-vocr`, upstream `vocr-core/`): `GPL-3.0-only`. A Rust port of `bee-san/vita-vn-ocr`'s reference ONNX pipeline `tools/vocr_onnx.py` (`https://github.com/bee-san/vita-vn-ocr`, `GPL-3.0-or-later`, release `v0.5.1-onnx.2`, commit `983d2354b99edef8e4cf09a1b05fadadf5757d6c`): the `textspot8` decode, the recognizer's preprocessing, CTC and character cells, and the character LM's beam decoder.
- **`kimochi-screenai`** (`crates/kimochi-screenai`, upstream `screenai/`): Chrome Screen AI worker pipe protocol, result decoding, and component discovery (`GPL-3.0-only`). Google's Screen AI library itself is not included.
- **`kimochi-oneocr-worker`** (`crates/kimochi-oneocr-worker`, upstream `oneocr-worker/`): Helper process that loads user-supplied Windows Snipping Tool OneOCR libraries (`GPL-3.0-only`). No Microsoft binaries are included or redistributed.
- **`kimochi-hookd`** (`crates/kimochi-hookd`, upstream `hookd/`): Out-of-process text-hook sidecar hosting LunaHook or driving TextractorCLI (`GPL-3.0-only`).

### 4.2. `meikiocr` (`Apache-2.0`)

- **Local Path:** `crates/meikiocr`
- **Upstream Project:** `https://github.com/hamstu/kimochi-meikiocr` (commit `7a1b9a762acbdf6b09d7386b4395c366f135733b`), Copyright (C) 2026 Hamish Macpherson.
- **Derivation:** A Rust port of MeikiOCR (`https://github.com/rtr46/meikiocr`, `Apache-2.0`, upstream revision `52aa607ecdc1038c7bf390f37cd9a8b306e8a08a`); its preprocessing and postprocessing were adapted from `meikiocr/ocr.py`.
- **License:** Apache License, Version 2.0 (see [LICENSE-APACHE](LICENSE-APACHE)).

### 4.3. `ppocr` (`Apache-2.0`)

- **Local Path:** `crates/ppocr`
- **Upstream Project:** `https://github.com/hamstu/kimochi-ppocr` (commit `2972b089c1e9d00b6354a42b555c6f549df26a1f`), Copyright (C) 2026 Hamish Macpherson.
- **Derivation:** Native Rust inference for PaddleOCR's PP-OCRv6 models (`https://github.com/PaddlePaddle/PaddleOCR`, `Apache-2.0`); its preprocessing and postprocessing follow PaddleOCR/PaddleX's reference behaviour.
- **License:** Apache License, Version 2.0 (see [LICENSE-APACHE](LICENSE-APACHE)).

### 4.4. `mangaocr` (`GPL-3.0-only`)

- **Local Path:** `crates/mangaocr`
- **Upstream Project:** `https://github.com/hamstu/kimochi-mangaocr` (commit `6a5dec4fd59977ca70a76255ca1ff4633aa790bd`), Copyright (C) 2026 Hamish Macpherson.
- **Derivation:** Native Rust inference and page grouping combining:
  - **Manga OCR:** `https://github.com/kha-white/manga-ocr` (`Apache-2.0`; see [LICENSE-APACHE](LICENSE-APACHE)).
  - **Comic Text Detector:** `https://github.com/dmMaze/comic-text-detector` (`GPL-3.0`), source revision `440b978563c71b758e31aaa315d100faba1efa2f`. Because the detector is ported from it, the crate as a whole is licensed under `GPL-3.0-only` (see [LICENSE](LICENSE)).
- Test manga imagery is not bundled or licensed by this project.

---

## 5. Optional On-Demand OCR Runtime & Models (Downloaded on Demand, Not Bundled)

Kyaru does not bundle ONNX Runtime binaries or local OCR model weights into base Desktop installers. When enabled by the user, they are fetched on demand into `<app_data_dir>/models/`:

- **ONNX Runtime:** `https://github.com/microsoft/onnxruntime`, MIT License, Copyright (c) Microsoft Corporation (loaded dynamically at runtime from `<app_data_dir>/models/onnxruntime/`).
- **MeikiOCR Models:** `LGPL-3.0`, by `rtr46` on Hugging Face (`rtr46/meiki.text.detect.v0`, `rtr46/meiki.txt.recognition.v0`).
- **Manga OCR Model:** `Apache-2.0`, `https://huggingface.co/kha-white/manga-ocr-base`.
- **Comic Text Detector ONNX Weights:** `GPL-3.0`, from `dmMaze/comic-text-detector` as distributed by `zyddnys/manga-image-translator` (`GPL-3.0`).
- **VOCR6 Models:** `bee-san/vita-vn-ocr` (`textspot8` line spotter, `VOCR6` recognizer, and 1 MB character LM): weights `GPL-3.0-or-later` (non-commercial use per upstream training-input attributions) and character LM `CC BY-SA 4.0`.

