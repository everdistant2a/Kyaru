//! Language script definitions and code-page mapping for `text_hook` (ported from Kimochi).
//!
//! Backed by `src-tauri/languages.json`. Unknown codes fall back to Japanese (`ja`).

use serde::Deserialize;
use std::sync::LazyLock;

const TABLE: &str = include_str!("../../../languages.json");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum Script {
    Jpan,
    Kore,
    Hans,
    Hant,
    Latn,
    Cyrl,
    Grek,
    Deva,
    Thai,
    Geor,
    Armn,
    Khmr,
    Laoo,
    Knda,
}

impl Script {
    pub fn has(self, c: char) -> bool {
        let c = c as u32;
        match self {
            Script::Jpan => matches!(
                c,
                0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0xFF66..=0xFF9F
            ),
            Script::Kore => matches!(
                c,
                0x1100..=0x11FF | 0x3130..=0x318F | 0xA960..=0xA97F | 0xAC00..=0xD7FF | 0xFFA0..=0xFFDC
            ),
            Script::Hans | Script::Hant => matches!(
                c,
                0x3005..=0x3007 | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x3134F
            ),
            Script::Latn => matches!(
                c,
                0x41..=0x5A | 0x61..=0x7A | 0xAA | 0xBA | 0xC0..=0xD6 | 0xD8..=0xF6 | 0xF8..=0x24F | 0x1E00..=0x1EFF
            ),
            Script::Cyrl => matches!(c, 0x400..=0x52F | 0x1C80..=0x1C8F | 0x2DE0..=0x2DFF | 0xA640..=0xA69F),
            Script::Grek => matches!(c, 0x370..=0x3FF | 0x1F00..=0x1FFF),
            Script::Deva => matches!(c, 0x900..=0x97F | 0xA8E0..=0xA8FF),
            Script::Thai => matches!(c, 0xE00..=0xE7F),
            Script::Geor => matches!(c, 0x10A0..=0x10FF | 0x1C90..=0x1CBF | 0x2D00..=0x2D2F),
            Script::Armn => matches!(c, 0x530..=0x58F | 0xFB13..=0xFB17),
            Script::Khmr => matches!(c, 0x1780..=0x17FF | 0x19E0..=0x19FF),
            Script::Laoo => matches!(c, 0xE80..=0xEFF),
            Script::Knda => matches!(c, 0xC80..=0xCFF),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct Language {
    pub code: String,
    pub scripts: Vec<Script>,
    pub spaces: bool,
    pub ruby: bool,
}

impl Language {
    pub fn is_japanese(&self) -> bool {
        self.code == JAPANESE
    }

    pub fn is_latin(&self) -> bool {
        self.scripts.contains(&Script::Latn)
    }

    pub fn has(&self, c: char) -> bool {
        self.scripts.iter().any(|script| script.has(c))
    }
}

const JAPANESE: &str = "ja";

static LANGUAGES: LazyLock<Vec<Language>> = LazyLock::new(|| {
    serde_json::from_str(TABLE).expect("src-tauri/languages.json is the language table")
});

pub fn all() -> &'static [Language] {
    &LANGUAGES
}

pub fn get(code: &str) -> &'static Language {
    all()
        .iter()
        .find(|language| language.code == code)
        .unwrap_or(&all()[0])
}

pub fn japanese() -> &'static Language {
    get(JAPANESE)
}

/// Windows ANSI code page for LunaHook multibyte decoding.
pub fn hook_code_page(language: &Language) -> u32 {
    match language.code.as_str() {
        "ja" => 932,
        "ko" => 949,
        "zh-Hans" => 936,
        "zh-Hant" | "yue" => 950,
        "ru" | "uk" => 1251,
        "el" => 1253,
        "tr" => 1254,
        "vi" => 1258,
        "th" => 874,
        "cs" | "pl" | "ro" => 1250,
        _ => 1252,
    }
}
