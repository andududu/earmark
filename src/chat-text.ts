export const hasChatText = (text: string): boolean => /[^\p{P}\s]/u.test(text);
