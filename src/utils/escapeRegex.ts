/** Escape user input before putting it in a RegExp / $regex (prevents ReDoS and regex injection). */
export const escapeRegex = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
