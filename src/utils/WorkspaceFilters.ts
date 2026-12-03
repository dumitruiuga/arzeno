const IGNORED_DIRECTORY_NAMES = new Set([
  'node_modules',
  'bower_components',
  'vendor',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.kilo',
  '.vscode',
  '.nuxt',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  'target',
  'bin',
  'obj',
  '__pycache__'
]);

export function isIgnoredDirectoryName(name: string): boolean {
  return name.startsWith('.') || IGNORED_DIRECTORY_NAMES.has(name.toLowerCase());
}

export function isIgnoredWorkspacePath(relativePath: string): boolean {
  return relativePath
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => segment.length > 0 && isIgnoredDirectoryName(segment));
}
