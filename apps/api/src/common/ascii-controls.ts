// Character-class fragment for ASCII C0 controls and DEL. Keep C1 and Unicode text intact.
export const ASCII_CONTROLS = String.raw`\x00-\x1f\x7f`;
export const ASCII_CONTROL = new RegExp(`[${ASCII_CONTROLS}]`);
