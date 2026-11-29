export declare const ALLOWED_ROOT_FILES: readonly string[];
export declare const REQUIRED_FILES: readonly string[];
export declare const REQUIRED_EXPORTS: readonly string[];
export declare function findUnexpectedFiles(paths: readonly string[]): string[];
export declare function findMissingFiles(paths: readonly string[]): string[];
export declare function findMissingExports(names: readonly string[]): string[];
