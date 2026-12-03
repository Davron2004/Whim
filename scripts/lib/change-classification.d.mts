/** Types for change-classification.mjs (see there): which changed paths are prose. */
export interface ProseException {
  /** A glob over repo-relative POSIX paths. */
  glob: string;
  /** The repo-relative file that reads the paths the glob covers. */
  readBy: string;
}
export interface ClassifyOptions {
  /** Replaces PROSE_EXCEPTIONS. */
  exceptions?: readonly ProseException[];
}
export interface Classification {
  kind: 'prose' | 'code';
  /** The first path that is not prose; null for `prose` and for an empty list. */
  offending: string | null;
}
export declare const PROSE_GLOBS: readonly string[];
export declare const PROSE_EXCEPTIONS: readonly ProseException[];
export declare function matchGlob(glob: string, path: string): boolean;
export declare function exceptionFor(path: string, options?: ClassifyOptions): ProseException | null;
export declare function isProsePath(path: string, options?: ClassifyOptions): boolean;
export declare function classifyPaths(paths: readonly string[], options?: ClassifyOptions): Classification;
