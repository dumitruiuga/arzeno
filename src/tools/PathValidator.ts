import * as fs from 'fs';
import * as path from 'path';

export class PathValidator {
  constructor(private projectRoot: string) {}

  private criticalDirs = ['.git', 'node_modules', 'bin', 'obj', '__pycache__'];
  private criticalExtensions = ['.exe', '.dll', '.so', '.dylib'];

  /**
   * Resolves a workspace-relative path against projectRoot and rejects any
   * path that resolves outside the root. Does NOT require the file to exist:
   * that check is owned by the caller (read/edit need it, write does not).
   */
  private resolveSafe(filePath: string): string {
    const raw = filePath.replace(/^\/\//, ''); // handle "src//foo"
    const root = path.resolve(this.projectRoot);
    const resolved = path.resolve(root, raw);

    // A path that resolves outside the workspace root is a real traversal
    // attempt. Reject it loudly instead of silently "fixing" it.
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new Error(`Path traversal detected: ${filePath}`);
    }

    return resolved;
  }

  /**
   * Same as resolveSafe, but also requires the resolved file to exist.
   * Emits a precise, diagnosable error when it is missing. Do NOT silently
   * drop the leading path segment: that used to turn "file genuinely missing
   * under projectRoot" into a wrong-path read.
   */
  private resolveSafeExisting(filePath: string): string {
    const resolved = this.resolveSafe(filePath);
    if (!fs.existsSync(resolved)) {
      const root = path.resolve(this.projectRoot);
      throw new Error(`File not found: ${filePath} (resolved to ${resolved} under project root ${root})`);
    }
    return resolved;
  }

  isCritical(filePath: string): boolean {
    // Case-insensitive: on Windows and macOS ".GIT/hooks" or "Node_Modules" is the real protected folder.
    const normalized = filePath.replace(/\\/g, '/').toLowerCase();
    const segments = normalized.split('/');
    for (const critical of this.criticalDirs) {
      if (segments.includes(critical)) {
        return true;
      }
    }
    const baseName = segments[segments.length - 1] || '';
    if (normalized.endsWith('.env') || normalized.startsWith('.env') || baseName.startsWith('.env.')) {
      return true;
    }
    if (this.criticalExtensions.some((ext) => normalized.endsWith(ext))) {
      return true;
    }
    return false;
  }

  validatePath(filePath: string): string {
    const resolved = this.resolveSafe(filePath);
    if (this.isCritical(filePath)) {
      throw new Error(`Cannot modify protected path: ${filePath}`);
    }
    return resolved;
  }

  validateReadPath(filePath: string): string {
    // Reads require the file to exist; a missing file is a diagnosable error.
    return this.resolveSafeExisting(filePath);
  }

  validateWritePath(filePath: string): string {
    // Writes do NOT require the file to exist (a new file is valid).
    return this.validatePath(filePath);
  }
}