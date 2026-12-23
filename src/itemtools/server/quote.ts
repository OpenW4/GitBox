// How a text written by someone else is set apart from the headers printed around it. Imports nothing, because the sandbox mounts just this directory.

const BREAK = /\r\n|[\r\u2028\u2029]/g;

/** An author's text with every line indented by 4 spaces: headers start further left, so no line of the text can pass for one. */
export const quoted = (s: string): string => s.replace(BREAK, "\n").replace(/^/gm, "    ");

/** A text placed inside a header, kept on its line. */
export const oneLine = (s: string): string => s.replace(BREAK, "\n").replace(/\n/g, " ");
