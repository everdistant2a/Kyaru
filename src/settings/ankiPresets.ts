/**
 * Automatic Anki note-type field mapping presets (inspired by GameSentenceMiner's
 * Lapis / Kiku / Senren detection). Matches by installed field names rather than
 * model name so renamed note types are still recognized cleanly.
 */

export interface DetectedAnkiMapping {
  presetId: "lapis_kiku" | "senren" | "generic";
  presetLabel: string;
  wordField: string | null;
  sentenceField: string | null;
  sentenceAudioField: string | null;
  pictureField: string | null;
  sourceField: string | null;
  previousSentenceField: string | null;
}

interface PresetSpec {
  id: "lapis_kiku" | "senren";
  label: string;
  required: readonly string[];
  wordField: string;
  sentenceField: string;
  sentenceAudioField: string;
  pictureField: string;
  sourceField: string;
  previousSentenceCandidates: readonly string[];
}

const KNOWN_PRESETS: readonly PresetSpec[] = [
  {
    id: "lapis_kiku",
    label: "Lapis / Kiku",
    required: ["Expression", "Sentence", "SentenceAudio", "Picture"],
    wordField: "Expression",
    sentenceField: "Sentence",
    sentenceAudioField: "SentenceAudio",
    pictureField: "Picture",
    sourceField: "MiscInfo",
    previousSentenceCandidates: ["PreviousSentence", "PrevSentence"],
  },
  {
    id: "senren",
    label: "Senren",
    required: ["word", "sentence", "sentenceAudio", "picture"],
    wordField: "word",
    sentenceField: "sentence",
    sentenceAudioField: "sentenceAudio",
    pictureField: "picture",
    sourceField: "miscInfo",
    previousSentenceCandidates: ["previousSentence", "prevSentence"],
  },
];

function findCaseInsensitive(
  fields: readonly string[],
  candidates: readonly string[],
): string | null {
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const match = fields.find((f) => f.toLowerCase() === lower);
    if (match) return match;
  }
  return null;
}

/**
 * Inspects an Anki note type's field list and returns a recommended field mapping
 * for Lapis / Kiku, Senren, or generic Japanese mining note types.
 */
export function detectAnkiFieldMapping(
  availableFields: readonly string[],
): DetectedAnkiMapping | null {
  if (availableFields.length === 0) return null;
  const exactSet = new Set(availableFields);

  for (const preset of KNOWN_PRESETS) {
    if (preset.required.every((name) => exactSet.has(name))) {
      return {
        presetId: preset.id,
        presetLabel: preset.label,
        wordField: preset.wordField,
        sentenceField: preset.sentenceField,
        sentenceAudioField: preset.sentenceAudioField,
        pictureField: preset.pictureField,
        sourceField: exactSet.has(preset.sourceField) ? preset.sourceField : null,
        previousSentenceField: findCaseInsensitive(
          availableFields,
          preset.previousSentenceCandidates,
        ),
      };
    }
  }

  // Fallback heuristic for custom Japanese mining note types
  const wordField = findCaseInsensitive(availableFields, [
    "Expression",
    "Word",
    "TargetWord",
    "Vocab",
    "Front",
  ]);
  const sentenceField = findCaseInsensitive(availableFields, [
    "Sentence",
    "Example",
    "Context",
  ]);
  const sentenceAudioField = findCaseInsensitive(availableFields, [
    "SentenceAudio",
    "Audio",
    "Sound",
  ]);
  const pictureField = findCaseInsensitive(availableFields, [
    "Picture",
    "Image",
    "Screenshot",
  ]);
  const sourceField = findCaseInsensitive(availableFields, [
    "MiscInfo",
    "Source",
    "Notes",
    "Title",
  ]);
  const previousSentenceField = findCaseInsensitive(availableFields, [
    "PreviousSentence",
    "PrevSentence",
  ]);

  if (!sentenceField && !sentenceAudioField && !pictureField && !sourceField) {
    return null;
  }

  return {
    presetId: "generic",
    presetLabel: "Detected fields",
    wordField,
    sentenceField,
    sentenceAudioField,
    pictureField,
    sourceField,
    previousSentenceField,
  };
}
