# Vendored Upstream Crates

All 8 upstream crates from [KimochiApp/kimochi](https://github.com/KimochiApp/kimochi) and its companion OCR repositories are vendored directly under `crates/` with zero Cargo `git = "..."` dependencies.

| Crate | Local Path | Upstream Repository | Upstream Subpath | Pinned Commit SHA | License |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `kimochi-capture` | `crates/kimochi-capture` | `https://github.com/KimochiApp/kimochi` | `capture-core/` | `17b05bc03247c79120b9cccf7fe3e16cd85b4bc3` | `GPL-3.0-only` |
| `kimochi-vocr` | `crates/kimochi-vocr` | `https://github.com/KimochiApp/kimochi` | `vocr-core/` | `17b05bc03247c79120b9cccf7fe3e16cd85b4bc3` | `GPL-3.0-only` |
| `kimochi-screenai` | `crates/kimochi-screenai` | `https://github.com/KimochiApp/kimochi` | `screenai/` | `17b05bc03247c79120b9cccf7fe3e16cd85b4bc3` | `GPL-3.0-only` |
| `kimochi-oneocr-worker` | `crates/kimochi-oneocr-worker` | `https://github.com/KimochiApp/kimochi` | `oneocr-worker/` | `17b05bc03247c79120b9cccf7fe3e16cd85b4bc3` | `GPL-3.0-only` |
| `kimochi-hookd` | `crates/kimochi-hookd` | `https://github.com/KimochiApp/kimochi` | `hookd/` | `17b05bc03247c79120b9cccf7fe3e16cd85b4bc3` | `GPL-3.0-only` |
| `meikiocr` | `crates/meikiocr` | `https://github.com/hamstu/kimochi-meikiocr` | `/` | `7a1b9a762acbdf6b09d7386b4395c366f135733b` | `Apache-2.0` |
| `ppocr` | `crates/ppocr` | `https://github.com/hamstu/kimochi-ppocr` | `/` | `2972b089c1e9d00b6354a42b555c6f549df26a1f` | `Apache-2.0` |
| `mangaocr` | `crates/mangaocr` | `https://github.com/hamstu/kimochi-mangaocr` | `/` | `6a5dec4fd59977ca70a76255ca1ff4633aa790bd` | `GPL-3.0-only` |

## Local Modifications

- `crates/ppocr/Cargo.toml`: Repointed the `[dev-dependencies]` entry for `meikiocr` from upstream git URL to `path = "../meikiocr"` so all workspace dependencies remain fully vendored offline without `git = "..."` entries.

See [LICENSE](../LICENSE), [LICENSE-APACHE](../LICENSE-APACHE), and [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) for complete copyright and license notices.
