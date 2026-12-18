import { ReleaseError } from "./release-error.ts";

export const MAX_NOTES_BYTES = 1024 * 1024;
// GitHub rejects longer release bodies with "body is too long (maximum is
// 125000 characters)". Characters are counted as Unicode code points.
export const GITHUB_RELEASE_BODY_MAX_CHARACTERS = 125_000;
// Default for `notes.render.maxCharacters`: generated notes longer than this
// are summarized unless `render.overflow` is `error`. It is a reading budget,
// not a GitHub limit: a body can exceed it and still be published.
export const DEFAULT_RELEASE_NOTES_MAX_CHARACTERS = 30_000;

const UNSUPPORTED_CONTROL =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;

export function assertSupportedText(
  value: string,
  label: string,
): void {
  if (UNSUPPORTED_CONTROL.test(value)) {
    throw new Error(`${label} contains unsupported control characters`);
  }
}

export function assertNotesSize(
  value: string,
  label = "release notes",
): void {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > MAX_NOTES_BYTES) {
    throw new Error(
      `${label} exceeds maximum size ${MAX_NOTES_BYTES} bytes`,
    );
  }
}

export function countCharacters(value: string): number {
  let characters = 0;
  for (const _ of value) characters++;
  return characters;
}

export function assertGitHubBodyLimit(
  value: string,
  label: string,
  hint?: string,
): number {
  const characters = countCharacters(value);
  if (characters > GITHUB_RELEASE_BODY_MAX_CHARACTERS) {
    throw new ReleaseError(
      "INVALID_INPUT",
      `${label} has ${characters} characters; GitHub release bodies allow at most ${GITHUB_RELEASE_BODY_MAX_CHARACTERS} characters${hint ? `. ${hint}` : ""}`,
      "unchanged",
    );
  }
  return characters;
}
