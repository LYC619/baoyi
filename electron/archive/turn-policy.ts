/** Always keep archive assistant turns on the full tool-enabled route so users never hit a tool-less dead end. */
export function archiveTurnMode(_text: string, _hasContext: boolean, _existingSession: boolean): 'archive' {
  return 'archive'
}
