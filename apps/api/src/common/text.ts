/**
 * Comparison keys for names (#1551, docs/features/89 § Participants).
 *
 * Pure, and shared by the memo speaker code and the note and memo participant
 * writes: one fold, so two features cannot disagree about whether two labels
 * are the same person's name.
 */

/**
 * A name as a comparison key: NFC, trimmed, lower-cased, inner whitespace
 * collapsed. Two names that fold to the same string are the same label, and a
 * display name never resolves an id on its own.
 */
export const foldName = (text: string): string => text.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
